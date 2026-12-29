import assert from 'node:assert/strict';
import test from 'node:test';
import { renderClash } from '../runtime/clash.mjs';
import { describeSelection, matchesSelection, readSelection, waitForSelection } from '../lib/subscription-sync.mjs';

const host = 'demo.example.test';
const uuid = '9c57b843-2c9b-4173-b391-7b052eeff9be';
const services = ['google', 'telegram', 'github', 'streaming'];
const rows = Array.from({ length: 119 }, (_, i) => ({
  ip: '192.0.2.' + (i + 1), name: '日本-优化' + (i + 1),
  services: Object.fromEntries(services.map(key => [key, { stable: key !== 'google' || i > 0 }])),
}));
const selection = describeSelection(rows, { rule: 'balanced' });
const nodes = rows.map(({ ip, name }) => ({ server: ip, name, port: 443 }));
const ips = nodes.map(node => node.server);
const available = { google: ips.slice(1), telegram: ips, github: ips, streaming: ips };
const current = renderClash(nodes, uuid, host, available);
const initial = renderClash([{ server: host, name: '默认节点', port: 443 }], uuid, host);
const staleGroups = renderClash(nodes, uuid, host, { ...available, google: ips.slice(0, -1) });

test('a live selection checks ordered addresses and exact service membership, not just counts', () => {
  assert.ok(matchesSelection(current, selection));
  assert.deepEqual([selection.count, available.google.length], [119, 118]);
  assert.ok(!JSON.stringify(selection).includes('192.0.2.'));
  for (const stale of [initial, staleGroups, renderClash(nodes, uuid, host),
    current.replaceAll('192.0.2.10"', '198.51.100.10"'),
    renderClash(nodes.toReversed(), uuid, host, available)]) {
    assert.ok(!matchesSelection(stale, selection));
  }
  assert.ok(matchesSelection(staleGroups, describeSelection(rows, { rule: 'speed' })));
});

test('manual optimization waits for the list and group snapshot to converge, without another write', async () => {
  const bodies = [initial, initial, initial, initial, renderClash(nodes, uuid, host), staleGroups, current];
  let elapsed = 0;
  const updates = [];
  const count = await waitForSelection({
    host, uuid, selection,
    request: async (url, options) => {
      assert.equal(url.hostname, host);
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.cache, 'no-store');
      return new Response(bodies.shift());
    },
    now: () => elapsed, wait: async ms => { elapsed += ms; }, report: msg => updates.push(msg),
  });
  assert.equal(count, 119);
  assert.equal(elapsed, 60000);
  assert.equal(updates.length, 6);
  assert.ok(updates.every(msg => msg.includes('等待订阅同步')));
});

test('timeout offers a read-only retry and refuses stale exports, including same-count lists', async () => {
  let elapsed = 0;
  await assert.rejects(waitForSelection({
    host, uuid, selection, request: async () => new Response(initial),
    now: () => elapsed, wait: async ms => { elapsed += ms; },
  }), /已写入.*重新检测/);
  assert.equal(elapsed, 120000);
  for (const body of [initial, staleGroups]) {
    await assert.rejects(readSelection(host, uuid, selection, undefined, async () => new Response(body)), /不一致/);
  }
  const fresh = await readSelection(host, uuid, selection, undefined, async () => new Response(current));
  assert.equal(fresh.text, current);
});

test('only legacy connections may accept renamed, reordered nodes without service groups', () => {
  const profile = JSON.stringify({ proxies: nodes.toReversed().map(n => ({ ...n, name: 'old-' + n.name })) });
  const legacy = describeSelection(rows, { rule: 'balanced', reused: true });
  assert.equal(matchesSelection(profile, selection), false);
  assert.equal(matchesSelection(profile, legacy), true);
  assert.equal(matchesSelection(profile.replace('192.0.2.119', '198.51.100.9'), legacy), false);
  assert.equal(matchesSelection(staleGroups, legacy), false);
});
