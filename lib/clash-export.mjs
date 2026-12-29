import { hash } from 'node:crypto';
import { parse, stringify } from 'yaml';
import { renderGroups } from '../runtime/clash.mjs';

const labels = new Map([['Gemini', 'Google'], ['谷歌服务', 'Google']]);
const rename = name => labels.get(name) ?? name;

// The node emits inline JSON objects. Validate them with the native parser and
// preserve proxy records byte-for-byte. Other layouts go through the YAML parser.
function readNative(yaml) {
  if (!yaml.startsWith('proxies:\n  - {') || !yaml.endsWith('\n')) return;
  const split = yaml.indexOf('\nproxy-groups:\n');
  const ruleStart = yaml.indexOf('\nrules:\n', split);
  if (split < 0 || ruleStart < 0) return;
  const objects = text => text.split('\n').map(line => {
    if (!line.startsWith('  - {')) throw Error('Non-native mapping');
    return JSON.parse(line.slice(4));
  });
  const rules = yaml.slice(ruleStart + '\nrules:\n'.length, -1).split('\n');
  if (!rules.every(line => /^  - [\w.,:/\u4e00-\u9fff-]+$/.test(line))) return;
  try {
    const proxies = objects(yaml.slice('proxies:\n'.length, split));
    const groups = objects(yaml.slice(split + '\nproxy-groups:\n'.length, ruleStart));
    return { offset: split + 1, config: { proxies, 'proxy-groups': groups, rules: rules.map(line => line.slice(4)) } };
  } catch {
    return undefined;
  }
}

export function readClashProfile(yaml) {
  try {
    return readNative(yaml) ?? { config: parse(yaml) };
  } catch {
    throw Error('现有订阅的 YAML 格式无法解析。');
  }
}

function renameRule(rule, removed, fallback) {
  if (typeof rule !== 'string') return rule;
  const parts = rule.split(',');
  const index = parts.length - (parts.at(-1)?.trim() === 'no-resolve' ? 2 : 1);
  if (index >= 1 && removed.has(parts[index].trim())) {
    return parts[0].trim() === 'MATCH' ? 'MATCH,' + fallback : null;
  }
  if (index >= 1) parts[index] = rename(parts[index].trim());
  return parts.join(',');
}

// Each call receives a newly fetched profile. Retain only its digest and the
// rewritten group/rule suffix, never the subscription URL or proxy credentials.
let previous;
export function normalizeClashExport(yaml) {
  const digest = hash('sha256', yaml);
  if (digest === previous?.digest) return yaml.slice(0, previous.offset) + previous.suffix;
  const { config, offset } = readClashProfile(yaml);
  const groups = config?.['proxy-groups'];
  const removed = new Set((Array.isArray(groups) ? groups : []).map(g => g?.name).filter(n => ['X', 'Twitter', 'ChatGPT'].includes(n)));
  if (!removed.size && (!Array.isArray(groups) || !groups.some(group => labels.has(group?.name)))) {
    previous = { digest, offset: yaml.length, suffix: '' };
    return yaml;
  }
  const grouped = new Map();
  for (const group of groups) {
    if (typeof group?.name !== 'string') throw Error('现有订阅含无效的 Clash 分组。');
    if (removed.has(group.name)) continue;
    const name = rename(group.name);
    const combined = grouped.get(name) ?? { ...group, name };
    if (group.proxies) {
      const members = group.proxies.map(rename)
        .filter(proxy => proxy !== name && !removed.has(proxy));
      combined.proxies = [...new Set([...(grouped.get(name)?.proxies ?? []), ...members])];
    }
    grouped.set(name, combined);
  }
  const nodes = (config.proxies ?? []).map(p => p?.name).filter(Boolean);
  const fallback = grouped.has('节点选择') ? '节点选择' : nodes[0] ?? 'DIRECT';
  // An empty descendant cannot point back at the selector that contains it.
  const descendants = new Set([fallback]);
  for (const name of descendants) {
    for (const member of grouped.get(name)?.proxies ?? []) {
      if (grouped.has(member)) descendants.add(member);
    }
  }
  for (const group of grouped.values()) {
    if (group.proxies?.length === 0 && !group.use?.length && !group['include-all']) {
      group.proxies = descendants.has(group.name) ? (nodes.length ? nodes : ['DIRECT']) : [fallback];
    }
  }
  config['proxy-groups'] = [...grouped.values()];
  if (Array.isArray(config.rules)) config.rules = [...new Set(config.rules.map(rule => renameRule(rule, removed, fallback)).filter(rule => rule !== null))];
  if (!offset) return stringify(config);
  const suffix = renderGroups(config['proxy-groups'], config.rules);
  previous = { digest, offset, suffix };
  return yaml.slice(0, offset) + suffix;
}
