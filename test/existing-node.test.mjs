import assert from 'node:assert/strict';
import test from 'node:test';
import { countClashNodes, findExistingNode, readExistingSubscription } from '../lib/existing-node.mjs';
import { MD5MD5 } from '../lib/md5.mjs';

const hostname = 'probe.example.test';
const uuid = '9c57b843-2c9b-4173-b391-7b052eeff9be';
const args = { token: 'fake-token', zoneId: 'zone-1', subdomain: 'probe' };
const active = {
  id: 'active-prod',
  environment: 'production',
  latest_stage: { name: 'deploy', status: 'success' },
  env_vars: { UUID: { value: uuid } },
  kv_namespaces: { KV: { namespace_id: 'live-kv' } },
};
const mock = (pages, options = {}) => ({
  zones: async () => [{ id: 'zone-1', name: 'example.test', account: { id: 'account-1' } }],
  project: async () => ({ domains: [hostname], canonical_deployment: active, ...pages }),
  deployment: async () => assert.fail('Unexpected deployment lookup'),
  readSubscription: async (host, id) => {
    assert.equal(host, hostname);
    assert.equal(id, uuid);
    return 2;
  },
  ...options,
});

test('reuse chooses the live deployment even when a newer release fails', async () => {
  const { uuid: liveUuid, result } = await findExistingNode(args, mock({
    latest_deployment: { id: 'failed-upload', latest_stage: { name: 'deploy', status: 'failure' } },
    deployment_configs: { production: { env_vars: { UUID: { value: 'new' } }, kv_namespaces: { KV: { namespace_id: 'new' } } } },
  }));
  assert.equal(liveUuid, uuid);
  assert.deepEqual(result, {
    accountId: 'account-1', projectName: 'edt-pages-probe', hostname,
    kvId: 'live-kv', nodeCount: 2, reused: true,
  });
});

test('reuse retrieves missing metadata from the exact canonical deployment', async () => {
  const { result } = await findExistingNode(args, mock({
    canonical_deployment: { ...active, env_vars: null },
  }, {
    deployment: async (_token, account, name, id) => {
      assert.deepEqual([account, name, id], ['account-1', 'edt-pages-probe', 'active-prod']);
      return active;
    },
  }));
  assert.equal(result.kvId, 'live-kv');
});

test('reuse fails closed for unauthorized zones, unbound domains, and missing live versions', async () => {
  const options = { readSubscription: async () => assert.fail('Must not fetch an unverified subscription') };
  await assert.rejects(findExistingNode({ ...args, zoneId: 'other' }, mock({}, options)), /所属账号/);
  await assert.rejects(findExistingNode(args, mock({ domains: [] }, options)), /未绑定/);
  await assert.rejects(findExistingNode(args, mock({ canonical_deployment: null }, options)), /未发现/);
});

test('subscription check requires HTTPS success and counts nodes separately from groups', async () => {
  const body = 'proxies:\n - {name: a}\n - name: b\nproxy-groups:\n - {name: group}\nrules:\n - MATCH,group\n';
  const count = await readExistingSubscription(hostname, uuid, async (url, init) => {
    assert.equal(url.origin, 'https://' + hostname);
    assert.equal(url.searchParams.get('token'), MD5MD5(hostname + uuid));
    assert.equal(init.redirect, 'error');
    return new Response(body);
  });
  assert.equal(count, 2);
  assert.equal(countClashNodes('proxies:\n# comment\n- name: x\nrules:\n- MATCH,x'), 1);
  await assert.rejects(readExistingSubscription(hostname, uuid, async () => new Response('forbidden', { status: 403 })), /HTTP 403/);
  await assert.rejects(readExistingSubscription(hostname, uuid, async () => new Response('<html>blocked</html>')), /Clash 节点/);
});
