import { connect } from 'cloudflare:sockets';
import { serveTunnel } from './tunnel.mjs';
import { subscription } from './subscription.mjs';

export default {
  async fetch(request, env) {
    const uuid = env.UUID;
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(uuid || '')) {
      return new Response('Node is not configured', { status: 503 });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      if (env.SUBSCRIPTION_ONLY === '1') return new Response('Not found', { status: 404 });
      return serveTunnel(request, uuid, connect, env);
    }
    const url = new URL(request.url);
    if (url.pathname === '/sub' && request.method === 'GET') {
      return subscription(request, env, url);
    }
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  },
};
