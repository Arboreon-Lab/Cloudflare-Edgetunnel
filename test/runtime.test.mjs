import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Miniflare } from 'miniflare';
import WebSocket from 'ws';
import { prepareRuntime } from '../lib/runtime-bundle.mjs';
import { MD5MD5 } from '../lib/md5.mjs';
import { parseRequest } from '../runtime/tunnel.mjs';

test(
  'Pages runtime with existing subscription credentials and KV',
  { timeout: 35000 },
  async (t) => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'edge-test-'));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    await prepareRuntime(tmp);
    const uuid = randomUUID();
    const mf = new Miniflare({
      modules: true,
      modulesRoot: tmp,
      scriptPath: path.join(tmp, '_worker.js'),
      compatibilityDate: '2026-05-01',
      kvNamespaces: ['KV'],
      bindings: { UUID: uuid },
      serviceBindings: {
        ASSETS: async (req) =>
          new Response(
            await readFile(
              path.join(tmp, path.basename(new URL(req.url).pathname)),
            ),
          ),
      },
    });
    t.after(() => mf.dispose());
    const host = 'test.example';
    const base = 'https://' + host;
    const get = (p, options) => mf.dispatchFetch(base + p, options);
    const kv = await mf.getKVNamespace('KV');
    const cfg = {
      HOST: host,
      优选订阅生成: { SUBNAME: '我的节点', 本地IP库: { 随机IP: false } },
      legacy: 'preserved',
    };
    await kv.put('config.json', JSON.stringify(cfg));
    await kv.put(
      'ADD.txt',
      '192.0.2.1:8443#香港-优化\n[2001:db8::1]#日本-优化2-GPT\n',
    );
    const sub = '/sub?token=' + MD5MD5(host + uuid);
    await t.test('Clash, sing-box, base64 and authentication', async () => {
      assert.equal((await get('/sub?token=bad')).status, 403);
      const clash = await (
        await get(sub, { headers: { 'User-Agent': 'clash.meta' } })
      ).text();
      const proxies = clash
        .split('\n')
        .filter((line) => line.startsWith('  - {'))
        .map((l) => JSON.parse(l.slice(4)))
        .filter((n) => n.uuid);
      assert.deepEqual(
        proxies.map((n) => [n.name, n.port, n.servername]),
        [
          ['香港-优化', 8443, host],
          ['日本-优化2-GPT', 443, host],
        ],
      );
      assert.match(clash, /"name":"自动选择","type":"url-test"/);
      assert.match(clash, /DOMAIN-SUFFIX,openai.com,ChatGPT/);
      await kv.delete('ADD.txt');
      const fallback = await (await get(sub + '&clash')).text();
      assert.match(
        fallback,
        /"name":"默认节点","server":"test.example","port":443/,
      );
      await kv.put(
        'ADD.txt',
        '192.0.2.1:8443#香港-优化\n[2001:db8::1]#日本-优化2-GPT\n',
      );
      const sb = await (await get(sub + '&sb')).json();
      assert.equal(sb.outbounds[0].uuid, uuid);
      const links = Buffer.from(
        await (await get(sub + '&b64')).text(),
        'base64',
      )
        .toString()
        .split('\n');
      assert.equal(new URL(links[1]).hostname, '[2001:db8::1]');
    });
    await t.test(
      'Admin login, KV edits, origin checks and logout',
      async () => {
        assert.equal((await get('/admin/config.json')).status, 403);
        assert.match(await (await get('/' + uuid)).text(), /节点管理/);
        const login = await get('/login', {
          method: 'POST',
          headers: { Origin: base },
          body: new URLSearchParams({ password: uuid }),
          redirect: 'manual',
        });
        assert.equal(login.status, 303);
        const Cookie = login.headers.get('Set-Cookie').split(';')[0];
        assert.match(
          await (await get('/admin', { headers: { Cookie } })).text(),
          /优选节点/,
        );
        const write = (key, body, origin) =>
          get('/admin/' + key, {
            method: 'POST',
            headers: { Cookie, Origin: origin },
            body,
          });
        assert.equal(
          (
            await write(
              'ADD.txt',
              '192.0.2.2#test',
              'https://elsewhere.example',
            )
          ).status,
          403,
        );
        assert.equal((await write('config.json', '[]', base)).status, 400);
        assert.equal(
          (await write('ADD.txt', '192.0.2.2#test', base)).status,
          200,
        );
        assert.equal(await kv.get('ADD.txt'), '192.0.2.2#test');
        assert.deepEqual(
          await (
            await get('/admin/config.json', { headers: { Cookie } })
          ).json(),
          cfg,
        );
        assert.match(
          (
            await get('/logout', { headers: { Cookie }, redirect: 'manual' })
          ).headers.get('Set-Cookie'),
          /Max-Age=0/,
        );
      },
    );
    await t.test(
      'VLESS over a real WebSocket and TCP echo socket',
      async () => {
        const echo = net.createServer((socket) => socket.pipe(socket));
        echo.listen(0, '127.0.0.1');
        await once(echo, 'listening');
        try {
          const addr = Buffer.from([127, 0, 0, 1]);
          const header = Buffer.alloc(26);
          Buffer.from(uuid.replaceAll('-', ''), 'hex').copy(header, 1);
          header[18] = 1;
          header.writeUInt16BE(echo.address().port, 19);
          header[21] = 1;
          addr.copy(header, 22);
          assert.throws(() => parseRequest(header, randomUUID()));
          const endpoint = new URL(await mf.ready);
          endpoint.protocol = 'ws:';
          const ws = new WebSocket(
            endpoint,
            header.subarray(0, 7).toString('base64url'),
          );
          // Regular clients also send early data as a subprotocol; the server must echo the selection.
          const chunks = [];
          const finished = new Promise((res, rej) => {
            ws.on('error', rej);
            ws.on('close', () => rej(Error('socket closed before echo')));
            ws.on('message', (data) => {
              chunks.push(data);
              if (Buffer.concat(chunks).length >= 7) res(Buffer.concat(chunks));
            });
          });
          try {
            ws.once('open', () => {
              ws.send(header.subarray(7));
              ws.send(Buffer.from('hello'));
            });
            assert.deepEqual(
              await finished,
              Buffer.from([0, 0, ...Buffer.from('hello')]),
            );
          } finally {
            ws.terminate();
          }
        } finally {
          echo.close();
        }
      },
    );
  },
);

test('VLESS command and address compatibility', () => {
  const uuid = randomUUID(),
    bytes = Buffer.alloc(24);
  Buffer.from(uuid.replaceAll('-', ''), 'hex').copy(bytes, 1);
  bytes[18] = 2;
  bytes.writeUInt16BE(53, 19);
  bytes[21] = 2;
  bytes[22] = 1;
  bytes[23] = 97;
  for (let end = 0; end < bytes.length; end++)
    assert.equal(parseRequest(bytes.subarray(0, end), uuid), null);
  assert.deepEqual(parseRequest(bytes, uuid), {
    hostname: 'a',
    port: 53,
    command: 2,
    offset: 24,
  });
  bytes.writeUInt16BE(54, 19);
  assert.throws(() => parseRequest(bytes, uuid), /command/);
  bytes[18] = 1;
  bytes[21] = 3;
  const ipv6 = Buffer.concat([
    bytes.subarray(0, 22),
    Buffer.alloc(15),
    Buffer.from([1]),
  ]);
  assert.equal(parseRequest(ipv6, uuid).hostname, '0:0:0:0:0:0:0:1');
});
