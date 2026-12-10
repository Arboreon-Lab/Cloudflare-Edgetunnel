/* ═══════════ Edgetunnel · Cloudflare - 前端逻辑 ═══════════
 * 5 步配置向导：认证 → 配置 → 部署 → 优选 IP → 完成。
 * 原生 ES，无框架；与 server.mjs 的 /api/* + SSE 契约对齐。
 *
 * mock 适配层：文件预览或显式 ?demo 时使用
 * 本地模拟，同一代码路径。mock 演示口令：
 *   token 以 bad 开头      → 无效令牌（S1 失败分支）
 *   token 以 lim 开头      → 缺 KV + Pages 两项权限（S1 阻断分支）
 *   子域名以 fail 开头     → 部署在「自定义域」阶段失败，首次必败、重试成功（S3 失败分支）
 *   其余                   → 全流程成功
 */

const $ = (id) => document.getElementById(id);

const STATE = {
  step: 1,
  token: '',
  zones: [],
  accountId: '',
  zoneId: '',
  zoneName: '',
  subdomain: 'cloudflare-edgetunnel',
  uuid: '',
  deploy: null,
  rule: 'latency',
};

const STEPS = ['认证', '配置', '部署', '优选 IP', '完成'];

/* 与 lib/deploy.mjs 对齐的 10 个部署阶段 */
const STAGES = [
  ['verify', '验证 Token'],
  ['kv', 'KV 命名空间'],
  ['pages-project', 'Pages 项目'],
  ['fetch-worker', '构建本地节点'],
  ['settings', '环境变量/KV 绑定'],
  ['pages-deploy', '上传节点与后台'],
  ['domain', '自定义域'],
  ['cname', 'CNAME 记录'],
  ['done', '完成'],
];

let maxReachedStep = 1;

/* ---------- 工具 ---------- */

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 1600); // 契约 §1.2 #10：1.6 秒
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch {
    toast('复制失败');
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- API 层 ---------- */
const demoMode = location.protocol === 'file:' || new URLSearchParams(location.search).has('demo');
const storageKey = demoMode ? 'edt-demo-state' : 'edt-state';

async function apiPost(url, body, mockFn) {
  if (demoMode) return mockFn(body);
  try {
    const response = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    return await response.json();
  } catch {
    return { success: false, uncertain: true, error: '本地向导服务未响应，请检查服务后重试' };
  }
}

async function apiStream(url, body, onEvent, mockGen) {
  if (demoMode) return runMockStream(mockGen, onEvent);
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream') || !res.body) {
    throw new Error('本地服务未返回进度，请检查服务后重试');
  }
  let terminal = false;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop();
    for (const part of parts) {
      const line = part.trim();
      if (line.startsWith('data: ')) {
        const event = JSON.parse(line.slice(6));
        onEvent(event);
        terminal ||= ['result', 'error'].includes(event.type || event.step);
      }
    }
  }
  if (!terminal) throw new Error('连接已中断，未收到完成结果，请检查状态后重试');
}

async function runMockStream(mockGen, onEvent) {
  for await (const e of mockGen()) onEvent(e);
}

/* ---------- mock 实现（仅预览用） ---------- */

const ALL_PERMS = [
  'Zone · Zone · Read',
  'Zone · DNS · Edit',
  'Account · Workers Scripts · Edit',
  'Account · Workers KV Storage · Edit',
  'Account · Cloudflare Pages · Edit',
];

async function mockVerify({ token }) {
  await sleep(900);
  if (/^bad/i.test(token)) return { success: false, error: 'Token 不可用或已过期，请检查后重试。' };
  const perms = {};
  const missing = [];
  for (const p of ALL_PERMS) {
    const lack = /^lim/i.test(token) && (p.includes('Pages') || p.includes('KV'));
    perms[p] = !lack;
    if (lack) missing.push(p);
  }
  return {
    success: true,
    accountId: 'demo-account-01a2b3',
    zones: [
      { id: 'zone-demo-1', name: 'example.com', status: 'active' },
      { id: 'zone-demo-2', name: 'example.org', status: 'active' },
    ],
    perms,
    missing,
  };
}

async function mockUuid() {
  await sleep(250);
  const uuid = (crypto.randomUUID && crypto.randomUUID()) ||
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  return { success: true, uuid };
}

async function mockDeployedUuid() {
  await sleep(150);
  return { success: true, uuid: null }; // mock 无已部署项目，回退到生成新 UUID
}

/** 简单非加密哈希 → 32 hex，仅为 mock 订阅链接形似（真实环境由服务端 MD5MD5 计算）。 */
function mockHex32(str) {
  let out = '';
  for (let round = 0; round < 2; round++) {
    let h1 = 0x811c9dc5 ^ round, h2 = 0x01000193 ^ (round * 7);
    for (let i = 0; i < str.length; i++) {
      h1 = Math.imul(h1 ^ str.charCodeAt(i), 0x01000193) >>> 0;
      h2 = (Math.imul(h2, 31) + str.charCodeAt(i) + round) >>> 0;
    }
    out += h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }
  return out.slice(0, 32);
}

async function mockSubscription({ host, uuid }) {
  await sleep(300);
  const token = mockHex32(host + uuid);
  return {
    success: true,
    token,
    subscription: `https://${host}/sub?token=${token}`,
    admin: `https://${host}/${uuid}`,
    password: uuid,
  };
}

let mockDeployFailedOnce = false;
async function* mockDeployEvents(body) {
  const hostname = `${body.subdomain}.${body.zoneName}`;
  const accountId = STATE.accountId || 'demo-account-01a2b3';
  const willFail = /^fail/i.test(body.subdomain) && !mockDeployFailedOnce;
  const detail = {
    'fetch-worker': '184 KiB',
    'pages-deploy': `https://${hostname}`,
  };
  for (const [step, label] of STAGES) {
    if (step === 'done') continue;
    yield { step, status: 'start', message: label };
    await sleep(320 + Math.random() * 360);
    if (willFail && step === 'domain') {
      yield {
        step: 'error', status: 'error',
        message: `${hostname} 已绑定到其他 Pages 项目（可能是一次手动部署留下的 edt-royo-pages）。请更换子域名，或到 Dashboard 删除旧绑定后重试。`,
      };
      return;
    }
    yield { step, status: 'ok', message: label + ' 完成', detail: detail[step] };
  }
  yield { step: 'done', status: 'ok', message: '部署完成' };
  await sleep(200);
  yield {
    step: 'result', status: 'ok', message: '部署完成',
    result: {
      accountId,
      projectName: `edt-pages-${body.subdomain}`,
      kvId: 'demo-kv-namespace-id',
      hostname,
      pagesUrl: `https://${hostname}`,
    },
  };
}

/* 筛选规则（与 lib/filter-rules.mjs 对齐，分类命名沿用「魔戒」：ChatGPT / 谷歌服务 / Twitter）。
 * 有后端时以 /api/rules 返回为准，这里仅作 mock 兜底 */
const FALLBACK_RULES = {
  latency: { label: '延迟优先（默认）', hint: '只测到 Cloudflare 边缘的 TLS 握手延迟，按延迟从低到高。最快，约 20 秒。', stages: ['latency'] },
  speed: { label: '速率优先', hint: '取延迟最低的一批 IP，逐个经节点实测下载速率，按速率从高到低。约 1～2 分钟。', stages: ['latency', 'speed'] },
  google: { label: '谷歌服务', hint: '经节点访问 Google，只保留可用的 IP；Gemini 可用地区的排前面，节点名带 -Gemini。约 1 分钟。', stages: ['latency', 'service'] },
  openai: { label: 'ChatGPT', hint: '经节点访问 OpenAI API，按响应时间排序。API 探测通过的节点名带 -GPT。约 1 分钟。', stages: ['latency', 'service'] },
  gemini: { label: 'Gemini', hint: '经节点探测 Gemini 网页入口，筛除探测失败或跳转到地区限制页的 IP，按响应时间排序。约 1 分钟。', stages: ['latency', 'service'] },
  twitter: { label: 'Twitter', hint: '经节点访问 X（Twitter），只保留可用的 IP，并按响应时间排序。约 1 分钟。', stages: ['latency', 'service'] },
  balanced: { label: '综合优先', hint: '延迟最低的一批 IP 实测下载速率、谷歌服务、OpenAI API 和 Twitter。综合分 = 速率 50% + 延迟 25% + 服务可达率 25%。约 2～3 分钟。', stages: ['latency', 'service', 'speed'] },
};
let RULES = FALLBACK_RULES;
const STAGE_LABELS = { latency: 'TLS 握手延迟', service: '服务可用性', speed: '下载速率' };
/** 服务在界面上的名字；tag = 节点名里的解锁标签（与魔戒一致：Gemini、GPT，Twitter 不打标签） */
const SERVICE_LABELS = { google: '谷歌', openai: 'OpenAI API', gemini: 'Gemini', twitter: 'Twitter' };
const BALANCED_SERVICES = ['google', 'openai', 'twitter'];
/** 规则摘要里「通过」的说法 */
const PASSED_LABEL = { speed: '速率可用', openai: 'OpenAI API 可达', gemini: 'Gemini 入口可达', twitter: 'Twitter 可达' };
/** mock 各阶段的候选数量（与 lib/filter-rules.mjs 的池大小一致） */
const MOCK_STAGE_TOTAL = { latency: 320, service: 80, speed: 36 };
const MOCK_REGIONS = ['美国LA', '香港', '日本', '新加坡', '台湾', '美国SJC', '韩国'];

/** 生成 320 个按延迟升序的假候选（mock 用） */
function mockCandidates() {
  const pools = ['104.16', '104.21', '104.24', '172.64', '172.67', '162.159', '188.114', '198.41', '141.101', '190.93'];
  const out = [];
  let ms = 62;
  for (let i = 0; i < 320; i++) {
    const p = pools[i % pools.length];
    out.push({ ip: `${p}.${(i * 37) % 255}.${(i * 91) % 254 + 1}`, ms: Math.round(ms) });
    ms += 2 + Math.random() * 9 * (1 + i / 40);
  }
  return out;
}

async function* mockOptimizeEvents() {
  const rule = RULES[STATE.rule] ? STATE.rule : 'latency';
  const stages = RULES[rule].stages;
  const pool = mockCandidates();
  const probeMs = () => Math.round(180 + Math.random() * 520);
  const reachable = 287;
  const usable = pool.slice(0, reachable);

  for (let index = 0; index < stages.length; index++) {
    const stage = stages[index];
    // 综合优先的三个环节共用前 36 个（与 lib/filter-rules.mjs BALANCED_POOL 一致）
    const poolSize = rule === 'balanced' ? 36 : MOCK_STAGE_TOTAL[stage] || 40;
    const total = stage === 'latency' ? pool.length : Math.min(poolSize, usable.length);
    yield { type: 'stage', stage, label: STAGE_LABELS[stage], index: index + 1, total: stages.length, count: total };
    const batch = stage === 'latency' ? pool : usable.slice(0, total);
    for (let done = 20; done <= total; done += 20) {
      await sleep(stage === 'latency' ? 110 : 260);
      yield { type: 'progress', stage, done: Math.min(done, total), total };
    }
    if (stage === 'latency') {
      await sleep(300);
      yield { type: 'tested', reachable };
    } else if (stage === 'service') {
      const keys = rule === 'balanced' ? BALANCED_SERVICES : [rule];
      for (const e of batch) {
        e.services = e.services || {};
        for (const key of keys) {
          const ok = Math.random() < 0.68;
          // tag：Gemini / GPT 解锁标签（谷歌服务里约一半地区可用 Gemini）
          e.services[key] = { ok, ms: ok ? probeMs() : null, tag: ok && key !== 'twitter' && (key !== 'google' || Math.random() < 0.5) };
        }
      }
      // 单项服务规则是硬筛选：保证前 40 名都可用（排序时不可用的排在后面）
      if (rule !== 'balanced') {
        batch.forEach((e, i) => { if (i < 40 && !e.services[rule].ok) e.services[rule] = { ok: true, ms: probeMs() + 400, tag: rule !== 'twitter' }; });
      }
      const unlocked = batch.reduce((n, e) => n + keys.filter((k) => e.services[k].ok).length, 0);
      const passedList = batch.filter((e) => keys.every((k) => e.services[k].ok));
      yield {
        type: 'filter', rule, tested: batch.length, passed: passedList.length,
        tagged: rule === 'balanced' ? undefined : passedList.filter((e) => e.services[rule].tag).length,
        unlocked, unlocksTotal: batch.length * keys.length,
      };
    } else {
      for (const e of batch) e.mbps = Math.round((20 + Math.random() * 380) * 100) / 100;
      yield { type: 'filter', rule, tested: batch.length, passed: batch.length };
    }
  }

  await sleep(400);
  yield { type: 'add-written', count: 30 };
  await sleep(300);
  yield { type: 'config-updated' };
  await sleep(200);
  yield { type: 'result', rule, top: mockTop(usable, rule) };
}

/** 「魔戒」式节点名（与 lib/filter-rules.mjs nodeName 一致）：地区-优化[序号][-Gemini][-GPT] */
function mockNodeName(region, seq, services = {}) {
  const tags = [];
  if (services.google?.tag || services.gemini?.tag) tags.push('Gemini');
  if (services.openai?.tag) tags.push('GPT');
  return `${region}-优化${seq > 1 ? seq : ''}${tags.length ? '-' + tags.join('-') : ''}`;
}

/** 给排好序的前 30 名补地区与节点名（mock 用） */
function mockNameTop(list) {
  const seq = new Map();
  return list.slice(0, 30).map((e, i) => {
    const region = MOCK_REGIONS[Math.floor(Math.random() * MOCK_REGIONS.length)];
    seq.set(region, (seq.get(region) || 0) + 1);
    return { ...e, region, name: mockNodeName(region, seq.get(region), e.services), rank: i + 1 };
  });
}

/** 按规则对 mock 候选排序，取前 30（与 lib/filter-rules.mjs 的排序一致） */
function mockTop(usable, rule) {
  if (rule === 'latency') return mockNameTop(usable.slice(0, 30));
  if (rule === 'speed') {
    return mockNameTop(usable.filter((e) => Number.isFinite(e.mbps) && e.mbps > 0).sort((a, b) => b.mbps - a.mbps));
  }
  if (rule === 'balanced') {
    const scaler = (vals, invert) => {
      const list = vals.filter(Number.isFinite);
      if (!list.length) return () => 0;
      const min = Math.min(...list), max = Math.max(...list);
      return (v) => (!Number.isFinite(v) ? 0 : max === min ? 1 : invert ? 1 - (v - min) / (max - min) : (v - min) / (max - min));
    };
    const scored = usable.filter((e) => Number.isFinite(e.mbps));
    const speedOf = scaler(scored.map((e) => e.mbps));
    const latencyOf = scaler(scored.map((e) => e.ms), true);
    for (const e of scored) {
      const passed = Object.values(e.services).filter((s) => s.ok).length;
      e.score = Math.round(100 * (0.5 * speedOf(e.mbps) + 0.25 * latencyOf(e.ms) + (0.25 * passed) / BALANCED_SERVICES.length));
    }
    return mockNameTop(scored.sort((a, b) => b.score - a.score || a.ms - b.ms).slice(0, 30));
  }
  // 谷歌服务：Gemini 可用地区排前面，再按响应时间
  return mockNameTop(usable.slice(0, MOCK_STAGE_TOTAL.service)
    .filter((e) => e.services[rule].ok)
    .sort((a, b) => Number(!!b.services[rule].tag) - Number(!!a.services[rule].tag) || a.services[rule].ms - b.services[rule].ms || a.ms - b.ms)
    .slice(0, 30));
}

async function mockStatus({ host }) {
  await sleep(1100);
  return {
    success: true,
    project: { name: 'edt-pages', subdomain: 'edt-pages.pages.dev' },
    domains: [{ name: host, status: 'active' }],
    nodeCount: 27,
  };
}

/* ---------- 步骤轨道（契约 §1.2 #9：仅可向后点击） ---------- */

function renderRail() {
  const rail = $('stepRail');
  rail.innerHTML = '';
  STEPS.forEach((name, i) => {
    const n = i + 1;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'step-item';
    item.dataset.odId = 'step-rail-' + n;
    if (n === STATE.step) item.classList.add('active');
    if (n < maxReachedStep) item.classList.add('done');
    item.disabled = n >= maxReachedStep;
    item.setAttribute('aria-label', '第 ' + n + ' 步：' + name + (n < maxReachedStep ? '（已完成）' : n === STATE.step ? '（当前）' : ''));
    const num = document.createElement('span');
    num.className = 'num';
    if (n < maxReachedStep) {
      num.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 6.2l2.4 2.4 4.6-4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    } else {
      num.textContent = n;
    }
    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = name;
    item.append(num, label);
    if (n < maxReachedStep) item.addEventListener('click', () => goStep(n));
    rail.appendChild(item);
    if (n < STEPS.length) {
      const link = document.createElement('span');
      link.className = 'step-link';
      link.setAttribute('aria-hidden', 'true');
      rail.appendChild(link);
    }
  });
}

function goStep(n) {
  STATE.step = n;
  maxReachedStep = Math.max(maxReachedStep, n);
  for (let i = 1; i <= 5; i++) $('screen' + i).classList.toggle('hidden', i !== n);
  renderRail();
  if (n === 3) fillDeployContext();
  if (n === 5) prepareStep5();
  window.scrollTo({ top: 0 });
  saveState();
}

function saveState() {
  const { token, ...safe } = STATE; // token 刻意排除，仅存内存
  localStorage.setItem(storageKey, JSON.stringify(safe));
}
function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(storageKey) || '{}');
    Object.assign(STATE, s);
    if (s.step) maxReachedStep = Math.max(maxReachedStep, s.step);
  } catch { /* 忽略坏状态 */ }
}

/* ---------- S1 认证 ---------- */

const tokenInput = $('tokenInput');
const verifyBtn = $('verifyBtn');
let verifying = false;

tokenInput.addEventListener('input', () => {
  verifyBtn.disabled = verifying || tokenInput.value.trim().length < 20; // 契约 #1
});
tokenInput.addEventListener('paste', () => {
  setTimeout(() => {
    tokenInput.value = tokenInput.value.trim();
    verifyBtn.disabled = tokenInput.value.trim().length < 20;
    if (tokenInput.value) verify(); // 契约 #2：粘贴自动验证
  }, 0);
});
tokenInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); if (!verifyBtn.disabled) verify(); } // 契约 #2：Enter 提交
});

$('tokenToggle').addEventListener('click', () => {
  const showing = tokenInput.type === 'text';
  tokenInput.type = showing ? 'password' : 'text';
  $('eyeOn').classList.toggle('hidden', !showing);
  $('eyeOff').classList.toggle('hidden', showing);
  $('tokenToggle').setAttribute('aria-label', showing ? '显示 Token' : '隐藏 Token');
  tokenInput.focus();
});

verifyBtn.addEventListener('click', verify);

async function verify() {
  const token = tokenInput.value.trim();
  if (!token || verifying) return;
  verifying = true;
  hideAuthError();
  $('permsPanel').classList.add('hidden');
  verifyBtn.disabled = true;
  verifyBtn.innerHTML = '<span class="spin" aria-hidden="true"></span>验证中…';

  const data = await apiPost('/api/verify-token', { token }, mockVerify);
  verifying = false;

  if (!data.success) {
    showAuthError(data.error || '验证失败');
    // Token 本身有效但缺权限/缺域名时，后端会带上权限探测结果，照常渲染清单方便对照
    if (data.perms) renderPerms(data.perms, data.missing || []);
    verifyBtn.textContent = '验证并继续';
    verifyBtn.disabled = token.length < 20;
    return;
  }

  STATE.token = token;
  STATE.zones = data.zones || [];
  STATE.accountId = data.accountId || '';
  renderPerms(data.perms || {}, data.missing || []);

  if ((data.missing || []).length === 0) {
    verifyBtn.textContent = '已验证 ✓';
    toast('验证成功 · ' + STATE.zones.length + ' 个域名可用，权限齐全');
    setupStep2();
    setTimeout(() => goStep(2), 1000); // 契约 #3：1 秒自动前进
  } else {
    toast('缺少 ' + data.missing.length + ' 项权限，无法部署'); // 契约 #3：缺权限阻断
    verifyBtn.textContent = '重新验证';
    verifyBtn.disabled = false;
  }
}

function renderPerms(perms, missing) {
  const panel = $('permsPanel');
  panel.classList.remove('hidden');
  const grid = $('permGrid');
  grid.innerHTML = '';
  const entries = Object.entries(perms);
  const passed = entries.filter(([, ok]) => ok === true).length;
  const unchecked = entries.filter(([, ok]) => ok === null).length;
  const summary = $('permsSummary');
  summary.textContent = passed + ' / ' + entries.length + ' 已通过';
  if (unchecked) summary.textContent += ' · ' + unchecked + ' 项未验证';
  summary.className = 'summary ' + (passed === entries.length ? 'ok' : 'err');

  for (const [name, ok] of entries) {
    const row = document.createElement('div');
    const span = document.createElement('span');
    if (ok === null) {
      row.className = 'perm-row';
      span.textContent = name + ' · 未验证';
    } else {
      row.className = 'perm-row ' + (ok ? 'ok' : 'err');
      row.innerHTML = ok
        ? '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3 7.3l2.6 2.6L11 4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M4 4l6 6M10 4l-6 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
      span.textContent = name;
    }
    row.appendChild(span);
    grid.appendChild(row);
  }

  const warn = $('permWarn');
  if (missing.length > 0) {
    warn.classList.remove('hidden');
    const list = $('permMissing');
    list.innerHTML = '';
    for (const m of missing) {
      const li = document.createElement('li');
      li.textContent = m;
      list.appendChild(li);
    }
  } else {
    warn.classList.add('hidden');
  }
}

function showAuthError(msg) {
  $('errorText').textContent = msg;
  $('errorBanner').classList.remove('hidden');
}
function hideAuthError() {
  $('errorBanner').classList.add('hidden');
}

/* ---------- S2 配置 ---------- */

const zoneInput = $('zoneInput');
const subInput = $('subInput');
const uuidInput = $('uuidInput');

function setupStep2() {
  zoneInput.innerHTML = '';
  for (const z of STATE.zones) {
    const opt = document.createElement('option');
    opt.value = z.id;
    opt.textContent = z.name;
    zoneInput.appendChild(opt);
  }
  // 契约 #4：仅 1 个 zone 时自动隐藏下拉
  $('zoneField').style.display = STATE.zones.length === 1 ? 'none' : '';
  if (STATE.zones.length === 1) zoneInput.value = STATE.zones[0].id;
  if (STATE.zoneId && STATE.zones.some((z) => z.id === STATE.zoneId)) zoneInput.value = STATE.zoneId;
  updateZone();
  subInput.value = STATE.subdomain || 'cloudflare-edgetunnel';
  if (STATE.uuid) uuidInput.value = STATE.uuid;
  else prefillUuid(); // 契约 #5：UUID 预填（优先沿用已部署 UUID）
  updateHostPreview();
}

function updateZone() {
  const z = STATE.zones.find((x) => x.id === zoneInput.value);
  if (!z) return;
  STATE.zoneId = z.id;
  STATE.zoneName = z.name;
  if (z.accountId) STATE.accountId = z.accountId;
  $('zoneSuffix').textContent = '.' + z.name; // 契约 #4：后缀实时显示
  updateHostPreview();
}

function updateHostPreview() {
  const host = (subInput.value.trim() || 'cloudflare-edgetunnel') + (STATE.zoneName ? '.' + STATE.zoneName : '');
  $('hostPreview').textContent = host;
}

zoneInput.addEventListener('change', updateZone);
subInput.addEventListener('input', () => {
  STATE.subdomain = subInput.value.trim() || 'cloudflare-edgetunnel';
  clearFieldError(subInput, 'subHint');
  updateHostPreview();
});
uuidInput.addEventListener('input', () => {
  STATE.uuid = uuidInput.value.trim();
  uuidInput.dataset.touched = '1'; // 用户手动改过
  clearFieldError(uuidInput, 'uuidHint');
});

// 子域变更失焦时，如果用户没手动改过 UUID，自动重新预填对应该子域的已部署 UUID
subInput.addEventListener('blur', () => {
  if (uuidInput.dataset.touched === '1') return;
  prefillUuid(true);
});

async function genUUID() {
  const btn = $('genUuidBtn');
  btn.disabled = true;
  const data = await apiPost('/api/uuid', {}, mockUuid);
  btn.disabled = false;
  if (data.success && data.uuid) {
    STATE.uuid = data.uuid;
    uuidInput.value = data.uuid;
    clearFieldError(uuidInput, 'uuidHint');
  } else {
    toast('UUID 生成失败');
  }
}
$('genUuidBtn').addEventListener('click', genUUID);

/**
 * UUID 预填：优先沿用当前子域对应 Pages 项目的 UUID，避免重新部署时
 * 擅自生成新 UUID 顶掉在用订阅/节点。每个子域对应一个独立 Pages 项目
 * （edt-pages-<子域名>），互不干扰。用户已手动填值则不覆盖。
 * @param {boolean} [force=false]  true=即使用户填了也刷新（子域变更时用，但需先确认用户没改过）
 */
async function prefillUuid(force = false) {
  const subdomain = STATE.subdomain || 'cloudflare-edgetunnel';
  const projectName = `edt-pages-${subdomain}`;
  const d = await apiPost('/api/deployed-uuid', { token: STATE.token, accountId: STATE.accountId, projectName }, mockDeployedUuid);
  const userTouched = uuidInput.dataset.touched === '1';
  if (d && d.success && d.uuid) {
    if (!force && uuidInput.value.trim() && userTouched) return; // 用户已手动改过，尊重输入
    STATE.uuid = d.uuid;
    uuidInput.value = d.uuid;
    clearFieldError(uuidInput, 'uuidHint');
    toast(`已沿用 ${projectName} 的 UUID（${d.uuid.slice(0, 8)}…）`);
  } else if (!d?.success || d.uncertain) {
    if (!userTouched) { STATE.uuid = ''; uuidInput.value = ''; }
    toast('读取现有 UUID 失败，请重试或手动填写原 UUID');
  } else {
    if (!force && userTouched && uuidInput.value.trim()) return;
    genUUID(); // 确认首次部署
  }
}

function setFieldError(input, hintId, msg) {
  input.classList.add('invalid');
  const hint = $(hintId);
  if (msg) hint.textContent = msg;
  hint.classList.remove('hidden');
}
function clearFieldError(input, hintId) {
  input.classList.remove('invalid');
  $(hintId).classList.add('hidden');
}

$('back2').addEventListener('click', () => goStep(1));
$('toDeploy').addEventListener('click', () => {
  // 契约 #5：Next 时校验（内联提示，非 toast —— plan §3 S2 升级）
  STATE.subdomain = subInput.value.trim() || 'cloudflare-edgetunnel';
  STATE.uuid = uuidInput.value.trim();
  let firstBad = null;
  if (!/^[a-z0-9-]+$/i.test(STATE.subdomain)) {
    setFieldError(subInput, 'subHint');
    firstBad = firstBad || subInput;
  }
  if (!/^[0-9a-f-]{36}$/i.test(STATE.uuid)) {
    setFieldError(uuidInput, 'uuidHint');
    firstBad = firstBad || uuidInput;
  }
  if (firstBad) { firstBad.focus(); return; }
  goStep(3);
});

/* ---------- S3 部署 ---------- */

const deployBtn = $('deployBtn');
const deployLog = $('deployLog');
let deploying = false;

function fillDeployContext() {
  $('ctxHost').textContent = STATE.subdomain + '.' + STATE.zoneName;
  $('ctxUuid').textContent = '…' + STATE.uuid.slice(-4);
}

function buildStageList() {
  const list = $('stageList');
  list.innerHTML = '';
  for (const [step, label] of STAGES) {
    const li = document.createElement('li');
    li.className = 'stage-row pending';
    li.id = 'stage-' + step;
    li.innerHTML =
      '<span class="st-ico" aria-hidden="true"><span class="st-dot"></span></span>' +
      '<span class="st-label"></span>' +
      '<span class="st-msg"></span>';
    li.querySelector('.st-label').textContent = label;
    list.appendChild(li);
  }
  updateStageProgress();
}

function setStage(step, status, msg) {
  const row = $('stage-' + step);
  if (!row) return;
  row.className = 'stage-row ' + status;
  const ico = row.querySelector('.st-ico');
  if (status === 'running') {
    ico.innerHTML = '<span class="spin" aria-hidden="true"></span>';
  } else if (status === 'done') {
    ico.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M3 7.3l2.6 2.6L11 4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  } else if (status === 'error') {
    ico.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M4 4l6 6M10 4l-6 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
  } else {
    ico.innerHTML = '<span class="st-dot"></span>';
  }
  if (msg) row.querySelector('.st-msg').textContent = msg;
  updateStageProgress();
}

function updateStageProgress() {
  const done = STAGES.filter(([s]) => {
    const r = $('stage-' + s);
    return r && r.classList.contains('done');
  }).length;
  const running = STAGES.find(([s]) => {
    const r = $('stage-' + s);
    return r && r.classList.contains('running');
  });
  $('stageBarFill').style.width = (done / STAGES.length) * 100 + '%';
  $('stageProgress').textContent = running
    ? done + ' / ' + STAGES.length + ' · ' + running[1] + '中…'
    : done === STAGES.length ? STAGES.length + ' / ' + STAGES.length + ' · 全部完成'
    : done > 0 ? done + ' / ' + STAGES.length
    : '等待开始';
}

function appendLog(step, status, msg, detail) {
  const line = document.createElement('div');
  line.className = 'log-line ' + (status === 'ok' ? 'ok' : status === 'error' ? 'err' : 'start');
  const ico = status === 'ok' ? '✓' : status === 'error' ? '✗' : '→';
  const label = (STAGES.find(([s]) => s === step) || [step, step])[1];
  const mk = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
  };
  line.append(mk('ico', ico), mk('msg', label + (msg && msg !== label ? '：' + msg : '')));
  if (detail) line.appendChild(mk('detail', detail));
  deployLog.appendChild(line);
  deployLog.scrollTop = deployLog.scrollHeight; // 契约 #6：自动滚动
}

$('consoleToggle').addEventListener('click', () => {
  const open = $('consoleToggle').getAttribute('aria-expanded') === 'true';
  $('consoleToggle').setAttribute('aria-expanded', String(!open));
  $('consoleWrap').classList.toggle('hidden', open);
});

deployBtn.addEventListener('click', async () => {
  if (deploying) return;
  if (!STATE.token) {
    $('deployErrorText').textContent = '会话已刷新，Token 不在内存中。请返回第 1 步重新验证后再部署。';
    $('deployError').classList.remove('hidden');
    return;
  }
  deploying = true;
  STATE.deploy = null;
  deployBtn.disabled = true;
  deployBtn.innerHTML = '<span class="spin" aria-hidden="true"></span>部署中…';
  $('toOptimize').classList.add('hidden');
  $('deployError').classList.add('hidden');
  buildStageList();
  deployLog.innerHTML = '';
  let lastStep = null;
  let failedMsg = null;

  try {
    await apiStream(
      '/api/deploy',
      { token: STATE.token, zoneId: STATE.zoneId, zoneName: STATE.zoneName, subdomain: STATE.subdomain, uuid: STATE.uuid },
      (e) => {
        if (e.step === 'result') {
          STATE.deploy = e.result;
          // 'done' 事件已先行到达并落日志，此处仅兜底标记阶段完成，不重复 appendLog
          setStage('done', 'done');
        } else if (e.step === 'error') {
          if (lastStep) setStage(lastStep, 'error');
          appendLog(lastStep || 'error', 'error', e.message);
          failedMsg = e.message;
        } else {
          lastStep = e.step;
          if (e.status === 'start') setStage(e.step, 'running');
          else if (e.status === 'ok') setStage(e.step, 'done', e.detail || '');
          appendLog(e.step, e.status, e.message, e.detail);
        }
      },
      () => mockDeployEvents({ subdomain: STATE.subdomain, zoneName: STATE.zoneName })
    );
  } catch (e) {
    failedMsg = failedMsg || e.message;
  }
  deploying = false;

  if (STATE.deploy) {
    mockDeployFailedOnce = false;
    deployBtn.classList.add('hidden');
    $('toOptimize').classList.remove('hidden'); // 契约 #6：成功显示 Next
    saveState();
  } else {
    // 契约 #6：失败显示重试；plan §3：错误内联持久化
    if (lastStep) setStage(lastStep, 'error');
    $('deployErrorText').textContent = failedMsg || '部署中断，请重试。';
    $('deployError').classList.remove('hidden');
    deployBtn.disabled = false;
    deployBtn.textContent = '重试';
    toast(failedMsg || '部署失败');
  }
});

$('back3').addEventListener('click', () => goStep(2));
$('toOptimize').addEventListener('click', () => goStep(4));

/* ---------- S4 优选 IP ---------- */

const optimizeBtn = $('optimizeBtn');
let optimizing = false;

/** 筛选规则下拉框：选项以后端 /api/rules 为准，无后端时用内置兜底 */
async function loadRules() {
  try {
    const res = await fetch('/api/rules', { cache: 'no-store' });
    const data = await res.json();
    if (!data || !data.success || !Array.isArray(data.rules) || !data.rules.length) return;
    RULES = {};
    for (const r of data.rules) RULES[r.key] = r;
  } catch {
    return; // 无后端 / 网络失败：沿用内置规则
  }
  renderRuleSelect();
}

function renderRuleSelect() {
  const sel = $('ruleSelect');
  const groupLabels = ['性能排序', '服务筛选'];
  sel.replaceChildren();
  for (const label of groupLabels) {
    const group = document.createElement('optgroup');
    group.label = label;
    const keys = label === '性能排序' ? ['latency', 'speed', 'balanced'] : ['openai', 'gemini', 'twitter', 'google'];
    for (const key of keys) {
      if (Object.hasOwn(RULES, key)) group.append(new Option(RULES[key].label, key));
    }
    if (group.children.length) sel.append(group);
  }
  sel.value = Object.hasOwn(RULES, STATE.rule) ? STATE.rule : 'latency';
  STATE.rule = sel.value;
  updateRuleHelp();
}

function updateRuleHelp() {
  const r = RULES[STATE.rule] || RULES.latency;
  $('ruleHelp').textContent = r.hint;
  $('ruleStages').textContent = '阶段：' + r.stages.map((s) => STAGE_LABELS[s] || s).join(' → ');
}

$('ruleSelect').addEventListener('change', (e) => {
  STATE.rule = e.target.value;
  updateRuleHelp();
  saveState();
});

/** 多阶段进度：每个阶段各自 0→100%，进度条按阶段数折算为总进度 */
const optRun = { index: 1, stages: 1 };

function showOptStage(e) {
  optRun.index = e.index || 1;
  optRun.stages = e.total || 1;
  $('optStage').textContent = `第 ${optRun.index}/${optRun.stages} 阶段 · ${e.label}${e.count ? '（' + e.count + ' 个 IP）' : ''}`;
  updateOptProgress(0, e.count || 1);
}

function updateOptProgress(done, total) {
  const ratio = total ? Math.min(1, done / total) : 0;
  const pct = Math.round((((optRun.index - 1) + ratio) / optRun.stages) * 100);
  $('optBarFill').style.width = pct + '%';
  $('optProgressText').textContent = done + ' / ' + total + '（' + pct + '%）'; // 契约 #7
}

optimizeBtn.addEventListener('click', async () => {
  if (optimizing) return;
  if (!STATE.deploy) { toast('请先完成部署'); return; }
  if (!STATE.token) {
    $('optErrorText').textContent = '会话已刷新，Token 不在内存中。请返回第 1 步重新验证后再测速。';
    $('optError').classList.remove('hidden');
    return;
  }
  optimizing = true;
  const rule = RULES[STATE.rule] ? STATE.rule : 'latency';
  const ruleLabel = RULES[rule].label;
  const summary = {}; // 实测统计（tested/passed…），结果区摘要用
  optimizeBtn.disabled = true;
  $('ruleSelect').disabled = true;
  optimizeBtn.innerHTML = '<span class="spin" aria-hidden="true"></span>测速中…';
  $('toDone').classList.add('hidden');
  $('optError').classList.add('hidden');
  $('ipCard').classList.add('hidden');
  $('optProgressCard').classList.remove('hidden');
  $('optBarFill').style.width = '0%';
  $('optProgressText').textContent = '准备中…';
  $('optStage').textContent = '正在建立候选清单…';
  let failMsg = null;

  try {
    await apiStream(
      '/api/optimize-ips',
      {
        token: STATE.token, accountId: STATE.deploy.accountId, kvId: STATE.deploy.kvId,
        host: STATE.deploy.hostname, uuid: STATE.uuid, count: 30, rule,
      },
      (e) => {
        if (e.type === 'stage') {
          showOptStage(e);
        } else if (e.type === 'progress') {
          updateOptProgress(e.done, e.total);
        } else if (e.type === 'tested') {
          $('optStage').textContent = '可连 ' + e.reachable + ' 个' + (rule === 'latency' ? '，写入中…' : '，按「' + ruleLabel + '」继续实测…');
          $('ipNote').textContent = '候选中 ' + e.reachable + ' 个可达';
        } else if (e.type === 'filter') {
          Object.assign(summary, e);
        } else if (e.type === 'add-written') {
          toast('已写入 ' + e.count + ' 个优选 IP'); // 契约 #7：KV 写入 toast
        } else if (e.type === 'config-updated') {
          toast('已启用优选 IP（随机IP=false）'); // 契约 #7：配置切换 toast
        } else if (e.type === 'result') {
          renderIPList(e.top, e.rule || rule, summary, $('ipNote').textContent);
          $('optBarFill').style.width = '100%';
          $('optProgressText').textContent = '完成';
          $('optStage').textContent = '「' + ruleLabel + '」优选完成，可进入下一步。';
          $('toDone').classList.remove('hidden');
        } else if (e.type === 'error') {
          failMsg = e.message;
        }
      },
      mockOptimizeEvents
    );
  } catch (e) {
    failMsg = failMsg || e.message;
  }
  optimizing = false;
  optimizeBtn.disabled = false;
  $('ruleSelect').disabled = false;

  if (failMsg) {
    $('optErrorText').textContent = failMsg; // plan §3：错误内联持久化
    $('optError').classList.remove('hidden');
    optimizeBtn.textContent = '重试';
  } else {
    optimizeBtn.textContent = '重新测速';
  }
});

/** 结果摘要：按规则写一句人话 */
function resultNote(rule, s, fallback) {
  if (rule === 'latency') return fallback;
  if (s.tested === undefined) return fallback;
  const head = '实测 ' + s.tested + ' 个 · ';
  if (rule === 'balanced') return head + '服务探测通过 ' + (s.unlocked ?? '—') + ' / ' + (s.unlocksTotal ?? '—');
  if (rule === 'google') return head + '谷歌可达 ' + s.passed + ' 个 · Gemini 入口可达 ' + (s.tagged ?? 0) + ' 个';
  return head + (PASSED_LABEL[rule] || rule) + ' ' + s.passed + ' 个';
}

/** 服务 chip 的文案（谷歌服务额外显示 Gemini 是否可用） */
function serviceChip(key, s) {
  const ok = !!(s && s.ok);
  const ms = ok && Number.isFinite(s.ms) ? s.ms + ' ms' : '';
  if (!ok) return { cls: 'bad', name: SERVICE_LABELS[key], value: '不可用' };
  if (key === 'google') return { cls: 'ok', name: '谷歌', value: ms || '可达' };
  return { cls: 'ok', name: SERVICE_LABELS[key], value: ms || '可用' };
}

function renderIPList(top, rule, summary = {}, fallbackNote = '') {
  const list = $('ipList');
  list.innerHTML = '';
  $('ipCard').classList.remove('hidden');
  $('ipNote').textContent = resultNote(rule, summary, fallbackNote);
  const serviceKeys = rule === 'balanced' ? BALANCED_SERVICES : (SERVICE_LABELS[rule] ? [rule] : []);
  const showSpeed = rule === 'speed' || rule === 'balanced';
  const showScore = rule === 'balanced';
  const mk = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
  };
  const chip = (cls, name, value) => {
    const c = document.createElement('span');
    c.className = 'chip' + (cls ? ' ' + cls : '');
    c.append(mk('n', name), mk('b', value));
    return c;
  };
  for (const r of top) {
    const row = document.createElement('div');
    row.className = 'ip-row';
    const tier = r.ms <= 150 ? 't-fast' : r.ms <= 300 ? 't-mid' : 't-slow';
    const w = Math.min((r.ms / 500) * 100, 100).toFixed(1);
    const bar = document.createElement('span');
    bar.className = 'msbar';
    const fill = document.createElement('i');
    fill.className = tier;
    fill.style.width = w + '%';
    bar.appendChild(fill);
    row.append(mk('rank', '#' + r.rank), mk('ip', r.ip), bar, mk('ms', r.ms + ' ms'));

    // 第二行：节点名（魔戒式：地区-优化[序号][-Gemini][-GPT]）+ 经节点实测的附加指标
    const chips = [];
    if (r.name) {
      const c = document.createElement('span');
      c.className = 'chip name';
      c.textContent = r.name;
      c.title = '写入节点配置的名称';
      chips.push(c);
    }
    for (const key of serviceKeys) {
      const t = serviceChip(key, r.services && r.services[key]);
      chips.push(chip(t.cls, t.name, t.value));
    }
    if (showSpeed) chips.push(chip(Number.isFinite(r.mbps) ? '' : 'bad', '速率', Number.isFinite(r.mbps) ? r.mbps.toFixed(2) + ' Mbps' : '测速失败'));
    if (showScore && Number.isFinite(r.score)) chips.push(chip('score', '综合', r.score + ' 分'));
    if (chips.length) {
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.append(...chips);
      row.appendChild(meta);
    }
    list.appendChild(row);
  }
}

$('back4').addEventListener('click', () => goStep(3));
$('toDone').addEventListener('click', () => goStep(5)); // 契约 #8：订阅 URL 在 prepareStep5 计算

/* ---------- S5 完成 ---------- */

let subPrepared = false;
async function prepareStep5() {
  if (!STATE.deploy) return;
  $('doneHost').textContent = STATE.deploy.hostname;
  $('pwdValue').textContent = STATE.uuid;
  if (subPrepared) return;
  subPrepared = true;
  $('subUrl').textContent = '计算中…';
  $('adminUrl').textContent = '计算中…';
  const data = await apiPost(
    '/api/subscription',
    { host: STATE.deploy.hostname, uuid: STATE.uuid },
    mockSubscription
  );
  if (data.success) {
    $('subUrl').textContent = data.subscription;
    $('adminUrl').textContent = data.admin;
  } else {
    $('subUrl').textContent = '生成失败：' + (data.error || '未知错误');
    $('adminUrl').textContent = '—';
  }
}

document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', () => copy($(btn.dataset.copy).textContent)); // 契约 #8
});

/* 节点状态检测（/api/status 驱动） */
let statusChecking = false;
$('statusBtn').addEventListener('click', async () => {
  if (statusChecking || !STATE.deploy) return;
  statusChecking = true;
  const btn = $('statusBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin" aria-hidden="true"></span>检测中…';
  $('statusHint').classList.add('hidden');
  $('statusRows').classList.add('hidden');

  const data = await apiPost(
    '/api/status',
    {
      token: STATE.token,
      accountId: STATE.deploy.accountId,
      projectName: STATE.deploy.projectName || `edt-pages-${STATE.subdomain || 'cloudflare-edgetunnel'}`,
      host: STATE.deploy.hostname,
      uuid: STATE.uuid,
    },
    mockStatus
  );
  statusChecking = false;
  btn.disabled = false;
  btn.textContent = '重新检测';

  if (!data.success) {
    $('statusHint').textContent = '检测失败：' + (data.error || '未知错误');
    $('statusHint').classList.remove('hidden');
    return;
  }
  const setV = (id, text, cls) => {
    const el = $(id);
    el.textContent = text;
    el.className = 'v' + (cls ? ' ' + cls : '');
  };
  setV('stProject', data.project ? data.project.name : '未找到', data.project ? 'ok' : 'err');
  setV('stSubdomain', data.project && data.project.subdomain ? data.project.subdomain : '—');
  const domains = Array.isArray(data.domains) ? data.domains : [];
  setV('stDomains', domains.length ? domains.map((d) => d.name).join('、') : '未绑定');
  if (typeof data.nodeCount === 'number') {
    setV('stNodes', data.nodeCount + ' 个', data.nodeCount > 0 ? 'ok' : 'err');
  } else {
    setV('stNodes', '检测失败' + (data.nodeError ? '：' + data.nodeError : ''), 'err');
  }
  $('statusRows').classList.remove('hidden');
});

$('restartBtn').addEventListener('click', () => {
  localStorage.removeItem(storageKey); // 契约 #8：清空存储并刷新
  location.reload();
});

/* ---------- 初始化 ---------- */

buildStageList();
renderRail();
loadState();
renderRuleSelect();
loadRules();
if (STATE.step > 1 && STATE.zones.length) {
  setupStep2();
  goStep(STATE.step);
} else {
  goStep(1);
}
