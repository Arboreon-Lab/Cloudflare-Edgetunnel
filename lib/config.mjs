import { hash } from 'node:crypto';
import { getKVValue, putKVValue } from './cf-api.mjs';
import { ADD_SERVICES_KEY } from '../runtime/subscription.mjs';

export async function getConfig(token, account, namespace) {
  const raw = await getKVValue(token, account, namespace, 'config.json');
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw Error('KV 中的 config.json 无法解析，请修复后重试');
  }
  if (config !== null && (typeof config !== 'object' || Array.isArray(config))) {
    throw Error('KV 中的 config.json 必须是 JSON 对象');
  }
  return config;
}

export const putConfig = (token, account, namespace, config) =>
  putKVValue(token, account, namespace, 'config.json', JSON.stringify(config), 'application/json');
export const getADD = (token, account, namespace) => getKVValue(token, account, namespace, 'ADD.txt');
export const putADD = (token, account, namespace, text) => putKVValue(token, account, namespace, 'ADD.txt', text);

export function disableRandomIP(config) {
  const preferences = config['优选订阅生成'] ??= {};
  (preferences['本地IP库'] ??= {})['随机IP'] = false;
  preferences.local = true;
  return config;
}

export async function saveOptimizedAddresses(token, account, namespace, text, onWritten, measuredNodes, signal) {
  const args = [token, account, namespace];
  const [configValue, active, saved] = await Promise.all([
    getConfig(...args),
    measuredNodes && getADD(...args),
    measuredNodes && getKVValue(...args, ADD_SERVICES_KEY),
  ]);
  const config = configValue ?? {};
  // Cancellation is safe up to the first mutation. Finish the write sequence
  // once started, even if the browser navigates away.
  signal?.throwIfAborted();
  const prefs = config['优选订阅生成'];
  const needsUpdate = prefs?.local !== true || prefs?.['本地IP库']?.['随机IP'] !== false;
  if (needsUpdate) disableRandomIP(config);
  if (measuredNodes) {
    const byService = {};
    for (const { ip, services } of measuredNodes) {
      for (const [service, result] of Object.entries(services)) {
        if (result.stable) (byService[service] ??= []).push(ip);
      }
    }
    // The global ranking includes other services. X uses its own median response time.
    if (byService.twitter) {
      const latency = new Map(measuredNodes.map(n => [n.ip, n.services.twitter?.ms ?? Infinity]));
      byService.twitter.sort((a, b) => latency.get(a) - latency.get(b));
    }
    const snapshot = { sha256: hash('sha256', text), byService, xHomepage: true };
    // Reads of separate KV keys can briefly see different revisions. Carry
    // forward only the snapshot matching the current list, bounded to one.
    if (active && active !== text && saved) {
      let prior;
      try { prior = JSON.parse(saved); } catch { /* replace malformed optional metadata */ }
      const currentHash = hash('sha256', active);
      const old = [prior, prior?.previous].find(item => item?.sha256 === currentHash);
      if (old?.byService) snapshot.previous = { sha256: currentHash, byService: old.byService, xHomepage: old.xHomepage };
    }
    await putKVValue(...args, ADD_SERVICES_KEY, JSON.stringify(snapshot), 'application/json');
  }
  if (active !== text) await putADD(...args, text);
  onWritten?.();
  if (needsUpdate) await putConfig(...args, config);
}
