/**
 * 节点筛选规则：在 TLS 握手延迟（lib/optimize-ips.mjs testBatch）的基础上，
 * 按用户选择的规则继续经节点实测（lib/node-probe.mjs），输出最终排序。
 *
 * 分类与节点命名沿用「魔戒」的习惯：
 *   分类：ChatGPT / Gemini / Twitter / 谷歌服务（服务类），延迟 / 速率 / 综合（性能类）
 *   节点名：地区-优化[序号][-Gemini][-GPT]
 *     例：美国LA-优化-Gemini-GPT、香港-优化2-GPT、新加坡-优化3
 *     地区 = 候选 IP 落地的 Cloudflare 机房；序号在同一地区内从 1 起（第 1 个不带数字）；
 *     标签按 Gemini → GPT 顺序追加，只有实测解锁才带；Twitter 只作筛选条件，不打标签。
 *
 * 用法：rankByRule(ranked, { rule, host, uuid, count, onStage, onProgress, onSummary })
 */
import { probeColo, probeService, probeSpeed, SERVICES } from './node-probe.mjs';

/**
 * 规则定义。stages = 依赖的实测阶段：
 *   latency = 到边缘的 TLS 握手延迟（总是先做，用它决定后续实测的候选池）
 *   service = 经节点访问服务；speed = 经节点实测下载速率
 */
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
    label: '谷歌服务',
    hint: '经节点访问 Google，只保留可用的 IP；Gemini 可用地区的排前面，节点名带 -Gemini。约 1 分钟。',
    stages: ['latency', 'service'],
  },
  openai: {
    label: 'ChatGPT',
    hint: '经节点访问 OpenAI API，按响应时间排序。API 探测通过的节点名带 -GPT。约 1 分钟。',
    stages: ['latency', 'service'],
  },
  gemini: {
    label: 'Gemini',
    hint: '经节点探测 Gemini 网页入口，筛除探测失败或跳转到地区限制页的 IP，按响应时间排序。约 1 分钟。',
    stages: ['latency', 'service'],
  },
  twitter: {
    label: 'Twitter',
    hint: '经节点访问 X（Twitter），只保留可用的 IP，并按响应时间排序。约 1 分钟。',
    stages: ['latency', 'service'],
  },
  balanced: {
    label: '综合优先',
    hint: '延迟最低的一批 IP 实测下载速率、谷歌服务、OpenAI API 和 Twitter。综合分 = 速率 50% + 延迟 25% + 服务可达率 25%。约 2～3 分钟。',
    stages: ['latency', 'service', 'speed'],
  },
};

const STAGE_LABELS = { latency: 'TLS 握手延迟', service: '服务可用性', speed: '下载速率' };
const BALANCED_SERVICES = ['google', 'openai', 'twitter'];

/** 各规则进入「经节点实测」环节的候选池大小与并发 */
const SERVICE_POOL = 80;
const SERVICE_CONCURRENCY = 10;
const SPEED_POOL = 36;
const BALANCED_POOL = 36;
const SPEED_CONCURRENCY = 3;
const PROBE_TIMEOUT = 8000;
/** 速率探测：最多读 25MB 或 6 秒 */
const SPEED_BYTES = 25000000;
const SPEED_MAX_MS = 6000;
/** 综合评分权重 */
const WEIGHTS = { speed: 0.5, latency: 0.25, unlock: 0.25 };
/** 查询落地机房的并发 */
const COLO_CONCURRENCY = 20;

/**
 * Cloudflare 机房代码 → 地区名（「魔戒」口径）。
 * 美国带城市缩写（LAX → 美国LA，与魔戒一致），其余按国家/地区；未收录的显示为 CF-代码。
 */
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
const regionOf = (colo) => (colo ? (REGION_BY_COLO[colo] || `CF-${colo}`) : 'CF');

/**
 * 「魔戒」式节点名：地区-优化[序号][-Gemini][-GPT]。
 * @param {string} region 地区名
 * @param {number} seq 该地区内的序号（从 1 起，第 1 个不带数字）
 * @param {Record<string,{tag?:boolean}>} services 实测结果（缺省 = 未测，不打标签）
 */
export function nodeName(region, seq, services = {}) {
  const tags = [];
  if (services.google?.tag || services.gemini?.tag) tags.push('Gemini');
  if (services.openai?.tag) tags.push('GPT');
  return `${region}-优化${seq > 1 ? seq : ''}${tags.length ? '-' + tags.join('-') : ''}`;
}

/** 有限并发地跑异步任务 */
async function mapLimit(items, limit, worker) {
  let cursor = 0;
  const size = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: size }, async () => {
    while (cursor < items.length) {
      const item = items[cursor];
      cursor += 1;
      await worker(item);
    }
  }));
}

/** 综合分：各维度在候选池内 min-max 归一化后加权，0～100 */
function scoreBalanced(pool) {
  const scaler = (vals, invert = false) => {
    const list = vals.filter(Number.isFinite);
    if (!list.length) return () => 0;
    const min = Math.min(...list);
    const max = Math.max(...list);
    return (v) => {
      if (!Number.isFinite(v)) return 0;
      if (max === min) return 1;
      const n = (v - min) / (max - min);
      return invert ? 1 - n : n;
    };
  };
  const speedOf = scaler(pool.map((e) => e.mbps));
  const latencyOf = scaler(pool.map((e) => e.ms), true);
  const total = BALANCED_SERVICES.length;
  for (const e of pool) {
    const passed = Object.values(e.services).filter((s) => s?.ok).length;
    e.score = Math.round(100 * (
      WEIGHTS.speed * speedOf(e.mbps) + WEIGHTS.latency * latencyOf(e.ms) + WEIGHTS.unlock * passed / total
    ));
  }
}

const bySpeed = (a, b) => (b.mbps ?? -1) - (a.mbps ?? -1) || a.ms - b.ms;
const byScore = (a, b) => (b.score ?? -1) - (a.score ?? -1) || a.ms - b.ms;

/**
 * 按规则对候选 IP 排序/筛选，并给前 count 个生成节点名。
 * @param {{ip:string, ms:number}[]} ranked testBatch 输出（按延迟升序）
 * @param {{rule?:string, host:string, uuid:string, count?:number,
 *          onStage?:(e:{stage:string,label:string,index:number,total:number,count:number})=>void,
 *          onProgress?:(done:number,total:number)=>void,
 *          onSummary?:(s:{tested:number, passed:number, tagged?:number, unlocked?:number, unlocksTotal?:number})=>void,
 *          probeService?:Function, probeSpeed?:Function, probeColo?:Function}} opts
 * @returns {Promise<Array<{ip:string, ms:number, mbps:number|null, score:number|null,
 *                          services:Record<string,{ok:boolean,ms:number|null,tag?:boolean}>,
 *                          colo:string, region:string, name:string|null}>>}
 *          排序后的完整列表；前 count 个带 name，调用方截取即可
 */
export async function rankByRule(ranked, opts) {
  const {
    rule = 'latency', host, uuid, count = 30, onStage, onProgress, onSummary,
    probeService: probeSvc = probeService, probeSpeed: probeSpd = probeSpeed, probeColo: probeColoFn = probeColo,
  } = opts || {};
  const def = Object.hasOwn(FILTER_RULES, rule) ? FILTER_RULES[rule] : null;
  if (!def) throw new Error(`未知筛选规则：${rule}`);
  const entries = ranked.map((r) => ({
    ip: r.ip, ms: r.ms, mbps: null, score: null, services: {}, colo: '', region: '', name: null,
  }));
  const emitStage = (stage, n) => onStage?.({
    stage, label: STAGE_LABELS[stage], index: def.stages.indexOf(stage) + 1, total: def.stages.length, count: n,
  });
  const fail = (msg) => { throw new Error(`${msg} 请确认节点可正常使用后重试，或换一个筛选规则。`); };

  let list = entries;
  if (def.stages.includes('service')) {
    const pool = entries.slice(0, rule === 'balanced' ? BALANCED_POOL : SERVICE_POOL);
    const keys = rule === 'balanced' ? BALANCED_SERVICES : [rule];
    emitStage('service', pool.length);
    let done = 0;
    await mapLimit(pool, SERVICE_CONCURRENCY, async (e) => {
      for (const key of keys) {
        e.services[key] = await probeSvc(e.ip, { host, uuid, service: key, timeout: PROBE_TIMEOUT });
      }
      done += 1;
      onProgress?.(done, pool.length);
    });

    if (rule !== 'balanced') {
      // 服务规则 = 硬筛选：只保留可访问的 IP；谷歌服务把 Gemini 可用地区排在前面，其余按响应时间
      const passed = pool.filter((e) => e.services[rule]?.ok);
      onSummary?.({ tested: pool.length, passed: passed.length, tagged: passed.filter((e) => e.services[rule].tag).length });
      if (!passed.length) {
        fail(`延迟最低的 ${pool.length} 个候选 IP 都无法经节点访问 ${SERVICES[rule].label}。`);
      }
      list = passed.sort((a, b) => Number(!!b.services[rule].tag) - Number(!!a.services[rule].tag)
        || (a.services[rule].ms ?? Infinity) - (b.services[rule].ms ?? Infinity) || a.ms - b.ms);
    }
  }

  if (def.stages.includes('speed')) {
    const pool = entries.slice(0, rule === 'balanced' ? BALANCED_POOL : SPEED_POOL);
    emitStage('speed', pool.length);
    let done = 0;
    await mapLimit(pool, SPEED_CONCURRENCY, async (e) => {
      e.mbps = (await probeSpd(e.ip, { host, uuid, timeout: PROBE_TIMEOUT, maxMs: SPEED_MAX_MS, maxBytes: SPEED_BYTES })).mbps;
      done += 1;
      onProgress?.(done, pool.length);
    });
    const measured = pool.filter((e) => Number.isFinite(e.mbps) && e.mbps > 0);
    const tested = measured.length;
    if (!tested) fail(`延迟最低的 ${pool.length} 个候选 IP 都无法经节点下载测速。`);
    if (rule === 'speed') {
      onSummary?.({ tested: pool.length, passed: tested });
      list = measured.sort(bySpeed);
    } else {
      scoreBalanced(measured);
      onSummary?.({
        tested: pool.length,
        passed: tested,
        unlocked: pool.reduce((n, e) => n + Object.values(e.services).filter((s) => s?.ok).length, 0),
        unlocksTotal: pool.length * BALANCED_SERVICES.length,
      });
      list = measured.sort(byScore);
    }
  }

  // 命名：查前 count 个的落地机房，按「魔戒」规则生成节点名（序号在同一地区内递增）
  const top = list.slice(0, count);
  await mapLimit(top, COLO_CONCURRENCY, async (e) => {
    e.colo = await probeColoFn(e.ip, { host });
    e.region = regionOf(e.colo);
  });
  const seq = new Map();
  for (const e of top) {
    seq.set(e.region, (seq.get(e.region) || 0) + 1);
    e.name = nodeName(e.region, seq.get(e.region), e.services);
  }
  return list;
}
