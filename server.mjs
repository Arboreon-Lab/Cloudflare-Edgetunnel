/**
 * 本地 Express 服务：托管 web/ 前端 + /api/* 端点。
 * Token 仅存内存，不落盘、不打日志。
 *
 * 启动：npm start  →  http://localhost:3000
 */
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyToken, listZones, getPagesProject, listPagesDomains, canAccess } from './lib/cf-api.mjs';
import { deploy } from './lib/deploy.mjs';
import { buildCandidates, testBatch, toADDContent } from './lib/optimize-ips.mjs';
import { FILTER_RULES, rankByRule } from './lib/filter-rules.mjs';
import { MD5MD5, genUUID } from './lib/md5.mjs';
import { saveOptimizedAddresses } from './lib/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const app = express();
app.use(express.json());

// 静态托管前端
app.use(express.static(path.join(ROOT, 'web')));

/** 统一异步错误包装 */
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  res.status(400).json({ success: false, error: e.message || String(e), cfErrors: e.cfErrors });
});

/* ---------------- 端点 ---------------- */

/** 验证 token + 列 zones + 探测权限 */
app.post('/api/verify-token', wrap(async (req, res) => {
  const { token } = req.body || {};
  if (!token) throw new Error('缺少 token');
  const v = await verifyToken(token);
  if (v.status !== 'active') throw new Error('Token 不可用');
  const zones = await listZones(token);
  // 能列出域名不代表 Token 能访问该域名的 DNS 记录。
  const dnsChecks = await Promise.all(zones.map((z) =>
    canAccess(token, `/zones/${z.id}/dns_records?per_page=1`)));
  const dnsZones = zones.filter((_, index) => dnsChecks[index]);

  const candidates = dnsZones.length ? dnsZones : zones;
  const accountIds = new Set(candidates.map((z) => z.account?.id).filter(Boolean));
  if (!accountIds.size && v.account_id) accountIds.add(v.account_id);

  const accountProbes = [
    ['Account · Workers Scripts · Edit', 'workers/scripts'],
    ['Account · Workers KV Storage · Edit', 'storage/kv/namespaces'],
    ['Account · Cloudflare Pages · Edit', 'pages/projects'],
  ];
  const accountChecks = new Map(await Promise.all([...accountIds].map(async (id) => [
    id,
    await Promise.all(accountProbes.map(async ([name, path]) => [
      name, await canAccess(token, `/accounts/${id}/${path}`),
    ])),
  ])));
  const usableZones = dnsZones.filter((z) =>
    accountChecks.get(z.account?.id)?.every(([, ok]) => ok));
  const accountId = usableZones[0]?.account.id || accountIds.values().next().value;
  const perms = {
    'Zone · Zone · Read': zones.length ? true : null,
    'Zone · DNS · Edit': zones.length ? dnsZones.length > 0 : null,
    ...Object.fromEntries(accountChecks.get(accountId) || []),
  };
  const missing = Object.entries(perms).filter(([, ok]) => ok === false).map(([k]) => k);

  if (!zones.length) {
    // 没有域名可选就无法继续，但把已探测到的权限一并返回，前端照常渲染权限清单
    const why = v.account_owned
      ? 'Token 有效（账户所有 API Token），但看不到任何域名：请确认它有 Zone · Zone · Read 权限，且账号下已有状态为 Active 的域名。'
      : 'Token 有效，但账号下没有状态为 Active 的域名，无法部署。';
    res.json({ success: false, error: why, accountId, zones: [], perms, missing });
    return;
  }

  res.json({
    success: true,
    accountId,
    zones: usableZones.map((z) => ({
      id: z.id, name: z.name, status: z.status, accountId: z.account.id,
    })),
    perms,
    missing,
  });
}));

/** 生成 UUID */
app.post('/api/uuid', (req, res) => res.json({ success: true, uuid: genUUID() }));

/**
 * 返回当前已部署 Pages 项目的 UUID（向导预填用）。
 * 重新部署时沿用该 UUID，避免擅自生成新 UUID 导致在用订阅/节点全部失效。
 * 项目不存在（首次部署）返回 uuid=null。
 */
app.post('/api/deployed-uuid', wrap(async (req, res) => {
  const { token, accountId, projectName } = req.body || {};
  if (!token || !accountId) throw new Error('缺少 token 或 accountId');
  if (!projectName) { res.json({ success: true, uuid: null, uncertain: false }); return; }
  let proj = null, uncertain = false;
  try {
    // 8s 超时：api.cloudflare.com 在国内会抖动，避免接口一直挂起
    proj = await Promise.race([
      getPagesProject(token, accountId, projectName),
      new Promise((_, rej) => setTimeout(() => rej(new Error('查询超时')), 8000)),
    ]);
  } catch (e) {
    // e.status===404 = 项目确实不存在（首次部署，确定无 UUID）；
    // 其余（网络错误/超时，无 status）= 查不了，标记 uncertain，前端不可盲目生成新 UUID
    uncertain = e.status !== 404;
  }
  const uuid = proj?.deployment_configs?.production?.env_vars?.UUID?.value || null;
  res.json({ success: true, uuid, uncertain });
}));

/** 算订阅 token + 返回订阅/后台 URL */
app.post('/api/subscription', wrap(async (req, res) => {
  const { host, uuid } = req.body || {};
  if (!host || !uuid) throw new Error('缺少 host 或 uuid');
  const token = MD5MD5(host + uuid);
  res.json({
    success: true,
    token,
    subscription: `https://${host}/sub?token=${token}`,
    admin: `https://${host}/${uuid}`,
    password: uuid,
  });
}));

/** 部署（SSE 流式进度） */
app.post('/api/deploy', (req, res) => {
  const { token, zoneId, zoneName, subdomain, uuid } = req.body || {};
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  deploy({
    token, zoneId, zoneName, subdomain, uuid,
    onProgress: (e) => send(e),
  }).then((result) => {
    send({ step: 'result', status: 'ok', message: '部署完成', result });
    res.end();
  }).catch((e) => {
    send({ step: 'error', status: 'error', message: e.message || String(e), cfErrors: e.cfErrors });
    res.end();
  });
});

/** 可选的筛选规则（第 4 步下拉框数据源） */
app.get('/api/rules', (req, res) => {
  res.json({
    success: true,
    rules: Object.entries(FILTER_RULES).map(([key, { label, hint, stages }]) => ({ key, label, hint, stages })),
  });
});

/**
 * 优选 IP 测速 + 按规则筛选 + 写入 KV（SSE 流式进度）
 * body.rule = 筛选规则（lib/filter-rules.mjs FILTER_RULES 的键），默认 latency
 */
app.post('/api/optimize-ips', (req, res) => {
  const { token, accountId, kvId, host, uuid, count = 30, rule = 'latency' } = req.body || {};
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  if (!token || !accountId || !kvId || !host || !uuid) {
    send({ type: 'error', message: '缺少参数（token/accountId/kvId/host/uuid）' });
    return res.end();
  }
  if (!Number.isInteger(count) || count < 1 || count > 30) {
    send({ type: 'error', message: '优选 IP 数量应为 1 至 30 的整数' });
    return res.end();
  }
  if (typeof rule !== 'string' || !Object.hasOwn(FILTER_RULES, rule)) {
    send({ type: 'error', message: `未知筛选规则：${rule}` });
    return res.end();
  }

  (async () => {
    const stages = FILTER_RULES[rule].stages.length;
    const ips = buildCandidates(16);
    send({ type: 'stage', stage: 'latency', label: 'TLS 握手延迟', index: 1, total: stages, count: ips.length });
    const ranked = await testBatch(ips, {
      concurrency: 50,
      sni: host,
      onProgress: (done, total) => {
        if (done % 20 === 0 || done === total) send({ type: 'progress', stage: 'latency', done, total });
      },
    });
    send({ type: 'tested', reachable: ranked.length });

    // 按用户选择的规则继续实测并排序（latency 规则直接沿用延迟排序）
    let stage = 'latency';
    const list = await rankByRule(ranked, {
      rule, host, uuid, count,
      onStage: (s) => { stage = s.stage; send({ type: 'stage', ...s }); },
      onProgress: (done, total) => send({ type: 'progress', stage, done, total }),
      onSummary: (s) => send({ type: 'filter', rule, ...s }),
    });
    if (!list.length) throw new Error('没有符合规则的 IP');

    const top = list.slice(0, count);
    const addContent = toADDContent(top, count);
    await saveOptimizedAddresses(token, accountId, kvId, addContent, () => {
      send({ type: 'add-written', count: top.length });
    });
    send({ type: 'config-updated' });
    send({
      type: 'result',
      rule,
      top: top.map((r, i) => ({
        ip: r.ip, ms: Math.round(r.ms), rank: i + 1,
        name: r.name || null, region: r.region || null,
        mbps: Number.isFinite(r.mbps) ? Math.round(r.mbps * 100) / 100 : null,
        score: Number.isFinite(r.score) ? r.score : null,
        services: Object.fromEntries(Object.entries(r.services || {}).map(([k, v]) => [k, { ok: !!v.ok, ms: v.ms, tag: !!v.tag }])),
      })),
    });
    res.end();
  })().catch((e) => {
    send({ type: 'error', message: e.message || String(e) });
    res.end();
  });
});

/** 查状态：Pages 项目、自定义域、节点数。按前端契约显式塑形。 */
app.post('/api/status', wrap(async (req, res) => {
  const { token, accountId, projectName, host, uuid } = req.body || {};
  const out = { project: null, domains: [] };

  if (projectName) {
    try {
      const proj = await getPagesProject(token, accountId, projectName);
      if (proj) out.project = { name: proj.name, subdomain: proj.subdomain || '' };
    } catch { /* 项目不存在或无权限 */ }
    try {
      const domains = await listPagesDomains(token, accountId, projectName);
      out.domains = (domains || []).map((d) => ({ name: d.name, status: d.status }));
    } catch { /* 忽略 */ }
  }

  if (host && uuid) {
    try {
      const subToken = MD5MD5(host + uuid);
      const r = await fetch(`https://${host}/sub?token=${subToken}`, {
        headers: { 'User-Agent': 'clash.meta' },
        signal: AbortSignal.timeout(15000),
      });
      const text = await r.text();
      out.nodeCount = (text.match(/^\s+- \{/gm) || []).length;
    } catch (e) { out.nodeError = e.message; }
  }
  res.json({ success: true, ...out });
}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n  ▸ Cloudflare-Edgetunnel 配置工具已启动`);
  console.log(`  ▸ 浏览器打开：http://localhost:${PORT}\n`);
});
