import { buildCandidates, probeNetwork, screenCandidates, toADDContent } from './optimize-ips.mjs';
import { FILTER_RULES, rankByRule } from './filter-rules.mjs';
import { saveOptimizedAddresses } from './config.mjs';
import { checkExits } from './exit-check.mjs';
import { describeSelection, waitForSelection } from './subscription-sync.mjs';

const running = new Set();

// Separate wizard tabs must not overwrite the same subscription out of order.
export async function optimize(options, send = () => {}, signal) {
  const target = options.accountId + '/' + options.kvId;
  if (running.has(target)) throw Error('该订阅正在测速，请等待当前测速完成。');
  running.add(target);
  try {
    return await run(options, send, signal);
  } finally {
    running.delete(target);
  }
}

async function run({ token, accountId, kvId, host, uuid, count = 30, rule = 'latency', reused = false }, send, signal) {
  if (!token || !accountId || !kvId || !host || !uuid) throw Error('缺少参数（token/accountId/kvId/host/uuid）');
  if (typeof rule !== 'string' || !Object.hasOwn(FILTER_RULES, rule)) throw Error('未知筛选规则：' + rule);
  const unlimited = rule === 'balanced';
  if (!unlimited && (!Number.isInteger(count) || count < 1 || count > 30)) throw Error('优选 IP 数量应为 1 至 30 的整数');

  const ips = buildCandidates();
  const { name, localAddress } = await probeNetwork();
  let stage = 'latency';
  function onProgress(done, total) {
    if (done === total || done % Math.max(1, Math.ceil(total / 100)) === 0) {
      send({ type: 'progress', stage, done, total });
    }
  }
  const label = name ? 'TLS 握手延迟 · 本机网卡 ' + name : 'TLS 握手延迟';
  const total = FILTER_RULES[rule].stages.length;
  send({ type: 'stage', stage, label, index: 1, total, count: ips.length });
  const { ranked, recovered } = await screenCandidates(ips, {
    sni: host, localAddress, onProgress, signal, retryMisses: unlimited,
    onRetry(count) {
      stage = 'retry';
      send({ type: 'stage', stage, label: '低并发复查未连通的入口', index: 2, total, count });
    },
  });
  send({ type: 'tested', candidates: ips.length, reachable: ranked.length, recovered });
  const list = await rankByRule(ranked, {
    rule, host, uuid, count, signal, localAddress, requireCoverage: true, onProgress,
    onStage(event) {
      stage = event.stage;
      send({ type: 'stage', ...event });
    },
    onSummary: summary => send({ type: 'filter', rule, ...summary }),
    onCandidates: (rows, node) => checkExits(rows, node, send),
  });
  const top = unlimited ? list : list.slice(0, count);
  if (!top.length) throw Error('没有符合规则的 IP');
  signal?.throwIfAborted();
  await saveOptimizedAddresses(token, accountId, kvId, toADDContent(top, top.length),
    () => send({ type: 'add-written', count: top.length }), unlimited ? top : undefined, signal);
  const selection = describeSelection(top, { rule, reused });
  send({ type: 'config-updated', selection });
  await waitForSelection({
    host, uuid, selection, signal,
    report: message => send({ type: 'sync', message }),
  });
  return top;
}
