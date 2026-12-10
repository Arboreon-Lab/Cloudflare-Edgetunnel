/**
 * 节点探测：经已部署的 edgetunnel 节点（VLESS over WebSocket）建立隧道，
 * 实测目标服务的可达性与下载速率。
 *
 * 路径：本机 → (TLS, SNI=节点域名) 候选 IP → WebSocket 升级 → VLESS 头 → 目标站点
 * 与客户端实际使用节点的链路一致，因此能反映每个 IP 的真实出口表现
 * （落地机房不同，部分服务的可用性/速率会不同）。
 *
 * 不依赖第三方 WS 库：只实现客户端所需的帧编码/解析。
 */
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

/** edgetunnel 默认 WS 路径（带 0-RTT 早期数据参数，与订阅链接一致） */
const WS_PATH = '/?ed=2560';
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

/**
 * 可探测的服务（分类与标签沿用「魔戒」命名：ChatGPT / 谷歌服务 / Twitter，标签 Gemini、GPT）。
 * ok(status) 判定「可用」：
 * - google：generate_204 返回 204（Google 基础服务可达）
 *   另测 Gemini（gemini 调用 tag），决定节点名是否带 -Gemini 标签
 * - openai：/v1/models 不带密钥，出口地区可用时返回 401；被限制时返回 403（对应 -GPT 标签）
 * - twitter：robots.txt 返回 200
 */
const GEMINI = {
  label: 'Gemini', tag: 'Gemini', host: 'gemini.google.com', path: '/',
  ok: (status, location) => !/unsupported/i.test(location || '')
    && (status === 200 || ([301, 302, 303, 307, 308].includes(status) && !!location)),
};

export const SERVICES = {
  google: {
    label: '谷歌', tag: 'Gemini',
    host: 'www.google.com', path: '/generate_204', ok: (s) => s === 204,
    gemini: GEMINI,
  },
  gemini: GEMINI,
  openai: { label: 'ChatGPT', tag: 'GPT', host: 'api.openai.com', path: '/v1/models', ok: (s) => s === 401 || s === 200 },
  twitter: { label: 'Twitter', tag: '', host: 'x.com', path: '/robots.txt', ok: (s) => s === 200 },
};

/** 同一轮的候选统一使用 OVHcloud 公开测速文件，保持测速目标一致。 */
const SPEED_TARGET = { host: 'lil1-rbx.speedtest.network.ovh.net', path: '/files/100Mb.dat' };

/** 把 TLSSocket（已完成 WS 升级）包装成裸字节流：写入 = 发二进制帧，接收 = 解帧 */
class WsTunnel extends Duplex {
  constructor(socket) {
    super();
    this.socket = socket;
    this.frame = null;
    this.buf = Buffer.alloc(0);
    this.responseHeader = Buffer.alloc(0);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this.destroy(err));
    socket.on('end', () => this.push(null));
    socket.on('close', () => this.push(null));
  }

  _read() {
    this.socket.resume(); // 下游读完了，继续读上游
  }

  _write(chunk, _enc, cb) {
    const payload = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x82, 0x80 | payload.length]);
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x82;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x82;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    // 客户端帧必须掩码：4 字节掩码密钥 + 逐字节 XOR
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
    cb();
  }

  _final(cb) {
    if (!this.socket.destroyed) this.socket.end(Buffer.from([0x88, 0x00])); // Close 帧
    cb();
  }

  _destroy(err, cb) {
    this.socket.destroy();
    cb(err);
  }

  _pushPayload(part) {
    if (this.responseHeader !== null) {
      const response = Buffer.concat([this.responseHeader, part]);
      // VLESS 响应头是版本号、附加数据长度及附加数据，可能跨帧到达。
      const headerLength = 2 + (response[1] || 0);
      if (response.length < headerLength) {
        this.responseHeader = response;
        return;
      }
      if (response[0] !== 0) {
        this.destroy(new Error('VLESS 响应版本无效'));
        return;
      }
      this.responseHeader = null;
      part = response.subarray(headerLength);
    }
    if (part.length && !this.push(part)) this.socket.pause();
  }

  /** 流式解帧：服务端帧不掩码，支持 7/16/64 位长度与分片 */
  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (!this.frame) {
        if (this.buf.length < 2) return;
        const b0 = this.buf[0];
        const b1 = this.buf[1];
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (this.buf.length < 4) return;
          len = this.buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (this.buf.length < 10) return;
          len = Number(this.buf.readBigUInt64BE(2));
          offset = 10;
        }
        if (b1 & 0x80) offset += 4; // 服务端帧不应掩码，容错跳过
        this.frame = { opcode: b0 & 0x0f, remaining: len };
        this.buf = this.buf.subarray(offset);
      }
      const frame = this.frame;
      if (!this.buf.length) return;
      const n = Math.min(this.buf.length, frame.remaining);
      const part = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      frame.remaining -= n;

      if (frame.opcode === 0x2 || frame.opcode === 0x0) {
        this._pushPayload(part);
      } else if (frame.opcode === 0x8) {
        this.push(null);
        this.socket.end();
        return;
      } // 0x9 Ping / 0xA Pong：无需处理
      if (frame.remaining === 0) this.frame = null;
    }
  }
}

/** VLESS 请求头：版本 0 + UUID(16) + 附加长度 0 + 命令 TCP + 端口 + 域名型目标 */
function vlessHeader(uuid, hostname, port) {
  const id = Buffer.from(String(uuid).replace(/-/g, ''), 'hex');
  if (id.length !== 16) throw new Error('UUID 格式无效');
  const name = Buffer.from(hostname, 'utf8');
  const buf = Buffer.alloc(23 + name.length);
  id.copy(buf, 1);
  buf[17] = 0; // 附加信息长度
  buf[18] = 1; // 命令：TCP
  buf.writeUInt16BE(port, 19);
  buf[21] = 2; // 地址类型：域名
  buf[22] = name.length;
  name.copy(buf, 23);
  return buf;
}

/**
 * 经候选 IP 连到节点并完成 WebSocket 升级，返回裸字节流。
 * @param {string} ip 候选 IP
 * @param {{host:string, uuid:string, port?:number, timeout?:number}} opts host=节点域名（SNI/Host），uuid=节点 UUID
 * @returns {Promise<Duplex>}
 */
export function openTunnel(ip, { host, uuid, port = 443, timeout = 10000 } = {}) {
  if (!host || !uuid) return Promise.reject(new Error('缺少节点域名或 UUID'));
  vlessHeader(uuid, host, 443); // 提前校验 UUID

  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: ip, port, servername: host, rejectUnauthorized: false });
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const timer = setTimeout(() => fail(new Error('节点连接超时')), timeout);
    socket.once('error', (err) => fail(err));
    socket.once('close', () => fail(new Error('节点连接被关闭')));
    socket.once('secureConnect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      socket.write(
        `GET ${WS_PATH} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nUser-Agent: ${USER_AGENT}\r\n\r\n`,
      );
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.removeListener('data', onData);
      const statusLine = buf.subarray(0, end).toString('latin1').split('\r\n')[0];
      const rest = buf.subarray(end + 4);
      const status = Number(statusLine.split(' ')[1]);
      if (status !== 101) {
        fail(new Error(`WebSocket 升级失败（HTTP ${status || '?'}）`));
        return;
      }
      // 升级成功后 socket 交给 WsTunnel；遗留的 error/close 监听只会命中 fail 的 settled 分支
      settled = true;
      clearTimeout(timer);
      const tunnel = new WsTunnel(socket);
      if (rest.length) tunnel._onData(rest);
      resolve(tunnel);
    };
    socket.on('data', onData);
  });
}

/**
 * 在隧道内对目标站点做一次 TLS + GET（端到端加密，目标证书正常校验）。
 * - maxMs=0：收到响应头即返回（可达性探测）
 * - maxMs>0：持续读响应体，直到读满 maxBytes / 用尽 maxMs / 对端结束（速率探测）
 * @returns {Promise<{status:number, headersMs:number, bodyBytes:number, bodyMs:number}>}
 */
function getOverTunnel(tunnel, { hostname, path, timeout = 8000, maxMs = 0, maxBytes = 0 }) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const inner = tls.connect({ socket: tunnel, servername: hostname, rejectUnauthorized: true });
    let buf = Buffer.alloc(0);
    let status = 0;
    let location = '';
    let headDone = false;
    let bodyBytes = 0;
    let bodyStart = 0;
    let settled = false;
    let capTimer = null;
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(capTimer);
      inner.destroy();
      if (err) reject(err);
      else resolve(value);
    };
    const result = () => ({
      status, location, headersMs: performance.now() - t0, bodyBytes, bodyMs: bodyBytes ? performance.now() - bodyStart : 0,
    });

    // 建连 + 握手 + 响应头的总时限
    const timer = setTimeout(() => settle(new Error('目标站点响应超时')), timeout);

    inner.once('error', (err) => settle(err));
    inner.once('end', () => {
      if (headDone && bodyBytes) settle(null, result());
      else settle(new Error('目标站点连接被关闭'));
    });
    inner.once('close', () => settle(new Error('目标站点连接被关闭')));
    inner.once('secureConnect', () => {
      inner.write(
        `GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\nUser-Agent: ${USER_AGENT}\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
      );
    });
    inner.on('data', (chunk) => {
      if (headDone) {
        if (!bodyBytes) bodyStart = performance.now();
        bodyBytes += chunk.length;
        if (maxBytes && bodyBytes >= maxBytes) settle(null, result());
        return;
      }
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      headDone = true;
      const head = buf.subarray(0, end).toString('latin1');
      status = Number(head.split('\r\n')[0].split(' ')[1]);
      const loc = head.match(/^location:\s*(.+)$/im);
      location = loc ? loc[1].trim() : '';
      const firstBody = buf.subarray(end + 4);
      if (!maxMs) {
        settle(null, result()); // 可达性探测：拿到状态行即止
        return;
      }
      bodyStart = performance.now();
      if (firstBody.length) {
        bodyBytes = firstBody.length;
        if (maxBytes && bodyBytes >= maxBytes) { settle(null, result()); return; }
      }
      // 速率探测：读取满 maxMs 即截断，按已收字节数折算 Mbps
      capTimer = setTimeout(() => settle(null, result()), maxMs);
    });
  });
}

/**
 * 经节点探测某项服务是否可用。
 * @returns {Promise<{ok:boolean, status:number, ms:number|null, tag:boolean, error:string|null}>}
 *   tag = 节点名是否可带该服务的解锁标签（如 Gemini）；tag 取不到时按 false 处理
 */
export async function probeService(ip, { host, uuid, service = 'google', port, timeout = 8000 } = {}) {
  const svc = Object.hasOwn(SERVICES, service) ? SERVICES[service] : null;
  if (!svc) throw new Error(`未知服务：${service}`);
  let result;
  try {
    const r = await requestOverNode(ip, { host, uuid, port, timeout }, svc);
    result = { ok: svc.ok(r.status, r.location), status: r.status, ms: r.ms, error: null };
  } catch (err) {
    result = { ok: false, status: 0, ms: null, error: err.message || String(err) };
  }
  // 附加探测（如 Gemini）：只在基础服务可达时才测
  result.tag = svc.tag ? result.ok : false;
  if (svc.gemini && result.ok) {
    try {
      const g = await requestOverNode(ip, { host, uuid, port, timeout }, svc.gemini);
      result.tag = svc.gemini.ok(g.status, g.location);
    } catch {
      result.tag = false;
    }
  }
  return result;
}

/** 经节点对目标发一次 GET，收到响应头即止 */
async function requestOverNode(ip, node, target) {
  let tunnel;
  try {
    tunnel = await openTunnel(ip, { ...node, timeout: node.timeout });
    tunnel.write(vlessHeader(node.uuid, target.host, 443));
    const { status, location, headersMs } = await getOverTunnel(tunnel, { hostname: target.host, path: target.path, timeout: node.timeout });
    return { status, location, ms: Math.round(headersMs) };
  } finally {
    tunnel?.destroy();
  }
}

/**
 * 查询候选 IP 落到的 Cloudflare 机房代码（如 LAX、HKG、SJC）。
 * 直接向该 IP 请求 /cdn-cgi/trace（由边缘节点应答），不经节点。
 * @returns {Promise<string>} 机房 IATA 代码，取不到返回 ''
 */
export function probeColo(ip, { host, port = 443, timeout = 6000 } = {}) {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = tls.connect({ host: ip, port, servername: host, rejectUnauthorized: false }, () => {
      socket.write(`GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: curl/8.0\r\nConnection: close\r\n\r\n`);
    });
    const coloOf = () => ((buf.match(/\ncolo=([A-Za-z]+)/) || [])[1] || '').toUpperCase();
    const timer = setTimeout(() => finish(''), timeout);
    socket.on('data', (d) => { buf += d.toString('latin1'); });
    socket.on('end', () => finish(coloOf()));
    socket.on('error', () => finish(''));
    socket.on('close', () => finish(coloOf()));
  });
}

/**
 * 经节点实测下载速率（经隧道读取测速文件，按实测字节折算 Mbps）。
 * @returns {Promise<{mbps:number|null, bytes:number, ms:number|null, error:string|null}>}
 */
export async function probeSpeed(ip, { host, uuid, port, timeout = 8000, maxMs = 6000, maxBytes = 25000000 } = {}) {
  let tunnel;
  try {
    tunnel = await openTunnel(ip, { host, uuid, port, timeout });
    tunnel.write(vlessHeader(uuid, SPEED_TARGET.host, 443));
    const { status, bodyBytes, bodyMs } = await getOverTunnel(tunnel, {
      hostname: SPEED_TARGET.host, path: SPEED_TARGET.path, timeout, maxMs, maxBytes,
    });
    if (status !== 200 || !bodyBytes) throw new Error(`下载失败（HTTP ${status}）`);
    return { mbps: (bodyBytes * 8) / (Math.max(bodyMs, 1) / 1000) / 1000000, bytes: bodyBytes, ms: Math.round(bodyMs), error: null };
  } catch (err) {
    return { mbps: null, bytes: 0, ms: null, error: err.message || String(err) };
  } finally {
    tunnel?.destroy();
  }
}
