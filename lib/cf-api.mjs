import { CfOAuth } from './cf-oauth.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { ProxyAgent, fetch as proxyFetch } from 'undici';

const API = 'https://api.cloudflare.com/client/v4';
const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
  .map(key => process.env[key]).find(Boolean);
const dispatcher = proxy && new ProxyAgent(proxy);
let preferProxy = false;

// Proxy preference applies only to Cloudflare management requests. Never
// replay resource creation when the server may already have accepted it.
async function request(token, path, { method = 'GET', body, type, signal, retries } = {}) {
  const headers = { Authorization: 'Bearer ' + token };
  if (body !== undefined) headers['Content-Type'] = type || 'application/json';
  const data = type || body === undefined ? body : JSON.stringify(body);
  const retryCount = retries ?? (method === 'POST' ? 0 : 1);
  for (let attempt = 0; ; attempt++) {
    const viaProxy = dispatcher && preferProxy;
    const options = { method, headers, body: data, signal: signal ?? AbortSignal.timeout(20000), redirect: 'error' };
    try {
      return viaProxy
        ? await proxyFetch(API + path, { ...options, dispatcher })
        : await fetch(API + path, options);
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= retryCount) {
        const reason = error.cause?.code || error.cause?.message || error.message;
        throw Error('Cloudflare API ' + path + ' 网络错误：' + reason, { cause: error });
      }
      if (dispatcher) preferProxy = !viaProxy;
      if (!dispatcher || attempt) await delay(500 * (attempt + 1), undefined, { signal });
    }
  }
}

async function cf(token, path, options) {
  if (token instanceof CfOAuth) return token.api(path, options);
  const response = await request(token, path, options);
  const data = await response.json().catch(() => null);
  if (response.ok && data?.success) return data;
  const errors = data?.errors ?? [];
  const detail = errors.map(e => `[${e.code}] ${e.message}`).join('；') || 'HTTP ' + response.status;
  throw Object.assign(Error(`Cloudflare API ${path} 失败：${detail}`), {
    status: response.status, cfPath: path, cfErrors: errors,
  });
}

async function list(token, path, options) {
  const rows = [];
  const separator = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    options?.signal?.throwIfAborted();
    const { result, result_info: info } = await cf(token, path + separator + 'per_page=' + (path.includes('/pages/') ? 10 : 50) + '&page=' + page, options);
    rows.push(...result);
    if (!result.length || !info || rows.length >= info.total_count || page >= info.total_pages ||
        (info.total_count == null && info.total_pages == null)) return rows;
  }
}

async function verifyToken(token) {
  try {
    return (await cf(token, '/user/tokens/verify')).result;
  } catch (error) {
    if (!error.cfErrors?.length) throw error;
    // Account-owned tokens have a different verification endpoint.
    const accounts = await list(token, '/accounts').catch(() => []);
    for (const { id } of accounts) {
      const data = await cf(token, `/accounts/${id}/tokens/verify`).catch(() => null);
      if (data?.result?.status === 'active') return { ...data.result, account_owned: true, account_id: id };
    }
    throw error;
  }
}

// Keep Cloudflare paths, provider messages and credentials out of the wizard and CLI.
function accessError(error) {
  if (error.status === 429) return Error('Cloudflare 请求过于频繁，请稍后重试。');
  if (error.status === 403) return Error('Cloudflare 拒绝访问，请检查 Token 是否有效及域名授权范围。');
  if (error.status === 400 || error.status === 401) return Error('Token 无效或已过期，请重新复制完整的 API Token。');
  return Error('暂时无法连接 Cloudflare，请检查网络后重试。');
}

export async function verifyAccess(token) {
  if (token instanceof CfOAuth) {
    const zones = (await listZones(token)).filter(zone => token.accounts.has(zone.account?.id));
    return { verified: { status: 'active' }, zones };
  }
  if (typeof token !== 'string' || !token || /\s/.test(token)) throw Error('请粘贴完整的 Cloudflare API Token。');
  const [verified, zones] = await Promise.all([verifyToken(token), listZones(token)])
    .catch(error => { throw accessError(error); });
  if (verified.status !== 'active') throw Error('Token 未生效或已过期，请检查有效期。');
  return { verified, zones };
}

export async function canAccess(token, path) {
  try {
    await cf(token, path);
    return true;
  } catch (error) {
    if (error.status === 401 || error.status === 403) return false;
    throw accessError(error);
  }
}
export const listZones = token => list(token, '/zones?status=active');
const kv = account => `/accounts/${account}/storage/kv/namespaces`;
const valuePath = (account, ns, key) => `${kv(account)}/${ns}/values/${encodeURIComponent(key)}`;
export const listKV = (token, account) => list(token, kv(account));
export const createKV = (token, account, title) =>
  cf(token, kv(account), { method: 'POST', body: { title } }).then(data => data.result);

export async function getKVValue(token, account, ns, key) {
  if (token instanceof CfOAuth) return token.kv(account, ns, key);
  const res = await request(token, valuePath(account, ns, key), { retries: 3 });
  if (res.ok) return res.text();
  await res.body?.cancel();
  if (res.status === 404) return null;
  throw Error(`读 KV ${key} 失败：HTTP ${res.status}`);
}

export async function putKVValue(token, account, ns, key, body, type = 'text/plain') {
  if (token instanceof CfOAuth) return token.kv(account, ns, key, body);
  const res = await request(token, valuePath(account, ns, key), { method: 'PUT', body, type, retries: 3 });
  await res.body?.cancel();
  if (!res.ok) throw Error(`写 KV ${key} 失败：HTTP ${res.status}`);
  return true;
}

const pages = account => `/accounts/${account}/pages/projects`;
const result = response => response.result;
export const createPagesProject = (token, account, name, branch = 'main') =>
  cf(token, pages(account), { method: 'POST', body: { name, production_branch: branch } }).then(result);
export const getPagesProject = (token, account, name, signal) =>
  cf(token, `${pages(account)}/${name}`, { signal }).then(result);
export const getPagesDeployment = (token, account, name, id) =>
  cf(token, `${pages(account)}/${name}/deployments/${id}`).then(result);
export const patchPagesSettings = (token, account, name, deployment_configs) =>
  cf(token, `${pages(account)}/${name}`, { method: 'PATCH', body: { deployment_configs } }).then(result);
export const listPagesDomains = (token, account, project, signal) =>
  list(token, `${pages(account)}/${project}/domains`, {
    signal: signal && AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
export const bindPagesDomain = (token, account, project, name) =>
  cf(token, `${pages(account)}/${project}/domains`, { method: 'POST', body: { name } }).then(result);
export const getPagesUploadToken = (token, account, project) =>
  cf(token, `${pages(account)}/${project}/upload-token`).then(data => data.result.jwt);
export const pagesAssets = (jwt, action, body) =>
  cf(jwt, '/pages/assets/' + action, { method: 'POST', body, retries: 1, signal: AbortSignal.timeout(60000) }).then(result);
export const listDNSRecords = (token, zone, name) =>
  cf(token, `/zones/${zone}/dns_records` + (name ? '?name=' + encodeURIComponent(name) : '')).then(result);
export const createDNSRecord = (token, zone, { type, name, content, proxied = true }) =>
  cf(token, `/zones/${zone}/dns_records`, { method: 'POST', body: { type, name, content, proxied } }).then(result);
