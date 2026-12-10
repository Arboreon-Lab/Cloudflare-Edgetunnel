import { clashGroupNames, renderClash } from './clash.mjs';

const encode = new TextEncoder();
const quote = JSON.stringify;
export async function subscriptionToken(host, uuid) {
  const md5 = async (text) =>
    Array.from(
      new Uint8Array(await crypto.subtle.digest('MD5', encode.encode(text))),
      (n) => n.toString(16).padStart(2, '0'),
    ).join('');
  return md5((await md5(host + uuid)).slice(7, 27));
}

export function parseAddresses(text, defaultPort = 443, reservedNames = []) {
  const nodes = [],
    names = new Set(reservedNames);
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^(\[[\da-f:]+\]|[\w.-]+)(?::(\d+))?(?:#(.+))?$/i.exec(
      line.trim(),
    );
    if (!match) continue;
    const server = match[1].replace(/^\[|\]$/g, '');
    const port = Number(match[2] || defaultPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const base = match[3] || server;
    let name = base;
    for (let seq = 2; names.has(name); seq++) name = base + '-' + seq;
    names.add(name);
    nodes.push({ name, server, port });
  }
  return nodes;
}

export async function subscription(request, env, url) {
  const expected = await subscriptionToken(url.hostname, env.UUID);
  if (url.searchParams.get('token') !== expected)
    return new Response('Forbidden', { status: 403 });
  const [cfg, add] = await Promise.all([
    env.KV.get('config.json', 'json'),
    env.KV.get('ADD.txt'),
  ]);
  const prefs = cfg?.['优选订阅生成'] || {};
  const pool = prefs['本地IP库'] || {};
  const fallbackPort =
    Number(pool['指定端口']) > 0 ? Number(pool['指定端口']) : 443;
  const host = cfg?.HOST || url.hostname;
  const ua = request.headers.get('User-Agent') || '';
  const flags = url.searchParams;
  const clash =
    flags.has('clash') ||
    (!flags.has('b64') && !flags.has('sb') && /clash|mihomo|flclash/i.test(ua));
  let nodes = parseAddresses(
    add || '',
    fallbackPort,
    clash ? clashGroupNames : [],
  );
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
  }
  if (!nodes.length) nodes = [{ name: '默认节点', server: host, port: 443 }];
  let body;
  if (clash) {
    body = renderClash(nodes, env.UUID, host);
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
