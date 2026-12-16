import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkExits, summarizeExit } from '../lib/exit-check.mjs';
import { subscriptionEntries } from '../lib/subscription-exits.mjs';
import { renderClash } from '../runtime/clash.mjs';

const sample = (ip, asn = 'AS13335') => ({
  ip, isp: { asn, org: 'Example' }, location: { country_code: 'SG' }, risk: { is_datacenter: true },
});

test('exit observations distinguish IP rotation from ASN rotation and hide raw addresses', () => {
  const a = sample('192.0.2.1');
  const b = sample('192.0.2.2');
  const same = summarizeExit([a, a, a]);
  assert.equal(same.status, 'consistent');
  assert.equal(same.networks[0].type, '数据中心');
  assert.equal(same.networks[0].location, '新加坡');
  const rotated = summarizeExit([a, b, a]);
  assert.equal(rotated.distinct, 2);
  assert.equal(rotated.status, 'changed');
  assert.equal(rotated.asnChanged, false);
  assert.equal(rotated.networks.length, 1);
  assert.ok(!JSON.stringify(rotated).includes('192.0.2.'));
  assert.equal(summarizeExit([a, b, sample('192.0.2.3', 64500)]).asnChanged, true);
  assert.equal(summarizeExit([sample('2001:db8::1'), sample('2001:db8:0::1'), sample('2001:db8::1')]).distinct, 1);
});

test('failed or malformed samples never imply a stable or residential exit', () => {
  const result = summarizeExit([null, {ip:'bad'}, {ip:'192.0.2.1',risk:{is_datacenter:false}}]);
  assert.equal(result.status, 'insufficient');
  assert.equal(result.valid, 1);
  assert.equal(result.asnChanged, null);
  assert.equal(result.networks[0].type, '类型未知');
  assert.equal(summarizeExit([]).status, 'insufficient');
});

test('rate limiting stops new lookups and preserves entries with missing samples', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ip:'192.0.2.' + i}));
  let requests = 0;
  const events = [];
  const result = await checkExits(rows, {}, e => events.push(e), async () => {
    requests++;
    return { limited: true };
  });
  assert.ok(requests <= 3);
  assert.equal(events.at(-1).limited, true);
  assert.equal(result.length, rows.length);
  assert.ok(result.every(row => row.status === 'insufficient'));
});

test('three independent calls per entry use the selected interface and tolerate failures', async () => {
  const node = {localAddress:'192.0.2.2'};
  const calls = [];
  const entries = await checkExits([{ip:'104.26.1.1'}], node, () => {}, async (ip, options) => {
    calls.push([ip, options.localAddress]);
    if (calls.length === 2) throw Error('unreachable');
    return sample('192.0.2.1');
  });
  assert.deepEqual(calls, Array(3).fill(['104.26.1.1',node.localAddress]));
  assert.equal(entries[0].valid, 2);
  assert.equal(entries[0].status, 'insufficient');
  await assert.rejects(checkExits([{ip:'104.26.1.1'}], {signal:AbortSignal.abort()}, () => {}), {name:'AbortError'});
});

test('read-only exit check accepts only unique, matching subscription entries', () => {
  const host = 'edge.example.test';
  const data = renderClash(['104.26.0.1','104.26.0.1','127.0.0.1'].map((server,i) =>
    ({ name:'sample'+i, server,port:443 })), 'id',host);
  assert.deepEqual(subscriptionEntries(data,host,'id'),[{ip:'104.26.0.1'}]);
  assert.deepEqual(subscriptionEntries(data,host,'other'),[]);
});
