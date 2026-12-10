import { connect } from 'cloudflare:sockets';
import { serveTunnel } from './tunnel.mjs';
import {
  parseAddresses,
  subscription,
  subscriptionToken,
} from './subscription.mjs';

const text = new TextEncoder();
const cookieName = '__Host-edge_admin';
const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};
const reply = (body, status = 200) => new Response(body, { status, headers });
const json = (data) => Response.json(data, { headers });

async function sessionKey(uuid) {
  return crypto.subtle.importKey(
    'raw',
    text.encode(uuid),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}
function redirect(location, value, ttl) {
  return new Response(null, {
    status: 303,
    headers: {
      ...headers,
      Location: location,
      'Set-Cookie':
        cookieName +
        '=' +
        value +
        '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' +
        ttl,
    },
  });
}
async function authenticated(request, uuid, host) {
  const cookie = (request.headers.get('Cookie') || '')
    .split(/;\s*/)
    .find((s) => s.startsWith(cookieName + '='));
  const match = /^(\d{10})\.([0-9a-f]{64})$/.exec(
    cookie?.slice(cookieName.length + 1) || '',
  );
  if (!match || Number(match[1]) <= Date.now() / 1000) return false;
  const signature = Uint8Array.from(match[2].match(/../g), (hex) =>
    parseInt(hex, 16),
  );
  return crypto.subtle.verify(
    'HMAC',
    await sessionKey(uuid),
    signature,
    text.encode(host + ' ' + match[1]),
  );
}
async function asset(env, url, file) {
  const res = await env.ASSETS.fetch(new URL('/' + file, url));
  return new Response(res.body, {
    status: res.status,
    headers: {
      ...headers,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const uuid = env.UUID;
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(uuid || ''))
      return reply('Node is not configured', 503);
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket')
      return serveTunnel(request, uuid, connect, env);
    const path = url.pathname;
    if (path === '/sub' && request.method === 'GET')
      return subscription(request, env, url);
    if (
      request.method !== 'GET' &&
      request.headers.get('Origin') !== url.origin
    )
      return reply('Forbidden', 403);
    if (path === '/logout') return redirect('/login', '', 0);
    if (path === '/' + uuid || path === '/login') {
      if (request.method === 'GET') return asset(env, url, 'login.html');
      if (request.method !== 'POST') return reply('Method not allowed', 405);
      const form = await request.formData();
      if (form.get('password') !== uuid) return reply('密码错误', 403);
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      const sig = await crypto.subtle.sign(
        'HMAC',
        await sessionKey(uuid),
        text.encode(url.host + ' ' + expiry),
      );
      const hex = Array.from(new Uint8Array(sig), (x) =>
        x.toString(16).padStart(2, '0'),
      ).join('');
      return redirect('/admin', expiry + '.' + hex, 3600);
    }
    if (path !== '/admin' && !path.startsWith('/admin/'))
      return reply('Not found', 404);
    if (!(await authenticated(request, uuid, url.host)))
      return path === '/admin'
        ? Response.redirect(url.origin + '/login', 302)
        : reply('Forbidden', 403);
    if (path === '/admin') return asset(env, url, 'dashboard.html');
    if (path === '/admin/app.js') {
      const res = await env.ASSETS.fetch(new URL('/app.js', url));
      return new Response(res.body, {
        status: res.status,
        headers: {
          ...headers,
          'Content-Type': 'text/javascript; charset=utf-8',
        },
      });
    }
    if (path === '/admin/subscription' && request.method === 'GET')
      return json({
        url:
          url.origin +
          '/sub?token=' +
          (await subscriptionToken(url.hostname, uuid)),
      });
    const key = path.slice('/admin/'.length);
    if (!['config.json', 'ADD.txt'].includes(key))
      return reply('Not found', 404);
    if (request.method === 'GET') {
      const value = await env.KV.get(key);
      return key === 'ADD.txt'
        ? reply(value || '')
        : json(
            value
              ? JSON.parse(value)
              : {
                  HOST: url.hostname,
                  HOSTS: [url.hostname],
                  优选订阅生成: {
                    SUBNAME: 'Edgetunnel · Cloudflare',
                    本地IP库: { 随机IP: false },
                  },
                },
          );
    }
    if (request.method !== 'POST') return reply('Method not allowed', 405);
    const value = await request.text();
    if (text.encode(value).length > 256 * 1024)
      return reply('文件超过 256 KiB', 413);
    if (key === 'config.json') {
      let config;
      try {
        config = JSON.parse(value);
      } catch {
        return reply('JSON 格式错误', 400);
      }
      if (!config || typeof config !== 'object' || Array.isArray(config))
        return reply('配置必须是 JSON 对象', 400);
    } else if (
      value
        .trim()
        .split(/\r?\n/)
        .filter((s) => s.trim()).length !== parseAddresses(value).length
    )
      return reply('节点地址或端口无效', 400);
    await env.KV.put(key, value);
    return json({ success: true });
  },
};
