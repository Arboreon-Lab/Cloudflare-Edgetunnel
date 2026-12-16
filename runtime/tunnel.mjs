import { openOutbound } from './outbound.mjs';
// VLESS v0 over WebSocket. Parse the complete authenticated header before opening a socket.
const decoder = new TextDecoder('utf-8', { fatal: true });
const hex = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, '0'));
const dnsType = 'application/dns-message';

export function parseRequest(bytes, uuid) {
  if (bytes.length < 18) return null;
  const id = uuid.replaceAll('-', '').toLowerCase();
  let mismatch = bytes[0] | (id.length ^ 32);
  for (let i = 0; i < 16; i++) {
    const pair = hex[bytes[i + 1]];
    mismatch |= id.charCodeAt(2 * i) ^ pair.charCodeAt(0);
    mismatch |= id.charCodeAt(2 * i + 1) ^ pair.charCodeAt(1);
  }
  if (mismatch) throw Error('Invalid credentials');
  let i = 18 + bytes[17];
  if (bytes.length < i + 4) return null;
  const command = bytes[i++];
  const port = bytes[i++] * 256 + bytes[i++];
  if (!port || (command !== 1 && !(command === 2 && port === 53)))
    throw Error('Unsupported command');
  const type = bytes[i++];
  if (type === 2 && bytes.length === i) return null;
  const size = type === 1 ? 4 : type === 3 ? 16 : type === 2 ? bytes[i++] : 0;
  if (!size) throw Error('Invalid address');
  if (bytes.length < i + size) return null;
  const address = bytes.subarray(i, i + size);
  let hostname;
  if (type === 1) hostname = address.join('.');
  if (type === 2) {
    hostname = decoder.decode(address);
    if (!/^[a-z0-9.-]+$/i.test(hostname)) throw Error('Invalid hostname');
  }
  if (type === 3) {
    const groups = [];
    for (let j = 0; j < 16; j += 2)
      groups.push((address[j] * 256 + address[j + 1]).toString(16));
    hostname = groups.join(':');
  }
  return { hostname, port, command, offset: i + size };
}

function join(a, b) {
  if (!a.length) return b;
  const data = new Uint8Array(a.length + b.length);
  data.set(a);
  data.set(b, a.length);
  return data;
}

export function serveTunnel(request, uuid, connect, env = {}) {
  const early = request.headers.get('Sec-WebSocket-Protocol');
  if (early && (early.length > 8192 || !/^[\w-]+=*$/.test(early)))
    return new Response('Invalid early data', { status: 400 });
  const [client, ws] = Object.values(new WebSocketPair());
  ws.binaryType = 'arraybuffer';
  ws.accept();
  let header = new Uint8Array(), dns = new Uint8Array();
  let mode = 0, finished = false, pending = 0;
  let socket, writer, chain = Promise.resolve();
  const timer = setTimeout(() => close(mode ? 1011 : 1008), 10000);
  function close(code = 1000) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (socket) socket.close().catch(() => {});
    try {
      ws.close(code);
    } catch {}
  }
  async function receive(frame) {
    if (finished) return;
    let data = new Uint8Array(frame);
    if (!mode) {
      header = join(header, data);
      const target = parseRequest(header, uuid);
      if (!target) return;
      mode = target.command;
      data = header.subarray(target.offset);
      header = null;
      if (mode === 1) {
        socket = await openOutbound(target, env, connect);
        socket.closed?.catch(() => close(1011));
        if (finished) {
          socket.opened.catch(() => {});
          return socket.close().catch(() => {});
        }
        await socket.opened;
        if (finished) return;
        writer = socket.writable.getWriter();
      }
      clearTimeout(timer);
      ws.send(new Uint8Array([0, 0]));
      if (socket) {
        const downstream = new WritableStream({ write: chunk => ws.send(chunk) });
        socket.readable.pipeTo(downstream).then(() => close(), () => close(1011));
      }
    }
    if (mode === 1) {
      if (data.length) await writer.write(data);
      return;
    }
    dns = join(dns, data);
    while (dns.length >= 2) {
      const size = dns[0] * 256 + dns[1];
      if (size < 12) throw Error('Invalid DNS message');
      if (dns.length < size + 2) break;
      const response = await fetch('https://cloudflare-dns.com/dns-query', {
        method: 'POST',
        headers: { 'Content-Type': dnsType, Accept: dnsType },
        body: dns.subarray(2, size + 2),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw Error('DNS lookup failed');
      const answer = new Uint8Array(await response.arrayBuffer());
      if (answer.length > 65535) throw Error('Oversized DNS reply');
      ws.send(join(Uint8Array.of(answer.length >> 8, answer.length & 255), answer));
      dns = dns.length === size + 2 ? new Uint8Array() : dns.subarray(size + 2);
    }
  }
  function enqueue(frame) {
    if (finished) return;
    if (!(frame instanceof ArrayBuffer) || (pending += frame.byteLength) > 16 * 1024 * 1024) {
      close(1008);
      return;
    }
    chain = chain
      .then(() => receive(frame))
      .catch(() => close(mode ? 1011 : 1008))
      .finally(() => {
        pending -= frame.byteLength;
      });
  }
  ws.addEventListener('message', (event) => enqueue(event.data));
  ws.addEventListener('close', () => close());
  ws.addEventListener('error', () => close(1011));
  if (early) {
    try {
      enqueue(
        Uint8Array.from(
          atob(early.replaceAll('-', '+').replaceAll('_', '/')),
          (c) => c.charCodeAt(0),
        ).buffer,
      );
    } catch {
      close(1008);
    }
  }
  return new Response(null, {
    status: 101,
    webSocket: client,
    headers: early ? { 'Sec-WebSocket-Protocol': early } : {},
  });
}
