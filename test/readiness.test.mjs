import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForReady } from '../lib/readiness.mjs';
import { listPagesDomains } from '../lib/cf-api.mjs';
import { measureDownloads } from '../lib/filter-rules.mjs';

test('domain must be active and HTTPS must return a nonempty subscription', async () => {
  let time = 0, probes = 0;
  const result = await waitForReady({
    status: async () => time ? 'active' : 'pending',
    probe: async () => {
      if (++probes === 1) throw Error('522');
      return probes === 2 ? 0 : 1;
    },
    now: () => time, wait: async ms => { time += ms; },
  });
  assert.equal(time, 30000);
  assert.equal(probes, 3);
  assert.equal(result, 1);
});

test('pending DNS times out without probing, permanent failure stops immediately', async () => {
  for (const current of ['pending', 'error', 'failed', 'blocked', 'deactivated']) {
    let time = 0, probes = 0;
    await assert.rejects(waitForReady({
      status: async () => current, probe: async () => ++probes,
      now: () => time, wait: async ms => { time += ms; }, timeout: 22000,
    }), current === 'pending' ? /超时/ : /验证失败/);
    assert.equal(probes, 0);
    assert.equal(time, current === 'pending' ? 22000 : 0);
  }
});

test('a slow domain query cannot start a probe after the deadline', async () => {
  let time = 0, probes = 0;
  await assert.rejects(waitForReady({
    now: () => time, timeout: 500,
    status: async () => { time = 501; return 'active'; },
    probe: async () => ++probes,
  }), /超时/);
  assert.equal(probes, 0);
});

test('timeout and caller cancellation stop a pending status request or subscription read', { timeout: 2000 }, async () => {
  for (const stuck of ['status', 'probe']) {
    for (const cancel of [true, false]) {
      let received;
      const ctl = new AbortController();
      const pending = waitForReady({
        status: async () => 'active', signal: ctl.signal, timeout: cancel ? 1000 : 30,
        [stuck]: signal => {
          received = signal;
          if (cancel) queueMicrotask(() => ctl.abort());
          return new Promise(() => {});
        },
      });
      await assert.rejects(pending, cancel ? { name: 'AbortError' } : /超时/);
      assert.ok(received.aborted);
    }
  }
});

test('a denied management request stops immediately without an HTTPS probe', async () => {
  const denied = Object.assign(Error('access denied'), { status: 403 });
  await assert.rejects(waitForReady({
    status: async () => { throw denied; },
    probe: () => assert.fail(), wait: () => assert.fail(),
  }), denied);
});

test('readiness finds a domain beyond the first page and stops pagination on abort', async t => {
  const visited = [];
  const ctl = new AbortController();
  t.mock.method(globalThis, 'fetch', async url => {
    const page = Number(new URL(url).searchParams.get('page'));
    visited.push(page);
    if (visited.length === 3) ctl.abort();
    return Response.json({
      success: true,
      result: [{ name: page === 1 ? 'other.example.test' : 'qa.example.test', status: 'active' }],
      result_info: { total_count: 2, total_pages: 2 },
    });
  });
  const domains = await listPagesDomains('test', 'acct', 'qa');
  assert.equal(domains.at(-1).name, 'qa.example.test');
  await assert.rejects(listPagesDomains('test', 'acct', 'qa', ctl.signal), { name: 'AbortError' });
  assert.deepEqual(visited, [1, 2, 1]);
});

test('a zero or elapsed Retry-After paces the retry without a full-minute pause', async () => {
  for (const [retryAfter, delay] of [['0', 1000], ['Wed, 01 Jan 2020 00:00:00 GMT', 1000],
    [' 13 ', 13000], [null, 60000], ['invalid', 60000]]) {
    let calls = 0;
    const waits = [];
    await measureDownloads([1], async () => ++calls === 1 ? { status: 429, retryAfter } : { mbps: 1 },
      { wait: async ms => waits.push(ms) });
    assert.deepEqual(waits, [delay]);
    assert.equal(calls, 2);
  }
});

test('multiple 429s respect longest cooldown, then finish every IP exactly once', async () => {
  const waits = [], counts = [], tries = new Map();
  await measureDownloads([1,2,3,4,5,6], async ip => {
    const n = (tries.get(ip) || 0) + 1;
    tries.set(ip, n);
    if (ip === 1 && n <= 2 || ip === 2 && n === 1) return {status:429,retryAfter:String(ip * 15)};
    return {mbps:10};
  }, {wait:async ms=>waits.push(ms),onProgress:n=>counts.push(n)});
  assert.deepEqual(counts,[1,2,3,4,5,6]);
  assert.deepEqual(waits,[30000,15000,2000,2000,2000,2000]);
  assert.equal(tries.size,6);
});

test('long Retry-After and cancellation never trigger an early retry', async () => {
  for (const duration of [12,301]) {
    const ctl = new AbortController();
    let calls = 0;
    await assert.rejects(measureDownloads([1], async () => {
      calls++;
      return {status:429,retryAfter:String(duration)};
    }, {signal:ctl.signal,wait:async () => ctl.abort()}), duration===12?/abort/i:/限流/);
    assert.equal(calls,1);
  }
});
