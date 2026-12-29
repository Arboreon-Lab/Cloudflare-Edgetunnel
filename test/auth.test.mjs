import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAccess, canAccess } from '../lib/cf-api.mjs';

const denied = (status, code = 6003) => Response.json({
  success: false, errors: [{ code, message: 'sensitive upstream detail' }],
}, { status });
const ok = result => Response.json({ success: true, result });

test('token errors never return provider messages, account IDs or API paths', async t => {
  let status;
  t.mock.method(globalThis, 'fetch', async url =>
    url.endsWith('/tokens/verify') ? ok({ status: 'active' }) : denied(status));
  for (const [value, reason] of [[400, /Token/], [401, /Token/], [403, /授权/], [429, /频繁/], [503, /网络/]]) {
    status = value;
    await assert.rejects(verifyAccess('test-input'), error => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /sensitive|6003|zones|test-input/);
      assert.equal(error.cfErrors, undefined);
      return true;
    });
  }
});

test('account-owned tokens still use their account verification endpoint', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.method, 'GET');
    const path = new URL(url).pathname;
    if (path.endsWith('/user/tokens/verify')) return denied(403);
    if (path.endsWith('/accounts')) return ok([{ id: 'example' }]);
    if (path.endsWith('/accounts/example/tokens/verify')) return ok({ status: 'active' });
    if (path.endsWith('/zones')) return ok([{ name: 'example.test' }]);
    assert.fail('Unexpected request');
  });
  const { verified, zones } = await verifyAccess('account-token');
  assert.equal(verified.account_owned, true);
  assert.equal(verified.account_id, 'example');
  assert.equal(zones[0].name, 'example.test');
});

test('missing permissions are distinct from temporary API failure', async t => {
  let status = 403;
  t.mock.method(globalThis, 'fetch', async () => denied(status));
  assert.equal(await canAccess('test', '/example'), false);
  status = 429;
  await assert.rejects(canAccess('test', '/example'), /频繁/);
  status = 503;
  await assert.rejects(canAccess('test', '/example'), /网络/);
});

test('blank and multiline credentials are rejected locally', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No request expected'));
  for (const token of [undefined, '', 'x\ny', 'foo bar']) {
    await assert.rejects(verifyAccess(token), /完整/);
  }
});
