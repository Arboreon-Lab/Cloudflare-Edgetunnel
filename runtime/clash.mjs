import { X_SUFFIXES } from './egress-policy.mjs';

// Owned routing profile based on the categories used by this project's operator.
const SELECT = '节点选择';
const AUTO = '自动选择';
// https://core.telegram.org/resources/cidr.txt
const telegramNetworks = [
  '91.108.56.0/22', '91.108.4.0/22', '91.108.8.0/22', '91.108.16.0/22',
  '91.108.12.0/22', '149.154.160.0/20', '91.105.192.0/23', '91.108.20.0/22',
  '185.76.151.0/24', '2001:b28:f23d::/48', '2001:b28:f23f::/48',
  '2001:67c:4e8::/48', '2001:b28:f23c::/48', '2a0a:f280::/32',
];
const categories = [
  { service: 'twitter', name: 'X', suffixes: X_SUFFIXES },
  {
    service: 'google',
    name: 'Google',
    legacyAll: true,
    domains: ['ai.google.dev'],
    suffixes: [
      'google.com', 'googleapis.com', 'gstatic.com', 'googleusercontent.com',
      'gemini.google', 'deepmind.google', 'deepmind.com',
      'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'googlevideo.com', 'ytimg.com',
    ],
  },
  { service: 'telegram', name: 'Telegram', suffixes: ['telegram.org', 'telegram.me', 't.me', 'telegra.ph', 'telesco.pe'], networks: telegramNetworks },
  { service: 'github', name: 'GitHub', suffixes: ['github.com', 'githubusercontent.com', 'githubassets.com', 'github.io', 'github.dev', 'ghcr.io'] },
  { service: 'streaming', name: '流媒体', suffixes: ['netflix.com', 'netflix.net', 'nflxvideo.net', 'nflximg.net', 'nflximg.com', 'nflxso.net', 'nflxext.com', 'fast.com'] },
];

export const clashGroupNames = [SELECT, AUTO, ...categories.map(({ name }) => name)];
const rules = categories.flatMap(({ name, domains = [], suffixes, networks = [] }) => [
  ...domains.map(domain => 'DOMAIN,' + domain + ',' + name),
  ...suffixes.map(suffix => 'DOMAIN-SUFFIX,' + suffix + ',' + name),
  ...networks.map(network => `${network.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'},${network},${name},no-resolve`),
]);
rules.push('MATCH,' + SELECT);

export function clashRouting(nodes, availability) {
  const names = nodes.map(({ name }) => name);
  const groups = [
    { name: SELECT, type: 'select', proxies: [AUTO, ...names] },
    {
      name: AUTO,
      type: 'url-test',
      url: 'https://www.google.com/generate_204',
      interval: 600,
      tolerance: 20,
      proxies: names,
    },
  ];
  for (const { service, name, legacyAll } of categories) {
    let proxies;
    if (Array.isArray(availability?.[service])) {
      const order = new Map(availability[service].map((ip, index) => [ip, index]));
      const matching = nodes.filter(node => order.has(node.server));
      if (service === 'twitter') matching.sort((a, b) => order.get(a.server) - order.get(b.server));
      proxies = matching.map(node => node.name);
      proxies.push(SELECT);
    } else {
      const members = legacyAll ? names : [];
      proxies = [SELECT, ...members];
    }
    groups.push({ name, type: 'select', proxies });
  }
  return { groups, rules: rules.slice() };
}

export function renderGroups(groups, rules) {
  return [
    'proxy-groups:',
    ...groups.map(group => '  - ' + JSON.stringify(group)),
    'rules:',
    ...rules.map(rule => '  - ' + rule),
    '',
  ].join('\n');
}

export function renderClash(nodes, uuid, host, availability) {
  const proxies = nodes.map((node) => ({
    ...node,
    type: 'vless',
    uuid,
    tls: true,
    network: 'ws',
    servername: host,
    'ws-opts': { path: '/', headers: { Host: host } },
  }));
  const { groups, rules } = clashRouting(nodes, availability);
  return [
    'proxies:',
    ...proxies.map((node) => '  - ' + JSON.stringify(node)),
    renderGroups(groups, rules),
  ].join('\n');
}
