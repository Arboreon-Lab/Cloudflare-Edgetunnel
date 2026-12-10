import test from 'node:test';
import assert from 'node:assert/strict';
import { clashRouting, clashGroupNames } from '../runtime/clash.mjs';
import { parseAddresses } from '../runtime/subscription.mjs';

test('Clash groups use measured tags, safe name collisions and specific rules before generic rules', () => {
  const entries = parseAddresses(
    '1.1.1.1#日本-优化-GPT\n2.2.2.2#新加坡-优化2-Gemini-GPT\n3.3.3.3#ChatGPT\n4.4.4.4#未测',
    443,
    clashGroupNames,
  );
  const { groups, rules } = clashRouting(entries);
  const byName = Object.fromEntries(groups.map((group) => [group.name, group]));
  assert.deepEqual(Object.keys(byName), [
    '节点选择',
    '自动选择',
    'ChatGPT',
    'Gemini',
    'Twitter',
    '谷歌服务',
  ]);
  assert.deepEqual(byName.ChatGPT.proxies, [
    '节点选择',
    '日本-优化-GPT',
    '新加坡-优化2-Gemini-GPT',
  ]);
  assert.deepEqual(byName.Gemini.proxies, [
    '节点选择',
    '新加坡-优化2-Gemini-GPT',
  ]);
  assert.equal(byName['节点选择'].proxies[0], '自动选择');
  assert.equal(byName['自动选择'].type, 'url-test');
  assert.ok(byName.Twitter.proxies.includes('ChatGPT-2'));
  assert.ok(
    rules.indexOf('DOMAIN-SUFFIX,gemini.google.com,Gemini') <
      rules.indexOf('DOMAIN-SUFFIX,google.com,谷歌服务'),
  );
  assert.equal(rules.at(-1), 'MATCH,节点选择');
});

test('Old ADD entries without tags preserve selectable service routes', () => {
  const { groups } = clashRouting([{ name: '原有节点' }]);
  assert.deepEqual(groups.find((g) => g.name === 'ChatGPT').proxies, [
    '节点选择',
  ]);
  assert.ok(
    groups.find((g) => g.name === '节点选择').proxies.includes('原有节点'),
  );
});
