/**
 * 部署编排：构建本地节点 → KV → Pages 项目 → 部署 → 环境变量/KV 绑定 → 自定义域 → CNAME。
 *
 * 使用 Cloudflare Pages Advanced Mode。
 * 静态资源走 Pages 上传接口，发布通过 cf 完成。
 *
 * @typedef {Object} DeployParams
 * @property {string} token Cloudflare API token
 * @property {string} zoneId
 * @property {string} zoneName 如 royoyourdomain.com
 * @property {string} subdomain 如 cloudflare-edgetunnel
 * @property {string} uuid
 * @property {(e:{step:string,status:string,message:string,detail?:string})=>void} [onProgress]
 */
import { publishPages } from './pages-upload.mjs';
import { prepareRuntime } from './runtime-bundle.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';


import {
  verifyToken, listZones, createKV, listKV,
  createPagesProject, getPagesProject, getPagesDeployment, patchPagesSettings,
  bindPagesDomain, listPagesDomains,
  listDNSRecords, createDNSRecord,
} from './cf-api.mjs';
import { getConfig, putConfig } from './config.mjs';

/**
 * 订阅导入客户端后显示的配置名，写入 config.json 的 优选订阅生成.SUBNAME。
 * worker 用它作 Content-Disposition 文件名（_worker.js 的 responseHeaders），
 * FlClash/Clash Verge 等据此命名配置。
 */
const SUB_NAME = 'Edgetunnel · Cloudflare';

/** Pages 项目名 → edt-pages-<子域名>（方案 A：每个子域一个项目，UUID/KV/配置完全隔离） */
const pagesProjectName = (subdomain) => `edt-pages-${subdomain}`;
/** KV 命名空间名 → edt-kv-<子域名>（与 Pages 项目一一对应） */
const kvNamespaceTitle = (subdomain) => `edt-kv-${subdomain}`;
/**
 * Pages 项目的访问基址。CF API 返回的 subdomain 字段通常已含 .pages.dev
 * （如 edt-pages-5az.pages.dev），名字被占时会加后缀，不可自己再拼。
 */
function pagesSubdomain(project) {
  const sub = project.subdomain;
  if (!sub) throw new Error(`无法获取 Pages 项目 ${project.name} 的 subdomain`);
  return sub.includes('.pages.dev') ? sub : `${sub}.pages.dev`;
}

async function waitForPagesDeployment(token, accountId, projectName, deployment) {
  for (let i = 0; i < 16; i++) {
    const stage = deployment.latest_stage;
    if (stage?.name === 'deploy' && stage.status === 'success') return;
    if (['failure', 'canceled', 'cancelled'].includes(stage?.status)) {
      throw new Error('Pages 部署失败，请查看部署 ' + deployment.id + ' 的日志');
    }
    if (i === 15) break;
    await new Promise(resolve => setTimeout(resolve, 3000));
    deployment = await getPagesDeployment(token, accountId, projectName, deployment.id);
  }
  throw new Error('Pages 已接受部署，仍在处理中。请查看部署 ' + deployment.id + ' 的状态后再重试');
}

/**
 * 主部署流程。
 * @param {DeployParams} p
 * @returns {Promise<{accountId:string, projectName:string, kvId:string, hostname:string, pagesUrl:string, adminUiUrl:string}>}
 */
export async function deploy(p) {
  const { token, zoneId, zoneName, subdomain, uuid, onProgress } = p;
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(uuid)) throw new Error('缺少有效节点 UUID');
  const hostname = `${subdomain}.${zoneName}`;
  const projectName = pagesProjectName(subdomain);
  const kvTitle = kvNamespaceTitle(subdomain);

  // 1. 验证 token + 拿 account
  onProgress?.({ step: 'verify', status: 'start', message: '验证 API Token' });
  await verifyToken(token);
  const zones = await listZones(token);
  const zone = zones.find((z) => z.id === zoneId);
  if (!zone) throw new Error('未找到该 zone，请确认域名已托管在当前账号');
  const accountId = zone.account.id;
  onProgress?.({ step: 'verify', status: 'ok', message: `账号 ${accountId.slice(0, 8)}… zone ${zoneName}` });

  // 3. KV（幂等：同名复用）
  onProgress?.({ step: 'kv', status: 'start', message: '准备 KV 命名空间' });
  let kv = (await listKV(token, accountId)).find((k) => k.title === kvTitle);
  if (!kv) {
    kv = await createKV(token, accountId, kvTitle);
    onProgress?.({ step: 'kv', status: 'ok', message: `已创建 KV ${kvTitle}` });
  } else {
    onProgress?.({ step: 'kv', status: 'ok', message: `复用已有 KV ${kvTitle}` });
  }
  const kvId = kv.id;

  // 4. Pages 项目（幂等）
  onProgress?.({ step: 'pages-project', status: 'start', message: '准备 Pages 项目' });
  let project;
  try {
    project = await getPagesProject(token, accountId, projectName);
    onProgress?.({ step: 'pages-project', status: 'ok', message: '复用已有 Pages 项目' });
  } catch (error) {
    if (error.status !== 404) throw error;
    project = await createPagesProject(token, accountId, projectName);
    onProgress?.({ step: 'pages-project', status: 'ok', message: '已创建 Pages 项目' });
  }
  // 项目实际 subdomain（CF 在名字被占时加后缀，如 edt-pages -> edt-pages-5az），
  // CNAME 目标与 deploy result 都要用它，故在 try 块外声明。
  const projectSubdomain = pagesSubdomain(project);
  const cnameTarget = projectSubdomain;

  // 5. 从仓库源码生成临时构建目录
  const tmp = await mkdtemp(path.join(tmpdir(), 'edt-deploy-'));
  try {
    onProgress?.({ step:'fetch-worker', status:'start', message:'构建本地节点与后台' });
    await prepareRuntime(tmp);
    onProgress?.({ step:'fetch-worker', status:'ok', message:'本地构建完成' });

    // 6. 设置环境变量 + KV 绑定
    onProgress?.({ step: 'settings', status: 'start', message: '设置 UUID 环境变量 + KV 绑定' });
    const production = project.deployment_configs?.production || {};
    const updates = {};
    if (production.env_vars?.UUID?.value !== uuid) {
      updates.env_vars = { ...production.env_vars, UUID: { type: 'plain_text', value: uuid } };
    }
    if (production.kv_namespaces?.KV?.namespace_id !== kvId) {
      updates.kv_namespaces = { ...production.kv_namespaces, KV: { namespace_id: kvId } };
    }
    if (Object.keys(updates).length) {
      await patchPagesSettings(token, accountId, projectName, { production: updates });
    }
    onProgress?.({ step: 'settings', status: 'ok', message: '环境变量 + KV 绑定已设置' });

    const existingConfig = await getConfig(token, accountId, kvId);
    const config = existingConfig || {};
    config.HOST = hostname;
    config.HOSTS = [hostname, ...(Array.isArray(config.HOSTS) ? config.HOSTS.filter(h => h !== hostname) : [])];
    config['优选订阅生成'] ??= {};
    config['优选订阅生成'].SUBNAME ||= SUB_NAME;
    await putConfig(token, accountId, kvId, config);

    // 绑定就绪后只上传一次。
    onProgress?.({ step: 'pages-deploy', status: 'start', message: '上传节点与后台' });
    const deployment = await publishPages({
      token, accountId, projectName, directory: tmp,
      branch: project.production_branch || 'main',
      onProgress: message => onProgress?.({ step: 'pages-deploy', status: 'start', message }),
    });
    await waitForPagesDeployment(token, accountId, projectName, deployment);
    onProgress?.({ step: 'pages-deploy', status: 'ok', message: '节点与后台已部署' });

    // 8. 绑自定义域（幂等：先查本项目是否已绑）
    onProgress?.({ step: 'domain', status: 'start', message: `绑定自定义域 ${hostname}` });
    const existing = await listPagesDomains(token, accountId, projectName);
    if (existing.some((d) => d.name === hostname)) {
      onProgress?.({ step: 'domain', status: 'ok', message: '自定义域已绑定到本项目' });
    } else {
      try {
        await bindPagesDomain(token, accountId, projectName, hostname);
        onProgress?.({ step: 'domain', status: 'ok', message: `已绑定 ${hostname}` });
      } catch (e) {
        if (/already|exist|in use|another/i.test(e.message)) {
          throw new Error(
            `${hostname} 已绑定到其他 Pages 项目（可能是一次手动部署留下的 edt-royo-pages）。` +
            `请到 Dashboard → Pages → 该项目 → Custom Domains 解绑，或换一个子域名重试。`,
          );
        }
        throw e;
      }
    }

    // 9. CNAME（若未设置）
    onProgress?.({ step: 'cname', status: 'start', message: '检查 CNAME 记录' });
    const recs = await listDNSRecords(token, zoneId, hostname);
    const hasCNAME = recs.some((r) => r.type === 'CNAME' && r.content === cnameTarget);
    if (!hasCNAME) {
      if (recs.some(r => ['CNAME','A','AAAA'].includes(r.type))) throw new Error(hostname + ' 已有冲突的 DNS 记录，请核对后重试');
      await createDNSRecord(token, zoneId, { type: 'CNAME', name: subdomain, content: cnameTarget, proxied: true });
      onProgress?.({ step: 'cname', status: 'ok', message: `已创建 CNAME → ${cnameTarget}` });
    } else {
      onProgress?.({ step: 'cname', status: 'ok', message: `CNAME 已存在 -> ${cnameTarget}` });
    }

  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  onProgress?.({ step: 'done', status: 'ok', message: '部署完成' });
  return { accountId, projectName, projectSubdomain, kvId, hostname, pagesUrl: `https://${hostname}`, adminUiUrl: `https://${hostname}/admin` };
}
