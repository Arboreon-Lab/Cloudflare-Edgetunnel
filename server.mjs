import express from 'express';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { normalizeClashExport } from './lib/clash-export.mjs';
import { verifyToken, listZones, getPagesProject, listPagesDomains, canAccess } from './lib/cf-api.mjs';
import { deploy } from './lib/deploy.mjs';
import { fetchClashSubscription, findExistingNode, readExistingSubscription } from './lib/existing-node.mjs';
import { FILTER_RULES } from './lib/filter-rules.mjs';
import { optimize } from './lib/optimize.mjs';
import { checkSubscriptionExits } from './lib/subscription-exits.mjs';
import { MD5MD5, genUUID } from './lib/md5.mjs';

const app = express();
app.use(express.json());
app.use(express.static(fileURLToPath(new URL('./web', import.meta.url))));
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

function post(path, handle) {
  app.post('/api/' + path, async (req, res) => {
    try {
      const data = await handle(req.body ?? {}, res);
      if (!res.headersSent) res.json({ success: true, ...data });
    } catch (error) {
      if (!res.headersSent) res.status(400).json({ success: false, error: error.message, cfErrors: error.cfErrors });
    }
  });
}

const accountProbes = [
  ['Account · Workers Scripts · Edit', 'workers/scripts'],
  ['Account · Workers KV Storage · Edit', 'storage/kv/namespaces'],
  ['Account · Cloudflare Pages · Edit', 'pages/projects'],
];

post('verify-token', async ({ token }) => {
  if (!token) throw Error('缺少 token');
  const [verified, zones] = await Promise.all([verifyToken(token), listZones(token)]);
  if (verified.status !== 'active') throw Error('Token 不可用');
  const accountIds = new Set(zones.map(zone => zone.account?.id).filter(Boolean));
  if (!accountIds.size && verified.account_id) accountIds.add(verified.account_id);

  const [dns, checks] = await Promise.all([
    Promise.all(zones.map(zone => canAccess(token, '/zones/' + zone.id + '/dns_records?per_page=1'))),
    Promise.all([...accountIds].map(async id => {
      const results = await Promise.all(accountProbes.map(async ([name, path]) =>
        [name, await canAccess(token, '/accounts/' + id + '/' + path)]));
      return [id, results];
    })),
  ]);
  const accounts = new Map(checks);
  const usable = zones.filter((zone, i) => dns[i] && accounts.get(zone.account?.id)?.every(([, ok]) => ok));
  const accountId = usable[0]?.account.id ?? zones.find((_, i) => dns[i])?.account?.id ?? checks[0]?.[0];
  const perms = {
    'Zone · Zone · Read': zones.length ? true : null,
    'Zone · DNS · Edit': zones.length ? dns.some(Boolean) : null,
    ...Object.fromEntries(accounts.get(accountId) ?? []),
  };
  const missing = Object.keys(perms).filter(name => perms[name] === false);
  const result = { accountId, perms, missing, zones: usable.map(({ id, name, status, account }) =>
    ({ id, name, status, accountId: account.id })) };
  if (zones.length) return result;
  const error = verified.account_owned
    ? '账户令牌有效，但没有可见域名。请检查 Zone Read 权限以及域名是否为 Active。'
    : 'Token 有效，但账号下没有状态为 Active 的域名，无法部署。';
  return { ...result, success: false, error };
});

post('uuid', () => ({ uuid: genUUID() }));
post('deployed-uuid', async ({ token, accountId, projectName }) => {
  if (!token || !accountId) throw Error('缺少 token 或 accountId');
  if (!projectName) return { uuid: null, uncertain: false };
  try {
    const project = await getPagesProject(token, accountId, projectName, AbortSignal.timeout(8000));
    const uuid = project.deployment_configs?.production?.env_vars?.UUID?.value ?? null;
    return { uuid, uncertain: !uuid };
  } catch (error) {
    return { uuid: null, uncertain: error.status !== 404 };
  }
});

post('existing-node', body => findExistingNode(body));
post('subscription', ({ host, uuid }) => {
  if (!host || !uuid) throw Error('缺少 host 或 uuid');
  const token = MD5MD5(host + uuid);
  return { token, subscription: `https://${host}/sub?token=${token}` };
});
post('subscription/qr', async ({ subscription }, res) => {
  if (typeof subscription !== 'string' || subscription.length > 400 ||
      !/^https:\/\/[a-z0-9.-]+\/sub\?token=[a-f0-9]{32}$/i.test(subscription)) {
    throw Error('订阅地址无效，请重新接入节点。');
  }
  const png = await QRCode.toBuffer(subscription, { width: 300, margin: 4, errorCorrectionLevel: 'M' });
  res.type('png').send(png);
});
post('subscription/file', async (body, res) => {
  let yaml;
  const { result } = await findExistingNode(body, {
    async readSubscription(host, uuid) {
      const subscription = await fetchClashSubscription(host, uuid);
      yaml = normalizeClashExport(subscription.text);
      return subscription.nodeCount;
    },
  });
  res.attachment(result.hostname + '.yaml').type('application/yaml').send(yaml);
});

post('status', async ({ token, accountId, projectName, host, uuid }) => {
  const [project, domains, count] = await Promise.all([
    projectName ? getPagesProject(token, accountId, projectName).catch(() => null) : null,
    projectName ? listPagesDomains(token, accountId, projectName).catch(() => []) : [],
    host && uuid ? readExistingSubscription(host, uuid).then(nodeCount => ({ nodeCount }),
      error => ({ nodeError: error.message })) : {},
  ]);
  return { project: project && { name: project.name, subdomain: project.subdomain }, domains: domains ?? [], ...count };
});

app.get('/api/rules', (_req, res) => res.json({
  success: true, rules: Object.entries(FILTER_RULES).map(([key, rule]) => ({ key, ...rule })),
}));

function stream(path, handle) {
  post(path, async (body, res) => {
    res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    res.flushHeaders();
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const send = event => {
      if (!res.destroyed) res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    try {
      send(await handle(body, send, controller.signal));
    } catch (error) {
      const detail = path === 'deploy'
        ? { step: 'error', status: 'error', userMessage: error.userMessage, cfErrors: error.cfErrors }
        : { type: 'error' };
      send({ ...detail, message: error.message });
    } finally {
      res.end();
    }
  });
}

stream('deploy', async (body, onProgress) => {
  const result = await deploy({ ...body, onProgress });
  return { step: 'result', status: 'ok', message: '部署完成', result };
});
stream('check-exits', checkSubscriptionExits);
stream('optimize-ips', async (body, send, signal) => {
  const top = await optimize(body, send, signal);
  return {
    type: 'result', rule: body.rule ?? 'latency',
    top: top.map(({ ip, ms, name, region, colo, mbps, stability, services }, i) => ({
      ip, ms: Math.round(ms), rank: i + 1, name, region: region || null, colo: colo || null, stability,
      mbps: Number.isFinite(mbps) ? Math.round(mbps * 100) / 100 : null,
      services: Object.fromEntries(Object.entries(services).map(([key, s]) =>
        [key, { ok: !!s.ok, ms: s.ms, tag: !!s.tag, stable: s.stable }])),
    })),
  };
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Cloudflare-Edgetunnel 配置工具已启动 http://localhost:${port}`));
