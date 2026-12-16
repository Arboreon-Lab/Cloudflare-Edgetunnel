import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBalanced, summarizeBalancedSamples } from '../lib/balanced-metrics.mjs';
import { rankByRule } from '../lib/filter-rules.mjs';

test('stability counts longest consecutive failures per reachable service', () => {
  const pass = { ok: true, elapsedMs: 180, ms: 25 };
  const fail = { ok: false };
  const result = summarizeBalancedSamples({
    google: [fail, fail, pass, fail],
    openai: [fail, fail, fail, fail],
    twitter: [pass, fail, pass, fail],
  });
  assert.equal(result.reachableServices, 2);
  assert.equal(result.totalServices, 3);
  assert.equal(result.longestFailureStreak, 2);
  assert.equal(result.successful, 3);
  assert.equal(result.attempted, 8);
  assert.equal(result.responseMs, 180);
});

test('ranking prioritizes all four dimensions and distinguishes insufficient load data', () => {
  const candidate = (name, changes = {}) => ({
    name, mbps: 15, ms: 20, ...changes,
    stability: {
      reachableServices: 2, longestFailureStreak: 0, successful: 8, attempted: 8,
      responseMs: 100, ...changes.stability,
      load: { status: 'measured', ms: 142, baselineMs: 100, ...changes.stability?.load },
    },
  });
  const worse = [
    candidate('unreached', { mbps: 999, stability: { reachableServices: 1 } }),
    candidate('streak', { mbps: 999, stability: { longestFailureStreak: 1 } }),
    candidate('more-failures', { mbps: 999, stability: { successful: 6 } }),
    candidate('load-slower', { mbps: 999, stability: { load: { ms: 308 } } }),
    candidate('load-failed', { mbps: 999, stability: { load: { status: 'failed' } } }),
    candidate('load-unknown', { mbps: 999, stability: { load: { status: 'insufficient' } } }),
    candidate('faster-download', { mbps: 40, stability: { responseMs: 150 } }),
    candidate('slower-response', { stability: { responseMs: 350 } }),
    candidate('baseline'),
  ];
  assert.deepEqual(worse.sort(compareBalanced).map(({name}) => name), [
    'faster-download', 'baseline', 'slower-response', 'load-slower', 'load-unknown',
    'load-failed', 'more-failures', 'streak', 'unreached',
  ]);
});

test('rankByRule measures load responses only when completed during body transfer', async () => {
  const ips = ['overlap', 'early-end', 'failed', 'no-service'];
  const started = new Set();
  const rows = await rankByRule(ips.map((ip, ms) => ({ip, ms})), {
    rule: 'balanced',
    probeService: async (ip, { service, timeout }) => {
      if (timeout !== 3000) return { ok: service === 'google' && ip !== 'no-service', ms: 80, elapsedMs: 120 };
      assert.equal(service, 'google');
      assert.ok(started.has(ip), 'loaded sample must start after body transfer starts');
      if (ip === 'early-end') await new Promise(resolve => setTimeout(resolve, 10));
      return { ok: ip !== 'failed', ms: 150, elapsedMs: 210 };
    },
    probeSpeed: async (ip, { onDownloadStart }) => {
      assert.notEqual(ip, 'no-service', 'unreachable candidates must not start downloads');
      started.add(ip);
      onDownloadStart();
      return { mbps: ip === 'overlap' ? 1 : 900 };
    },
    probeColo: async () => 'NRT',
  });
  assert.deepEqual(rows.map((r) => [r.ip, r.stability.load.status, r.stability.load.ms]), [
    ['overlap', 'measured', 210], ['early-end', 'insufficient', null], ['failed', 'failed', null],
  ]);
  assert.equal(rows[0].stability.load.baselineMs, 120);
  assert.equal(rows[0].services.google.ms, 120);
});

test('service ranking includes entry setup and uses the same device interface for every probe', async () => {
  const candidates = [{ ip: '192.0.2.1', ms: 1 }, { ip: '192.0.2.2', ms: 2 }];
  const localAddress = '192.0.2.100';
  const rows = await rankByRule(candidates, {
    rule: 'twitter', localAddress,
    probeService: async (ip, options) => {
      assert.equal(options.localAddress, localAddress);
      return ip === candidates[0].ip
        ? { ok: true, ms: 20, elapsedMs: 850 }
        : { ok: true, ms: 95, elapsedMs: 135 };
    },
    probeColo: async (_ip, options) => {
      assert.equal(options.localAddress, localAddress);
      return 'NRT';
    },
  });
  assert.equal(rows[0].ip, candidates[1].ip);
  assert.equal(rows[0].services.twitter.ms, 135);
});
