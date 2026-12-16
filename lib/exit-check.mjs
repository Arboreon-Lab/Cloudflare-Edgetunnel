import { isIP } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { probeExit } from './node-probe.mjs';
import { forEachLimit } from './optimize-ips.mjs';

const regions = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
const attempts = 3;
const text = value => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 96) : '';

function networkType(flags) {
  if (flags?.is_tor === true) return 'Tor';
  if (flags?.is_vpn === true) return 'VPN';
  if (flags?.is_proxy === true) return '代理';
  if (flags?.is_datacenter === true) return '数据中心';
  if (flags?.is_mobile === true) return '移动网络';
  return '类型未知';
}

export function summarizeExit(samples) {
  const addresses = new Set();
  const networks = new Map();
  let valid = 0;
  for (const sample of samples) {
    if (typeof sample?.ip !== 'string' || sample.ip.includes('%') || !isIP(sample.ip)) continue;
    valid++;
    const ip = isIP(sample.ip) === 6 ? new URL('http://[' + sample.ip + ']').hostname : sample.ip;
    addresses.add(ip);
    const code = text(sample.location?.country_code).toUpperCase();
    const country = /^[A-Z]{2}$/.test(code) ? regions.of(code) : text(sample.location?.country);
    const location = [country, text(sample.location?.city)].filter(Boolean).join(' · ') || '地区未知';
    const number = /^(?:AS)?(\d{1,10})$/i.exec(String(sample.isp?.asn ?? ''))?.[1];
    const asn = number && Number(number) > 0 && Number(number) <= 4294967295 ? 'AS' + Number(number) : '';
    const provider = text(sample.isp?.org) || text(sample.isp?.isp);
    const type = networkType(sample.risk);
    const network = { location, asn, provider, type };
    networks.set(JSON.stringify(network), network);
  }
  const distinct = addresses.size;
  const status = distinct > 1 ? 'changed' : valid === attempts ? 'consistent' : 'insufficient';
  const details = [...networks.values()];
  const asns = new Set(details.map(item => item.asn).filter(Boolean));
  const asnChanged = asns.size > 1 ? true : valid === attempts && details.every(item => item.asn) ? false : null;
  return { status, valid, attempts, distinct, asnChanged, networks: details };
}

// Each round establishes a fresh VLESS and HTTPS connection. Raw exit
// addresses are used only for equality checks within the current run.
export async function checkExits(rows, node, send, probe = probeExit) {
  const samples = new Map(rows.map(row => [row, []]));
  let limited = false;
  let done = 0;
  for (let round = 0; round < attempts && !limited && rows.length; round++) {
    if (round) await pause(650, undefined, { signal: node.signal });
    await forEachLimit(rows, 3, async row => {
      if (limited) return;
      try {
        const result = await probe(row.ip, { ...node, port: row.port ?? node.port });
        if (result?.limited) limited = true;
        else samples.get(row).push(result);
      } catch {
        node.signal?.throwIfAborted();
      }
      send({ type: 'progress', stage: 'exit', done: ++done, total: rows.length * attempts });
    }, node.signal);
  }
  node.signal?.throwIfAborted();
  const entries = rows.map(row => ({
    ip: row.ip, colo: row.colo, region: row.region, ...summarizeExit(samples.get(row)),
  }));
  send({ type: 'exits', entries, limited });
  return entries;
}
