import { CfOAuth, trackCf } from './cf-oauth.mjs';
import { execFile } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { promisify } from 'node:util';
import { hash } from 'blake3-wasm';
import mime from 'mime-types';
import { getPagesUploadToken, pagesAssets } from './cf-api.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('./bin/cf', import.meta.resolve('cf/package.json')));
const workerFile = '_worker.js';
const bundleFile = '_worker.bundle';
const maxFileBytes = 25 * 1024 * 1024;
const maxBatchChars = 40 * 1024 * 1024;
const maxBatchEntries = 1000;
const maxManifestBytes = 120000; // cf 1.0.0 receives this flag as one argument.

export async function buildAssetManifest(directory) {
  const manifest = Object.create(null);
  const assets = new Map();
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter(entry => entry.isFile()).map(entry =>
    path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  for (const name of files.sort()) {
    if (name === workerFile || name === bundleFile) continue;
    const content = await readFile(path.join(directory, name));
    if (content.byteLength > maxFileBytes) throw new Error('Pages 静态文件超过 25 MiB：' + name);
    const value = content.toString('base64');
    // Pages keys include the extension so the same bytes retain the right content type.
    const key = hash(value + path.extname(name).slice(1)).toString('hex').slice(0, 32);
    manifest['/' + name] = key;
    if (!assets.has(key)) {
      const type = mime.lookup(name);
      const contentType = (type && mime.contentType(type)) || 'application/octet-stream';
      assets.set(key, { key, value, base64: true, metadata: { contentType } });
    }
  }
  if (Buffer.byteLength(JSON.stringify(manifest)) > maxManifestBytes) {
    throw new Error('静态资源清单过大，超过 cf 部署参数长度限制');
  }
  return { manifest, assets };
}

export async function writeWorkerBundle(directory) {
  const body = new FormData();
  body.append('metadata', JSON.stringify({ main_module: workerFile }));
  body.append(workerFile, new Blob([await readFile(path.join(directory, workerFile))], {
    type: 'application/javascript+module',
  }), workerFile);
  const bundle = Buffer.from(await new Response(body).arrayBuffer());
  if (bundle.byteLength > maxFileBytes) throw new Error('Pages Worker 包超过 25 MiB');
  const destination = path.join(directory, bundleFile);
  await writeFile(destination, bundle);
  return destination;
}

async function uploadMissingAssets(jwt, assets, upload) {
  const hashes = [...assets.keys()];
  for (let i = 0; i < hashes.length; i += maxBatchEntries) {
    const batchHashes = hashes.slice(i, i + maxBatchEntries);
    const missing = await upload(jwt, 'check-missing', { hashes: batchHashes });
    const requested = new Set(batchHashes);
    if (!Array.isArray(missing) || missing.some(key => !requested.has(key))) {
      throw new Error('Cloudflare 返回了无效的 Pages 资源哈希');
    }
    let batch = [], size = 0;
    for (const key of new Set(missing)) {
      const asset = assets.get(key);
      if (size + asset.value.length > maxBatchChars) {
        await upload(jwt, 'upload', batch);
        batch = [];
        size = 0;
      }
      batch.push(asset);
      size += asset.value.length;
    }
    if (batch.length) await upload(jwt, 'upload', batch);
    await upload(jwt, 'upsert-hashes', { hashes: batchHashes });
  }
}

export function pagesPublishError(detail) {
  const error = new Error('cf Pages 发布失败：' + detail);
  if (/\b8000119\b/.test(detail)) {
    error.userMessage = 'Cloudflare 已阻止此 Pages 项目发布（8000119）。请保留原始日志，联系 abusereply@cloudflare.com 确认原因，待 Cloudflare 确认后再重试。';
  }
  return error;
}

async function createDeployment({ token, accountId, projectName, branch, manifest, workerBundle }) {
  let stdout;
  try {
    const args = ['pages', 'deployments', 'create', projectName, '--branch', branch,
      '--manifest', JSON.stringify(manifest), '--worker-bundle', workerBundle];
    if (token instanceof CfOAuth) {
      const { result } = await token.call(args, { account: accountId, timeout: 90000, text: true });
      stdout = result;
    } else {
      const command = run(process.execPath, [cli, ...args], {
        env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId },
        timeout: 90000,
      });
      trackCf(command.child);
      ({ stdout } = await command);
    }
  } catch (error) {
    const detail = token instanceof CfOAuth ? error.message : String(error.stderr || error.stdout || error.code || '未知错误').trim();
    // Never retry an ambiguous final POST: Cloudflare might already have created the deployment.
    throw pagesPublishError(detail);
  }
  const result = JSON.parse(stdout);
  const deployment = result.result ?? result;
  if (!deployment.id) throw new Error('cf 返回内容缺少 Pages 部署 ID');
  return deployment;
}

export async function publishPages({
  token, accountId, projectName, directory, branch = 'main', onProgress,
}, { getUploadToken = getPagesUploadToken, upload = pagesAssets, publish = createDeployment } = {}) {
  const [{ manifest, assets }, workerBundle] = await Promise.all([
    buildAssetManifest(directory), writeWorkerBundle(directory),
  ]);
  if (assets.size) {
    const jwt = await getUploadToken(token, accountId, projectName);
    if (!jwt) throw new Error('Cloudflare 未返回 Pages 静态资源上传凭据');
    onProgress?.('上传静态资源（' + Object.keys(manifest).length + ' 个文件）');
    await uploadMissingAssets(jwt, assets, upload);
  }
  onProgress?.('提交资源清单和 Worker 包');
  return publish({ token, accountId, projectName, branch, manifest, workerBundle });
}
