import { hash } from 'node:crypto';
import { serviceGroups } from '../runtime/clash.mjs';
import { readClashProfile } from './clash-export.mjs';
import { fetchClashSubscription } from './existing-node.mjs';
import { waitForReady } from './readiness.mjs';

const digest = data => hash('sha256', JSON.stringify(data));

// Keep only fingerprints in the wizard. The same count can describe a stale list
// or a new list whose separate ADD.services.json write hasn't propagated yet.
export function describeSelection(rows, { rule, reused } = {}) {
  return {
    count: rows.length,
    nodes: digest(rows.map(row => [row.ip, row.name])),
    groups: rule === 'balanced' ? digest(Object.keys(serviceGroups).map(key =>
      rows.filter(row => row.services[key]?.stable).map(row => row.ip))) : undefined,
    // Older, third-party formats may rename and reorder entries, and have no service metadata.
    legacy: reused ? digest(rows.map(row => row.ip).sort()) : undefined,
  };
}

export function matchesSelection(text, expected) {
  const { config, offset } = readClashProfile(text);
  const nodes = config?.proxies;
  if (!Array.isArray(nodes) || !nodes.length || nodes.length !== expected.count ||
    !nodes.every(node => node?.server && node.name)) return false;
  if (config['proxy-groups'] && !Array.isArray(config['proxy-groups'])) return false;
  const groups = new Map((config['proxy-groups'] ?? []).map(g => [g.name, g.proxies]));
  const services = Object.values(serviceGroups);
  if (expected.legacy && !offset && !services.every(label => groups.has(label))) {
    return digest(nodes.map(node => node.server).sort()) === expected.legacy;
  }
  if (digest(nodes.map(node => [node.server, node.name])) !== expected.nodes) return false;
  if (!expected.groups) return true;
  const address = new Map(nodes.map(node => [node.name, node.server]));
  if (!services.every(label => Array.isArray(groups.get(label)))) return false;
  const members = services.map(label => groups.get(label).filter(name => address.has(name)).map(name => address.get(name)));
  return digest(members) === expected.groups;
}

export async function readSelection(host, uuid, selection, signal, request) {
  const profile = await fetchClashSubscription(host, uuid, request, { signal, deployed: selection && !selection.legacy });
  if (selection && !matchesSelection(profile.text, selection)) {
    throw Error('线上订阅与本次优选不一致，请稍后重试或重新接入。');
  }
  return profile;
}

export function waitForSelection({ host, uuid, selection, signal, report, request, wait, now }) {
  return waitForReady({
    signal, report, wait, now, timeout: 120000,
    probe: async checking => (await readSelection(host, uuid, selection, checking, request)).nodeCount,
  });
}
