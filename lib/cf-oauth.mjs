import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Terminate only cf subprocesses started by this wizard when its CLI exits.
const children = new Set();
export function trackCf(child) {
  children.add(child);
  child.once('close', () => children.delete(child));
}
export function stopCf() {
  for (const child of children) if (child.exitCode === null && !child.killed) child.kill();
}

const runner = fileURLToPath(new URL('../scripts/cf-run.mjs', import.meta.url));
const profileName = 'edgetunnel-local';
const scope = ['account:read', 'zone:read', 'dns_records:read', 'dns_records:edit',
  'pages:read', 'pages:write', 'workers_kv:write'];
const validId = /^[a-f0-9]{32}$/i;

function cliError(err, stderr) {
  const status = Number(stderr.match(/\b([45]\d\d) [^\n]*HTTP\b/)?.[1]);
  const code = stderr.match(/\[(\d+)\]/)?.[1];
  let message = 'Cloudflare 请求未完成，请检查网络或重新连接。';
  if (err.killed) message = 'Cloudflare 请求超时，请核对当前状态后重试。';
  if (status === 401 || /not logged in|authentication required|cf auth login/i.test(stderr)) {
    message = 'Cloudflare 登录已失效，请重新连接。';
  } else if (status === 403) message = '当前账号没有这项权限，请检查授权范围。';
  else if (status === 404) message = '未找到对应的 Cloudflare 资源。';
  else if (status === 429) message = 'Cloudflare 请求过于频繁，请稍后重试。';
  else if (code === '8000119') message = 'Cloudflare 已阻止此项目发布，请联系 Cloudflare 核对。';
  return Object.assign(Error(message + (code ? '（' + code + '）' : '')), { status, code });
}

export function runCf(args, { profile, account, signal, timeout = 30000, text = false } = {}) {
  const env = { ...process.env, NO_COLOR: '1' };
  for (const key of ['CF_API_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_EMAIL',
    'CF_API_KEY', 'CF_API_EMAIL', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ZONE_ID']) delete env[key];
  if (account) env.CLOUDFLARE_ACCOUNT_ID = account;
  if (profile) env.CLOUDFLARE_AUTH_PROFILE = profile;
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [runner], {
      env, timeout, signal, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error) return reject(cliError(error, stderr));
      try {
        const meta = stderr.match(/^result_info: (\{.*\})/m);
        const result = text ? stdout : stdout.trim() ? JSON.parse(stdout) : null;
        resolve({ result, result_info: meta && JSON.parse(meta[1]) });
      } catch {
        reject(Error('无法解析 cf 的响应，请检查 CLI 版本。'));
      }
    });
    trackCf(child);
    child.stdin.on('error', () => {}); // child exit or cancellation is reported above
    child.stdin.end(JSON.stringify(args));
  });
}

const validLogin = info => info?.authenticated === true && info.tokenValid !== false &&
  /^OAuth/i.test(info.authSource) && !!info.profile?.name;
let loggingIn = false;

export async function connectCf({ interactive = false, signal, run = runCf } = {}) {
  const who = async profile => {
    try {
      const { result } = await run(['auth', 'whoami'], { profile, signal });
      if (validLogin(result)) return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.status >= 500 || error.status === 429) throw error;
    }
  };
  let info = await who() ?? await who(profileName);
  if (!info && interactive) {
    if (loggingIn) throw Error('已有授权窗口，请先完成或取消授权。');
    loggingIn = true;
    try {
      await run(['auth', 'create', profileName, '--browser', '--no-device', '--scopes', ...scope],
        { timeout: 180000, signal, text: true });
      info = await who(profileName);
    } catch {
      signal?.throwIfAborted();
      throw Error('授权未完成，请重试，或在终端运行 cf auth login 后重新连接。');
    } finally {
      loggingIn = false;
    }
  }
  if (!info) return null;
  return new CfOAuth(info, run);
}

export class CfOAuth {
  constructor(info, run = runCf) {
    this.profile = info.profile.name;
    this.accounts = new Set(info.accounts.map(account => account.id));
    this.scopes = new Set(info.scopes);
    this.run = run;
  }

  call(args, options = {}) {
    if (options.account && !this.accounts.has(options.account)) throw Error('该账号未授权。');
    return this.run(args, { ...options, profile: this.profile });
  }

  // Only explicit operations from cf-api are supported. No free-form command endpoint.
  api(path, { method = 'GET', body, signal } = {}) {
    const { pathname, searchParams } = new URL(path, 'https://api.cloudflare.com');
    const query = [];
    for (const [key, value] of searchParams) {
      if (!['per_page', 'page', 'status', 'name'].includes(key) || value.startsWith('-')) throw Error('无效查询参数。');
      query.push('--' + key.replace('_', '-'), value);
    }
    const parts = pathname.slice(1).split('/');
    const [type, id, service, resource, project, sub, tail] = parts;
    if (pathname === '/zones' && method === 'GET') return this.call(['zones', 'list', ...query], { signal });
    if (!validId.test(id)) throw Error('Cloudflare 资源 ID 无效。');
    if (type === 'zones' && service === 'dns_records' && parts.length === 3) {
      const args = method === 'POST' ? ['create', '--body', JSON.stringify(body)] : ['list', ...query];
      return this.call(['dns', 'records', ...args, '--zone', id], { signal });
    }
    const call = args => this.call(args, { account: id, signal });
    if (type === 'accounts' && parts.slice(2).join('/') === 'storage/kv/namespaces') {
      return call(method === 'POST' ? ['kv', 'namespaces', 'create', '--title', body.title] : ['kv', 'namespaces', 'list', ...query]);
    }
    if (type === 'accounts' && service === 'pages' && resource === 'projects') {
      if (!project) return call(method === 'POST' ? ['pages', 'create', '--body', JSON.stringify(body)] : ['pages', 'list', ...query]);
      if (!/^edt-pages-[a-z0-9-]+$/.test(project)) throw Error('Pages 项目名无效。');
      if (!sub) return call(method === 'PATCH' ? ['pages', 'edit', project, '--body', JSON.stringify(body)] : ['pages', 'get', project]);
      if (sub === 'domains') return call(method === 'POST'
        ? ['pages', 'domains', 'create', project, '--name', body.name]
        : ['pages', 'domains', 'list', '--project-name', project, ...query]);
      if (sub === 'deployments' && /^[a-f0-9-]+$/i.test(tail))
        return call(['pages', 'deployments', 'get', tail, '--project-name', project]);
    }
    throw Error('当前 cf 版本不支持这项操作，请改用手动 Token。');
  }

  async kv(account, namespace, key, value) {
    if (!validId.test(namespace) || !['config.json', 'ADD.txt', 'ADD.services.json'].includes(key)) throw Error('KV 资源无效。');
    const read = value === undefined;
    const args = ['kv', 'keys', read ? 'get' : 'put', key, '--namespace-id', namespace];
    if (!read) args.push('--body', value);
    try {
      const response = await this.call(args, { account, text: true });
      return read ? response.result : true;
    } catch (error) {
      if (read && (error.status === 404 || error.code === '10009')) return null;
      throw error;
    }
  }
}
