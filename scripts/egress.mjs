// Run behind a TLS reverse proxy on a host with a verified network route.
import http from 'node:http';
import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, createWebSocketStream } from 'ws';
import { relayHost } from '../runtime/egress-policy.mjs';

const secret = process.env.EGRESS_TOKEN;
if (!secret || secret.length < 32)
  throw new Error(
    'Set EGRESS_TOKEN to a random secret of at least 32 characters',
  );
const expected = Buffer.from('Bearer ' + secret);
const server = http.createServer((_req, res) => {
  res.writeHead(404).end();
});
const websocket = new WebSocketServer({
  noServer: true,
  maxPayload: 2 * 1024 * 1024,
  perMessageDeflate: false,
});
let active = 0;
server.on('upgrade', (req, client, head) => {
  const auth = Buffer.from(req.headers.authorization || '');
  const host = /^\/connect\/([a-z0-9.-]+)$/.exec(req.url)?.[1];
  const deny = (status) =>
    client.end(
      'HTTP/1.1 ' +
        status +
        '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
    );
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
    return deny('403 Forbidden');
  if (!host || !relayHost(host, 443)) return deny('403 Forbidden');
  if (active >= 64) return deny('503 Service Unavailable');
  active++;
  const tcp = net.connect({ host, port: 443 });
  let upgraded = false;
  const abort = () => tcp.destroy();
  client.once('close', abort);
  client.once('error', abort);
  tcp.once('close', () => {
    active--;
  });
  tcp.on('error', () => {
    if (!upgraded && !client.destroyed) deny('502 Bad Gateway');
    else client.destroy();
  });
  tcp.setTimeout(8000, () => tcp.destroy(Error('Connection timeout')));
  tcp.once('connect', () => {
    if (client.destroyed) return abort();
    tcp.setTimeout(120000);
    websocket.handleUpgrade(req, client, head, (ws) => {
      upgraded = true;
      const stream = createWebSocketStream(ws);
      stream.on('error', abort);
      stream.once('close', abort);
      tcp.pipe(stream).pipe(tcp);
      // Log destination only so acceptance can verify which route was selected.
      console.log('egress connected', host);
    });
  });
});
server.listen(Number(process.env.EGRESS_PORT || 18791), '127.0.0.1', () =>
  console.log('egress listening on loopback'),
);
