/* 轨迹模拟工作台：G0/P0/P1 只读业务宏、人数分层抽样、节律模板、策略与聚合报告。所有动态文本经过转义后写入 DOM。 */
"use strict";

const ACTIVE_LAYERS = ["常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型"];
const LAYER_COLORS = ["#0071E3", "#4B9AF0", "#7CB7F7", "#A9CFFA", "#C9E0FA", "#D9D9DE"];
const PREF_KEY = "trajectory-sim-prefs-v1";
const BASELINE_INTERVALS = { "<1s": 49.9, "1–5s": 21.1, "5–30s": 19.4, ">30s": 9.6 };
const TEMPLATE_LABELS = { repeat: "重复 N 次", alternate: "A/B 交替", "list-detail": "列表 → 详情 → 返回", "read-pause": "顺次轮转 + 阅读停顿" };
const IS_DESKTOP_SHELL = /\bElectron\//i.test(navigator.userAgent || "");
if (IS_DESKTOP_SHELL) document.documentElement.classList.add("desktop-shell");
function templateSummary(metrics) {
  const counts = metrics.templateCounts || {};
  const parts = Object.keys(counts).filter((key) => counts[key] > 0).map((key) => (TEMPLATE_LABELS[key] || key) + " " + counts[key]);
  return parts.length ? parts.join(" · ") : "尚未执行模板";
}

const state = {
  catalog: null, runs: [], snapshot: null, lastRun: null, activeRunId: null,
  view: "workbench", scenarioId: "", intensity: "standard", userCount: 0,
  seed: 20261222, busy: false, exportOpen: false, pollTimer: null, error: "",
  policy: { autoRetry: true, maxRetries: 2, circuitBreaker: true, circuitThreshold: 3, readPauseProbability: 0.18, readPauseFactor: 2.4 },
  quotaOverrides: null, presets: [], advancedBaseline: null, leavePrompt: null,
  runConfirm: null, presetPrompt: false, presetName: "", presetSaving: false, focusRequest: null, modalReturnFocus: null,
  page: "workbench",
  actionFilters: { scenario: "", query: "", batch: "all", selectedId: "" },
  auditState: { tasks: [], error: "", selectedId: "", detail: null, detailLoading: false, detailError: "", status: "all", scenarioId: "all", range: "all", limit: 20, expandedUserId: "", pollTimer: null, refreshedAt: "" },
  accountsUi: { open: false, payload: null, loading: false, error: "", showAdd: false, addBusy: false, addError: "", addDraft: { userId: "", displayName: "", role: "", password: "" }, importBusy: false, importError: "", confirm: null, deleteBusy: false },
};

const $ = (selector, root = document) => root.querySelector(selector);
function pageFromPath(pathname) {
  const path = String(pathname || "/").replace(/\/+$/, "") || "/";
  if (path === "/actions") return "actions";
  if (path === "/audit") return "audit";
  return "workbench";
}
const esc = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const fmtCount = (value) => Number(value || 0).toLocaleString("zh-CN");

function formatTimeShort(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function formatWhen(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? "今天 " + date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })
    : date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return Math.max(1, Math.round(ms)) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + " 秒";
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return minutes + " 分 " + seconds + " 秒";
}
function formatEstimate(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 60000) return "约 " + Math.max(1, Math.round(ms / 1000)) + " 秒";
  return "约 " + (ms / 60000).toFixed(1) + " 分钟";
}
function formatPercent(value) { return (Number(value) || 0).toFixed(1) + "%"; }
function chip(text, kind = "neutral") { return '<span class="chip ' + kind + '">' + esc(text) + "</span>"; }
function dot(colorClass) { return '<span class="dot ' + colorClass + '"></span>'; }

function cssEscape(value) {
  return window.CSS && typeof window.CSS.escape === "function" ? window.CSS.escape(String(value)) : String(value).replace(/["\\]/g, "\\$&");
}
function describeFocus(element) {
  if (!(element instanceof HTMLElement) || !element.closest("#app")) return null;
  let selector = "";
  if (element.id) selector = "#" + cssEscape(element.id);
  else if (element.dataset.action) {
    selector = '[data-action="' + cssEscape(element.dataset.action) + '"]';
    if (element.dataset.value !== undefined) selector += '[data-value="' + cssEscape(element.dataset.value) + '"]';
  } else if (element.dataset.quotaLayer) selector = '[data-quota-layer="' + cssEscape(element.dataset.quotaLayer) + '"]';
  else if (element.getAttribute("href")) selector = '[href="' + cssEscape(element.getAttribute("href")) + '"]';
  else return null;
  const matches = Array.from(document.querySelectorAll(selector));
  const index = Math.max(0, matches.indexOf(element));
  const textInput = (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && element.type !== "number";
  return { selector, index, selectionStart: textInput ? element.selectionStart : null, selectionEnd: textInput ? element.selectionEnd : null };
}
function normalizeFocusRequest(request) {
  if (!request) return null;
  return typeof request === "string" ? { selector: request, index: 0 } : request;
}
function focusByDescriptor(descriptor) {
  if (!descriptor) return false;
  let matches = [];
  try { matches = Array.from(document.querySelectorAll(descriptor.selector)); } catch (error) { return false; }
  const target = matches[descriptor.index] || matches[0];
  if (!(target instanceof HTMLElement) || target.hasAttribute("disabled")) return false;
  target.focus({ preventScroll: true });
  if (target instanceof HTMLInputElement && descriptor.selectionStart !== null && descriptor.selectionStart !== undefined) {
    try { target.setSelectionRange(descriptor.selectionStart, descriptor.selectionEnd); } catch (error) { /* number inputs reject selection ranges */ }
  }
  return true;
}
function modalFocusable(modal) {
  if (!modal) return [];
  return Array.from(modal.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
    .filter((element) => element instanceof HTMLElement && element.getClientRects().length > 0);
}
function hasBlockingModal() { return !!$(".modal-backdrop"); }
function captureUiContext() {
  const main = $(".main"), sidebar = $(".sidebar"), modal = $(".modal-backdrop");
  const scrollOf = (selector) => { const node = $(selector); return node instanceof HTMLElement ? node.scrollTop : 0; };
  return { modal: modal ? modal.dataset.modal || "modal" : null, focus: describeFocus(document.activeElement), windowScroll: window.scrollY, mainScroll: main ? main.scrollTop : 0, sidebarScroll: sidebar ? sidebar.scrollTop : 0, auditTaskScroll: scrollOf("#audit-task-list"), auditDetailScroll: scrollOf("#audit-detail-panel"), accountScroll: scrollOf("#account-list") };
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options, headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  let data = null;
  try { data = await response.json(); } catch (error) { data = null; }
  if (!response.ok) throw new Error(data && data.error && data.error.message ? data.error.message : "请求失败（" + response.status + "）");
  return data;
}

function showToast(message, tone = "ok") {
  const toast = $("#toast");
  if (!toast) return;
  toast.textContent = message;
  toast.dataset.tone = tone;
  toast.setAttribute("role", tone === "error" ? "alert" : "status");
  toast.classList.add("show");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove("show"), 3200);
}

function getScenario(id) { return (state.catalog?.scenarios || []).find((item) => item.id === id) || null; }
function getIntensity(id) { return (state.catalog?.intensities || []).find((item) => item.id === id) || null; }
function eligibleCount() { return Number(state.catalog?.profiles?.eligibleCount || 0); }

function layerAvailability() {
  const layers = state.catalog?.profiles?.layers || [];
  const counts = {};
  for (const layer of ACTIVE_LAYERS) {
    const row = layers.find((item) => item.id === layer);
    counts[layer] = row ? Number(row.count || 0) : 0;
  }
  return counts;
}
function autoQuotaMap(requested) {
  const counts = layerAvailability();
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const quotas = Object.fromEntries(ACTIVE_LAYERS.map((layer) => [layer, 0]));
  if (total <= 0 || requested <= 0) return quotas;
  const remainders = ACTIVE_LAYERS.map((layer, index) => {
    const count = counts[layer];
    const exact = requested * count / total;
    const base = Math.min(count, Math.floor(exact));
    quotas[layer] = base;
    return { layer, rem: exact - base, index };
  });
  let remaining = requested - Object.values(quotas).reduce((sum, value) => sum + value, 0);
  remainders.sort((a, b) => b.rem - a.rem || a.index - b.index);
  for (const item of remainders) {
    if (remaining <= 0) break;
    if (quotas[item.layer] < counts[item.layer]) { quotas[item.layer] += 1; remaining -= 1; }
  }
  return quotas;
}
function currentQuotaMap(requested = state.userCount) {
  if (state.quotaOverrides && typeof state.quotaOverrides === "object") {
    return Object.fromEntries(ACTIVE_LAYERS.map((layer) => [layer, Number(state.quotaOverrides[layer] || 0)]));
  }
  return autoQuotaMap(requested);
}
function computeQuotas(requested = state.userCount) {
  const counts = layerAvailability();
  const quotas = currentQuotaMap(requested);
  return ACTIVE_LAYERS.filter((layer) => quotas[layer] > 0).map((layer) => ({ layer, quota: quotas[layer], available: counts[layer] }));
}

function estimateMs(count, intensityId) {
  const catalog = state.catalog;
  const preset = getIntensity(intensityId);
  if (!catalog || !preset) return 0;
  const maxSlots = Number(catalog.limits.maxBrowsers || 1);
  const workers = Math.max(1, Math.min(maxSlots, preset.concurrencyMax || 1, Math.max(1, count)));
  const range = preset.delayRangeMs || [500, 1500];
  const average = catalog.limits.dwellEnabled ? (Number(range[0]) + Number(range[1])) / 2 : 3;
  const rounds = Math.max(1, Math.ceil(Math.max(1, count) / workers));
  return Math.round(rounds * preset.stepsPerUser * (average + 3500));
}

function savePrefs() {
  try {
    window.localStorage.setItem(PREF_KEY, JSON.stringify({
      scenarioId: state.scenarioId, intensity: state.intensity, userCount: state.userCount, seed: state.seed,
      quotaOverrides: state.quotaOverrides,
    }));
  } catch (error) { /* storage unavailable */ }
}
function loadPrefs() {
  try {
    const raw = window.localStorage.getItem(PREF_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (error) { return null; }
}

function hydrateDefaults() {
  const catalog = state.catalog;
  state.scenarioId = catalog.defaults.scenarioId;
  state.intensity = catalog.defaults.intensity || "standard";
  state.userCount = Number(catalog.defaults.userCount || 0);
  state.seed = Number(catalog.defaults.seed || 20261222);
  state.policy = { ...state.policy, ...(catalog.policy || {}) };
  state.presets = Array.isArray(catalog.presets) ? catalog.presets : [];
  state.quotaOverrides = null;
  const saved = loadPrefs();
  if (!saved) return;
  const scenario = getScenario(saved.scenarioId);
  if (scenario && scenario.ready) {
    state.scenarioId = scenario.id;
    const preset = getIntensity(saved.intensity);
    state.intensity = preset ? preset.id : scenario.defaultIntensity;
    const count = Number(saved.userCount);
    if (Number.isInteger(count) && count >= 1 && count <= eligibleCount()) state.userCount = count;
    const seed = Number(saved.seed);
    if (Number.isInteger(seed) && seed >= 0 && seed <= 2147483647) state.seed = seed;
    if (saved.quotaOverrides && typeof saved.quotaOverrides === "object") {
      const overrides = {};
      let valid = true;
      for (const layer of ACTIVE_LAYERS) {
        const value = Number(saved.quotaOverrides[layer] || 0);
        if (!Number.isInteger(value) || value < 0 || value > Number(layerAvailability()[layer] || 0)) valid = false;
        overrides[layer] = value;
      }
      if (valid && Object.values(overrides).reduce((sum, value) => sum + value, 0) === state.userCount) state.quotaOverrides = overrides;
    }
  }
}

function renderLoading() {
  $("#app").innerHTML = '<div class="loading-panel" role="status" aria-live="polite"><img class="brand-mark" src="/brand-icon.svg" alt=""><strong class="loading-title">正在准备轨迹模拟工作台</strong><span class="loading-sub">读取画像分层、只读业务宏与最近运行…</span><div class="loading-track" aria-hidden="true"><span></span></div></div>';
}
function renderFatal(message) {
  $("#app").innerHTML = '<div class="fatal-panel" role="alert"><img class="brand-mark" src="/brand-icon.svg" alt=""><h1>无法读取当前页面</h1><p>' + esc(message) + '</p><div class="fatal-actions"><button type="button" class="primary-btn" data-action="retry-catalog">重试</button><a class="secondary-btn" href="/">返回轨迹模拟</a></div></div>';
}

function stopPolling() { if (state.pollTimer) { window.clearTimeout(state.pollTimer); state.pollTimer = null; } }

async function refreshRunsOnly() {
  try {
    const data = await api("/api/sim/runs?limit=10");
    state.runs = data.runs || [];
    state.lastRun = state.runs.find((item) => ["completed", "stopped", "failed"].includes(item.status)) || null;
  } catch (error) { /* keep previous last run */ }
}

function startPolling() {
  stopPolling();
  const schedule = () => { state.pollTimer = window.setTimeout(tick, 900); };
  const tick = async () => {
    if (!state.activeRunId) return;
    try {
      const snapshot = await api("/api/sim/runs/" + encodeURIComponent(state.activeRunId));
      state.snapshot = snapshot;
      if (state.view === "running") {
        if (["completed", "stopped", "failed"].includes(snapshot.status)) {
          stopPolling();
          state.view = "report";
          state.exportOpen = false;
          await refreshRunsOnly();
          state.focusRequest = "[data-action='back-workbench']";
          render();
          showToast("模拟已结束，已生成只读对齐报告", "ok");
          return;
        }
        render();
        schedule();
      }
    } catch (error) {
      schedule();
    }
  };
  schedule();
}

async function loadInitial() {
  state.page = pageFromPath(window.location.pathname);
  if (state.page === "actions") { await loadActionsPage(); return; }
  if (state.page === "audit") { await loadAuditPage(); return; }
  await loadWorkbenchPage();
}

async function loadWorkbenchPage() {
  renderLoading();
  stopPolling();
  stopAuditPolling();
  state.error = "";
  try {
    const [catalog, runsPayload] = await Promise.all([api("/api/sim/catalog"), api("/api/sim/runs?limit=10")]);
    state.catalog = catalog;
    state.runs = runsPayload.runs || [];
    hydrateDefaults();
    const active = state.runs.find((item) => ["queued", "running", "paused", "stopping"].includes(item.status));
    if (active) {
      try {
        const snapshot = await api("/api/sim/runs/" + encodeURIComponent(active.id));
        state.snapshot = snapshot;
        state.activeRunId = snapshot.id;
        state.view = ["running", "paused", "stopping", "queued"].includes(snapshot.status) ? "running" : "report";
        if (state.view === "running") startPolling();
        if (!state.scenarioId && snapshot.scenarioId) state.scenarioId = snapshot.scenarioId;
        render();
        return;
      } catch (error) { /* active run inaccessible; fall through */ }
    }
    state.lastRun = state.runs.find((item) => ["completed", "stopped", "failed"].includes(item.status)) || null;
    if (!getScenario(state.scenarioId)?.ready) {
      const ready = (state.catalog.scenarios || []).find((item) => item.ready);
      if (ready) { state.scenarioId = ready.id; state.intensity = ready.defaultIntensity; state.userCount = Math.min(ready.recommendedUsers, eligibleCount()); }
    }
    state.view = "workbench";
    render();
  } catch (error) {
    state.error = error.message || String(error);
    renderFatal(state.error);
  }
}

function buildRunRequest(overrides = {}) {
  if (!state.catalog) return null;
  const scenarioId = overrides.scenarioId ?? state.scenarioId;
  const scenario = getScenario(scenarioId);
  if (!scenario || !scenario.ready) { showToast(scenario?.unavailableReason || "该场景当前不可启动", "error"); return null; }
  const intensityId = overrides.intensity ?? state.intensity;
  const preset = getIntensity(intensityId);
  if (!preset) { showToast("强度档无效", "error"); return null; }
  const count = Number(overrides.userCount ?? state.userCount);
  const eligible = eligibleCount();
  if (!Number.isInteger(count) || count < 1 || count > eligible) { showToast("模拟用户数必须在 1–" + eligible + " 之间", "error"); return null; }
  const seedValue = Number(overrides.seed ?? state.seed);
  if (!Number.isInteger(seedValue) || seedValue < 0 || seedValue > 2147483647) { showToast("随机种子必须是 0–2147483647 的整数", "error"); return null; }
  const body = { scenarioId, intensity: intensityId, userCount: count, seed: seedValue };
  const quotaBody = Object.prototype.hasOwnProperty.call(overrides, "quotas") ? overrides.quotas : state.quotaOverrides;
  if (quotaBody) body.quotas = quotaBody;
  if (count === eligible && overrides.confirmAll === true) body.confirmAll = true;
  if (scenario.requiresWrite === true && overrides.confirmWrites === true) body.confirmWrites = true;
  return body;
}
async function launchRun(body) {
  if (state.busy) return;
  state.runConfirm = null;
  state.busy = true;
  state.scenarioId = body.scenarioId; state.intensity = body.intensity; state.userCount = body.userCount; state.seed = body.seed;
  state.focusRequest = "#main-content";
  render();
  try {
    const snapshot = await api("/api/sim/runs", { method: "POST", body: JSON.stringify(body) });
    state.busy = false;
    state.snapshot = snapshot;
    state.activeRunId = snapshot.id;
    state.view = "running";
    state.exportOpen = false;
    state.modalReturnFocus = null;
    state.focusRequest = "[data-action='pause']";
    savePrefs();
    render();
    startPolling();
    showToast(getScenario(body.scenarioId)?.requiresWrite === true ? "已启动隔离写入演练，仅操作本机合成对象" : "已启动只读模拟，正在按并发槽打开会话", "ok");
  } catch (error) {
    state.busy = false;
    showToast(error.message || String(error), "error");
    state.focusRequest = "[data-action='start-run']";
    render();
  }
}
function startRun(overrides = {}) {
  if (state.busy || !state.catalog) return;
  const body = buildRunRequest(overrides);
  if (!body) return;
  const scenario = getScenario(body.scenarioId);
  if (scenario?.requiresWrite === true && overrides.confirmWrites !== true) {
    state.runConfirm = { ...body, confirmWrites: true, ...(body.userCount === eligibleCount() ? { confirmAll: true } : {}) };
    state.modalReturnFocus = describeFocus(document.activeElement);
    render();
    return;
  }
  if (body.userCount === eligibleCount() && overrides.confirmAll !== true) {
    state.runConfirm = { ...body, confirmAll: true, ...(scenario?.requiresWrite === true ? { confirmWrites: true } : {}) };
    state.modalReturnFocus = describeFocus(document.activeElement);
    render();
    return;
  }
  launchRun(body);
}
function confirmStartRun() {
  if (!state.runConfirm || state.busy) return;
  launchRun({ ...state.runConfirm });
}
function cancelStartRun() {
  if (state.busy) return;
  state.runConfirm = null;
  state.focusRequest = state.modalReturnFocus || "[data-action='start-run']";
  state.modalReturnFocus = null;
  render();
}

async function controlRun(kind, body = {}) {
  if (!state.snapshot || state.busy) return;
  const id = state.snapshot.id;
  state.busy = true;
  state.focusRequest = "#main-content";
  render();
  try {
    const snapshot = await api("/api/sim/runs/" + encodeURIComponent(id) + "/" + kind, { method: "POST", body: JSON.stringify(body) });
    state.busy = false;
    state.snapshot = snapshot;
    state.activeRunId = snapshot.id;
    if (["completed", "stopped", "failed"].includes(snapshot.status)) {
      stopPolling(); state.view = "report"; await refreshRunsOnly(); state.focusRequest = "[data-action='back-workbench']";
    } else if (state.view === "running" && !state.pollTimer) {
      startPolling();
    }
    if (kind === "pause") state.focusRequest = snapshot.status === "paused" ? "[data-action='resume']" : "#main-content";
    else if (kind === "resume" || kind === "resume-confirm" || kind === "skip") state.focusRequest = snapshot.status === "running" ? "[data-action='pause']" : "#main-content";
    render();
    if (kind === "pause") showToast("已暂停：当前只读动作收尾后停止抽取", "ok");
    else if (kind === "resume" || kind === "resume-confirm") showToast("已继续只读模拟", "ok");
    else if (kind === "stop") showToast("已停止本次模拟，已保留产生的真实日志", "ok");
    else if (kind === "skip") showToast("已跳过等待验证的账号，其余用户继续", "ok");
  } catch (error) {
    state.busy = false;
    showToast(error.message || String(error), "error");
    if (state.snapshot && state.snapshot.status === "paused" && state.snapshot.pauseKind === "manual_challenge") {
      const idValue = state.snapshot.id;
      try { state.snapshot = await api("/api/sim/runs/" + encodeURIComponent(idValue)); } catch (err) { /* keep current */ }
    }
    state.focusRequest = kind === "pause" ? "[data-action='pause']" : "#main-content";
    render();
  }
}

function statusText(status) {
  return ({ queued: "排队中", running: "运行中", paused: "已暂停", stopping: "停止中", stopped: "已停止", completed: "已完成", failed: "失败" })[status] || status || "—";
}
function statusChipKind(status) {
  if (status === "completed") return "green";
  if (status === "paused") return "amber";
  if (status === "running" || status === "stopping") return "blue";
  if (status === "failed") return "red";
  return "neutral";
}
function stepStatusLabel(status) { return ({ completed: "成功", failed: "失败", running: "执行中" })[status] || status; }
function stepChipKind(status) { return status === "completed" ? "green" : status === "failed" ? "red" : "blue"; }

function renderHeader() {
  const catalog = state.catalog;
  const target = catalog?.limits?.targetUrl || "";
  const snap = state.snapshot;
  const page = state.page || "workbench";
  let statusLabel = "服务正常", statusKind = "green";
  if (page === "workbench" && snap && state.view === "running") {
    if (snap.status === "paused") { statusLabel = "已暂停"; statusKind = "amber"; }
    else if (snap.status === "stopping") { statusLabel = "停止中"; statusKind = "amber"; }
    else if (snap.status === "running") { statusLabel = "运行中"; statusKind = "green"; }
    else if (snap.status === "failed") { statusLabel = "失败"; statusKind = "amber"; }
  } else if (page === "workbench" && state.view === "advanced") { statusLabel = "高级设置"; statusKind = "neutral"; }
  const targetHref = /^https?:\/\//i.test(target) ? target : "";
  const targetChip = targetHref
    ? '<a class="hdr-chip target" href="' + esc(targetHref) + '" target="_blank" rel="noopener noreferrer" title="在新窗口打开目标系统" aria-label="在新窗口打开目标系统：' + esc(target) + '">'
    : '<span class="hdr-chip target">';
  return '<header class="app-header">' +
    '<div class="brand-area">' +
      '<a class="brand" href="/" title="返回轨迹模拟工作台" aria-label="返回轨迹模拟工作台"><img class="brand-mark" src="/brand-icon.svg" alt=""><span class="brand-title">用户操作模拟台</span></a>' +
      '<nav class="nav-group" aria-label="主导航">' +
        '<a class="nav-item' + (page === "workbench" ? ' active' : '') + '" href="/"' + (page === "workbench" ? ' aria-current="page"' : '') + '>轨迹模拟</a>' +
        '<a class="nav-item' + (page === "actions" ? ' active' : '') + '" href="/actions"' + (page === "actions" ? ' aria-current="page"' : '') + '>动作库</a>' +
        '<a class="nav-item' + (page === "audit" ? ' active' : '') + '" href="/audit"' + (page === "audit" ? ' aria-current="page"' : '') + '>运行审计</a>' +
      '</nav>' +
    '</div>' +
    '<div class="header-chips">' +
      targetChip + dot("blue") + '<span>目标：' + esc(target) + '</span><span class="arrow">↗</span>' + (targetHref ? '</a>' : '</span>') +
      '<span class="hdr-chip guard">' + dot("green") + '<span>只读护栏已启用</span></span>' +
      '<span class="hdr-chip status ' + statusKind + '">' + dot(statusKind === "amber" ? "amber" : statusKind === "green" ? "green" : "gray") + '<span>' + esc(statusLabel) + '</span></span>' +
    '</div>' +
  '</header>';
}

function renderSidebar() {
  const catalog = state.catalog;
  const profiles = catalog?.profiles || { layers: [], totalAccounts: 0, eligibleCount: 0, matchedAccounts: 0 };
  const total = Number(profiles.totalAccounts || 0);
  const layers = profiles.layers || [];
  const noLog = layers.find((item) => item.id === "无日志（不纳入）")?.count || 0;
  const rows = layers.map((layer, index) => {
    const width = total > 0 ? Math.max(2, Math.round(Number(layer.count || 0) / total * 100)) : 0;
    return '<div class="profile-row"><div class="profile-line">' + dot("dot-" + Math.min(index, 5)) +
      '<span class="profile-label">' + esc(layer.label) + '</span><span class="profile-count mono">' + fmtCount(layer.count) + '</span></div>' +
      '<div class="profile-track"><div class="profile-fill" style="width:' + width + '%;background:' + LAYER_COLORS[Math.min(index, 5)] + '"></div></div></div>';
  }).join("");
  const errorNote = profiles.sourceError ? '<div class="sidebar-warning">' + esc(profiles.sourceError) + '</div>' : "";
  return '<aside class="sidebar">' +
    '<div class="sidebar-top">' +
      '<div class="sidebar-head"><span>模拟范围</span><button type="button" class="sidebar-link link-button" data-action="open-accounts">管理账号</button></div>' +
      '<div class="scope-block"><div class="scope-total"><span class="scope-num">' + fmtCount(total) + '</span><span class="scope-unit">个已授权账号</span></div>' +
        '<div class="scope-note">可模拟 ' + fmtCount(profiles.eligibleCount) + ' 人 · 无日志 ' + fmtCount(noLog) + ' 人</div>' +
        '<div class="scope-note soft">已匹配 ' + fmtCount(profiles.matchedAccounts) + ' 人 · 默认只抽小样本</div></div>' +
      '<div class="divider"></div>' +
      '<div class="section-label">画像分布 · 初始分配依据</div>' +
      '<div class="profile-list">' + rows + '</div>' + errorNote +
      '<div class="divider"></div>' +
      '<div class="auth-card">' +
        '<div class="auth-line"><span class="auth-check">✓</span><span class="auth-title">已确认授权：只读范围</span></div>' +
        '<div class="auth-line subtle">生产写入未启用</div>' +
        '<div class="auth-line subtle">写 / 导出 / 副作用硬拦截</div>' +
      '</div>' +
    '</div>' +
    '<div class="sidebar-foot">' +
      '<div class="divider"></div>' +
      '<div class="slot-line"><span>并发槽</span><span class="mono strong">' + esc(String(catalog?.limits?.maxBrowsers ?? "—")) + ' · 自动降载</span></div>' +
      '<div class="scope-note soft">真实目标系统 容量待实测；本次并发不超过槽位。</div>' +
    '</div>' +
  '</aside>';
}

function sparkBars(kind) {
  const patterns = {
    0: [10,16,12,20,18,14,22,19,15,24,20,16,26,21,18,23,17,20,15,22,18,13,17,12,19,14,21,16],
    1: [8,24,30,14,26,34,12,28,32,16,25,35,18,27,30,14,22,31,15,26,28,12,24,19,29,14,22,16],
    2: [4,8,2,6,12,2,8,4,10,6,2,12,4,8,2,6,10,2,8,4,12,2,6,8,4,10,2,8],
  };
  const heights = patterns[kind] || patterns[0];
  return '<div class="spark-bars" aria-hidden="true">' + heights.map((height) => '<span class="spark-bar" style="height:' + height + 'px;background:' + (kind === 0 ? "#0071E3" : kind === 1 ? "#5A9BF0" : "#8CC1F8") + '"></span>').join("") + '</div>';
}

function quotaChipsHtml(prefix) {
  const rows = computeQuotas();
  if (!rows.length) return '<span class="tiny soft">当前没有可模拟账号</span>';
  return rows.map((row) => '<span class="chip neutral quota-chip">' + esc(row.layer.replace("型", "")) + ' ' + row.quota + '</span>').join("");
}

function renderWorkbench() {
  const catalog = state.catalog;
  if (!catalog) return "";
  const eligible = eligibleCount();
  const selected = getScenario(state.scenarioId);
  const preset = getIntensity(state.intensity) || catalog.intensities[0];
  const scenarios = catalog.scenarios || [];
  const last = state.lastRun;
  const lastReady = last ? getScenario(last.scenarioId) : null;
  const lastHtml = last
    ? '<div class="last-run"><div class="last-copy"><div class="last-title">上次：' + esc(last.title) + ' · ' + esc(String(last.userCount)) + ' 人 · ' + esc(getIntensity(last.intensity)?.label || last.intensity) + '</div><div class="last-sub">' + esc(formatWhen(last.finishedAt || last.createdAt)) + ' · ' + esc(statusText(last.status)) + '</div></div>' +
      '<div class="last-actions">' + (lastReady?.ready ? '<button class="pill-btn" data-action="repeat-last">↻ 再次运行</button>' : '') +
      '<button class="pill-btn secondary" data-action="open-report" data-value="' + esc(last.id) + '">查看报告</button></div></div>'
    : '<div class="last-run first-run"><div class="last-copy"><div class="last-title">首次使用 · 3 步即可启动</div><div class="last-sub">确认授权 → 选场景与人数 → 开始只读模拟</div></div><span class="chip blue">只读</span></div>';
  const cards = scenarios.map((item, index) => {
    const isSelected = item.id === state.scenarioId;
    const disabled = !item.ready;
    return '<button type="button" role="radio" aria-checked="' + (isSelected ? 'true' : 'false') + '" tabindex="' + (isSelected && !disabled ? '0' : '-1') + '" aria-keyshortcuts="Alt+' + (index + 1) + '" class="scenario-card' + (isSelected ? ' selected' : '') + (disabled ? ' unavailable' : '') + '" data-action="select-scenario" data-value="' + esc(item.id) + '"' + (disabled ? ' disabled' : '') + '>' +
      '<div class="scenario-top"><div class="scenario-meta"><span class="chip neutral">' + String(index + 1).padStart(2, "0") + '</span><span class="scenario-profiles">' + esc(item.profiles) + '</span>' + (item.tag ? chip(item.tag, isSelected ? "blue" : "neutral") : '') + '</div>' +
        (isSelected ? '<span class="select-mark selected">✓</span>' : '<span class="select-mark">' + (disabled ? '待' : '') + '</span>') + '</div>' +
      '<div class="scenario-body"><div class="scenario-title">' + esc(item.title) + '</div><div class="scenario-desc">' + esc(item.description) + '</div>' +
        '<div class="chips">' + (item.highlights || []).map((text, i) => chip(text, i === 0 && isSelected ? "blue" : (disabled && i === (item.highlights || []).length - 1 ? "amber" : "neutral"))).join("") + '</div></div>' +
      '<div class="scenario-bottom">' + sparkBars(index) + '<div class="scenario-divider"></div>' +
        (disabled ? '<div class="scenario-unavailable">' + esc(item.unavailableReason || "当前不可启动") + '</div>' :
        '<div class="scenario-stats"><div class="scenario-stat"><div class="stat-label">可用宏</div><div class="stat-value">' + esc(String(item.macroCount)) + (item.requiresWrite === true ? ' 个隔离写入宏' : ' 个只读业务宏') + '</div></div>' +
          '<div class="scenario-stat"><div class="stat-label">人数范围</div><div class="stat-value">1–' + esc(String(eligible)) + ' 人</div></div>' +
          '<div class="scenario-stat align-end"><div class="stat-label">预计时长</div><div class="stat-value">' + esc(formatEstimate(estimateMs(Math.min(item.recommendedUsers || 1, Math.max(1, eligible)), item.defaultIntensity))) + '</div></div></div>') +
      '</div></button>';
  }).join("");
  const intensityButtons = (catalog.intensities || []).map((item) =>
    '<button type="button" class="seg-btn' + (item.id === state.intensity ? ' selected' : '') + '" data-action="set-intensity" data-value="' + esc(item.id) + '" aria-pressed="' + (item.id === state.intensity ? 'true' : 'false') + '">' + esc(item.label) + '</button>').join("");
  const quotaText = computeQuotas().map((row) => row.layer.replace("型", "") + " " + row.quota).join(" · ");
  const range = preset.delayRangeMs || [0, 0];
  const ready = !!(selected && selected.ready) && eligible > 0;
  const estimate = ready ? estimateMs(state.userCount, state.intensity) : 0;
  const countHint = state.userCount >= eligible && eligible > 0 ? "已选择全部可模拟账号，开始前会要求二次确认" : "默认只抽一部分，不会一次模拟全部账号";
  return '<div class="intro-row">' +
      '<div class="intro-copy"><div class="eyebrow">' + dot("blue") + '<span>轨迹模拟 · 内置只读场景包</span></div>' +
        '<h1>选一个场景，点开始。</h1>' +
        '<p class="intro-sub">系统按历史画像分配账号、节律与 G0/P0/P1 只读业务宏。你可以控制本次模拟多少人，不会一次性把全部账号都跑起来。</p></div>' +
      lastHtml +
    '</div>' +
    '<div class="scenario-grid" role="radiogroup" aria-label="模拟场景">' + cards + '</div>' +
    '<div class="control-strip">' +
      '<div class="count-group"><div class="strip-title-row"><label class="strip-title" for="user-count-input">模拟用户数</label>' + chip("分层抽样", "blue") + '</div>' +
        '<div class="count-row"><button type="button" class="step-btn" data-action="count-dec" aria-label="减少模拟用户数">−</button>' +
          '<label class="count-box"><input id="user-count-input" type="number" inputmode="numeric" min="1" max="' + eligible + '" step="1" value="' + esc(String(state.userCount)) + '" aria-label="模拟用户数（人）"><span>人</span></label>' +
          '<button type="button" class="step-btn" data-action="count-inc" aria-label="增加模拟用户数">+</button>' +
          '<span class="count-max">/ ' + fmtCount(eligible) + ' 个可模拟</span></div>' +
        '<div class="tiny soft muted">' + esc(countHint) + '</div></div>' +
      '<div class="control-divider"></div>' +
      '<div class="intensity-group"><div class="strip-title">强度 / 节律</div><div class="segmented" role="group" aria-label="强度档">' + intensityButtons + '</div></div>' +
      '<div class="control-info"><div class="control-title">' + esc(preset.label) + '：' + esc(preset.description) + '</div>' +
        '<div class="tiny soft">段内间隔 ' + esc(formatMs(range[0])) + '–' + esc(formatMs(range[1])) + ' · 每人 ' + esc(String(preset.stepsPerUser)) + ' 步 · ' + esc(formatEstimate(estimate)) + '</div>' +
        '<div class="tiny soft">并发带 ' + esc(String(preset.targetMin)) + '–' + esc(String(preset.targetMax)) + ' 人 · 当前并发槽 ' + esc(String(catalog.limits.maxBrowsers)) + '</div></div>' +
      '<button type="button" class="secondary-btn small-btn" data-action="open-advanced">高级设置 ›</button>' +
    '</div>' +
    '<div class="action-bar"><div class="action-info"><div class="action-title-row"><span class="action-title">' + esc(selected?.title || "未选择场景") + '</span>' + chip(String(state.userCount) + " 人", "blue") + chip(preset.label, "neutral") + chip(selected?.requiresWrite === true ? "隔离写入" : "只读", selected?.requiresWrite === true ? "amber" : "green") + '</div>' +
      (ready
        ? '<div class="action-line">从 ' + fmtCount(catalog.profiles.totalAccounts) + ' 个授权账号分层抽取 ' + esc(String(state.userCount)) + ' 人：' + esc(quotaText) + '；其余账号不启动会话。</div>' +
          (selected?.requiresWrite === true
            ? '<div class="action-line accent">仅加载 ' + esc(String(selected.macroCount)) + ' 个隔离写入宏 · 仅在 /write-lab 合成对象上执行并回读 · 不连接真实目标系统 · 启动需确认 confirmWrites</div>'
            : '<div class="action-line accent">仅加载 ' + esc(String(selected.macroCount)) + ' 个只读业务宏 · 只读访问 目标系统 列表/详情 · 不提交/不导出 · 预计 ' + esc(formatEstimate(estimate)) + '（并发槽 ' + esc(String(catalog.limits.maxBrowsers)) + '）</div>')
        : '<div class="action-line warning">' + esc(selected?.unavailableReason || catalog.profiles.sourceError || "当前没有可启动的只读场景。") + '</div>') +
    '</div><div class="btn-col"><button type="button" class="primary-btn big" data-action="start-run" aria-keyshortcuts="Control+Enter" aria-busy="' + (state.busy ? 'true' : 'false') + '" ' + (!ready || state.busy ? 'disabled' : '') + '>' + (state.busy ? '正在创建…' : (selected?.requiresWrite === true ? '▶ 开始隔离写入演练' : '▶ 开始只读模拟')) + '</button><span class="tiny soft kbd-hint"><kbd>Ctrl</kbd> + <kbd>Enter</kbd> 开始 · ' + (selected?.requiresWrite === true ? '合成对象写入' : '只读') + '</span></div></div>' +
    '<div class="safety-line"><div class="safety-items">' +
      (selected?.requiresWrite === true
        ? '<span class="safety-item">' + dot("amber") + '仅本机 /write-lab 合成对象</span><span class="safety-item">' + dot("amber") + '需 confirmWrites 显式确认</span><span class="safety-item">' + dot("green") + '不连接真实目标系统 · 写入不自动重试</span></div>'
        : '<span class="safety-item">' + dot("green") + 'G0/P0/P1 + P2 只读业务宏白名单</span><span class="safety-item">' + dot("green") + '仅隔离 lab 可用写入 · 导出/副作用未加载</span><span class="safety-item">' + dot("green") + '验证码 / 登录提示自动暂停</span></div>') +
      '<span class="tiny soft">不使用 LLM 逐条思考 · 每个动作写入真实日志' + (selected?.requiresWrite === true ? ' · 隔离写入仅写合成对象' : '') + '</span></div>';
}

function formatMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "—";
  if (value < 1000) return Math.round(value) + " ms";
  return (value / 1000).toFixed(value < 10000 ? 1 : 0) + " 秒";
}

function concurrencyChartHtml(snapshot, compact = false) {
  const series = snapshot.series?.concurrency || [];
  const maxActive = Math.max(1, ...series.map((item) => Number(item.active) || 0));
  if (!series.length) return '<div class="chart-empty">等待会话开始后绘制活跃并发…</div>';
  const bars = series.map((item, index) => {
    const active = Number(item.active) || 0;
    const height = active > 0 ? Math.max(4, Math.round(active / maxActive * 128)) : 2;
    const color = index === series.length - 1 ? "#0071E3" : (active >= maxActive * 0.8 ? "#4B9AF0" : "#8FC1FF");
    return '<div class="chart-col"><div class="chart-bar" style="height:' + height + 'px;background:' + (active > 0 ? color : "#E5EAF2") + '" title="' + esc(formatTimeShort(item.ts)) + ' · ' + active + ' 人"></div></div>';
  }).join("");
  const labelIndexes = compact ? [0, 6, 12, 18, 23] : [0, 5, 11, 17, 23];
  const labels = labelIndexes.filter((index) => index < series.length).map((index) => '<span>' + esc(formatTimeShort(series[index].ts)) + '</span>').join("");
  return '<div class="bar-chart">' + bars + '</div><div class="chart-axis">' + labels + '</div>';
}

function intervalBarsHtml(snapshot, mode = "hist") {
  const rows = snapshot.series?.intervals || [];
  if (mode === "report") {
    return '<div class="interval-row">' + rows.map((row) => {
      const base = BASELINE_INTERVALS[row.label];
      return '<div class="interval-cell"><div class="interval-label">' + esc(row.label) + '</div><div class="interval-value-row"><span class="interval-value">' + (row.count > 0 ? esc(formatPercent(row.pct)) : '—') + '</span><span class="interval-base">基线 ' + esc(base === undefined ? "—" : base + "%") + '</span></div></div>';
    }).join("") + '</div>';
  }
  const maxPct = Math.max(1, ...rows.map((row) => Number(row.pct) || 0));
  return '<div class="hist-row">' + rows.map((row) => {
    const height = row.count > 0 ? Math.max(5, Math.round((Number(row.pct) || 0) / maxPct * 48)) : 4;
    return '<div class="hist-col"><div class="hist-bar-wrap"><div class="hist-bar" style="height:' + height + 'px;background:' + (row.count > 0 ? "#4B9AF0" : "#E5EAF2") + '" title="' + esc(row.label) + ' · ' + row.count + ' 次"></div></div><div class="hist-label">' + esc(row.label) + '</div><div class="hist-pct">' + (row.count > 0 ? esc(formatPercent(row.pct)) : "—") + '</div></div>';
  }).join("") + '</div>';
}

function renderRunning() {
  const snapshot = state.snapshot;
  const catalog = state.catalog;
  if (!snapshot || !catalog) return "";
  const metrics = snapshot.metrics;
  const config = snapshot.config || {};
  const running = snapshot.status === "running";
  const paused = snapshot.status === "paused";
  const stopping = snapshot.status === "stopping";
  const pauseUser = paused && snapshot.pauseKind === "user";
  const pauseManual = paused && snapshot.pauseKind === "manual_challenge";
  const canOperate = ["queued", "running", "paused"].includes(snapshot.status);
  const macroRows = (snapshot.macroRows || []).slice().sort((a, b) => (b.attempts || 0) - (a.attempts || 0));
  const maxMacroAttempts = Math.max(1, ...macroRows.map((row) => Number(row.attempts) || 0));
  const intervals = snapshot.series?.intervals || [];
  const intervalHtml = intervalBarsHtml(snapshot, "hist");
  const recent = snapshot.recentSteps || [];
  const recentHtml = recent.length ? recent.map((step) =>
    '<div class="stream-row"><span class="stream-time mono">' + esc(formatTimeShort(step.startedAt)) + '</span><span class="stream-name">' + esc(step.title) + '</span>' +
    '<span class="stream-badge ' + stepChipKind(step.status) + '">' + esc(stepStatusLabel(step.status)) + '</span><span class="stream-ms mono">' + (step.status === "running" ? "…" : esc(formatDuration(step.durationMs))) + '</span></div>').join("")
    : '<div class="empty-note">正在等待第一个只读操作…</div>';
  const guardCard = pauseManual
    ? '<div class="exception-card"><div class="exception-title"><span class="exclaim">!</span>1 个账号需要人工确认</div><div class="exception-text">检测到验证码 / MFA / 登录验证提示，模拟已全局暂停；其余账号没有继续点击。</div><button type="button" class="link-btn amber" data-action="open-exception">查看并处理 ›</button></div>'
    : pauseUser
      ? '<div class="exception-card"><div class="exception-title"><span class="exclaim">Ⅱ</span>操作员已暂停模拟</div><div class="exception-text">当前只读动作允许收尾，后续动作已停止抽取；会话继续保留。</div><button type="button" class="link-btn amber" data-action="resume">继续模拟 ›</button></div>'
      : (stopping ? '<div class="exception-card"><div class="exception-title"><span class="exclaim">■</span>正在停止</div><div class="exception-text">不再发起新动作，正在等待进行中的只读动作收尾并释放会话。</div></div>'
        : (config.macroMode === "isolated_synthetic_write_lab"
          ? '<div class="guard-note"><div class="guard-note-title">' + dot("amber") + '隔离写入实验室生效</div><div class="guard-note-text">仅在本机 /write-lab 合成对象上执行写入并回读；不连接真实目标系统，不产生真实下游副作用；写入不自动重试、不自动 LLM 自愈。</div></div>'
          : '<div class="guard-note"><div class="guard-note-title">' + dot("green") + '只读护栏生效</div><div class="guard-note-text">当前仅执行 G0/P0/P1 与 P2 只读业务宏；只读访问列表/详情，真实业务写 / 导出 / 副作用没有执行绑定。</div></div>'));
  const pauseBanner = pauseUser ? '<div class="pause-banner"><div class="pause-banner-copy"><strong>已暂停</strong><span>' + esc(snapshot.pauseMessage || "操作员已暂停") + '</span></div><button type="button" class="primary-btn small-btn" data-action="resume">▶ 继续</button></div>' : '';
  const controls = '<div class="top-actions">' +
      (running ? '<button type="button" class="secondary-btn" data-action="pause" ' + (state.busy ? 'disabled' : '') + '><span class="pause-glyph">Ⅱ</span> 全部暂停</button>' : '') +
      (pauseUser ? '<button type="button" class="secondary-btn" data-action="resume" ' + (state.busy ? 'disabled' : '') + '>▶ 继续</button>' : '') +
      '<button type="button" class="danger-btn" data-action="stop" ' + (!canOperate || state.busy ? 'disabled' : '') + '>■ 全部停止</button></div>';
  return pauseBanner +
    '<div class="page-top"><div class="page-title-block"><div class="eyebrow ' + (paused ? 'amber' : 'green') + '">' + dot(paused ? "amber" : "green") + '<span>轨迹模拟 / ' + esc(statusText(snapshot.status)) + '</span></div>' +
      '<div class="page-title-row"><h1>' + esc(snapshot.scenarioTitle || snapshot.title) + '</h1>' + chip(snapshot.intensityLabel || snapshot.intensity, "blue") + chip(snapshot.metrics.enabledMacros + (config.macroMode === "isolated_synthetic_write_lab" ? " 个隔离写入宏" : " 个只读业务宏"), "neutral") + chip("种子 " + snapshot.seed, "neutral") + '</div>' +
      '<div class="tiny soft">开始 ' + esc(formatTimeShort(snapshot.startedAt)) + ' · 已运行 ' + esc(formatDuration(snapshot.elapsedMs)) + ' · 已选用户 ' + esc(String(snapshot.userCount)) + ' / 共 ' + fmtCount(snapshot.eligibleCount) + ' 人 · ' + (config.macroMode === "isolated_synthetic_write_lab" ? "仅本机合成对象写入演练" : "G0/P0/P1 + P2 只读业务宏") + '</div></div>' + controls + '</div>' +
    '<div class="kpi-grid">' +
      '<div class="kpi-card"><div class="kpi-label">活跃账号</div><div class="kpi-value-row"><span class="kpi-value blue">' + fmtCount(metrics.activeUsers) + '</span><span class="kpi-suffix">/ ' + fmtCount(metrics.selectedUsers) + ' 已选用户</span></div><div class="kpi-sub">' + dot("blue") + '排队 ' + fmtCount(metrics.queuedUsers) + ' · 等待人工 ' + fmtCount(metrics.waitingManualUsers) + ' · 已完成 ' + fmtCount(metrics.completedUsers) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">已执行只读操作</div><div class="kpi-value-row"><span class="kpi-value">' + fmtCount(metrics.completedSteps) + '</span><span class="kpi-suffix">次成功 / 计划 ' + fmtCount(metrics.plannedSteps) + '</span></div><div class="kpi-sub">' + dot("blue") + '真实浏览器动作日志 · 无模拟日志</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">成功率</div><div class="kpi-value-row"><span class="kpi-value green">' + (metrics.attemptedSteps > 0 ? esc(formatPercent(metrics.successRatePct)) : '—') + '</span></div><div class="kpi-sub">' + dot(metrics.failedSteps > 0 ? "amber" : "green") + '失败 ' + fmtCount(metrics.failedSteps) + ' · 成功 ' + fmtCount(metrics.completedSteps) + ' · 重试 ' + fmtCount(metrics.retryCount) + ' · 熔断 ' + fmtCount(metrics.circuitOpened) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">当前活跃 / 并发槽</div><div class="kpi-value-row"><span class="kpi-value amber">' + fmtCount(metrics.activeUsers) + '</span><span class="kpi-suffix">/ ' + esc(String(config.concurrencyLimit || catalog.limits.maxBrowsers)) + ' 并发槽</span></div><div class="kpi-sub">' + dot("amber") + '峰值 ' + fmtCount(metrics.peakConcurrency) + ' · 5分滚动 ' + fmtCount(metrics.fiveMinPeakConcurrency) + ' · 目标带 ' + esc(String(config.targetMin ?? "—")) + '–' + esc(String(config.targetMax ?? "—")) + '</div></div>' +
    '</div>' +
    '<div class="chart-row">' +
      '<section class="card chart-card"><div class="card-head"><div><div class="card-title">并发节律</div><div class="card-sub">按实际运行时间分桶的活跃账号数（最多 24 点）</div></div><div class="legend"><span class="legend-item">' + dot("blue") + '当前活跃</span>' + chip("目标带 " + (config.targetMin ?? "—") + "–" + (config.targetMax ?? "—"), "blue") + '</div></div>' +
        concurrencyChartHtml(snapshot) +
        '<div class="chart-foot"><span><span class="muted">峰值</span> <strong>' + fmtCount(metrics.peakConcurrency) + ' 人</strong></span><span><span class="muted">均值</span> <strong>' + esc(String(metrics.averageConcurrency)) + ' 人</strong></span><span><span class="muted">5 分钟滚动峰值</span> <strong>' + fmtCount(metrics.fiveMinPeakConcurrency) + ' 人</strong></span><span><span class="muted">并发槽</span> <strong>' + esc(String(config.concurrencyLimit || catalog.limits.maxBrowsers)) + ' / 目标 ' + esc(String(config.targetConcurrencyMax ?? "—")) + '</strong></span><span class="chart-foot-note">真实目标系统 容量待实测</span></div></section>' +
      '<section class="card rhythm-card"><div class="card-head"><div><div class="card-title">节律与宏构成</div><div class="card-sub">相邻只读业务宏的段内间隔</div></div><span class="mono accent-strong">P50 ' + esc(formatMs(metrics.intervalP50Ms)) + ' · P90 ' + esc(formatMs(metrics.intervalP90Ms)) + '</span></div>' +
        intervalHtml +
        '<div class="divider"></div>' +
        '<div class="sub-title">只读业务宏调用分布</div>' +
        '<div class="macro-usage">' + (macroRows.length ? macroRows.slice(0, 5).map((row) => '<div class="bar-row"><div class="bar-head"><span>' + esc(row.title) + '</span><span class="mono">' + fmtCount(row.attempts) + '</span></div><div class="track"><div class="fill" style="width:' + Math.max(2, Math.round((row.attempts || 0) / maxMacroAttempts * 100)) + '%"></div></div></div>').join("") : '<div class="empty-note">尚未执行宏</div>') + '</div>' +
        '<div class="tiny soft">轨迹模板：' + esc(templateSummary(metrics)) + '。当前启用 G0/P0/P1 + P2 只读业务宏；写入类仅本机 /write-lab 合成对象实验室经确认启用，导出/副作用不加载。</div></section>' +
    '</div>' +
    '<div class="lower-grid">' +
      '<section class="card progress-card"><div class="card-head"><div class="card-title">账号进度与护栏</div><div class="card-sub">从 ' + fmtCount(catalog.profiles.totalAccounts) + ' 个授权账号分层抽取 ' + esc(String(snapshot.userCount)) + ' 人 · 不显示员工姓名</div></div>' +
        '<div class="status-grid">' +
          '<div class="status-mini"><div class="status-mini-label">' + dot("blue") + '运行中</div><div class="status-mini-val blue">' + fmtCount(metrics.activeUsers) + '</div></div>' +
          '<div class="status-mini"><div class="status-mini-label">' + dot("gray") + '排队中</div><div class="status-mini-val">' + fmtCount(metrics.queuedUsers) + '</div></div>' +
          '<div class="status-mini"><div class="status-mini-label">' + dot(metrics.waitingManualUsers > 0 ? "amber" : "gray") + '等待人工</div><div class="status-mini-val amber">' + fmtCount(metrics.waitingManualUsers) + '</div></div>' +
          '<div class="status-mini"><div class="status-mini-label">' + dot("green") + '已完成</div><div class="status-mini-val green">' + fmtCount(metrics.completedUsers) + '</div></div>' +
        '</div>' +
        '<div class="divider"></div>' +
        '<div class="guard-row"><div class="guard-box"><div class="sub-title">只读护栏</div>' +
          '<div class="guard-line">' + dot("green") + '只读业务宏：' + esc(String(snapshot.macroRows?.length || snapMacroCount(snapshot))) + ' 个已登记</div>' +
          '<div class="guard-line">' + dot("green") + '写 / 导出 / 副作用：未绑定执行器</div>' +
          '<div class="guard-line">' + dot("green") + '验证码 / MFA 提示：自动全局暂停</div></div>' +
          guardCard + '</div></section>' +
      '<section class="card stream-card"><div class="card-head"><div class="card-title"><span class="live-dot"></span>最近只读操作</div><div class="card-sub">全部写入真实日志</div></div>' +
        '<div class="stream-list">' + recentHtml + '</div>' +
        '<div class="stream-foot"><a class="text-link" href="/audit">查看全部运行审计 ›</a></div></section>' +
    '</div>';
}
function snapMacroCount(snapshot) { return (snapshot.macroRows || []).length; }

function renderReport() {
  const snapshot = state.snapshot;
  if (!snapshot) return "";
  const metrics = snapshot.metrics;
  const config = snapshot.config || {};
  const status = snapshot.status;
  const ok = status === "completed" && metrics.failedUsers === 0;
  const bannerTitle = status === "completed" ? "本次只读业务宏模拟已完成" : status === "stopped" ? "本次模拟已停止，已保留产生的真实日志" : "本次模拟未产生成功的只读操作";
  const bannerText = metrics.selectedUsers + " 个已选用户中 " + metrics.succeededUsers + " 人产生真实只读操作；完成 " + fmtCount(metrics.completedSteps) + " / " + fmtCount(metrics.plannedSteps) + " 个只读业务宏步骤。" + (metrics.failedSteps ? "失败 " + metrics.failedSteps + " 次（无写入）。" : "") + " 当前启用 G0/P0/P1 只读业务宏（目标系统 页面只读查询）；历史个人日志覆盖基线仅作对照，不是本次实测个人覆盖率。";
  const macroRows = (snapshot.macroRows || []).slice().sort((a, b) => (b.attempts || 0) - (a.attempts || 0));
  const maxMacroAttempts = Math.max(1, ...macroRows.map((row) => Number(row.attempts) || 0));
  const macroHtml = macroRows.map((row) => '<div class="bar-row"><div class="bar-head"><span>' + esc(row.title) + '</span><span class="mono">' + fmtCount(row.completed) + (row.failed ? ' <span class="failed-inline">/ 失败 ' + row.failed + '</span>' : '') + '</span></div><div class="track"><div class="fill" style="width:' + Math.max(2, Math.round((row.completed || 0) / maxMacroAttempts * 100)) + '%"></div></div></div>').join("");
  const profileRows = snapshot.profileRows || [];
  const profileHtml = profileRows.length ? '<div class="table-head profile-row-grid"><span>画像分层</span><span>抽样人数 / 成功</span><span>真实操作</span><span>覆盖率</span></div>' + profileRows.map((row) =>
    '<div class="profile-row-grid"><span class="profile-name-cell">' + dot("blue") + esc(row.layer) + '</span><span>' + esc(String(row.planned)) + ' / ' + esc(String(row.succeeded)) + '</span><span class="mono">' + fmtCount(row.completedSteps) + '</span><span class="success-text">' + esc(formatPercent(row.successRatePct)) + '</span></div>').join("") : '<div class="empty-note">没有画像样本数据</div>';
  const attentionHtml = (snapshot.attention || []).map((item) => '<div class="attention-row">' + dot(item.tone === "amber" ? "amber" : "green") + '<span class="' + (item.tone === "amber" ? "amber-text strong" : "muted-text") + '">' + esc(item.text) + '</span></div>').join("");
  const exportMenu = state.exportOpen ? '<div class="export-menu" id="export-menu" role="menu"><a href="/api/sim/runs/' + encodeURIComponent(snapshot.id) + '/report/export?format=json" download role="menuitem">导出 JSON 快照</a><a href="/api/sim/runs/' + encodeURIComponent(snapshot.id) + '/report/export?format=csv" download role="menuitem">导出 CSV 汇总</a></div>' : "";
  const metaLine = '开始 ' + esc(formatWhen(snapshot.startedAt || snapshot.createdAt)) + (snapshot.finishedAt ? ' → ' + esc(formatTimeShort(snapshot.finishedAt)) : '') + ' · 用时 ' + esc(formatDuration(snapshot.elapsedMs)) + ' · 种子 ' + esc(String(snapshot.seed)) + ' · ' + esc(snapshot.id);
  return '<div class="page-top"><div class="page-title-block"><div class="eyebrow ' + (ok ? "green" : "amber") + '">' + dot(ok ? "green" : "amber") + '<span>模拟对齐报告 · ' + esc(statusText(status)) + '</span></div>' +
      '<div class="page-title-row"><h1>' + esc(snapshot.scenarioTitle || snapshot.title) + ' · 模拟' + esc(statusText(status)) + '</h1>' + chip(statusText(status), statusChipKind(status)) + chip("分层抽样 " + snapshot.userCount + " 人", "blue") + '</div>' +
      '<div class="tiny soft">' + metaLine + '</div></div>' +
      '<div class="top-actions"><button type="button" class="secondary-btn" data-action="back-workbench">← 返回工作台</button>' +
        '<div class="export-wrap"><button type="button" class="secondary-btn" data-action="toggle-export" aria-haspopup="menu" aria-expanded="' + (state.exportOpen ? 'true' : 'false') + '" aria-controls="export-menu">⇩ 导出报告</button>' + exportMenu + '</div>' +
        '<button type="button" class="primary-btn" data-action="repeat-run" ' + (state.busy ? 'disabled' : '') + '>↻ 再次运行</button></div></div>' +
    '<div class="insight-banner ' + (ok ? "green" : "amber") + '"><span class="insight-icon">' + (ok ? '✓' : '!') + '</span><div class="insight-copy"><div class="insight-title">' + bannerTitle + '</div><div class="insight-text">' + esc(bannerText) + '</div></div>' + chip("只读 · 0 写入", "green") + '</div>' +
    '<div class="kpi-grid report-kpis">' +
      '<div class="kpi-card"><div class="kpi-label">账号覆盖</div><div class="kpi-value-row"><span class="kpi-value blue">' + esc(String(metrics.succeededUsers)) + ' / ' + esc(String(metrics.selectedUsers)) + '</span></div><div class="kpi-sub">' + dot("blue") + '分层抽样样本产生真实只读操作</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">真实只读操作</div><div class="kpi-value-row"><span class="kpi-value">' + fmtCount(metrics.completedSteps) + '</span><span class="kpi-suffix">次成功 / 计划 ' + fmtCount(metrics.plannedSteps) + '</span></div><div class="kpi-sub">' + dot("blue") + '失败 ' + fmtCount(metrics.failedSteps) + ' · 仅只读业务宏</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">整体成功率</div><div class="kpi-value-row"><span class="kpi-value green">' + (metrics.attemptedSteps > 0 ? esc(formatPercent(metrics.successRatePct)) : '—') + '</span></div><div class="kpi-sub">' + dot(metrics.failedSteps > 0 ? "amber" : "green") + '失败 ' + fmtCount(metrics.failedSteps) + ' · 重试 ' + fmtCount(metrics.retryCount) + ' · 熔断 ' + fmtCount(metrics.circuitOpened) + '</div></div>' +
      '<div class="kpi-card"><div class="kpi-label">节律对齐 · P50 间隔</div><div class="kpi-value-row"><span class="kpi-value">' + esc(formatMs(metrics.intervalP50Ms)) + '</span></div><div class="kpi-sub">' + dot("blue") + '调研基线 2.0 秒（G0/P0/P1 只读业务宏）</div></div>' +
    '</div>' +
    '<div class="report-grid">' +
      '<section class="card chart-card"><div class="card-head"><div><div class="card-title">并发曲线对齐</div><div class="card-sub">按实际运行时间分桶的活跃账号数；历史全期峰值 42 人（5 分钟滚动）</div></div><div class="legend"><span class="legend-item">' + dot("blue") + '本次实测</span>' + chip("目标带 " + (config.targetMin ?? "—") + "–" + (config.targetMax ?? "—"), "blue") + '</div></div>' +
        concurrencyChartHtml(snapshot) +
        '<div class="chart-foot"><span><span class="muted">本次峰值</span> <strong>' + fmtCount(metrics.peakConcurrency) + ' 人</strong></span><span><span class="muted">均值</span> <strong>' + esc(String(metrics.averageConcurrency)) + ' 人</strong></span><span><span class="muted">5 分钟滚动峰值 / 均值</span> <strong>' + fmtCount(metrics.fiveMinPeakConcurrency) + ' / ' + esc(String(metrics.fiveMinAverageConcurrency)) + ' 人</strong></span><span><span class="muted">并发槽</span> <strong>' + esc(String(config.concurrencyLimit || "—")) + '</strong></span><span class="chart-foot-note">历史基线仅作对照（业务宏口径）</span></div>' +
        '<div class="divider"></div><div class="interval-head"><span class="sub-title">段内间隔分布</span><span class="tiny soft">本次实测 vs 调研基线（仅对照）</span></div>' + intervalBarsHtml(snapshot, "report") + '</section>' +
      '<section class="card coverage-card"><div class="card-head"><div class="card-title">业务宏覆盖与本次分布</div>' + chip("G0 + P0 + P1 只读业务", "blue") + '</div>' +
        '<div class="coverage-box"><div class="big-coverage"><span class="big-coverage-num">' + esc(formatPercent(metrics.macroCoveragePct)) + '</span><span class="tiny soft">' + fmtCount(metrics.triggeredMacros) + ' / ' + fmtCount(metrics.enabledMacros) + ' 个已启用业务宏被触发</span></div>' +
          '<div class="coverage-copy"><div class="strong">历史业务宏基线：P0 20 宏 63.9% · P1 50 宏 84.84%</div><div class="tiny soft">50 个 G0/P0/P1 只读业务宏已启用。63.9% / 84.84% 与个人中位 77.0% / 88.0% 为名册个人历史日志覆盖上限，与本次“已触发宏数 / 已启用宏数”不是同一口径，不能当作实测个人覆盖率。</div></div></div>' +
        '<div class="sub-title">本次执行 · 业务宏分布</div><div class="macro-usage">' + (macroHtml || '<div class="empty-note">尚未执行宏</div>') + '</div>' +
        '<div class="tiny soft">只读宏通过 目标系统 列表/详情页面只读查询，不点击保存/提交/新建/编辑/删除/导出/下发；P2 为模块级路由探查；写入类仅隔离合成对象实验室；模板：' + esc(templateSummary(metrics)) + '；真实业务写入/导出/副作用不加载。</div></section>' +
    '</div>' +
    '<div class="lower-grid">' +
      '<section class="card profile-card"><div class="card-head"><div class="card-title">画像覆盖与抽样</div><div class="card-sub">从 ' + fmtCount(state.catalog?.profiles?.totalAccounts || snapshot.eligibleCount) + ' 个授权账号抽取 ' + esc(String(snapshot.userCount)) + ' 人 · 无员工姓名</div></div><div class="profile-table">' + profileHtml + '</div></section>' +
      '<section class="card attention-card"><div class="card-head"><div class="card-title">需要关注与安全</div>' + chip(ok ? "只读护栏正常" : "请复核", ok ? "green" : "amber") + '</div>' +
        '<div class="attention-list">' + attentionHtml + '</div><div class="divider"></div><div class="tiny soft">报告仅展示聚合指标与画像分层，不包含员工姓名、对象 ID 或页面内容。当前为 G0/P0/P1 只读业务宏试点，以 目标系统 页面只读查询实现；历史基线仅作对照。</div></section>' +
    '</div>';
}

function renderAdvanced() {
  const catalog = state.catalog;
  if (!catalog) return "";
  const eligible = eligibleCount();
  const preset = getIntensity(state.intensity) || catalog.intensities[0];
  const batches = catalog.macros?.batches || [];
  const enabled = batches.find((batch) => batch.status === "enabled");
  const planned = batches.filter((batch) => !enabled || batch.id !== enabled.id);
  const macroLine = (macro) => '<div class="macro-line"><span class="macro-name">' + esc(macro.title) + '</span><span class="mono soft">' + esc(macro.method || macro.id) + '</span></div>';
  const enabledList = enabled ? enabled.macros.map((macro) => '<div class="macro-probe"><span class="macro-name">' + esc(macro.id) + ' ' + esc(macro.title) + '</span><span class="tiny soft">' + esc(macro.method || "") + '</span></div>').join("") : "";
  const plannedHtml = planned.map((batch) => {
    const toneKind = batch.status === "blocked" ? "red" : "neutral";
    const statusTextValue = batch.status === "blocked" ? "不加载" : "待后续";
    return '<details class="macro-detail"><summary><span class="batch-summary"><span>' + esc(batch.title) + '</span><span class="tiny soft">' + esc(String(batch.macroCount)) + ' 个 · ' + esc(batch.description) + '</span></span>' + chip(statusTextValue, toneKind) + '</summary></details>';
  }).join("");
  const availability = layerAvailability();
  const quotaMap = currentQuotaMap();
  const quotaSum = ACTIVE_LAYERS.reduce((sum, layer) => sum + Number(quotaMap[layer] || 0), 0);
  const quotaFields = ACTIVE_LAYERS.map((layer) => '<label class="quota-field"><span>' + esc(layer.replace("型", "")) + ' <span class="tiny soft">/' + esc(String(availability[layer] || 0)) + '</span></span><input type="number" data-quota-layer="' + esc(layer) + '" min="0" max="' + esc(String(availability[layer] || 0)) + '" step="1" value="' + esc(String(quotaMap[layer] || 0)) + '" aria-label="' + esc(layer) + '配额"></label>').join("");
  const intensityButtons = catalog.intensities.map((item) => '<button type="button" class="seg-btn' + (item.id === state.intensity ? ' selected' : '') + '" data-action="set-intensity" data-value="' + esc(item.id) + '" aria-pressed="' + (item.id === state.intensity ? 'true' : 'false') + '">' + esc(item.label) + '</button>').join("");
  const range = preset.delayRangeMs || [0, 0];
  const delayPct = Math.min(100, Math.max(5, Math.round((Number(range[0]) || 0) / 3000 * 100)));
  const shortPct = preset.id === "light" ? 45 : preset.id === "standard" ? 71 : 90;
  const targetPct = Math.min(100, Math.round((preset.targetMax || 0) / 42 * 100));
  const policy = state.policy || {};
  const paramRows = [
    ["业务记录编码", "列表首屏只读记录", "自动选取", "只读可用", "green"],
    ["页面路径 / 详情路由", "G0/P0/P1 宏固定路径", "配置内置", "只读可用", "green"],
    ["通用详情", "通过列表页只读进入", "实时读取", "只读可用", "green"],
    ["独立受控对象池", "授权样例 / 参数挖掘", "待后续", "当前不写入", "amber"],
  ].map((row) => '<div class="param-row"><span class="param-name">' + esc(row[0]) + '</span><span>' + esc(row[1]) + '</span><span class="mono">' + esc(row[2]) + '</span><span class="param-state ' + row[4] + '">' + esc(row[3]) + '</span></div>').join("");
  const toggle = (kind, title, desc) => '<div class="toggle-row"><div class="toggle-copy"><div class="toggle-title">' + esc(title) + '</div><div class="tiny soft">' + esc(desc) + '</div></div><span class="toggle' + (kind === "off" ? " off" : "") + '" aria-hidden="true"><span class="toggle-knob"></span></span></div>';
  const toggleButton = (key, title, desc) => '<div class="toggle-row"><div class="toggle-copy"><div class="toggle-title">' + esc(title) + '</div><div class="tiny soft">' + esc(desc) + '</div></div><button type="button" class="toggle' + (policy[key] ? "" : " off") + '" data-action="toggle-policy" data-value="' + esc(key) + '" role="switch" aria-checked="' + (policy[key] ? "true" : "false") + '" aria-label="' + esc(title) + '"><span class="toggle-knob"></span></button></div>';
  const presetRows = state.presets.length ? state.presets.map((item) => {
    const scenario = getScenario(item.scenarioId);
    const summary = (scenario?.title || item.scenarioId) + " · " + esc(String(item.userCount)) + " 人 · " + esc(getIntensity(item.intensity)?.label || item.intensity) + " · seed " + esc(String(item.seed));
    return '<div class="preset-row"><div class="preset-copy"><div class="preset-name">' + esc(item.name) + '</div><div class="tiny soft">' + summary + '</div></div><div class="preset-actions"><button type="button" class="link-btn" data-action="apply-preset" data-value="' + esc(item.id) + '">应用</button><button type="button" class="link-btn danger-link" data-action="delete-preset" data-value="' + esc(item.id) + '" aria-label="删除预设 ' + esc(item.name) + '">删除</button></div></div>';
  }).join("") : '<div class="empty-note">还没有自定义场景。调整人数/配额/强度/种子后点右上角“保存为自定义场景”。</div>';
  return '<div class="page-top"><div class="page-title-block"><div class="eyebrow">' + dot("blue") + '<span>轨迹模拟 / 高级设置</span></div><div class="page-title-row"><h1>高级设置</h1>' + chip("默认折叠", "neutral") + chip("G0 + P0 + P1 只读业务", "blue") + '</div><div class="tiny soft">默认值由画像与场景推导；只有需要固定口径或排查时才打开。当前执行层启用 G0/P0/P1 只读业务宏。</div></div>' +
      '<div class="top-actions"><button type="button" class="secondary-btn" data-action="back-workbench">← 返回工作台</button><button type="button" class="secondary-btn" data-action="save-preset">＋ 保存为自定义场景</button><button type="button" class="primary-btn" data-action="apply-advanced">应用设置并返回</button></div></div>' +
    '<div class="advanced-grid">' +
      '<div class="advanced-left">' +
        '<section class="card adv-card"><div class="card-head"><div class="card-title">动作宏与只读白名单</div><span class="chip blue">' + (enabled ? esc(String(enabled.macroCount)) : "0") + ' 个只读业务宏已启用</span></div>' +
          '<div class="card-sub">当前可执行 G0/P0/P1 只读业务宏 · 只读访问 目标系统 列表/详情与只读页签，不提交/不导出/不修改数据</div><div class="macro-probes scroll-box">' + enabledList + '</div>' +
          '<div class="divider"></div><div class="sub-title">后续业务宏批次</div>' + plannedHtml + '</section>' +
        '<section class="card adv-card param-card"><div class="card-head"><div class="card-title">参数槽与安全对象池</div>' + chip("缺参不自作主张", "amber") + '</div>' +
          '<div class="flow-chips">' + chip("① 已批准对象池", "blue") + '<span class="arrow">→</span>' + chip("② 历史参数挖掘", "blue") + '<span class="arrow">→</span>' + chip("③ 只读搜索回退", "neutral") + '<span class="arrow">→</span>' + chip("缺参 → 暂停该账号", "amber") + '</div>' +
          '<div class="param-table"><div class="param-row param-head"><span>参数槽</span><span>优先来源</span><span>可用</span><span>状态</span></div>' + paramRows + '</div>' +
          '<div class="tiny soft">当前宏从已加载的 目标系统 只读列表/详情页自动选取首条可读记录或读取首屏列表，不在主界面逐条填写 ID，也不随机写入；独立受控对象池仍待后续阶段。</div></section>' +
        '<section class="card adv-card"><div class="card-head"><div class="card-title">自定义场景预设</div><span class="chip neutral">' + esc(String(state.presets.length)) + ' 个</span></div>' +
          '<div class="preset-list">' + presetRows + '</div>' +
          '<div class="tiny soft">预设保存场景、强度、模拟人数、配额与 seed；应用后可在工作台继续调整或用“再次运行”复跑。仅保存在本机 SQLite。</div></section>' +
      '</div>' +
      '<div class="advanced-right">' +
        '<section class="card adv-card"><div class="card-head"><div class="card-title">节律、并发与模拟用户</div>' + chip(preset.label + "档", "blue") + '</div>' +
          '<div class="form-block"><div class="form-row"><div class="form-label-row"><span class="strip-title">模拟用户数</span>' + chip("分层抽样", "blue") + '</div><div class="count-row"><button type="button" class="step-btn" data-action="count-dec" aria-label="减少模拟用户数">−</button><label class="count-box"><input id="advanced-count-input" type="number" min="1" max="' + eligible + '" step="1" value="' + esc(String(state.userCount)) + '" aria-label="模拟用户数（人）"><span>人</span></label><button type="button" class="step-btn" data-action="count-inc" aria-label="增加模拟用户数">+</button><span class="count-max">/ ' + fmtCount(eligible) + ' 可模拟</span></div></div>' +
            '<div class="tiny soft">不会一次性模拟全部账号；按画像分层无放回抽样。当前选择 ' + esc(String(state.userCount)) + ' 人。</div>' +
            '<div class="form-row"><span class="strip-title">分层配额' + (state.quotaOverrides ? " · 自定义" : " · 自动") + '</span><button type="button" class="link-btn" data-action="reset-quotas">↺ 使用自动配额</button></div>' +
            '<div class="quota-edit-grid">' + quotaFields + '</div>' +
            '<div class="tiny ' + (quotaSum === state.userCount ? 'soft' : 'amber-text') + '">配额合计 ' + esc(String(quotaSum)) + ' / ' + esc(String(state.userCount)) + (quotaSum === state.userCount ? "" : "（必须相等才能应用/启动）") + '</div></div>' +
          '<div class="divider"></div>' +
          '<div class="form-block"><div class="strip-title">强度档</div><div class="segmented" role="group" aria-label="强度档">' + intensityButtons + '</div><div class="tiny soft">' + esc(preset.description) + '</div></div>' +
          '<div class="divider"></div>' +
          '<div class="form-block"><div class="form-row"><label class="strip-title" for="advanced-seed-input">随机种子</label><button type="button" class="link-btn" data-action="resample">↻ 重新抽样</button></div><input id="advanced-seed-input" class="seed-input" type="number" min="0" max="2147483647" step="1" value="' + esc(String(state.seed)) + '" aria-label="随机种子"><div class="tiny soft">相同场景、人数、配额、强度与种子可复现同一节律计划。</div></div>' +
          '<div class="divider"></div>' +
          '<div class="slider-list">' +
            '<div class="slider-item"><div class="slider-head"><span>段内间隔范围</span><span class="strong">' + esc(formatMs(range[0])) + '–' + esc(formatMs(range[1])) + '</span></div><div class="track"><div class="fill" style="width:' + delayPct + '%"></div></div></div>' +
            '<div class="slider-item"><div class="slider-head"><span>短间隔占比（≤5 秒）</span><span class="strong">' + shortPct + '%</span></div><div class="track"><div class="fill" style="width:' + shortPct + '%"></div></div></div>' +
            '<div class="slider-item"><div class="slider-head"><span>目标并发带上限</span><span class="strong">' + esc(String(preset.targetMax)) + ' 人</span></div><div class="track"><div class="fill" style="width:' + targetPct + '%"></div></div></div>' +
          '</div>' +
          '<div class="tiny soft">轨迹模板：重复 N 次 / A/B 交替 / 列表→详情→返回 / 顺次轮转 + 阅读停顿；按 seed 为每个账号选择，写入执行步骤。</div>' +
          '<div class="capacity-note"><span class="note-icon">!</span><div><div class="capacity-title">真实目标系统 容量待实测 · 当前并发槽 ' + esc(String(catalog.limits.maxBrowsers)) + '</div><div class="tiny capacity-text">目标并发带 ' + esc(String(preset.targetMin)) + '–' + esc(String(preset.targetMax)) + ' 人；实际同时活跃受并发槽限制。真实目标系统 页面可承载会话数尚未标定；5 分钟滚动峰值按实际运行窗口计算。</div></div></div></section>' +
        '<section class="card adv-card exception-card-full"><div class="card-head"><div class="card-title">异常处理、重试与熔断</div>' + chip("策略已生效", "amber") + '</div>' +
          toggle("on", "验证码 / MFA / 登录验证提示", "错误信息命中验证提示时自动全局暂停，等待人工确认，不盲目重试") +
          toggle("on", "非只读请求硬拦截", "当前仅登记 G0/P0/P1 只读业务宏；写 / 导出 / 副作用没有执行绑定") +
          toggleButton("autoRetry", "瞬时错误自动重试（仅只读宏）", "仅 timeout / 网络 / 限流等瞬时错误重试，最多 " + String(policy.maxRetries) + " 次，退避 1→2→4 秒；手动挑战/定位失败不重试") +
          toggleButton("circuitBreaker", "连续失败熔断", "同一宏连续失败 " + String(policy.circuitThreshold) + " 次后，本次模拟后续步骤停用该宏并计入报告") +
          '<div class="policy-grid">' +
            '<label class="policy-field"><span>最大重试次数</span><input id="policy-max-retries" type="number" min="0" max="5" step="1" value="' + esc(String(policy.maxRetries)) + '"></label>' +
            '<label class="policy-field"><span>熔断阈值</span><input id="policy-circuit-threshold" type="number" min="1" max="10" step="1" value="' + esc(String(policy.circuitThreshold)) + '"></label>' +
            '<label class="policy-field"><span>阅读停顿概率 %</span><input id="policy-read-pause-prob" type="number" min="0" max="60" step="1" value="' + esc(String(Math.round(Number(policy.readPauseProbability || 0) * 100))) + '"></label>' +
          '</div>' +
          '<div class="divider"></div><div class="tiny soft">设置点击“应用设置并返回”后保存到本机 SQLite 并仅影响下次启动；运行中的配置不会热更新。P2 长尾、独立对象池、容量实测与写入仍待后续阶段。</div></section>' +
      '</div></div>';
}

function settingsSnapshot() {
  return JSON.stringify({
    scenarioId: state.scenarioId, intensity: state.intensity, userCount: state.userCount, seed: state.seed,
    policy: state.policy, quotaOverrides: state.quotaOverrides,
  });
}
function isAdvancedDirty() {
  return state.view === "advanced" && !!state.advancedBaseline && settingsSnapshot() !== state.advancedBaseline;
}
function restoreAdvancedBaseline() {
  if (!state.advancedBaseline) return;
  try {
    const base = JSON.parse(state.advancedBaseline);
    state.scenarioId = base.scenarioId; state.intensity = base.intensity; state.userCount = base.userCount; state.seed = base.seed;
    state.policy = { ...state.policy, ...(base.policy || {}) }; state.quotaOverrides = base.quotaOverrides || null;
    savePrefs();
  } catch (error) { /* keep current state if baseline is unavailable */ }
}
function renderLeavePromptModal() {
  if (!state.leavePrompt) return "";
  return '<div class="modal-backdrop" data-modal="leave" role="dialog" aria-modal="true" aria-labelledby="leave-title"><div class="modal-card confirm-card">' +
    '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon">!</span><div><div class="modal-eyebrow">离开高级设置前确认</div><div class="modal-title" id="leave-title">放弃未应用的更改？</div><div class="tiny soft">输入与开关改动尚未保存到设置；离开后这些修改不会生效。</div></div></div>' + chip("未保存", "amber") + '</div>' +
    '<div class="modal-detail-box"><div class="detail-row"><span class="detail-key">保留更改</span><span class="detail-val">点“继续编辑”回到高级设置，再点“应用设置并返回”。</span></div>' +
    '<div class="detail-row"><span class="detail-key">放弃更改</span><span class="detail-val">保持上一次已应用的设置，离开当前页面；不会影响正在运行的任务。</span></div></div>' +
    '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="cancel-leave" data-autofocus>← 继续编辑</button><button type="button" class="danger-btn modal-btn" data-action="confirm-leave">放弃并离开</button></div></div></div>';
}
function renderExceptionModal() {
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.status !== "paused" || snapshot.pauseKind !== "manual_challenge") return "";
  const metrics = snapshot.metrics;
  const waiting = metrics.waitingManualUsers || 1;
  const others = Math.max(0, metrics.selectedUsers - waiting);
  return '<div class="modal-backdrop" data-modal="exception" role="dialog" aria-modal="true" aria-labelledby="exception-title"><div class="modal-card" tabindex="-1" data-autofocus>'+
    '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon">!</span><div><div class="modal-eyebrow">模拟已自动暂停 · 需要你确认</div><div class="modal-title" id="exception-title">检测到验证码 / MFA / 登录验证提示</div><div class="tiny soft">系统没有继续点击，也没有切换账号。</div></div></div>' + chip("全局暂停", "amber") + '</div>' +
    '<div class="modal-detail-box"><div class="detail-row"><span class="detail-key">触发原因</span><span class="detail-val">' + esc(snapshot.pauseMessage || "当前页面或返回信息出现验证提示，需要真人完成验证。") + '</span></div>' +
      '<div class="detail-row"><span class="detail-key">当前影响</span><span class="detail-val">本次模拟 ' + esc(String(metrics.selectedUsers)) + ' 人 · ' + waiting + ' 个账号等待人工确认 · 其余 ' + others + ' 个账号按全局暂停等待。</span></div>' +
      '<div class="detail-row"><span class="detail-key">已停止的操作</span><span class="detail-val">暂停后未再发起新动作；仅执行只读业务宏，未提交表单、未导出、未下发。</span></div></div>' +
    '<div class="modal-steps"><div class="sub-title">接下来可以怎么做</div>' +
      '<div class="step-row"><span class="step-num">1</span><span>在浏览器中手动完成验证后，选择“我已完成验证，继续”。</span></div>' +
      '<div class="step-row"><span class="step-num">2</span><span>不想继续这个账号：跳过它，其余已选用户继续按节律运行。</span></div>' +
      '<div class="step-row"><span class="step-num">3</span><span>任何时候都可以“全部停止”：终止本次模拟，保留已经产生的真实只读日志。</span></div></div>' +
    '<div class="modal-actions"><button type="button" class="danger-btn modal-btn" data-action="stop" ' + (state.busy ? 'disabled' : '') + '>■ 全部停止</button><div class="modal-right-actions"><button type="button" class="secondary-btn modal-btn" data-action="skip-blocked" ' + (state.busy ? 'disabled' : '') + '>跳过此账号并继续</button><button type="button" class="primary-btn modal-btn" data-action="resume-confirm" ' + (state.busy ? 'disabled' : '') + '>我已完成验证 · 继续</button></div></div>' +
    '<div class="divider"></div><div class="modal-foot">' + dot("green") + '<span class="tiny soft">只读护栏保持启用 · 不会自动重试验证码 / MFA / 登录失效</span><span class="tiny soft">账号：已选样本中的等待账号（不在界面披露姓名）</span></div></div></div>';
}

function renderRunConfirmModal() {
  const request = state.runConfirm;
  if (!request) return "";
  const scenario = getScenario(request.scenarioId);
  const isWrite = scenario?.requiresWrite === true;
  const preset = getIntensity(request.intensity);
  const quotas = ACTIVE_LAYERS.filter((layer) => Number(request.quotas?.[layer] || 0) > 0).map((layer) => layer.replace("型", "") + " " + request.quotas[layer]).join(" · ");
  return '<div class="modal-backdrop" data-modal="run-confirm" role="dialog" aria-modal="true" aria-labelledby="run-confirm-title"><div class="modal-card confirm-card">' +
    '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon">!</span><div><div class="modal-eyebrow">' + (isWrite ? "隔离写入演练 · 运行前确认" : "全量样本 · 运行前确认") + '</div><div class="modal-title" id="run-confirm-title">' + (isWrite ? "确认执行本机合成对象写入演练？" : "确认模拟全部可模拟账号？") + '</div><div class="tiny soft">' + (isWrite ? "仅在本地 /write-lab 合成对象上执行新增/修改/修订/检出检入/删除并回读；不连接真实目标系统 或下游，不操作真实业务数据。" : "全量不是默认小样本，会覆盖所有可模拟账号；不会启动无画像或未授权账号。") + '</div></div></div>' + chip(isWrite ? "隔离" : "全量", "amber") + '</div>' +
    '<div class="modal-detail-box"><div class="detail-row"><span class="detail-key">模拟场景</span><span class="detail-val">' + esc(scenario?.title || request.scenarioId) + ' · ' + esc(preset?.label || request.intensity) + ' · seed ' + esc(String(request.seed)) + '</span></div>' +
    '<div class="detail-row"><span class="detail-key">账号范围</span><span class="detail-val">全部 ' + fmtCount(eligibleCount()) + ' 个可模拟账号（分层抽样配额合计 ' + fmtCount(request.userCount) + '）</span></div>' +
    '<div class="detail-row"><span class="detail-key">分层配额</span><span class="detail-val">' + esc(quotas || "按当前自动配额") + '</span></div>' +
    '<div class="detail-row"><span class="detail-key">安全边界</span><span class="detail-val">' + (isWrite ? "仅在本机隔离实验室写合成对象并逐次回读；不连接真实目标系统，不自动重试、不自动 LLM 自愈。" : "仅执行已登记的只读业务宏；不提交、不导出、不写入业务数据；验证码或登录提示会自动暂停。") + '</span></div></div>' +
    '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="cancel-run-confirm" data-autofocus>← 取消，返回修改</button><button type="button" class="primary-btn modal-btn" data-action="confirm-run" ' + (state.busy ? 'disabled' : '') + '>' + (state.busy ? '正在创建…' : (isWrite ? '确认隔离写入演练' : '确认全量只读模拟')) + '</button></div></div></div>';
}
function renderPresetNameModal() {
  if (!state.presetPrompt) return "";
  return '<div class="modal-backdrop" data-modal="preset-name" role="dialog" aria-modal="true" aria-labelledby="preset-name-title"><form class="modal-card confirm-card" data-preset-form>' +
    '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon modal-icon-blue">＋</span><div><div class="modal-eyebrow modal-eyebrow-blue">保存自定义场景</div><div class="modal-title" id="preset-name-title">给这个只读场景起个名字</div><div class="tiny soft">保存场景、强度、人数、配额与随机种子，之后可在高级设置中重新应用。</div></div></div>' + chip("本机保存", "blue") + '</div>' +
    '<label class="preset-name-field" for="preset-name-input"><span class="strip-title">场景名称</span><input id="preset-name-input" type="text" maxlength="60" autocomplete="off" spellcheck="false" value="' + esc(state.presetName) + '" data-autofocus data-select-on-focus="true" aria-describedby="preset-name-hint"><span class="tiny soft" id="preset-name-hint">1–60 个字符 · <span id="preset-name-count">' + (state.presetName || "").length + '</span> / 60</span></label>' +
    '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="cancel-preset">取消</button><button type="submit" class="primary-btn modal-btn" data-action="confirm-preset" ' + (state.presetSaving ? 'disabled' : '') + '>' + (state.presetSaving ? '正在保存…' : '保存自定义场景') + '</button></div></form></div>';
}
function renderModals() { return renderExceptionModal() + renderRunConfirmModal() + renderPresetNameModal() + renderLeavePromptModal() + renderMacroDetailModal() + renderAccountsDrawer(); }

function render() {
  const app = $("#app");
  if (!app) return;
  if (!state.catalog) return;
  const context = captureUiContext();
  let main = "";
  let mainClass = "";
  const page = state.page || "workbench";
  const withSidebar = page === "workbench";
  if (page === "actions") { main = renderActionsPage(); mainClass = "actions-main"; }
  else if (page === "audit") { main = renderAuditPage(); mainClass = "audit-main"; }
  else if (state.view === "running") { main = renderRunning(); mainClass = "running-main"; }
  else if (state.view === "report") { main = renderReport(); mainClass = "report-main"; }
  else if (state.view === "advanced") { main = renderAdvanced(); mainClass = "advanced-main"; }
  else { main = renderWorkbench(); mainClass = "workbench-main"; }
  app.innerHTML = '<div class="app-window">' + renderHeader() +
    '<div class="app-body">' + (withSidebar ? renderSidebar() : '') + '<main class="main ' + mainClass + '" id="main-content" tabindex="-1">' + main + '</main></div></div>' +
    renderModals();
  document.title = page === "actions" ? "动作库 · 用户操作模拟台" : page === "audit" ? "运行审计 · 用户操作模拟台" : "轨迹模拟 · 用户操作模拟台";
  const modal = $(".modal-backdrop");
  const modalOpened = !!modal && context.modal !== (modal.dataset.modal || "modal");
  let focused = false;
  if (state.focusRequest) {
    focused = focusByDescriptor(normalizeFocusRequest(state.focusRequest));
    state.focusRequest = null;
  }
  if (!focused && modalOpened && modal) {
    const preferred = modal.querySelector("[data-autofocus]") || modalFocusable(modal)[0];
    if (preferred instanceof HTMLElement) {
      preferred.focus({ preventScroll: true });
      if (preferred instanceof HTMLInputElement && preferred.dataset.selectOnFocus === "true") preferred.select();
      focused = true;
    }
  }
  if (!focused && context.focus) focused = focusByDescriptor(context.focus);
  window.scrollTo(0, context.windowScroll);
  const mainEl = $(".main"), sidebarEl = $(".sidebar");
  if (mainEl) mainEl.scrollTop = context.mainScroll;
  if (sidebarEl) sidebarEl.scrollTop = context.sidebarScroll;
  const auditTaskList = $("#audit-task-list"); if (auditTaskList) auditTaskList.scrollTop = context.auditTaskScroll || 0;
  const auditDetailPanel = $("#audit-detail-panel"); if (auditDetailPanel) auditDetailPanel.scrollTop = context.auditDetailScroll || 0;
  const accountList = $("#account-list"); if (accountList) accountList.scrollTop = context.accountScroll || 0;
  if (!focused && modalOpened) { const card = modal?.querySelector(".modal-card"); if (card instanceof HTMLElement) card.focus({ preventScroll: true }); }
  else if (!focused && state.busy) { const fallback = $("#main-content"); if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true }); }
}

function clampUserCount(next) {
  const eligible = eligibleCount();
  if (eligible <= 0) return 0;
  const value = Number(next);
  if (!Number.isFinite(value)) return state.userCount;
  return Math.min(eligible, Math.max(1, Math.trunc(value)));
}

function setCount(delta) {
  const next = clampUserCount(Number(state.userCount || 0) + delta);
  if (next === state.userCount || eligibleCount() <= 0) return;
  state.userCount = next;
  state.quotaOverrides = null;
  render();
}
function setIntensity(id) {
  if (!getIntensity(id)) return;
  state.intensity = id;
  render();
}
function openReportFor(id) {
  if (!id) return;
  api("/api/sim/runs/" + encodeURIComponent(id)).then((snapshot) => {
    state.snapshot = snapshot; state.activeRunId = snapshot.id; state.view = "report"; state.exportOpen = false; state.focusRequest = "[data-action='back-workbench']"; render();
  }).catch((error) => showToast(error.message, "error"));
}

async function applyAdvanced() {
  const seedInput = $("#advanced-seed-input");
  const countInput = $("#advanced-count-input");
  if (countInput) {
    const count = Number(countInput.value);
    if (!Number.isInteger(count) || count < 1 || count > eligibleCount()) { showToast("模拟用户数必须在 1–" + eligibleCount() + " 之间", "error"); return; }
    state.userCount = count;
  }
  if (seedInput) {
    const seed = Number(seedInput.value);
    if (!Number.isInteger(seed) || seed < 0 || seed > 2147483647) { showToast("随机种子必须是 0–2147483647 的整数", "error"); return; }
    state.seed = seed;
  }
  const quotaInputs = Array.from(document.querySelectorAll("[data-quota-layer]"));
  if (quotaInputs.length) {
    const availability = layerAvailability();
    const overrides = {};
    let sum = 0;
    for (const layer of ACTIVE_LAYERS) {
      const input = quotaInputs.find((item) => item.dataset.quotaLayer === layer);
      const value = input ? Number(input.value) : 0;
      if (!Number.isInteger(value) || value < 0 || value > Number(availability[layer] || 0)) { showToast(layer + " 配额必须是 0–" + availability[layer] + " 的整数", "error"); return; }
      overrides[layer] = value; sum += value;
    }
    if (sum !== state.userCount) { showToast("各画像层配额合计必须等于模拟用户数 " + state.userCount, "error"); return; }
    state.quotaOverrides = overrides;
  }
  const nextPolicy = { ...state.policy };
  const retryInput = $("#policy-max-retries");
  const circuitInput = $("#policy-circuit-threshold");
  const pauseInput = $("#policy-read-pause-prob");
  if (retryInput) { const v = Number(retryInput.value); if (!Number.isInteger(v) || v < 0 || v > 5) { showToast("最大重试次数必须是 0–5 的整数", "error"); return; } nextPolicy.maxRetries = v; }
  if (circuitInput) { const v = Number(circuitInput.value); if (!Number.isInteger(v) || v < 1 || v > 10) { showToast("熔断阈值必须是 1–10 的整数", "error"); return; } nextPolicy.circuitThreshold = v; }
  if (pauseInput) { const v = Number(pauseInput.value); if (!Number.isInteger(v) || v < 0 || v > 60) { showToast("阅读停顿概率必须是 0–60 的整数（%）", "error"); return; } nextPolicy.readPauseProbability = v / 100; }
  try {
    const result = await api("/api/sim/settings", { method: "PUT", body: JSON.stringify({ policy: nextPolicy }) });
    state.policy = { ...state.policy, ...result.policy };
  } catch (error) { showToast(error.message || String(error), "error"); return; }
  state.advancedBaseline = settingsSnapshot(); state.leavePrompt = null;
  savePrefs(); state.view = "workbench"; state.focusRequest = "[data-action='start-run']"; render(); showToast("设置已保存并应用到下次启动", "ok");
}
async function savePresetAction() {
  if (state.quotaOverrides && computeQuotas().reduce((sum, row) => sum + row.quota, 0) !== state.userCount) { showToast("分层配额合计必须等于模拟用户数，无法保存预设", "error"); return; }
  state.presetPrompt = true; state.presetName = "我的只读场景"; state.presetSaving = false;
  state.modalReturnFocus = describeFocus(document.activeElement);
  render();
}
function closePresetPrompt() {
  if (state.presetSaving) return;
  state.presetPrompt = false; state.presetName = "";
  state.focusRequest = state.modalReturnFocus || "[data-action='save-preset']";
  state.modalReturnFocus = null;
  render();
}
async function confirmSavePreset() {
  if (!state.presetPrompt || state.presetSaving) return;
  const name = String(state.presetName || "").trim();
  if (!name) { showToast("预设名称不能为空", "error"); const input = $("#preset-name-input"); if (input) input.focus(); return; }
  if (name.length > 60) { showToast("预设名称不能超过 60 个字符", "error"); return; }
  state.presetSaving = true; render();
  try {
    const result = await api("/api/sim/presets", { method: "POST", body: JSON.stringify({
      name, scenarioId: state.scenarioId, intensity: state.intensity,
      userCount: state.userCount, seed: state.seed, quotas: currentQuotaMap(),
    }) });
    state.presets = result.presets || []; if (state.catalog) state.catalog.presets = state.presets;
    state.presetSaving = false; state.presetPrompt = false; state.modalReturnFocus = null; state.presetName = "";
    state.focusRequest = "[data-action='save-preset']";
    render(); showToast("已保存自定义场景：" + result.preset.name, "ok");
  } catch (error) {
    state.presetSaving = false; showToast(error.message || String(error), "error"); render();
  }
}
async function applyPresetAction(id) {
  const preset = state.presets.find((item) => item.id === id);
  if (!preset) return;
  const scenario = getScenario(preset.scenarioId);
  if (!scenario || !scenario.ready) { showToast("预设对应场景不可用", "error"); return; }
  state.scenarioId = preset.scenarioId; state.intensity = preset.intensity;
  state.userCount = preset.userCount; state.seed = preset.seed;
  const quotas = preset.quotas || {};
  const sum = ACTIVE_LAYERS.reduce((acc, layer) => acc + Number(quotas[layer] || 0), 0);
  state.quotaOverrides = sum === state.userCount && sum > 0 ? Object.fromEntries(ACTIVE_LAYERS.map((layer) => [layer, Number(quotas[layer] || 0)])) : null;
  savePrefs(); state.view = "workbench"; state.focusRequest = "[data-action='start-run']"; render(); showToast("已应用预设：" + preset.name, "ok");
}
async function deletePresetAction(id) {
  try {
    const result = await api("/api/sim/presets/" + encodeURIComponent(id), { method: "DELETE" });
    state.presets = result.presets || []; if (state.catalog) state.catalog.presets = state.presets;
    render(); showToast("已删除预设", "ok");
  } catch (error) { showToast(error.message || String(error), "error"); }
}

function scenarioFocus(id) { return { selector: '[data-action="select-scenario"][data-value="' + cssEscape(id) + '"]', index: 0 }; }
function selectScenario(scenarioId, options = {}) {
  const scenario = getScenario(scenarioId);
  if (!scenario) return false;
  if (!scenario.ready) { if (options.announce) showToast(scenario.unavailableReason || "该场景暂不可启动", "error"); return false; }
  state.scenarioId = scenario.id; state.intensity = scenario.defaultIntensity;
  state.userCount = Math.min(scenario.recommendedUsers || 1, Math.max(1, eligibleCount()));
  state.quotaOverrides = null;
  if (options.focus) state.focusRequest = scenarioFocus(scenario.id);
  render();
  return true;
}


/* ---------- 动作库：只读业务宏目录 ---------- */

function enabledBusinessMacros() {
  return (state.catalog?.macros?.enabled || []).filter((item) => item && typeof item === "object" && item.id);
}
function macroBatchKind(batch) { return batch === "G0" ? "blue" : batch === "P0" ? "teal" : batch === "P1" ? "amber" : batch === "P2" ? "purple" : "neutral"; }
function macroLicenseChips(macro) {
  const tags = Array.isArray(macro.licenseTags) ? macro.licenseTags.filter((tag) => typeof tag === "string" && tag) : [];
  if (tags.length) return tags.map((tag) => chip(tag, "teal")).join("");
  if (macro.licenseTagStatus === "模块 A 许可") return chip("模块 A 许可", "neutral");
  if (macro.licenseTagStatus === "未标记") return chip("未标记许可", "neutral");
  return "";
}
function macroScenarios(macroId) {
  return (state.catalog?.scenarios || []).filter((item) => (item.macroIds || []).includes(macroId));
}
function filteredBusinessMacros() {
  const filters = state.actionFilters;
  const scenario = (state.catalog?.scenarios || []).find((item) => item.id === filters.scenario) || null;
  const query = filters.query.trim().toLowerCase();
  return enabledBusinessMacros().filter((macro) => {
    if (scenario && !(scenario.macroIds || []).includes(macro.id)) return false;
    if (filters.batch !== "all" && macro.batch !== filters.batch) return false;
    if (query) {
      const haystack = [macro.id, macro.title, macro.description, macro.method, macro.batch, macro.licenseTagStatus || "", ...(Array.isArray(macro.licenseTags) ? macro.licenseTags : [])].join(" ").toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}
function macroResultText(list) {
  const filters = state.actionFilters;
  const scenario = (state.catalog?.scenarios || []).find((item) => item.id === filters.scenario);
  return (scenario ? scenario.title : "全部") + " · " + list.length + " 个业务宏";
}
function renderMacroResultsHtml(list) {
  if (!list.length) {
    return '<div class="macro-empty"><div class="macro-empty-title">没有匹配的业务宏</div><div class="tiny soft">调整搜索词、批次或场景筛选后再试；动作库只展示已启用的只读业务宏。</div><button type="button" class="secondary-btn small-btn" data-action="clear-action-filters">清除筛选</button></div>';
  }
  return '<div class="macro-grid">' + list.map((macro) => {
    const scenarios = macroScenarios(macro.id).map((item) => item.title).join(" · ");
    const description = String(macro.description || "").replace(/\s+/g, " ");
    return '<button type="button" class="macro-card" data-action="open-macro" data-value="' + esc(macro.id) + '" aria-haspopup="dialog">' +
      '<div class="macro-card-top"><div class="chips">' + chip(macro.id, "neutral") + chip(macro.batch || "—", macroBatchKind(macro.batch)) + chip("只读", "green") + macroLicenseChips(macro) + '</div><span class="macro-card-arrow" aria-hidden="true">›</span></div>' +
      '<div class="macro-card-title">' + esc(macro.title || macro.id) + '</div>' +
      '<div class="macro-card-desc">' + esc(description) + '</div>' +
      '<div class="macro-card-foot"><span class="macro-method">' + esc(macro.method || "—") + '</span><span class="macro-scene-names">' + esc(scenarios) + '</span></div>' +
      '</button>';
  }).join("") + '</div>';
}
function updateMacroResults() {
  const list = filteredBusinessMacros();
  const meta = $("#macro-result-meta");
  if (meta) meta.textContent = macroResultText(list);
  const clear = $("#macro-clear-filters");
  if (clear instanceof HTMLElement) {
    const f = state.actionFilters;
    clear.hidden = !(f.scenario || f.query.trim() || f.batch !== "all");
  }
  const results = $("#macro-results");
  if (results) results.innerHTML = renderMacroResultsHtml(list);
}
function renderActionsPage() {
  const scenarios = (state.catalog?.scenarios || []).slice(0, 3);
  const filters = state.actionFilters;
  if (filters.scenario && !scenarios.some((item) => item.id === filters.scenario)) filters.scenario = "";
  const macros = enabledBusinessMacros();
  if (filters.selectedId && !macros.some((item) => item.id === filters.selectedId)) filters.selectedId = "";
  const filtered = filteredBusinessMacros();
  const batchCounts = { G0: 0, P0: 0, P1: 0, P2: 0 };
  macros.forEach((macro) => { if (Object.prototype.hasOwnProperty.call(batchCounts, macro.batch)) batchCounts[macro.batch] += 1; });
  const scenarioCards = scenarios.map((scenario, index) => {
    const selected = filters.scenario === scenario.id;
    const count = Number(scenario.macroCount || (scenario.macroIds || []).length || 0);
    const highlights = (scenario.highlights || []).slice(0, 2).join(" · ");
    return '<button type="button" class="macro-scenario-card' + (selected ? " selected" : "") + '" data-action="filter-action-scenario" data-value="' + esc(scenario.id) + '" aria-pressed="' + (selected ? "true" : "false") + '">' +
      '<div class="macro-scenario-top"><div class="scenario-meta"><span class="chip neutral">' + String(index + 1).padStart(2, "0") + '</span>' + (scenario.tag ? '<span class="macro-scenario-tag">' + esc(scenario.tag) + '</span>' : '') + '</div><span class="select-mark' + (selected ? " selected" : "") + '" aria-hidden="true">' + (selected ? "✓" : "") + '</span></div>' +
      '<div class="macro-scenario-title">' + esc(scenario.title || scenario.id) + '</div>' +
      '<div class="macro-scenario-desc">' + esc(scenario.description || "") + '</div>' +
      '<div class="macro-scenario-foot">' + chip(count + " 个只读业务宏", "blue") + (highlights ? '<span class="macro-scenario-highlights">' + esc(highlights) + '</span>' : '') + '</div>' +
      '</button>';
  }).join("");
  const batchLabels = [["all", "全部"], ["G0", "G0"], ["P0", "P0"], ["P1", "P1"], ["P2", "P2"]];
  const batchButtons = batchLabels.map(([id, label]) => {
    const selected = filters.batch === id;
    const count = id === "all" ? macros.length : batchCounts[id] || 0;
    return '<button type="button" class="filter-pill' + (selected ? " active" : "") + '" data-action="filter-action-batch" data-value="' + id + '" aria-pressed="' + (selected ? "true" : "false") + '">' + esc(label) + ' <span class="filter-pill-count">' + count + '</span></button>';
  }).join("");
  const hasFilters = !!(filters.scenario || filters.query.trim() || filters.batch !== "all");
  return '<div class="actions-page">' +
    '<section class="actions-intro-row">' +
      '<div class="actions-intro-copy"><div class="eyebrow">' + dot("blue") + '<span>动作库 · 只读业务宏目录</span></div>' +
        '<h1 class="actions-title">看看系统会模拟哪些操作。</h1>' +
        '<p class="actions-sub">' + macros.length + ' 个只读业务宏按轨迹场景组织；仅查看业务含义，不在此页运行或修改数据。</p></div>' +
      '<div class="actions-summary"><div class="actions-summary-top"><span class="actions-summary-num">' + macros.length + '</span><span class="actions-summary-label">个已启用只读业务宏</span></div><div class="actions-summary-chips">' + chip("G0 · " + batchCounts.G0, "blue") + chip("P0 · " + batchCounts.P0, "teal") + chip("P1 · " + batchCounts.P1, "amber") + chip("P2 · " + batchCounts.P2, "purple") + '</div></div>' +
    '</section>' +
    '<section class="macro-scenario-grid" aria-label="按场景筛选业务宏">' + scenarioCards + '</section>' +
    '<section class="macro-directory-bar" aria-label="业务宏筛选">' +
      '<label class="macro-search-box" for="macro-search-input"><input id="macro-search-input" type="search" placeholder="搜索业务宏名称、编号或方法名" autocomplete="off" spellcheck="false" value="' + esc(filters.query) + '" aria-label="搜索业务宏名称、编号或方法名"></label>' +
      '<div class="macro-batch-filter" role="group" aria-label="按批次筛选">' + batchButtons + '</div>' +
      '<div class="macro-result-wrap"><span class="macro-result-meta" id="macro-result-meta">' + esc(macroResultText(filtered)) + '</span><button type="button" class="link-btn" id="macro-clear-filters" data-action="clear-action-filters"' + (hasFilters ? '' : ' hidden') + '>清除筛选</button></div>' +
    '</section>' +
    '<section id="macro-results" aria-live="polite">' + renderMacroResultsHtml(filtered) + '</section>' +
    '<div class="actions-foot"><span>仅展示只读业务宏，不在此页运行或修改数据。</span><span>全部 ' + macros.length + ' 个已启用业务宏 · G0 ' + batchCounts.G0 + ' / P0 ' + batchCounts.P0 + ' / P1 ' + batchCounts.P1 + ' / P2 ' + batchCounts.P2 + '</span></div>' +
    '</div>';
}
function renderMacroDetailModal() {
  if (state.page !== "actions") return "";
  const macro = enabledBusinessMacros().find((item) => item.id === state.actionFilters.selectedId);
  if (!macro) return "";
  const scenarios = macroScenarios(macro.id);
  const scenarioNames = scenarios.map((item) => item.title);
  return '<div class="modal-backdrop drawer-backdrop" data-modal="macro-detail" role="dialog" aria-modal="true" aria-labelledby="macro-detail-title">' +
    '<aside class="drawer-panel macro-detail-drawer">' +
      '<div class="drawer-head"><div class="drawer-kicker">动作库 · 业务宏详情</div>' +
        '<div class="drawer-head-row"><div class="chips">' + chip(macro.id, "neutral") + chip(macro.batch || "—", macroBatchKind(macro.batch)) + chip("只读", "green") + macroLicenseChips(macro) + '</div><button type="button" class="drawer-close" data-action="close-macro" data-autofocus aria-label="关闭业务宏详情">×</button></div>' +
        '<h2 class="drawer-title" id="macro-detail-title">' + esc(macro.title || macro.id) + '</h2></div>' +
      '<div class="drawer-body">' +
        '<div class="macro-detail-desc"><div class="macro-detail-label">业务说明</div><p>' + esc(macro.description || "暂无业务说明") + '</p></div>' +
        '<div class="macro-detail-meta"><div class="macro-meta-row"><span class="macro-meta-key">业务编号</span><span class="macro-meta-val mono">' + esc(macro.id) + '</span></div>' +
          '<div class="macro-meta-row"><span class="macro-meta-key">所属批次</span><span class="macro-meta-val">' + esc(macro.batch || "—") + '</span></div>' +
          '<div class="macro-meta-row"><span class="macro-meta-key">只读方法</span><span class="macro-meta-val mono">' + esc(macro.method || "—") + '</span></div>' +
          '<div class="macro-meta-row"><span class="macro-meta-key">许可标记</span><span class="macro-meta-val"><span class="chips">' + (macroLicenseChips(macro) || chip("未匹配", "neutral")) + '</span></span></div>' +
          '<div class="macro-meta-row"><span class="macro-meta-key">所属场景</span><span class="macro-meta-val"><span class="chips">' + (scenarioNames.length ? scenarioNames.map((name) => chip(name, "blue")).join("") : chip("未分配场景", "neutral")) + '</span></span></div></div>' +
        '<div class="macro-detail-note">本页只展示业务宏含义，不在此处执行。如需运行，请回到轨迹模拟工作台选择场景并启动。</div>' +
      '</div>' +
      '<div class="drawer-foot"><button type="button" class="secondary-btn drawer-wide-btn" data-action="close-macro">关闭</button></div>' +
    '</aside></div>';
}
async function loadActionsPage() {
  renderLoading(); stopPolling(); stopAuditPolling(); state.error = "";
  try {
    state.catalog = await api("/api/sim/catalog");
    hydrateDefaults();
    state.actionFilters.selectedId = "";
    render();
  } catch (error) {
    state.error = error.message || String(error);
    renderFatal(state.error);
  }
}
function setActionScenario(value) {
  state.actionFilters.scenario = state.actionFilters.scenario === value ? "" : value;
  render();
}
function setActionBatch(value) {
  state.actionFilters.batch = ["all", "G0", "P0", "P1", "P2"].includes(value) ? value : "all";
  render();
}
function clearActionFilters() {
  state.actionFilters.scenario = "";
  state.actionFilters.batch = "all";
  state.actionFilters.query = "";
  state.focusRequest = "#macro-search-input";
  render();
}
function openMacroDetail(id) {
  if (!enabledBusinessMacros().some((item) => item.id === id)) return;
  state.modalReturnFocus = describeFocus(document.activeElement);
  state.actionFilters.selectedId = id;
  render();
}
function closeMacroDetail() {
  const id = state.actionFilters.selectedId;
  state.actionFilters.selectedId = "";
  state.focusRequest = state.modalReturnFocus || (id ? { selector: '[data-action="open-macro"][data-value="' + cssEscape(id) + '"]', index: 0 } : null);
  state.modalReturnFocus = null;
  render();
}


/* ---------- 运行审计：任务 → 参与账号 → 业务步骤 ---------- */

const AUDIT_ACTIVE_STATUSES = ["queued", "running", "paused", "stopping"];
const AUDIT_STATUS_LABELS = { queued: "排队中", running: "运行中", paused: "已暂停", stopping: "停止中", stopped: "已停止", completed: "已完成", failed: "失败" };
const AUDIT_ACCOUNT_STATUS_LABELS = { queued: "排队中", running: "执行中", completed: "已完成", failed: "失败", skipped: "已跳过", stopped: "已停止" };
function auditStatusLabel(status) { return AUDIT_STATUS_LABELS[status] || status || "未知"; }
function formatLogTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const time = date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (date.toDateString() === now.toDateString()) return "今天 " + time;
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }) + " " + time;
}
function auditStatusKind(status) {
  if (status === "completed") return "green";
  if (status === "failed") return "red";
  if (["paused", "stopping", "queued"].includes(status)) return "amber";
  if (status === "running") return "blue";
  return "neutral";
}
function auditAccountStatusLabel(status) { return AUDIT_ACCOUNT_STATUS_LABELS[status] || status || "未知"; }
function auditTaskTitle(task) {
  const scenario = getScenario(task?.scenarioId);
  return scenario?.title || String(task?.title || "").replace(/^\[轨迹模拟\]\s*/, "") || "轨迹模拟";
}
function auditIntensityLabel(task) {
  const intensity = getIntensity(task?.intensity);
  return intensity?.label || task?.intensityLabel || task?.intensity || "—";
}
function auditDurationMs(task) {
  if (Number.isFinite(Number(task?.elapsedMs)) && Number(task.elapsedMs) > 0) return Number(task.elapsedMs);
  const start = Date.parse(task?.startedAt || task?.createdAt || "");
  const end = Date.parse(task?.finishedAt || "");
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : 0;
}
function filteredAuditTasks() {
  const s = state.auditState;
  const now = Date.now();
  return (s.tasks || []).filter((task) => {
    if (s.status === "active" && !["queued", "running", "stopping"].includes(task.status)) return false;
    if (s.status !== "all" && s.status !== "active" && task.status !== s.status) return false;
    if (s.scenarioId !== "all" && task.scenarioId !== s.scenarioId) return false;
    if (s.range !== "all") {
      const days = s.range === "7" ? 7 : 30;
      const created = Date.parse(task.createdAt || "");
      if (!Number.isFinite(created) || created < now - days * 86400000) return false;
    }
    return true;
  }).sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
}
function renderAuditTaskCard(task) {
  const selected = state.auditState.selectedId === task.id;
  const active = AUDIT_ACTIVE_STATUSES.includes(task.status);
  const duration = auditDurationMs(task);
  const meta = fmtCount(task.userCount || 0) + " 人 · " + auditIntensityLabel(task) + (active ? " · 进行中" : duration > 0 ? " · " + formatDuration(duration) : "");
  return '<button type="button" class="audit-task-card' + (selected ? " selected" : "") + '" data-action="select-audit-task" data-value="' + esc(task.id) + '" aria-pressed="' + (selected ? "true" : "false") + '">' +
    '<div class="audit-task-top">' + chip(auditStatusLabel(task.status), auditStatusKind(task.status)) + '<span class="audit-task-when">' + esc(formatWhen(task.createdAt) || "—") + '</span></div>' +
    '<div class="audit-task-title">' + esc(auditTaskTitle(task)) + '</div>' +
    '<div class="audit-task-meta">' + esc(meta) + '</div>' +
    '</button>';
}
function renderAuditAccountRow(account) {
  const s = state.auditState;
  const expanded = s.expandedUserId === account.userId;
  const name = account.displayName || account.userId || "未知账号";
  const initial = Array.from(String(name))[0] || "?";
  const planned = Math.max(Number(account.stepsPlanned || 0), Array.isArray(account.steps) ? account.steps.length : 0);
  const completed = Number(account.stepsCompleted || 0);
  const status = account.status || "queued";
  const kind = status === "completed" ? "green" : status === "failed" ? "red" : ["skipped", "stopped", "paused"].includes(status) ? "amber" : status === "running" ? "blue" : "neutral";
  const duration = Number.isFinite(Number(account.durationMs)) && Number(account.durationMs) > 0 ? formatDuration(Number(account.durationMs)) : (status === "running" ? "进行中" : "—");
  const roleLine = [account.role, account.userId].filter(Boolean).join(" · ");
  const steps = Array.isArray(account.steps) ? account.steps : [];
  let stepsHtml = "";
  if (expanded) {
    const stepRows = steps.length ? steps.map((step, stepPosition) => {
      const when = step.startedAt ? formatLogTime(step.startedAt) : "";
      const metaParts = [];
      if (step.macroId) metaParts.push(step.macroId);
      if (when) metaParts.push(when);
      if (Number.isFinite(Number(step.durationMs))) metaParts.push("耗时 " + formatDuration(Number(step.durationMs)));
      return '<li class="audit-step"><span class="audit-step-num">' + esc(String(stepPosition + 1)) + '</span><div class="audit-step-body">' +
        '<div class="audit-step-head"><span class="audit-step-title">' + esc(step.title || step.macroId || "业务步骤") + '</span>' + chip(stepStatusLabel(step.status), stepChipKind(step.status)) + '</div>' +
        (metaParts.length ? '<div class="audit-step-meta">' + esc(metaParts.join(" · ")) + '</div>' : '') +
        (step.error ? '<div class="audit-step-error">失败原因：' + esc(step.error) + '</div>' : '') +
        '</div></li>';
    }).join("") : '<li class="audit-step-empty">该账号暂无业务步骤记录。</li>';
    stepsHtml = '<div class="audit-account-steps">' + (account.error ? '<div class="audit-account-error">' + esc(account.error) + '</div>' : '') + '<ol class="audit-steps-list">' + stepRows + '</ol></div>';
  }
  return '<div class="audit-account">' +
    '<button type="button" class="audit-account-row' + (expanded ? " expanded" : "") + '" data-action="toggle-audit-account" data-value="' + esc(account.userId) + '" aria-expanded="' + (expanded ? "true" : "false") + '">' +
      '<span class="audit-avatar" aria-hidden="true">' + esc(initial) + '</span>' +
      '<span class="audit-account-copy"><span class="audit-account-name">' + esc(name) + '</span><span class="audit-account-sub">' + esc(roleLine || "未指定角色") + '</span></span>' +
      (account.layer ? '<span class="chip neutral audit-layer-chip">' + esc(account.layer) + '</span>' : '') +
      '<span class="audit-account-progress mono">' + completed + ' / ' + planned + ' 步</span>' +
      '<span class="audit-account-meta">' + chip(auditAccountStatusLabel(status), kind) + '<span class="audit-account-duration">' + esc(duration) + '</span></span>' +
      '<span class="audit-account-chevron" aria-hidden="true">' + (expanded ? "⌃" : "⌄") + '</span>' +
    '</button>' + stepsHtml + '</div>';
}
function renderAuditDetailPanel(selectedTask, visible) {
  const s = state.auditState;
  const hasSelected = selectedTask && visible.some((item) => item.id === s.selectedId);
  if (!hasSelected) {
    return '<div class="audit-empty audit-empty-detail"><span class="audit-empty-icon" aria-hidden="true">▤</span><div class="audit-empty-title">选择一个运行任务</div><div class="tiny soft">从左侧任务列表选择一次轨迹模拟，查看参与账号与业务步骤。</div></div>';
  }
  if (s.detailError) {
    return '<div class="audit-empty audit-empty-detail"><div class="audit-empty-title">无法读取任务详情</div><div class="tiny soft">' + esc(s.detailError) + '</div><button type="button" class="secondary-btn small-btn" data-action="audit-retry-detail">重试</button></div>';
  }
  if (!s.detail || s.detail.task?.id !== s.selectedId) {
    return '<div class="audit-empty audit-empty-detail" role="status"><div class="audit-empty-title">正在读取任务详情…</div><div class="tiny soft">聚合任务账号与业务步骤。</div></div>';
  }
  const task = s.detail.task || {};
  const metrics = s.detail.metrics || {};
  const accounts = Array.isArray(s.detail.accounts) ? s.detail.accounts : [];
  const selected = Number(metrics.selectedUsers ?? task.userCount ?? 0);
  const succeeded = Number(metrics.succeededUsers || 0);
  const failed = Number(metrics.failedUsers || 0);
  const skipped = Number(metrics.skippedUsers || 0);
  const completedSteps = Number(metrics.completedSteps || 0);
  const plannedSteps = Number(metrics.plannedSteps ?? (completedSteps + Number(metrics.failedSteps || 0)));
  const rate = metrics.successRatePct !== undefined ? Number(metrics.successRatePct) : (selected > 0 ? succeeded / selected * 100 : 0);
  const started = formatWhen(task.startedAt || task.createdAt) || "—";
  const ended = task.finishedAt ? formatWhen(task.finishedAt) : "未结束";
  const elapsed = Number(task.elapsedMs) > 0 ? formatDuration(Number(task.elapsedMs)) : "—";
  const metricDefs = [
    ["参与账号", fmtCount(selected), "人", "ink"],
    ["完成账号", fmtCount(succeeded), "人", "green"],
    ["失败 / 跳过", fmtCount(failed) + " / " + fmtCount(skipped), "", failed > 0 ? "red" : "ink"],
    ["业务步骤", fmtCount(completedSteps) + " / " + fmtCount(plannedSteps), "", "ink"],
    ["成功率", (Number.isFinite(rate) ? rate : 0).toFixed(1), "%", failed > 0 ? "red" : "green"],
  ];
  const metricsHtml = metricDefs.map(([label, value, suffix, tone]) => '<div class="audit-metric"><span class="audit-metric-label">' + esc(label) + '</span><span class="audit-metric-value ' + tone + '"><strong>' + esc(value) + '</strong>' + (suffix ? '<span>' + esc(suffix) + '</span>' : '') + '</span></div>').join("");
  const accountsHtml = accounts.length ? accounts.map(renderAuditAccountRow).join("") : '<div class="audit-empty-inline">该任务暂无逐账号记录。</div>';
  return '<div class="audit-detail-head"><div class="audit-detail-title-wrap"><div class="audit-detail-title-row"><h2 class="audit-detail-title">' + esc(task.title || auditTaskTitle(selectedTask)) + '</h2>' + chip(auditIntensityLabel(task), "neutral") + chip(fmtCount(task.userCount || selected) + " 人", "blue") + chip(auditStatusLabel(task.status), auditStatusKind(task.status)) + '</div>' +
      '<div class="audit-detail-sub">开始 ' + esc(started) + ' · 结束 ' + esc(ended) + ' · 耗时 ' + esc(elapsed) + '</div></div>' +
      '<span class="audit-task-id mono">' + esc(task.id || "") + '</span></div>' +
    '<div class="audit-metrics">' + metricsHtml + '</div>' +
    '<div class="audit-accounts-head"><span class="audit-accounts-title">参与账号</span><span class="audit-accounts-hint">点击账号查看其业务步骤</span><span class="chip neutral">' + accounts.length + ' 个账号</span></div>' +
    '<div class="audit-accounts">' + accountsHtml + '</div>';
}
function renderAuditPage() {
  const s = state.auditState;
  const all = s.tasks || [];
  const visible = filteredAuditTasks();
  const activeCount = all.filter((task) => AUDIT_ACTIVE_STATUSES.includes(task.status)).length;
  const selectedTask = visible.find((task) => task.id === s.selectedId) || null;
  const shown = visible.slice(0, s.limit);
  const isFiltered = s.status !== "all" || s.scenarioId !== "all" || s.range !== "all";
  const statusDefs = [["all", "全部状态"], ["active", "进行中"], ["paused", "已暂停"], ["completed", "已完成"], ["stopped", "已停止"], ["failed", "失败"]];
  const statusButtons = statusDefs.map(([id, label]) => '<button type="button" class="filter-pill' + (s.status === id ? " active" : "") + '" data-action="audit-status" data-value="' + id + '" aria-pressed="' + (s.status === id ? "true" : "false") + '">' + esc(label) + '</button>').join("");
  const scenarioOptions = ['<option value="all"' + (s.scenarioId === "all" ? " selected" : "") + '>全部场景</option>'].concat((state.catalog?.scenarios || []).map((scenario) => '<option value="' + esc(scenario.id) + '"' + (s.scenarioId === scenario.id ? " selected" : "") + '>' + esc(scenario.title || scenario.id) + '</option>')).join("");
  const rangeOptions = [["all", "全部时间"], ["30", "近 30 天"], ["7", "近 7 天"]].map(([id, label]) => '<option value="' + id + '"' + (s.range === id ? " selected" : "") + '>' + label + '</option>').join("");
  let listHtml = "";
  if (!all.length) listHtml = '<div class="audit-empty"><div class="audit-empty-title">还没有运行任务</div><div class="tiny soft">在轨迹模拟工作台启动一次只读模拟后，这里会显示任务、账号和业务步骤。</div></div>';
  else if (!visible.length) listHtml = '<div class="audit-empty"><div class="audit-empty-title">没有符合条件的任务</div><div class="tiny soft">调整状态、场景或时间筛选；所有筛选只影响查看，不会修改运行记录。</div><button type="button" class="secondary-btn small-btn" data-action="audit-clear-filters">清除筛选</button></div>';
  else {
    listHtml = shown.map(renderAuditTaskCard).join("") + (visible.length > s.limit ? '<button type="button" class="secondary-btn small-btn audit-load-more" data-action="audit-load-more">加载更多（还有 ' + (visible.length - s.limit) + ' 条）</button>' : "");
  }
  const refreshed = s.refreshedAt ? "最近刷新 " + formatTimeShort(s.refreshedAt) : "数据来自轨迹模拟日志";
  return '<div class="audit-page">' +
    '<section class="audit-header-row"><div class="audit-intro-copy"><div class="eyebrow">' + dot("blue") + '<span>运行审计 · 业务视角</span></div><h1 class="audit-title">谁，在什么时候，模拟了什么，结果怎么样。</h1><p class="audit-sub">只查看轨迹模拟任务；按任务 → 参与账号 → 业务步骤逐层展开，不显示浏览器动作。</p></div>' +
      '<div class="audit-top-right"><div class="audit-count-chips">' + chip("共 " + all.length + " 个任务", "blue") + (activeCount ? chip(activeCount + " 个进行中", "green") : "") + '</div><div class="audit-refresh-row"><span class="audit-refreshed">' + esc(refreshed) + '</span><button type="button" class="secondary-btn small-btn audit-refresh-btn" data-action="audit-refresh">↻ 刷新</button></div></div></section>' +
    '<section class="audit-filter-row" aria-label="运行审计筛选"><div class="audit-status-filter" role="group" aria-label="按状态筛选">' + statusButtons + '</div><div class="audit-selects"><label class="audit-select-wrap"><span class="sr-only">按场景筛选</span><select id="audit-scenario-select" aria-label="按场景筛选">' + scenarioOptions + '</select></label><label class="audit-select-wrap"><span class="sr-only">按时间范围筛选</span><select id="audit-time-select" aria-label="按时间范围筛选">' + rangeOptions + '</select></label>' + (isFiltered ? '<button type="button" class="link-btn" data-action="audit-clear-filters">清除筛选</button>' : '') + '</div></section>' +
    '<div class="audit-body"><section class="audit-panel audit-tasks-panel" aria-label="运行任务列表"><div class="audit-panel-head"><span class="audit-panel-title">运行任务</span><span class="chip neutral">' + visible.length + ' 条</span></div><div class="audit-task-list" id="audit-task-list">' + listHtml + '</div></section>' +
      '<section class="audit-panel audit-detail-panel" id="audit-detail-panel" aria-label="任务详情" tabindex="-1">' + renderAuditDetailPanel(selectedTask, visible) + '</section></div>' +
    '<div class="audit-foot">仅展示轨迹模拟任务的业务审计信息；浏览器动作与底层技术日志不在此页显示。</div>' +
    '</div>';
}
function stopAuditPolling() {
  if (state.auditState.pollTimer) { window.clearTimeout(state.auditState.pollTimer); state.auditState.pollTimer = null; }
}
function syncAuditPolling() {
  if (state.page !== "audit") { stopAuditPolling(); return; }
  const active = (state.auditState.tasks || []).some((task) => AUDIT_ACTIVE_STATUSES.includes(task.status));
  if (!active) { stopAuditPolling(); return; }
  if (!state.auditState.pollTimer) state.auditState.pollTimer = window.setTimeout(auditPollTick, 2000);
}
async function auditPollTick() {
  state.auditState.pollTimer = null;
  if (state.page !== "audit") return;
  try {
    const payload = await api("/api/sim/runs?limit=100");
    if (state.page !== "audit") return;
    state.auditState.tasks = payload.runs || [];
    const visible = filteredAuditTasks();
    if (state.auditState.selectedId && visible.some((task) => task.id === state.auditState.selectedId)) {
      const detail = await api("/api/sim/runs/" + encodeURIComponent(state.auditState.selectedId) + "/audit");
      if (state.page === "audit" && state.auditState.selectedId === detail.task?.id) {
        state.auditState.detail = detail; state.auditState.detailError = ""; state.auditState.refreshedAt = new Date().toISOString();
      }
    }
    render();
  } catch (error) { /* transient polling failures keep the last rendered audit */ }
  syncAuditPolling();
}
async function loadAuditDetail(taskId, options = {}) {
  const s = state.auditState;
  if (!taskId) { s.detail = null; s.detailLoading = false; s.detailError = ""; return; }
  if (!options.silent) { s.detail = null; s.detailLoading = true; s.detailError = ""; }
  try {
    const detail = await api("/api/sim/runs/" + encodeURIComponent(taskId) + "/audit");
    if (s.selectedId === taskId) { s.detail = detail; s.detailLoading = false; s.detailError = ""; s.refreshedAt = new Date().toISOString(); }
  } catch (error) {
    if (s.selectedId === taskId) { s.detailLoading = false; s.detailError = error.message || String(error); }
  }
}
async function refreshAuditData(options = {}) {
  const s = state.auditState;
  const previousId = s.selectedId;
  try {
    const [catalog, payload] = await Promise.all([api("/api/sim/catalog"), api("/api/sim/runs?limit=100")]);
    if (state.page !== "audit") return;
    state.catalog = catalog;
    s.tasks = payload.runs || [];
    s.error = "";
    const visible = filteredAuditTasks();
    const target = options.keepSelection !== false && visible.some((task) => task.id === s.selectedId) ? s.selectedId : (visible[0]?.id || "");
    if (target !== previousId) { s.detail = null; s.expandedUserId = ""; s.detailError = ""; }
    s.selectedId = target;
    if (target) { s.detailLoading = !s.detail || s.detail.task?.id !== target; await loadAuditDetail(target, { silent: true }); }
    else { s.detail = null; s.detailLoading = false; s.detailError = ""; }
    render();
    syncAuditPolling();
    if (options.manual) showToast("运行审计已刷新", "ok");
  } catch (error) {
    if (!options.silent && state.page === "audit") showToast(error.message || String(error), "error");
  }
}
async function applyAuditFilterChange() {
  const s = state.auditState;
  s.limit = 20; s.selectedId = ""; s.expandedUserId = ""; s.detail = null; s.detailLoading = true; s.detailError = "";
  const first = filteredAuditTasks()[0];
  if (first) { s.selectedId = first.id; await loadAuditDetail(first.id, { silent: true }); }
  else s.detailLoading = false;
  if (state.page === "audit") { render(); syncAuditPolling(); }
}
function setAuditStatus(value) {
  if (!["all", "active", "paused", "completed", "stopped", "failed"].includes(value)) return;
  state.auditState.status = value;
  applyAuditFilterChange();
}
function clearAuditFilters() {
  const s = state.auditState;
  s.status = "all"; s.scenarioId = "all"; s.range = "all"; s.limit = 20;
  applyAuditFilterChange();
}
async function selectAuditTask(id) {
  const s = state.auditState;
  if (!id) return;
  if (id === s.selectedId && s.detail && s.detail.task?.id === id) return;
  s.selectedId = id; s.expandedUserId = ""; s.detail = null; s.detailLoading = true; s.detailError = "";
  render();
  await loadAuditDetail(id, { silent: true });
  if (state.page === "audit") { render(); syncAuditPolling(); }
}
function toggleAuditAccount(userId) {
  state.auditState.expandedUserId = state.auditState.expandedUserId === userId ? "" : userId;
  render();
}
function retryAuditDetail() {
  const id = state.auditState.selectedId;
  if (!id) return;
  state.auditState.detailError = ""; state.auditState.detailLoading = true;
  render();
  loadAuditDetail(id, { silent: true }).then(() => { if (state.page === "audit") render(); });
}
async function loadAuditPage() {
  renderLoading(); stopPolling(); stopAuditPolling(); state.error = "";
  try {
    const [catalog, payload] = await Promise.all([api("/api/sim/catalog"), api("/api/sim/runs?limit=100")]);
    state.catalog = catalog; hydrateDefaults();
    const s = state.auditState;
    s.tasks = payload.runs || []; s.error = ""; s.status = "all"; s.scenarioId = "all"; s.range = "all"; s.limit = 20;
    s.selectedId = ""; s.expandedUserId = ""; s.detail = null; s.detailError = ""; s.detailLoading = true; s.refreshedAt = new Date().toISOString();
    const first = filteredAuditTasks()[0];
    if (first) { s.selectedId = first.id; await loadAuditDetail(first.id, { silent: true }); } else s.detailLoading = false;
    render(); syncAuditPolling();
  } catch (error) {
    state.error = error.message || String(error);
    renderFatal(state.error);
  }
}

/* ---------- 账号管理抽屉（工作台侧栏） ---------- */

const ACCOUNT_FILE_EXTENSIONS = [".xlsx", ".xls", ".csv", ".tsv"];
const MAX_ACCOUNT_FILE_BYTES = 5 * 1024 * 1024;
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
  }
  return window.btoa(binary);
}
function renderAccountConfirm() {
  const ui = state.accountsUi;
  const confirm = ui.confirm;
  if (!confirm) return "";
  if (confirm.type === "delete") {
    const busy = ui.deleteBusy;
    return '<div class="account-confirm" role="alertdialog" aria-labelledby="account-confirm-title"><div class="account-confirm-title" id="account-confirm-title">移除账号「' + esc(confirm.displayName || confirm.userId) + '」？</div><div class="tiny soft">历史运行记录不会删除；运行中的账号无法移除。</div><div class="account-confirm-actions"><button type="button" class="secondary-btn small-btn" data-action="cancel-account-confirm"' + (busy ? ' disabled' : '') + '>取消</button><button type="button" class="danger-btn small-btn" data-action="confirm-delete-account"' + (busy ? ' disabled' : '') + '>' + (busy ? '正在移除…' : '确认移除') + '</button></div></div>';
  }
  if (confirm.type === "import") {
    const count = Array.isArray(ui.payload?.accounts) ? ui.payload.accounts.length : 0;
    return '<div class="account-confirm" role="alertdialog" aria-labelledby="account-confirm-title"><div class="account-confirm-title" id="account-confirm-title">替换当前账号清单并导入？</div><div class="tiny soft">将使用「' + esc(confirm.filename) + '」替换当前的 ' + count + ' 个账号；此操作不可撤销，历史运行记录保留。</div><div class="account-confirm-actions"><button type="button" class="secondary-btn small-btn" data-action="cancel-account-confirm">取消</button><button type="button" class="primary-btn small-btn" data-action="confirm-import-accounts">确认替换并导入</button></div></div>';
  }
  return "";
}
function renderAccountAddForm() {
  const ui = state.accountsUi;
  const d = ui.addDraft;
  return '<form class="account-add-form" data-account-add-form novalidate>' +
    '<div class="account-add-title">添加单个账号</div>' +
    '<div class="account-add-grid"><label class="account-field"><span>账号 <em>*</em></span><input id="account-add-user" type="text" name="userId" maxlength="256" autocomplete="off" spellcheck="false" placeholder="登录账号" value="' + esc(d.userId) + '" data-account-field="userId" required aria-label="账号"></label>' +
    '<label class="account-field"><span>姓名</span><input id="account-add-name" type="text" name="displayName" maxlength="256" autocomplete="off" placeholder="显示姓名" value="' + esc(d.displayName) + '" data-account-field="displayName" aria-label="姓名"></label>' +
    '<label class="account-field"><span>角色</span><input id="account-add-role" type="text" name="role" maxlength="256" autocomplete="off" placeholder="如：业务工程师" value="' + esc(d.role) + '" data-account-field="role" aria-label="角色"></label>' +
    '<label class="account-field"><span>登录密码</span><input id="account-add-password" type="password" name="password" maxlength="512" autocomplete="new-password" placeholder="可选，不回显" value="' + esc(d.password) + '" data-account-field="password" aria-label="登录密码"></label></div>' +
    (ui.addError ? '<div class="inline-error" role="alert">' + esc(ui.addError) + '</div>' : '') +
    '<div class="account-form-actions"><button type="button" class="secondary-btn small-btn" data-action="cancel-add-account"' + (ui.addBusy ? ' disabled' : '') + '>取消</button><button type="submit" class="primary-btn small-btn"' + (ui.addBusy ? ' disabled' : '') + '>' + (ui.addBusy ? '正在添加…' : '添加账号') + '</button></div></form>';
}
function renderAccountsDrawer() {
  const ui = state.accountsUi;
  if (!ui.open || state.page !== "workbench") return "";
  const accounts = Array.isArray(ui.payload?.accounts) ? ui.payload.accounts : [];
  const rows = accounts.map((account) => {
    const userId = String(account.userId || "");
    const name = account.displayName || userId || "未命名账号";
    const initial = Array.from(String(name))[0] || "?";
    const role = account.role || "未指定角色";
    const busy = ui.deleteBusy || ui.addBusy || ui.importBusy;
    return '<div class="account-row"><span class="account-avatar" aria-hidden="true">' + esc(initial) + '</span><div class="account-row-copy"><div class="account-row-name">' + esc(name) + '</div><div class="account-row-sub">' + esc(role) + ' · <span class="mono">' + esc(userId) + '</span></div></div><button type="button" class="account-remove-btn" data-action="ask-delete-account" data-value="' + esc(userId) + '" aria-label="移除账号 ' + esc(name) + '"' + (busy ? ' disabled' : '') + '>移除</button></div>';
  }).join("");
  const listHtml = ui.loading ? '<div class="empty-note">正在读取账号…</div>' : accounts.length ? '<div class="account-list" id="account-list">' + rows + '</div>' : '<div class="empty-note">还没有账号，请添加或批量导入。</div>';
  return '<div class="modal-backdrop drawer-backdrop" data-modal="accounts" role="dialog" aria-modal="true" aria-labelledby="accounts-drawer-title">' +
    '<aside class="drawer-panel account-drawer">' +
      '<div class="drawer-head"><div class="drawer-kicker">工作台 · 账号管理</div><div class="drawer-head-row"><h2 class="drawer-title account-drawer-title" id="accounts-drawer-title">管理账号</h2><div class="account-drawer-head-right">' + chip(accounts.length + " 个账号", "blue") + '<button type="button" class="drawer-close" data-action="close-accounts" data-autofocus aria-label="关闭账号管理">×</button></div></div></div>' +
      '<div class="drawer-body account-drawer-body">' +
        '<div class="account-drawer-actions"><button type="button" class="primary-btn small-btn" data-action="toggle-add-account" aria-expanded="' + (ui.showAdd ? "true" : "false") + '"' + (ui.addBusy || ui.importBusy || ui.deleteBusy ? ' disabled' : '') + '>＋ 添加账号</button><button type="button" class="secondary-btn small-btn" data-action="choose-import-accounts"' + (ui.addBusy || ui.importBusy || ui.deleteBusy ? ' disabled' : '') + '>批量导入</button><input id="account-import-input" type="file" accept=".xlsx,.xls,.csv,.tsv" class="sr-only" tabindex="-1" aria-hidden="true"></div>' +
        '<div class="account-import-hint">Excel / CSV / TSV，≤5 MB。批量导入会替换当前账号清单，导入前会再次确认。</div>' +
        (ui.importBusy ? '<div class="account-busy" role="status">正在导入账号清单…</div>' : '') +
        (ui.importError ? '<div class="inline-error" role="alert">' + esc(ui.importError) + '</div>' : '') +
        (ui.error ? '<div class="inline-error" role="alert">' + esc(ui.error) + '</div>' : '') +
        renderAccountConfirm() +
        (ui.showAdd ? renderAccountAddForm() : '') +
        '<div class="account-list-head"><span>账号列表</span><span class="tiny soft">仅删除空闲账号；运行中的账号会保留</span></div>' +
        listHtml +
      '</div>' +
    '</aside></div>';
}
async function openAccountsDrawer() {
  const ui = state.accountsUi;
  if (ui.open) return;
  state.modalReturnFocus = describeFocus(document.activeElement);
  ui.open = true; ui.showAdd = false; ui.addError = ""; ui.importError = ""; ui.error = ""; ui.confirm = null; ui.loading = !ui.payload;
  render();
  try {
    const payload = await api("/api/accounts");
    if (ui.open) { ui.payload = payload; ui.loading = false; }
  } catch (error) {
    if (ui.open) { ui.loading = false; ui.error = error.message || String(error); }
  }
  if (ui.open) render();
}
function closeAccountsDrawer() {
  const ui = state.accountsUi;
  if (!ui.open) return;
  ui.open = false; ui.showAdd = false; ui.addError = ""; ui.importError = ""; ui.error = ""; ui.confirm = null; ui.addBusy = false; ui.importBusy = false; ui.deleteBusy = false;
  state.focusRequest = state.modalReturnFocus; state.modalReturnFocus = null;
  render();
}
function toggleAccountAddForm() {
  const ui = state.accountsUi;
  if (ui.addBusy || ui.importBusy || ui.deleteBusy) return;
  ui.confirm = null; ui.addError = ""; ui.showAdd = !ui.showAdd;
  state.focusRequest = ui.showAdd ? "#account-add-user" : '[data-action="toggle-add-account"]';
  render();
}
function cancelAccountAddForm() {
  const ui = state.accountsUi;
  if (ui.addBusy) return;
  ui.showAdd = false; ui.addError = "";
  state.focusRequest = '[data-action="toggle-add-account"]';
  render();
}
async function refreshAccountsAfterChange() {
  const payload = await api("/api/accounts");
  state.accountsUi.payload = payload;
  try {
    state.catalog = await api("/api/sim/catalog");
    state.userCount = clampUserCount(state.userCount);
  } catch (error) { /* keep the current catalog if its refresh fails; the drawer list is already current */ }
}
async function submitAccountAdd() {
  const ui = state.accountsUi;
  if (ui.addBusy) return;
  const draft = ui.addDraft;
  const userId = String(draft.userId || "").trim();
  if (!userId) {
    ui.addError = "请输入账号";
    state.focusRequest = "#account-add-user";
    render();
    return;
  }
  const payload = { userId, role: String(draft.role || "").trim() || "未指定", displayName: String(draft.displayName || "").trim() };
  if (draft.password) payload.password = draft.password;
  ui.addBusy = true; ui.addError = "";
  render();
  try {
    ui.payload = await api("/api/accounts", { method: "POST", body: JSON.stringify(payload) });
    try { state.catalog = await api("/api/sim/catalog"); state.userCount = clampUserCount(state.userCount); } catch (error) { /* list still updated */ }
    ui.addDraft = { userId: "", displayName: "", role: "", password: "" };
    ui.showAdd = false; ui.addBusy = false;
    state.focusRequest = '[data-action="toggle-add-account"]';
    render();
    showToast("已添加账号 " + (payload.displayName || payload.userId || userId), "ok");
  } catch (error) {
    ui.addBusy = false; ui.addError = error.message || String(error);
    render();
  }
}
function askDeleteAccount(userId) {
  const ui = state.accountsUi;
  if (!userId || ui.deleteBusy || ui.addBusy || ui.importBusy) return;
  const account = (ui.payload?.accounts || []).find((item) => item.userId === userId);
  ui.confirm = { type: "delete", userId, displayName: account?.displayName || userId };
  ui.showAdd = false; ui.error = "";
  state.focusRequest = '[data-action="cancel-account-confirm"]';
  render();
}
function cancelAccountConfirm() {
  const ui = state.accountsUi;
  if (ui.deleteBusy) return;
  ui.confirm = null;
  state.focusRequest = '[data-action="toggle-add-account"]';
  render();
}
async function confirmDeleteAccount() {
  const ui = state.accountsUi;
  if (!ui.confirm || ui.confirm.type !== "delete" || ui.deleteBusy) return;
  const target = ui.confirm;
  ui.deleteBusy = true; ui.error = "";
  render();
  try {
    await api("/api/accounts/" + encodeURIComponent(target.userId), { method: "DELETE" });
    await refreshAccountsAfterChange();
    ui.confirm = null; ui.deleteBusy = false;
    state.focusRequest = '[data-action="toggle-add-account"]';
    render();
    showToast("已移除账号 " + (target.displayName || target.userId), "ok");
  } catch (error) {
    ui.deleteBusy = false; ui.confirm = null; ui.error = error.message || String(error);
    render();
    showToast(ui.error, "error");
  }
}
function chooseAccountImport() {
  const ui = state.accountsUi;
  if (ui.addBusy || ui.importBusy || ui.deleteBusy) return;
  const input = $("#account-import-input");
  if (input instanceof HTMLInputElement) input.click();
}
async function handleAccountImportFile(file) {
  const ui = state.accountsUi;
  if (!file || ui.importBusy) return;
  ui.importError = "";
  const lower = String(file.name || "").toLowerCase();
  if (!ACCOUNT_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext))) { ui.importError = "仅支持 Excel（.xlsx / .xls）或 CSV / TSV 文件"; render(); return; }
  if (file.size === 0) { ui.importError = "文件为空"; render(); return; }
  if (file.size > MAX_ACCOUNT_FILE_BYTES) { ui.importError = "文件不能超过 5 MB"; render(); return; }
  try {
    const contentBase64 = arrayBufferToBase64(await file.arrayBuffer());
    ui.confirm = { type: "import", filename: file.name, size: file.size, contentBase64 };
    ui.showAdd = false;
    state.focusRequest = '[data-action="cancel-account-confirm"]';
    render();
  } catch (error) {
    ui.importError = "读取文件失败：" + String(error.message || error);
    render();
  }
}
async function confirmAccountImport() {
  const ui = state.accountsUi;
  if (!ui.confirm || ui.confirm.type !== "import" || ui.importBusy) return;
  const pending = ui.confirm;
  ui.confirm = null; ui.importBusy = true; ui.importError = "";
  render();
  try {
    ui.payload = await api("/api/accounts/import", { method: "POST", body: JSON.stringify({ filename: pending.filename, contentBase64: pending.contentBase64 }) });
    try { state.catalog = await api("/api/sim/catalog"); state.userCount = clampUserCount(state.userCount); } catch (error) { /* list still updated */ }
    ui.importBusy = false;
    state.focusRequest = '[data-action="toggle-add-account"]';
    render();
    showToast("已从 " + pending.filename + " 导入 " + ((ui.payload.accounts || []).length) + " 个账号", "ok");
  } catch (error) {
    ui.importBusy = false; ui.importError = error.message || String(error);
    state.focusRequest = '[data-action="choose-import-accounts"]';
    render();
  }
}

document.addEventListener("click", (event) => {
  const targetEl = event.target instanceof Element ? event.target : null;
  if (!targetEl) return;
  const backdrop = targetEl.classList.contains("modal-backdrop") ? targetEl : null;
  if (backdrop) {
    const kind = backdrop.dataset.modal;
    if (kind === "run-confirm") cancelStartRun();
    else if (kind === "preset-name") closePresetPrompt();
    else if (kind === "leave") { state.leavePrompt = null; state.focusRequest = state.modalReturnFocus; state.modalReturnFocus = null; render(); }
    else if (kind === "macro-detail") closeMacroDetail();
    else if (kind === "accounts") closeAccountsDrawer();
    return;
  }
  if (state.exportOpen && !targetEl.closest(".export-wrap")) {
    state.exportOpen = false;
    if (!targetEl.closest("[data-action]")) { state.focusRequest = { selector: '[data-action="toggle-export"]', index: 0 }; render(); return; }
  }
  const navLink = targetEl.closest("a.nav-item, a.brand");
  if (navLink && isAdvancedDirty() && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    const href = navLink.getAttribute("href");
    if (href && !href.startsWith("#")) { event.preventDefault(); state.modalReturnFocus = describeFocus(navLink); state.leavePrompt = { type: "href", href }; render(); return; }
  }
  const target = targetEl.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;
  const value = target.dataset.value || "";
  if (action === "retry-catalog") { loadInitial(); return; }
  if (action === "filter-action-scenario") { setActionScenario(value); return; }
  if (action === "filter-action-batch") { setActionBatch(value); return; }
  if (action === "clear-action-filters") { clearActionFilters(); return; }
  if (action === "open-macro") { openMacroDetail(value); return; }
  if (action === "close-macro") { closeMacroDetail(); return; }
  if (action === "select-audit-task") { selectAuditTask(value); return; }
  if (action === "audit-status") { setAuditStatus(value); return; }
  if (action === "audit-refresh") { refreshAuditData({ keepSelection: true, silent: false, manual: true }); return; }
  if (action === "audit-load-more") { state.auditState.limit += 20; render(); return; }
  if (action === "audit-clear-filters") { clearAuditFilters(); return; }
  if (action === "toggle-audit-account") { toggleAuditAccount(value); return; }
  if (action === "audit-retry-detail") { retryAuditDetail(); return; }
  if (action === "open-accounts") { openAccountsDrawer(); return; }
  if (action === "close-accounts") { closeAccountsDrawer(); return; }
  if (action === "toggle-add-account") { toggleAccountAddForm(); return; }
  if (action === "cancel-add-account") { cancelAccountAddForm(); return; }
  if (action === "choose-import-accounts") { chooseAccountImport(); return; }
  if (action === "cancel-account-confirm") { cancelAccountConfirm(); return; }
  if (action === "confirm-delete-account") { confirmDeleteAccount(); return; }
  if (action === "confirm-import-accounts") { confirmAccountImport(); return; }
  if (action === "ask-delete-account") { askDeleteAccount(value); return; }
  if (action === "select-scenario") { selectScenario(value); return; }
  if (action === "set-intensity") { setIntensity(value); return; }
  if (action === "count-dec") { setCount(-1); return; }
  if (action === "count-inc") { setCount(1); return; }
  if (action === "open-advanced") { state.advancedBaseline = settingsSnapshot(); state.leavePrompt = null; state.view = "advanced"; state.focusRequest = { selector: '[data-action="back-workbench"]', index: 0 }; render(); return; }
  if (action === "back-workbench") {
    if (isAdvancedDirty()) { state.modalReturnFocus = describeFocus(target); state.leavePrompt = { type: "workbench" }; render(); return; }
    state.view = "workbench"; state.focusRequest = scenarioFocus(state.scenarioId); render(); return;
  }
  if (action === "cancel-leave") { state.leavePrompt = null; state.focusRequest = state.modalReturnFocus; state.modalReturnFocus = null; render(); return; }
  if (action === "confirm-leave") {
    const prompt = state.leavePrompt; state.leavePrompt = null; state.modalReturnFocus = null;
    restoreAdvancedBaseline();
    if (prompt && prompt.type === "href") { window.location.href = prompt.href; return; }
    state.view = "workbench"; state.focusRequest = scenarioFocus(state.scenarioId); render(); return;
  }
  if (action === "cancel-run-confirm") { cancelStartRun(); return; }
  if (action === "confirm-run") { confirmStartRun(); return; }
  if (action === "cancel-preset") { closePresetPrompt(); return; }
  if (action === "confirm-preset") { event.preventDefault(); confirmSavePreset(); return; }
  if (action === "apply-advanced") { applyAdvanced(); return; }
  if (action === "toggle-policy") {
    if (["autoRetry", "circuitBreaker"].includes(value)) { state.policy[value] = !state.policy[value]; render(); }
    return;
  }
  if (action === "reset-quotas") { state.quotaOverrides = null; render(); showToast("已恢复按画像自动配额", "ok"); return; }
  if (action === "save-preset") { savePresetAction(); return; }
  if (action === "apply-preset") { applyPresetAction(value); return; }
  if (action === "delete-preset") { deletePresetAction(value); return; }
  if (action === "resample") {
    state.seed = Math.floor(Math.random() * 2147483647);
    render(); showToast("已生成新的随机种子；下次启动重新分层抽样", "ok");
    return;
  }
  if (action === "start-run") { startRun(); return; }
  if (action === "repeat-last") {
    const last = state.lastRun;
    if (!last) return;
    startRun({ scenarioId: last.scenarioId, intensity: last.intensity, userCount: last.userCount, seed: last.seed, quotas: null });
    return;
  }
  if (action === "open-report") { openReportFor(value || state.lastRun?.id); return; }
  if (action === "pause") { controlRun("pause"); return; }
  if (action === "resume") { controlRun("resume", {}); return; }
  if (action === "resume-confirm") { controlRun("resume", { confirmed: true }); return; }
  if (action === "skip-blocked") {
    if (state.snapshot?.blockedUserId) controlRun("skip", { userId: state.snapshot.blockedUserId });
    else showToast("找不到当前等待验证的账号，请刷新页面", "error");
    return;
  }
  if (action === "stop") { controlRun("stop"); return; }
  if (action === "open-exception") { render(); return; }
  if (action === "repeat-run") {
    const snapshot = state.snapshot;
    if (!snapshot) return;
    startRun({ scenarioId: snapshot.scenarioId, intensity: snapshot.intensity, userCount: snapshot.userCount, seed: snapshot.seed, quotas: snapshot.config?.quotas || null });
    return;
  }
  if (action === "toggle-export") { state.exportOpen = !state.exportOpen; render(); return; }
});

document.addEventListener("input", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.id === "preset-name-input") {
    state.presetName = target.value;
    const count = $("#preset-name-count");
    if (count) count.textContent = String(state.presetName.length);
  }
  if (target instanceof HTMLInputElement && target.id === "macro-search-input") {
    state.actionFilters.query = target.value;
    updateMacroResults();
    return;
  }
  if (target instanceof HTMLInputElement && target.dataset.accountField) {
    state.accountsUi.addDraft[target.dataset.accountField] = target.value;
  }
});

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (form instanceof HTMLFormElement && form.matches("[data-preset-form]")) {
    event.preventDefault();
    confirmSavePreset();
  }
  if (form instanceof HTMLFormElement && form.matches("[data-account-add-form]")) {
    event.preventDefault();
    submitAccountAdd();
  }
});

document.addEventListener("change", (event) => {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.id === "audit-scenario-select") {
    state.auditState.scenarioId = target.value;
    applyAuditFilterChange();
    return;
  }
  if (target instanceof HTMLSelectElement && target.id === "audit-time-select") {
    state.auditState.range = target.value;
    applyAuditFilterChange();
    return;
  }
  if (target instanceof HTMLInputElement && target.id === "account-import-input") {
    const file = target.files && target.files[0];
    target.value = "";
    if (file) handleAccountImportFile(file);
    return;
  }
  if (!(target instanceof HTMLInputElement)) return;
  if (target.id === "user-count-input" || target.id === "advanced-count-input") {
    const value = Number(target.value);
    const eligible = eligibleCount();
    if (!Number.isInteger(value) || value < 1 || value > eligible) {
      showToast("模拟用户数必须是 1–" + eligible + " 的整数", "error");
      target.value = String(state.userCount);
      return;
    }
    state.userCount = value;
    state.quotaOverrides = null;
    render();
  } else if (target.id === "advanced-seed-input") {
    const value = Number(target.value);
    if (!Number.isInteger(value) || value < 0 || value > 2147483647) {
      showToast("随机种子必须是 0–2147483647 的整数", "error");
      target.value = String(state.seed);
      return;
    }
    state.seed = value;
  } else if (target.dataset.quotaLayer) {
    const availability = layerAvailability();
    const overrides = {};
    for (const layer of ACTIVE_LAYERS) {
      const input = document.querySelector('[data-quota-layer="' + layer + '"]');
      const value = input ? Number(input.value) : 0;
      if (!Number.isInteger(value) || value < 0 || value > Number(availability[layer] || 0)) {
        showToast(layer + " 配额必须是 0–" + availability[layer] + " 的整数", "error");
        render();
        return;
      }
      overrides[layer] = value;
    }
    state.quotaOverrides = overrides;
    render();
  } else if (["policy-max-retries", "policy-circuit-threshold", "policy-read-pause-prob"].includes(target.id)) {
    const value = Number(target.value);
    if (target.id === "policy-max-retries") {
      if (!Number.isInteger(value) || value < 0 || value > 5) { showToast("最大重试次数必须是 0–5 的整数", "error"); render(); return; }
      state.policy.maxRetries = value;
    } else if (target.id === "policy-circuit-threshold") {
      if (!Number.isInteger(value) || value < 1 || value > 10) { showToast("熔断阈值必须是 1–10 的整数", "error"); render(); return; }
      state.policy.circuitThreshold = value;
    } else {
      if (!Number.isInteger(value) || value < 0 || value > 60) { showToast("阅读停顿概率必须是 0–60 的整数（%）", "error"); render(); return; }
      state.policy.readPauseProbability = value / 100;
    }
    render();
  }
});

document.addEventListener("keydown", (event) => {
  const activeModal = $(".modal-backdrop");
  if (activeModal && event.key === "Tab") {
    const focusables = modalFocusable(activeModal);
    if (!focusables.length) { event.preventDefault(); return; }
    const currentIndex = focusables.indexOf(document.activeElement);
    if (event.shiftKey) {
      if (currentIndex <= 0) { event.preventDefault(); focusables[focusables.length - 1].focus(); }
    } else if (currentIndex === -1 || currentIndex === focusables.length - 1) {
      event.preventDefault(); focusables[0].focus();
    }
    return;
  }
  if (event.key === "Escape") {
    if (state.runConfirm) { event.preventDefault(); cancelStartRun(); return; }
    if (state.presetPrompt) { event.preventDefault(); closePresetPrompt(); return; }
    if (state.leavePrompt) { event.preventDefault(); state.leavePrompt = null; state.focusRequest = state.modalReturnFocus; state.modalReturnFocus = null; render(); return; }
    if (state.actionFilters.selectedId) { event.preventDefault(); closeMacroDetail(); return; }
    if (state.accountsUi.open) { event.preventDefault(); closeAccountsDrawer(); return; }
    if (activeModal) return;
    if (state.exportOpen) { event.preventDefault(); state.exportOpen = false; state.focusRequest = { selector: '[data-action="toggle-export"]', index: 0 }; render(); return; }
    return;
  }
  if (activeModal) return;
  const target = event.target instanceof Element ? event.target : null;
  if (event.key === "Enter" && event.target instanceof HTMLInputElement && ["user-count-input", "advanced-seed-input", "advanced-count-input"].includes(event.target.id)) {
    event.target.blur();
    return;
  }
  const card = target ? target.closest(".scenario-card") : null;
  if (card && !event.altKey && !event.ctrlKey && !event.metaKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    const ready = (state.catalog?.scenarios || []).filter((item) => item.ready);
    const current = ready.findIndex((item) => item.id === card.dataset.value);
    if (current >= 0) {
      event.preventDefault();
      const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
      const next = ready[(current + step + ready.length) % ready.length];
      if (next && next.id !== state.scenarioId) selectScenario(next.id, { focus: true });
    }
    return;
  }
  const seg = target ? target.closest('.seg-btn[data-action="set-intensity"]') : null;
  if (seg && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    const buttons = Array.from(document.querySelectorAll('.seg-btn[data-action="set-intensity"]'));
    const current = buttons.indexOf(seg);
    if (current >= 0) {
      event.preventDefault();
      const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
      const nextButton = buttons[(current + step + buttons.length) % buttons.length];
      const nextId = nextButton instanceof HTMLElement ? nextButton.dataset.value : "";
      if (nextId) {
        state.focusRequest = { selector: '[data-action="set-intensity"][data-value="' + cssEscape(nextId) + '"]', index: 0 };
        setIntensity(nextId);
      }
    }
    return;
  }
  if (state.view === "workbench" && event.altKey && !event.ctrlKey && !event.metaKey && ["1", "2", "3"].includes(event.key)) {
    const scenario = (state.catalog?.scenarios || [])[Number(event.key) - 1];
    if (scenario) { event.preventDefault(); selectScenario(scenario.id, { focus: true, announce: true }); }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && state.view === "workbench" && !state.busy) {
    event.preventDefault();
    startRun();
  }
});

window.addEventListener("DOMContentLoaded", loadInitial);
