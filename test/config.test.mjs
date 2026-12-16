import test from 'node:test';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { saveOptimizedAddresses } from '../lib/config.mjs';
import { ADD_SERVICES_KEY } from '../runtime/subscription.mjs';

test('a failed list update and retry preserve the active service groups', async t => {
  const active = '192.0.2.1#one\n';
  const original = { sha256: hash('sha256', active), byService: { openai: ['192.0.2.1'] } };
  const values = new Map([
    ['ADD.txt', active],
    [ADD_SERVICES_KEY, JSON.stringify(original)],
    ['config.json', JSON.stringify({ other: true })],
  ]);
  let fail = true;
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    const key = new URL(url).pathname.split('/').pop();
    if (method === 'GET') return new Response(values.get(key));
    assert.equal(method, 'PUT');
    if (key === 'ADD.txt' && fail) return new Response(null, { status: 403 });
    values.set(key, body);
    return Response.json({ success: true });
  });
  const save = ip => saveOptimizedAddresses('test', 'acct', 'ns', ip + '#new\n', undefined, [
    { ip, services: { openai: { stable: true }, twitter: { stable: false } } },
  ]);
  await assert.rejects(save('192.0.2.2'), /403/);
  assert.equal(values.get('ADD.txt'), active);
  assert.deepEqual(JSON.parse(values.get(ADD_SERVICES_KEY)).previous, original);
  fail = false;
  await save('192.0.2.3');
  const snapshot = JSON.parse(values.get(ADD_SERVICES_KEY));
  assert.deepEqual(snapshot.previous, original);
  assert.deepEqual(snapshot.byService, { openai: ['192.0.2.3'] });
  assert.equal(snapshot.sha256, hash('sha256', values.get('ADD.txt')));
  assert.equal(JSON.parse(values.get('config.json')).other, true);
});
