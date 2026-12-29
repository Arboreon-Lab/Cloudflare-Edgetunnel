import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { app } from '../server.mjs';
import { CfOAuth, connectCf } from '../lib/cf-oauth.mjs';
import { authorizeOperation, bindNode, getSession, issueTemporary } from '../lib/wizard-auth.mjs';
import { verifyAccess, getPagesProject, getKVValue, putKVValue, listDNSRecords } from '../lib/cf-api.mjs';

const account = 'a'.repeat(32);
const zone = { id: 'b'.repeat(32), name: 'sample.test', accountId: account, canIssue: true };
const info = {
  authenticated: true, tokenValid: true, profile: { name: 'default' }, authSource: 'OAuth token',
  scopes: ['account_api_tokens:create'], accounts: [{ id: account }],
};
const namespace = 'e'.repeat(32);

test('reuse a valid OAuth profile without invoking login or issuing an account token', async () => {
  const calls = [];
  const client = await connectCf({ interactive: true, run: async args => {
    calls.push(args);
    return { result: info };
  } });
  assert.equal(client.profile, 'default');
  assert.deepEqual(calls, [['auth', 'whoami']]);
});

test('first login creates a separate profile only after an interactive request', async () => {
  let created = false;
  const run = async (args, { profile }) => {
    if (args[1] === 'create') {
      assert.equal(args[2], 'edgetunnel-local');
      assert(!args.includes('account_api_tokens:create'));
      assert(!args.includes('workers_scripts:write'));
      created = true;
      return {};
    }
    return { result: created && profile === 'edgetunnel-local' ? { ...info, profile: { name: profile } } : { authenticated: false } };
  };
  assert.equal(await connectCf({ run }), null);
  assert.equal(created, false);
  const auth = await connectCf({ run, interactive: true });
  assert.equal(auth.profile, 'edgetunnel-local');
});

test('cancelled authorization does not keep the login lock', async () => {
  const ctrl = new AbortController();
  const run = async args => {
    if (args[1] === 'create') { ctrl.abort(); throw Error('cancelled'); }
    return { result: { authenticated: false } };
  };
  await assert.rejects(connectCf({ interactive: true, signal: ctrl.signal, run }), { name: 'AbortError' });
  await assert.rejects(connectCf({ interactive: true, run }), /授权未完成/);
});

test('OAuth invokes scoped cf operations and rejects unrecognized targets', async () => {
  const calls = [];
  const auth = new CfOAuth(info, async (args, opts) => {
    calls.push([args, opts]);
    if (args[0] === 'zones') return { result: [
      { ...zone, account: { id: account } }, { id: 'other', account: { id: 'other' } },
    ] };
    if (args[0] === 'kv' && args[2] === 'get') throw Object.assign(Error('not found'), { status: 404 });
    return { result: [] };
  });
  assert.equal((await verifyAccess(auth)).zones.length, 1);
  await listDNSRecords(auth, zone.id, 'x.sample.test');
  await getPagesProject(auth, account, 'edt-pages-qa');
  assert.equal(await getKVValue(auth, account, namespace, 'ADD.txt'), null);
  await putKVValue(auth, account, namespace, 'ADD.txt', '192.0.2.1#one\n');
  assert.deepEqual(calls[2][0], ['pages', 'get', 'edt-pages-qa']);
  assert.equal(calls[3][1].account, account);
  assert.equal(calls[4][0].at(-1), '192.0.2.1#one\n');
  assert(calls.every(([, o]) => o.profile === 'default'));
  await assert.rejects(getPagesProject(auth, 'f'.repeat(32), 'edt-pages-other'), /未授权/);
  await assert.rejects(getKVValue(auth, account, namespace, '--help'), /无效/);
  assert.equal(calls.length, 5);
});

test('only the connected domain and server-verified KV can be used', () => {
  const session = { zones: [zone], token: 'test' };
  const target = authorizeOperation('deploy', { zoneId: zone.id, zoneName: 'ignored.test', subdomain: 'qa' }, session);
  assert.equal(target.zoneName, zone.name);
  assert.throws(() => authorizeOperation('deploy', { zoneId: 'unknown' }, session), /授权范围/);
  assert.throws(() => authorizeOperation('optimize-ips', {}, session), /接入/);
  bindNode(session, target, { accountId: account, hostname: 'qa.sample.test', kvId: namespace }, 'example');
  assert.throws(() => authorizeOperation('optimize-ips', { kvId: 'other' }, session), /切换/);
  assert.equal(authorizeOperation('optimize-ips', { rule: 'balanced' }, session).kvId, namespace);
});

test('temporary tokens require confirmation and cannot grant permissions to another account or zone', async () => {
  const groups = ['Zone Read','DNS Write','Pages Write','Workers KV Storage Write'].map((name, n) => ({
    name, id: String(n), scopes: [n < 2 ? 'com.cloudflare.api.account.zone' : 'com.cloudflare.api.account'],
  }));
  const commands = [];
  const token = new CfOAuth(info, async (args, opts) => {
    assert.equal(opts.account, account);
    commands.push(args);
    if (args.includes('permission-groups')) return { result: groups };
    return { result: { id: 'example', value: 'private-secret' } };
  });
  const session = { token, zones: [zone] };
  await assert.rejects(issueTemporary(session, { zoneId: zone.id, confirm: 'bad' }), /核对/);
  assert.equal(commands.length, 0);
  const data = await issueTemporary(session, { zoneId: zone.id, confirm: zone.name });
  assert(!JSON.stringify(data).includes('private-secret'));
  const policies = JSON.parse(commands[1].at(-1));
  assert.deepEqual(Object.keys(policies[0].resources), ['com.cloudflare.api.account.'+account]);
  assert.deepEqual(Object.keys(policies[1].resources), ['com.cloudflare.api.account.zone.'+zone.id]);
  assert.equal(policies.flatMap(p=>p.permission_groups).length, 4);
  assert(Math.abs(Date.parse(data.expires)-Date.now()-7200000)<5000);
  await assert.rejects(issueTemporary(session, { zoneId: zone.id, confirm: zone.name }));
});

test('manual API token remains on the server and disconnect invalidates the session', async t => {
  const originalFetch = globalThis.fetch;
  const token = 'unit-test-secret-never-echo';
  t.mock.method(globalThis, 'fetch', async url => {
    const path = new URL(url).pathname;
    assert.equal(new URL(url).hostname, 'api.cloudflare.com');
    const result = path.endsWith('/verify') ? { status: 'active' } :
      path.endsWith('/zones') ? [{ ...zone, account: { id: account } }] : [];
    return Response.json({ success: true, result });
  });
  const srv = app.listen(0,'127.0.0.1');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  await once(srv,'listening');
  const origin = 'http://127.0.0.1:'+srv.address().port;
  const call = (path, key='', src=origin) => originalFetch(origin+'/api/'+path, {
    method:'POST',headers:{origin:src,'Content-Type':'application/json','X-Edgetunnel-Session':key}, body:JSON.stringify({token}),
  });
  assert.equal((await call('auth/connect','','https://unrelated.test')).status,403);
  assert.equal((await call('deploy')).status,401);
  const data=await (await call('verify-token')).json();
  assert.equal(data.authMode,'token');
  assert.equal(JSON.stringify(data).includes(token),false);
  assert.equal(getSession(data.session).token,token);
  assert.equal((await call('uuid',data.session)).status,200);
  assert.equal((await call('auth/disconnect',data.session)).status,200);
  assert.equal((await call('uuid',data.session)).status,401);
});

test('a cancelled issuance revokes only the just-created temporary credential', async () => {
  const ctrl = new AbortController();
  const revoked = [];
  const token = new CfOAuth(info, async (args, opts) => {
    if (args.includes('permission-groups')) {
      const groups = ['Zone Read','DNS Write','Pages Write','Workers KV Storage Write'];
      return { result: groups.map((name, i) => ({ name, id: String(i),
        scopes: ['com.cloudflare.api.account' + (i < 2 ? '.zone' : '')] })) };
    }
    if (args.includes('create')) {
      ctrl.abort();
      return { result: { id: 'only-this-id', value: 'temporary' } };
    }
    revoked.push({ args, account: opts.account });
    return {};
  });
  const session = { token, zones: [zone] };
  await assert.rejects(issueTemporary(session, { zoneId: zone.id, confirm: zone.name }, ctrl.signal), /已取消/);
  assert.equal(session.token, token);
  assert.deepEqual(revoked, [{
    args: ['accounts', 'tokens', 'delete', 'only-this-id', '--force'], account,
  }]);
});

test('an unrecognized login or expired token does not open consent during passive checks', async () => {
  for (const invalid of [{ tokenValid: false }, { authSource: 'API Token' }, { authenticated: false }]) {
    const result = await connectCf({ run: async args => {
      assert.deepEqual(args, ['auth','whoami']);
      return { result: { ...info, ...invalid } };
    } });
    assert.equal(result, null);
  }
});
