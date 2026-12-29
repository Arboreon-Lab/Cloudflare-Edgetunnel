import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';

export function isDomainActive(status) {
  if (['error', 'failed', 'blocked', 'deactivated'].includes(status)) {
    throw Error('域名验证失败，请检查 Pages 自定义域及 DNS 记录。');
  }
  return status === 'active';
}

export async function waitForReady({ status, probe, report, signal: caller, wait = pause, now = Date.now, timeout = 420000 }) {
  caller?.throwIfAborted();
  const start = now();
  let state = '等待域名生效';
  // The deadline also covers requests already in flight, including response bodies.
  const limit = new AbortController();
  const signal = caller ? AbortSignal.any([caller, limit.signal]) : limit.signal;
  const timer = setTimeout(() => limit.abort(), timeout);
  const expired = () => signal.aborted || now() - start >= timeout;
  async function poll() {
    while (!expired()) {
      let current = 'active';
      if (status) {
        try {
          current = await status(signal);
          state = '等待域名生效';
        } catch (error) {
          if ([401, 403].includes(error.status)) throw error;
          current = undefined;
          state = '重试域名状态查询';
        }
      }
      if (expired()) return;
      if (isDomainActive(current)) {
        state = status ? '等待 HTTPS 订阅可用' : '等待订阅同步';
        try {
          const count = await probe(signal);
          if (count > 0 && !expired()) return count;
        } catch {
          // An active domain can still serve a transient error or the previous profile.
        }
      }
      if (expired()) return;
      const elapsed = now() - start;
      report?.(state + ' · ' + Math.floor(elapsed / 1000) + ' 秒');
      await wait(Math.min(timeout - elapsed, 10000), undefined, { signal });
    }
  }
  try {
    const count = await Promise.race([once(signal, 'abort').then(() => null), poll()]);
    if (count && !expired()) return count;
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    limit.abort();
  }
  caller?.throwIfAborted();
  if (!status) throw Error('名单已写入，尚未确认线上订阅同步。请稍后重新检测，无需重新测速。');
  throw Error('Pages 已发布，' + state + '超时。请稍后重新检测，无需重复部署。');
}
