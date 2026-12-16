import { relayHost } from './egress-policy.mjs';

export async function openOutbound(target, env, connect) {
  const configured = env.EGRESS_URL || env.EGRESS_TOKEN;
  const host = configured && relayHost(target.hostname, target.port);
  if (!host) {
    return connect({ hostname: target.hostname, port: target.port });
  }
  const url = new URL(env.EGRESS_URL);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !env.EGRESS_TOKEN ||
    env.EGRESS_TOKEN.length < 32
  ) {
    throw new Error('Invalid egress configuration');
  }
  // Only send credentials to the explicitly configured origin.
  url.pathname = '/connect/' + host;
  url.search = '';
  const response = await fetch(url, {
    headers: {
      Upgrade: 'websocket',
      Authorization: 'Bearer ' + env.EGRESS_TOKEN,
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  });
  const ws = response.webSocket;
  if (response.status !== 101 || !ws) {
    await response.body?.cancel();
    throw new Error('Egress handshake failed');
  }
  ws.binaryType = 'arraybuffer';
  const close = () => {
    try {
      ws.close(1000);
    } catch {}
  };
  const readable = new ReadableStream(
    {
      start(controller) {
        let ended = false;
        const finish = (error) => {
          if (ended) return;
          ended = true;
          if (error) controller.error(error);
          else controller.close();
        };
        ws.addEventListener('message', (event) => {
          if (ended) return;
          if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > controller.desiredSize) {
            finish(Error('Invalid or oversized relay stream'));
            close();
            return;
          }
          controller.enqueue(new Uint8Array(event.data));
        });
        ws.addEventListener('close', (e) =>
          finish(e.code === 1000 ? null : Error('Egress disconnected')),
        );
        ws.addEventListener('error', () =>
          finish(Error('Egress connection failed')),
        );
        ws.accept();
      },
      cancel: close,
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 4 * 1024 * 1024 }),
  );
  return {
    opened: Promise.resolve(),
    readable,
    writable: new WritableStream({
      write: (data) => ws.send(data),
      close,
      abort: close,
    }),
    close: async () => close(),
  };
}
