/* ═══════════ Edgetunnel · Cloudflare - 前端逻辑 ═══════════
 * 5 步配置向导：认证 → 配置 → 部署 → 优选 IP → 完成。
 * 原生 ES，无框架；与 server.mjs 的 /api/* + SSE 契约对齐。
 */

const $ = (id) => document.getElementById(id);

const STATE = {
  step: 1,
  session: '',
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
  ['verify', '核对授权'],
  ['kv', 'KV 命名空间'],
  ['pages-project', 'Pages 项目'],
  ['fetch-worker', '构建本地节点'],
  ['settings', '环境变量/KV 绑定'],
  ['pages-deploy', '上传节点'],
  ['domain', '自定义域'],
  ['cname', 'CNAME 记录'],
  ['ready', '域名与订阅'],
  ['done', '完成'],
];

/* ---------- 工具 ---------- */

let toastTimer = null;
function dismissToast() {
  clearTimeout(toastTimer);
  $('toast').classList.remove('show');
}
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(dismissToast, 1600);
}

for (const button of document.querySelectorAll('.disclosure')) {
  const panel = $(button.getAttribute('aria-controls'));
  button.addEventListener('click', () => {
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    panel.classList.toggle('hidden', !open);
  });
}

let copyTimer;
async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = '已复制';
    button.classList.add('copied');
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      button.textContent = '复制';
      button.classList.remove('copied');
    }, 1500);
  } catch {
    toast('复制失败');
  }
}

/* ---------- API ---------- */
const storageKey = 'edt-state';

function apiHeaders() {
  return { 'Content-Type': 'application/json', 'X-Edgetunnel-Session': STATE.session };
}

async function apiPost(url, body, signal) {
  try {
    const response = await fetch(url, {
      method: 'POST', headers: apiHeaders(), body: JSON.stringify(body || {}), signal,
    });
    if (response.status === 401) expired();
    return await response.json();
  } catch {
    return { success: false, uncertain: true, error: '本地向导服务未响应，请检查服务后重试' };
  }
}

async function apiStream(url, body, onEvent, signal) {
  const res = await fetch(url, {
    method: 'POST', headers: apiHeaders(), body: JSON.stringify(body), signal,
  });
  if (res.status === 401) { expired(); throw Error('会话已过期，请重新连接。'); }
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

let RULES = {};
const STAGE_LABELS = { latency: 'TLS 握手延迟', retry: '复查入口', eligibility: '逐类核对可达性', region: '识别入口地区', service: '服务可用性', speed: '下载速率', exit: '出口检测' };
/** 服务在界面上的名字；tag = 节点名里的解锁标签（与魔戒一致：Gemini） */
const SERVICE_LABELS = {
  google: 'Google', gemini: 'Gemini',
  telegram: 'Telegram 网页入口', github: 'GitHub', streaming: '流媒体（Netflix 入口）',
};
const BALANCED_SERVICES = ['google', 'telegram', 'github', 'streaming'];
/** 规则摘要里「通过」的说法 */
const PASSED_LABEL = { speed: '速率可用', gemini: 'Gemini 入口可达' };

/* ---------- 步骤导航 ---------- */

function renderRail() {
  const rail = $('stepRail');
  rail.innerHTML = '';
  STEPS.forEach((name, i) => {
    const n = i + 1;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'step-item';
    item.dataset.odId = 'step-rail-' + n;
    const active = n === STATE.step;
    const done = n < STATE.step;
    item.classList.toggle('active', active);
    item.classList.toggle('done', done);
    item.disabled = !done || deploying;
    if (active) item.setAttribute('aria-current', 'step');
    item.setAttribute('aria-label', '第 ' + n + ' 步：' + name + (active ? '（当前）' : done ? '（已完成）' : ''));
    const num = document.createElement('span');
    num.className = 'num';
    if (done) {
      num.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M2.5 6.2l2.4 2.4 4.6-4.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    } else {
      num.textContent = n;
    }
    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = name;
    item.append(num, label);
    if (done) item.addEventListener('click', () => goStep(n));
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
  if (deploying) return;
  const previous = STATE.step;
  if (previous === 4) closeRuleMenu();
  if (STATE.step === 4 && n !== 4) optRun.controller?.abort();
  if (previous === 2 && n === 1) {
    clearTimeout(uuidTimer);
    uuidTimer = null;
    uuidVersion++;
    $('genUuidBtn').disabled = false;
  }
  STATE.step = n;
  for (let i = 1; i <= 5; i++) $('screen' + i).classList.toggle('hidden', i !== n);
  renderRail();
  if (n === 1 && !verifying) {
    resetVerifyButton();
    $('permsPanel').classList.add('hidden');
    hideAuthError();
    if (tokenInput.type === 'text') $('tokenToggle').click();
  }
  if (n === 2) updateZone();
  if (n === 3) fillDeployContext();
  if (n === 4 && (previous !== 5 || !optRun.hasContext)) renderReusedNode();
  if (n === 5) prepareStep5();
  if (previous !== n) {
    dismissToast();
    const title = $('screen' + n).querySelector('h1');
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  }
  window.scrollTo({ top: 0 });
  saveState();
}

function saveState() {
  const { subdomain, rule, zoneId } = STATE;
  localStorage.setItem(storageKey, JSON.stringify({ subdomain, rule, zoneId }));
}
function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    for (const key of ['subdomain', 'rule', 'zoneId']) {
      if (typeof saved?.[key] === 'string') STATE[key] = saved[key];
    }
  } catch { /* Ignore obsolete preferences. */ }
}

/* ---------- S1 认证 ---------- */

const tokenInput = $('tokenInput');
const verifyBtn = $('verifyBtn');
let verifying = false;

function resetVerifyButton() {
  verifyBtn.textContent = '验证并继续';
  verifyBtn.disabled = tokenInput.value.trim().length < 20;
}

tokenInput.addEventListener('input', () => {
  hideAuthError();
  $('permsPanel').classList.add('hidden');
  resetVerifyButton();
});
tokenInput.addEventListener('paste', () => {
  setTimeout(() => {
    tokenInput.value = tokenInput.value.trim();
    verifyBtn.disabled = tokenInput.value.trim().length < 20;
    if (!verifyBtn.disabled) verify();
    else if (tokenInput.value) showAuthError('Token 太短，请检查是否复制完整。');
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

const connectBtn = $('connectBtn');
let loginController;
let connected = false;
function resetConnect() {
  connectBtn.textContent = connected ? '使用本机 Cloudflare 账号' : '连接 Cloudflare';
}
verifyBtn.addEventListener('click', () => verify());
connectBtn.addEventListener('click', () => verify(true));
$('cancelAuth').addEventListener('click', () => loginController?.abort());
$('disconnect').addEventListener('click', async () => {
  if (deploying || optimizing || verifying) return;
  await disconnect();
});
async function disconnect() {
  const result = await apiPost('/api/auth/disconnect');
  if (result.warning) window.alert(result.warning);
  location.reload();
}
function expired() {
  STATE.session = '';
  $('disconnect').classList.add('hidden');
  if (!deploying) goStep(1);
  toast('会话已过期，请重新连接');
}


async function verify(oauth = false) {
  const token = tokenInput.value.trim();
  if ((!oauth && token.length < 20) || verifying) return;
  verifying = true;
  hideAuthError();
  $('permsPanel').classList.add('hidden');
  const ctrl = loginController = new AbortController();
  tokenInput.readOnly = connectBtn.disabled = verifyBtn.disabled = $('manualToggle').disabled = true;
  const button = oauth ? connectBtn : verifyBtn;
  button.innerHTML = '<span class="spin" aria-hidden="true"></span>' + (oauth ? '连接中…' : '验证中…');
  $('cancelAuth').classList.toggle('hidden', !oauth);
  $('authHint').classList.toggle('hidden', !oauth);
  $('authHint').textContent = connected ? '正在核对账号和可用域名…' : '如浏览器打开 Cloudflare，请在官方页面确认授权。';
  const data = await apiPost(oauth ? '/api/auth/connect' : '/api/verify-token', oauth ? {} : { token }, ctrl.signal);
  loginController = null;
  verifying = tokenInput.readOnly = connectBtn.disabled = $('manualToggle').disabled = false;
  $('cancelAuth').classList.add('hidden');
  $('authHint').classList.add('hidden');
  resetConnect();
  resetVerifyButton();
  if (ctrl.signal.aborted) return;
  if (!data.success || !data.session || !data.zones?.length) {
    showAuthError(data.error || '未找到可用域名，请检查授权范围。');
    if (oauth) tokenInput.removeAttribute('aria-invalid');
    if (data.perms) renderPerms(data.perms, data.missing || []);
    return;
  }
  tokenInput.value = '';
  STATE.deploy = null;
  STATE.uuid = '';
  delete uuidInput.dataset.touched;
  if (data.warning) window.alert(data.warning);
  STATE.session = data.session;
  STATE.zones = data.zones;
  STATE.accountId = data.accountId;
  if (oauth) connected = true;
  resetConnect();
  $('disconnect').classList.remove('hidden');
  $('temporaryStatus').classList.add('hidden');
  setupStep2();
  goStep(2);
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
  summary.textContent = passed + ' / ' + entries.length + ' 可读取';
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

  $('permWarn').classList.toggle('hidden', !missing.length);
}

function requireSession() {
  if (STATE.session) return true;
  goStep(1);
  connectBtn.focus();
  toast('请重新连接 Cloudflare');
  return false;
}

function showAuthError(msg) {
  tokenInput.setAttribute('aria-invalid', 'true');
  $('errorText').textContent = msg;
  $('errorBanner').classList.remove('hidden');
}
function hideAuthError() {
  tokenInput.removeAttribute('aria-invalid');
  $('errorBanner').classList.add('hidden');
  $('errorText').textContent = '';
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
  STATE.subdomain = (STATE.subdomain || 'cloudflare-edgetunnel').toLowerCase();
  subInput.value = STATE.subdomain;
  if (STATE.uuid) {
    uuidInput.value = STATE.uuid;
    if (STATE.deploy) $('uuidState').textContent = '沿用已有';
  } else if (STATE.session) prefillUuid();
  updateHostPreview();
}

function updateZone() {
  const z = STATE.zones.find((x) => x.id === zoneInput.value);
  if (!z) return;
  STATE.zoneId = z.id;
  STATE.zoneName = z.name;
  if (z.accountId) STATE.accountId = z.accountId;
  $('accountLabel').textContent = [z.accountName, z.name].filter(Boolean).join(' · ');
  $('temporaryToggle').classList.toggle('hidden', !z.canIssue || !!STATE.deploy);
  $('zoneSuffix').textContent = '.' + z.name; // 契约 #4：后缀实时显示
  updateHostPreview();
}

$('temporaryToggle').addEventListener('click', () => {
  $('temporaryScope').textContent = $('accountLabel').textContent;
  $('temporaryDialog').showModal();
});
$('temporaryDialog').addEventListener('cancel', e => { if ($('temporaryCancel').disabled) e.preventDefault(); });
$('temporaryCancel').addEventListener('click', () => $('temporaryDialog').close());
$('temporaryConfirm').addEventListener('click', async () => {
  const button = $('temporaryConfirm');
  button.disabled = $('temporaryCancel').disabled = true;
  const data = await apiPost('/api/auth/temporary', { zoneId: STATE.zoneId, confirm: STATE.zoneName });
  button.disabled = $('temporaryCancel').disabled = false;
  $('temporaryDialog').close();
  if (data.success) {
    STATE.zones = data.zones;
    setupStep2();
  }
  $('temporaryStatus').textContent = data.success ? '临时令牌已启用，断开时撤销，最长 2 小时。' : data.error;
  $('temporaryStatus').classList.remove('hidden');
});

function updateHostPreview() {
  const host = STATE.subdomain + (STATE.zoneName ? '.' + STATE.zoneName : '');
  $('hostPreview').textContent = host;
}

let uuidVersion = 0;
let uuidTimer;
let pendingIdentity = Promise.resolve();
const validLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function queueIdentity() {
  if (uuidInput.dataset.touched) return;
  clearTimeout(uuidTimer);
  uuidVersion++;
  STATE.uuid = uuidInput.value = '';
  $('uuidState').textContent = '待确认';
  $('genUuidBtn').disabled = false;
  if (validLabel.test(STATE.subdomain)) uuidTimer = setTimeout(prefillUuid, 350);
}

zoneInput.addEventListener('change', () => {
  updateZone();
  queueIdentity();
});
subInput.addEventListener('input', () => {
  STATE.subdomain = (subInput.value.trim() || 'cloudflare-edgetunnel').toLowerCase();
  clearFieldError(subInput, 'subHint');
  updateHostPreview();
  queueIdentity();
});
uuidInput.addEventListener('input', () => {
  clearTimeout(uuidTimer);
  uuidTimer = null;
  uuidVersion++;
  STATE.uuid = uuidInput.value.trim();
  uuidInput.dataset.touched = '1';
  $('genUuidBtn').disabled = false;
  $('uuidState').textContent = '手动设置';
  clearFieldError(uuidInput, 'uuidHint');
});

function prefillUuid(generate = false) {
  clearTimeout(uuidTimer);
  uuidTimer = null;
  const version = ++uuidVersion;
  const context = { zoneId: STATE.zoneId, subdomain: STATE.subdomain };
  $('genUuidBtn').disabled = true;
  $('uuidState').textContent = generate ? '生成中…' : '正在核对…';
  pendingIdentity = (async () => {
    const existing = generate ? null : await apiPost('/api/deployed-uuid', context);
    if (version !== uuidVersion) return;
    if (existing && (!existing.success || existing.uncertain)) {
      STATE.uuid = uuidInput.value = '';
      $('uuidState').textContent = '需要确认';
      $('uuidDetails').open = true;
      setFieldError(uuidInput, 'uuidHint', '无法核对原 UUID，请手动填写或重新生成。');
      return;
    }
    const uuid = existing?.uuid || (await apiPost('/api/uuid', {})).uuid;
    if (version !== uuidVersion) return;
    if (!uuid) {
      STATE.uuid = uuidInput.value = '';
      $('uuidDetails').open = true;
      $('uuidState').textContent = '生成失败';
      setFieldError(uuidInput, 'uuidHint', '生成失败，请重试。');
      return;
    }
    STATE.uuid = uuidInput.value = uuid;
    $('uuidState').textContent = existing?.uuid ? '沿用已有' : '已生成';
    clearFieldError(uuidInput, 'uuidHint');
  })().finally(() => {
    if (version === uuidVersion) $('genUuidBtn').disabled = false;
  });
  return pendingIdentity;
}

$('genUuidBtn').addEventListener('click', () => {
  uuidInput.dataset.touched = '1';
  prefillUuid(true);
});

function setFieldError(input, hintId, msg) {
  input.setAttribute('aria-invalid', 'true');
  input.classList.add('invalid');
  const hint = $(hintId);
  if (msg) hint.textContent = msg;
  hint.classList.remove('hidden');
}
function clearFieldError(input, hintId) {
  input.removeAttribute('aria-invalid');
  input.classList.remove('invalid');
  $(hintId).classList.add('hidden');
}

$('back2').addEventListener('click', () => goStep(1));
$('toDeploy').addEventListener('click', async () => {
  if (!validLabel.test(STATE.subdomain)) {
    setFieldError(subInput, 'subHint');
    subInput.focus();
    return;
  }
  if (uuidTimer) prefillUuid();
  const version = uuidVersion;
  $('toDeploy').disabled = true;
  try {
    if ($('genUuidBtn').disabled) await pendingIdentity;
  } finally {
    $('toDeploy').disabled = false;
  }
  if (version !== uuidVersion || STATE.step !== 2) return;
  STATE.uuid = uuidInput.value.trim();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(STATE.uuid)) {
    $('uuidDetails').open = true;
    if (!uuidInput.classList.contains('invalid')) setFieldError(uuidInput, 'uuidHint', '请检查 UUID 格式。');
    uuidInput.focus();
    return;
  }
  goStep(3);
});

/* ---------- S3 部署 ---------- */

const deployBtn = $('deployBtn');
const reuseBtn = $('reuseExisting');
const reuseStatus = $('reuseNodeStatus');
let checkingExisting = false;
let recheckReady = false;
const deployLog = $('deployLog');
let deploying = false;
let lastDeployUuid;

function offerRecheck(active) {
  recheckReady = active;
  reuseBtn.textContent = active ? '重新检测' : '使用现有节点';
  reuseBtn.classList.toggle('btn-primary', active);
  reuseBtn.classList.toggle('btn-secondary', !active);
  if (active) deployBtn.classList.add('hidden');
}

function fillDeployContext() {
  offerRecheck(false);
  const current = STATE.deploy?.hostname === STATE.subdomain + '.' + STATE.zoneName &&
    lastDeployUuid === STATE.uuid;
  if (!current || STATE.deploy.reused) {
    if (!current) STATE.deploy = null;
    for (const id of ['stagePanel', 'consolePanel', 'deployError', 'toOptimize', 'reuseNodeStatus']) $(id).classList.add('hidden');
    deployBtn.classList.remove('hidden');
    deployBtn.textContent = '部署到 Pages';
    deployBtn.disabled = false;
    $('consoleWrap').classList.add('hidden');
    $('consoleToggle').setAttribute('aria-expanded', 'false');
  }
  $('ctxHost').textContent = STATE.subdomain + '.' + STATE.zoneName;
  $('ctxUuid').textContent = '…' + STATE.uuid.slice(-4);
  lastDeployUuid = STATE.uuid;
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
  row.querySelector('.st-msg').textContent = msg || '';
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
  setProgress('stageBarFill', done / STAGES.length * 100);
  $('stageProgress').textContent = running
    ? done + ' / ' + STAGES.length + ' · ' + (running[0] === 'ready' ? '正在核对域名和订阅…' : running[1] + '中…')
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
  if (!open) deployLog.scrollTop = deployLog.scrollHeight;
});

function renderReusedNode() {
  optRun.hasContext = true;
  resetExitReport();
  for (const id of ['optProgressCard', 'ipCard', 'optError', 'toDone']) $(id).classList.add('hidden');
  optimizeBtn.textContent = '测速并更新';
  optimizeBtn.classList.replace('btn-secondary', 'btn-primary');
  $('ruleDetails').classList.add('hidden');
  $('ruleExplain').setAttribute('aria-expanded', 'false');
  const node = STATE.deploy?.reused ? STATE.deploy : null;
  $('reusedNodeNote').classList.toggle('hidden', !node);
  $('viewExistingSubscription').classList.toggle('hidden', !node);
  if (node) $('reusedNodeNote').textContent =
    `${node.hostname} · 已接入 ${node.nodeCount} 个节点`;
  if (STATE.deploy?.pendingSync) showSyncRetry();
}

reuseBtn.addEventListener('click', async () => {
  if (deploying || checkingExisting) return;
  reuseStatus.classList.remove('hidden');
  if (!requireSession()) return;
  checkingExisting = true;
  const oldDeployDisabled = deployBtn.disabled;
  deployBtn.disabled = true;
  reuseBtn.disabled = true;
  reuseStatus.textContent = '正在核对线上部署和订阅…';
  const currentSession = STATE.session;
  const context = {
    zoneId: STATE.zoneId, subdomain: STATE.subdomain,
    ...(recheckReady && { expectedUuid: STATE.uuid }),
  };
  if (recheckReady) {
    $('deployError').classList.add('hidden');
    setStage('ready', 'running', '重新检测中…');
  }
  try {
    const data = await apiPost('/api/existing-node', context);
    if (STATE.step !== 3 || STATE.session !== currentSession ||
        STATE.zoneId !== context.zoneId || STATE.subdomain !== context.subdomain ||
        context.expectedUuid !== (recheckReady ? STATE.uuid : undefined)) return;
    if (!data.success) {
      reuseStatus.textContent = data.error || '暂时无法接入现有节点。';
      if (recheckReady) setStage('ready', 'error');
      return;
    }
    STATE.deploy = data.result;
    STATE.accountId = data.result.accountId;
    STATE.uuid = data.uuid;
    lastDeployUuid = data.uuid;
    uuidInput.value = data.uuid;
    delete uuidInput.dataset.touched;
    $('uuidState').textContent = '沿用已有';
    reuseStatus.classList.add('hidden');
    goStep(4);
  } finally {
    checkingExisting = false;
    reuseBtn.disabled = false;
    deployBtn.disabled = oldDeployDisabled;
  }
});

deployBtn.addEventListener('click', async () => {
  if (deploying || checkingExisting || recheckReady) return;
  if (!requireSession()) return;
  deploying = true;
  renderRail();
  $('back3').disabled = true;
  $('stagePanel').classList.remove('hidden');
  $('consolePanel').classList.remove('hidden');
  reuseBtn.disabled = true;
  reuseStatus.classList.add('hidden');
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
      { zoneId: STATE.zoneId, zoneName: STATE.zoneName, subdomain: STATE.subdomain, uuid: STATE.uuid },
      (e) => {
        if (e.step === 'result') {
          STATE.deploy = e.result;
          // 'done' 事件已先行到达并落日志，此处仅兜底标记阶段完成，不重复 appendLog
          setStage('done', 'done');
        } else if (e.step === 'error') {
          if (lastStep) setStage(lastStep, 'error');
          appendLog(lastStep || 'error', 'error', e.message);
          failedMsg = e.userMessage || e.message;
        } else {
          lastStep = e.step;
          if (e.status === 'start') setStage(e.step, 'running', e.step === 'ready' ? e.message : '');
          else if (e.status === 'ok') setStage(e.step, 'done', e.detail || (e.step === 'ready' ? e.message : ''));
          appendLog(e.step, e.status, e.message, e.detail);
        }
      }
    );
  } catch (e) {
    failedMsg = failedMsg || e.message;
  }
  deploying = false;
  renderRail();
  $('back3').disabled = false;
  reuseBtn.disabled = false;

  if (STATE.deploy) {
    deployBtn.classList.add('hidden');
    deployBtn.disabled = false;
    $('toOptimize').classList.remove('hidden'); // 契约 #6：成功显示 Next
    saveState();
  } else {
    // 契约 #6：失败显示重试；plan §3：错误内联持久化
    if (lastStep) setStage(lastStep, 'error');
    // Publishing already finished. Re-read the domain and subscription without writing again.
    const published = lastStep === 'ready' || lastStep === 'done';
    if (published) offerRecheck(true);
    $('deployErrorText').textContent = failedMsg || (published ? '请重新检测域名和订阅。' : '部署中断，请重试。');
    $('deployError').classList.remove('hidden');
    deployBtn.disabled = false;
    deployBtn.textContent = '重试部署';
    $('deployError').scrollIntoView({ block: 'nearest' });
  }
});

$('back3').addEventListener('click', () => goStep(2));
$('toOptimize').addEventListener('click', () => goStep(4));

/* ---------- S4 优选 IP ---------- */

const optimizeBtn = $('optimizeBtn');
const rulePicker = $('rulePicker');
const ruleTrigger = $('ruleSelect');
const ruleOptions = $('ruleOptions');
const ruleGroups = [
  ['性能排序', ['latency', 'speed', 'balanced']],
  ['服务筛选', ['google']],
];
let optimizing = false;

async function loadRules() {
  ruleTrigger.disabled = optimizeBtn.disabled = $('ruleExplain').disabled = true;
  $('ruleValue').textContent = '加载中…';
  try {
    const res = await fetch('/api/rules', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    if (!res.ok || !data.success || !Array.isArray(data.rules)) throw Error();
    const rules = Object.fromEntries(data.rules.map(r => [r.key, r]));
    if (!rules.latency || !data.rules.every(r => r.label && Array.isArray(r.stages))) throw Error();
    RULES = rules;
    renderRuleSelect();
    $('ruleExplain').disabled = false;
    optimizeBtn.disabled = optimizing;
  } catch {
    $('ruleValue').textContent = '重新加载筛选规则';
    $('ruleHelp').textContent = '未能读取规则，请检查本地服务后重试。';
  } finally {
    ruleTrigger.disabled = optimizing;
  }
}

function ruleOptionButtons() {
  return Array.from(ruleOptions.querySelectorAll('[role="option"]'));
}

function renderRuleSelect() {
  if (!ruleOptions.hidden) closeRuleMenu(true);
  ruleOptions.replaceChildren();
  for (const [label, keys] of ruleGroups) {
    const available = keys.filter((key) => Object.hasOwn(RULES, key));
    if (!available.length) continue;

    const group = document.createElement('div');
    group.className = 'rule-option-group';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', label);

    const title = document.createElement('div');
    title.className = 'rule-option-label';
    title.setAttribute('aria-hidden', 'true');
    title.textContent = label;
    group.append(title);

    for (const key of available) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'rule-option';
      option.tabIndex = -1;
      option.dataset.rule = key;
      option.setAttribute('role', 'option');
      option.textContent = RULES[key].label;
      group.append(option);
    }
    ruleOptions.append(group);
  }

  if (STATE.rule === 'gemini') STATE.rule = 'google';
  if (STATE.rule === 'openai' || STATE.rule === 'twitter') STATE.rule = 'balanced';
  if (!Object.hasOwn(RULES, STATE.rule)) STATE.rule = 'latency';
  updateRuleSelection();
}

function updateRuleSelection() {
  const rule = RULES[STATE.rule];
  $('ruleValue').textContent = rule.label;
  const hints = {
    latency: '按入口延迟从低到高，最多保留 30 个。',
    speed: '按实测下载速率排序，最多保留 30 个。',
    balanced: '每类服务至少有 5 个节点达标，才更新订阅。',
    google: '连续四轮可达，优先选择支持 Gemini 的节点。',
  };
  $('ruleHelp').textContent = hints[STATE.rule] || rule.hint;
  $('ruleDetail').textContent = rule.hint;
  $('ruleStages').textContent = '阶段：' + rule.stages.map((s) => STAGE_LABELS[s] || s).join(' → ');
  for (const option of ruleOptionButtons()) {
    option.setAttribute('aria-selected', String(option.dataset.rule === STATE.rule));
  }
}

function positionRuleMenu() {
  const rect = ruleTrigger.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom;
  const above = rect.top;
  const opensUp = below < 300 && above > below;
  ruleOptions.classList.toggle('opens-up', opensUp);
  ruleOptions.style.setProperty('--rule-menu-height', Math.max(48, Math.min(300, (opensUp ? above : below) - 14)) + 'px');
}

function openRuleMenu() {
  if (ruleTrigger.disabled) return;
  if (!RULES[STATE.rule]) return loadRules();
  const options = ruleOptionButtons();
  if (!options.length) return;
  positionRuleMenu();
  ruleOptions.hidden = false;
  ruleTrigger.setAttribute('aria-expanded', 'true');
  (options.find((option) => option.dataset.rule === STATE.rule) || options[0]).focus();
}

function closeRuleMenu(restoreFocus = false) {
  if (ruleOptions.hidden) return;
  ruleOptions.hidden = true;
  ruleTrigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus) ruleTrigger.focus({ preventScroll: true });
}

ruleTrigger.addEventListener('click', () => {
  if (ruleOptions.hidden) openRuleMenu();
  else closeRuleMenu(true);
});
ruleTrigger.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  openRuleMenu();
});
ruleOptions.addEventListener('click', (event) => {
  const option = event.target.closest('[role="option"]');
  if (!option) return;
  STATE.rule = option.dataset.rule;
  updateRuleSelection();
  saveState();
  closeRuleMenu(true);
});
rulePicker.addEventListener('keydown', (event) => {
  if (ruleOptions.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeRuleMenu(true);
    return;
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (event.defaultPrevented) return;
  event.preventDefault();
  const options = ruleOptionButtons();
  const current = options.indexOf(document.activeElement);
  const last = options.length - 1;
  if (event.key === 'Home') options[0].focus();
  else if (event.key === 'End') options[last].focus();
  else options[Math.max(0, Math.min(last, current + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
});
rulePicker.addEventListener('focusout', (event) => {
  if (!rulePicker.contains(event.relatedTarget)) closeRuleMenu();
});
document.addEventListener('pointerdown', (event) => {
  if (!rulePicker.contains(event.target)) closeRuleMenu();
});
window.addEventListener('resize', () => {
  if (!ruleOptions.hidden) positionRuleMenu();
});

/** 多阶段进度：每个阶段各自 0→100%，进度条按阶段数折算为总进度 */
const optRun = { index: 1, stages: 1 };

function showOptStage(e) {
  clearTimeout(optRun.timer);
  optRun.index = e.index || 1;
  optRun.stages = e.total || 1;
  const prefix = `第 ${optRun.index}/${optRun.stages} 阶段 · `;
  const stage = $('optStage');
  if (e.retryAfterSeconds > 0) {
    stage.textContent = prefix + '测速限流';
    const clock = document.createElement('span');
    clock.setAttribute('aria-hidden', 'true');
    stage.append(clock);
    const until = Date.now() + e.retryAfterSeconds * 1000;
    const tick = () => {
      const seconds = Math.ceil((until - Date.now()) / 1000);
      clock.textContent = seconds > 0 ? '，' + seconds + ' 秒后复测' : '，等待恢复';
      if (seconds > 0) optRun.timer = setTimeout(tick, 1000);
    };
    tick();
  } else {
    stage.textContent = prefix + e.label + (e.count ? '（' + e.count + ' 个 IP）' : '');
  }
  const probes = e.stage === 'exit' ? e.count * 3 : e.probes;
  optRun.unit = probes ? ' 次探测' : '';
  updateOptProgress(e.done || 0, probes || e.count || 1);
}

function setProgress(id, percent) {
  const fill = $(id);
  fill.style.width = percent + '%';
  fill.parentElement.setAttribute('aria-valuenow', Math.round(percent));
}

function updateOptProgress(done, total) {
  const ratio = total ? Math.min(1, done / total) : 0;
  const pct = Math.round((((optRun.index - 1) + ratio) / optRun.stages) * 100);
  setProgress('optBarFill', pct);
  $('optProgressText').textContent = done + ' / ' + total + (optRun.unit || '') + '（' + pct + '%）';
}

function resetExitReport() {
  $('exitCard').querySelector('.rule-note').classList.remove('hidden');
  for (const id of ['exitSummary', 'exitRows']) {
    $(id).classList.add('hidden');
    $(id).replaceChildren();
  }
}

function showExitReport({ entries, limited }, current) {
  $('exitCard').querySelector('.rule-note').classList.add('hidden');
  const title = $('exitSummary');
  const list = $('exitRows');
  const labels = { consistent: 'IP 一致', changed: 'IP 变化', insufficient: '样本不足' };
  const counts = Object.keys(labels).map(key =>
    labels[key] + ' ' + entries.filter(row => row.status === key).length);
  const scope = current ? '当前订阅' : '本次候选';
  title.textContent = scope + ' ' + entries.length + ' 个 · ' +
    counts.join(' · ') + (limited ? '。IPQuery 限流，已停止采样。' : '');
  title.classList.remove('hidden');
  list.replaceChildren();
  list.scrollTop = 0;
  for (const entry of entries) {
    const row = document.createElement('details');
    row.className = 'exit-row';
    const head = document.createElement('summary');
    head.className = 'exit-head';
    const address = document.createElement('strong');
    const ingress = entry.colo ? [entry.region, entry.colo].filter(Boolean).join(' ') : '地区未知';
    address.textContent = entry.ip + ' · ' + ingress;
    const state = document.createElement('span');
    state.className = entry.status;
    state.textContent = labels[entry.status] + ' · ' + entry.valid + '/' + entry.attempts;
    head.append(address, state);
    row.append(head);
    const line = value => {
      const detail = document.createElement('small');
      detail.textContent = value;
      row.append(detail);
    };
    if (!entry.networks.length) line('未取得出口信息。');
    for (const network of entry.networks) {
      line(['出口 ' + network.location, network.asn || 'ASN 未知', network.provider, network.type].filter(Boolean).join(' · '));
    }
    if (entry.status === 'changed') {
      const asn = entry.asnChanged === null ? 'ASN 样本不足' : entry.asnChanged ? 'ASN 变化' : 'ASN 一致';
      line(entry.distinct + ' 个不同出口 IP · ' + asn);
    }
    list.append(row);
  }
  list.classList.remove('hidden');
}

optimizeBtn.addEventListener('click', () => runTest(false));
$('checkExits').addEventListener('click', () => runTest(true));
$('cancelTest').addEventListener('click', () => optRun.controller?.abort());

async function runTest(current) {
  if (optimizing || (!current && !RULES[STATE.rule])) return;
  if (!STATE.deploy) { toast('请先完成部署'); return; }
  if (!requireSession()) return;
  dismissToast();
  optimizing = true;
  $('toDone').disabled = true;
  $('cancelTest').classList.remove('hidden');
  $('cancelTest').disabled = false;
  $('viewExistingSubscription').classList.add('hidden');
  resetExitReport();
  $('checkExits').disabled = true;
  if (current) $('checkExits').innerHTML = '<span class="spin" aria-hidden="true"></span>检测中…';
  const controller = optRun.controller = new AbortController();
  const rule = STATE.rule;
  const ruleLabel = RULES[rule]?.label;
  const summary = {}; // 实测统计（tested/passed…），结果区摘要用
  $('quotaReport').classList.add('hidden');
  $('quotaReport').open = false;
  optimizeBtn.disabled = true;
  closeRuleMenu();
  ruleTrigger.disabled = true;
  if (!current) {
    optimizeBtn.classList.replace('btn-secondary', 'btn-primary');
    optimizeBtn.innerHTML = '<span class="spin" aria-hidden="true"></span>测速中…';
  }
  if (!current) $('toDone').classList.add('hidden');
  $('viewExistingSubscription').disabled = true;
  $('optError').classList.add('hidden');
  if (!current) $('ipCard').classList.add('hidden');
  $('optProgressCard').classList.remove('hidden');
  setProgress('optBarFill', 0);
  $('optProgressText').textContent = '准备中…';
  $('optStage').textContent = current ? '正在读取当前订阅…' : '正在建立候选清单…';
  let failMsg = null;

  try {
    await apiStream(
      current ? '/api/check-exits' : '/api/optimize-ips',
      current ? { zoneId: STATE.zoneId, subdomain: STATE.subdomain } : {
        accountId: STATE.deploy.accountId, kvId: STATE.deploy.kvId,
        host: STATE.deploy.hostname, uuid: STATE.uuid, rule, reused: !!STATE.deploy.reused,
      },
      (e) => {
        if (controller.signal.aborted) return;
        if (e.type === 'exits') {
          showExitReport(e, current);
        } else if (e.type === 'stage') {
          showOptStage(e);
        } else if (e.type === 'progress') {
          updateOptProgress(e.done, e.total);
        } else if (e.type === 'tested') {
          summary.candidates = e.candidates;
          summary.recovered = e.recovered;
          $('optStage').textContent = '可连 ' + e.reachable + ' 个' + (rule === 'latency' ? '，写入中…' : '，按「' + ruleLabel + '」继续实测…');
          $('ipNote').textContent = '候选中 ' + e.reachable + ' 个可达';
        } else if (e.type === 'filter') {
          Object.assign(summary, e);
        } else if (e.type === 'add-written') {
          $('cancelTest').disabled = true;
          $('optStage').textContent = '已写入 ' + e.count + ' 个优选 IP';
        } else if (e.type === 'config-updated') {
          if (e.selection) {
            STATE.deploy.selection = e.selection;
            STATE.deploy.pendingSync = true;
            saveState();
          }
          $('cancelTest').classList.add('hidden');
          $('optProgressText').textContent = '同步中';
          $('optStage').textContent = '正在核对线上订阅…';
          optimizeBtn.innerHTML = '<span class="spin" aria-hidden="true"></span>同步中…';
        } else if (e.type === 'sync') {
          $('optStage').textContent = e.message;
        } else if (e.type === 'result') {
          if (current) {
            setProgress('optBarFill', 100);
            $('optProgressText').textContent = '完成';
            $('optStage').textContent = '已检查当前订阅的 ' + e.count + ' 个入口。' +
              (e.skipped ? '已跳过 ' + e.skipped + ' 个重复或不兼容的节点。' : '');
            return;
          }
          renderIPList(e.top, e.rule || rule, summary, $('ipNote').textContent);
          showSynced(e.top.length);
        } else if (e.type === 'error') {
          failMsg = e.message;
        }
      },
      controller.signal
    );
  } catch (e) {
    failMsg = failMsg || e.message;
  } finally {
    clearTimeout(optRun.timer);
  }
  optimizing = false;
  $('toDone').disabled = false;
  $('cancelTest').classList.add('hidden');
  $('viewExistingSubscription').classList.toggle('hidden', !STATE.deploy?.reused || !$('toDone').classList.contains('hidden'));
  $('checkExits').disabled = false;
  $('checkExits').textContent = '只测当前订阅';
  optimizeBtn.disabled = !RULES[STATE.rule];
  $('viewExistingSubscription').disabled = false;
  ruleTrigger.disabled = false;

  optRun.controller = null;
  if (controller.signal.aborted) {
    $('optProgressCard').classList.add('hidden');
    if (!current) optimizeBtn.textContent = '测速并更新';
    if (STATE.step === 4 && STATE.deploy?.pendingSync) return showSyncRetry();
    if (STATE.step === 4) toast('已停止测速');
    return;
  }
  if (!current && STATE.deploy?.pendingSync) {
    showSyncRetry(failMsg);
    return;
  }
  if (failMsg) {
    if (summary.coverage && Object.values(summary.coverage).some(n => n < summary.minimum)) {
      setProgress('optBarFill', 100);
      $('optProgressText').textContent = '已测完 · 未达标';
      $('optStage').textContent = `候选 ${summary.candidates} · 入口可达 ${summary.tested} · 下载通过 ${summary.passed}`;
      const short = Object.entries(summary.coverage).filter(([, count]) => count < summary.minimum);
      const missing = short.map(([key, count]) => `${serviceName(key)} ${count}/${summary.minimum}`);
      $('quotaReason').textContent = failMsg;
      $('quotaReport').classList.remove('hidden');
      failMsg = missing.join('、') + '，已保留原订阅。';
    } else {
      $('optStage').textContent = '测速已停止';
      if ($('optProgressText').textContent === '准备中…') $('optProgressText').textContent = '';
    }
    $('optErrorText').textContent = failMsg; // plan §3：错误内联持久化
    $('optError').classList.remove('hidden');
    if (current) $('optProgressCard').classList.add('hidden');
    else optimizeBtn.textContent = '重试';
  } else if (!current) {
    optimizeBtn.textContent = '重新测速';
    optimizeBtn.classList.replace('btn-primary', 'btn-secondary');
  }
}

/** 结果摘要：按规则写一句人话 */
function serviceName(key) {
  return ({ telegram: 'Telegram', streaming: '流媒体' })[key] || SERVICE_LABELS[key] || key;
}

function resultNote(rule, s, fallback) {
  if (rule === 'latency') return fallback;
  if (s.tested === undefined) return fallback;
  const head = '实测 ' + s.tested + ' 个 · ';
  if (rule === 'balanced') {
    if (s.coverage) return '实测 ' + s.tested + ' 个';
    return head + '下载测速通过 ' + s.passed + ' 个';
  }
  if (rule === 'google') return head + '谷歌可达 ' + s.passed + ' 个 · Gemini 入口可达 ' + (s.tagged ?? 0) + ' 个';
  return head + (PASSED_LABEL[rule] || rule) + ' ' + s.passed + ' 个';
}

/** 服务 chip 的文案（谷歌服务额外显示 Gemini 是否可用） */
function serviceChip(key, s) {
  const ok = !!(s && s.ok);
  const ms = ok && Number.isFinite(s.ms) ? s.ms + ' ms' : '';
  if (!ok) return { cls: 'bad', name: SERVICE_LABELS[key], value: '不可用' };
  if (s.stable === false) return { cls: 'bad', name: SERVICE_LABELS[key], value: '未通过四轮' };
  if (key === 'google') return { cls: 'ok', name: 'Google', value: ms || '可达' };
  return { cls: 'ok', name: SERVICE_LABELS[key], value: ms || '可用' };
}

function renderServiceFilter(top, rule) {
  const filter = $('serviceFilter');
  filter.replaceChildren();
  filter.classList.toggle('hidden', rule !== 'balanced');
  if (rule !== 'balanced') return;
  for (const key of ['', ...BALANCED_SERVICES]) {
    const matches = top.map(row => !key || (row.services[key]?.stable ?? row.services[key]?.ok));
    const count = matches.filter(Boolean).length;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = key ? serviceName(key) + ' ' + count : '全部';
    button.disabled = !count;
    button.setAttribute('aria-pressed', String(!key));
    button.addEventListener('click', () => {
      for (const item of filter.children) item.setAttribute('aria-pressed', String(item === button));
      const list = $('ipList');
      Array.from(list.children).forEach((row, index) => row.classList.toggle('hidden', !matches[index]));
      list.scrollTop = 0;
      $('ipResultsHeading').textContent = '优选结果 · 共 ' + count + ' 个';
    });
    filter.append(button);
  }
}

function renderIPList(top, rule, summary = {}, fallbackNote = '') {
  const list = $('ipList');
  list.innerHTML = '';
  $('ipResultsHeading').textContent = '优选结果 · 共 ' + top.length + ' 个';
  $('ipCard').classList.remove('hidden');
  $('ipNote').textContent = resultNote(rule, summary, fallbackNote);
  renderServiceFilter(top, rule);
  list.scrollTop = 0;
  const serviceKeys = rule === 'balanced' ? BALANCED_SERVICES : (SERVICE_LABELS[rule] ? [rule] : []);
  const showSpeed = rule === 'speed' || rule === 'balanced';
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
    const row = document.createElement('details');
    row.className = 'ip-row';
    const head = document.createElement('summary');
    const tier = r.ms <= 150 ? 't-fast' : r.ms <= 300 ? 't-mid' : 't-slow';
    const w = Math.min((r.ms / 500) * 100, 100).toFixed(1);
    const bar = document.createElement('span');
    bar.className = 'msbar';
    const fill = document.createElement('i');
    fill.className = tier;
    fill.style.width = w + '%';
    bar.appendChild(fill);
    const address = mk('ip', r.ip);
    if (r.name) address.append(mk('node-name', r.name));
    head.append(mk('rank', '#' + r.rank), address, bar, mk('ms', r.ms + ' ms'));
    row.appendChild(head);

    // 第二行：节点名（魔戒式：地区-优化[序号][-Gemini]）+ 经节点实测的附加指标
    const chips = [];
    for (const key of serviceKeys) {
      const t = serviceChip(key, r.services && r.services[key]);
      chips.push(chip(t.cls, t.name, t.value));
    }
    if (r.colo) chips.push(chip('', '入口机房', r.colo));
    if (showSpeed) chips.push(chip(Number.isFinite(r.mbps) ? '' : 'bad', '速率', Number.isFinite(r.mbps) ? r.mbps.toFixed(2) + ' Mbps' : '测速失败'));
    if (rule === 'balanced' && r.stability) {
      const s = r.stability;
      const load = s.load;
      chips.push(chip('', '可达服务', s.reachableServices + ' / ' + s.totalServices));
      chips.push(chip('', '最长连续失败', s.longestFailureStreak + ' 次'));
      chips.push(chip('', '多轮通过', s.successful + ' / ' + s.attempted));
      const serviceLabel = SERVICE_LABELS[load.service] || '';
      const loadText = load.status === 'measured' ? serviceLabel + ' ' + load.ms + ' ms'
        : load.status === 'failed' ? serviceLabel + ' 探测失败' : '未取得重叠样本';
      chips.push(chip(load.status === 'failed' ? 'bad' : '', '下载时响应', loadText));
      if (s.responseMs !== null) chips.push(chip('', '响应中位', s.responseMs + ' ms'));
    }
    if (chips.length) {
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.append(...chips);
      row.appendChild(meta);
      list.appendChild(row);
    } else {
      const plain = document.createElement('div');
      plain.className = 'ip-row plain';
      plain.append(...head.childNodes);
      list.appendChild(plain);
    }
  }
}

$('back4').addEventListener('click', () => goStep(3));
$('viewExistingSubscription').addEventListener('click', () => goStep(5));

function showSynced(count) {
  const node = STATE.deploy;
  delete node.pendingSync;
  node.nodeCount = count;
  if (node.reused) $('reusedNodeNote').textContent = node.hostname + ' · ' + count + ' 个节点';
  $('optStage').textContent = '已更新 ' + count + ' 个节点';
  $('optProgressText').textContent = '完成';
  setProgress('optBarFill', 100);
  $('optError').classList.add('hidden');
  $('toDone').textContent = '导入订阅';
  $('toDone').classList.remove('hidden');
  saveState();
}

function showSyncRetry(message) {
  $('optProgressCard').classList.add('hidden');
  $('viewExistingSubscription').classList.add('hidden');
  $('optErrorText').textContent = message || '名单已写入，请重新检测订阅同步状态。';
  $('optError').classList.remove('hidden');
  $('toDone').textContent = '重新检测';
  $('toDone').disabled = false;
  $('toDone').classList.remove('hidden');
  optimizeBtn.textContent = '重新测速';
  optimizeBtn.classList.replace('btn-primary', 'btn-secondary');
}

$('toDone').addEventListener('click', async () => {
  const node = STATE.deploy;
  if (!node?.pendingSync) return goStep(5);
  const selection = node.selection;
  const button = $('toDone');
  button.disabled = true;
  button.textContent = '检测中…';
  const data = await apiPost('/api/status', { host: node.hostname, uuid: STATE.uuid, selection });
  button.disabled = optimizing;
  if (STATE.deploy !== node || STATE.step !== 4 || node.selection !== selection || optimizing || !node.pendingSync) return;
  if (data.nodeCount !== selection.count) return showSyncRetry(data.nodeError || data.error);
  $('optProgressCard').classList.remove('hidden');
  showSynced(data.nodeCount);
});

/* ---------- S5 完成 ---------- */

let preparedSubscription = '';
async function prepareStep5() {
  const node = STATE.deploy;
  const uuid = STATE.uuid;
  if (!node) return;
  $('doneHost').textContent = node.hostname;
  $('statusHint').classList.add('hidden');
  $('statusRows').classList.add('hidden');
  $('statusBtn').textContent = '检测状态';
  const key = node.hostname + '/' + uuid;
  if (preparedSubscription === key) return;
  preparedSubscription = '';
  $('subUrl').textContent = '计算中…';
  setImportEnabled(false);
  const data = await apiPost('/api/subscription', { host: node.hostname, uuid });
  if (STATE.deploy !== node || STATE.uuid !== uuid) return;
  if (data.success) {
    preparedSubscription = key;
    $('subUrl').textContent = data.subscription;
    setImportEnabled(true);
  } else {
    $('subUrl').textContent = '生成失败：' + (data.error || '未知错误');

  }
}

function setImportEnabled(enabled) {
  document.querySelector('[data-copy="subUrl"]').disabled = !enabled;
  $('showSubscriptionQr').disabled = !enabled;
  $('downloadSubscription').disabled = !enabled;
  $('importFeedback').classList.add('hidden');
}

function showImportFeedback(message) {
  $('importFeedback').textContent = message;
  $('importFeedback').classList.remove('hidden');
}

async function requestImport(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify(body),
  });
  if (response.status === 401) expired();
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || '本地向导服务暂时无法完成导出。');
  }
  return response.blob();
}

async function runImport(button, action) {
  button.disabled = true;
  $('importFeedback').classList.add('hidden');
  try { await action(); }
  catch (error) { showImportFeedback(error.message); }
  finally { button.disabled = false; }
}

function downloadImportFile(url, filename) {
  const download = document.createElement('a');
  download.href = url;
  download.download = filename;
  document.body.append(download);
  download.click();
  download.remove();
}

const qrDialog = $('subscriptionQrDialog');
const qrImage = $('subscriptionQrImage');
let qrImageUrl;
$('showSubscriptionQr').addEventListener('click', () => runImport($('showSubscriptionQr'), async () => {
  const subscription = $('subUrl').textContent;
  const png = await requestImport('/api/subscription/qr', { subscription });
  if (STATE.step !== 5 || $('subUrl').textContent !== subscription) return;
  qrImageUrl = URL.createObjectURL(png);
  qrImage.src = qrImageUrl;
  qrDialog.showModal();
}));
$('saveSubscriptionQr').addEventListener('click', () => {
  if (qrImageUrl) downloadImportFile(qrImageUrl, STATE.deploy.hostname + '-订阅二维码.png');
});
qrDialog.addEventListener('close', () => {
  URL.revokeObjectURL(qrImageUrl);
  qrImage.removeAttribute('src');
  qrImageUrl = null;
});

$('downloadSubscription').addEventListener('click', () => runImport($('downloadSubscription'), async () => {
  if (!requireSession()) return;
  const host = STATE.deploy.hostname;
  const yaml = await requestImport('/api/subscription/file', {
    zoneId: STATE.zoneId, subdomain: STATE.subdomain, selection: STATE.deploy.selection,
  });
  if (STATE.step !== 5 || STATE.deploy?.hostname !== host) return;
  const url = URL.createObjectURL(yaml);
  downloadImportFile(url, host + '.yaml');
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));

document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', () => copy($(btn.dataset.copy).textContent, btn)); // 契约 #8
});

/* 节点状态检测（/api/status 驱动） */
let statusChecking = false;
$('statusBtn').addEventListener('click', async () => {
  if (statusChecking || !STATE.deploy || !requireSession()) return;
  statusChecking = true;
  const btn = $('statusBtn');
  btn.disabled = true;
  btn.innerHTML = '<span class="spin" aria-hidden="true"></span>检测中…';
  $('statusHint').classList.add('hidden');
  $('statusRows').classList.add('hidden');

  const requested = STATE.deploy;
  const data = await apiPost(
    '/api/status',
    {
      accountId: STATE.deploy.accountId,
      projectName: STATE.deploy.projectName || `edt-pages-${STATE.subdomain || 'cloudflare-edgetunnel'}`,
      host: STATE.deploy.hostname,
      uuid: STATE.uuid, selection: STATE.deploy.selection,
    }
  );
  statusChecking = false;
  btn.disabled = false;
  if (STATE.deploy !== requested || STATE.step !== 5) {
    btn.textContent = '检测状态';
    return;
  }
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
  setV('stProject', data.project ? data.project.name : data.projectUnknown ? '查询失败' : '未找到', data.project ? 'ok' : 'err');
  setV('stSubdomain', data.project && data.project.subdomain ? data.project.subdomain : '—');
  const domains = Array.isArray(data.domains) ? data.domains : [];
  setV('stDomains', domains.length ? domains.map((d) => d.name).join('、') : data.domainsUnknown ? '查询失败' : '未绑定');
  if (typeof data.nodeCount === 'number') {
    setV('stNodes', data.nodeCount + ' 个', data.nodeCount > 0 ? 'ok' : 'err');
  } else {
    setV('stNodes', '检测失败' + (data.nodeError ? '：' + data.nodeError : ''), 'err');
  }
  $('statusRows').classList.remove('hidden');
});

$('restartBtn').addEventListener('click', async () => {
  localStorage.removeItem(storageKey);
  await disconnect();
});

/* ---------- 初始化 ---------- */

if (location.protocol === 'file:') {
  tokenInput.disabled = connectBtn.disabled = true;
  showAuthError('请在终端运行 npx --yes @arboreon-lab/edgetunnel@latest，浏览器将自动打开。');
} else {
  buildStageList();
  loadState();
  loadRules();
  goStep(1);
  fetch('/api/auth/info').then(r => r.json()).then(data => {
    if (verifying || STATE.session) return;
    connected = data.connected;
    resetConnect();
  }).catch(() => {});
}
