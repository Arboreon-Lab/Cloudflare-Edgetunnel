import express from 'express';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { normalizeClashExport } from './lib/clash-export.mjs';
import { getPagesProject, listPagesDomains } from './lib/cf-api.mjs';
import { deploy } from './lib/deploy.mjs';
import { findExistingNode } from './lib/existing-node.mjs';
import { readSelection } from './lib/subscription-sync.mjs';
import { FILTER_RULES } from './lib/filter-rules.mjs';
import { optimize } from './lib/optimize.mjs';
import { checkSubscriptionExits } from './lib/subscription-exits.mjs';
import { MD5MD5, genUUID } from './lib/md5.mjs';

import { authenticate, authorizeOperation, bindNode, disconnect, getSession, issueTemporary } from './lib/wizard-auth.mjs';
import { connectCf } from './lib/cf-oauth.mjs';

export const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  const host = req.headers.host || '';
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return res.sendStatus(403);
  res.set({ 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'" });
  if (req.method === 'POST' && (req.headers.origin !== 'http://' + host || !req.is('application/json'))) {
    return res.status(403).json({ success: false, error: '请在本机向导中操作。' });
  }
  next();
});
app.use(express.json());
app.use(express.static(fileURLToPath(new URL('./web', import.meta.url))));
app.use((error, _req, res, _next) => res.status(400).json({ success: false, error: '请求格式不正确。' }));

function post(path, handle) {
  app.post('/api/' + path, async (req, res) => {
    try {
      const key = req.get('X-Edgetunnel-Session');
      const session = getSession(key);
      const connecting = ['auth/connect', 'verify-token'].includes(path);
      if (!session && !connecting) return res.status(401).json({ success: false, error: '会话已过期，请重新连接。' });
      const data = await handle(connecting ? req.body : authorizeOperation(path, req.body, session), res, session);
      if ((connecting && data.session) || path === 'auth/disconnect') {
        const warning = await disconnect(key);
        if (warning) data.warning = warning;
      }
      if (!res.headersSent) res.json({ success: true, ...data });
    } catch (error) {
      if (!res.headersSent) res.status(400).json({ success: false, error: error.message });
    }
  });
}

app.get('/api/auth/info', async (_req, res) => {
  const connected = !!await connectCf().catch(() => null);
  res.json({ connected });
});
post('auth/connect', async (_, res) => {
  const ctrl = new AbortController();
  res.once('close', () => ctrl.abort());
  return authenticate(undefined, ctrl.signal);
});
post('verify-token', ({ token }) => authenticate(typeof token === 'string' ? token.trim() : ''));
post('auth/disconnect', () => ({}));
post('auth/temporary', (body, res, session) => {
  const ctrl = new AbortController();
  res.once('close', () => ctrl.abort());
  return issueTemporary(session, body, ctrl.signal);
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

post('existing-node', async (body, _res, session) => {
  const data = await findExistingNode(body, { expectedUuid: body.expectedUuid });
  bindNode(session, body, data.result, data.uuid);
  return data;
});
post('subscription', ({ host, uuid }) => {
  if (!host || !uuid) throw Error('缺少 host 或 uuid');
  const token = MD5MD5(host + uuid);
  return { subscription: `https://${host}/sub?token=${token}` };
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
      const subscription = await readSelection(host, uuid, body.selection);
      yaml = normalizeClashExport(subscription.text);
      return subscription.nodeCount;
    },
  });
  res.attachment(result.hostname + '.yaml').type('application/yaml').send(yaml);
});

post('status', async ({ token, accountId, projectName, host, uuid, selection }) => {
  const [project, domains, count] = await Promise.all([
    projectName ? getPagesProject(token, accountId, projectName).catch(e => e.status === 404 ? null : undefined) : null,
    projectName ? listPagesDomains(token, accountId, projectName).catch(() => null) : [],
    host && uuid ? readSelection(host, uuid, selection).then(({ nodeCount }) => ({ nodeCount }),
      error => ({ nodeError: error.message })) : {},
  ]);
  const custom = new Map((domains ?? []).map(d => [d.name, d]));
  if (host && !custom.has(host) && project?.domains?.includes(host)) custom.set(host, { name: host });
  return {
    project: project && { name: project.name, subdomain: project.subdomain },
    projectUnknown: project === undefined,
    domains: [...custom.values()], domainsUnknown: domains === null && !custom.size,
    ...count,
  };
});

app.get('/api/rules', (_req, res) => res.json({
  success: true, rules: Object.entries(FILTER_RULES).map(([key, rule]) => ({ key, ...rule })),
}));

function stream(path, handle) {
  post(path, async (body, res, session) => {
    res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    res.flushHeaders();
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const send = event => {
      if (!res.destroyed) res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    try {
      send(await handle(body, send, controller.signal, session));
    } catch (error) {
      const detail = path === 'deploy'
        ? { step: 'error', status: 'error', userMessage: error.userMessage }
        : { type: 'error' };
      send({ ...detail, message: error.message });
    } finally {
      res.end();
    }
  });
}

stream('deploy', async (body, onProgress, signal, session) => {
  const result = await deploy({ ...body, onProgress, signal });
  bindNode(session, body, result, body.uuid);
  return { step: 'result', status: 'ok', message: '部署完成', result };
});
stream('check-exits', (body, send, signal) => checkSubscriptionExits(body, send, signal));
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

if (import.meta.main) {
  const port = Number(process.env.PORT || 3000);
  const server = app.listen(port, '127.0.0.1', () => console.log(`Cloudflare-Edgetunnel 配置工具已启动 http://localhost:${server.address().port}`));
}
