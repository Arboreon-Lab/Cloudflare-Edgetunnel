// Owned routing profile based on the categories used by this project's operator.
const SELECT = '节点选择';
const AUTO = '自动选择';
const categories = [
  {
    name: 'ChatGPT',
    tag: 'GPT',
    suffixes: [
      'openai.com',
      'chatgpt.com',
      'oaistatic.com',
      'oaiusercontent.com',
    ],
  },
  {
    name: 'Gemini',
    tag: 'Gemini',
    domains: [
      'ai.google.dev',
      'aistudio.google.com',
      'generativelanguage.googleapis.com',
    ],
    suffixes: [
      'gemini.google.com',
      'gemini.google',
      'deepmind.google',
      'deepmind.com',
    ],
  },
  { name: 'Twitter', suffixes: ['x.com', 'twitter.com', 'twimg.com', 't.co'] },
  {
    name: '谷歌服务',
    suffixes: [
      'google.com',
      'googleapis.com',
      'gstatic.com',
      'googleusercontent.com',
      'youtube.com',
      'googlevideo.com',
      'ytimg.com',
    ],
  },
];

export const clashGroupNames = [
  SELECT,
  AUTO,
  ...categories.map(({ name }) => name),
];

export function clashRouting(nodes) {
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
  const rules = [];
  for (const { name, tag, domains = [], suffixes } of categories) {
    const members = tag
      ? names.filter((n) =>
          /-优化(?:\d+)?((?:-Gemini)?(?:-GPT)?)$/
            .exec(n)?.[1]
            .split('-')
            .includes(tag),
        )
      : names;
    groups.push({ name, type: 'select', proxies: [SELECT, ...members] });
    for (const domain of domains) rules.push('DOMAIN,' + domain + ',' + name);
    for (const suffix of suffixes)
      rules.push('DOMAIN-SUFFIX,' + suffix + ',' + name);
  }
  return { groups, rules: [...rules, 'MATCH,' + SELECT] };
}

export function renderClash(nodes, uuid, host) {
  const proxies = nodes.map((node) => ({
    ...node,
    type: 'vless',
    uuid,
    tls: true,
    network: 'ws',
    servername: host,
    'ws-opts': { path: '/', headers: { Host: host } },
  }));
  const { groups, rules } = clashRouting(nodes);
  return [
    'proxies:',
    ...proxies.map((node) => '  - ' + JSON.stringify(node)),
    'proxy-groups:',
    ...groups.map((group) => '  - ' + JSON.stringify(group)),
    'rules:',
    ...rules.map((rule) => '  - ' + rule),
    '',
  ].join('\n');
}
