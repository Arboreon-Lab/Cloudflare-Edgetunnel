import { randomBytes } from 'node:crypto';
import { CfOAuth, connectCf } from './cf-oauth.mjs';
import { canAccess, verifyAccess } from './cf-api.mjs';

const sessions = new Map();
const lifetime = 2 * 60 * 60 * 1000;
const probes = [
  ['Account · Workers KV Storage · Edit', 'storage/kv/namespaces'],
  ['Account · Cloudflare Pages · Edit', 'pages/projects'],
];

export function getSession(key) {
  const session = sessions.get(key);
  if (!session || session.until <= Date.now()) {
    sessions.delete(key);
    return null;
  }
  return session;
}

export async function disconnect(key) {
  const session = sessions.get(key);
  if (!session) return;
  session.closed = true;
  clearTimeout(session.timer);
  sessions.delete(key);
  if (session.temporary) return revokeTemporary(session.temporary);
}

async function revokeTemporary({ client, account, id, name }) {
  try {
    await client.call(['accounts', 'tokens', 'delete', id, '--force'], { account, text: true });
  } catch {
    return '向导已断开。未能确认临时令牌 ' + name + ' 已撤销，请在 Cloudflare 控制台核对。';
  }
}

export async function authenticate(credential, signal) {
  const token = credential === undefined ? await connectCf({ interactive: true, signal }) : credential;
  if (!token) throw Error('未能完成授权，请重新连接。');
  const { verified, zones } = await verifyAccess(token);
  if (!zones.length) throw Error(verified.account_owned
    ? '该账号下没有可见域名，请检查 Zone Read 权限和域名状态。'
    : '没有找到可用域名，请确认域名已激活并授权访问。');
  const accounts = [...new Set(zones.map(z => z.account?.id).filter(Boolean))];
  const [dns, checks, provision] = await Promise.all([
    Promise.all(zones.map(z => canAccess(token, '/zones/' + z.id + '/dns_records?per_page=1'))),
    Promise.all(accounts.map(async id => [id, await Promise.all(probes.map(async ([name, path]) =>
      [name, await canAccess(token, '/accounts/' + id + '/' + path + '?per_page=1')]))])),
    provisioningAccounts(token),
  ]);
  signal?.throwIfAborted();
  const access = new Map(checks);
  const usable = zones.filter((z, i) => dns[i] && access.get(z.account?.id)?.every(([, ok]) => ok));
  const accountId = usable[0]?.account.id ?? zones.find((_, i) => dns[i])?.account?.id ?? accounts[0];
  const perms = {
    'Zone · Zone · Read': true,
    'Zone · DNS · Edit': zones.some((z, i) => dns[i] && z.account?.id === accountId),
    ...Object.fromEntries(access.get(accountId) ?? []),
  };
  const missing = Object.keys(perms).filter(name => !perms[name]);
  if (!usable.length) return { success: false, error: '没有可用的授权域名，请检查下方权限。', perms, missing };
  const choices = usable.map(({ id, name, status, account }) =>
    ({ id, name, status, accountId: account.id, accountName: account.name, canIssue: provision.has(account.id) }));
  const key = randomBytes(32).toString('hex');
  const timer = setTimeout(() => sessions.delete(key), lifetime).unref();
  sessions.set(key, { token, zones: choices, until: Date.now() + lifetime, timer });
  return { session: key, authMode: token instanceof CfOAuth ? 'oauth' : 'token', accountId, zones: choices, perms, missing };
}

async function provisioningAccounts(token) {
  if (!(token instanceof CfOAuth) || !token.scopes.has('account_api_tokens:create')) return new Set();
  try {
    const { result } = await token.call(['user', 'memberships', 'list']);
    return new Set(result.filter(m => m.status === 'accepted' && m.api_access_enabled !== false &&
      m.roles?.some(role => /^(Super Administrator|API Token Provisioning)( - |$)/i.test(role)))
      .map(m => m.account.id));
  } catch {
    return new Set();
  }
}

export function zoneFor(session, id) {
  const zone = session.zones.find(z => z.id === id);
  if (!zone) throw Error('所选域名不在本次授权范围，请重新选择。');
  return zone;
}

// Resolve all write targets from an authorized zone or the last successful deployment.
export function authorizeOperation(path, body, session) {
  const { token } = session;
  if (['deployed-uuid', 'deploy', 'existing-node'].includes(path)) {
    const zone = zoneFor(session, body.zoneId);
    const subdomain = body.subdomain;
    if (typeof subdomain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw Error('子域名无效。');
    return {
      token, zoneId: zone.id, zoneName: zone.name, accountId: zone.accountId, projectName: 'edt-pages-' + subdomain,
      subdomain, uuid: body.uuid, expectedUuid: body.expectedUuid,
    };
  }
  if (['uuid', 'auth/temporary', 'auth/disconnect'].includes(path)) return body;
  const n = session.node;
  if (!n || body.host && n.host !== body.host || body.zoneId && n.zoneId !== body.zoneId ||
      body.uuid && n.uuid !== body.uuid || body.kvId && n.kvId !== body.kvId ||
      body.subdomain && n.subdomain !== body.subdomain || body.accountId && n.accountId !== body.accountId) {
    throw Error('节点已切换，请重新接入后再试。');
  }
  return { token, ...n, rule: body.rule, count: body.count, selection: body.selection, subscription: body.subscription };
}

export function bindNode(session, body, result, uuid) {
  session.node = {
    uuid, accountId: result.accountId, zoneId: body.zoneId, subdomain: body.subdomain, host: result.hostname,
    projectName: result.projectName, kvId: result.kvId, reused: !!result.reused,
  };
}

export async function issueTemporary(session, { zoneId, confirm }, signal) {
  const zone = zoneFor(session, zoneId);
  const client = session.token;
  if (!(client instanceof CfOAuth) || !zone.canIssue || confirm !== zone.name || session.issuing || session.node) {
    throw Error('无法创建临时令牌，请核对账号、域名及令牌创建权限。');
  }
  session.issuing = true;
  try {
    const account = zone.accountId;
    const { result: groups } = await client.call(['accounts', 'tokens', 'permission-groups', 'list'], { account });
    const allow = (scope, id, names) => ({
      effect: 'allow', resources: { [scope + '.' + id]: '*' },
      permission_groups: names.map(name => {
        const group = groups.find(g => g.name === name && g.scopes.includes(scope));
        if (!group) throw Error('账号缺少 ' + name + ' 授权。');
        return { id: group.id };
      }),
    });
    const until = Date.now() + lifetime;
    const expires = new Date(until).toISOString();
    const name = 'Edgetunnel-' + randomBytes(5).toString('hex');
    const policies = [
      allow('com.cloudflare.api.account', account, ['Pages Write', 'Workers KV Storage Write']),
      allow('com.cloudflare.api.account.zone', zone.id, ['Zone Read', 'DNS Write']),
    ];
    signal?.throwIfAborted();
    const { result } = await client.call(['accounts', 'tokens', 'create', '--name', name, '--expires-on', expires,
      '--policies', JSON.stringify(policies)], { account });
    if (!result?.value || !result.id) throw Error('创建结果不明确，请在 Cloudflare 控制台核对后再试。');
    const temporary = { client, account, id: result.id, name };
    if (signal?.aborted || session.closed) {
      await revokeTemporary(temporary);
      throw Error('生成临时令牌已取消。');
    }
    session.zones = [{ ...zone, canIssue: false }];
    session.token = result.value;
    session.temporary = temporary;
    return { name, expires, zones: session.zones };
  } finally {
    session.issuing = false;
  }
}
