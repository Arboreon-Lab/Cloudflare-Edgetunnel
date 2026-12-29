import { getPagesDeployment, getPagesProject, listPagesDomains, listZones } from './cf-api.mjs';
import { readClashProfile } from './clash-export.mjs';
import { isDomainActive } from './readiness.mjs';
import { MD5MD5 } from './md5.mjs';

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function matchesNode(proxy, host, uuid) {
  return proxy?.type === 'vless' && proxy.network === 'ws' && proxy.tls === true &&
    proxy.uuid === uuid && proxy.servername === host &&
    proxy['ws-opts']?.headers?.Host === host && proxy['ws-opts']?.path === '/';
}

export function countClashNodes(text, expected) {
  const proxies = readClashProfile(text).config?.proxies;
  if (!Array.isArray(proxies)) return 0;
  // Legacy profiles can use other transports. A new deployment must serve our own.
  const valid = proxies.filter(p => typeof p?.name === 'string' && p.name.trim());
  if (expected && (valid.length !== proxies.length || !valid.every(p =>
    matchesNode(p, expected.host, expected.uuid) && typeof p.server === 'string' && p.server.trim() &&
    Number.isInteger(p.port) && p.port > 0 && p.port <= 65535))) return 0;
  return valid.length;
}

export async function fetchClashSubscription(host, uuid, request = fetch, { signal, deployed = false } = {}) {
  if (typeof host !== 'string' || !host.includes('.') || !host.split('.').every(label => DNS_LABEL.test(label))) {
    throw new Error('节点域名格式不正确。');
  }
  const url = new URL('https://' + host + '/sub');
  url.searchParams.set('token', MD5MD5(host + uuid));
  url.searchParams.set('clash', '');
  signal?.throwIfAborted();
  let response, text;
  try {
    const timeout = AbortSignal.timeout(12000);
    response = await request(url, {
      headers: { 'User-Agent': 'clash.meta' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      cache: 'no-store',
      redirect: 'error',
    });
    if (response.ok) text = await response.text();
    else await response.body?.cancel();
  } catch {
    signal?.throwIfAborted();
    throw new Error('暂时无法读取现有节点的订阅，请检查域名、HTTPS 和本机网络。');
  }
  signal?.throwIfAborted();
  if (!response.ok) {
    throw new Error('现有节点的订阅返回 HTTP ' + response.status + '，暂不能继续接入。');
  }
  const nodeCount = countClashNodes(text, deployed ? { host, uuid } : undefined);
  if (!nodeCount) throw new Error('订阅未返回可识别的 Clash 节点，请检查已发布版本和订阅配置。');
  return { text, nodeCount };
}

export async function readExistingSubscription(host, uuid, request = fetch) {
  return (await fetchClashSubscription(host, uuid, request)).nodeCount;
}

export async function readDeployedSubscription(host, uuid, signal, request = fetch) {
  return (await fetchClashSubscription(host, uuid, request, { signal, deployed: true })).nodeCount;
}

export async function findExistingNode({ token, zoneId, subdomain }, {
  zones = listZones, project = getPagesProject, deployment = getPagesDeployment, readSubscription = readExistingSubscription,
  expectedUuid, domains = listPagesDomains, readDeployed = readDeployedSubscription,
} = {}) {
  if (!token || !zoneId || typeof subdomain !== 'string' || !DNS_LABEL.test(subdomain)) {
    throw new Error('请选择已授权的域名并填写有效子域名。');
  }
  const zone = (await zones(token)).find(z => z.id === zoneId);
  if (!zone?.account?.id || !zone.name) throw new Error('当前令牌无法读取该域名所属账号。');

  const accountId = zone.account.id;
  const label = subdomain.toLowerCase();
  const hostname = label + '.' + zone.name;
  const projectName = 'edt-pages-' + label;
  let pages;
  try {
    pages = await project(token, accountId, projectName);
  } catch (error) {
    if (error.status === 404) throw new Error('没有找到与该子域对应的 Pages 项目。首次使用请完成部署。');
    throw error;
  }
  if (!pages.domains?.includes(hostname)) {
    throw new Error('该自定义域未绑定到此 Pages 项目，请核对所选域名和子域。');
  }

  let active = pages.canonical_deployment;
  if (
    active?.environment !== 'production' ||
    active.latest_stage?.name !== 'deploy' ||
    active.latest_stage?.status !== 'success' ||
    !active.id
  ) {
    throw new Error('未发现已成功上线的生产部署。请先在 Cloudflare 控制台检查项目状态。');
  }
  if (!active.env_vars?.UUID?.value || !active.kv_namespaces?.KV?.namespace_id) {
    active = await deployment(token, accountId, projectName, active.id);
  }
  const uuid = active.env_vars?.UUID?.value;
  const kvId = active.kv_namespaces?.KV?.namespace_id;
  if (!UUID.test(uuid || '') || !kvId) {
    throw new Error('线上版本缺少可读取的节点 UUID 或 KV 绑定，暂不能自动接入。');
  }
  if (expectedUuid !== undefined) {
    if (uuid !== expectedUuid) throw Error('线上版本的 UUID 已变更，请返回配置页重新核对。');
    const records = await domains(token, accountId, projectName);
    if (!isDomainActive(records.find(d => d.name === hostname)?.status)) {
      throw Error('自定义域尚未生效，请稍后重新检测。');
    }
  }
  const nodeCount = expectedUuid === undefined
    ? await readSubscription(hostname, uuid) : await readDeployed(hostname, uuid);
  return { uuid, result: { accountId, projectName, hostname, kvId, nodeCount, reused: true } };
}
