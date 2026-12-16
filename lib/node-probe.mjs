import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import WebSocket from 'ws';

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const publicText = (status, _location, type) => status === 200 && /^text\/plain(?:;|$)/i.test(type);

const GEMINI = {
  label: 'Gemini', tag: 'Gemini', host: 'gemini.google.com', path: '/',
  ok: (status, location) => !/unsupported/i.test(location || '')
    && (status === 200 || ([301, 302, 303, 307, 308].includes(status) && !!location)),
};

export const SERVICES = {
  google: {
    label: 'Google', tag: 'Gemini',
    host: 'www.google.com', path: '/generate_204', ok: (s) => s === 204,
    gemini: GEMINI,
  },
  gemini: GEMINI,
  twitter: {
    label: 'X', host: 'x.com', path: '/',
    ok: (status, _location, type) => status === 200 && /^text\/html(?:;|$)/i.test(type),
  },
  telegram: { label: 'Telegram', host: 'web.telegram.org', path: '/a/', ok: (s) => s === 200 },
  github: {
    label: 'GitHub', host: 'github.com', path: '/git/git.git/info/refs?service=git-upload-pack',
    ok: (s, _location, contentType) => s === 200 && /^application\/x-git-upload-pack-advertisement(?:;|$)/i.test(contentType),
  },
  streaming: { label: '流媒体', host: 'www.netflix.com', path: '/robots.txt', ok: publicText },
};

const SPEED_TARGET = { host: 'lil1-rbx.speedtest.network.ovh.net', path: '/files/100Mb.dat' };

function vlessHeader(uuid, hostname) {
  const id = Buffer.from(String(uuid).replaceAll('-', ''), 'hex');
  const name = Buffer.from(hostname);
  if (id.length !== 16 || !name.length || name.length > 255) throw Error('节点 UUID 或目标域名无效');
  // VLESS v0, TCP, port 443, domain name.
  const header = Buffer.alloc(23 + name.length);
  id.copy(header, 1);
  header[18] = 1;
  header.writeUInt16BE(443, 19);
  header[21] = 2;
  header[22] = name.length;
  name.copy(header, 23);
  return header;
}

// ws handles WebSocket fragmentation, ping/pong, masks and backpressure. The
// separate VLESS response header may itself span more than one message.
export async function openTunnel(ip, { host, uuid, port = 443, timeout = 10000, signal, wsPath = '/', localAddress } = {}) {
  if (!host || !uuid) throw Error('缺少节点域名或 UUID');
  if (!/^[a-f0-9]{32}$/i.test(uuid.replaceAll('-', ''))) throw Error('UUID 格式无效');
  signal?.throwIfAborted();
  const address = isIP(ip) === 6 ? '[' + ip + ']' : ip;
  const ws = new WebSocket('wss://' + address + ':' + port + wsPath, {
    servername: host, headers: { Host: host, 'User-Agent': USER_AGENT },
    handshakeTimeout: timeout, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024,
    signal, localAddress,
  });
  try {
    await once(ws, 'open');
  } catch (error) {
    throw Error('入口握手失败：' + error.message, { cause: error });
  }
  const stream = new Duplex({
    signal,
    read() { ws.resume(); },
    write(chunk, _, done) { ws.send(chunk, done); },
    final(done) { ws.close(); done(); },
    destroy(error, done) { ws.terminate(); done(error); },
  });
  let header = Buffer.alloc(0);
  ws.on('message', (data, binary) => {
    if (!binary) return stream.destroy(Error('节点返回非二进制消息'));
    if (header) {
      const bytes = header.length ? Buffer.concat([header, data]) : data;
      if (bytes.length && bytes[0] !== 0) return stream.destroy(Error('VLESS 响应版本无效'));
      if (bytes.length < 2 || bytes.length < 2 + bytes[1]) {
        header = bytes;
        return;
      }
      data = bytes.subarray(2 + bytes[1]);
      header = null;
    }
    if (data.length && !stream.push(data)) ws.pause();
  });
  ws.on('error', error => stream.destroy(error));
  ws.on('close', code => {
    if (stream.destroyed) return;
    if (header) stream.destroy(Object.assign(Error('节点未返回 VLESS 确认（WebSocket ' + code + '）'), {
      code: 'VLESS_UNCONFIRMED', closeCode: code,
    }));
    else stream.push(null);
  });
  return stream;
}

// The HTTP client has exactly one transport, the TLS session inside the selected
// tunnel. A failed handshake cannot fall back to a direct request.
async function requestOverNode(ip, node, target, transfer) {
  const { host: hostname, path } = target;
  const header = vlessHeader(node.uuid, hostname);
  const socket = await openTunnel(ip, node);
  const start = performance.now();
  try {
    socket.write(header);
    const inner = tls.connect({ socket, servername: hostname });
    const request = http.get({
      hostname, port: 443, path, createConnection: () => inner, signal: node.signal,
      headers: { Host: hostname, 'User-Agent': USER_AGENT, Accept: '*/*', Connection: 'close' },
    });
    // The TLS peer may close while Node is writing its final TLS alert after
    // the response. Keep a listener beyond once('response') for late errors.
    request.on('error', error => request.res?.destroy(error));
    let stage = '目标 TLS 握手';
    inner.once('secureConnect', () => { stage = '目标 HTTP 响应'; });
    const timer = setTimeout(() => request.destroy(Error(stage + '超时')), node.timeout ?? 8000);
    let response;
    try {
      [response] = await once(request, 'response');
    } catch (error) {
      throw Error(stage + '失败：' + error.message, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    const { statusCode: status, headers } = response;
    const ms = Math.round(performance.now() - start);
    if (headers['cf-mitigated'] === 'challenge') throw Error('目标站点要求交互验证');
    if (target.json) {
      if (status === 429) return { limited: true };
      if (status !== 200 || !/^application\/json\b/i.test(headers['content-type'])) return null;
      const chunks = [];
      let size = 0;
      const deadline = setTimeout(() => response.destroy(Error('出口检测超时')), 5000);
      try {
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 16384) throw Error('出口响应过大');
          chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } finally {
        clearTimeout(deadline);
      }
    }
    if (!transfer) return { status, ms, location: headers.location, contentType: headers['content-type'] };
    if (status === 429) {
      return { mbps: null, bytes: 0, ms: null, status, error: '下载测速站限流（HTTP 429）',
        retryAfter: headers['retry-after'] ?? null };
    }
    if (status !== 200) throw Error('下载失败（HTTP ' + status + '）');
    let bytes = 0;
    let started;
    let timedOut = false;
    const end = setTimeout(() => {
      timedOut = true;
      response.destroy();
    }, transfer.maxMs);
    try {
      for await (const chunk of response) {
        if (!bytes) {
          started = performance.now();
          transfer.onDownloadStart?.();
        }
        bytes += chunk.length;
        if (bytes >= transfer.maxBytes) break;
      }
    } catch (error) {
      if (!timedOut || !bytes || node.signal?.aborted) throw error;
    } finally {
      clearTimeout(end);
    }
    if (!bytes) throw Error('下载未收到数据');
    const bodyMs = performance.now() - started;
    return { mbps: bytes * 8 / Math.max(bodyMs, 1) / 1000, bytes, ms: Math.round(bodyMs), error: null };
  } finally {
    socket.destroy();
  }
}

export function probeExit(ip, node) {
  return requestOverNode(ip, node, { host: 'api.ipquery.io', path: '/?format=json', json: true });
}

export async function probeService(ip, { service = 'google', withGemini = true, ...node } = {}) {
  if (!Object.hasOwn(SERVICES, service)) throw Error('未知服务：' + service);
  const target = SERVICES[service];
  const start = performance.now();
  try {
    const { status, ms, location, contentType } = await requestOverNode(ip, node, target);
    const elapsedMs = Math.round(performance.now() - start);
    const ok = target.ok(status, location, contentType);
    let tag = !!(ok && target.tag && !target.gemini);
    if (target.gemini && ok && withGemini) tag = (await probeService(ip, { ...node, service: 'gemini' })).ok;
    return { ok, status, ms, elapsedMs, error: null, tag };
  } catch (error) {
    node.signal?.throwIfAborted();
    const cause = error.cause ?? error;
    return { ok: false, status: 0, ms: null, error: error.message, tag: false,
      code: cause.code, closeCode: cause.closeCode };
  }
}

export async function probeSpeed(ip, { maxMs = 6000, maxBytes = 25000000, onDownloadStart, ...node } = {}) {
  try {
    return await requestOverNode(ip, node, SPEED_TARGET, { maxMs, maxBytes, onDownloadStart });
  } catch (error) {
    node.signal?.throwIfAborted();
    return { mbps: null, bytes: 0, ms: null, error: error.message };
  }
}

export async function probeColo(ip, { host, port = 443, timeout = 6000, signal, localAddress } = {}) {
  try {
    const request = https.get({
      host: ip, port, localAddress, path: '/cdn-cgi/trace', servername: host, headers: { Host: host },
      agent: false, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    });
    const [response] = await once(request, 'response');
    let text = '';
    for await (const chunk of response) {
      text += chunk;
      const match = /^colo=([a-z]{3})\s*$/im.exec(text);
      if (match) return match[1].toUpperCase();
      if (text.length > 16384) break;
    }
  } catch {
    signal?.throwIfAborted();
  }
  return '';
}
