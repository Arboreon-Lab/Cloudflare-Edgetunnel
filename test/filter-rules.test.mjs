import test from 'node:test';
import assert from 'node:assert/strict';
import { FILTER_RULES, rankByRule } from '../lib/filter-rules.mjs';
import { toADDContent } from '../lib/optimize-ips.mjs';
const ranked = [
  { ip: '192.0.2.1', ms: 10 },
  { ip: '192.0.2.2', ms: 20 },
];
for (const rule of Object.keys(FILTER_RULES))
  test('rank and export ' + rule, async () => {
    const list = await rankByRule(ranked, {
      rule,
      count: 2,
      probeColo: async () => 'NRT',
      probeService: async (ip, { service }) => ({
        ok: ip === ranked[1].ip,
        ms: 25,
        tag: ip === ranked[1].ip && service !== 'twitter',
      }),
      probeSpeed: async (ip) => ({ mbps: ip === ranked[1].ip ? 15 : 1 }),
    });
    assert.equal(list[0].ip, rule === 'latency' ? ranked[0].ip : ranked[1].ip);
    if (['google', 'gemini', 'openai', 'twitter'].includes(rule))
      assert.equal(list.length, 1);
    const tags = {
      google: '-Gemini',
      gemini: '-Gemini',
      openai: '-GPT',
      balanced: '-Gemini-GPT',
    };
    assert.equal(list[0].name, '日本-优化' + (tags[rule] || ''));
    assert.ok(
      toADDContent(list).startsWith(list[0].ip + '#' + list[0].name + '\n'),
    );
  });

test('Speed and balanced exclude failed speed measurements without filling the list', async () => {
  const opts = {
    probeService: async () => ({ ok: true, tag: true, ms: 20 }),
    probeSpeed: async (ip) => ({ mbps: ip === ranked[1].ip ? 15 : null }),
    probeColo: async () => 'LAX',
  };
  for (const rule of ['speed', 'balanced']) {
    const list = await rankByRule(ranked, { rule, ...opts });
    assert.deepEqual(
      list.map(({ ip }) => ip),
      [ranked[1].ip],
    );
    assert.match(list[0].name, /^美国LA-优化/);
    if (rule === 'balanced') assert.equal(list[0].score, 100);
  }
});
