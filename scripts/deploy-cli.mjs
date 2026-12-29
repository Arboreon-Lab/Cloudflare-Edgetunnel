#!/usr/bin/env node
import { connectCf } from '../lib/cf-oauth.mjs';
import { deploy } from '../lib/deploy.mjs';
import { FILTER_RULES } from '../lib/filter-rules.mjs';
import { optimize } from '../lib/optimize.mjs';
import { MD5MD5 } from '../lib/md5.mjs';

const args = Object.fromEntries(process.argv.slice(2).map(arg => {
  const [, key, value] = arg.match(/^--([^=]+)(?:=(.*))?$/) ?? [];
  return [key, value ?? true];
}));

try {
  if (!args.zone) throw Error('缺少 --zone 参数');
  const rule = typeof args.rule === 'string' ? args.rule : 'latency';
  if (args.optimize && !Object.hasOwn(FILTER_RULES, rule)) throw Error('未知筛选规则 --rule=' + rule);
  const token = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN || await connectCf();
  if (!token) throw Error('请先运行 cf auth login，或通过环境变量提供 API Token。');
  const { result, uuid } = await deploy({
    token, zoneName: args.zone, subdomain: args.subdomain || 'cloudflare-edgetunnel', uuid: args.uuid,
    onProgress: event => console.log(event.status === 'ok' ? '✓' : '→', event.message),
  }, { autoUUID: true });

  const { hostname: host, accountId, kvId } = result;
  console.log(`订阅：https://${host}/sub?token=${MD5MD5(host + uuid)}`);
  if (args.optimize) {
    console.log('优选 IP 测速：' + FILTER_RULES[rule].label);
    const top = await optimize({ token, host, accountId, kvId, uuid, rule }, event => {
      if (event.type === 'stage') console.log(`第 ${event.index}/${event.total} 阶段 · ${event.label}（${event.count} 个）`);
      if (event.type === 'sync') console.log(event.message);
      if (event.type === 'filter') console.log(`实测 ${event.tested} 个，符合 ${event.passed} 个`);
      if (event.type === 'exits') {
        const labels = { consistent: 'IP 一致', changed: 'IP 变化', insufficient: '样本不足' };
        for (const entry of event.entries) {
          const networks = entry.networks.map(n => [n.location, n.asn, n.provider, n.type].filter(Boolean).join(' '));
          console.log(entry.ip, entry.colo || '入口未知', labels[entry.status], entry.valid + '/' + entry.attempts, networks.join(' / '));
        }
        if (event.limited) console.log('IPQuery 限流，已停止出口检测。');
      }
    });
    console.log(`写入 ${top.length} 个优选 IP，首选入口延迟 ${Math.round(top[0].ms)} ms`);
  }
} catch (error) {
  console.error('✗ ' + error.message);
  process.exitCode = 1;
}
