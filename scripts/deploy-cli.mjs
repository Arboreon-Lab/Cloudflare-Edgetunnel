#!/usr/bin/env node
/**
 * 命令行部署入口（复用 lib/deploy.mjs + lib/optimize-ips.mjs）。
 *
 * 用法：
 *   CF_API_TOKEN=xxx node scripts/deploy-cli.mjs --zone=yourdomain.com [--subdomain=cloudflare-edgetunnel] [--uuid=<uuid>] [--optimize] [--rule=latency|speed|google|openai|gemini|twitter|balanced]
 */
import { deploy } from '../lib/deploy.mjs';
import { buildCandidates, testBatch, toADDContent } from '../lib/optimize-ips.mjs';
import { FILTER_RULES, rankByRule } from '../lib/filter-rules.mjs';
import { verifyToken, listZones, listKV, getPagesProject } from '../lib/cf-api.mjs';
import { saveOptimizedAddresses } from '../lib/config.mjs';
import { MD5MD5, genUUID } from '../lib/md5.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [, k, v] = a.match(/^--([^=]+)(?:=(.*))?$/) || [];
    return [k, v ?? true];
  }),
);

const token = process.env.CF_API_TOKEN;
if (!token) { console.error('缺少 CF_API_TOKEN 环境变量'); process.exit(1); }
if (!args.zone) { console.error('缺少 --zone 参数'); process.exit(1); }

const subdomain = args.subdomain || 'cloudflare-edgetunnel';

const onProgress = (e) => {
  const ico = e.status === 'ok' ? '✓' : e.status === 'error' ? '✗' : '→';
  console.log(`  ${ico} [${e.step}] ${e.message}${e.detail ? ` (${e.detail})` : ''}`);
};

try {
  const rule = typeof args.rule === 'string' ? args.rule : 'latency';
  if (args.optimize && !Object.hasOwn(FILTER_RULES, rule)) {
    throw new Error(`未知筛选规则 --rule=${rule}，可选：${Object.keys(FILTER_RULES).join(' / ')}`);
  }
  await verifyToken(token);
  const zones = await listZones(token);
  const zone = zones.find((z) => z.name === args.zone);
  if (!zone) throw new Error(`未找到 zone ${args.zone}（确认域名已托管在当前账号且 status=active）`);

  let uuid = args.uuid;
  if (!uuid) {
    try {
      const project = await getPagesProject(token, zone.account.id, 'edt-pages-' + subdomain);
      uuid = project.deployment_configs?.production?.env_vars?.UUID?.value;
      if (!uuid) throw new Error('已有项目未返回 UUID，请显式提供原 --uuid');
    } catch (error) {
      if (error.status !== 404) throw error;
      uuid = genUUID();
    }
  }
  console.log(`\n部署 ${subdomain}.${args.zone}，UUID=${uuid}\n`);
  const result = await deploy({
    token, zoneId: zone.id, zoneName: zone.name, subdomain, uuid, onProgress,
  });

  const subToken = MD5MD5(result.hostname + uuid);
  console.log(`\n── 完成 ──`);
  console.log(`  订阅：https://${result.hostname}/sub?token=${subToken}`);
  console.log(`  后台：https://${result.hostname}/${uuid}`);
  console.log(`  密码：${uuid}`);

  if (args.optimize) {
    console.log(`\n优选 IP 测速（筛选规则：${FILTER_RULES[rule].label}）…`);
    const kvs = await listKV(token, result.accountId);
    const kv = kvs.find((k) => k.id === result.kvId);
    if (!kv) throw new Error('KV 不存在');
    const ranked = await testBatch(buildCandidates(16), { concurrency: 50, sni: result.hostname });
    const list = await rankByRule(ranked, {
      rule, host: result.hostname, uuid, count: 30,
      onStage: (s) => console.log(`  → 第 ${s.index}/${s.total} 阶段 · ${s.label}（${s.count} 个）`),
      onSummary: (s) => console.log(`  ✓ 实测 ${s.tested} 个，符合 ${s.passed} 个`),
    });
    const top = list.slice(0, 30);
    if (!top.length) throw new Error('没有符合规则的 IP');
    await saveOptimizedAddresses(token, result.accountId, result.kvId, toADDContent(top, 30));
    console.log(`  写入 ${top.length} 个优选 IP，最快 ${Math.round(top[0].ms)}ms`);
  }
} catch (e) {
  console.error(`\n✗ ${e.message}`);
  process.exit(1);
}
