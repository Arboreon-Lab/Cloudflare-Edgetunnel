import test from 'node:test';
import assert from 'node:assert/strict';
import { clashRouting, clashGroupNames } from '../runtime/clash.mjs';
import { parseAddresses } from '../runtime/subscription.mjs';

test('reserved and pre-numbered names remain unique, in original order', () => {
  const rows = ['A', 'A-2', 'A', 'A-2', 'A', 'Google', 'Google']
    .map((name, i) => '192.0.2.' + (i + 1) + '#' + name);
  const names = parseAddresses(rows.join('\n'), 443, clashGroupNames).map(node => node.name);
  assert.deepEqual(names, ['A', 'A-2', 'A-3', 'A-2-2', 'A-4', 'Google-2', 'Google-3']);
});

test('Clash groups use measured tags, safe name collisions and specific rules before generic rules', () => {
  const entries = parseAddresses(
    '1.1.1.1#日本-优化-GPT\n2.2.2.2#新加坡-优化2-Gemini-GPT\n3.3.3.3#Google\n4.4.4.4#未测',
    443,
    clashGroupNames,
  );
  const { groups, rules } = clashRouting(entries);
  const byName = Object.fromEntries(groups.map((group) => [group.name, group]));
  assert.deepEqual(Object.keys(byName), [
    '节点选择',
    '自动选择',
    'X',
    'Google',
    'Telegram',
    'GitHub',
    '流媒体',
  ]);
  assert.ok(!rules.some(rule => rule.endsWith(',ChatGPT')));
  assert.equal(byName['节点选择'].proxies[0], '自动选择');
  assert.equal(byName['自动选择'].type, 'url-test');
  assert.deepEqual(byName.X.proxies, ['节点选择']);
  assert.ok(byName.Google.proxies.includes('新加坡-优化2-Gemini-GPT'));
  for (const rule of [
    'DOMAIN,ai.google.dev,Google', 'DOMAIN-SUFFIX,google.com,Google',
    'DOMAIN-SUFFIX,youtube.com,Google', 'DOMAIN-SUFFIX,x.com,X',
    'DOMAIN-SUFFIX,twimg.com,X', 'DOMAIN-SUFFIX,t.co,X',
    'DOMAIN-SUFFIX,githubusercontent.com,GitHub', 'DOMAIN-SUFFIX,nflxvideo.net,流媒体',
    'DOMAIN-SUFFIX,t.me,Telegram', 'IP-CIDR,149.154.160.0/20,Telegram,no-resolve',
  ]) assert.ok(rules.includes(rule), rule);
  assert.equal(rules.at(-1), 'MATCH,节点选择');
});

test('Measured nodes are offered first only in groups they passed', () => {
  const nodes = parseAddresses('192.0.2.1#日本-优化-GPT\n192.0.2.2#日本-优化2');
  const availability = { telegram: ['192.0.2.1'], github: ['192.0.2.2'], streaming: ['192.0.2.2'] };
  const { groups } = clashRouting(nodes, availability);
  const proxies = (name) => groups.find((group) => group.name === name).proxies;
  assert.deepEqual(proxies('Telegram'), ['日本-优化-GPT', '节点选择']);
  assert.deepEqual(proxies('GitHub'), ['日本-优化2', '节点选择']);
  assert.deepEqual(proxies('流媒体'), ['日本-优化2', '节点选择']);
});

test('Old ADD entries without tags preserve selectable service routes', () => {
  const { groups } = clashRouting([{ name: '原有节点' }]);
  assert.deepEqual(groups.find((g) => g.name === 'X').proxies, [
    '节点选择',
  ]);
  assert.ok(
    groups.find((g) => g.name === '节点选择').proxies.includes('原有节点'),
  );
});

test('X lists only its measured candidates in X-specific order', () => {
  const nodes = parseAddresses('192.0.2.1#one\n192.0.2.2#two\n192.0.2.3#three');
  const { groups } = clashRouting(nodes, { twitter: ['192.0.2.3', '192.0.2.1'] });
  assert.deepEqual(groups.find(g => g.name === 'X').proxies, ['three', 'one', '节点选择']);
});
