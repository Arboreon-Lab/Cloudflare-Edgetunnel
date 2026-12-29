import { setTimeout as pause } from 'node:timers/promises';
import { probeColo, probeService, probeSpeed, SERVICES } from './node-probe.mjs';
import { compareBalanced, medianMs, summarizeBalancedSamples } from './balanced-metrics.mjs';
import { forEachLimit } from './optimize-ips.mjs';

export const FILTER_RULES = {
  latency: {
    label: '延迟优先（默认）',
    hint: '只测到 Cloudflare 边缘的 TLS 握手延迟，按延迟从低到高。最快，约 20 秒。',
    stages: ['latency'],
  },
  speed: {
    label: '速率优先',
    hint: '取延迟最低的一批 IP，逐个经节点实测下载速率，按速率从高到低。约 1～2 分钟。',
    stages: ['latency', 'speed'],
  },
  google: {
    label: 'Google',
    hint: '经节点连续验证 Google，至少 5 个 IP 通过四轮后写入。Gemini 入口可达的节点优先。',
    stages: ['latency', 'eligibility', 'service'],
  },
  gemini: {
    label: 'Gemini',
    hint: '经节点验证 Gemini 网页入口，至少 5 个 IP 通过四轮后写入，过滤地区限制页。',
    stages: ['latency', 'eligibility', 'service'],
  },
  balanced: {
    label: '综合优先',
    hint: '按可达性、稳定性、下载速率和延迟排序。Google、Telegram、GitHub 和流媒体各需至少 5 个节点通过四轮探测，并完成下载测速。',
    stages: ['latency', 'retry', 'eligibility', 'region', 'service', 'speed', 'exit'],
  },
};

const STAGE_LABELS = { latency: 'TLS 握手延迟', eligibility: '逐类核对可达性', region: '识别入口地区', service: '服务可用性', speed: '下载速率' };
export const BALANCED_SERVICES = Object.keys(SERVICES).filter(key => key !== 'gemini');
const BALANCED_ROUNDS = 4;
const MIN_PER_SERVICE = 5;

const SERVICE_LIMIT = 3;
const ROUND_PAUSE_MS = 650;
const SPEED_MAX_MS = 6000;
const SPEED_BYTES = 25000000;

const REGION_BY_COLO = {
  HKG: '香港', TPE: '台湾',
  NRT: '日本', HND: '日本', KIX: '日本', FUK: '日本', NGO: '日本', CTS: '日本',
  ICN: '韩国',
  SIN: '新加坡',
  BOM: '印度', MAA: '印度', DEL: '印度', BLR: '印度', HYD: '印度', CCU: '印度', AMD: '印度', GAU: '印度', COK: '印度', NAG: '印度', PNQ: '印度', BBI: '印度',
  YYZ: '加拿大', YVR: '加拿大', YUL: '加拿大', YOW: '加拿大', YWG: '加拿大', YEG: '加拿大', YYC: '加拿大', YHZ: '加拿大',
  FRA: '德国', DUS: '德国', MUC: '德国', HAM: '德国', BER: '德国', STR: '德国',
  LHR: '英国', MAN: '英国',
  CDG: '法国', MRS: '法国', LYS: '法国', NCE: '法国',
  AMS: '荷兰', MXP: '意大利', FCO: '意大利', LIN: '意大利', PMO: '意大利', MAD: '西班牙', BCN: '西班牙',
  ZRH: '瑞士', ARN: '瑞典', OSL: '挪威', HEL: '芬兰', CPH: '丹麦', WAW: '波兰', VIE: '奥地利', PRG: '捷克',
  DUB: '爱尔兰', BRU: '比利时', LIS: '葡萄牙', IST: '土耳其', TLV: '以色列',
  DXB: '阿联酋', AUH: '阿联酋', DOH: '卡塔尔', RUH: '沙特', JED: '沙特',
  JNB: '南非', CPT: '南非', LOS: '尼日利亚', NBO: '肯尼亚', CAI: '埃及',
  GRU: '巴西', GIG: '巴西', EZE: '阿根廷', SCL: '智利', BOG: '哥伦比亚', MEX: '墨西哥', LIM: '秘鲁',
  SYD: '澳大利亚', MEL: '澳大利亚', BNE: '澳大利亚', PER: '澳大利亚', AKL: '新西兰',
  BKK: '泰国', KUL: '马来西亚', MNL: '菲律宾', CGK: '印度尼西亚', SGN: '越南', HAN: '越南',
  DAC: '孟加拉', KHI: '巴基斯坦', ISB: '巴基斯坦', CMB: '斯里兰卡',
  LAX: '美国LA', SJC: '美国SJC', SEA: '美国SEA', ORD: '美国ORD', DFW: '美国DFW', IAD: '美国IAD', EWR: '美国EWR',
  ATL: '美国ATL', MIA: '美国MIA', DEN: '美国DEN', IAH: '美国IAH', MSP: '美国MSP', BOS: '美国BOS',
  CLT: '美国CLT', DTW: '美国DTW', FLL: '美国FLL', MCI: '美国MCI', MCO: '美国MCO', MEM: '美国MEM',
  PHX: '美国PHX', PHL: '美国PHL', PIT: '美国PIT', PDX: '美国PDX', RDU: '美国RDU', SMF: '美国SMF',
  SLC: '美国SLC', SAN: '美国SAN', SAT: '美国SAT', TPA: '美国TPA', BUF: '美国BUF', STL: '美国STL',
  IND: '美国IND', CLE: '美国CLE', CMH: '美国CMH', BNA: '美国BNA', HNL: '美国HNL',
};
export const regionOf = (colo) => (colo ? (REGION_BY_COLO[colo] || `CF-${colo}`) : 'CF');

export function nodeName(region, seq, services = {}) {
  const tags = [];
  if (services.google?.tag || services.gemini?.tag) tags.push('Gemini');
  return `${region}-优化${seq > 1 ? seq : ''}${tags.length ? '-' + tags.join('-') : ''}`;
}

/** Reserve one proven candidate per known region, then keep the existing rank order. */
export function selectWithRegionCoverage(ranked, limit) {
  const chosen = new Set();
  const regions = new Set();
  for (const entry of ranked) {
    if (chosen.size === limit) break;
    if (!entry.region || entry.region.startsWith('CF')) continue;
    const area = entry.region.startsWith('美国') ? '美国' : entry.region;
    if (regions.has(area)) continue;
    regions.add(area);
    chosen.add(entry);
  }
  for (const entry of ranked) {
    if (chosen.size === limit) break;
    chosen.add(entry);
  }
  return ranked.filter(entry => chosen.has(entry));
}

const bySpeed = (a, b) => (b.mbps ?? -1) - (a.mbps ?? -1) || a.ms - b.ms;

function countCoverage(rows, field, services) {
  const counts = {};
  for (const service of services) {
    counts[service] = rows.filter(row => row.services[service][field]).length;
  }
  return counts;
}

function requireMinimum(counts, stage, diagnostics = {}) {
  if (Object.values(counts).some(count => count < MIN_PER_SERVICE)) {
    const services = Object.keys(counts);
    const labels = services.map(key => SERVICES[key].label + ' ' + counts[key] + '/' + MIN_PER_SERVICE);
    const failures = services.filter(key => diagnostics[key]).map(key => SERVICES[key].label + ' ' + diagnostics[key] + ' 次');
    const detail = failures.length ? '节点在确认前断开连接（' + failures.join('、') + '）。' : '';
    throw Error(stage + '未达标：' + labels.join('，') + '。' + detail + '原订阅名单已保留。');
  }
}

// Schedule rounds by service. Slow destinations cannot occupy every slot, and
// the sampling interval is shared by the round instead of blocking each worker.
async function sampleServices(rows, services, node, probe, first, end, progress) {
  if (rows.length === 0) return;
  let done = 0;
  const total = rows.length * services.length * (end - first);
  await Promise.all(services.map(async (service, index) => {
    // Spread each destination's first connections across different entries.
    const offset = Math.floor(rows.length * index / services.length);
    const queue = offset ? rows.slice(offset).concat(rows.slice(0, offset)) : rows;
    for (let round = first; round < end; round++) {
      if (round) await pause(ROUND_PAUSE_MS, undefined, { signal: node.signal });
      await forEachLimit(queue, SERVICE_LIMIT, async row => {
        const previous = row.services[service];
        const result = await probe(row.ip, { ...node, service, withGemini: !previous?.ok });
        (row.samples[service] ??= []).push(result);
        if (!previous || result.ok) row.services[service] = { ...result, tag: !!(previous?.tag || result.tag) };
        progress?.(++done, total);
      }, node.signal);
    }
  }));
}

function summarize(row, balanced) {
  for (const [key, results] of Object.entries(row.samples)) {
    row.services[key].stable = results.length === BALANCED_ROUNDS && results.every(result => result.ok);
    row.services[key].ms = medianMs(results.filter(r => r.ok).map(r => r.elapsedMs ?? r.ms));
  }
  if (balanced) {
    row.stability = summarizeBalancedSamples(row.samples);
    const service = BALANCED_SERVICES.find(key => row.services[key].stable)
      ?? BALANCED_SERVICES.find(key => row.services[key].ok);
    if (service) {
      row.stability.load.service = service;
      row.stability.load.baselineMs = row.services[service].ms;
    }
  }
  delete row.samples;
}

async function measureSpeed(entry, node, probe, download, coverageCheck = false) {
  const load = entry.stability?.load;
  let pendingResponse, overlap;
  function onDownloadStart() {
    if (!load?.service || pendingResponse) return;
    overlap = new AbortController();
    const signal = node.signal ? AbortSignal.any([node.signal, overlap.signal]) : overlap.signal;
    pendingResponse = probe(entry.ip, {
      ...node, service: load.service, timeout: 3000, withGemini: false, signal,
    }).then((result) => {
      if (signal.aborted) return;
      load.status = result.ok ? 'measured' : 'failed';
      load.ms = result.ok ? result.elapsedMs ?? result.ms : null;
    }, () => {
      if (!signal.aborted) load.status = 'failed';
    });
  }
  try {
    const speed = await download(entry.ip, {
      ...node, maxMs: SPEED_MAX_MS, maxBytes: coverageCheck ? 4 * 1024 * 1024 : SPEED_BYTES,
      onDownloadStart: load ? onDownloadStart : undefined,
    });
    entry.mbps = speed.mbps;
    return speed;
  } finally {
    // An unfinished sample can no longer overlap. Release its network slot.
    overlap?.abort();
    await pendingResponse;
  }
}

// Do not keep sending parallel requests when the download site is throttling.
// This queue exists only during the manual run and respects cancellation.
export async function measureDownloads(pool, measure, { signal, onProgress, onLimit, wait = pause } = {}) {
  let done = 0, cooldown = 0;
  const deferred = [];
  const retryDelay = value => {
    const hint = String(value ?? '').trim();
    const ms = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
    // Missing advice uses the conservative default. Zero and expired dates still pace requests.
    return Number.isNaN(ms) ? 60000 : Math.max(1000, ms);
  };
  function complete() {
    done++;
    onProgress?.(done, pool.length);
  }
  await forEachLimit(pool, 3, async row => {
    if (cooldown) return;
    const result = await measure(row);
    if (result.status !== 429) return complete();
    cooldown = Math.max(cooldown, retryDelay(result.retryAfter));
    deferred.push(row);
  }, signal);
  if (!cooldown) return;
  // Only a prefix has been dispatched. Retry throttled entries before untouched ones.
  deferred.push(...pool.slice(done + deferred.length));
  let interval = 1000, budget = 300000;
  for (const row of deferred) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      if (cooldown) {
        if (cooldown > budget || attempt >= 3) {
          throw Error('测速站仍在限流，请稍后重试。原订阅名单已保留。');
        }
        budget -= cooldown;
        onLimit?.(Math.ceil(cooldown / 1000), done);
        await wait(cooldown, undefined, { signal });
        cooldown = 0;
        onLimit?.(0, done);
      } else {
        await wait(interval, undefined, { signal });
      }
      signal?.throwIfAborted();
      const result = await measure(row);
      if (result.status !== 429) {
        complete();
        break;
      }
      cooldown = Math.max(retryDelay(result.retryAfter), 10000 * 2 ** attempt);
      interval = Math.min(5000, interval * 2);
    }
  }
}

export async function rankByRule(ranked, opts = {}) {
  const {
    rule = 'latency', host, uuid, port, localAddress, count = 30, requireCoverage, signal, onStage, onProgress, onSummary,
    probeService: probe = probeService, probeSpeed: download = probeSpeed, probeColo: locate = probeColo,
  } = opts;
  if (!Object.hasOwn(FILTER_RULES, rule)) throw Error('未知筛选规则：' + rule);
  const balanced = rule === 'balanced';
  const services = balanced ? BALANCED_SERVICES : [rule];
  const strict = requireCoverage && FILTER_RULES[rule].stages.includes('service');
  const stages = FILTER_RULES[rule].stages.filter(key => strict || (key !== 'eligibility' && key !== 'retry'));
  const node = { host, uuid, port, localAddress, timeout: 8000, signal };
  const seen = new Set();
  let rows = [];
  for (const { ip, ms } of ranked) {
    if (strict && seen.has(ip)) continue;
    seen.add(ip);
    rows.push({ ip, ms, mbps: null, services: {}, colo: '', region: '', name: null });
  }
  const stage = (key, size, rounds = 0, label, progress) => {
    const special = balanced && { service: '服务可达性与稳定性', speed: '下载速率与负载响应' }[key];
    onStage?.({
      stage: key, label: label || special || STAGE_LABELS[key], index: stages.indexOf(key) + 1,
      total: stages.length, count: size, ...(rounds && { probes: rounds * size * services.length }), ...progress,
    });
  };
  async function region(row) {
    row.colo = await locate(row.ip, { host, port, localAddress, signal });
    row.region = regionOf(row.colo);
  }

  const total = rows.length;
  const disconnected = {};
  let firstPass, stable;
  if (stages.includes('service')) {
    if (!strict || !balanced) rows = rows.slice(0, 80);
    const tested = rows.length;
    for (const row of rows) row.samples = {};
    if (strict) {
      stage('eligibility', rows.length, 1);
      await sampleServices(rows, services, node, probe, 0, 1, onProgress);
      firstPass = countCoverage(rows, 'ok', services);
      if (!balanced) {
        const failures = rows.filter(row => row.services[rule].code === 'VLESS_UNCONFIRMED').length;
        requireMinimum(firstPass, '首轮可达性', { [rule]: failures });
        rows = rows.filter(row => row.services[rule].ok);
      }
    }
    if (balanced) {
      stage('region', rows.length);
      let done = 0;
      await forEachLimit(rows, 20, async row => {
        await region(row);
        onProgress?.(++done, rows.length);
      }, signal);
      if (!strict) rows = selectWithRegionCoverage(rows, 36);
    }
    const rounds = balanced || strict ? BALANCED_ROUNDS : 1;
    const first = strict ? 1 : 0;
    stage('service', rows.length, rounds - first);
    await sampleServices(rows, services, node, probe, first, rounds, onProgress);
    for (const row of rows) {
      for (const [key, samples] of Object.entries(row.samples)) {
        const failures = samples.filter(sample => sample.code === 'VLESS_UNCONFIRMED').length;
        if (failures) disconnected[key] = (disconnected[key] ?? 0) + failures;
      }
      summarize(row, balanced);
    }
    if (strict) {
      stable = countCoverage(rows, 'stable', services);
      if (!balanced) requireMinimum(stable, '四轮稳定性', disconnected);
    }
    rows = rows.filter(row => Object.values(row.services).some(result => strict ? result.stable : result.ok));
    if (!rows.length && !(balanced && strict)) throw Error('所有候选 IP 均未通过服务探测。');
    if (!balanced) {
      onSummary?.({ tested, passed: rows.length, tagged: rows.filter(row => row.services[rule].tag).length });
      rows.sort((a, b) => Number(!!b.services[rule].tag) - Number(!!a.services[rule].tag)
        || (a.services[rule].ms ?? Infinity) - (b.services[rule].ms ?? Infinity) || a.ms - b.ms);
    }
  }

  if (stages.includes('speed')) {
    const pool = balanced ? rows : rows.slice(0, 36);
    stage('speed', pool.length);
    await measureDownloads(pool, row => measureSpeed(row, node, probe, download, strict), {
      signal, onProgress,
      onLimit(seconds, done) {
        const label = seconds
          ? `测速站限流，等待 ${seconds} 秒后逐个复测`
          : (balanced ? '下载速率与负载响应' : '下载速率') + ' · 逐个复测';
        stage('speed', pool.length, 0, label, { done, retryAfterSeconds: seconds });
      },
    });
    rows = pool.filter(row => Number.isFinite(row.mbps) && row.mbps > 0);
    const counts = strict && countCoverage(rows, 'stable', services);
    onSummary?.({
      tested: strict ? total : pool.length, passed: rows.length,
      ...(balanced && { reachableCandidates: pool.length }),
      ...(counts && { firstPass, stable, coverage: counts, minimum: MIN_PER_SERVICE, disconnected }),
    });
    // A shortfall blocks publication only. Other services still need their
    // four rounds and download measurements for an accurate final count.
    if (balanced && opts.onCandidates && rows.length) {
      stage('exit', rows.length, 0, '出口地区、网络与一致性');
      await opts.onCandidates(rows, node);
    }
    if (strict) requireMinimum(counts, '最终分类', disconnected);
    if (!rows.length) throw Error('所有候选 IP 下载测速均失败。');
    rows.sort(balanced ? compareBalanced : bySpeed);
  }

  const unlimited = strict && balanced;
  const top = unlimited ? rows : balanced ? selectWithRegionCoverage(rows, count) : rows.slice(0, count);
  if (!balanced) await forEachLimit(top, 20, region, signal);
  const seq = new Map();
  for (const row of top) {
    seq.set(row.region, (seq.get(row.region) || 0) + 1);
    row.name = nodeName(row.region, seq.get(row.region), row.services);
  }
  if (strict || !balanced) return rows;
  return [...top, ...rows.filter(row => row.name === null)];
}
