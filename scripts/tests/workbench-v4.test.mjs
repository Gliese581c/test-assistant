import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.join(here, "../../apps/assistant/src/test_assistant/web");
const source = fs.readFileSync(path.join(webDir, "workbench-v4.js"), "utf8");
const cssSource = fs.readFileSync(path.join(webDir, "styles.css"), "utf8");

const MODULE_DEFS = [
  { id: "module_a", name: "模块 A", order: 1, calibrated: 16, total: 44, review: ["ACT-0034", "ACT-0182"] },
  { id: "module_b", name: "模块 B", order: 2, calibrated: 8, total: 27, review: [] },
  { id: "module_c", name: "模块 C", order: 3, calibrated: 5, total: 16, review: [] },
  { id: "module_d", name: "模块 D", order: 4, calibrated: 21, total: 74, review: ["ACT-0104", "ACT-0274", "ACT-0091", "ACT-0153"] },
];

function buildCatalog() {
  const categorySpecs = [["新增/创建/复制/添加", 61], ["修改/保存/扩展", 23], ["修订/升版", 23], ["检出/检入/取消检出", 16], ["删除/移除/解除关联", 43]];
  const write = categorySpecs.flatMap(([actionType, count]) => Array.from({ length: count }, (_, i) => ({ id: actionType + "-" + i, title: actionType + " 动作 " + i, actionType, batch: "write", code: "x" })));
  const readonly = [];
  const modules = MODULE_DEFS.map((spec) => {
    const calibrated = Array.from({ length: spec.calibrated }, (_, i) => spec.id + "-C" + String(i + 1).padStart(2, "0"));
    if (spec.id === "module_a") { calibrated[0] = "ACT-0034"; }
    const p2Count = spec.total - spec.calibrated;
    const p2 = Array.from({ length: p2Count }, (_, i) => spec.id + "-P" + String(i + 1).padStart(2, "0"));
    if (spec.id === "module_a") { p2[0] = "ACT-0182"; }
    if (spec.id === "module_d") { ["ACT-0104", "ACT-0274", "ACT-0091", "ACT-0153"].forEach((id, i) => { p2[i] = id; }); }
    const macroIds = calibrated.concat(p2);
    const reviewMacroIds = macroIds.filter((id) => spec.review.includes(id));
    calibrated.forEach((id, i) => { readonly.push({ id, title: spec.name + " 已校准宏 " + (i + 1), description: "只读", batch: "P1", readOnly: true, licenseModuleId: spec.id }); });
    p2.forEach((id, i) => { readonly.push({ id, title: spec.name + " 长尾只读宏 " + (i + 1), description: "只读长尾", batch: "P2", readOnly: true, licenseModuleId: spec.id }); });
    return { id: spec.id, name: spec.name, order: spec.order, macroIds, calibratedMacroIds: calibrated, reviewMacroIds };
  });
  const catalogs = {
    "daily-readonly": { id: "daily-readonly", title: "日常只读活跃", ready: true, requiresWrite: false },
    "write-isolated": { id: "write-isolated", title: "隔离写入实验（合成对象）", ready: true, requiresWrite: true },
  };
  const catalog = {
    modules,
    moduleLimits: { maxAccounts: 64, maxConcurrencyTotal: 64 },
    macros: {
      enabled: readonly,
      batches: [{ id: "G0P0P1", macros: [] }, { id: "P2", macros: readonly.filter((m) => m.batch === "P2") }, { id: "write", macros: write }],
    },
    intensities: [
      { id: "light", label: "轻量", stepsPerUser: 3, delayRangeMs: [1200, 2800], concurrencyMax: 6, description: "轻量节律" },
      { id: "standard", label: "标准", stepsPerUser: 5, delayRangeMs: [450, 1500], concurrencyMax: 16, description: "日常查询节律" },
      { id: "peak", label: "高峰", stepsPerUser: 7, delayRangeMs: [100, 600], concurrencyMax: 28, description: "高峰节律" },
    ],
    scenarios: Object.values(catalogs),
    profiles: { randomAtStart: true, layers: ["常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型"].map((label) => ({ id: label, label })), totalAccounts: 70, eligibleCount: 70 },
    limits: { maxBrowsers: 15, eligibleCount: 70, totalAccounts: 70, targetUrl: "https://example.test", loginEnabled: true, dwellEnabled: true },
    defaults: { scenarioId: "daily-readonly", intensity: "standard", userCount: 32, seed: 20261222 },
  };
  return { catalog, catalogs };
}

function buildAccounts() {
  return Array.from({ length: 70 }, (_, i) => ({ userId: "user-" + String(i + 1).padStart(2, "0"), displayName: "成员" + String(i + 1).padStart(2, "0"), role: i % 2 ? "业务工程师" : "数字化工程师", eligible: true }));
}

function buildSampleModules() {
  const { catalog } = buildCatalog();
  const accounts = buildAccounts().filter((a) => a.eligible);
  const counts = [10, 8, 6, 8];
  let cursor = 0;
  return catalog.modules.map((def, index) => {
    const count = counts[index];
    const userIds = accounts.slice(cursor, cursor + count).map((a) => a.userId);
    cursor += count;
    return { moduleId: def.id, moduleName: def.name, userIds, userCount: count, concurrency: [3, 2, 2, 2][index], macroIds: def.macroIds.slice() };
  });
}

function configuredPrefs() {
  const { catalog } = buildCatalog();
  const accounts = buildAccounts().map((a) => a.userId);
  const dailyModules = MODULE_DEFS.map((spec, index) => ({ moduleId: spec.id, enabled: true, macroIds: catalog.modules[index].macroIds.slice(), userIds: accounts.filter((_, i) => i < 32 && i % 4 === index), concurrency: [3, 2, 2, 2][index] }));
  const residentModules = MODULE_DEFS.map((spec, index) => ({ moduleId: spec.id, enabled: true, macroIds: catalog.modules[index].calibratedMacroIds.slice(), userIds: accounts.filter((_, i) => i < 15 && i % 4 === index), concurrency: 2 }));
  const writeIds = catalog.macros.batches.find((b) => b.id === "write").macros.map((m) => m.id);
  return { version: 2, activeCard: "daily", cards: { daily: { modules: dailyModules, intensity: "standard" }, resident: { accountSource: "custom", dailyRunId: "", modules: residentModules }, write: { macroIds: writeIds, accountSource: "random", userIds: [], count: 6, intensity: "light" } } };
}

function sampleRun(extra = {}) {
  return Object.assign({ id: "sim-daily-1", scenarioId: "daily-readonly", status: "completed", userCount: 32, modules: buildSampleModules(), finishedAt: "2026-12-24T02:00:00Z", createdAt: "2026-12-24T01:40:00Z" }, extra);
}

function createHarness(options = {}) {
  const { catalog, catalogs } = buildCatalog();
  const accounts = buildAccounts();
  const storage = new Map();
  if (options.savedV1) storage.set("trajectory-card-configs-v1", JSON.stringify(options.savedV1));
  if (options.savedV2) storage.set("trajectory-card-configs-v2", JSON.stringify(options.savedV2));
  if (!options.fresh && !options.savedV1 && !options.savedV2) storage.set("trajectory-card-configs-v2", JSON.stringify(configuredPrefs()));
  const toasts = [];
  const state = {
    catalog, runs: options.runs || [], activeCard: "daily", scenarioId: "daily-readonly", intensity: "standard", userCount: 32, seed: 20261222,
    page: "workbench", view: "workbench", snapshot: null, lastRun: null, activeRunId: null, busy: false,
    cardConfig: {}, cardConfigUi: {}, resident: null, residentConfirm: null, residentResumeConfirm: null, runConfirm: null, auditState: {},
    moduleAccounts: options.moduleAccounts === undefined ? accounts : options.moduleAccounts,
    dailySampleDetail: options.dailySampleDetail || null, runDetails: options.runDetails || {},
  };
  const document = { addEventListener() {}, querySelector() { return null; }, activeElement: null, title: "", createElement() { return { style: {}, select() {}, remove() {}, classList: { add() {}, remove() {}, toggle() {} } }; }, body: { appendChild() {} }, execCommand() { return false; } };
  const context = {
    console, URL, state, document, localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) },
    CSS: { escape: (value) => String(value) }, setTimeout, clearTimeout, clearInterval, setInterval, TextEncoder, Blob, btoa: (binary) => Buffer.from(binary, "binary").toString("base64"),
    addEventListener() {}, scrollTo() {}, navigator: {}, location: { pathname: "/" },
    LAYER_COLORS: ["#0071E3", "#4B9AF0", "#7CB7F7", "#A9CFFA", "#C9E0FA", "#D9D9DE"],
    getScenario: (id) => catalogs[id] || (options.extraCatalogs && options.extraCatalogs[id]) || null,
    getIntensity: (id) => catalog.intensities.find((item) => item.id === id) || null,
    eligibleCount: () => (options.eligibleCount === undefined ? 70 : options.eligibleCount),
    showToast: (message, tone = "ok") => { toasts.push({ message: String(message), tone }); },
    esc: (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
    chip: (text, kind = "neutral") => '<span class="chip ' + kind + '">' + String(text) + "</span>",
    dot: (color) => '<span class="dot ' + color + '"></span>',
    fmtCount: (value) => String(Number(value || 0)),
    formatWhen: () => "今天 10:00", formatTimeShort: () => "10:00:00", statusText: (status) => ({ completed: "已完成", stopped: "已停止", failed: "失败" })[status] || status || "",
    formatDuration: (ms) => { if (!Number.isFinite(ms) || ms <= 0) return "—"; if (ms < 60000) return (ms / 1000).toFixed(1) + " 秒"; return Math.floor(ms / 60000) + " 分 " + Math.round((ms % 60000) / 1000) + " 秒"; },
    formatEstimate: (ms) => "约 " + Math.max(1, Math.round(ms / 1000)) + " 秒",
    estimateMs: (count, intensity) => { const preset = catalog.intensities.find((item) => item.id === intensity) || catalog.intensities[1]; return Math.max(1, count) * preset.stepsPerUser * 1000; },
    $: () => null,
    describeFocus: () => null, focusByDescriptor: () => false, normalizeFocusRequest: (request) => request, modalFocusable: () => [],
    captureUiContext: () => ({ modal: null, focus: null }), hasBlockingModal: () => false,
    renderFatal() {}, renderLoading() {}, stopPolling() {}, startPolling() {}, stopAuditPolling() {},
    hydrateDefaults() {}, savePrefs() {},
    renderExceptionModal: () => "", renderPresetNameModal: () => "", renderLeavePromptModal: () => "", renderMacroDetailModal: () => "", renderAccountsDrawer: () => "",
    statusText: (status) => status,
    api: async (url, init = {}) => {
      const calls = context.apiCalls; calls.push({ url, method: init.method || "GET", body: init.body });
      if (url === "/api/accounts") {
        if (options.accountsError) throw new Error("账号清单读取失败");
        return { accounts: options.apiAccounts || accounts };
      }
      if (options.api && typeof options.api === "function") { const result = await options.api(url, init); if (result !== undefined) return result; }
      const match = /^\/api\/sim\/runs\/([^/]+)$/.exec(url);
      if (match && state.runDetails && state.runDetails[match[1]]) return state.runDetails[match[1]];
      return {};
    },
  };
  context.apiCalls = [];
  if (options.updater) context.testAssistantUpdater = options.updater;
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "workbench-v4.js" });
  const rc = context.__rc;
  if (!options.skipEnsure) { rc.ensureCardConfigs(); rc.syncModuleAccountsIntoConfigs(); }
  return { state, window: context, context, rc, toasts, storage, catalog, accounts, sampleModules: buildSampleModules() };
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function draftFor(rc, card) { return rc.cloneCardDraft(card); }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function makeUpdateState(overrides = {}) {
  return Object.assign({ phase: "idle", currentVersion: "0.1.0", latestVersion: null, releaseTitle: null, releaseNotes: null, publishedAt: null, assetName: null, size: null, progress: null, checkedAt: null, error: null, installBlockedReason: null }, overrides);
}
function createUpdaterMock(initialState, handlers = {}) {
  const mock = { state: clone(initialState), listeners: new Set(), calls: { getState: 0, check: 0, startDownload: 0, cancelDownload: 0, install: 0 }, handlers };
  const copy = (value) => (value === undefined || value === null ? value : clone(value));
  const action = (name) => async () => {
    mock.calls[name] += 1;
    if (typeof handlers[name] === "function") {
      const result = await handlers[name](mock.state, mock);
      if (result && typeof result === "object") mock.state = clone(result);
      return copy(result);
    }
    return copy(mock.state);
  };
  mock.api = {
    async getState() {
      mock.calls.getState += 1;
      if (typeof handlers.getState === "function") return copy(await handlers.getState(mock.state, mock));
      return copy(mock.state);
    },
    check: action("check"),
    startDownload: action("startDownload"),
    cancelDownload: action("cancelDownload"),
    async install() { mock.calls.install += 1; if (typeof handlers.install === "function") return await handlers.install(mock.state, mock); return { ok: true }; },
    onState(listener) { mock.listeners.add(listener); return () => mock.listeners.delete(listener); },
  };
  mock.emit = (next) => { mock.state = clone(next); for (const listener of Array.from(mock.listeners)) listener(copy(next)); };
  mock.setState = (next) => { mock.state = clone(next); };
  return mock;
}

// ---- tests ---------------------------------------------------------------

test("fresh install has no preconfigured accounts, macro selection, or profile distribution", () => {
  const { rc, state, window, catalog, storage } = createHarness({ fresh: true });
  const defs = rc.moduleDefs();
  assert.deepEqual(Array.from(defs, (d) => d.name), ["模块 A", "模块 B", "模块 C", "模块 D"]);
  assert.deepEqual(Array.from(defs, (d) => d.macroIds.length), [44, 27, 16, 74]);
  assert.deepEqual(Array.from(defs, (d) => d.calibratedMacroIds.length), [16, 8, 5, 21]);
  const daily = state.cardConfig.daily;
  assert.equal(daily.modules.length, 4);
  assert.equal(daily.modules.reduce((sum, m) => sum + m.macroIds.length, 0), 0);
  assert.equal(rc.moduleTotals(daily, "daily").accounts, 0);
  assert.equal(rc.moduleTotals(daily, "daily").concurrency, 0);
  assert.equal(state.cardConfig.resident.modules.reduce((sum, m) => sum + m.macroIds.length, 0), 0);
  assert.equal(rc.moduleTotals(state.cardConfig.resident, "resident").accounts, 0);
  assert.deepEqual(Array.from(state.cardConfig.write.macroIds), []);
  assert.equal(state.cardConfig.write.count, 0);
  assert.equal(rc.cardReady("daily"), false);
  assert.equal(rc.cardReady("resident"), false);
  assert.equal(rc.cardReady("write"), false);
  const emptySaved = JSON.parse(storage.get("trajectory-card-configs-v2"));
  assert.equal(emptySaved.cards.daily.modules.every((m) => m.userIds.length === 0 && m.macroIds.length === 0), true);
  assert.equal(catalog.moduleLimits.maxAccounts, 64);
  assert.equal(rc.maxAccountsFor("daily"), 64);
  assert.equal(rc.maxConcurrencyFor(), 64);
  const main = window.renderWorkbench();
  assert.doesNotMatch(main, /class="scn-spark-bars"/, "no decorative bars before configuration");
  assert.doesNotMatch(main, /默认 6 人|分层随机|无日志|已匹配|默认只抽小样本|首次使用 · 3 步/);
  assert.match(main, /尚未配置/);
  const sidebar = window.renderSidebar();
  assert.doesNotMatch(sidebar, /无日志|已匹配|默认只抽小样本|画像分布 · 初始分配依据/);
  assert.match(sidebar, /运行时随机/);
  assert.match(sidebar, /对本次参与的账号随机分配画像/);
  assert.match(sidebar, /全部可用于配置/);
  assert.match(sidebar, /运行前不预设画像/);
  for (const label of ["常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型"]) assert.ok(sidebar.includes(label), label);
  const bar = rc.renderActionBar();
  assert.match(bar, /画像在开始只读模拟时随机分配 · 一次运行内固定/);
  assert.match(bar, /尚未配置模块、宏与账号；配置完成后可开始只读模拟。/);
  assert.match(bar, /data-action="start-run"[^>]*disabled/);
  assert.match(rc.renderControlStrip(), /data-action="rc-set-intensity" data-value="light"/);
});

test("fresh daily drawer and intensity selection are interactive before any account is configured", async () => {
  const { rc, state, storage, window: win } = createHarness({ fresh: true });
  await rc.openCardConfigDrawer("daily");
  const html = rc.renderCardConfigDrawer();
  assert.match(html, /配置日常模块/);
  assert.equal((html.match(/data-module-row=/g) || []).length, 4);
  assert.equal((html.match(/class="cfg-num-input cfg-account-count-input"[^>]*value="0"/g) || []).length, 4);
  assert.equal((html.match(/<span class="tiny soft">未启用<\/span>/g) || []).length, 4);
  assert.equal((html.match(/指定账号 ›<\/button>/g) || []).length, 4);
  assert.equal((html.match(/选择宏 ›<\/button>/g) || []).length, 4);
  assert.equal((html.match(/data-action="cfg-module-accounts-inc"/g) || []).length, 4);
  assert.equal((html.match(/data-module-account-count/g) || []).length, 4);
  assert.equal((html.match(/id="cfg-concurrency-[^"]+"[^>]*disabled/g) || []).length, 4);
  assert.match(html, /data-action="apply-card-config" disabled/);
  assert.match(rc.cfgProblem(state.cardConfigUi.draft, "daily"), /至少为 1 个模块选择账号与宏/);
  rc.closeCardConfigDrawer();
  const beforePrefs = storage.get("trajectory-card-configs-v2");
  state.activeCard = "daily";
  win.setIntensity("peak");
  assert.equal(state.cardConfig.daily.intensity, "peak");
  assert.notEqual(storage.get("trajectory-card-configs-v2"), beforePrefs, "intensity persists without account config");
  assert.match(rc.renderControlStrip(), /data-action="rc-set-intensity" data-value="peak"[^>]*class="seg-btn selected"|class="seg-btn selected"[^>]*data-value="peak"/);
  assert.match(source, /if \(action === "rc-set-intensity"\) \{\s*if \(!getIntensity\(value\)\) return;\s*window\.setIntensity\(value\);\s*return;/, "click handler routes all cards through the shared intensity setter");
});

test("legacy v1 prefs are ignored without migration or a warning; no default accounts return", () => {
  const legacy = {
    activeCard: "write",
    cards: {
      daily: { macroIds: ["ACT-0034", "module_b-C01"], accountSource: "specified", userIds: ["user-01", "user-02", "user-03"], count: 3, intensity: "peak" },
      resident: { macroIds: ["ACT-0034", "module_a-C02"], accountSource: "daily-sample", dailyRunId: "sim-old", count: 15, intensity: "standard" },
      write: { macroIds: ["新增/创建/复制/添加-0"], accountSource: "random", userIds: [], count: 3, intensity: "light" },
    },
  };
  const h = createHarness({ savedV1: legacy });
  assert.equal(h.state.activeCard, "daily");
  assert.equal(h.rc.moduleTotals(h.state.cardConfig.daily, "daily").accounts, 0);
  assert.equal(h.state.cardConfig.daily.modules.reduce((sum, m) => sum + m.macroIds.length, 0), 0);
  assert.equal(h.state.cardConfig.resident.accountSource, "custom");
  assert.equal(h.state.cardConfig.resident.dailyRunId, "");
  assert.deepEqual(Array.from(h.state.cardConfig.write.macroIds), []);
  assert.equal(h.state.cardConfig.write.count, 0);
  assert.equal(h.toasts.some((t) => t.tone === "error" || /旧版|迁移|不兼容/.test(t.message)), false);
  assert.ok(h.storage.has("trajectory-card-configs-v1"));
  assert.ok(h.storage.has("trajectory-card-configs-v2"));
});

test("daily drawer renders four modules, review badges and quota summary; cancel does not save, apply commits", async () => {
  const { rc, state, storage, toasts } = createHarness();
  await rc.openCardConfigDrawer("daily");
  let html = rc.renderCardConfigDrawer();
  assert.match(html, /配置日常模块/);
  for (const name of ["模块 A", "模块 B", "模块 C", "模块 D"]) assert.match(html, new RegExp(name));
  assert.match(html, /44 个只读宏/);
  assert.match(html, /27 个只读宏/);
  assert.match(html, /16 个只读宏/);
  assert.match(html, /74 个只读宏/);
  assert.match(html, /待复核 2/);
  assert.match(html, /待复核 4/);
  assert.match(html, /4 个模块 · 仅已配置的模块参与模拟/);
  assert.match(html, /模块并发合计/);
  assert.match(html, /未超过 64/);
  assert.match(html, /9<\/strong> \/ 64/);
  assert.match(html, /<span>账号人数<\/span>/);
  assert.match(html, /data-module-account-count="module_a"/);
  assert.match(html, /data-action="cfg-module-accounts-inc" data-value="module_a"/);
  assert.match(html, /aria-label="模块 A账号人数"/);
  assert.match(html, /data-action="cfg-open-module-accounts" data-value="module_a">指定账号 ›<\/button>/);
  assert.match(html, /日常样本可沿用/);
  assert.match(html, /data-action="close-card-config" data-autofocus/);
  assert.match(html, /data-action="apply-card-config"/);
  assert.match(html, /仅作用于日常卡片 · 取消 \/ Esc 不保存/);
  assert.match(html, /data-modal="card-config" role="dialog" aria-modal="true"/);
  assert.match(html, /data-action="cfg-open-module-macros" data-value="module_a"/);
  assert.match(html, /data-action="cfg-open-module-accounts" data-value="module_b"/);
  assert.equal(rc.cfgProblem(state.cardConfigUi.draft, "daily"), "");

  const before = JSON.stringify(state.cardConfig.daily);
  const storedBefore = storage.get("trajectory-card-configs-v2");
  rc.toggleDraftModuleMacro("module_a", "ACT-0034");
  assert.equal(state.cardConfigUi.draft.modules[0].macroIds.length, 43);
  assert.equal(JSON.stringify(state.cardConfig.daily), before, "draft edits must not mutate saved config");
  assert.equal(storage.get("trajectory-card-configs-v2"), storedBefore, "draft edits must not write localStorage");
  rc.closeCardConfigDrawer();
  assert.equal(state.cardConfigUi.open, false);
  assert.equal(JSON.stringify(state.cardConfig.daily), before);
  assert.match(String(state.focusRequest), /rc-open-config/);

  await rc.openCardConfigDrawer("daily");
  rc.toggleDraftModuleMacro("module_a", "ACT-0034");
  rc.applyCardConfig();
  assert.equal(state.cardConfigUi.open, false);
  assert.equal(state.cardConfig.daily.modules[0].macroIds.includes("ACT-0034"), false);
  assert.ok(toasts.some((t) => t.message.includes("卡片配置已应用")));
  assert.equal(JSON.parse(storage.get("trajectory-card-configs-v2")).cards.daily.modules[0].macroIds.includes("ACT-0034"), false);
  assert.ok(rc.cardReady("daily"));
});

test("daily validation allows shared accounts, enforces per-module N and unique 64 pool caps", async () => {
  const { rc, state, toasts } = createHarness();
  const draft = draftFor(rc, "daily");
  assert.equal(rc.cfgProblem(draft, "daily"), "");
  const base = draft.modules[0];
  const cls = draft.modules[1];
  const originalDraft = clone(draft);

  const shared = clone(draft);
  shared.modules[1].userIds = shared.modules[1].userIds.concat([shared.modules[0].userIds[0]]);
  assert.equal(rc.cfgProblem(shared, "daily"), "", "the same account may belong to multiple modules");

  const noMacro = clone(draft);
  noMacro.modules[0].macroIds = [];
  assert.match(rc.cfgProblem(noMacro, "daily"), /至少选择 1 个只读宏/);

  const overN = clone(draft);
  overN.modules[0].concurrency = overN.modules[0].userIds.length + 1;
  assert.match(rc.cfgProblem(overN, "daily"), /并发 N 不能超过该模块账号人数/);

  const zeroMacro = clone(draft);
  zeroMacro.modules = zeroMacro.modules.map((m) => Object.assign({}, m, { userIds: [], enabled: false }));
  assert.match(rc.cfgProblem(zeroMacro, "daily"), /至少为 1 个模块选择账号与宏/);

  const overAccounts = clone(draft);
  const pool = Array.from({ length: 68 }, (_, i) => "u" + i);
  overAccounts.modules.forEach((m, i) => { m.userIds = pool.slice(i * 17, (i + 1) * 17); m.concurrency = 2; m.enabled = true; });
  assert.match(rc.cfgProblem(overAccounts, "daily"), /日常账号池合计 68 人（按去重账号计），超过上限 64/);

  // 64 accounts is the largest valid selection; per-module N can then sum to at most 64
  const maxed = clone(draft);
  const pool64 = Array.from({ length: 64 }, (_, i) => "u" + i);
  maxed.modules.forEach((m, i) => { m.userIds = pool64.slice(i * 16, (i + 1) * 16); m.concurrency = 16; m.enabled = true; });
  assert.equal(rc.cfgProblem(maxed, "daily"), "");
  const allShared = clone(maxed);
  allShared.modules.forEach((m) => { m.userIds = pool64.slice(); });
  assert.equal(rc.cfgProblem(allShared, "daily"), "", "overlapping memberships count once toward the 64-account pool");
  maxed.modules[3].concurrency = 17;
  assert.match(rc.cfgProblem(maxed, "daily"), /并发 N 不能超过该模块账号人数 16/);

  await rc.openCardConfigDrawer("daily");
  const draftModules = state.cardConfigUi.draft.modules;
  const firstId = draftModules[0].userIds[0];
  const clsBefore = draftModules[1].userIds.length;
  rc.toggleDraftAccount(draftModules[1].moduleId, firstId);
  assert.equal(draftModules[1].userIds.length, clsBefore + 1, "account owned by another module can also join this module");
  assert.equal(draftModules[1].userIds.includes(firstId), true);
  assert.equal(toasts.some((t) => /只能属于一个模块/.test(t.message)), false);
  assert.equal(rc.moduleTotals(state.cardConfigUi.draft, "daily").accounts, 32, "shared accounts count once in the pool");
  assert.equal(rc.cfgProblem(state.cardConfigUi.draft, "daily"), "");
  rc.toggleDraftAccount(draftModules[1].moduleId, firstId);
  assert.equal(draftModules[1].userIds.includes(firstId), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.cardConfigUi.draft)), JSON.parse(JSON.stringify(Object.assign({}, state.cardConfigUi.draft, { modules: draftModules }))));
  rc.closeCardConfigDrawer();
  assert.equal(rc.cfgProblem(originalDraft, "daily"), "");

  state.catalog.modules = [];
  assert.match(rc.cfgProblem(draftFor(rc, "daily"), "daily"), /尚未提供功能模块配置/);
});

test("module macro picker stays within module scope; resident never selects P2 or fewer than two calibrated macros", async () => {
  const { rc, state, toasts } = createHarness();
  await rc.openCardConfigDrawer("daily");
  const modules = state.cardConfigUi.draft.modules;
  const baseEntry = modules[0];
  assert.equal(baseEntry.macroIds.length, 44);
  rc.toggleDraftModuleGroup("module_a", "P2");
  assert.equal(baseEntry.macroIds.length, 16);
  assert.ok(baseEntry.macroIds.every((id) => rc.moduleMacroIds(rc.moduleDef("module_a"), "daily").includes(id) && !id.includes("-P")));
  rc.toggleDraftModuleGroup("module_a", "P2");
  assert.equal(baseEntry.macroIds.length, 44);
  rc.toggleDraftModuleMacro("module_a", "module_b-C01");
  assert.equal(baseEntry.macroIds.length, 44);
  assert.equal(baseEntry.macroIds.includes("module_b-C01"), false);
  rc.setDraftModuleMacros("module_a", "calibrated");
  assert.equal(baseEntry.macroIds.length, 16);
  rc.setDraftModuleMacros("module_a", "none");
  assert.equal(baseEntry.macroIds.length, 0);
  assert.match(rc.cfgProblem(state.cardConfigUi.draft, "daily"), /至少选择 1 个只读宏/);
  rc.setDraftModuleMacros("module_a", "all");
  assert.equal(baseEntry.macroIds.length, 44);
  state.cardConfigUi.macroModuleId = "module_a";
  let html = rc.renderCardConfigDrawer();
  assert.match(html, /选择宏 · 模块 A/);
  assert.match(html, /data-action="cfg-module-macro" data-module="module_a"/);
  assert.match(html, /待校准/);
  state.cardConfigUi.macroModuleId = "";
  rc.closeCardConfigDrawer();

  await rc.openCardConfigDrawer("resident");
  const rModules = state.cardConfigUi.draft.modules;
  const rBase = rModules[0];
  assert.equal(rBase.macroIds.length, 16);
  rc.toggleDraftModuleMacro("module_a", "ACT-0182");
  assert.equal(rBase.macroIds.includes("ACT-0182"), false);
  rc.toggleDraftModuleGroup("module_a", "P2");
  assert.equal(rBase.macroIds.length, 16);
  rc.setDraftModuleMacros("module_a", "all");
  assert.equal(rBase.macroIds.length, 16);
  rBase.macroIds = [rBase.macroIds[0]];
  assert.match(rc.cfgProblem(state.cardConfigUi.draft, "resident"), /至少选择 2 个已校准只读宏/);
  assert.match(rc.cfgProblem(state.cardConfigUi.draft, "resident"), /模块 A.*至少选择 2/);
  state.cardConfigUi.macroModuleId = "module_a";
  html = rc.renderCardConfigDrawer();
  assert.match(html, /P2 待校准/);
  assert.match(html, /data-action="cfg-module-group" data-module="module_a" data-value="P2"[^>]*disabled/);
  const groups = rc.moduleGroups(rc.moduleDef("module_a"), "resident");
  assert.equal(groups.find((g) => g.key === "P2").disabled, true);
  rc.closeCardConfigDrawer();
  assert.ok(Array.isArray(toasts));
});

test("payloads: daily sends modules only; write keeps legacy payload and confirmation", () => {
  const { rc, state, window: win, toasts } = createHarness();
  const body = win.buildRunRequest({});
  assert.deepEqual(Object.keys(body).sort(), ["intensity", "modules", "scenarioId", "seed"]);
  assert.equal(body.scenarioId, "daily-readonly");
  assert.equal(body.intensity, "standard");
  assert.equal(body.seed, 20261222);
  assert.equal(body.modules.length, 4);
  body.modules.forEach((mod) => assert.deepEqual(Object.keys(mod).sort(), ["concurrency", "macroIds", "moduleId", "userIds"]));
  assert.deepEqual(Array.from(body.modules, (m) => m.moduleId), ["module_a", "module_b", "module_c", "module_d"]);
  assert.deepEqual(Array.from(body.modules, (m) => m.macroIds.length), [44, 27, 16, 74]);
  assert.deepEqual(body.modules.map((m) => [...m.userIds]), state.cardConfig.daily.modules.map((m) => [...m.userIds]), "payload uses configured accounts in order, without random sampling");
  assert.equal(body.modules.reduce((sum, m) => sum + m.userIds.length, 0), 32);
  assert.equal(new Set(body.modules.flatMap((m) => m.userIds)).size, 32);
  assert.equal(body.modules.reduce((sum, m) => sum + m.concurrency, 0), 9);
  body.modules.forEach((m) => { assert.ok(Number.isInteger(m.concurrency)); assert.ok(m.concurrency >= 1 && m.concurrency <= m.userIds.length); });
  assert.equal("userCount" in body, false);
  assert.equal("macroIds" in body, false);

  state.cardConfig.daily.modules[0].macroIds = [];
  assert.equal(win.buildRunRequest({}), null);
  assert.ok(toasts.some((t) => /至少选择 1 个只读宏/.test(t.message)));
  state.cardConfig.daily.modules[0].macroIds = rc.moduleMacroIds(rc.moduleDef("module_a"), "daily");

  state.scenarioId = "write-isolated";
  const write = win.buildRunRequest({ confirmWrites: true });
  assert.equal(write.scenarioId, "write-isolated");
  assert.equal(write.confirmWrites, true);
  assert.equal("modules" in write, false);
  assert.ok(Array.isArray(write.macroIds) && write.macroIds.length === 166);
  assert.equal(write.userCount, state.userCount);
  assert.equal(win.buildRunRequest({}).confirmWrites, undefined);
  state.runConfirm = { scenarioId: "write-isolated", intensity: "light", userCount: 6, macroIds: state.cardConfig.write.macroIds };
  let html = win.renderRunConfirmModal();
  assert.match(html, /确认开始隔离写入实验？/);
  assert.match(html, /data-action="cancel-run-confirm" data-autofocus/);
  assert.match(html, /确认开始隔离写入/);
  state.runConfirm.macroIds = rc.writeMacros().map((m) => m.id);
  const fullHtml = win.renderRunConfirmModal();
  const order = ["新增/创建/复制/添加 61", "修改/保存/扩展 23", "修订/升版 23", "检出/检入/取消检出", "删除/移除/解除关联 43"];
  let last = -1;
  for (const item of order) { const at = fullHtml.indexOf(item); assert.ok(at > last, item); last = at; }
});

test("shared module accounts stay in run payloads while totals count unique accounts once", () => {
  const { rc, state, window: win } = createHarness();
  const dailyShared = state.cardConfig.daily.modules[0].userIds[0];
  state.cardConfig.daily.modules[1].userIds = state.cardConfig.daily.modules[1].userIds.concat([dailyShared]);
  assert.equal(rc.cfgProblem(state.cardConfig.daily, "daily"), "");
  assert.equal(rc.moduleTotals(state.cardConfig.daily, "daily").accounts, 32, "shared account counts once");
  const daily = win.buildRunRequest({});
  assert.ok(daily.modules[1].userIds.includes(dailyShared), "each module keeps its own account membership in the payload");
  assert.equal(new Set(daily.modules.flatMap((m) => m.userIds)).size, 32);

  const residentShared = state.cardConfig.resident.modules[0].userIds[0];
  state.cardConfig.resident.modules[1].userIds = state.cardConfig.resident.modules[1].userIds.concat([residentShared]);
  assert.equal(rc.cfgProblem(state.cardConfig.resident, "resident"), "");
  assert.equal(rc.moduleTotals(state.cardConfig.resident, "resident").accounts, 15);
  const resident = rc.buildResidentRequest();
  assert.ok(resident);
  assert.equal(resident.count, 15, "resident request counts unique participants");
  assert.ok(resident.payload.modules[1].userIds.includes(residentShared));
  assert.equal(new Set(resident.payload.modules.flatMap((m) => m.userIds)).size, 15);
});

test("real catalog without resident-active scenario still enables resident card, settings and start button", () => {
  const { rc, state, window: win } = createHarness();
  assert.equal(win.getScenario("resident-active"), null, "real backend catalog has no resident-active scenario");
  assert.ok(rc.cardReady("resident"), "resident readiness must not depend on resident-active scenario");
  rc.selectWorkbenchCard("resident");
  assert.equal(state.activeCard, "resident");
  let html = win.renderWorkbench();
  assert.doesNotMatch(html, /class="scn-card scn-resident[^"]*unavailable/);
  assert.match(html, /class="scn-card scn-resident selected has-modules"/);
  const residentCard = html.slice(html.indexOf("class=\"scn-card scn-resident"), html.indexOf("class=\"scn-card scn-write"));
  assert.match(residentCard, /aria-disabled="false"/);
  assert.match(residentCard, /data-action="rc-open-config" data-value="resident">设置 ›<\/button>/);
  assert.doesNotMatch(residentCard, /data-action="rc-open-config" data-value="resident" disabled/);
  const startBtn = html.slice(html.indexOf('data-action="rc-start-resident"'), html.indexOf('data-action="rc-start-resident"') + 160);
  assert.doesNotMatch(startBtn, /disabled/);
  assert.match(startBtn, /▶ 开始常驻活跃/);
  assert.equal(rc.cardReady("daily"), true);
  assert.equal(rc.cardReady("write"), true);
  assert.equal(rc.auditIntensityLabel({ taskType: "resident" }), "约 30 分钟（30±6 分钟）");
  const merged = rc.auditMergeTasks([], [{ id: "res-a", status: "running", createdAt: "2026-12-24T02:00:00Z" }]);
  assert.equal(merged[0].intensityLabel, "约 30 分钟（30±6 分钟）");
  // daily and write still depend on their own simulation scenarios
  state.catalog.scenarios.find((s) => s.id === "daily-readonly").ready = false;
  assert.equal(rc.cardReady("daily"), false);
  state.catalog.scenarios.find((s) => s.id === "daily-readonly").ready = true;
  state.catalog.scenarios.find((s) => s.id === "write-isolated").ready = false;
  assert.equal(rc.cardReady("write"), false);
  html = win.renderWorkbench();
  assert.match(html, /class="scn-card scn-write unavailable"/);
  assert.match(html, /data-action="rc-open-config" data-value="write" disabled/);
  state.catalog.scenarios.find((s) => s.id === "write-isolated").ready = true;
  // resident remains available even if a non-resident scenario is temporarily unready
  state.catalog.scenarios.find((s) => s.id === "daily-readonly").ready = false;
  assert.equal(rc.cardReady("resident"), true);
  html = win.renderWorkbench();
  assert.doesNotMatch(html, /class="scn-card scn-resident[^"]*unavailable/);
});
test("resident custom payload uses calibrated module macros and enforces per-module minimums", () => {
  const { rc, state, toasts } = createHarness();
  const req = rc.buildResidentRequest();
  assert.ok(req);
  assert.equal(req.source, "custom");
  assert.equal(req.count, 15);
  assert.equal(req.macroCount, 50);
  assert.deepEqual(Object.keys(req.payload).sort(), ["accountSource", "modules"]);
  assert.equal(req.payload.accountSource, "custom");
  assert.equal(req.payload.modules.length, 4);
  req.payload.modules.forEach((m) => assert.deepEqual(Object.keys(m).sort(), ["concurrency", "macroIds", "moduleId", "userIds"]));
  assert.deepEqual(Array.from(req.payload.modules, (m) => m.macroIds.length), [16, 8, 5, 21]);
  assert.deepEqual(req.payload.modules.map((m) => [...m.userIds]), state.cardConfig.resident.modules.map((m) => [...m.userIds]), "resident payload keeps configured accounts exactly");
  assert.equal(req.payload.modules.reduce((sum, m) => sum + m.userIds.length, 0), 15);
  assert.equal(new Set(req.payload.modules.flatMap((m) => m.userIds)).size, 15);
  req.payload.modules.forEach((m) => { assert.ok(m.concurrency >= 1 && m.concurrency <= m.userIds.length); });
  assert.ok(req.payload.modules.reduce((sum, m) => sum + m.concurrency, 0) <= 64);
  assert.equal(req.payload.modules[0].macroIds.some((id) => id.endsWith("-P01")), false);

  state.cardConfig.resident.modules[0].macroIds = [state.cardConfig.resident.modules[0].macroIds[0]];
  assert.equal(rc.buildResidentRequest(), null);
  assert.ok(toasts.some((t) => /至少选择 2 个已校准只读宏/.test(t.message)));
  assert.equal(rc.cardReady("resident"), false);
  state.cardConfig.resident.modules[0].macroIds = rc.moduleMacroIds(rc.moduleDef("module_a"), "resident");
  assert.ok(rc.cardReady("resident"));
  assert.equal(rc.cfgProblem({ accountSource: "custom", modules: state.cardConfig.resident.modules.map((m, i) => i === 0 ? Object.assign({}, m, { concurrency: m.userIds.length + 1 }) : m) }, "resident").length > 0, true);
});

test("resident daily-sample locks sample modules and sends account-source payload without userIds", async () => {
  const run = sampleRun();
  const { rc, state, window: win, toasts } = createHarness({ runs: [run] });
  state.cardConfig.resident.accountSource = "daily-sample";
  state.cardConfig.resident.dailyRunId = run.id;
  const smods = rc.currentSampleModules();
  assert.equal(smods.length, 4);
  assert.deepEqual(Array.from(smods, (m) => m.userCount), [10, 8, 6, 8]);
  assert.equal(rc.cardReady("resident"), true, "default resident module settings already satisfy the sample counts");
  await rc.openCardConfigDrawer("resident");
  assert.equal(rc.cfgProblem(state.cardConfigUi.draft, "resident"), "");
  const html = rc.renderCardConfigDrawer();
  assert.match(html, /配置常驻模块/);
  assert.match(html, /最近日常样本 · 32 人 · 4 个模块/);
  assert.match(html, /账号与模块已锁定/);
  assert.match(html, /10<\/strong> 人 · 已锁定/);
  assert.match(html, /随样本沿用/);
  assert.match(html, /账号归属来自日常样本 · 已锁定/);
  assert.match(html, /按模块配置并发与宏/);
  assert.match(html, /账号池与全局槽/);
  assert.match(html, /自动匹配/);
  assert.match(html, /全局在线槽 ≥32/);
  assert.match(html, /原设置 15，停止常驻后恢复/);
  assert.match(html, /30±6 分钟/);
  assert.match(html, /共 50 个/);
  assert.equal(/data-action="cfg-open-module-accounts"/.test(html), false);
  assert.match(html, /<span>账号人数<\/span>/);
  assert.equal(html.includes("data-module-account-count="), false, "locked sample account counts are readonly");
  assert.match(html, /cfg-account-count-readonly/);
  assert.match(html, /aria-label="模块 A账号人数 10 人，已锁定"/);
  assert.match(html, /data-module-concurrency="module_a"/);
  rc.applyCardConfig();
  assert.equal(state.cardConfig.resident.accountSource, "daily-sample");
  assert.equal(rc.cardReady("resident"), true);
  const req = rc.buildResidentRequest();
  assert.ok(req);
  assert.equal(req.source, "daily-sample");
  assert.equal(req.count, 32);
  assert.equal(req.macroCount, 50);
  assert.deepEqual(Object.keys(req.payload).sort(), ["accountSource", "dailyRunId", "modules"]);
  assert.equal(req.payload.accountSource, "daily-sample");
  assert.equal(req.payload.dailyRunId, "sim-daily-1");
  assert.equal(req.payload.modules.length, 4);
  req.payload.modules.forEach((m) => { assert.deepEqual(Object.keys(m).sort(), ["concurrency", "macroIds", "moduleId"]); assert.equal("userIds" in m, false); assert.ok(m.concurrency >= 1); assert.ok(m.macroIds.length >= 2); });
  assert.equal(req.payload.modules.reduce((sum, m) => sum + m.concurrency, 0), 8);
  assert.equal(req.payload.modules[0].concurrency, 2);
  assert.match(win.renderWorkbench(), /沿用日常样本 · 32 人/);

  // fallback: list item without modules -> fetch snapshot detail
  const noModules = sampleRun({ modules: undefined });
  delete noModules.modules;
  const detail = { id: noModules.id, config: { modules: buildSampleModules() } };
  const fallback = createHarness({ runs: [noModules], runDetails: { [noModules.id]: detail } });
  assert.equal(fallback.rc.currentSampleModules().length, 0);
  const loaded = await fallback.rc.ensureDailySampleDetail();
  assert.ok(loaded && loaded.id === noModules.id);
  assert.equal(fallback.rc.currentSampleModules().length, 4);
  fallback.state.cardConfig.resident.accountSource = "daily-sample";
  assert.equal(fallback.rc.cfgProblem(fallback.state.cardConfig.resident, "resident"), "");
  assert.equal(fallback.rc.cardReady("resident"), true);
  // before the snapshot detail is available, the sample cannot be locked yet
  const pending = createHarness({ runs: [noModules], runDetails: { [noModules.id]: detail } });
  pending.state.cardConfig.resident.accountSource = "daily-sample";
  assert.match(pending.rc.cfgProblem(pending.state.cardConfig.resident, "resident"), /无法沿用/);
  assert.equal(pending.rc.cardReady("resident"), false);
  assert.ok(fallback.context.apiCalls.some((c) => c.url === "/api/sim/runs/" + noModules.id));

  const tooBig = createHarness({ runs: [sampleRun({ userCount: 65 })] });
  tooBig.state.cardConfig.resident.accountSource = "daily-sample";
  assert.match(tooBig.rc.cfgProblem(tooBig.state.cardConfig.resident, "resident"), /超过常驻上限 64/);
  assert.equal(tooBig.rc.cardReady("resident"), false);

  const oldSample = createHarness({ runs: [{ id: "sim-old", scenarioId: "daily-readonly", status: "completed", userCount: 16 }] });
  oldSample.state.cardConfig.resident.accountSource = "daily-sample";
  assert.match(oldSample.rc.cfgProblem(oldSample.state.cardConfig.resident, "resident"), /无法沿用/);
  const beforeActive = oldSample.state.activeCard;
  await oldSample.rc.useDailySample();
  assert.equal(oldSample.state.activeCard, beforeActive);
  assert.ok(oldSample.toasts.some((t) => /无法沿用/.test(t.message)));
  await fallback.rc.useDailySample();
  assert.equal(fallback.state.activeCard, "resident");
  assert.equal(fallback.state.cardConfig.resident.accountSource, "daily-sample");
  assert.ok(fallback.toasts.some((t) => /账号与模块已锁定/.test(t.message)));
  assert.ok(Array.isArray(toasts));
});

test("workbench cards, control strip and action bar show module summaries and batch cadence copy", () => {
  const { rc, state, window: win } = createHarness();
  let html = win.renderWorkbench();
  for (const text of ["日常只读活跃", "常驻活跃", "隔离写入实验", "4 个模块 · 161 个只读宏", "32 人 · 并发合计 9", "4 个模块 · 50 个已校准", "自定义分配 · 15 人", "30±6 分钟", "账号人数", "模块并发合计", "9 / 64"]) assert.ok(html.includes(text), text);
  for (const name of ["模块 A", "模块 B", "模块 C", "模块 D"]) assert.equal(html.includes(name), false, "overview cards no longer list modules; " + name + " stays in drawers/running panel");
  assert.match(html, /data-action="rc-open-config" data-value="daily"/);
  assert.match(html, /data-action="rc-open-config" data-value="resident"/);
  assert.match(html, /模块设置 ›/);
  assert.match(html, /并发合计 9 \/ 64/);
  assert.match(html, /开始只读模拟/);
  assert.match(html, /日常查询节律；每人 5 步。/);
  assert.match(html, /data-action="start-run"[^>]*>▶ 开始只读模拟/);

  rc.selectWorkbenchCard("resident");
  assert.equal(state.activeCard, "resident");
  assert.equal(state.scenarioId, "daily-readonly");
  assert.equal(state.userCount, 15);
  html = win.renderWorkbench();
  assert.match(html, /每批间隔 30±6 分钟随机轮转/);
  assert.match(html, /每批开始间隔 30±6 分钟，各模块每次各取 N 个账号执行 1 个所属模块只读宏/);
  assert.match(html, /账号池轮完一遍自动结束/);
  assert.match(html, /在线槽自动匹配/);
  assert.match(html, /开始常驻活跃/);
  assert.match(html, /全局在线槽自动匹配为 ≥ 15 且 ≤64（当前 15，停止后恢复）/);
  assert.match(html, /data-action="rc-start-resident"/);
  assert.match(html, /已校准/);

  state.cardConfig.daily.modules.forEach((m) => { m.userIds = []; m.enabled = false; });
  rc.selectWorkbenchCard("daily");
  html = win.renderWorkbench();
  assert.match(html, /尚未配置模块、宏与账号；配置完成后可开始只读模拟。/);
  assert.match(html, /data-action="start-run"[^>]*disabled/);
  assert.match(html, /data-action="rc-open-config" data-value="daily">设置 ›/);
  assert.equal(rc.cardReady("daily"), false);

  rc.selectWorkbenchCard("write");
  html = win.renderWorkbench();
  assert.match(html, /隔离写入实验/);
  assert.match(html, /166 个隔离写入宏 · 5 类写入/);
  assert.match(html, /开始写入实验/);
  assert.match(html, /高级设置 ›/);
});

test("resident running panel shows module concurrency summary, module column, countdown and resume action", () => {
  const { rc, state } = createHarness();
  const sample = buildSampleModules();
  const due = new Date(Date.now() + (6 * 60 + 12) * 1000).toISOString();
  const accounts = [
    { userId: "user-01", displayName: "成员01", role: "业务工程师", moduleId: "module_a", moduleName: "模块 A", status: "active", sessionOnline: true, nextDueAt: due, lastMacroTitle: "通用只读查询", lastActivityAt: "2026-12-24T02:00:00Z", lastResult: "completed", lastDurationMs: 4800, activitiesCompleted: 6, activitiesFailed: 0 },
    { userId: "user-02", displayName: "成员02", role: "审核员", moduleId: "module_b", moduleName: "模块 B", status: "active", sessionOnline: true, nextDueAt: due, lastMacroTitle: "通用查询", lastActivityAt: "2026-12-24T02:00:00Z", lastResult: "completed", lastDurationMs: 6800, activitiesCompleted: 5 },
    { userId: "user-03", displayName: "成员03", role: "数字化工程师", moduleId: "module_c", moduleName: "模块 C", status: "needs_attention", sessionOnline: false, error: "登录已失效", lastActivityAt: "2026-12-24T01:59:00Z", lastResult: "failed", activitiesCompleted: 4, activitiesFailed: 1 },
    { userId: "user-04", displayName: "成员04", role: "业务工程师", moduleId: "module_d", moduleName: "模块 D", status: "active", sessionOnline: true, nextDueAt: due, lastMacroTitle: "通用查询", lastActivityAt: "2026-12-24T02:00:00Z", lastResult: "completed", lastDurationMs: 6300, activitiesCompleted: 5 },
    { userId: "user-05", displayName: "成员05", role: "业务工程师", moduleId: "module_d", moduleName: "模块 D", status: "needs_attention", sessionOnline: false, error: "验证码待处理", lastActivityAt: "2026-12-24T01:58:00Z", lastResult: "failed", activitiesCompleted: 3, activitiesFailed: 1 },
    { userId: "user-06", displayName: "成员06", role: "财务审核", moduleId: "module_a", moduleName: "模块 A", status: "waiting", sessionOnline: false, nextDueAt: due, activitiesCompleted: 2 },
  ];
  const modulesSummary = [
    { moduleId: "module_a", moduleName: "模块 A", concurrency: 2, online: 2, executing: 1, waiting: 1 },
    { moduleId: "module_b", moduleName: "模块 B", concurrency: 2, online: 1, executing: 1, waiting: 0 },
    { moduleId: "module_c", moduleName: "模块 C", concurrency: 1, online: 0, executing: 0, waiting: 0 },
    { moduleId: "module_d", moduleName: "模块 D", concurrency: 2, online: 1, executing: 1, waiting: 0 },
  ];
  const snap = {
    run: { id: "res-1", status: "running", accountSource: "daily-sample", poolSize: 6, onlineAccounts: 4, concurrencyTotal: 7, currentMaxBrowsers: 6, originalMaxBrowsers: 15, raisedMaxBrowsers: 6, elapsedMs: 8040000, lastActivityAt: "2026-12-24T02:00:00Z", config: { modules: sample.map((m, i) => ({ moduleId: m.moduleId, moduleName: m.moduleName, concurrency: [2, 2, 1, 2][i], macroIds: m.macroIds, userIds: m.userIds })) } },
    config: { modules: sample.map((m, i) => ({ moduleId: m.moduleId, moduleName: m.moduleName, concurrency: [2, 2, 1, 2][i], macroIds: m.macroIds, userIds: m.userIds })) },
    modules: modulesSummary,
    accounts,
  };
  state.view = "resident"; state.resident = snap; state.page = "workbench";
  let html = rc.renderResidentRunning();
  for (const text of ["常驻活跃运行中。", "模块并发合计", "在线账号", "全局在线槽", "累计活动", "模块并发摘要", "模块 A", "模块 B", "模块 C", "模块 D", "在线 2 / 2", "在线 1 / 2", "执行中", "1 / 2", "名额余 1", "名额空闲 1", "恢复账号", "06 分 12 秒后", "每批按各模块并发 N 各取 N 个账号", "已运行", "账号池轮完一整遍后自动结束", "下一批倒计时", "同时限制登录账号与执行宏", "仅本批选中账号登录并执行，任务完成后保留至下一批开始前退出登录"]) assert.ok(html.includes(text), text);
  assert.match(html, /7<\/strong><span>\/ 64<\/span>/);
  assert.match(html, /3<\/strong><span>\/ 6 人<\/span>/);
  assert.match(html, /原设置 15 · 停止常驻后恢复/);
  assert.match(html, /此刻执行中 3 · 同时限制登录账号与执行宏/);
  assert.match(html, /合计 7 \/ 64/);
  assert.match(html, /data-action="rc-resident-resume-account" data-value="user-03"/);
  assert.match(html, /data-action="rc-resident-resume-account" data-value="user-05"/);
  assert.match(html, /今天 10:00 · 成功 · 4.8 秒/);
  assert.match(html, /今天 10:00<\/span>|今天 10:00 /);
  assert.match(html, /<span>模块<\/span>/);
  assert.match(html, /模块 A<\/span><\/div><div class="resident-status-cell">/);
  assert.match(html, /2 个需处理 · 其余按批次登录/);
  assert.match(html, /data-action="rc-resident-pause"/);
  assert.match(html, /data-action="rc-resident-stop"/);

  // fallback when backend omits top-level modules summary
  const fallback = clone(snap); delete fallback.modules;
  state.resident = fallback;
  html = rc.renderResidentRunning();
  assert.match(html, /模块并发摘要/);
  assert.match(html, /合计 7 \/ 64/);
  assert.match(html, /在线 1 \/ 2/);
  assert.match(html, /模块 A/);
  state.resident = snap;

  // sidebar reflects automatic online slot matching
  const sidebar = rc.renderSidebar();
  assert.match(sidebar, /常驻在线槽自动匹配/);
  assert.match(sidebar, /启动前原设置：15 个在线槽/);
  assert.match(sidebar, /停止常驻后恢复原设置/);
  assert.match(sidebar, /模块并发合计/);
  assert.match(sidebar, /7 \/ 64/);
  assert.match(sidebar, /全局在线槽/);
  assert.match(sidebar, /自动匹配/);
  assert.match(sidebar, /模块并发 N 同时限制同时登录的账号与同时执行的宏/);
  assert.equal(/data-action="rc-open-concurrency"/.test(sidebar), false);

  state.residentConfirm = { payload: { accountSource: "daily-sample", modules: [{ moduleId: "module_a", concurrency: 3, macroIds: ["a", "b"] }, { moduleId: "module_b", concurrency: 2, macroIds: ["a", "b"] }, { moduleId: "module_c", concurrency: 2, macroIds: ["a", "b"] }, { moduleId: "module_d", concurrency: 2, macroIds: ["a", "b"] }] }, count: 32, macroCount: 50, source: "daily-sample" };
  let confirm = rc.renderResidentConfirmModal();
  assert.match(confirm, /确认让 32 个账号开始常驻活跃？/);
  assert.match(confirm, /模块并发/);
  assert.match(confirm, /并发合计 9 \/ 64（同时限制同时登录的账号与执行的宏）/);
  assert.match(confirm, /自动匹配为 ≥32 且 ≤64（本次 32）/);
  assert.match(confirm, /30±6 分钟/);
  assert.match(confirm, /24–36 分钟/);
  assert.match(confirm, /账号池轮完一整遍后自动结束/);
  assert.match(confirm, /0–60 秒/);
  assert.match(confirm, /data-action="rc-cancel-resident-confirm" data-autofocus/);
  assert.match(confirm, /确认开始常驻活跃/);
  state.residentResumeConfirm = { userId: "user-03", displayName: "成员03", error: "登录已失效", moduleId: "module_c", moduleName: "模块 C" };
  const resume = rc.renderResidentResumeConfirm();
  assert.match(resume, /恢复账号「成员03」？/);
  assert.match(resume, /模块 C（模块归属不变）/);
  assert.match(resume, /恢复后等待后续批次轮转；批次选中时重新登录并执行/);
  assert.match(resume, /已轮过的账号不影响任务结束进度/);
  assert.match(resume, /data-action="rc-cancel-resume-account" data-autofocus/);
});

test("resident custom drawer shares accounts across modules, expands picker and validates caps", async () => {
  const { rc, state, toasts } = createHarness();
  await rc.openCardConfigDrawer("resident");
  let html = rc.renderCardConfigDrawer();
  for (const text of ["配置常驻模块", "沿用日常样本", "自定义分配", "自定义分配账号 · 15 人", "同一账号可跨模块", "按模块配置并发与宏", "账号池 15 / 64 人", "账号池与全局槽", "自动匹配", "全局在线槽 ≥15", "原设置 15，停止常驻后恢复", "30±6 分钟"]) assert.ok(html.includes(text), text);
  assert.match(html, /data-action="cfg-open-module-accounts" data-value="module_a"/);
  assert.match(html, /<span>账号人数<\/span>/);
  assert.match(html, /data-module-account-count="module_a"/);
  assert.match(html, /aria-label="模块 A账号人数"/);
  const modules = state.cardConfigUi.draft.modules;
  assert.deepEqual(Array.from(modules, (m) => m.userIds.length), [4, 4, 4, 3]);
  state.cardConfigUi.accountModuleId = "module_a";
  html = rc.renderCardConfigDrawer();
  assert.match(html, /指定账号 · 模块 A/);
  assert.match(html, /data-action="cfg-toggle-account" data-module="module_a" data-value="user-02"/);
  assert.equal(/cfg-account-row owned|已属 模块 B/.test(html), false, "accounts are not marked as owned by another module");
  rc.toggleDraftAccount("module_a", "user-02");
  assert.equal(modules[0].userIds.includes("user-02"), true, "an account may be reused by another module");
  rc.toggleDraftAccount("module_d", "user-02");
  assert.equal(modules[3].userIds.includes("user-02"), true, "the same account may join several modules");
  assert.equal(rc.moduleTotals(state.cardConfigUi.draft, "resident").accounts, new Set(modules.flatMap((m) => m.userIds)).size, "pool count is deduplicated");
  assert.equal(modules[1].userIds.includes("user-02"), true, "the original module keeps its account");
  const ownedBefore = modules[0].userIds.length;
  rc.toggleDraftAccount("module_a", "user-05");
  assert.equal(modules[0].userIds.length, ownedBefore - 1);
  assert.equal(modules[0].userIds.includes("user-05"), false);
  rc.toggleDraftAccount("module_a", "user-x1");
  assert.equal(modules[0].userIds.includes("user-x1"), false);
  assert.ok(toasts.some((t) => /不存在/.test(t.message)));

  // pool cap 64 is unique accounts: fill 16 each, adding a brand-new account is rejected but reusing one is allowed
  const pool = Array.from({ length: 70 }, (_, i) => "user-" + String(i + 1).padStart(2, "0"));
  modules.forEach((m, i) => { m.userIds = pool.slice(i * 16, (i + 1) * 16); m.concurrency = 2; m.enabled = true; });
  const totalUnique = new Set(modules.flatMap((m) => m.userIds)).size;
  assert.equal(totalUnique, 64);
  rc.toggleDraftAccount("module_a", "user-65");
  assert.equal(modules[0].userIds.includes("user-65"), false);
  assert.ok(toasts.some((t) => /最多 64 人/.test(t.message)));
  rc.toggleDraftAccount("module_b", "user-01");
  assert.equal(modules[1].userIds.includes("user-01"), true, "an account already in the shared pool can join another module without increasing the unique count");
  assert.equal(new Set(modules.flatMap((m) => m.userIds)).size, 64);
  // concurrency stepper stays within account count and 64
  modules[0].concurrency = 16;
  rc.adjustDraftConcurrency("module_a", 1);
  assert.equal(modules[0].concurrency, 16);
  rc.adjustDraftConcurrency("module_a", -1);
  assert.equal(modules[0].concurrency, 15);
  rc.closeCardConfigDrawer();

  // sample tab without a daily run shows a warning and blocks apply
  await rc.openCardConfigDrawer("resident");
  state.cardConfigUi.draft.accountSource = "daily-sample";
  rc.syncDraftWithSample(state.cardConfigUi.draft);
  html = rc.renderCardConfigDrawer();
  assert.match(html, /还没有已完成的日常只读活跃任务/);
  assert.match(html, /data-action="apply-card-config" disabled/);
  assert.match(rc.cfgProblem(state.cardConfigUi.draft, "resident"), /无法沿用样本/);
  rc.closeCardConfigDrawer();
});

test("manual account selection shares accounts, clamps concurrency and excludes empty modules", async () => {
  const { rc, state, window: win } = createHarness();
  await rc.openCardConfigDrawer("daily");
  const draft = state.cardConfigUi.draft;
  const base = draft.modules[0];
  assert.deepEqual(Array.from(base.userIds), ["user-01", "user-05", "user-09", "user-13", "user-17", "user-21", "user-25", "user-29"]);
  assert.equal(base.concurrency, 3);
  rc.adjustDraftAccountCount("module_a", 1);
  assert.equal(base.userIds.length, 9);
  assert.equal(base.userIds[8], "user-02", "stepper + fills the first available account in pool order, including shared accounts");
  assert.equal(base.concurrency, 3, "increasing accounts preserves concurrency");
  assert.equal(rc.setDraftConcurrencyValue("module_a", "8"), true);
  for (let i = 0; i < 4; i += 1) rc.toggleDraftAccount("module_a", base.userIds[base.userIds.length - 1]);
  assert.equal(base.userIds.length, 5);
  assert.equal(base.concurrency, 5, "manual removal clamps concurrency to account count");
  assert.equal(draft.modules[1].userIds.includes("user-02"), true, "the other module keeps its shared account");
  rc.toggleDraftAccount("module_a", "user-33");
  assert.ok(base.userIds.includes("user-33"), "explicit selection can add a freed account");
  assert.equal(new Set(draft.modules.flatMap((m) => m.userIds)).size, 30);
  rc.toggleDraftAccount("module_a", "user-33");
  assert.equal(base.userIds.includes("user-33"), false);
  const html = rc.renderCardConfigDrawer();
  assert.match(html, /data-module-account-count="module_a"/);
  assert.match(html, /data-action="cfg-module-accounts-inc" data-value="module_a"/);
  assert.match(html, /data-action="cfg-open-module-accounts" data-value="module_a">指定账号 ›<\/button>/);
  assert.equal(rc.setDraftConcurrencyValue("module_a", "0"), false);
  assert.equal(rc.setDraftConcurrencyValue("module_a", "65"), false);
  assert.equal(rc.setDraftConcurrencyValue("module_a", "abc"), false);
  assert.equal(base.concurrency, 5);
  assert.equal(rc.setDraftAccountCount("module_a", "0"), true);
  assert.equal(base.userIds.length, 0);
  assert.equal(base.enabled, false);
  assert.equal(base.concurrency, 1, "zero accounts disable concurrency editing");
  const zeroRow = rc.renderCardConfigDrawer().slice(rc.renderCardConfigDrawer().indexOf('data-module-row="module_a"'), rc.renderCardConfigDrawer().indexOf('data-module-row="module_b"'));
  assert.match(zeroRow, /id="cfg-account-count-module_a"[^>]*value="0"/);
  assert.match(zeroRow, /id="cfg-concurrency-module_a"[^>]*disabled/);
  assert.match(zeroRow, /placeholder="—"/);
  assert.match(zeroRow, /未启用/);
  assert.equal(rc.cfgProblem(state.cardConfigUi.draft, "daily"), "");
  rc.applyCardConfig();
  assert.equal(state.cardConfigUi.open, false);
  assert.equal(state.cardConfig.daily.modules[0].userIds.length, 0);
  assert.equal(state.cardConfig.daily.modules[0].concurrency, 1);
  const body = win.buildRunRequest({});
  assert.ok(body);
  assert.equal(body.modules.length, 3, "zero-person module is excluded from payload");
  assert.equal(body.modules.some((m) => m.moduleId === "module_a"), false);
  assert.equal(body.modules.reduce((sum, m) => sum + m.userIds.length, 0), 24);
});

test("account count stepper respects the available account pool when the 64 cap is not reached", async () => {
  const { rc, state, toasts } = createHarness({ moduleAccounts: buildAccounts().slice(0, 20) });
  await rc.openCardConfigDrawer("daily");
  const draft = state.cardConfigUi.draft;
  const base = draft.modules[0];
  assert.equal(base.userIds.length, 5);
  assert.equal(draft.modules.reduce((sum, m) => sum + m.userIds.length, 0), 20);
  assert.equal(rc.draftModuleMaxAccountCount("module_a"), 20, "any account in the pool can join this module");
  rc.adjustDraftAccountCount("module_a", 1);
  assert.equal(base.userIds.length, 6);
  assert.equal(base.userIds[5], "user-02", "stepper + fills shared accounts from the pool in order");
  assert.equal(rc.moduleTotals(draft, "daily").accounts, 20, "shared accounts do not grow the unique pool");
  assert.equal(rc.setDraftAccountCount("module_a", "4"), true);
  assert.equal(base.userIds.length, 4);
  assert.equal(rc.draftModuleMaxAccountCount("module_a"), 20);
  assert.equal(rc.setDraftAccountCount("module_a", "5"), true);
  assert.equal(base.userIds.length, 5, "raising the count refills from the shared pool in order");
  assert.deepEqual(Array.from(base.userIds), ["user-01", "user-05", "user-09", "user-13", "user-02"]);
  assert.equal(new Set(draft.modules.flatMap((m) => m.userIds)).size, 19, "shrinking drops only accounts not shared elsewhere");
  rc.closeCardConfigDrawer();
});

test("a transient account list failure keeps saved module accounts and later retries", async () => {
  const options = { skipEnsure: true, moduleAccounts: null, accountsError: true, savedV2: configuredPrefs() };
  const { rc, state } = createHarness(options);
  rc.ensureCardConfigs();
  rc.syncModuleAccountsIntoConfigs();
  assert.equal(state.cardConfig.daily.modules[0].userIds.length, 8, "saved accounts survive before the pool loads");
  await rc.openCardConfigDrawer("daily");
  assert.equal(state.moduleAccounts, null);
  assert.ok(state.cardConfigUi.accountsError);
  assert.equal(state.cardConfig.daily.modules[0].userIds.length, 8, "read failure must not sanitize saved accounts against an empty pool");
  assert.equal(state.cardConfigUi.draft.modules.reduce((sum, m) => sum + m.userIds.length, 0), 32);
  state.cardConfigUi.accountModuleId = "module_a";
  const failedHtml = rc.renderCardConfigDrawer();
  assert.match(failedHtml, /账号清单读取失败/);
  assert.equal(/data-action="cfg-toggle-account"/.test(failedHtml), false, "no account rows while the list is unavailable");
  options.accountsError = false;
  await rc.openCardConfigDrawer("daily");
  assert.ok(Array.isArray(state.moduleAccounts));
  assert.equal(state.cardConfigUi.accountsError, "");
  assert.equal(state.cardConfig.daily.modules[0].userIds.length, 8);
  assert.equal(state.cardConfigUi.draft.modules.reduce((sum, m) => sum + m.userIds.length, 0), 32);
  state.cardConfigUi.accountModuleId = "module_a";
  assert.match(rc.renderCardConfigDrawer(), /data-action="cfg-toggle-account"/);
  rc.closeCardConfigDrawer();
});

test("cards expose clickable account/concurrency stats, all three render full-width spark bars without text module breakdown", () => {
  const { rc, window: win } = createHarness();
  let html = win.renderWorkbench();
  const parts = html.split('<div class="scn-card ');
  assert.equal(parts.length, 4);
  for (const [index, key] of [[1, "daily"], [2, "resident"], [3, "write"]]) {
    const card = parts[index];
    assert.match(card, /class="scn-spark-bars"/, key + " spark bars");
    assert.equal((card.match(/class="scn-spark-bar"/g) || []).length, 40, key + " bar count");
    assert.doesNotMatch(card, /scn-module-list|module-chip/, key + " has no text module breakdown");
  }
  assert.match(parts[1], /class="scn-stat-value scn-stat-link" data-action="rc-open-config" data-value="daily" aria-label="调整日常只读活跃账号人数（当前 32 人）"/);
  assert.match(parts[1], /class="scn-stat-value scn-stat-link" data-action="rc-open-config" data-value="daily" aria-label="调整日常只读活跃模块并发（当前 9 \/ 64）"/);
  assert.match(parts[2], /class="scn-stat-value scn-stat-link" data-action="rc-open-config" data-value="resident" aria-label="调整常驻活跃账号池（当前 15 人）"/);
  assert.match(parts[2], /class="scn-stat-value scn-stat-link" data-action="rc-open-config" data-value="resident" aria-label="调整常驻活跃模块并发（当前 8 \/ 64）"/);
  assert.equal((html.match(/scn-module-list|module-chip/g) || []).length, 0, "overview cards no longer render text module breakdown");
  assert.match(html, /class="module-strip-main module-strip-link" data-action="rc-open-config" data-value="daily" aria-label="调整日常只读活跃账号人数与模块并发（当前 32 人，并发合计 9 \/ 64）"/);
  assert.match(html, /<span class="module-strip-edit">调整 ›<\/span>/);
  rc.selectWorkbenchCard("resident");
  html = win.renderWorkbench();
  assert.match(html, /class="module-strip-main module-strip-link" data-action="rc-open-config" data-value="resident" aria-label="调整常驻活跃账号人数与模块并发（当前 15 人，并发合计 8 \/ 64）"/);
  const parts2 = html.split('<div class="scn-card ');
  assert.doesNotMatch(parts2[1], /scn-module-list|module-chip/);
  assert.doesNotMatch(parts2[2], /scn-module-list|module-chip/);
  assert.match(parts2[1], /class="scn-spark-bars"/);
  assert.match(parts2[2], /class="scn-spark-bars"/);
  // continuous CSS guarantees
  assert.match(cssSource, /\.scn-spark-bars \{[^}]*width: 100%/);
  assert.match(cssSource, /\.scn-spark-bar \{[^}]*flex: 1 1 0/);
  assert.match(cssSource, /\.scn-spark-bar \{[^}]*width: auto/);
  assert.match(cssSource, /html\.desktop-shell \.scn-spark-bar \{[^}]*flex: 1 1 0/);
  assert.match(cssSource, /\.drawer-panel\.card-config-drawer \{ animation: none; \}/);
  assert.match(cssSource, /\.scn-stat-link \{/);
  assert.match(cssSource, /\.module-strip-link \{/);
});
test("module account panel exposes Excel upload, paste toggle and hidden file input", async () => {
  const { rc, state, window: win } = createHarness();
  await rc.openCardConfigDrawer("daily");
  state.cardConfigUi.accountModuleId = "module_a"; state.cardConfigUi.macroModuleId = "";
  let html = win.renderCardConfigDrawer();
  assert.match(html, /指定账号 · 模块 A/);
  assert.match(html, /已选 8 人 · 账号池 32 \/ 64/);
  assert.match(html, /id="cfg-account-search"[^>]*placeholder="搜索姓名、角色或账号"/);
  assert.match(html, /data-action="cfg-module-accounts-upload" data-value="module_a"[^>]*><span class="cfg-tool-icon" aria-hidden="true">↑<\/span>上传 Excel<\/button>/);
  assert.match(html, /data-action="cfg-module-accounts-paste-toggle" data-value="module_a"[^>]*aria-expanded="false"[^>]*>粘贴名单<\/button>/);
  assert.match(html, /<input id="cfg-module-accounts-upload-input"[^>]*type="file"[^>]*accept="\.xlsx,\.xls,\.csv,\.tsv"/);
  assert.match(html, /class="sr-only cfg-account-file-input"/);
  assert.match(html, /按账号或姓名批量选中本模块账号；其他模块的账号选择不受影响。/);
  assert.equal((html.match(/class="cfg-account-row/g) || []).length, 70);
  assert.match(html, /data-action="cfg-toggle-account" data-module="module_a" data-value="user-02"/);
  assert.doesNotMatch(html, /已属 模块 B|cfg-account-row owned/);
  rc.toggleModuleAccountPasteEditor("module_a");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "module_a");
  assert.equal(state.focusRequest, "#cfg-account-paste-input");
  html = win.renderCardConfigDrawer();
  assert.match(html, /id="cfg-account-paste-panel"/);
  assert.match(html, /id="cfg-account-paste-input"/);
  assert.match(html, /粘贴账号名单/);
  assert.match(html, /每行一个账号或姓名，或从 Excel 复制含“账号\/姓名”表头的列/);
  assert.match(html, /data-action="cfg-module-accounts-read-clipboard"[^>]*>读取剪贴板<\/button>/);
  assert.match(html, /data-action="cfg-module-accounts-paste-submit"[^>]*>解析并选中<\/button>/);
  assert.match(html, /支持 Ctrl\+V \/ Ctrl\+Enter/);
  assert.match(html, /aria-expanded="true"/);
  assert.equal((html.match(/class="cfg-account-row/g) || []).length, 70, "list remains visible while pasting");
  assert.equal(/按账号列批量选中本模块账号/.test(html), false);
  state.cardConfigUi.accountPasteText = '账号\n<b>user-33</b> & "x"';
  html = win.renderCardConfigDrawer();
  assert.match(html, /&lt;b&gt;user-33&lt;\/b&gt; &amp; &quot;x&quot;/);
  assert.equal(state.focusRequest, "#cfg-account-paste-input");
  rc.toggleModuleAccountPasteEditor("module_a");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "");
  assert.equal(state.cardConfigUi.accountPasteText, "");
  assert.match(String(state.focusRequest), /cfg-module-accounts-paste-toggle/);
  rc.closeCardConfigDrawer();
});

test("match result replaces only the current module, allows shared accounts and undo restores", async () => {
  const { rc, state, window: win } = createHarness();
  await rc.openCardConfigDrawer("daily");
  state.cardConfigUi.accountModuleId = "module_a"; state.cardConfigUi.macroModuleId = "";
  const draft = state.cardConfigUi.draft;
  const base = draft.modules[0];
  const originalBase = Array.from(base.userIds);
  const otherBefore = JSON.parse(JSON.stringify(draft.modules.slice(1).map((m) => m.userIds)));
  const result = { matchedUserIds: ["user-33", "user-02", "user-x1", "user-01"], matchedCount: 4, rowCount: 7, duplicateCount: 1, ambiguousCount: 2, missingCount: 1 };
  const applied = rc.applyModuleAccountMatchResult("module_a", result, { source: "paste" });
  assert.equal(applied, true);
  assert.deepEqual(Array.from(base.userIds), ["user-33", "user-02", "user-01"]);
  assert.equal(base.enabled, true);
  assert.equal(base.concurrency, 3, "concurrency is clamped to min(old N, available count)");
  assert.deepEqual(JSON.parse(JSON.stringify(draft.modules.slice(1).map((m) => m.userIds))), otherBefore, "other modules are untouched");
  assert.deepEqual(Array.from(base.macroIds), Array.from(rc.moduleMacroIds(rc.moduleDef("module_a"), "daily")), "macros are untouched");
  assert.equal(state.cardConfigUi.accountBatchUndo.moduleId, "module_a");
  assert.deepEqual(Array.from(state.cardConfigUi.accountBatchUndo.userIds), originalBase);
  assert.equal(state.cardConfigUi.accountBatchUndo.concurrency, 3);
  assert.equal(state.cardConfigUi.accountBatchUndo.enabled, true);
  const info = state.cardConfigUi.accountBatchResult;
  assert.equal(info.source, "paste");
  assert.equal(info.label, "粘贴名单");
  assert.equal(info.selectedCount, 3);
  assert.equal(info.ownedCount, 0);
  assert.equal(info.unavailableCount, 1);
  assert.equal(info.missingCount, 1);
  assert.equal(info.ambiguousCount, 2);
  assert.equal(info.unmatchedCount, 4);
  assert.equal(info.duplicateCount, 1);
  assert.equal(info.previousCount, 8);
  assert.equal(state.cardConfigUi.accountPasteText, "");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "");
  assert.equal(state.cardConfigUi.accountBatchError, "");
  assert.match(String(state.focusRequest), /cfg-module-accounts-undo/);
  let html = win.renderCardConfigDrawer();
  assert.match(html, /data-account-batch-result="paste"/);
  assert.match(html, /class="cfg-batch-source">粘贴名单<\/strong>/);
  assert.match(html, /已匹配并选中 3 人/);
  assert.doesNotMatch(html, /已属其他模块/);
  assert.match(html, /未匹配 4 人/);
  assert.match(html, /title="未找到 1 人 · 姓名重复 2 人 · 不可用 1 人"/);
  assert.match(html, /撤销本次批量选择/);
  assert.equal(/data-action="cfg-module-accounts-paste-submit"/.test(html), false, "result bar replaces paste area");
  assert.match(html, /已替换本模块草稿选择（原 8 人）；其他模块不受影响，点“应用配置”才生效。/);
  assert.match(html, /已选 3 人 · 账号池 26 \/ 64/);
  assert.equal((html.match(/class="cfg-account-row checked/g) || []).length, 3);
  assert.match(html, /class="cfg-account-row checked" data-action="cfg-toggle-account" data-module="module_a" data-value="user-33"/);
  assert.match(html, /class="cfg-account-row checked" data-action="cfg-toggle-account" data-module="module_a" data-value="user-02"/);
  assert.doesNotMatch(html, /class="cfg-account-row owned"/);
  assert.match(html, /class="cfg-account-row checked" data-action="cfg-toggle-account" data-module="module_a" data-value="user-01"/);
  const baseRow = html.slice(html.indexOf('data-module-row="module_a"'), html.indexOf('data-module-row="module_b"'));
  assert.match(baseRow, /aria-label="模块 A账号人数"/);
  assert.match(baseRow, /id="cfg-account-count-module_a"[^>]*value="3"[^>]*data-module-account-count="module_a"/);
  assert.match(baseRow, /id="cfg-concurrency-module_a"[^>]*value="3"[^>]*data-module-concurrency="module_a"/);
  assert.equal(rc.cfgProblem(draft, "daily"), "");
  assert.equal(rc.undoModuleAccountBatch("module_a"), true);
  assert.deepEqual(Array.from(base.userIds), originalBase);
  assert.equal(base.concurrency, 3);
  assert.equal(base.enabled, true);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(state.cardConfigUi.accountBatchError, "");
  assert.match(String(state.focusRequest), /cfg-module-accounts-paste-toggle/);
  html = win.renderCardConfigDrawer();
  assert.equal(/data-account-batch-result/.test(html), false);
  assert.match(html, /按账号或姓名批量选中本模块账号；其他模块的账号选择不受影响。/);
  assert.equal((html.match(/class="cfg-account-row checked/g) || []).length, 8);
  // file source result bar and undo focus
  state.cardConfigUi.accountPasteText = "stale";
  const fileApplied = rc.applyModuleAccountMatchResult("module_a", { matchedUserIds: ["user-36", "user-37", "user-04"], matchedCount: 3, rowCount: 5, duplicateCount: 0, ambiguousCount: 1, missingCount: 1 }, { source: "file", filename: "业务账号名单.xlsx" });
  assert.equal(fileApplied, true);
  assert.deepEqual(Array.from(base.userIds), ["user-36", "user-37", "user-04"]);
  assert.equal(state.cardConfigUi.accountBatchResult.source, "file");
  assert.equal(state.cardConfigUi.accountBatchResult.filename, "业务账号名单.xlsx");
  assert.equal(state.cardConfigUi.accountBatchResult.ownedCount, 0);
  assert.equal(state.cardConfigUi.accountBatchResult.unmatchedCount, 2);
  assert.equal(state.cardConfigUi.accountPasteText, "");
  html = win.renderCardConfigDrawer();
  assert.match(html, /data-account-batch-result="file"/);
  assert.match(html, /业务账号名单\.xlsx/);
  assert.doesNotMatch(html, /已属其他模块/);
  assert.match(html, /未匹配 2 人/);
  assert.equal(rc.undoModuleAccountBatch("module_a"), true);
  assert.deepEqual(Array.from(base.userIds), originalBase);
  assert.match(String(state.focusRequest), /cfg-module-accounts-upload/);
  rc.closeCardConfigDrawer();
});

test("no available match keeps original selection and reports counts without leaking content", async () => {
  const { rc, state, window: win } = createHarness();
  await rc.openCardConfigDrawer("daily");
  state.cardConfigUi.accountModuleId = "module_a";
  const draft = state.cardConfigUi.draft; const base = draft.modules[0];
  const originalIds = Array.from(base.userIds);
  state.cardConfigUi.accountPasteModuleId = "module_a";
  state.cardConfigUi.accountPasteText = "账号\nsecret-password-should-not-echo";
  const applied = rc.applyModuleAccountMatchResult("module_a", { matchedUserIds: ["user-x1", "user-x2"], matchedCount: 2, rowCount: 6, duplicateCount: 1, ambiguousCount: 1, missingCount: 2 }, { source: "paste" });
  assert.equal(applied, false);
  assert.deepEqual(Array.from(base.userIds), originalIds);
  assert.equal(base.concurrency, 3);
  assert.equal(base.enabled, true);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.doesNotMatch(state.cardConfigUi.accountBatchError, /已属其他模块/);
  assert.match(state.cardConfigUi.accountBatchError, /不可用 2 人/);
  assert.match(state.cardConfigUi.accountBatchError, /未找到 2 人/);
  assert.match(state.cardConfigUi.accountBatchError, /姓名重复 1 人/);
  assert.match(state.cardConfigUi.accountBatchError, /原选择未改变/);
  assert.equal(state.cardConfigUi.accountPasteText, "账号\nsecret-password-should-not-echo", "paste text kept for correction");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "module_a");
  assert.equal(state.focusRequest, "#cfg-account-paste-input");
  let html = win.renderCardConfigDrawer();
  assert.doesNotMatch(html, /已属其他模块/);
  assert.equal(html.includes("secret-password-should-not-echo"), true, "textarea value is user input, not echoed in error/toast");
  const errorStart = html.indexOf('class="cfg-batch-error"'); const errorEnd = html.indexOf("</div>", errorStart);
  assert.equal(html.slice(errorStart, errorEnd).includes("secret-password-should-not-echo"), false, "error message never echoes pasted content");
  assert.equal((html.match(/class="cfg-account-row checked/g) || []).length, 8);
  // file source no-match -> focus upload entry, error inline, no undo/result
  state.cardConfigUi.accountPasteModuleId = ""; state.cardConfigUi.accountPasteText = "";
  const appliedFile = rc.applyModuleAccountMatchResult("module_a", { matchedUserIds: [], matchedCount: 0, rowCount: 3, duplicateCount: 0, ambiguousCount: 0, missingCount: 3 }, { source: "file", filename: "nomatch.xlsx" });
  assert.equal(appliedFile, false);
  assert.deepEqual(Array.from(base.userIds), originalIds);
  assert.match(state.cardConfigUi.accountBatchError, /未找到 3 人/);
  assert.match(String(state.focusRequest), /cfg-module-accounts-upload/);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  rc.closeCardConfigDrawer();
});

test("upload and paste helpers call /api/accounts/match, validate input and keep text on failure", async () => {
  const requests = [];
  const matchResult = { matchedUserIds: ["user-33", "user-02", "user-x1"], matchedCount: 3, rowCount: 4, duplicateCount: 1, ambiguousCount: 1, missingCount: 1 };
  const { rc, state, window: win, toasts } = createHarness({ api: async (url, init = {}) => {
    if (url !== "/api/accounts/match") return undefined;
    const body = JSON.parse(init.body || "{}");
    requests.push({ url, method: init.method, body });
    if (body.content && body.content.includes("FAIL")) throw new Error("名单表头需包含“账号”或“姓名”");
    return matchResult;
  } });
  await rc.openCardConfigDrawer("daily");
  state.cardConfigUi.accountModuleId = "module_a";
  // file validation errors do not hit API
  await rc.handleModuleAccountUploadFile({ name: "bad.txt", size: 10, arrayBuffer: async () => new Uint8Array([1]).buffer });
  assert.match(state.cardConfigUi.accountBatchError, /仅支持 Excel/);
  assert.equal(requests.length, 0);
  await rc.handleModuleAccountUploadFile({ name: "empty.xlsx", size: 0, arrayBuffer: async () => new Uint8Array([1]).buffer });
  assert.equal(state.cardConfigUi.accountBatchError, "文件为空");
  await rc.handleModuleAccountUploadFile({ name: "big.xlsx", size: 5 * 1024 * 1024 + 1, arrayBuffer: async () => new Uint8Array([1]).buffer });
  assert.equal(state.cardConfigUi.accountBatchError, "文件不能超过 5 MB");
  assert.equal(requests.length, 0);
  // successful Excel upload sends filename + base64 and applies available match only
  await rc.handleModuleAccountUploadFile({ name: "名单.XLSX", size: 123, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.deepEqual(Object.keys(requests[0].body).sort(), ["contentBase64", "filename"]);
  assert.equal(requests[0].body.filename, "名单.XLSX");
  assert.equal(requests[0].body.contentBase64, "AQID");
  assert.equal(state.cardConfigUi.accountBatchBusy, false);
  const base = state.cardConfigUi.draft.modules[0];
  assert.deepEqual(Array.from(base.userIds), ["user-33", "user-02"]);
  assert.equal(base.concurrency, 2);
  assert.equal(state.cardConfigUi.accountBatchResult.source, "file");
  assert.equal(state.cardConfigUi.accountBatchResult.selectedCount, 2);
  assert.equal(state.cardConfigUi.accountBatchResult.ownedCount, 0);
  assert.equal(state.cardConfigUi.accountBatchResult.unavailableCount, 1);
  assert.equal(state.cardConfigUi.accountBatchResult.unmatchedCount, 3);
  assert.equal(rc.undoModuleAccountBatch("module_a"), true);
  // paste submit sends content only, clears text on success, closes paste editor, clamps concurrency
  state.cardConfigUi.accountPasteModuleId = "module_a";
  state.cardConfigUi.accountPasteText = "账号\nuser-33\nuser-34";
  await rc.submitModuleAccountPaste();
  assert.equal(requests.length, 2);
  assert.deepEqual(Object.keys(requests[1].body), ["content"]);
  assert.equal(requests[1].body.content, "账号\nuser-33\nuser-34");
  assert.deepEqual(Array.from(base.userIds), ["user-33", "user-02"]);
  assert.equal(base.concurrency, 2);
  assert.equal(state.cardConfigUi.accountPasteText, "");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "");
  assert.equal(state.cardConfigUi.accountBatchResult.source, "paste");
  assert.match(String(state.focusRequest), /cfg-module-accounts-undo/);
  // failure keeps pasted text and module selection; inline backend error, focus back to textarea
  state.cardConfigUi.accountPasteModuleId = "module_a";
  state.cardConfigUi.accountPasteText = "FAIL内容";
  await rc.submitModuleAccountPaste();
  assert.equal(requests.length, 3);
  assert.equal(state.cardConfigUi.accountBatchBusy, false);
  assert.equal(state.cardConfigUi.accountPasteText, "FAIL内容");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "module_a");
  assert.equal(state.cardConfigUi.accountBatchError, "名单表头需包含“账号”或“姓名”");
  assert.deepEqual(Array.from(base.userIds), ["user-33", "user-02"]);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(state.focusRequest, "#cfg-account-paste-input");
  let html = win.renderCardConfigDrawer();
  assert.match(html, /class="cfg-batch-error" role="alert">名单表头需包含“账号”或“姓名”<\/div>/);
  assert.match(html, /<textarea id="cfg-account-paste-input"[^>]*>FAIL内容<\/textarea>/);
  // empty and oversized paste do not call API
  state.cardConfigUi.accountPasteText = "   ";
  await rc.submitModuleAccountPaste();
  assert.equal(requests.length, 3);
  assert.match(state.cardConfigUi.accountBatchError, /请先粘贴账号或姓名名单/);
  state.cardConfigUi.accountPasteText = "a".repeat(5 * 1024 * 1024 + 1);
  await rc.submitModuleAccountPaste();
  assert.equal(requests.length, 3);
  assert.match(state.cardConfigUi.accountBatchError, /粘贴内容不能超过 5 MB/);
  assert.equal(state.cardConfigUi.accountPasteModuleId, "module_a");
  // busy disables related controls
  state.cardConfigUi.accountBatchBusy = true; state.cardConfigUi.accountBatchError = ""; state.cardConfigUi.accountPasteText = "x";
  html = win.renderCardConfigDrawer();
  assert.match(html, /正在匹配账号名单…/);
  assert.match(html, /data-action="cfg-module-accounts-upload"[^>]*disabled/);
  assert.match(html, /data-action="cfg-module-accounts-paste-toggle"[^>]*disabled/);
  assert.match(html, /data-action="cfg-module-accounts-read-clipboard"[^>]*disabled/);
  assert.match(html, /data-action="cfg-module-accounts-paste-submit"[^>]*disabled/);
  assert.match(html, /<textarea id="cfg-account-paste-input"[^>]*disabled/);
  state.cardConfigUi.accountBatchBusy = false; state.cardConfigUi.accountPasteText = ""; state.cardConfigUi.accountPasteModuleId = "";
  // clipboard failure toast + focus textarea; success fills textarea without submitting
  win.navigator.clipboard = { readText: async () => { throw new Error("denied"); } };
  state.cardConfigUi.accountPasteText = "keep";
  await rc.readModuleAccountClipboard();
  assert.ok(toasts.some((item) => /读取剪贴板失败/.test(item.message)));
  assert.equal(state.cardConfigUi.accountPasteModuleId, "module_a");
  assert.equal(state.cardConfigUi.accountPasteText, "keep");
  assert.equal(state.focusRequest, "#cfg-account-paste-input");
  win.navigator.clipboard = { readText: async () => "账号\nuser-35" };
  const beforeClip = requests.length;
  await rc.readModuleAccountClipboard();
  assert.equal(state.cardConfigUi.accountPasteText, "账号\nuser-35");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "module_a");
  assert.equal(state.focusRequest, "#cfg-account-paste-input");
  assert.equal(requests.length, beforeClip, "reading clipboard never auto-submits");
  rc.closeCardConfigDrawer();
});

test("manual account/concurrency edits clear stale batch result and undo; close and paste Esc reset state", async () => {
  const { rc, state, window: win } = createHarness();
  await rc.openCardConfigDrawer("daily");
  state.cardConfigUi.accountModuleId = "module_a";
  const draft = state.cardConfigUi.draft; const base = draft.modules[0];
  const applyOne = (ids) => rc.applyModuleAccountMatchResult("module_a", { matchedUserIds: ids, matchedCount: ids.length, rowCount: ids.length, duplicateCount: 0, ambiguousCount: 0, missingCount: 0 }, { source: "paste" });
  assert.equal(applyOne(["user-33", "user-34"]), true);
  assert.ok(state.cardConfigUi.accountBatchResult && state.cardConfigUi.accountBatchUndo);
  assert.equal(rc.setDraftConcurrencyValue("module_a", "1"), true);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(base.concurrency, 1);
  assert.equal(applyOne(["user-33", "user-34"]), true);
  rc.toggleDraftAccount("module_a", "user-35");
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(base.userIds.includes("user-35"), true);
  assert.equal(applyOne(["user-33"]), true);
  rc.adjustDraftAccountCount("module_a", -1);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(base.userIds.length, 0);
  assert.equal(base.enabled, false);
  assert.equal(base.concurrency, 1);
  assert.equal(applyOne(["user-33", "user-34"]), true);
  assert.equal(rc.setDraftAccountCount("module_a", "1"), true);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(base.userIds.length, 1);
  assert.equal(base.concurrency, 1);
  // paste Esc helper clears paste editor state and returns focus to toggle
  state.cardConfigUi.accountBatchResult = { moduleId: "module_a", source: "paste", label: "粘贴名单", selectedCount: 1, ownedCount: 0, unavailableCount: 0, missingCount: 0, ambiguousCount: 0, unmatchedCount: 0, previousCount: 0 };
  state.cardConfigUi.accountPasteModuleId = "module_a";
  state.cardConfigUi.accountPasteText = "user-33";
  assert.equal(rc.closeModuleAccountPasteEditor(), true);
  assert.equal(state.cardConfigUi.accountPasteModuleId, "");
  assert.equal(state.cardConfigUi.accountPasteText, "");
  assert.equal(state.cardConfigUi.accountBatchError, "");
  assert.match(String(state.focusRequest), /cfg-module-accounts-paste-toggle/);
  assert.equal(state.cardConfigUi.accountBatchResult && state.cardConfigUi.accountBatchResult.source, "paste", "closing paste editor keeps prior result available");
  // close resets everything, reopen starts from clean selector state
  rc.closeCardConfigDrawer();
  for (const key of ["accountPasteModuleId", "accountPasteText", "accountBatchError"]) assert.equal(state.cardConfigUi[key], "");
  assert.equal(state.cardConfigUi.accountBatchBusy, false);
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  assert.equal(state.cardConfigUi.accountModuleId, "");
  await rc.openCardConfigDrawer("resident");
  state.cardConfigUi.accountModuleId = "module_a";
  assert.equal(state.cardConfigUi.accountPasteText, "");
  assert.equal(state.cardConfigUi.accountPasteModuleId, "");
  assert.equal(state.cardConfigUi.accountBatchResult, null);
  assert.equal(state.cardConfigUi.accountBatchUndo, null);
  let html = win.renderCardConfigDrawer();
  assert.match(html, /data-action="cfg-module-accounts-upload"/);
  assert.match(html, /data-action="cfg-module-accounts-paste-toggle"/);
  rc.closeCardConfigDrawer();
});

test("account selector CSS keeps controls at least 32px, text 12px+ and no horizontal overflow", () => {
  for (const cls of [".cfg-account-toolbar", ".cfg-account-tool-btn", ".cfg-tool-icon", ".cfg-account-file-input", ".cfg-account-hint", ".cfg-account-paste-panel", ".cfg-account-paste-input", ".cfg-paste-actions", ".cfg-batch-result", ".cfg-batch-result-row", ".cfg-batch-icon", ".cfg-batch-source", ".cfg-batch-unmatched", ".cfg-batch-undo", ".cfg-batch-note", ".cfg-batch-error", ".cfg-batch-busy"]) assert.ok(cssSource.includes(cls), cls);
  assert.match(cssSource, /\.cfg-account-tool-btn \{[^}]*height: 32px/);
  assert.match(cssSource, /\.cfg-account-tool-btn \{[^}]*font-size: 12px/);
  assert.match(cssSource, /\.cfg-account-paste-input \{[^}]*width: 100%/);
  assert.match(cssSource, /\.cfg-account-paste-input \{[^}]*font-size: 12px/);
  assert.match(cssSource, /\.cfg-paste-actions \.primary-btn\.small-btn[^}]*min-height: 32px/);
  assert.match(cssSource, /\.cfg-batch-undo \{[^}]*min-height: 32px/);
  assert.match(cssSource, /\.cfg-owner-chip \{[^}]*font-size: 12px/);
  assert.ok(cssSource.includes(".cfg-batch-undo { margin-left: 0; }"));
  assert.match(cssSource, /@media \(max-width: 480px\) \{[\s\S]*\.cfg-batch-undo \{ margin-left: 0; \}/);
});
test("browser without updater hides update UI and diagnostics shows desktop-only disabled version section", () => {
  const { rc, state, window: win } = createHarness();
  assert.equal(state.updateUi.supported, false);
  assert.equal(rc.applyUpdateState(makeUpdateState({ phase: "available", latestVersion: "0.2.0" })), false);
  assert.doesNotMatch(win.renderHeader(), /update-chip|rc-open-update/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  state.diagnosticsUi = { open: true, loading: false, error: "", data: { version: "9.9.9", platform: "win32", machine: "AMD64", python: "3.11", targetUrl: "https://example.test", dataDir: "C:/data", accountsCount: 1, maxBrowsers: 1, loginEnabled: true, worker: { ok: true, pool: { maxSessions: 1, active: 0, waiting: 0 } }, browser: { found: true, executable: "C:/mock/chrome.exe" }, logs: [], logDirectory: "C:/logs" } };
  const html = rc.renderDiagnosticsModal();
  assert.match(html, /版本与更新/);
  assert.match(html, /仅桌面端支持/);
  assert.match(html, /data-action="rc-update-check"[^>]*disabled>检查更新<\/button>/);
  const section = html.slice(html.indexOf('class="update-manual-section"'));
  assert.equal(section.includes("9.9.9"), false, "backend Python version must not be used as desktop version");
  assert.equal(section.includes("v9.9.9"), false);
  assert.match(section, /尚未检查/);
});

test("auto-update getState/onState drives header chip and dismissible banner; dispose unsubscribes", async () => {
  const toasts = [];
  const base = { phase: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", releaseTitle: "新增一键自动更新，并改进指定账号面板体验", releaseNotes: "- 新增自动更新\n- 修复细节", publishedAt: "2026-12-25T04:00:00Z", size: 142 * 1024 * 1024, checkedAt: new Date().toISOString() };
  const updater = createUpdaterMock(makeUpdateState(base));
  const { rc, state, window: win } = createHarness({ updater: updater.api });
  await tick();
  assert.equal(state.updateUi.supported, true);
  assert.equal(updater.calls.getState, 1);
  assert.equal(updater.listeners.size, 1);
  assert.match(win.renderHeader(), /↑ v0\.2\.0 可用/);
  assert.match(win.renderHeader(), /data-action="rc-open-update"/);
  const wb = win.renderWorkbench();
  assert.match(wb, /class="update-banner"/);
  for (const text of ["新版本 v0.2.0 可用", "当前 v0.1.0", "自动静默检查 · 不阻塞启动", "新增一键自动更新，并改进指定账号面板体验", "稍后", "查看更新"]) assert.ok(wb.includes(text), text);
  const iBanner = wb.indexOf("update-banner"); const iGrid = wb.indexOf("scn-grid-v4"); const iIntro = wb.indexOf("intro-row");
  assert.ok(iBanner > iIntro && iBanner < iGrid, "banner sits between intro and three cards");
  assert.match(wb, /data-action="rc-update-dismiss-banner">稍后/);
  // 稍后 hides banner only; chip remains; no updater call
  const gets = updater.calls.getState;
  rc.dismissUpdateBanner();
  assert.equal(state.updateUi.dismissedVersion, "v0.2.0");
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  assert.match(win.renderHeader(), /↑ v0\.2\.0 可用/);
  assert.equal(updater.calls.getState, gets);
  assert.equal(rc.openUpdateModal === undefined, false);
  // onState merges new state; checking/error/up-to-date do not show chip or banner or modal
  updater.emit(makeUpdateState({ phase: "checking", currentVersion: "0.1.0" }));
  assert.equal(state.updateUi.state.phase, "checking");
  assert.doesNotMatch(win.renderHeader(), /update-chip/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  updater.emit(makeUpdateState(base));
  assert.match(win.renderHeader(), /↑ v0\.2\.0 可用/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/, "dismissed version stays hidden for the session");
  updater.emit(makeUpdateState({ phase: "up-to-date", currentVersion: "0.2.0", latestVersion: "0.2.0" }));
  assert.doesNotMatch(win.renderHeader(), /update-chip/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  updater.emit(makeUpdateState({ phase: "error", currentVersion: "0.1.0", error: { code: "CHECK_FAILED", message: "GitHub 不可达", context: "check", retryable: true } }));
  assert.doesNotMatch(win.renderHeader(), /update-chip/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  assert.equal(state.updateUi.modalOpen, false);
  // dispose removes onState listener and ignores later events
  rc.disposeUpdateUi();
  assert.equal(updater.listeners.size, 0);
  updater.emit(makeUpdateState({ phase: "available", currentVersion: "0.1.0", latestVersion: "0.3.0" }));
  assert.equal(state.updateUi.state.phase, "error", "no state changes after dispose");
  assert.equal(state.updateUi.subscribed, false);
  assert.ok(Array.isArray(toasts));
});

test("manual update check in diagnostics shows checking/up-to-date/available/error and retries", async () => {
  let pendingResolve = null; let checkImpl = () => new Promise((resolve) => { pendingResolve = resolve; });
  const updater = createUpdaterMock(makeUpdateState({ phase: "idle", currentVersion: "0.1.0" }), { check: () => checkImpl() });
  const { rc, state, window: win, toasts } = createHarness({ updater: updater.api });
  await tick();
  state.diagnosticsUi = { open: true, loading: false, error: "", data: { version: "0.9.9-backend", platform: "win32", machine: "AMD64", python: "3.11", targetUrl: "https://example.test", dataDir: "C:/data", accountsCount: 1, maxBrowsers: 1, loginEnabled: true, worker: { ok: true, pool: { maxSessions: 1, active: 0, waiting: 0 } }, browser: { found: true, executable: "C:/mock/chrome.exe" }, logs: [], logDirectory: "C:/logs" } };
  const manualSection = () => { const html = rc.renderDiagnosticsModal(); return html.slice(html.indexOf('class="update-manual-section"')); };
  let section = manualSection();
  assert.match(section, /当前版本<\/span><strong class="mono">v0\.1\.0<\/strong>/);
  assert.equal(section.includes("0.9.9-backend"), false);
  assert.match(section, /上次检查<\/span><span>尚未检查/);
  assert.match(section, /data-action="rc-update-check" aria-label="检查更新">检查更新<\/button>/);
  const pending = rc.manualCheckForUpdates();
  assert.equal(state.updateUi.manualChecking, true);
  section = manualSection();
  assert.match(section, /检查中…/);
  assert.match(section, /data-action="rc-update-check"[^>]*disabled>检查中…<\/button>/);
  assert.match(section, /正在检查更新…/);
  pendingResolve(makeUpdateState({ phase: "up-to-date", currentVersion: "0.1.0", latestVersion: "0.2.0", checkedAt: new Date().toISOString() }));
  await pending; await tick();
  assert.equal(state.updateUi.manualChecking, false);
  assert.equal(updater.calls.check, 1);
  section = manualSection();
  assert.match(section, /✓ 已是最新 v0\.2\.0 · 刚刚检查/);
  assert.match(section, /上次检查<\/span><span>刚刚/);
  assert.doesNotMatch(win.renderHeader(), /update-chip/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  // available shows link to details
  updater.emit(makeUpdateState({ phase: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", releaseNotes: "- 改进", checkedAt: new Date().toISOString() }));
  section = manualSection();
  assert.match(section, /发现新版本 v0\.2\.0/);
  assert.match(section, /data-action="rc-open-update">查看更新<\/button>/);
  // check rejection -> Chinese inline error + retry button, no optimistic phase change
  checkImpl = () => Promise.reject(new Error("network down"));
  await rc.manualCheckForUpdates(); await tick();
  assert.equal(state.updateUi.manualChecking, false);
  assert.match(state.updateUi.manualError, /检查更新失败：network down/);
  assert.equal(state.updateUi.state.phase, "available");
  section = manualSection();
  assert.match(section, /检查更新失败：network down/);
  assert.match(section, /data-action="rc-update-check"[^>]*>重试<\/button>/);
  // auto check error: no toast/banner/modal/chip; manual section shows reason + retry
  const toastCount = toasts.length;
  updater.emit(makeUpdateState({ phase: "error", currentVersion: "0.1.0", checkedAt: new Date().toISOString(), error: { code: "CHECK_FAILED", message: "GitHub API 不可达", context: "check", retryable: true } }));
  assert.equal(toasts.length, toastCount);
  assert.equal(state.updateUi.modalOpen, false);
  assert.doesNotMatch(win.renderHeader(), /update-chip/);
  assert.doesNotMatch(win.renderWorkbench(), /update-banner/);
  section = manualSection();
  assert.match(section, /检查更新失败：GitHub API 不可达/);
  assert.match(section, /data-action="rc-update-check"[^>]*>重试<\/button>/);
});

test("update dialog available details escape release notes and track downloading/verifying/error via state", async () => {
  const notes = "- 新增自动更新：识别 GitHub Releases 最新稳定版\n- 指定账号面板支持批量选人：<script>alert(1)</script> <img src=x onerror=alert(2)>\n- 修复若干界面细节";
  const available = makeUpdateState({ phase: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", releaseTitle: "新增一键自动更新", releaseNotes: notes, publishedAt: new Date(2026, 11, 25, 12, 0, 0).toISOString(), size: 142 * 1024 * 1024, checkedAt: new Date().toISOString() });
  const downloadState = makeUpdateState({ phase: "downloading", currentVersion: "0.1.0", latestVersion: "0.2.0", size: 142 * 1024 * 1024, progress: { received: Math.round(86.4 * 1024 * 1024), total: 142 * 1024 * 1024, percent: 61 } });
  const updater = createUpdaterMock(available, { startDownload: () => downloadState, cancelDownload: () => makeUpdateState({ phase: "available", currentVersion: "0.1.0", latestVersion: "0.2.0", releaseNotes: "- 修复", size: 142 * 1024 * 1024 }) });
  const { rc, state, window: win } = createHarness({ updater: updater.api });
  await tick();
  rc.openUpdateModal();
  assert.equal(state.updateUi.modalOpen, true);
  let html = win.renderModals();
  assert.match(html, /data-modal="update" role="dialog" aria-modal="true" aria-labelledby="update-dialog-title"/);
  for (const text of ["发现新版本 v0.2.0", "稳定版", "当前版本", "最新版本", "v0.1.0", "发布日期", "2026-12-25", "更新内容", "142.0 MB · Windows x64 · 稳定版", "GitHub Releases · github.com/Gliese581c/test-assistant/releases", "立即下载更新", "下载完成后会再次确认重启"]) assert.ok(html.includes(text), text);
  assert.match(html, /<ul class="update-notes-list">/);
  assert.match(html, /<li>新增自动更新：识别 GitHub Releases 最新稳定版<\/li>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.equal(html.includes("<img src=x"), false);
  assert.match(html, /data-action="rc-update-close" data-autofocus/);
  // start download -> downloading from returned state, chip updates
  await rc.startUpdateDownload(); await tick();
  assert.equal(updater.calls.startDownload, 1);
  assert.equal(state.updateUi.state.phase, "downloading");
  assert.equal(state.updateUi.busyAction, "");
  assert.match(win.renderHeader(), /↓ 下载中 61%/);
  html = win.renderModals();
  for (const text of ["正在下载 v0.2.0", "61%", "已下载 86.4 / 142.0 MB", "取消下载", "后台下载", "可以继续工作"]) assert.ok(html.includes(text), text);
  assert.match(html, /role="progressbar"[^>]*aria-valuenow="61"/);
  assert.match(html, /style="width:61%"/);
  // background close keeps chip; reopen restores same dialog
  rc.closeUpdateModal();
  assert.equal(state.updateUi.modalOpen, false);
  assert.equal(win.renderModals().includes('data-modal="update"'), false);
  assert.match(win.renderHeader(), /↓ 下载中 61%/);
  rc.openUpdateModal();
  assert.equal(state.updateUi.modalOpen, true);
  assert.match(win.renderModals(), /正在下载 v0\.2\.0/);
  // cancel download -> returned available
  await rc.cancelUpdateDownload(); await tick();
  assert.equal(updater.calls.cancelDownload, 1);
  assert.equal(state.updateUi.state.phase, "available");
  assert.match(win.renderModals(), /发现新版本 v0\.2\.0/);
  assert.equal((win.renderHeader().match(/data-action="rc-open-update"/g) || []).length, 1);
  // verifying: never show ready wording
  updater.emit(makeUpdateState({ phase: "verifying", currentVersion: "0.1.0", latestVersion: "0.2.0", size: 142 * 1024 * 1024 }));
  assert.match(win.renderHeader(), /校验中…/);
  html = win.renderModals();
  assert.match(html, /正在校验更新包…/);
  assert.match(html, /校验中/);
  assert.doesNotMatch(html, /更新已就绪|更新包已下载并通过校验|立即重启并更新/);
  // download error and verify error show error + retry download
  updater.emit(makeUpdateState({ phase: "error", currentVersion: "0.1.0", latestVersion: "0.2.0", error: { code: "DOWNLOAD_FAILED", message: "网络中断", context: "download", retryable: true } }));
  html = win.renderModals();
  assert.match(html, /下载更新失败/);
  assert.match(html, /网络中断/);
  assert.match(html, /重试下载/);
  updater.emit(makeUpdateState({ phase: "error", currentVersion: "0.1.0", latestVersion: "0.2.0", error: { code: "VERIFY_FAILED", message: "SHA-256 不匹配", context: "verify", retryable: true } }));
  html = win.renderModals();
  assert.match(html, /更新包校验失败/);
  assert.match(html, /SHA-256 不匹配/);
  assert.match(html, /重试下载/);
  await rc.startUpdateDownload(); await tick();
  assert.equal(updater.calls.startDownload, 2);
  assert.equal(state.updateUi.state.phase, "downloading");
  rc.closeUpdateModal();
  // long notes are truncated and escaped; formatting helpers
  const long = rc.renderUpdateNotes("x".repeat(5000));
  assert.equal(long.count, 1);
  assert.match(long.html, /已截断/);
  assert.ok(long.html.length < 5000);
  assert.equal(rc.formatUpdateSize(142 * 1024 * 1024), "142.0 MB");
  assert.equal(rc.formatUpdateSize(null), "—");
  assert.equal(rc.formatUpdateDate(new Date(2026, 11, 25, 12, 0, 0).toISOString()), "2026-12-25");
  assert.equal(rc.formatUpdateCheckedAt(new Date().toISOString()), "刚刚");
  assert.equal(rc.formatUpdateCheckedAt(new Date(Date.now() - 5 * 60 * 1000).toISOString()), "5 分钟前");
  assert.equal(rc.formatUpdateCheckedAt(null), "尚未检查");
  assert.equal(rc.updatePercent(makeUpdateState({ phase: "downloading", progress: { received: 1, total: 4, percent: 25 } })), 25);
});

test("ready dialog shows verified state, blocked reason, polls getState to clear busy and handles install results", async () => {
  const readyBase = makeUpdateState({ phase: "ready", currentVersion: "0.1.0", latestVersion: "0.2.0", size: 142 * 1024 * 1024, checkedAt: new Date().toISOString(), installBlockedReason: { code: "TASKS_RUNNING", message: "请先停止运行中的任务" } });
  let getReturnsBlocked = true;
  const updater = createUpdaterMock(readyBase, {
    getState: (cur) => (getReturnsBlocked ? clone(cur) : Object.assign({}, clone(cur), { installBlockedReason: null })),
    install: async () => ({ ok: true }),
  });
  const { rc, state, window: win } = createHarness({ updater: updater.api });
  await tick();
  const timers = []; let nextId = 1; const realSetTimeout = win.setTimeout; const realClearTimeout = win.clearTimeout;
  win.setTimeout = (fn, ms) => { const id = nextId++; timers.push({ id, fn, ms, cleared: false }); return id; };
  win.clearTimeout = (id) => { const item = timers.find((x) => x.id === id); if (item) item.cleared = true; };
  rc.openUpdateModal();
  assert.equal(state.updateUi.modalOpen, true);
  assert.ok(timers.some((x) => !x.cleared && x.ms === 2000), "opening ready dialog schedules ~2s getState poll");
  let html = win.renderModals();
  for (const text of ["更新已就绪：v0.2.0", "更新包已下载并通过校验（SHA-256）", "请先停止运行中的任务", "重启并更新时会发生什么", "userData"]) assert.ok(html.includes(text), text);
  assert.match(html, /data-action="rc-update-install"[^>]*disabled>请先停止运行中的任务<\/button>/);
  // poll getState until blockedReason clears, then install button becomes enabled
  getReturnsBlocked = false;
  const getsBefore = updater.calls.getState;
  const pollTimer = timers.find((x) => !x.cleared && x.ms === 2000);
  assert.ok(pollTimer);
  pollTimer.cleared = true;
  await pollTimer.fn(); await tick(); await tick();
  assert.ok(updater.calls.getState > getsBefore, "polling refreshes via getState");
  html = win.renderModals();
  assert.match(html, /data-action="rc-update-install">立即重启并更新<\/button>/);
  assert.equal(/data-action="rc-update-install"[^>]*disabled/.test(html), false);
  // close stops polling; reopen refreshes immediately
  rc.closeUpdateModal();
  assert.equal(state.updateUi.modalOpen, false);
  assert.equal(state.updateUi.pollTimer, null);
  assert.ok(timers.every((x) => x.cleared), "all poll timers cleared when dialog closes");
  rc.openUpdateModal(); await tick(); await tick();
  html = win.renderModals();
  assert.match(html, /data-action="rc-update-install">立即重启并更新<\/button>/);
  // install returns ok:false -> message stays in dialog, phase remains ready
  updater.handlers.install = async () => ({ ok: false, code: "INSTALL_FAILED", message: "安装程序启动失败" });
  await rc.installUpdate(); await tick();
  assert.equal(updater.calls.install, 1);
  assert.equal(state.updateUi.modalOpen, true);
  assert.equal(state.updateUi.state.phase, "ready");
  assert.equal(state.updateUi.installAccepted, false);
  html = win.renderModals();
  assert.match(html, /安装程序启动失败/);
  assert.match(html, /data-action="rc-update-install">立即重启并更新<\/button>/);
  // install returns ok:true -> installing view, cannot repeat or close
  updater.handlers.install = async () => ({ ok: true });
  await rc.installUpdate(); await tick();
  assert.equal(updater.calls.install, 2);
  assert.equal(state.updateUi.installAccepted, true);
  html = win.renderModals();
  assert.match(html, /正在重启并更新…/);
  assert.match(html, /aria-modal="true"/);
  assert.doesNotMatch(html, /data-action="rc-update-close"/);
  assert.doesNotMatch(html, /data-autofocus/);
  await rc.installUpdate();
  assert.equal(updater.calls.install, 2, "installing cannot be triggered twice");
  rc.closeUpdateModal();
  assert.equal(state.updateUi.modalOpen, true, "dialog cannot close while installing");
  // authoritative phase installing also shows installing and blocks repeat
  state.updateUi.installAccepted = false;
  updater.emit(makeUpdateState({ phase: "installing", currentVersion: "0.1.0", latestVersion: "0.2.0" }));
  assert.match(win.renderModals(), /正在重启并更新…/);
  await rc.installUpdate();
  assert.equal(updater.calls.install, 2);
  rc.stopUpdateReadyPolling();
  win.setTimeout = realSetTimeout; win.clearTimeout = realClearTimeout;
});

test("auto-update CSS covers chip, banner, modal, progress and manual section with compact responsive rules", () => {
  for (const cls of [".hdr-chip.update-chip", ".update-banner", ".update-banner-icon", ".update-banner-summary", ".update-banner-actions", ".update-card", ".update-head", ".update-head-icon", ".update-compare", ".update-package", ".update-progress-panel", ".update-progress-track", ".update-progress-fill", ".update-info-box", ".update-ready-box", ".update-warn-box", ".update-error-box", ".update-manual-section", ".update-manual-result", ".update-foot-actions"]) assert.ok(cssSource.includes(cls), cls);
  assert.match(cssSource, /\.update-banner \{[^}]*display: flex/);
  assert.match(cssSource, /\.update-banner-summary \{[^}]*text-overflow: ellipsis/);
  assert.match(cssSource, /@media \(max-width: 760px\) \{[^}]*\.update-banner \{ display: none; \}/);
  assert.match(cssSource, /\.update-manual-controls \.small-btn[^}]*min-height: 32px/);
  assert.match(cssSource, /\.update-foot-actions \.modal-btn \{[^}]*min-height: 36px/);
});

test("target URL header chip opens configuration and persists target with allowed domains", async () => {
  const calls = [];
  const options = {
    api: async (url, init = {}) => {
      if (url !== "/api/settings/target") return undefined;
      const body = JSON.parse(init.body || "{}");
      calls.push({ method: init.method, body });
      if (body.targetUrl.includes("blocked")) {
        const error = new Error("存在运行中的任务，请先停止当前任务后再修改目标地址");
        error.code = "TARGET_UPDATE_FAILED";
        throw error;
      }
      if (Array.isArray(body.allowedDomains) && body.allowedDomains.some((item) => String(item).includes("server-bad"))) {
        const error = new Error("允许域名格式无效");
        error.code = "INVALID_ALLOWED_DOMAINS";
        throw error;
      }
      return { targetUrl: body.targetUrl, allowedDomains: body.allowedDomains || [], loginEnabled: true };
    },
  };
  const { rc, state, window: win, toasts } = createHarness(options);
  win.render = () => {};
  state.catalog.limits.targetUrl = "https://app.example.invalid/index";
  state.catalog.limits.allowedDomains = [];
  let header = rc.renderHeader();
  assert.match(header, /class="hdr-chip target target-unset" data-action="rc-open-target"/);
  assert.match(header, /目标地址未配置/);
  assert.match(header, /去配置 ›/);
  assert.doesNotMatch(header, /target-chip-open/);
  assert.equal(rc.targetIsConfigured(), false);

  rc.openTargetModal();
  assert.equal(state.targetUi.open, true);
  assert.equal(state.targetUi.value, "", "placeholder target is not prefilled as a real address");
  assert.equal(state.targetUi.allowedValue, "");
  let modal = rc.renderTargetModal();
  assert.match(modal, /data-modal="target"/);
  assert.match(modal, /配置目标地址/);
  assert.match(modal, /id="target-url-input"[^>]*value=""/);
  assert.match(modal, /当前为示例占位地址/);
  assert.match(modal, /id="allowed-domains-input"/);
  assert.match(modal, /附加允许域名/);
  assert.match(modal, /data-allowed-domains-input="true"/);
  assert.match(win.renderModals(), /data-modal="target"/);
  assert.match(win.renderModals(), /data-action="rc-close-target"/);

  // client validation rejects unsafe or placeholder addresses before calling the API
  for (const bad of ["", "ftp://target.example.test", "https://user:pass@target.example.test/", "https://app.example.invalid/x", "https://" + "a".repeat(2049) + ".test"]) {
    assert.ok(rc.validateTargetInput(bad).length > 0, bad);
  }
  assert.equal(rc.validateTargetInput("https://target.example.test/console"), "");
  state.targetUi.value = "ftp://target.example.test";
  await rc.saveTargetUrl();
  assert.equal(calls.length, 0);
  assert.match(state.targetUi.error, /http:\/\/ 或 https:\/\//);
  assert.equal(state.targetUi.open, true);
  assert.match(rc.renderTargetModal(), /aria-invalid="true"/);

  // allowed-domain validation normalizes entries and blocks bad patterns locally
  for (const bad of ["ftp://bad.example.test", "https://user:pass@bad.example.test", "https://bad.example.test/path", "*", "https://*.test"]) {
    assert.ok(rc.validateAllowedDomainsInput(bad).length > 0, bad);
  }
  assert.equal(rc.validateAllowedDomainsInput(""), "");
  assert.deepEqual(Array.from(rc.normalizeAllowedDomainsInput("gateway.example.test\nhttps://*.example.test, https://API.Example.test:8443").values), ["https://gateway.example.test", "https://*.example.test", "https://api.example.test"]);
  state.targetUi.value = "https://target.example.test/console";
  state.targetUi.allowedValue = "https://bad.example.test/path";
  await rc.saveTargetUrl();
  assert.equal(calls.length, 0);
  assert.match(state.targetUi.allowedError, /只填写协议与域名/);
  assert.equal(state.targetUi.open, true);
  assert.match(rc.renderTargetModal(), /id="allowed-domains-error"[^>]*>允许域名/);

  // saving updates the header, allowed domains and closes the modal
  state.targetUi.allowedValue = "gateway.example.test\nhttps://*.example.test";
  await rc.saveTargetUrl();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.deepEqual(calls[0].body, { targetUrl: "https://target.example.test/console", allowedDomains: ["https://gateway.example.test", "https://*.example.test"] });
  assert.equal(state.targetUi.open, false);
  assert.equal(state.catalog.limits.targetUrl, "https://target.example.test/console");
  assert.deepEqual(Array.from(state.catalog.limits.allowedDomains), ["https://gateway.example.test", "https://*.example.test"]);
  header = rc.renderHeader();
  assert.match(header, /class="hdr-chip target target-configured"/);
  assert.match(header, /class="target-chip-main" data-action="rc-open-target" aria-label="配置目标地址：https:\/\/target\.example\.test\/console"/);
  assert.match(header, /class="target-chip-open" href="https:\/\/target\.example\.test\/console"/);
  assert.match(header, /目标：https:\/\/target\.example\.test\/console/);
  assert.ok(toasts.some((t) => /目标地址和允许域名已保存/.test(t.message)));

  // reopening prefills the saved address and allowed domains; server-side rejection keeps the dialog open
  rc.openTargetModal();
  assert.equal(state.targetUi.value, "https://target.example.test/console");
  assert.equal(state.targetUi.allowedValue, "https://gateway.example.test\nhttps://*.example.test");
  modal = rc.renderTargetModal();
  assert.match(modal, /已配置/);
  assert.match(modal, /在新窗口打开/);
  assert.match(modal, /value="https:\/\/target\.example\.test\/console"/);
  assert.match(modal, />https:\/\/gateway\.example\.test\nhttps:\/\/\*\.example\.test<\/textarea>/);
  state.targetUi.value = "https://blocked.example.test/";
  await rc.saveTargetUrl();
  assert.equal(calls.length, 2);
  assert.equal(state.targetUi.open, true);
  assert.match(state.targetUi.error, /运行中的任务/);
  assert.match(rc.renderTargetModal(), /运行中的任务/);
  assert.equal(state.catalog.limits.targetUrl, "https://target.example.test/console", "failed save keeps the previous target");
  state.targetUi.value = "https://target.example.test/console";
  state.targetUi.allowedValue = "https://server-bad.example.test";
  await rc.saveTargetUrl();
  assert.equal(calls.length, 3);
  assert.equal(state.targetUi.open, true);
  assert.equal(state.targetUi.error, "");
  assert.match(state.targetUi.allowedError, /允许域名格式无效/);
  assert.match(rc.renderTargetModal(), /id="allowed-domains-error"[^>]*>允许域名格式无效/);
  rc.closeTargetModal();
  assert.equal(state.targetUi.open, false);
});

test("legacy features remain: write drawer, concurrency slot modal, diagnostics modal and responsive CSS", async () => {
  const { rc, state, window: win } = createHarness();
  const groups = Array.from(rc.macroGroups("write"));
  assert.deepEqual(groups.map((g) => [g.label, g.count]), [["新增/创建/复制/添加", 61], ["修改/保存/扩展", 23], ["修订/升版", 23], ["检出/检入/取消检出", 16], ["删除/移除/解除关联", 43]]);
  assert.equal(rc.allowedMacros("write").length, 166);
  assert.equal(rc.allowedMacros("daily").length, 161);
  assert.equal(rc.allowedMacros("resident").length, 50);
  await rc.openCardConfigDrawer("write");
  const drawer = rc.renderCardConfigDrawer();
  assert.match(drawer, /隔离写入实验 · 卡片配置/);
  assert.match(drawer, /配置宏与账号/);
  assert.match(drawer, /新增\/创建\/复制\/添加/);
  assert.match(drawer, /data-action="apply-card-config"/);
  rc.closeCardConfigDrawer();

  const cases = [[1, 1], [64, 64], [15, 15], ["07", 7], [0, null], [65, null], [1.5, null], ["", null], ["abc", null], [true, null], [null, null]];
  for (const [raw, expected] of cases) assert.equal(rc.concurrencyValue(raw), expected, String(raw));
  state.catalog.limits = { maxBrowsers: 15 };
  state.concurrencyUi = { open: true, value: "16", busy: false, error: "" };
  let html = rc.renderConcurrencyModal();
  assert.match(html, /配置并发浏览器槽/);
  assert.match(html, /id="concurrency-input"[^>]*value="16"/);
  assert.match(html, /data-action="rc-cancel-concurrency" data-autofocus/);
  assert.match(html, /保存并应用/);
  state.concurrencyUi.value = "65";
  const invalid = rc.renderConcurrencyModal();
  assert.match(invalid, /并发槽必须是 1–64 的整数/);
  assert.match(invalid, /data-action="rc-save-concurrency" disabled/);
  state.concurrencyUi.open = false;

  state.diagnosticsUi = {
    open: true, loading: false, error: "",
    data: {
      version: "0.1.0", platform: "win32", machine: "AMD64", python: "3.11", targetUrl: "https://example.test",
      dataDir: "C:/data", accountsCount: 176, maxBrowsers: 15, loginEnabled: true,
      worker: { ok: true, pool: { maxSessions: 15, active: 0, waiting: 0 } },
      browser: { found: false, executable: null, checked: ["C:/Chrome/chrome.exe"], headless: true },
      browserError: "", browserHint: "未找到 Chrome / Edge 浏览器：请安装 Google Chrome 或 Microsoft Edge。",
      logDirectory: "C:/userData",
      logs: [{ label: "桌面 / 后端日志", path: "C:/userData/backend.log", exists: true, tail: "worker stderr: No Chrome/Chromium executable found" }],
    },
  };
  html = rc.renderDiagnosticsModal();
  assert.match(html, /系统日志与诊断/);
  assert.match(html, /未找到 Chrome \/ Edge/);
  assert.match(html, /请安装 Google Chrome 或 Microsoft Edge/);
  assert.match(html, /No Chrome\/Chromium executable found/);
  assert.match(html, /C:\/userData\/backend\.log/);
  assert.match(html, /data-action="rc-open-log-folder"/);
  assert.match(html, /data-action="rc-close-diagnostics" data-autofocus/);
  assert.match(html, /复制日志目录/);
  state.diagnosticsUi.open = false;

  // write shortcut keys still reach the same selectors; keyboard card selection targets the focused card
  assert.ok(win.__rc.remainingLabel);
  for (const cls of [".scn-module-list", ".module-chip", ".cfg-module-head", ".cfg-module-row", ".cfg-num-stepper", ".cfg-module-panel", ".cfg-summary-grid", ".cfg-resident-tabs", ".cfg-meter", ".resident-module-summary", ".resident-module-grid", ".resident-module-card", ".resident-table-wrap", ".card-config-drawer.module-drawer"]) assert.ok(cssSource.includes(cls), cls);
  assert.match(cssSource, /@media \(max-width: 760px\)/);
  assert.match(cssSource, /@media \(max-width: 1180px\)/);
  assert.match(cssSource, /\.cfg-module-row \{ grid-template-columns: 1fr; \}/);
});
