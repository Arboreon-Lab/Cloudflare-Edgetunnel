import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// On macOS a TUN can capture the more-specific route to each candidate. Bind
// only the test sockets to the device's active physical IPv4 interface.
export async function probeNetwork() {
  if (process.platform !== 'darwin') return {};
  const links = Object.entries(networkInterfaces()).flatMap(([name, addresses]) => {
    const ip = addresses.find(item => item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'));
    return ip ? [{ name, localAddress: ip.address }] : [];
  });
  const physical = links.filter(link => /^en\d+$/.test(link.name));
  if (physical.length === 1) return physical[0];
  if (!links.some(link => link.name.startsWith('utun'))) return {};
  const { stdout } = await promisify(execFile)('/sbin/route', ['-n', 'get', 'default'], { timeout: 2000 });
  const primary = /interface:\s+(\S+)/.exec(stdout)?.[1];
  const selected = physical.find(link => link.name === primary);
  if (!selected) throw Error('无法确认当前 Wi-Fi 或有线网卡，已停止测速以免混入其他代理。');
  return selected;
}

export function buildCandidates(perOctet = 16) {
  const prefixes = [
    ...Array.from({ length: 15 }, (_, i) => '104.' + (16 + i)),
    '172.64', '172.65', '172.66', '172.67', '162.159',
  ];
  return prefixes.flatMap(prefix => Array.from({ length: perOctet }, (_, i) => `${prefix}.${i}.1`));
}

// Keep bounded slots busy without creating a promise or timer for each queued IP.
export async function forEachLimit(items, concurrency, task, signal) {
  let cursor = 0;
  const run = async () => {
    while (cursor < items.length) {
      signal?.throwIfAborted();
      await task(items[cursor++]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, run));
}

export async function testIP(ip, { port = 443, tries = 2, timeout = 2000, sni, signal, localAddress } = {}) {
  let best = Infinity;
  for (let attempt = 0; attempt < tries; attempt++) {
    signal?.throwIfAborted();
    const start = performance.now();
    const options = { host: ip, port, signal, localAddress };
    const socket = sni ? tls.connect({ ...options, servername: sni }) : net.connect(options);
    socket.setTimeout(timeout, () => socket.destroy(Error('入口连接超时')));
    try {
      await once(socket, sni ? 'secureConnect' : 'connect');
      best = Math.min(best, (performance.now() - start) / 1000);
    } catch {
      signal?.throwIfAborted();
    } finally {
      socket.destroy();
    }
  }
  return best;
}

export async function testBatch(ips, { concurrency = 50, onProgress, ...options } = {}) {
  const results = [];
  let done = 0;
  await forEachLimit(ips, concurrency, async ip => {
    const seconds = await testIP(ip, options);
    if (Number.isFinite(seconds)) results.push({ ip, ms: seconds * 1000 });
    onProgress?.(++done, ips.length);
  }, options.signal);
  return results.sort((a, b) => a.ms - b.ms);
}

// A busy link can make the fast TLS pass miss usable entries. Only retry the
// missed IPs, keeping both passes on the same interface with the same SNI.
export async function screenCandidates(ips, { retryMisses, onRetry, ...options }, batch = testBatch) {
  const first = await batch(ips, options);
  if (!retryMisses || first.length === ips.length) return { ranked: first, recovered: 0 };
  const reached = new Set(first.map(row => row.ip));
  const missed = ips.filter(ip => !reached.has(ip));
  options.signal?.throwIfAborted();
  onRetry?.(missed.length);
  const extra = await batch(missed, { ...options, concurrency: 6, tries: 2, timeout: 5000 });
  const ranked = first.concat(extra).sort((a, b) => a.ms - b.ms);
  return { ranked, recovered: extra.length };
}

export function toADDContent(ranked, n = 30) {
  return ranked.slice(0, n)
    .map(({ ip, name }, i) => ip + '#' + (name || 'CF-优化' + (i ? i + 1 : '')))
    .join('\n') + '\n';
}
