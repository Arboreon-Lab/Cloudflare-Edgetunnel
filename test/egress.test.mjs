import test from 'node:test';
import assert from 'node:assert/strict';
import { openOutbound } from '../runtime/outbound.mjs';
import { relayHost } from '../runtime/egress-policy.mjs';

test('Relay accepts ChatGPT dependencies and X over HTTPS only', () => {
  assert.equal(relayHost('API.OPENAI.COM.', 443), 'api.openai.com');
  assert.equal(relayHost('ws.chatgpt.com', 443), 'ws.chatgpt.com');
  assert.equal(relayHost('images.workoscdn.com', 443), 'images.workoscdn.com');
  assert.equal(relayHost('files.oaiusercontent.com', 443), 'files.oaiusercontent.com');
  assert.equal(relayHost('api.x.com', 443), 'api.x.com');
  assert.equal(relayHost('pbs.twimg.com', 443), 'pbs.twimg.com');
  assert.equal(relayHost('t.co', 443), 't.co');
  for (const [host, port] of [
    ['x.com', 80],
    ['x.com.example', 443],
    ['bad-twimg.com', 443],
    ['badchatgpt.com', 443],
    ['chatgpt.com.bad.test', 443],
    ['api.openai.com.extra', 443],
    ['127.0.0.1', 443],
  ])
    assert.equal(relayHost(host, port), null);
});
test('Default direct routing and unrelated destinations retain original address', async () => {
  const target = { hostname: 'x.com', port: 443 };
  assert.deepEqual(await openOutbound(target, {}, (x) => x), target);
  const other = { hostname: 'example.org', port: 443 };
  assert.deepEqual(
    await openOutbound(other, { EGRESS_TOKEN: 'x'.repeat(32) }, (x) => x),
    other,
  );
});
test('An incomplete or insecure relay configuration fails closed', async () => {
  for (const env of [
    { EGRESS_URL: 'https://example.org' },
    { EGRESS_TOKEN: 'x'.repeat(32) },
    { EGRESS_URL: 'http://example.org', EGRESS_TOKEN: 'x'.repeat(32) },
  ]) {
    await assert.rejects(
      openOutbound({ hostname: 'x.com', port: 443 }, env, () => assert.fail()),
    );
  }
});
test('Relay credentials are never forwarded through redirects', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://example.org/connect/x.com');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, 'Bearer ' + 'q'.repeat(32));
    return new Response(null, {
      status: 302,
      headers: { Location: 'https://elsewhere.invalid' },
    });
  });
  await assert.rejects(
    openOutbound(
      { hostname: 'x.com', port: 443 },
      { EGRESS_URL: 'https://example.org', EGRESS_TOKEN: 'q'.repeat(32) },
      () => assert.fail(),
    ),
    /handshake failed/,
  );
});
