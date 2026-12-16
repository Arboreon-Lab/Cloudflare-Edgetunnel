import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { buildAssetManifest, pagesPublishError, publishPages } from '../lib/pages-upload.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'pages-upload-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'assets'));
  await writeFile(path.join(directory, '_worker.js'), 'export default { fetch() { return new Response("ok"); } };');
  await writeFile(path.join(directory, 'index.html'), 'hello');
  await writeFile(path.join(directory, 'assets', 'copy.html'), 'hello');
  await writeFile(path.join(directory, 'assets', 'copy.txt'), 'hello');
  return directory;
}

test('Pages manifest deduplicates static assets and keeps their MIME type', async t => {
  const directory = await fixture(t);
  const { manifest, assets } = await buildAssetManifest(directory);
  assert.deepEqual(Object.keys(manifest), ['/assets/copy.html', '/assets/copy.txt', '/index.html']);
  assert.equal(manifest['/assets/copy.html'], manifest['/index.html']);
  assert.notEqual(manifest['/assets/copy.txt'], manifest['/index.html']);
  assert.equal(assets.size, 2);
  assert.match(assets.get(manifest['/index.html']).metadata.contentType, /^text\/html/);
});

test('Pages uploads only missing content and publishes the manifest with a module-worker bundle', async t => {
  const directory = await fixture(t);
  const calls = [];
  const result = await publishPages({ directory, token:'account-token', accountId:'acct', projectName:'test-node', branch:'release' }, {
    async getUploadToken(...args) {
      assert.deepEqual(args, ['account-token', 'acct', 'test-node']);
      return 'upload-jwt';
    },
    async upload(token, action, body) {
      assert.equal(token, 'upload-jwt');
      calls.push(action);
      if (action === 'check-missing') return [body.hashes[0]];
      if (action === 'upload') {
        assert.equal(body.length, 1);
        assert.equal(Buffer.from(body[0].value, 'base64').toString(), 'hello');
      }
      if (action === 'upsert-hashes') assert.equal(body.hashes.length, 2);
    },
    async publish(opts) {
      calls.push('publish');
      assert.equal(opts.branch, 'release');
      assert.equal(Object.keys(opts.manifest).length, 3);
      const bytes = await readFile(opts.workerBundle);
      const boundary = bytes.toString().split('\r\n')[0].slice(2);
      const form = await new Response(bytes, { headers:{'content-type':'multipart/form-data; boundary='+boundary} }).formData();
      assert.deepEqual(JSON.parse(form.get('metadata')), {main_module:'_worker.js'});
      assert.equal(form.get('_worker.js').type, 'application/javascript+module');
      assert.match(await form.get('_worker.js').text(), /export default/);
      return { id:'deployment-1' };
    },
  });
  assert.equal(result.id, 'deployment-1');
  assert.deepEqual(calls, ['check-missing', 'upload', 'upsert-hashes', 'publish']);
});

test('Asset failure leaves the deployment unpublished', async t => {
  const directory = await fixture(t);
  await assert.rejects(publishPages({ directory, projectName:'qa' }, {
    getUploadToken: async () => 'upload-jwt',
    upload: async () => {throw Error('asset unavailable');},
    publish: async () => assert.fail('unexpected deployment'),
  }), /asset unavailable/);
});

test('Pages enforcement has clear user guidance and preserves provider details', () => {
  const raw = 'APIError [8000119] Your Pages project has been blocked. 400 Bad Request';
  const blocked = pagesPublishError(raw);
  assert.ok(blocked.message.includes(raw));
  assert.match(blocked.userMessage, /abusereply@cloudflare\.com/);
  assert.equal(pagesPublishError('403 API token denied').userMessage, undefined);
});

test('Worker-only Pages builds publish the bundle with an empty static manifest', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pages-upload-worker-only-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, '_worker.js'), 'export default { fetch() { return new Response("ok"); } };');
  await publishPages({ directory, projectName: 'worker-only' }, {
    getUploadToken: async () => assert.fail('No assets means no upload credential request'),
    upload: async () => assert.fail('Worker-only build must not attempt asset upload'),
    publish: async ({ manifest, workerBundle }) => {
      assert.deepEqual(Object.keys(manifest), []);
      assert.match((await readFile(workerBundle)).toString(), /application\/javascript\+module/);
      return { id: 'worker-only' };
    },
  });
});
