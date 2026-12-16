import { parse } from 'yaml';
import { findExistingNode, fetchClashSubscription } from './existing-node.mjs';
import { buildCandidates, forEachLimit, probeNetwork } from './optimize-ips.mjs';
import { probeColo } from './node-probe.mjs';
import { regionOf } from './filter-rules.mjs';
import { checkExits } from './exit-check.mjs';

// Only probe entries that match this wizard's transport and candidate pool.
export function subscriptionEntries(yaml, host, uuid) {
  const allowed = new Set(buildCandidates());
  const entries = [];
  for (const proxy of parse(yaml)?.proxies ?? []) {
    if (proxy?.type !== 'vless' || proxy.network !== 'ws' || proxy.tls !== true ||
        proxy.uuid !== uuid || proxy.servername !== host || proxy.port !== 443 ||
        proxy['ws-opts']?.headers?.Host !== host || proxy['ws-opts']?.path !== '/') continue;
    if (allowed.delete(proxy.server)) entries.push({ ip: proxy.server });
  }
  return entries;
}

export async function checkSubscriptionExits(body, send, signal) {
  let entries;
  const { result, uuid } = await findExistingNode(body, {
    async readSubscription(host, id) {
      const { text, nodeCount } = await fetchClashSubscription(host, id);
      try {
        entries = subscriptionEntries(text, host, id);
      } catch {
        throw Error('无法解析当前订阅的节点列表。');
      }
      return nodeCount;
    },
  });
  if (!entries.length) throw Error('当前订阅没有匹配本项目的优选 IP，请先完成优选。');
  const { localAddress } = await probeNetwork();
  const node = { host: result.hostname, uuid, localAddress, signal, timeout: 8000 };
  const count = entries.length;
  send({ type: 'stage', stage: 'region', index: 1, total: 2, label: '识别入口地区', count });
  let done = 0;
  await forEachLimit(entries, 8, async entry => {
    entry.colo = await probeColo(entry.ip, node);
    entry.region = regionOf(entry.colo);
    send({ type: 'progress', done: ++done, total: count });
  }, signal);
  send({ type: 'stage', stage: 'exit', index: 2, total: 2, label: '检测当前订阅出口', count });
  await checkExits(entries, node, send);
  return { type: 'result', count, skipped: result.nodeCount - count };
}
