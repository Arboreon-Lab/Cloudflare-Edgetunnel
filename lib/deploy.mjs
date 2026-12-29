import { waitForReady } from './readiness.mjs';
import { readDeployedSubscription } from './existing-node.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { publishPages } from './pages-upload.mjs';
import { prepareRuntime } from './runtime-bundle.mjs';
import {
  verifyAccess, createKV, listKV, createPagesProject, getPagesProject,
  getPagesDeployment, patchPagesSettings, bindPagesDomain, listPagesDomains,
  listDNSRecords, createDNSRecord,
} from './cf-api.mjs';
import { getConfig, putConfig } from './config.mjs';
import { genUUID } from './md5.mjs';

function pagesDomain(project) {
  const subdomain = project?.subdomain;
  if (!subdomain) throw Error('Pages 项目缺少默认域名');
  return subdomain.endsWith('.pages.dev') ? subdomain : subdomain + '.pages.dev';
}

function checkDNS(records, hostname, target) {
  const routes = records.filter(record => ['A', 'AAAA', 'CNAME'].includes(record.type));
  if (routes.some(record => record.type !== 'CNAME' || record.content !== target)) {
    throw Error(hostname + ' 已有冲突的 DNS 记录，请核对后重试');
  }
  return routes.length > 0;
}

async function waitForDeployment(token, accountId, projectName, deployment) {
  for (let poll = 0; poll < 16; poll++) {
    const stage = deployment.latest_stage;
    if (stage?.name === 'deploy' && stage.status === 'success') return;
    if (['failure', 'canceled', 'cancelled'].includes(stage?.status)) {
      throw Error('Pages 部署失败，请查看部署 ' + deployment.id + ' 的日志');
    }
    if (poll === 15) break;
    await delay(3000);
    deployment = await getPagesDeployment(token, accountId, projectName, deployment.id);
  }
  throw Error('Pages 仍在处理部署 ' + deployment.id + '，请核对状态后再重试');
}

export async function deploy({ token, zoneId, zoneName, subdomain, uuid, signal, onProgress = () => {} }, { autoUUID = false } = {}) {
  if (!token || !zoneName || (!autoUUID && !zoneId)) throw Error('请选择已授权的域名');
  if (typeof subdomain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(subdomain)) throw Error('子域名无效');
  subdomain = subdomain.toLowerCase();
  zoneName = zoneName.toLowerCase();
  const hostname = subdomain + '.' + zoneName;
  const isolatedHost = process.env.EDGETUNNEL_SUBSCRIPTION_ONLY_HOST;
  if (isolatedHost && hostname !== isolatedHost) throw Error('当前服务仅允许发布到指定的隔离域名。');
  const projectName = 'edt-pages-' + subdomain;
  const kvTitle = 'edt-kv-' + subdomain;
  const start = (step, message) => onProgress({ step, status: 'start', message });
  const done = (step, message) => onProgress({ step, status: 'ok', message });

  start('verify', '核对账号与域名');
  const { zones } = await verifyAccess(token);
  const zone = zones.find(z => z.name === zoneName && (!zoneId || z.id === zoneId));
  if (!zone?.account?.id) throw Error('未找到与授权相符的域名，请检查域名与账号');
  const accountId = zone.account.id;
  const projectArgs = [token, accountId, projectName];
  done('verify', '已核对 ' + zoneName);

  // Only a confirmed 404 permits creating a project or generating new credentials.
  start('kv', '检查项目和 KV 绑定');
  const [existing, namespaces, records] = await Promise.all([
    getPagesProject(...projectArgs).catch(error => {
      if (error.status !== 404) throw error;
      return null;
    }),
    listKV(token, accountId),
    listDNSRecords(token, zone.id, hostname),
  ]);
  const production = existing?.deployment_configs?.production ?? {};
  if (isolatedHost && existing && production.env_vars?.SUBSCRIPTION_ONLY?.value !== '1') {
    throw Error('隔离验收不能覆盖已有项目。');
  }
  if (autoUUID && !uuid) uuid = existing ? production.env_vars?.UUID?.value : genUUID();
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(uuid || '')) throw Error('缺少有效节点 UUID，请核对原部署');
  if (existing?.domains?.some(domain => !domain.endsWith('.pages.dev')) && !existing.domains.includes(hostname)) {
    throw Error('同名 Pages 项目已绑定其他域名，请更换子域标签。');
  }
  checkDNS(records, hostname, existing && pagesDomain(existing));
  const kv = namespaces.find(n => n.title === kvTitle) ?? await createKV(token, accountId, kvTitle);
  const kvId = kv.id;
  done('kv', '已确认 ' + kvTitle);

  start('pages-project', '准备 Pages 项目');
  const project = existing ?? await createPagesProject(...projectArgs);
  const projectSubdomain = pagesDomain(project);
  done('pages-project', (existing ? '复用 ' : '已创建 ') + projectName);

  const directory = await mkdtemp(join(tmpdir(), 'edt-deploy-'));
  try {
    start('fetch-worker', '构建本地节点');
    const saved = await getConfig(token, accountId, kvId);
    await prepareRuntime(directory);
    const config = saved ?? {};
    config.HOST = hostname;
    config.HOSTS = [hostname, ...(Array.isArray(config.HOSTS) ? config.HOSTS.filter(h => h !== hostname) : [])];
    (config['优选订阅生成'] ??= {}).SUBNAME ||= 'Edgetunnel · Cloudflare';
    done('fetch-worker', '本地构建完成');

    start('settings', '检查 UUID 和 KV 绑定');
    const updates = {};
    if (production.env_vars?.UUID?.value !== uuid || isolatedHost) {
      updates.env_vars = { ...production.env_vars, UUID: { type: 'plain_text', value: uuid } };
    }
    if (isolatedHost) updates.env_vars.SUBSCRIPTION_ONLY = { type: 'plain_text', value: '1' };
    if (production.kv_namespaces?.KV?.namespace_id !== kvId) {
      updates.kv_namespaces = { ...production.kv_namespaces, KV: { namespace_id: kvId } };
    }
    if (Object.keys(updates).length) await patchPagesSettings(...projectArgs, { production: updates });
    done('settings', '已确认环境变量和 KV 绑定');

    const deployment = await publishPages({
      token, accountId, projectName, directory, branch: project.production_branch || 'main',
      onProgress: message => start('pages-deploy', message),
    });
    await waitForDeployment(...projectArgs, deployment);
    await putConfig(token, accountId, kvId, config);
    done('pages-deploy', '节点已部署');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  start('domain', '绑定自定义域 ' + hostname);
  const domains = await listPagesDomains(...projectArgs);
  if (!domains.some(d => d.name === hostname)) await bindPagesDomain(...projectArgs, hostname);
  done('domain', '已绑定 ' + hostname);
  start('cname', '检查 CNAME 记录');
  // Re-read after binding: a concurrent edit may already have created the DNS record.
  const current = await listDNSRecords(token, zone.id, hostname);
  if (!checkDNS(current, hostname, projectSubdomain)) {
    await createDNSRecord(token, zone.id, { type: 'CNAME', name: subdomain, content: projectSubdomain });
  }
  done('cname', '已确认 CNAME → ' + projectSubdomain);
  start('ready', '等待域名生效');
  const count = await waitForReady({
    signal,
    status: async signal => (await listPagesDomains(...projectArgs, signal)).find(d => d.name === hostname)?.status,
    probe: signal => readDeployedSubscription(hostname, uuid, signal),
    report: message => start('ready', message),
  });
  done('ready', 'HTTPS 订阅可读 · ' + count + ' 个节点');
  done('done', '部署完成');
  const result = { accountId, projectName, projectSubdomain, kvId, hostname, pagesUrl: 'https://' + hostname };
  return autoUUID ? { result, uuid } : result;
}
