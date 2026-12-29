import test from 'node:test';
import assert from 'node:assert/strict';
import { BALANCED_SERVICES, FILTER_RULES, measureDownloads, rankByRule, selectWithRegionCoverage } from '../lib/filter-rules.mjs';
import { buildCandidates, screenCandidates, toADDContent } from '../lib/optimize-ips.mjs';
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
        tag: ip === ranked[1].ip,
      }),
      probeSpeed: async (ip) => ({ mbps: ip === ranked[1].ip ? 15 : 1 }),
    });
    assert.equal(list[0].ip, rule === 'latency' ? ranked[0].ip : ranked[1].ip);
    if (['google', 'gemini'].includes(rule))
      assert.equal(list.length, 1);
    const tags = {
      google: '-Gemini',
      gemini: '-Gemini',
      balanced: '-Gemini',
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
    if (rule === 'balanced') assert.equal(list[0].stability.reachableServices, BALANCED_SERVICES.length);
  }
});

test('regional coverage keeps the best measured representative and preserves rank order', () => {
  const pool = [
    { ip: 'one', region: '美国LA' }, { ip: 'two', region: '美国SJC' },
    { ip: 'three', region: '日本' }, { ip: 'four', region: '新加坡' },
    { ip: 'five', region: 'CF' },
  ];
  assert.deepEqual(selectWithRegionCoverage(pool, 3).map(x=>x.ip), ['one','three','four']);
  assert.deepEqual(selectWithRegionCoverage(pool, 4).map(x=>x.ip), ['one','two','three','four']);
});

test('an unavailable service blocks publication after the full pool has been measured', async () => {
  const pool = Array.from({ length: 320 }, (_, i) => ({ ip: 'candidate-' + i, ms: i + 1 }));
  const calls = new Map();
  const downloads = new Set();
  let checked;
  let summary;
  await assert.rejects(rankByRule(pool, {
    rule: 'balanced', requireCoverage: true,
    probeService: async (ip, { service }) => {
      const key = ip + '/' + service;
      const round = (calls.get(key) ?? 0) + 1;
      calls.set(key, round);
      if (service === 'telegram' && round > 1) return { ok: false, code: 'VLESS_UNCONFIRMED' };
      return { ok: true, ms: 50 };
    },
    probeSpeed: async ip => {
      downloads.add(ip);
      return { mbps: ip === 'candidate-319' ? null : 12 };
    },
    probeColo: async () => 'NRT',
    onCandidates: async rows => { checked = rows.map(row => row.ip); },
    onSummary: value => { summary = value; },
  }), /最终分类未达标：Google 319\/5，Telegram 0\/5/);
  assert.equal(calls.size, 320 * BALANCED_SERVICES.length);
  assert.ok([...calls.values()].every(rounds => rounds === 4));
  assert.equal(downloads.size, 320);
  assert.equal(checked.length, 319);
  assert.ok(!checked.includes('candidate-319'));
  assert.equal(summary.firstPass.telegram, 320);
  assert.equal(summary.stable.telegram, 0);
  assert.equal(summary.disconnected.telegram, 960);
  assert.equal(summary.coverage.github, 319);
});

test('the full candidate list retries only missed entries on the same interface', async () => {
  const ips = buildCandidates();
  assert.equal(new Set(ips).size, 320);
  const retry = [];
  const result = await screenCandidates(ips, {
    sni: 'qa.example', localAddress: '192.0.2.10', retryMisses: true, onRetry: n => retry.push(n),
  }, async (pool, options) => {
    assert.equal(options.localAddress, '192.0.2.10');
    assert.equal(options.sni, 'qa.example');
    if (!options.timeout) {
      assert.deepEqual(pool, ips);
      return ips.slice(0, 139).map((ip, i) => ({ ip, ms: i + 10 }));
    }
    assert.deepEqual(pool, ips.slice(139));
    assert.equal(options.concurrency, 6);
    assert.equal(options.timeout, 5000);
    return pool.slice(0, 40).map(ip => ({ ip, ms: 5 }));
  });
  assert.deepEqual(retry, [181]);
  assert.equal(result.recovered, 40);
  assert.equal(result.ranked.length, 179);
  assert.equal(result.ranked[0].ip, ips[139]);
});

test('balanced publication includes the last five service-qualified IPs and has no total cap', async () => {
  const pool = buildCandidates().map((ip, i) => ({ ip, ms: i + 1 }));
  const lastFive = new Set(pool.slice(-5).map(row => row.ip));
  const rounds = new Map();
  const active = new Map();
  let summary;
  const rows = await rankByRule([...pool, pool[0]], {
    rule: 'balanced', requireCoverage: true,
    probeService: async (ip, {service}) => {
      const k = ip + '/' + service;
      rounds.set(k, (rounds.get(k) || 0) + 1);
      active.set(service, (active.get(service) || 0) + 1);
      assert.ok(active.get(service) <= 3);
      await Promise.resolve();
      active.set(service, active.get(service) - 1);
      return { ok: service !== 'telegram' || lastFive.has(ip), ms: 20 };
    },
    probeSpeed: async () => ({mbps:20}),
    probeColo: async () => 'NRT',
    onSummary: (s) => { summary = s; },
  });
  assert.equal(rows.length, 320);
  assert.equal(rounds.size, 320 * BALANCED_SERVICES.length);
  assert.equal(toADDContent(rows, rows.length).trimEnd().split('\n').length, 320);
  assert.ok(rows.every(row => row.name && row.services.google.stable));
  assert.deepEqual(summary.coverage, { google: 320, telegram: 5, github: 320, streaming: 320 });
  assert.ok([...rounds.values()].every(value => value === 4));
});

test('duplicate IPs cannot fill the minimum per service', async () => {
  const rows = Array.from({ length: 6 }, () => ({ ip: '192.0.2.1', ms: 20 }));
  await assert.rejects(rankByRule(rows, {
    rule: 'balanced', requireCoverage: true,
    probeService: async () => ({ ok: true, ms: 10 }),
    probeColo: async () => 'SIN',
    probeSpeed: async () => ({ mbps: 10 }),
  }), /Telegram 1\/5/);
});

test('single-service checks verify Google and reject a one-round success', async () => {
  const pool = buildCandidates().map((ip, ms) => ({ ip, ms }));
  const visits = new Map();
  const rows = await rankByRule(pool, {
    rule: 'google', requireCoverage: true,
    probeService: async (ip, { service }) => {
      assert.equal(service, 'google');
      const count = visits.get(ip) ?? 0;
      visits.set(ip, count + 1);
      return { ok: ip !== pool[0].ip || count === 0, tag: true, ms: 60 };
    },
    probeColo: async () => 'SIN',
    probeSpeed: () => assert.fail('single-service check should not download'),
  });
  assert.equal(rows.length, 79);
  assert.ok(rows.slice(0, 30).every(row => row.name));
  assert.ok(rows.every(row => row.ip !== pool[0].ip && row.services.google.stable));
  assert.ok([...visits.values()].every(count => count === 4));
});

test('a cancelled check never starts the next round or a download', async () => {
  const controller = new AbortController();
  const rows = Array.from({ length: 7 }, (_, i) => ({ ip: '192.0.2.' + (i + 1), ms: 20 }));
  await assert.rejects(rankByRule(rows, {
    rule: 'balanced', requireCoverage: true, signal: controller.signal,
    probeService: async () => {
      controller.abort();
      return { ok: true, ms: 10 };
    },
    probeSpeed: () => assert.fail('unexpected download'),
  }), { name: 'AbortError' });
});

test('balanced publication rechecks service coverage after speed failures', async () => {
  const pool = Array.from({ length: 6 }, (_, i) => ({
    ip: '192.0.2.' + (i + 1), ms: i + 1,
  }));
  await assert.rejects(rankByRule(pool, {
    rule: 'balanced',
    requireCoverage: true,
    probeService: async (ip, { service }) => ({
      ok: service !== 'streaming' || ip !== pool[5].ip,
      ms: 20,
    }),
    probeSpeed: async (ip) => ({ mbps: ip === pool[0].ip ? null : 20 }),
    probeColo: async () => 'NRT',
  }), /最终分类未达标.*流媒体 4\/5/);
});

test('download throttling pauses the queue, retries serially and counts each IP once', async () => {
  const seen = [], waits = [], progress = [];
  let paused = false, active = 0;
  await measureDownloads([1, 2, 3, 4, 5], async ip => {
    seen.push(ip);
    active++;
    if (paused) assert.equal(active, 1);
    await Promise.resolve();
    active--;
    if (ip === 1 && !paused) return { status: 429, retryAfter: '90' };
    return { mbps: 12 };
  }, {
    onLimit(seconds, done) {
      assert.equal(seconds, paused ? 0 : 90);
      assert.equal(done, 2);
      paused = true;
    },
    wait: async ms => waits.push(ms),
    onProgress: done => progress.push(done),
  });
  assert.deepEqual(seen, [1, 2, 3, 1, 4, 5]);
  assert.deepEqual(waits, [90000, 1000, 1000]);
  assert.deepEqual(progress, [1, 2, 3, 4, 5]);
});

test('429 stage events preserve completed downloads during cooldown and resume', async () => {
  const stages = [];
  let count = 0;
  const result = await rankByRule(ranked, {
    rule: 'speed',
    probeSpeed: async ip => ip === ranked[0].ip && count++ === 0
      ? { status: 429, retryAfter: '1' } : { mbps: 5 },
    probeColo: async () => 'NRT',
    onStage: event => stages.push(event),
  });
  assert.equal(result.length, 2);
  assert.deepEqual(stages.filter(stage => 'retryAfterSeconds' in stage)
    .map(({ stage, done, count, retryAfterSeconds }) => [stage, done, count, retryAfterSeconds]),
  [['speed', 1, 2, 1], ['speed', 1, 2, 0]]);
});

test('persistent 429 preserves the subscription and stops further requests', async () => {
  const waits = [];
  await assert.rejects(measureDownloads([1], async () => ({ status: 429 }), {
    wait: async ms => waits.push(ms),
  }), /仍在限流.*原订阅名单已保留/);
  assert.deepEqual(waits, [60000, 60000, 60000]);
});

test('four-service balanced selection excludes the retired rule', async () => {
  assert.deepEqual(BALANCED_SERVICES, ['google', 'telegram', 'github', 'streaming']);
  assert.equal(Object.hasOwn(FILTER_RULES, 'twitter'), false);
  await assert.rejects(rankByRule([], { rule: 'twitter' }), /未知筛选规则/);
});
