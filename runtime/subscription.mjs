import { clashGroupNames, renderClash } from './clash.mjs';

const encode = new TextEncoder();
const quote = JSON.stringify;
export const ADD_SERVICES_KEY = 'ADD.services.json';

async function digest(algorithm, text) {
  const bytes = await crypto.subtle.digest(algorithm, encode.encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function subscriptionToken(host, uuid) {
  return digest('MD5', (await digest('MD5', host + uuid)).slice(7, 27));
}

export function parseAddresses(text, defaultPort = 443, reservedNames = []) {
  const nodes = [];
  const nextSuffix = new Map();
  for (const name of reservedNames) nextSuffix.set(name, 2);
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\[[\da-f:]+\]|[\w.-]+)(?::(\d+))?(?:#(.+))?$/i.exec(
      line.trim(),
    );
    if (!match) continue;
    const server = match[1][0] === '[' ? match[1].slice(1, -1) : match[1];
    const port = Number(match[2] || defaultPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const base = match[3] || server;
    let name = base;
    let seq = nextSuffix.get(base);
    if (seq) {
      do {
        name = base + '-' + seq++;
      } while (nextSuffix.has(name));
      nextSuffix.set(base, seq);
    }
    nextSuffix.set(name, 2);
    nodes.push({ name, server, port });
  }
  return nodes;
}

export async function subscription(request, env, url) {
  const expected = await subscriptionToken(url.hostname, env.UUID);
  if (url.searchParams.get('token') !== expected)
    return new Response('Forbidden', { status: 403 });
  const ua = request.headers.get('User-Agent') || '';
  const flags = url.searchParams;
  const clash = flags.has('clash') ||
    (!flags.has('b64') && !flags.has('sb') && /clash|mihomo|flclash/i.test(ua));
  const [cfg, add, snapshot] = await Promise.all([
    env.KV.get('config.json', 'json'),
    env.KV.get('ADD.txt'),
    clash ? env.KV.get(ADD_SERVICES_KEY, 'json').catch(() => null) : null,
  ]);
  const prefs = cfg?.['优选订阅生成'] || {};
  const pool = prefs['本地IP库'] || {};
  const fallbackPort =
    Number(pool['指定端口']) > 0 ? Number(pool['指定端口']) : 443;
  const host = cfg?.HOST || url.hostname;
  let nodes;
  if (pool['随机IP'] === true) {
    nodes = Array.from(
      { length: Math.max(1, Math.min(100, Number(pool['随机数量']) || 16)) },
      (_, i) => ({
        name: '边缘-' + (i + 1),
        server:
          '104.' +
          (16 + (i % 15)) +
          '.' +
          crypto.getRandomValues(new Uint8Array(1))[0] +
          '.1',
        port: fallbackPort,
      }),
    );
  } else nodes = parseAddresses(add || '', fallbackPort, clash ? clashGroupNames : []);
  if (!nodes.length) nodes = [{ name: '默认节点', server: host, port: 443 }];
  let body;
  if (clash) {
    let availability;
    if (add && pool['随机IP'] !== true && snapshot?.sha256) {
      const sha256 = await digest('SHA-256', add);
      const matched = [snapshot, snapshot.previous].find(item => item?.sha256 === sha256);
      availability = matched?.byService;
      if (availability && !matched.xHomepage) availability = { ...availability, twitter: [] };
    }
    body = renderClash(nodes, env.UUID, host, availability);
  } else if (flags.has('sb') || (!flags.has('b64') && /sing-box/i.test(ua))) {
    body = quote({
      outbounds: nodes.map((n) => ({
        type: 'vless',
        tag: n.name,
        server: n.server,
        server_port: n.port,
        uuid: env.UUID,
        tls: { enabled: true, server_name: host },
        transport: { type: 'ws', path: '/', headers: { Host: host } },
      })),
    });
  } else {
    const query = new URLSearchParams({
      encryption: 'none',
      security: 'tls',
      type: 'ws',
      sni: host,
      host,
      path: '/',
    });
    body = btoa(
      nodes
        .map(
          (n) =>
            'vless://' +
            env.UUID +
            '@' +
            (n.server.includes(':') ? '[' + n.server + ']' : n.server) +
            ':' +
            n.port +
            '?' +
            query +
            '#' +
            encodeURIComponent(n.name),
        )
        .join('\n'),
    );
  }
  return new Response(body, {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Content-Disposition':
        "inline; filename*=UTF-8''" +
        encodeURIComponent(prefs.SUBNAME || 'Edgetunnel · Cloudflare'),
    },
  });
}
