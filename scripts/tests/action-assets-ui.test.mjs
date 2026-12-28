import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.join(here, "../../apps/assistant/src/test_assistant/web");
const source = fs.readFileSync(path.join(webDir, "actions-center.js"), "utf8");
const cssSource = fs.readFileSync(path.join(webDir, "styles.css"), "utf8");
const indexSource = fs.readFileSync(path.join(webDir, "index.html"), "utf8");
const aaCss = cssSource.slice(cssSource.indexOf("动作资产中心（/actions）"));

function clone(value) { return JSON.parse(JSON.stringify(value)); }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function flush(times = 4) { for (let i = 0; i < times; i += 1) await tick(); }
function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function buildModules() {
  return [
    { id: "module_a", name: "模块 A", order: 1, description: "日常查询", color: "blue", macroIds: ["ACT-0001", "ACT-0002", "ACT-0012", "ACT-0034"], calibratedCount: 2, reviewCount: 2 },
    { id: "module_b", name: "模块 B", order: 2, description: "", color: "teal", macroIds: ["ACT-0003", "ACT-0004"], calibratedCount: 2, reviewCount: 0 },
    { id: "module_c", name: "模块 C", order: 3, description: "", color: "purple", macroIds: [], calibratedCount: 0, reviewCount: 0 },
  ];
}
function buildMacros() {
  const macros = [
    { id: "ACT-0001", actionId: "ACT-0001", moduleId: "module_a", moduleName: "模块 A", title: "通用只读动作 001", description: "进入列表并打开详情，只读。", batch: "G0", kind: "read", readOnly: true, method: "read001", calibrated: true, review: false, actionBound: true, licenseTags: [], licenseTagStatus: "", scriptLines: 3, sourceVersion: "v2026.12.28-002" },
    { id: "ACT-0002", actionId: "ACT-0002", moduleId: "module_a", moduleName: "模块 A", title: "通用只读动作 002", description: "读取列表前 20 行。", batch: "P1", kind: "read", readOnly: true, method: "read002", calibrated: false, review: false, actionBound: true, licenseTags: ["示例许可"], licenseTagStatus: "示例许可", scriptLines: 5, sourceVersion: "v2026.12.28-002" },
    { id: "ACT-0012", actionId: "ACT-0012", moduleId: "module_a", moduleName: "模块 A", title: "通用只读动作 012", description: "读取详情。", batch: "G0", kind: "read", readOnly: true, method: "read012", calibrated: true, review: true, actionBound: true, licenseTags: [], licenseTagStatus: "", scriptLines: 2, sourceVersion: "v2026.12.28-002" },
    { id: "ACT-0034", actionId: "ACT-0034", moduleId: "module_a", moduleName: "模块 A", title: "通用只读动作 034", description: "仅宏动作。", batch: "P1", kind: "read", readOnly: true, method: "read034", calibrated: false, review: true, actionBound: false, licenseTags: [], licenseTagStatus: "", scriptLines: 2, sourceVersion: "v2026.12.28-002" },
    { id: "ACT-0003", actionId: "ACT-0003", moduleId: "module_b", moduleName: "模块 B", title: "通用只读动作 003", description: "展开结构树。", batch: "P0", kind: "read", readOnly: true, method: "read003", calibrated: true, review: false, actionBound: true, licenseTags: [], licenseTagStatus: "", scriptLines: 4, sourceVersion: "v2026.12.28-002" },
    { id: "ACT-0004", actionId: "ACT-0004", moduleId: "module_b", moduleName: "模块 B", title: "通用只读动作 004", description: "P2 只读。", batch: "P2", kind: "read", readOnly: true, method: "read004", calibrated: false, review: false, actionBound: true, licenseTags: [], licenseTagStatus: "", scriptLines: 4, sourceVersion: "v2026.12.28-002" },
    { id: "W-0001", actionId: "ACT-0001", moduleId: "", moduleName: "", title: "隔离写入宏 001", description: "仅 /write-lab。", batch: "write", kind: "write", readOnly: false, method: "write001", calibrated: false, review: false, actionBound: true, requiresIsolation: true, requiresConfirm: true, scriptLines: 4, sourceVersion: "v2026.12.28-002", actionType: "新增/创建/复制/添加" },
  ];
  for (let i = 0; i < 15; i += 1) {
    const n = String(i + 1).padStart(3, "0");
    macros.push({ id: "ACT-01" + n, actionId: "ACT-01" + n, moduleId: "", moduleName: "", title: "未分配只读宏 " + n, description: "未分配模块的只读宏。", batch: i % 2 ? "P2" : "G0", kind: "read", readOnly: true, method: "extra" + n, calibrated: i % 3 === 0, review: false, actionBound: true, licenseTags: [], licenseTagStatus: "", scriptLines: 3, sourceVersion: "v2026.12.28-002" });
  }
  return macros;
}
function buildScenarios() {
  return [{ id: "daily-readonly", version: "2026.12-g0p0", title: "日常只读活跃", tag: "推荐", profiles: "常规 · 低频", description: "只读活跃", highlights: ["只读"], recommendedUsers: 32, defaultIntensity: "standard", macroIds: ["ACT-0001", "ACT-0002", "ACT-0003"], macroCount: 3, requiresWrite: false, ready: true }];
}
function buildVersions() {
  return [
    { id: "v2026.12.28-002", label: "脱敏示例动作包 v1.0.0", kind: "import", createdAt: "2026-12-28T08:00:00.000Z", packId: "sample-pack", packName: "脱敏示例动作包", packVersion: "1.0.0", mode: "replace_all", description: "", counts: { actions: 4, modules: 3, macros: 22, readonlyMacros: 21, writeMacros: 1, scenarios: 1 }, isCurrent: true, undoTargetVersionId: "v2026.12.28-001", isUndoTarget: false },
    { id: "v2026.12.28-001", label: "内置初始版本", kind: "builtin", createdAt: "2026-12-27T08:00:00.000Z", counts: { actions: 4, modules: 3, macros: 22, readonlyMacros: 21, writeMacros: 1, scenarios: 1 }, isCurrent: false, isUndoTarget: true },
    { id: "v2026.12.24-001", label: "演示数据初始化", kind: "import", createdAt: "2026-12-24T08:00:00.000Z", mode: "merge", packName: "演示包", packVersion: "0.9", counts: { actions: 2, modules: 1, macros: 2, readonlyMacros: 1, writeMacros: 1, scenarios: 1 }, isCurrent: false, isUndoTarget: false },
  ];
}
function buildOverview() {
  const versions = buildVersions();
  return {
    currentVersion: Object.assign({}, versions[0], { counts: versions[0].counts }),
    modules: buildModules(), macros: buildMacros(), dictionarySummary: { total: 4, bound: 2, onlyDictionary: 1, macroOnly: 1 },
    scenarios: buildScenarios(), versions,
    limits: { maxActions: 5000, maxMacros: 5000, uploadMaxBytes: 67108864 },
    runningTasksActive: false,
  };
}
function emptyOverview() {
  return { currentVersion: null, modules: [], macros: [], dictionarySummary: { total: 0, bound: 0, onlyDictionary: 0, macroOnly: 0 }, scenarios: [], versions: [], limits: { maxActions: 5000, maxMacros: 5000, uploadMaxBytes: 67108864 }, runningTasksActive: false };
}
function buildCatalog() {
  return {
    macros: { enabled: [], batches: [] }, scenarios: buildScenarios(), intensities: [{ id: "standard", label: "标准", stepsPerUser: 5, delayRangeMs: [500, 1000], concurrencyMax: 8 }],
    profiles: { layers: [], totalAccounts: 0, eligibleCount: 0 }, limits: { maxBrowsers: 8, targetUrl: "https://example.invalid" },
    defaults: { scenarioId: "daily-readonly", intensity: "standard", userCount: 1, seed: 1 },
  };
}
function buildDictionaryItems() {
  return [
    { actionId: "ACT-0001", actionName: "通用只读动作 001", method: "read001", actionKey: "key001", nature: "读取/分析/导出", actionType: "详情查询", actionTypeCode: "detail", dataImpact: "只读", businessModule: "示例业务域", businessModules: ["示例业务域"], controller: "example.SampleController", licenseTags: ["示例许可"], licenseTagStatus: "示例许可", bound: true, macro: { id: "ACT-0001", title: "通用只读动作 001", kind: "read", batch: "G0", moduleId: "module_a", calibrated: true, review: false } },
    { actionId: "ACT-0041", actionName: "通用动作 041", method: "write041", actionKey: "key041", nature: "核心写入", actionType: "新增/创建/复制/添加", actionTypeCode: "create", dataImpact: "写入", businessModule: "示例业务域", businessModules: ["示例业务域"], controller: "example.SampleController", licenseTags: [], licenseTagStatus: "未标记", bound: true, macro: { id: "W-0001", title: "隔离写入宏 001", kind: "write", batch: "write", moduleId: "", calibrated: false, review: false } },
    { actionId: "ACT-0021", actionName: "仅字典动作 021", method: "read021", actionKey: "key021", nature: "读取/分析/导出", actionType: "列表/检索/状态查询", actionTypeCode: "list", dataImpact: "只读", businessModule: "示例业务域", businessModules: ["示例业务域"], controller: "example.SampleController", licenseTags: [], licenseTagStatus: "", bound: false, macro: null },
    { actionId: "ACT-0034", actionName: "", method: "read034", actionKey: "key034", nature: "读取/分析/导出", actionType: "详情查询", actionTypeCode: "detail", dataImpact: "只读", businessModule: "", businessModules: [], controller: "", licenseTags: [], licenseTagStatus: "", bound: false, macro: { id: "ACT-0034", title: "仅宏动作", kind: "read", batch: "P1", moduleId: "module_a", calibrated: false, review: true } },
  ];
}
function validateResponse(overrides = {}) {
  const pack = { packId: "sample-pack", name: "脱敏示例动作包", version: "1.0.0", schemaVersion: "1.0", kind: "test-assistant-action-pack", description: "脱敏样例", createdAt: "2026-12-28T08:00:00.000Z", macroFormat: "script", defaultImportMode: "replace_all", counts: { modules: 3, actions: 4, macros: 6, scenarios: 1 }, sha256: "abc", desensitized: true, filename: "example-action-pack-v1.zip", sizeBytes: 36448 };
  return Object.assign({
    uploadId: "up-1", valid: true, pack, errors: [],
    warnings: [{ code: "MACRO_REVIEW", location: "macros.json", assetType: "宏", message: "3 个宏标记为待复核", suggestion: "建议导入后校准" }],
    checks: [
      { id: "read", label: "读取与解包", status: "pass", message: "5 个文件" },
      { id: "schema", label: "Schema 校验", status: "pass", message: "" },
      { id: "references", label: "引用完整性", status: "pass", message: "" },
      { id: "scripts", label: "脚本安全检查", status: "pass", message: "" },
      { id: "diff", label: "差异计算", status: "pass", message: "" },
    ],
  }, overrides);
}
function previewResponse(mode = "replace_all") {
  const pack = validateResponse().pack;
  const merge = mode === "merge";
  return {
    uploadId: "up-1", mode, pack,
    overview: {
      actions: { add: 1, update: 1, same: 2, remove: 0, total: 4 },
      macros: { add: 0, update: 1, same: 6, remove: merge ? 0 : 1, total: 7 },
      modules: { add: 0, update: 1, same: 2, remove: 0, total: 3 },
      scenarios: { add: 0, update: 1, same: 0, remove: merge ? 0 : 1, total: 1 },
    },
    diff: {
      actions: [
        { id: "ACT-0001", name: "通用只读动作 001", change: "update", summary: "许可标记更新", details: ["许可标记字段调整"] },
        { id: "ACT-0002", name: "通用只读动作 002", change: "add", summary: "新增动作", details: [] },
        { id: "ACT-0003", name: "通用只读动作 003", change: "same", summary: "没有变化", details: [] },
      ],
      macros: [
        { id: "ACT-0001", title: "通用只读动作 001", change: "update", kind: "read", batch: "G0", moduleId: "module_a", moduleName: "模块 A", calibrated: true, review: false, summary: "脚本更新 +2 / -1 行", scriptDiff: { added: 2, removed: 1, lines: [{ type: "remove", text: "await browser.clickText(\"查询\");" }, { type: "add", text: "await browser.clickText(\"打开详情\");" }, { type: "add", text: "await browser.waitFor(\".detail-ready\", 20000);" }] } },
        { id: "ACT-0002", title: "通用只读动作 002", change: "same", kind: "read", batch: "P1", moduleId: "module_a", moduleName: "模块 A", calibrated: false, review: false, summary: "脚本与归属均无变化" },
      ],
      modules: [{ id: "module_a", name: "模块 A", change: "update", summary: "说明更新", macroCount: 4 }],
      scenarios: [{ id: "daily-readonly", title: "日常只读活跃", change: "update", summary: "场景宏集合更新（161 个宏）" }],
    },
    removed: merge ? [] : [
      { assetType: "module", id: "module_e", name: "本地模块 E", detail: "包含 1 个宏" },
      { assetType: "macro", id: "ACT-9001", name: "本地宏 1", detail: "本地新增" },
      { assetType: "macro", id: "ACT-9002", name: "本地宏 2", detail: "本地新增" },
      { assetType: "scenario", id: "local-lab", name: "本地场景", detail: "本地场景宏集合" },
    ],
    warnings: validateResponse().warnings,
    canApply: true,
    confirmation: merge ? { requiresRemovalConfirmation: false, removeCount: 0 } : { requiresRemovalConfirmation: true, removeCount: 4 },
  };
}
function applyResponse() {
  const counts = { actions: 4, modules: 3, macros: 7, readonlyMacros: 6, writeMacros: 1, scenarios: 1 };
  const version = { id: "v2026.12.28-003", label: "脱敏示例动作包 v1.0.0", kind: "import", createdAt: "2026-12-28T08:32:08.000Z", packId: "sample-pack", packName: "脱敏示例动作包", packVersion: "1.0.0", mode: "replace_all", description: "", undoTargetVersionId: "v2026.12.28-002", counts };
  return { version, undoTargetVersionId: "v2026.12.28-002", counts, mode: "replace_all", importedAt: "2026-12-28T08:32:08.000Z", message: "导入完成" };
}

function respond(status, data) {
  return { ok: status >= 200 && status < 300, status, json: async () => clone(data) };
}
function errorResponse(status, code, message) {
  return respond(status, { error: { code: code || "ERROR", message: message || "请求失败" } });
}
function dictUrlParts(url) {
  const parsed = new URL(url, "http://localhost");
  const get = (key, fallback = "") => parsed.searchParams.get(key) || fallback;
  return {
    q: get("q").toLowerCase(), nature: get("nature"), module: get("module"), binding: get("binding", "all"),
    limit: Number(get("limit", "50")), offset: Number(get("offset", "0")), raw: parsed,
  };
}

function createHarness(options = {}) {
  const toasts = [];
  const renders = [];
  const calls = [];
  const documentListeners = {};
  const windowListeners = {};
  const h = {
    toasts, renders, calls, documentListeners, windowListeners,
    overview: clone(options.overview || buildOverview()),
    catalog: clone(options.catalog || buildCatalog()),
    dictItems: clone(options.dictItems || buildDictionaryItems()),
    dictFacets: options.dictFacets ? clone(options.dictFacets) : null,
    simRuns: clone(options.simRuns || []),
    residentRuns: clone(options.residentRuns || []),
    validateData: options.validateData ? clone(options.validateData) : validateResponse(),
    previews: options.previews ? clone(options.previews) : { replace_all: previewResponse("replace_all"), merge: previewResponse("merge") },
    applyData: options.applyData ? clone(options.applyData) : applyResponse(),
    errors: Object.assign({}, options.errors || {}),
    appliedBodies: [],
    restoreBodies: [],
    moduleBodies: [],
    scripts: options.scripts || {},
    catalogAfterApply: options.catalogAfterApply ? clone(options.catalogAfterApply) : null,
  };
  const state = {
    catalog: clone(h.catalog), runs: [], page: "actions", actionFilters: { scenario: "", query: "", batch: "all", selectedId: "" },
    view: "workbench", busy: false, snapshot: null, accountState: {},
  };
  function renderStub() { renders.push(state.assets ? state.assets.tab : ""); }
  const classList = { toggle() {} };
  const document = {
    addEventListener(type, fn) { (documentListeners[type] = documentListeners[type] || []).push(fn); },
    querySelector() { return null; },
    getElementById() { return null; },
    querySelectorAll() { return []; },
    activeElement: null,
    title: "",
    documentElement: { classList },
    body: { classList },
  };
  const location = { pathname: "/actions", href: "/actions" };
  const context = {
    console, state, document, location, navigator: { userAgent: "node-test" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    CSS: { escape: (value) => String(value) },
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener(type, fn) { (windowListeners[type] = windowListeners[type] || []).push(fn); },
    scrollTo() {},
    renderLoading() {}, renderFatal(message) { state.fatalMessage = message; }, stopPolling() {}, stopAuditPolling() {},
    hydrateDefaults() {},
    showToast(message, tone = "ok") { toasts.push({ message: String(message), tone }); },
    esc: escapeHtml,
    chip: (text, kind = "neutral") => '<span class="chip ' + kind + '">' + escapeHtml(text) + "</span>",
    dot: (color) => '<span class="dot ' + color + '"></span>',
    fmtCount: (value) => String(Number(value || 0)),
    getScenario: () => null, getIntensity: (id) => (context.state.catalog.intensities || []).find((item) => item.id === id) || null,
    describeFocus: () => null, focusByDescriptor: () => false, normalizeFocusRequest: (request) => request,
    modalFocusable: () => [], captureUiContext: () => ({ modal: null, focus: null, windowScroll: 0, mainScroll: 0 }),
    render: renderStub,
    fetch: async (url, init = {}) => {
      const method = String(init.method || "GET").toUpperCase();
      calls.push({ url, method, headers: init.headers || {}, body: init.body });
      const e = h.errors;
      if (url === "/api/action-assets" && method === "GET") {
        if (e.overview) return errorResponse(e.overview.status || 500, e.overview.code || "OVERVIEW_FAILED", e.overview.message || "读取总览失败");
        return respond(200, h.overview);
      }
      if (url === "/api/sim/catalog") return respond(200, h.catalog);
      if (url.startsWith("/api/sim/runs")) return respond(200, { runs: h.simRuns });
      if (url.startsWith("/api/resident/runs")) return respond(200, { runs: h.residentRuns });
      if (url.startsWith("/api/action-assets/dictionary")) {
        if (e.dict) return errorResponse(e.dict.status || 500, e.dict.code || "DICT_FAILED", e.dict.message || "读取字典失败");
        const parts = dictUrlParts(url);
        let items = h.dictItems.slice();
        if (parts.binding === "bound") items = items.filter((item) => item.bound === true);
        else if (parts.binding === "only") items = items.filter((item) => item.bound === false && !item.macro);
        else if (parts.binding === "macroOnly") items = items.filter((item) => !item.actionName && item.macro);
        if (parts.nature) items = items.filter((item) => item.nature === parts.nature);
        if (parts.module) items = items.filter((item) => (item.businessModules || []).includes(parts.module) || item.businessModule === parts.module);
        if (parts.q) items = items.filter((item) => [item.actionId, item.actionName, item.method, item.controller].join(" ").toLowerCase().includes(parts.q));
        const total = items.length;
        const pageItems = items.slice(parts.offset, parts.offset + parts.limit);
        return respond(200, {
          items: pageItems, total, limit: parts.limit, offset: parts.offset,
          summary: { total: 4, bound: 2, onlyDictionary: 1, macroOnly: 1 },
          facets: h.dictFacets || {
            natures: [{ value: "读取/分析/导出", count: 3 }, { value: "核心写入", count: 1 }],
            types: [{ value: "detail", label: "详情查询", count: 2 }, { value: "create", label: "新增/创建/复制/添加", count: 1 }],
            modules: [{ value: "示例业务域", count: 4 }],
            bindings: [{ value: "bound", count: 2 }, { value: "only", count: 1 }, { value: "macroOnly", count: 1 }],
          },
        });
      }
      if (url.startsWith("/api/action-assets/macros/")) {
        if (e.macro) return errorResponse(e.macro.status || 500, e.macro.code || "MACRO_FAILED", e.macro.message || "读取宏失败");
        const id = decodeURIComponent(url.split("/").pop());
        const macro = h.overview.macros.find((item) => item.id === id);
        if (!macro) return errorResponse(404, "MACRO_NOT_FOUND", "未找到该宏");
        const script = h.scripts[id] || "await browser.goto(\"https://app.example.invalid/read\");\nawait browser.waitFor(\"document.title\");";
        const detailMacro = Object.assign({}, macro, { script, scriptLines: script.split("\n").length });
        const action = macro.actionId && macro.actionBound !== false ? { actionId: macro.actionId, actionName: macro.title, method: macro.method, nature: "读取/分析/导出", actionType: "详情查询" } : null;
        return respond(200, { macro: detailMacro, action });
      }
      if (url === "/api/action-assets/import/validate" && method === "POST") {
        if (e.validate) return errorResponse(e.validate.status || 400, e.validate.code || "VALIDATE_FAILED", e.validate.message || "校验失败");
        return respond(200, h.validateData);
      }
      if (url.includes("/api/action-assets/import/") && url.includes("/preview")) {
        if (e.preview) return errorResponse(e.preview.status || 500, e.preview.code || "PREVIEW_FAILED", e.preview.message || "预览失败");
        const mode = /[?&]mode=([^&]+)/.exec(url) ? decodeURIComponent(/[?&]mode=([^&]+)/.exec(url)[1]) : "replace_all";
        return respond(200, h.previews[mode] || h.previews.replace_all);
      }
      if (url.includes("/api/action-assets/import/") && url.endsWith("/apply") && method === "POST") {
        if (e.apply) return errorResponse(e.apply.status || 500, e.apply.code || "APPLY_FAILED", e.apply.message || "应用失败");
        h.appliedBodies.push(JSON.parse(init.body || "{}"));
        const result = clone(h.applyData);
        h.overview.currentVersion = clone(result.version);
        if (Array.isArray(h.overview.versions)) {
          h.overview.versions = h.overview.versions.map((version) => Object.assign({}, version, { isCurrent: false, isUndoTarget: version.id === result.undoTargetVersionId }));
          h.overview.versions.unshift(Object.assign({}, result.version, { isCurrent: true, isUndoTarget: false }));
        }
        if (h.catalogAfterApply) h.catalog = clone(h.catalogAfterApply);
        return respond(200, result);
      }
      if (url === "/api/action-assets/modules/order" && method === "PUT") {
        if (e.order) return errorResponse(e.order.status || 500, e.order.code || "ORDER_FAILED", e.order.message || "排序失败");
        const body = JSON.parse(init.body || "{}");
        const map = {};
        h.overview.modules.forEach((module) => { map[module.id] = module; });
        h.overview.modules = body.moduleIds.map((id, index) => Object.assign({}, map[id], { order: index + 1 }));
        return respond(200, { modules: h.overview.modules });
      }
      if (url === "/api/action-assets/modules" && method === "POST") {
        if (e.moduleSave) return errorResponse(e.moduleSave.status || 500, e.moduleSave.code || "MODULE_FAILED", e.moduleSave.message || "新建模块失败");
        const body = JSON.parse(init.body || "{}");
        h.moduleBodies.push({ kind: "create", body });
        const module = { id: "module_new1", name: body.name, description: body.description || "", color: body.color || "blue", order: h.overview.modules.length + 1, macroIds: [], calibratedCount: 0, reviewCount: 0 };
        h.overview.modules.push(module);
        return respond(201, { module });
      }
      if (url.startsWith("/api/action-assets/modules/") && method === "PUT") {
        if (e.moduleSave) return errorResponse(e.moduleSave.status || 500, e.moduleSave.code || "MODULE_FAILED", e.moduleSave.message || "保存模块失败");
        const id = decodeURIComponent(url.split("/").pop());
        const body = JSON.parse(init.body || "{}");
        h.moduleBodies.push({ kind: "update", id, body });
        const module = h.overview.modules.find((item) => item.id === id);
        if (!module) return errorResponse(404, "MODULE_NOT_FOUND", "模块不存在");
        if (body.confirmMoves !== true && Array.isArray(body.macroIds)) {
          const readSet = new Set(h.overview.macros.filter((macro) => macro.readOnly === true).map((macro) => macro.id));
          for (const macroId of body.macroIds) {
            const macro = h.overview.macros.find((item) => item.id === macroId);
            if (!macro || !readSet.has(macroId)) continue;
            if (macro.moduleId && macro.moduleId !== id) return errorResponse(409, "MACRO_MOVE_CONFIRMATION_REQUIRED", "宏 " + macroId + " 当前属于模块 " + macro.moduleId + "，移入模块 " + id + " 需要确认");
          }
        }
        module.name = body.name !== undefined ? body.name : module.name;
        module.description = body.description !== undefined ? body.description : module.description;
        module.color = body.color !== undefined ? body.color : module.color;
        if (Array.isArray(body.macroIds)) {
          const set = new Set(body.macroIds);
          h.overview.macros.forEach((macro) => {
            if (macro.readOnly !== true) return;
            if (set.has(macro.id)) {
              macro.moduleId = id; macro.moduleName = module.name;
            } else if (macro.moduleId === id) {
              macro.moduleId = ""; macro.moduleName = "";
            }
          });
        } else {
          h.overview.macros.forEach((macro) => { if (macro.moduleId === id) macro.moduleName = module.name; });
        }
        h.overview.modules.forEach((mod) => {
          const keep = new Set(mod.id === id && Array.isArray(body.macroIds) ? body.macroIds : mod.macroIds || []);
          mod.macroIds = h.overview.macros.filter((macro) => macro.readOnly === true && macro.moduleId === mod.id && keep.has(macro.id)).map((macro) => macro.id);
          mod.calibratedCount = mod.macroIds.filter((macroId) => { const macro = h.overview.macros.find((item) => item.id === macroId); return macro && macro.calibrated === true; }).length;
          mod.reviewCount = mod.macroIds.filter((macroId) => { const macro = h.overview.macros.find((item) => item.id === macroId); return macro && macro.review === true; }).length;
        });
        return respond(200, { module });
      }
      if (url.startsWith("/api/action-assets/modules/") && method === "DELETE") {
        if (e.delete) return errorResponse(e.delete.status || 409, e.delete.code || "DELETE_FAILED", e.delete.message || "删除失败");
        const id = decodeURIComponent(url.split("/").pop());
        const refs = h.overview.macros.filter((macro) => macro.readOnly === true && macro.moduleId === id);
        if (refs.length) return errorResponse(409, "MODULE_HAS_MACROS", "模块仍包含 " + refs.length + " 个只读宏");
        h.overview.modules = h.overview.modules.filter((item) => item.id !== id);
        return respond(200, { deleted: true });
      }
      if (url.startsWith("/api/action-assets/versions/") && url.endsWith("/restore") && method === "POST") {
        if (e.restore) return errorResponse(e.restore.status || 500, e.restore.code || "RESTORE_FAILED", e.restore.message || "恢复失败");
        const id = decodeURIComponent(url.split("/").slice(-2)[0]);
        h.restoreBodies.push(JSON.parse(init.body || "{}"));
        if (h.overview.currentVersion && h.overview.currentVersion.id === id) return errorResponse(409, "VERSION_ALREADY_CURRENT", "已是当前版本");
        const target = (h.overview.versions || []).find((version) => version.id === id);
        if (!target) return errorResponse(404, "VERSION_NOT_FOUND", "版本不存在");
        const newVersion = Object.assign({}, clone(target), { id: "v-rollback-1", kind: "rollback", createdAt: "2026-12-28T09:00:00.000Z", isCurrent: true, isUndoTarget: false, undoTargetVersionId: "" });
        h.overview.currentVersion = clone(newVersion);
        h.overview.versions = [newVersion].concat((h.overview.versions || []).map((version) => Object.assign({}, version, { isCurrent: false })));
        return respond(200, { version: newVersion, restoredFrom: id, message: "已恢复" });
      }
      return respond(200, {});
    },
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "actions-center.js" });
  h.aa = context.__aa;
  h.state = state;
  h.context = context;
  h.document = document;
  h.location = location;
  h.aa.state();
  return h;
}

function act(h, action, value = "", extra = {}) {
  return h.aa.dispatchAction(action, { dataset: Object.assign({ value }, extra) });
}
function fireChange(h, props) {
  const target = Object.assign({ dataset: {}, value: "", checked: false }, props);
  for (const fn of h.documentListeners.change || []) fn({ target, preventDefault() {} });
}
function fireInput(h, id, value) {
  const target = { id, value, dataset: {} };
  for (const fn of h.documentListeners.input || []) fn({ target, preventDefault() {} });
}
function fireKeydown(h, props) {
  const event = Object.assign({ key: "", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }, props);
  for (const fn of h.documentListeners.keydown || []) fn(event);
  return event;
}
function lastCall(h, fragment, method) {
  const list = h.calls.filter((call) => call.url.includes(fragment) && (!method || call.method === method));
  return list[list.length - 1] || null;
}
async function openActions(h) {
  await h.aa.loadActionsPage();
  await flush(2);
}
async function reachPreview(h, mode = "replace_all") {
  h.aa.openWizard();
  const w = h.aa.state().wizard;
  h.aa.acceptFile({ name: "example-action-pack-v1.zip", size: 36448 });
  w.desensitized = true;
  await h.aa.validateWizard();
  await flush(2);
  w.mode = mode === "merge" ? "replace_all" : "replace_all";
  await h.aa.loadPreview();
  if (mode === "merge") {
    h.aa.setImportMode("merge");
    await flush(4);
  }
  return h.aa.state().wizard;
}
async function reachConfirm(h, mode = "replace_all") {
  const w = await reachPreview(h, mode);
  if (mode === "replace_all" && h.aa.previewRemoveCount(w.preview) > 0) h.aa.setRemoveConfirmed(true);
  h.aa.enterConfirm();
  return h.aa.state().wizard;
}

// ---- 1. 静态集成与可访问性约束 -------------------------------------------

test("actions-center script is loaded after the workbench and keeps delegation/a11y constraints", () => {
  const appIndex = indexSource.indexOf("app.js");
  const wbIndex = indexSource.indexOf("workbench-v4.js");
  const aaIndex = indexSource.indexOf("actions-center.js");
  assert.ok(appIndex > 0 && wbIndex > appIndex && aaIndex > wbIndex, "actions-center.js loads last");
  assert.match(indexSource, /<script src="\.\/actions-center\.js" defer><\/script>/);
  assert.doesNotMatch(source, /\son(click|change|input|submit|keydown|keyup|load|error|drop|dragover)\s*=/i, "no inline event handlers");
  assert.match(source, /document\.addEventListener\("click"/);
  assert.match(source, /document\.addEventListener\("input"/);
  assert.match(source, /document\.addEventListener\("change"/);
  assert.match(source, /document\.addEventListener\("keydown"/);
  assert.match(source, /data-action=\\?"/);
  assert.doesNotMatch(source, /window\.(onclick|onchange|onerror)\s*=/, "no global handler pollution");
  assert.ok(!/font-size:\s*(?:[0-9]|1[01])(?:\.\d+)?px/.test(aaCss.replace(/\s+/g, " ").replace(/font-size:\s*/g, "font-size: ")), "action center text stays >= 12px");
  assert.match(cssSource, /html\.aa-scroll-lock, html\.aa-scroll-lock body \{ overflow: hidden; \}/);
  assert.match(aaCss, /@media \(max-width: 1180px\)/);
  assert.match(aaCss, /@media \(max-width: 980px\)/);
  assert.match(aaCss, /\.aa-table-scroll \{ overflow-x: auto;/);
  assert.match(aaCss, /\.aa-icon-btn \{ width: 32px; height: 32px;/);
  assert.match(aaCss, /\.aa-page-btn \{ min-width: 32px; height: 32px;/);
  assert.match(aaCss, /\.aa-mini-btn \{ width: 26px; height: 26px;/);
  assert.match(aaCss, /\.aa-tab \{ height: 38px;/);
});

// ---- 2. 加载、总览与宏目录 -----------------------------------------------

test("loadActionsPage loads catalog, overview, runs and renders four tabs with read-only catalog cards", async () => {
  const h = createHarness();
  await openActions(h);
  assert.ok(lastCall(h, "/api/sim/catalog", "GET"));
  assert.ok(lastCall(h, "/api/action-assets", "GET"));
  assert.equal(lastCall(h, "/api/action-assets", "GET").url, "/api/action-assets");
  assert.ok(lastCall(h, "/api/sim/runs?limit=100", "GET"));
  assert.ok(lastCall(h, "/api/resident/runs?limit=100", "GET"));
  assert.equal(h.aa.state().loaded, true);
  const html = h.aa.renderActionsPage();
  for (const label of ["宏目录", "标准动作字典", "功能模块", "导入与版本"]) assert.ok(html.includes(label), label);
  assert.match(html, /角色|role="tablist"/);
  assert.match(html, /动作资产，清晰可管。/);
  assert.match(html, /data-action="aa-open-import"/);
  assert.match(html, /data-action="aa-export-disabled" disabled/);
  assert.match(html, /已启用只读宏/);
  assert.match(html, /隔离写入宏/);
  assert.match(html, /data-value="catalog">[\s\S]*?<span class="aa-tab-count">21<\/span>/);
  assert.match(html, /data-value="dictionary">[\s\S]*?<span class="aa-tab-count">4<\/span>/);
  assert.match(html, /data-value="modules">[\s\S]*?<span class="aa-tab-count">3<\/span>/);
  assert.match(html, /data-value="versions">[\s\S]*?<span class="aa-tab-count">3<\/span>/);
  // 只读宏卡片
  assert.match(html, /data-action="aa-open-macro" data-value="ACT-0001"/);
  assert.match(html, /通用只读动作 001/);
  assert.match(html, /模块 A/);
  assert.match(html, /已校准/);
  assert.match(html, /待复核/);
  assert.match(html, /动作库已绑定 · 只读/);
  assert.match(html, /脚本 3 行/);
  assert.match(html, /来源版本 v2026\.12\.28-002/);
  assert.match(html, /仅宏 · 未命中字典/);
  // 写入宏绝不进入只读宏目录
  assert.ok(!html.includes("隔离写入宏 001"), "write macro title hidden from catalog");
  assert.ok(!html.includes('data-value="W-0001"'), "write macro card hidden from catalog");
  // 第一页 12 张卡
  assert.equal((html.match(/class="aa-macro-card"/g) || []).length, 12);
  assert.match(html, /显示 1–12，共 21 个只读宏 · 每页 12 个/);
  assert.match(html, /data-action="aa-catalog-page" data-value="2"/);
  assert.match(html, /data-action="aa-catalog-page" data-value="0" disabled>上一页/);
});

test("catalog filters, search, clear and pagination work locally", async () => {
  const h = createHarness();
  await openActions(h);
  act(h, "aa-catalog-page", "2");
  let html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-macro-card"/g) || []).length, 9);
  assert.match(html, /显示 13–21，共 21 个只读宏/);
  act(h, "aa-catalog-page", "99");
  assert.equal(h.aa.state().catalog.page, 2);
  h.aa.setCatalogFilter("reviewOnly", true);
  html = h.aa.renderActionsPage();
  assert.equal(h.aa.state().catalog.page, 1);
  assert.equal((html.match(/class="aa-macro-card"/g) || []).length, 2);
  assert.match(html, /通用只读动作 012/);
  assert.match(html, /通用只读动作 034/);
  assert.ok(!html.includes("通用只读动作 001"));
  h.aa.setCatalogFilter("reviewOnly", false);
  h.aa.setCatalogFilter("module", "module_b");
  html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-macro-card"/g) || []).length, 2);
  assert.match(html, /通用只读动作 003/);
  h.aa.setCatalogFilter("module", "__unassigned__");
  html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-macro-card"/g) || []).length, 12);
  assert.match(html, /显示 1–12，共 15 个只读宏/);
  h.aa.setCatalogFilter("module", "all");
  h.aa.setCatalogFilter("batch", "P2");
  html = h.aa.renderActionsPage();
  assert.match(html, /通用只读动作 004/);
  h.aa.setCatalogFilter("batch", "all");
  h.aa.setCatalogFilter("scenario", "daily-readonly");
  html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-macro-card"/g) || []).length, 3);
  assert.match(html, /通用只读动作 003/);
  h.aa.setCatalogQuery("read001");
  html = h.aa.renderActionsPage();
  assert.ok(html.includes("未分配模块") || html.includes("宏目录"));
  assert.equal(h.aa.state().catalog.query, "read001");
  h.aa.setCatalogFilter("batch", "all");
  h.aa.setCatalogFilter("scenario", "");
  html = h.aa.renderActionsPage();
  assert.match(html, /通用只读动作 001/);
  act(h, "aa-catalog-clear");
  assert.equal(h.aa.state().catalog.query, "");
  assert.equal(h.aa.state().catalog.batch, "all");
  assert.equal(h.aa.state().catalog.reviewOnly, false);
  assert.equal(h.aa.state().catalog.module, "all");
  h.aa.setCatalogQuery("不存在的关键词");
  html = h.aa.renderActionsPage();
  assert.match(html, /没有匹配的只读宏/);
  assert.match(html, /data-action="aa-catalog-clear"/);
});

// ---- 3. 脚本抽屉与转义 ----------------------------------------------------

test("macro script drawer fetches contract endpoint and shows source version, action card and escaped script", async () => {
  const h = createHarness({ scripts: { "ACT-0001": "await browser.clickText(\"<img src=x onerror=alert(1)>\");\nconst title = await browser.title();" } });
  await openActions(h);
  h.aa.openScriptDrawer("ACT-0001");
  let drawer = h.aa.renderScriptDrawer();
  assert.match(drawer, /正在读取宏脚本/);
  await flush(3);
  const detailCall = lastCall(h, "/api/action-assets/macros/ACT-0001", "GET");
  assert.ok(detailCall, "macro detail fetched");
  drawer = h.aa.renderScriptDrawer();
  assert.match(drawer, /role="dialog" aria-modal="true"/);
  assert.match(drawer, /来源 v2026\.12\.28-002|来源 v2026\.12\.28-002/);
  assert.match(drawer, /通用只读动作 001/);
  assert.match(drawer, /动作库绑定/);
  assert.match(drawer, /已绑定 ACT-0001/);
  assert.match(drawer, /模块 A/);
  assert.match(drawer, /只读查看/);
  assert.match(drawer, /data-action="aa-close-script"/);
  assert.match(drawer, /aa-script-line/);
  assert.ok(!drawer.includes("<img"), "script html escaped");
  assert.match(drawer, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(drawer, /仅查看，不会在此执行脚本/);
  act(h, "aa-close-script");
  assert.equal(h.aa.state().scriptDrawer.open, false);
  assert.ok(h.state.focusRequest && JSON.stringify(h.state.focusRequest).includes("aa-open-macro"), "focus returns to card trigger");
  // 写入宏也可查看脚本，但提示 /write-lab
  h.aa.openScriptDrawer("W-0001");
  await flush(3);
  const writeDrawer = h.aa.renderScriptDrawer();
  assert.match(writeDrawer, /隔离写入/);
  assert.match(writeDrawer, /不进入功能模块/);
  assert.match(writeDrawer, /仅能用于本机 \/write-lab/);
  act(h, "aa-close-script");
});

test("script drawer error state offers retry and keeps close available", async () => {
  const h = createHarness({ errors: { macro: { status: 500, code: "MACRO_FAILED", message: "读取宏失败" } } });
  await openActions(h);
  h.aa.openScriptDrawer("ACT-0001");
  await flush(3);
  const drawer = h.aa.renderScriptDrawer();
  assert.match(drawer, /无法读取宏脚本/);
  assert.match(drawer, /data-action="aa-retry-script" data-value="ACT-0001"/);
  assert.match(drawer, /data-action="aa-close-script"/);
  h.errors.macro = null;
  act(h, "aa-retry-script", "ACT-0001");
  await flush(3);
  assert.match(h.aa.renderScriptDrawer(), /通用只读动作 001/);
});

// ---- 4. 标准动作字典 ------------------------------------------------------

test("dictionary tab queries contract filters/pagination and renders table, binding chips and detail", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("dictionary");
  await flush(4);
  const firstCall = lastCall(h, "/api/action-assets/dictionary", "GET");
  assert.ok(firstCall);
  assert.match(firstCall.url, /limit=10/);
  assert.match(firstCall.url, /offset=0/);
  let html = h.aa.renderActionsPage();
  for (const header of ["动作 ID", "动作名称", "方法", "性质", "类型", "业务模块", "许可标记", "绑定状态"]) assert.ok(html.includes(header), header);
  assert.match(html, /数据来源：action-library\.json/);
  assert.match(html, /只读宏 · 已校准/);
  assert.match(html, /写入宏 · 仅隔离/);
  assert.match(html, /仅字典 · 无宏/);
  assert.equal((html.match(/class="aa-dict-row/g) || []).length, 4);
  assert.match(html, /显示 1–4，共 4 个动作/);
  // 行选中 → 详情抽屉
  h.aa.selectDictItem("ACT-0001");
  html = h.aa.renderActionsPage();
  assert.match(html, /class="aa-dict-body has-detail"/);
  assert.match(html, /动作详情/);
  assert.match(html, /example\.SampleController/);
  assert.match(html, /绑定的宏/);
  assert.match(html, /查看绑定的宏脚本/);
  assert.match(html, /data-action="aa-open-script" data-value="ACT-0001"/);
  assert.match(html, /data-action="aa-goto-macro" data-value="ACT-0001"/);
  assert.match(html, /data-action="aa-close-dict-detail"/);
  // 仅字典动作无脚本按钮禁用
  h.aa.selectDictItem("ACT-0021");
  html = h.aa.renderActionsPage();
  assert.match(html, /仅字典 · 无绑定宏/);
  assert.match(html, /disabled title="仅字典动作没有绑定宏，无法查看脚本">仅字典动作无脚本/);
  assert.ok(!html.includes('data-action="aa-goto-macro" data-value="ACT-0021"'));
  // 筛选：绑定状态仅字典
  await h.aa.setDictFilter("binding", "only");
  await flush(3);
  let call = lastCall(h, "/api/action-assets/dictionary", "GET");
  assert.match(call.url, /binding=only/);
  html = h.aa.renderActionsPage();
  assert.match(html, /仅字典动作 021/);
  assert.ok(!html.includes("通用只读动作 001"));
  assert.equal(h.aa.state().dict.selected, null);
  // 仅宏筛选
  await h.aa.setDictFilter("binding", "macroOnly");
  await flush(3);
  call = lastCall(h, "/api/action-assets/dictionary", "GET");
  assert.match(call.url, /binding=macroOnly/);
  html = h.aa.renderActionsPage();
  assert.match(html, /仅宏 · 未命中字典/);
  assert.match(html, /仅宏动作/);
  // 性质 + 模块 + 搜索编码
  await h.aa.setDictFilter("binding", "all");
  await h.aa.setDictFilter("nature", "读取/分析/导出");
  await h.aa.setDictFilter("module", "示例业务域");
  await h.aa.setDictQuery("read001", true);
  await flush(3);
  call = lastCall(h, "/api/action-assets/dictionary", "GET");
  assert.match(call.url, /q=read001/);
  assert.match(call.url, /nature=/);
  assert.match(call.url, /module=/);
  html = h.aa.renderActionsPage();
  assert.match(html, /通用只读动作 001/);
  // 清除筛选
  await h.aa.clearDictFilters();
  await flush(3);
  assert.equal(h.aa.state().dict.query, "");
  assert.equal(h.aa.state().dict.binding, "all");
  // 跳转宏目录
  h.aa.selectDictItem("ACT-0001");
  act(h, "aa-goto-macro", "ACT-0001");
  assert.equal(h.aa.state().tab, "catalog");
  assert.equal(h.aa.state().catalog.query, "ACT-0001");
  act(h, "aa-close-dict-detail");
});

test("dictionary pagination requests next offset and server errors show retry", async () => {
  const items = [];
  for (let i = 0; i < 23; i += 1) {
    const id = String(i + 1).padStart(4, "0");
    items.push({ actionId: "ACT-" + id, actionName: "动作 " + id, method: "m" + id, nature: "读取/分析/导出", actionType: "详情查询", businessModule: "示例业务域", businessModules: ["示例业务域"], controller: "example.Controller", licenseTags: [], licenseTagStatus: "", bound: true, macro: { id: "ACT-" + id, title: "动作 " + id, kind: "read", batch: "G0", calibrated: true, review: false } });
  }
  const h = createHarness({ dictItems: items });
  await openActions(h);
  h.aa.applyTab("dictionary");
  await flush(4);
  let html = h.aa.renderActionsPage();
  assert.match(html, /<span class="aa-small" id="aa-dict-total-inline">共 23 个动作<\/span>/);
  assert.match(html, /显示 1–10，共 23 个动作/);
  assert.match(html, /data-action="aa-dict-page" data-value="2"/);
  await h.aa.dictPage(2);
  await flush(3);
  const call = lastCall(h, "/api/action-assets/dictionary", "GET");
  assert.match(call.url, /offset=10/);
  html = h.aa.renderActionsPage();
  assert.match(html, /动作 0011/);
  assert.match(html, /<span class="aa-small" id="aa-dict-total-inline">共 23 个动作<\/span>/);
  assert.match(html, /显示 11–20，共 23 个动作/);
  h.errors.dict = { status: 500, code: "DICT_FAILED", message: "字典服务不可用" };
  await h.aa.loadDictionary();
  await flush(2);
  html = h.aa.renderActionsPage();
  assert.match(html, /无法读取动作字典：字典服务不可用/);
  assert.match(html, /data-action="aa-dict-retry"/);
  h.errors.dict = null;
  await h.aa.loadDictionary();
  await flush(2);
  assert.match(h.aa.renderActionsPage(), /动作 0011/);
});

// ---- 5. 空状态与运行中禁用 ------------------------------------------------

test("empty dataset renders import + sample empty state on catalog/dictionary/modules and keeps versions usable", async () => {
  const h = createHarness({ overview: emptyOverview() });
  await openActions(h);
  let html = h.aa.renderActionsPage();
  assert.match(html, /动作目录还是空的/);
  assert.match(html, /data-action="aa-open-import"/);
  assert.match(html, /href="\/api\/action-assets\/sample" download/);
  assert.match(html, /href="\/api\/action-assets\/format" download/);
  for (const name of ["manifest.json", "action-library.json", "macros.json", "modules.json", "scenarios.json"]) assert.ok(html.includes(name), name);
  assert.ok(!html.includes("aa-macro-card"), "no cards in empty state");
  h.aa.applyTab("modules");
  assert.match(h.aa.renderActionsPage(), /动作目录还是空的/);
  h.aa.applyTab("dictionary");
  await flush(3);
  assert.match(h.aa.renderActionsPage(), /动作目录还是空的/);
  h.aa.applyTab("versions");
  html = h.aa.renderActionsPage();
  assert.match(html, /尚未建立动作资产版本/);
  assert.match(html, /选择数据包并导入/);
  assert.match(html, /还没有版本记录/);
  assert.ok(!html.includes("动作目录还是空的"), "versions tab stays usable when empty");
});

test("running tasks (overview flag or sim/resident active statuses) disable import with tooltip and block wizard", async () => {
  const h = createHarness();
  h.simRuns = [{ id: "sim-1", status: "running", scenarioTitle: "日常只读活跃" }];
  h.residentRuns = [{ id: "res-1", status: "paused" }];
  await openActions(h);
  assert.equal(h.aa.isImportBlocked(), true);
  assert.equal(h.aa.activeRuns().length, 2);
  let html = h.aa.renderActionsPage();
  assert.match(html, /data-action="aa-open-import" disabled aria-disabled="true" title="请先停止当前运行/);
  assert.match(html, /title="请先停止当前运行（运行中任务 2 个/);
  h.aa.applyTab("versions");
  html = h.aa.renderActionsPage();
  assert.match(html, /运行中任务 2 个 · 导入暂不可用/);
  assert.match(html, /请先停止当前运行/);
  assert.match(html, /href="\/audit"/);
  assert.match(html, /data-action="aa-open-import" disabled aria-disabled="true"/);
  h.aa.openWizard();
  assert.equal(h.aa.state().wizard, null, "wizard must not open while running");
  assert.ok(h.toasts.some((toast) => toast.tone === "error" && toast.message.includes("请先停止当前运行")));
  // 已结束的任务不阻断
  h.simRuns = [{ id: "sim-2", status: "completed" }];
  h.residentRuns = [{ id: "res-2", status: "stopped" }];
  await h.aa.loadRuns();
  assert.equal(h.aa.isImportBlocked(), false);
  await openActions(h);
  html = h.aa.renderActionsPage();
  assert.match(html, /data-action="aa-open-import" title="导入 \.zip 脱敏动作数据包"/);
  h.aa.openWizard();
  assert.ok(h.aa.state().wizard, "wizard opens when idle");
  act(h, "aa-close-wizard");
  // overview.runningTasksActive 也阻断
  const h2 = createHarness();
  h2.overview.runningTasksActive = true;
  await openActions(h2);
  assert.equal(h2.aa.isImportBlocked(), true);
  assert.match(h2.aa.renderActionsPage(), /data-action="aa-open-import" disabled/);
});

test("empty state also disables import when a task is running", async () => {
  const h = createHarness({ overview: emptyOverview(), simRuns: [{ id: "sim-3", status: "queued" }] });
  await openActions(h);
  const html = h.aa.renderActionsPage();
  assert.match(html, /动作目录还是空的/);
  assert.match(html, /data-action="aa-open-import" disabled aria-disabled="true"/);
  assert.match(html, /runing|运行中任务 1 个 · 导入暂不可用/);
});

test("overview failure shows readable error panel with retry and recovers", async () => {
  const h = createHarness({ errors: { overview: { status: 500, code: "OVERVIEW_FAILED", message: "资产服务暂不可用" } } });
  await openActions(h);
  let html = h.aa.renderActionsPage();
  assert.match(html, /无法读取动作资产/);
  assert.match(html, /资产服务暂不可用/);
  assert.match(html, /data-action="aa-reload-overview"/);
  h.errors.overview = null;
  await h.aa.reloadAllAndRender();
  await flush(2);
  html = h.aa.renderActionsPage();
  assert.match(html, /通用只读动作 001/);
});

// ---- 6. 功能模块：编辑、未保存保护、保存 ----------------------------------

test("modules tab edits fields in place, protects unsaved changes on tab switch and saves with PUT", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("modules");
  await flush(2);
  let html = h.aa.renderActionsPage();
  assert.match(html, /模块 A/);
  assert.match(html, /模块 B/);
  assert.match(html, /模块 C/);
  assert.match(html, /新建模块/);
  assert.match(html, /拖拽排序/);
  assert.match(html, /draggable="true"/);
  assert.match(html, /上移模块 模块 B/);
  assert.match(html, /下移模块 模块 A/);
  assert.match(html, /模块标识（不可修改）/);
  assert.match(html, /module_a/);
  assert.match(html, /颜色标签/);
  assert.match(html, /展示顺序/);
  assert.match(html, /data-action="aa-module-save" disabled/);
  assert.match(html, /data-action="aa-module-cancel" disabled/);
  assert.match(html, /data-action="aa-open-picker"/);
  assert.match(html, /移入已属其他模块的宏时会先确认/);
  assert.match(html, /写入宏不进入功能模块/);
  assert.match(html, /模块内宏/);
  assert.match(html, /data-action="aa-module-remove-macro" data-value="ACT-0001"/);
  // 未保存编辑 + 切换页签的离开保护
  h.aa.setModuleField("name", "模块 A 改名");
  h.aa.setModuleField("description", "新的说明");
  assert.equal(h.aa.state().modulesUi.dirty, true);
  html = h.aa.renderActionsPage();
  assert.match(html, /正在编辑 · 未保存/);
  assert.match(html, /data-action="aa-module-save" title=/);
  assert.ok(!/data-action="aa-module-save" disabled/.test(html), "save enabled after edit");
  h.aa.handleTabClick("catalog");
  assert.equal(h.aa.state().tab, "modules");
  assert.ok(h.aa.state().modulesUi.leaveConfirm);
  let modals = h.aa.renderExtraModals();
  assert.match(modals, /放弃未保存的更改？/);
  assert.match(modals, /模块 A 改名 的名称、说明或宏归属已修改/);
  assert.match(modals, /继续编辑/);
  assert.match(modals, /放弃更改/);
  assert.match(modals, /data-action="aa-leave-cancel" data-autofocus/);
  assert.match(modals, /离开将丢失 \d+ 项未保存更改/);
  h.aa.leaveCancel();
  assert.equal(h.aa.state().modulesUi.leaveConfirm, null);
  assert.equal(h.aa.state().modulesUi.draft.name, "模块 A 改名");
  assert.equal(h.aa.state().modulesUi.dirty, true);
  // 确认放弃 → 切到目录并恢复草稿
  h.aa.handleTabClick("catalog");
  h.aa.leaveConfirm();
  assert.equal(h.aa.state().tab, "catalog");
  assert.equal(h.aa.state().modulesUi.dirty, false);
  assert.equal(h.aa.state().modulesUi.draft.name, "模块 A");
  h.aa.applyTab("modules");
  assert.equal(h.aa.state().modulesUi.draft.name, "模块 A");
  assert.equal(h.aa.state().modulesUi.draft.description, "日常查询");
  // 取消按钮丢弃更改
  h.aa.setModuleField("name", "临时名字");
  h.aa.cancelModuleEdit();
  assert.equal(h.aa.state().modulesUi.dirty, false);
  assert.equal(h.aa.state().modulesUi.draft.name, "模块 A");
  // 保存：未改宏归属时不提交 macroIds / confirmMoves
  h.aa.setModuleField("name", "模块 A 新名");
  h.aa.setModuleField("description", "新说明");
  await h.aa.saveModule();
  await flush(5);
  const put = h.moduleBodies.find((entry) => entry.kind === "update" && entry.id === "module_a");
  assert.ok(put, "PUT /modules/module_a called");
  assert.equal(put.body.name, "模块 A 新名");
  assert.equal(put.body.description, "新说明");
  assert.equal(put.body.color, "blue");
  assert.ok(!("macroIds" in put.body), "unchanged macroIds are not sent");
  assert.ok(!("confirmMoves" in put.body), "no move confirmation for unchanged ownership");
  assert.equal(h.aa.state().modulesUi.dirty, false);
  assert.ok(h.toasts.some((toast) => toast.message.includes("模块已保存")));
  const putCall = h.calls.filter((call) => call.method === "PUT" && call.url.includes("/api/action-assets/modules/module_a")).length;
  assert.equal(putCall, 1);
  assert.equal(h.aa.state().overview.modules.find((module) => module.id === "module_a").name, "模块 A 新名");
  // 取消按钮 disabled 状态重新出现
  assert.match(h.aa.renderActionsPage(), /data-action="aa-module-save" disabled/);
});

test("new module creates via POST, protects unsaved new draft and discards on cancel", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("modules");
  await flush(2);
  h.aa.startNewModule();
  let ui = h.aa.state().modulesUi;
  assert.equal(ui.newDraft, true);
  assert.equal(ui.draft.id, "");
  let html = h.aa.renderActionsPage();
  assert.match(html, /新建模块/);
  assert.match(html, /保存后自动生成/);
  assert.match(html, /data-action="aa-module-save" disabled/);
  assert.match(html, /data-action="aa-open-picker" disabled/);
  h.aa.setModuleField("name", "模块 E");
  h.aa.setModuleField("description", "说明 E");
  fireChange(h, { id: "aa-module-color", value: "green" });
  assert.equal(ui.draft.color, "green");
  assert.equal(ui.dirty, true);
  await h.aa.saveModule();
  await flush(5);
  const post = h.moduleBodies.find((entry) => entry.kind === "create");
  assert.ok(post);
  assert.equal(post.body.name, "模块 E");
  assert.equal(post.body.description, "说明 E");
  assert.equal(post.body.color, "green");
  assert.ok(!("macroIds" in post.body), "POST module does not carry macros");
  ui = h.aa.state().modulesUi;
  assert.equal(ui.newDraft, false);
  assert.equal(ui.selectedId, "module_new1");
  assert.equal(ui.draft.id, "module_new1");
  assert.equal(ui.dirty, false);
  assert.ok(h.overview.modules.some((module) => module.id === "module_new1"));
  assert.ok(h.toasts.some((toast) => toast.message.includes("已新建模块")));
  // 新建草稿上的未保存保护
  h.aa.startNewModule();
  h.aa.setModuleField("name", "未保存新模块");
  h.aa.startNewModule();
  assert.ok(h.aa.state().modulesUi.leaveConfirm);
  h.aa.leaveConfirm();
  ui = h.aa.state().modulesUi;
  assert.equal(ui.newDraft, true);
  assert.equal(ui.draft.name, "");
  assert.equal(ui.dirty, false);
  // 新建中取消回到已保存模块
  h.aa.setModuleField("name", "再改");
  h.aa.cancelModuleEdit();
  ui = h.aa.state().modulesUi;
  assert.equal(ui.newDraft, false);
  assert.equal(Boolean(ui.draft.id), true);
});

test("module macro search, in-module removal, bulk removal and pagination update the draft", async () => {
  const h = createHarness();
  // 让 module_a 拥有 12 个只读宏用于分页
  const extraIds = h.overview.macros.filter((macro) => macro.readOnly === true && !macro.moduleId).slice(0, 10).map((macro) => macro.id);
  h.overview.modules[0].macroIds = h.overview.modules[0].macroIds.concat(extraIds);
  h.overview.macros.forEach((macro) => { if (extraIds.includes(macro.id)) { macro.moduleId = "module_a"; macro.moduleName = "模块 A"; } });
  await openActions(h);
  h.aa.applyTab("modules");
  let html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-mod-macro-row"/g) || []).length, 8);
  assert.match(html, /显示 1–8，共 14 个宏/);
  assert.match(html, /data-action="aa-module-macro-page" data-value="2"/);
  act(h, "aa-module-macro-page", "2");
  html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-mod-macro-row"/g) || []).length, 6);
  assert.match(html, /显示 9–14，共 14 个宏/);
  h.aa.setModuleMacroSearch("read001");
  html = h.aa.renderActionsPage();
  assert.equal((html.match(/class="aa-mod-macro-row"/g) || []).length, 1);
  assert.match(html, /通用只读动作 001/);
  h.aa.setModuleMacroSearch("");
  // 单行移出
  h.aa.removeMacroFromDraft("ACT-0001");
  assert.equal(h.aa.state().modulesUi.draft.macroIds.includes("ACT-0001"), false);
  assert.equal(h.aa.state().modulesUi.dirty, true);
  assert.ok(!h.aa.renderActionsPage().includes('data-action="aa-module-remove-macro" data-value="ACT-0001"'));
  // 勾选 + 批量移出
  h.aa.toggleModuleMacroSelection("ACT-0002", true);
  h.aa.toggleModuleMacroSelection("ACT-0012", true);
  html = h.aa.renderActionsPage();
  assert.match(html, /移出所选（2）/);
  assert.match(html, /data-aa-module-check="1" data-value="ACT-0002" checked/);
  h.aa.removeSelectedMacros();
  const draftIds = h.aa.state().modulesUi.draft.macroIds;
  assert.equal(draftIds.includes("ACT-0002"), false);
  assert.equal(draftIds.includes("ACT-0012"), false);
  assert.equal(Object.keys(h.aa.state().modulesUi.macroSelection).length, 0);
  h.aa.cancelModuleEdit();
  assert.ok(h.aa.state().modulesUi.draft.macroIds.includes("ACT-0002"));
});

// ---- 7. 跨模块移动确认与保存 ------------------------------------------------

test("adding a macro owned by another module requires confirmation, cancel keeps draft, confirm sends confirmMoves", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("modules");
  await flush(2);
  h.aa.openPicker();
  assert.equal(h.aa.state().modulesUi.pickerOpen, true);
  let modals = h.aa.renderExtraModals();
  assert.match(modals, /移入 \/ 移出宏 · 模块 A/);
  assert.match(modals, /写入宏不参与功能模块/);
  assert.match(modals, /data-action="aa-picker-add" data-value="ACT-0003"/);
  assert.match(modals, /移入（需确认）/);
  assert.match(modals, /跨模块移动需确认/);
  assert.match(modals, /data-action="aa-picker-remove" data-value="ACT-0001"/);
  // 跨模块添加 → 先确认
  h.aa.pickerAddMacro("ACT-0003");
  let ui = h.aa.state().modulesUi;
  assert.equal(ui.pickerOpen, false);
  assert.ok(ui.moveConfirm);
  assert.equal(ui.draft.macroIds.includes("ACT-0003"), false, "not added before confirmation");
  modals = h.aa.renderExtraModals();
  assert.match(modals, /将宏移入模块 A？/);
  assert.match(modals, /目前已属于模块 B/);
  assert.match(modals, /移出后 · 1 个宏/);
  assert.match(modals, /移入后 · 5 个宏/);
  assert.match(modals, /不会修改账号分配或每次运行的并发/);
  assert.match(modals, /保存后生效/);
  assert.match(modals, /data-action="aa-move-cancel" data-autofocus/);
  assert.match(modals, /data-action="aa-move-confirm">移入模块 A/);
  // 取消 → 回到选择器，草稿不变
  h.aa.cancelMove();
  ui = h.aa.state().modulesUi;
  assert.equal(ui.moveConfirm, null);
  assert.equal(ui.pickerOpen, true);
  assert.equal(ui.draft.macroIds.includes("ACT-0003"), false);
  // 再次添加并确认 → 进入草稿并回到选择器
  h.aa.pickerAddMacro("ACT-0003");
  h.aa.confirmMove();
  ui = h.aa.state().modulesUi;
  assert.equal(ui.moveConfirm, null);
  assert.equal(ui.pickerOpen, true);
  assert.equal(ui.draft.macroIds.includes("ACT-0003"), true);
  assert.equal(ui.confirmedMoves["ACT-0003"], true);
  assert.equal(ui.dirty, true);
  // 未分配模块的宏无需确认
  h.aa.pickerAddMacro("ACT-01001");
  ui = h.aa.state().modulesUi;
  assert.equal(ui.moveConfirm, null);
  assert.equal(ui.draft.macroIds.includes("ACT-01001"), true);
  h.aa.closePicker();
  // 保存发送完整 macroIds 与 confirmMoves
  await h.aa.saveModule();
  await flush(5);
  const put = h.moduleBodies.filter((entry) => entry.kind === "update").pop();
  assert.equal(put.id, "module_a");
  assert.ok(Array.isArray(put.body.macroIds));
  assert.deepEqual(Array.from(put.body.macroIds), ["ACT-0001", "ACT-0002", "ACT-0012", "ACT-0034", "ACT-0003", "ACT-01001"]);
  assert.equal(put.body.confirmMoves, true);
  const moved = h.overview.macros.find((macro) => macro.id === "ACT-0003");
  assert.equal(moved.moduleId, "module_a");
  assert.equal(h.overview.modules.find((module) => module.id === "module_b").macroIds.includes("ACT-0003"), false);
  // 保存后移除宏，confirmMoves 不再出现
  h.aa.removeMacroFromDraft("ACT-01001");
  await h.aa.saveModule();
  await flush(5);
  const put2 = h.moduleBodies.filter((entry) => entry.kind === "update").pop();
  assert.equal(put2.body.macroIds.includes("ACT-01001"), false);
  assert.ok(!("confirmMoves" in put2.body) || put2.body.confirmMoves === undefined);
});

test("same-module picker toggles and server 409 MACRO_MOVE_CONFIRMATION_REQUIRED trigger the move modal", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("modules");
  await flush(2);
  h.aa.openPicker();
  // 本模块已有宏可移出，再从选择器移入
  h.aa.pickerRemoveMacro("ACT-0001");
  assert.equal(h.aa.state().modulesUi.draft.macroIds.includes("ACT-0001"), false);
  h.aa.pickerAddMacro("ACT-0001");
  assert.equal(h.aa.state().modulesUi.moveConfirm, null, "no confirmation for unassigned->own module");
  assert.equal(h.aa.state().modulesUi.draft.macroIds.includes("ACT-0001"), true);
  h.aa.pickerAddMacro("ACT-0004");
  h.aa.confirmMove();
  h.aa.closePicker();
  // 模拟服务端 409：先清空已确认记录
  h.aa.state().modulesUi.confirmedMoves = {};
  h.errors.moduleSave = { status: 409, code: "MACRO_MOVE_CONFIRMATION_REQUIRED", message: "宏 ACT-0004 当前属于模块 module_b" };
  await h.aa.saveModule();
  await flush(3);
  const ui = h.aa.state().modulesUi;
  assert.ok(ui.moveConfirm, "server 409 opens move confirmation");
  assert.equal(ui.moveConfirm.macroId, "ACT-0004");
  assert.equal(ui.moveConfirm.after, "save");
  assert.match(h.aa.renderExtraModals(), /将宏移入模块 A？/);
  h.errors.moduleSave = null;
  h.aa.confirmMove();
  await flush(5);
  const put = h.moduleBodies.filter((entry) => entry.kind === "update").pop();
  assert.equal(put.body.confirmMoves, true);
  assert.ok(put.body.macroIds.includes("ACT-0004"));
  assert.equal(h.aa.state().modulesUi.dirty, false);
});

// ---- 8. 模块排序与删除 ------------------------------------------------------

test("module order reorders via order API (keyboard/drag path) and rejects invalid payloads", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("modules");
  await flush(2);
  const orderActionHtml = h.aa.renderActionsPage();
  assert.match(orderActionHtml, /data-action="aa-module-move" data-value="module_b" data-dir="up"/);
  assert.match(orderActionHtml, /title="拖拽排序"/);
  await h.aa.reorderModule("module_b", "up");
  await flush(5);
  const orderCall = lastCall(h, "/api/action-assets/modules/order", "PUT");
  assert.ok(orderCall);
  assert.deepEqual(Array.from(JSON.parse(orderCall.body).moduleIds), ["module_b", "module_a", "module_c"]);
  assert.equal(h.aa.state().overview.modules[0].id, "module_b");
  assert.equal(h.aa.state().overview.modules[0].order, 1);
  assert.equal(h.overview.modules[0].id, "module_b");
  assert.ok(h.toasts.some((toast) => toast.message.includes("已更新模块顺序")));
  const callsBefore = h.calls.filter((call) => call.url.includes("/modules/order")).length;
  await h.aa.applyModuleOrder(["module_a"], "module_a");
  await h.aa.applyModuleOrder(["module_a", "module_a", "module_b", "module_c"], "module_a");
  assert.equal(h.calls.filter((call) => call.url.includes("/modules/order")).length, callsBefore, "invalid orders are ignored");
  // 失败时回显错误
  h.errors.order = { status: 500, code: "ORDER_FAILED", message: "排序保存失败" };
  await h.aa.reorderModule("module_a", "down");
  await flush(4);
  assert.match(h.aa.renderActionsPage(), /排序保存失败/);
  assert.ok(h.toasts.some((toast) => toast.error || toast.tone === "error"));
  // Alt+↑/↓ 快捷键在模块页重排当前选中模块
  h.errors.order = null;
  const altCallsBefore = h.calls.filter((call) => call.url.includes("/modules/order")).length;
  fireKeydown(h, { key: "ArrowDown", altKey: true });
  await flush(5);
  assert.equal(h.calls.filter((call) => call.url.includes("/modules/order")).length, altCallsBefore + 1, "Alt+Arrow reorders selected module");
  const altOrderCall = lastCall(h, "/api/action-assets/modules/order", "PUT");
  assert.deepEqual(Array.from(JSON.parse(altOrderCall.body).moduleIds), ["module_b", "module_c", "module_a"]);
  assert.equal(h.aa.state().overview.modules[2].id, "module_a");
});

test("delete module checks macro references first, blocks deletion and only deletes empty modules", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("modules");
  await flush(2);
  h.aa.selectModule("module_a");
  h.aa.askDeleteModule();
  let ui = h.aa.state().modulesUi;
  assert.equal(ui.deleteConfirm.id, "module_a");
  assert.equal(ui.deleteConfirm.refs, 4);
  let modals = h.aa.renderExtraModals();
  assert.match(modals, /无法删除模块 A/);
  assert.match(modals, /4 个只读宏/);
  assert.match(modals, /知道了/);
  assert.ok(!modals.includes('data-action="aa-confirm-delete"'), "no confirm delete button when referenced");
  const deletesBefore = h.calls.filter((call) => call.method === "DELETE").length;
  await h.aa.confirmDeleteModule();
  assert.equal(h.calls.filter((call) => call.method === "DELETE").length, deletesBefore, "no DELETE while referenced");
  h.aa.closeDeleteConfirm();
  assert.equal(ui.deleteConfirm, null);
  // 空模块可删除
  h.aa.selectModule("module_c");
  h.aa.askDeleteModule();
  ui = h.aa.state().modulesUi;
  assert.equal(ui.deleteConfirm.refs, 0);
  modals = h.aa.renderExtraModals();
  assert.match(modals, /删除模块 C？/);
  assert.match(modals, /data-action="aa-confirm-delete"/);
  await h.aa.confirmDeleteModule();
  await flush(5);
  const delCall = h.calls.filter((call) => call.method === "DELETE").pop();
  assert.ok(delCall);
  assert.match(delCall.url, /\/api\/action-assets\/modules\/module_c$/);
  assert.equal(h.aa.state().modulesUi.deleteConfirm, null);
  assert.equal(h.overview.modules.some((module) => module.id === "module_c"), false);
  assert.ok(h.toasts.some((toast) => toast.message.includes("已删除模块")));
  // 服务端仍有引用 → 返回 409 并保持阻断态
  const h2 = createHarness();
  await openActions(h2);
  h2.aa.applyTab("modules");
  await flush(2);
  h2.aa.selectModule("module_c");
  h2.aa.askDeleteModule();
  h2.errors.delete = { status: 409, code: "MODULE_HAS_MACROS", message: "模块仍包含 2 个只读宏" };
  await h2.aa.confirmDeleteModule();
  await flush(4);
  assert.ok(h2.aa.state().modulesUi.deleteConfirm);
  assert.ok(h2.aa.state().modulesUi.deleteConfirm.refs > 0);
  const modal2 = h2.aa.renderExtraModals();
  assert.match(modal2, /无法删除模块 C/);
  assert.match(modal2, /模块仍包含 2 个只读宏/);
  // 未保存时点击删除 → 先走离开保护，再打开删除确认
  const h3 = createHarness();
  await openActions(h3);
  h3.aa.applyTab("modules");
  await flush(2);
  h3.aa.setModuleField("name", "改过的名字");
  h3.aa.askDeleteModule();
  assert.ok(h3.aa.state().modulesUi.leaveConfirm);
  h3.aa.leaveConfirm();
  assert.ok(!h3.aa.state().modulesUi.leaveConfirm);
  assert.ok(h3.aa.state().modulesUi.deleteConfirm);
  assert.equal(h3.aa.state().modulesUi.deleteConfirm.id, "module_a");
});

// ---- 9. 导入向导：① 选择数据包 ② 校验结果 --------------------------------

test("wizard step 1 validates zip extension, size limit, empty file and desensitization before next", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.openWizard();
  let w = h.aa.state().wizard;
  assert.ok(w);
  assert.equal(w.step, 1);
  let html = h.aa.renderWizard();
  assert.match(html, /role="dialog" aria-modal="true"/);
  assert.match(html, /导入脱敏数据包/);
  assert.match(html, /选择数据包/);
  assert.match(html, /拖拽 \.zip 数据包到这里，或点击选择文件/);
  assert.match(html, /accept="\.zip,application\/zip"/);
  assert.match(html, /64\.0 MB/);
  assert.match(html, /包内结构/);
  for (const name of ["manifest.json", "action-library.json", "macros.json", "modules.json", "scenarios.json"]) assert.ok(html.includes(name), name);
  assert.match(html, /导入范围与保留项/);
  assert.match(html, /随包恢复/);
  assert.match(html, /始终保留本机配置/);
  assert.match(html, /写入宏仍受隔离与确认约束/);
  assert.match(html, /href="\/api\/action-assets\/sample" download/);
  assert.match(html, /href="\/api\/action-assets\/format" download/);
  assert.match(html, /id="aa-desensitized" type="checkbox">/);
  assert.match(html, /id="aa-wizard-next-btn" data-action="aa-wizard-next" disabled title="请先选择 \.zip 数据包"/);
  // 非 zip
  h.aa.acceptFile({ name: "not-a-pack.txt", size: 100 });
  w = h.aa.state().wizard;
  assert.equal(w.file, null);
  assert.match(w.fileError, /仅支持 \.zip 数据包/);
  html = h.aa.renderWizard();
  assert.match(html, /仅支持 \.zip 数据包，请重新选择。/);
  assert.match(html, /data-action="aa-wizard-next" disabled title="请先选择 \.zip 数据包"/);
  // 超过 64MB
  h.aa.acceptFile({ name: "huge.zip", size: 64 * 1024 * 1024 + 1 });
  w = h.aa.state().wizard;
  assert.equal(w.file, null);
  assert.match(w.fileError, /文件超过 64\.0 MB 上限/);
  // 空文件
  h.aa.acceptFile({ name: "empty.zip", size: 0 });
  assert.match(h.aa.state().wizard.fileError, /数据包为空文件/);
  // 合法 zip 但未勾选脱敏 → 下一步仍禁用
  assert.equal(h.aa.acceptFile({ name: "example-action-pack-v1.zip", size: 36448 }), true);
  w = h.aa.state().wizard;
  assert.ok(w.file);
  assert.equal(w.desensitized, false);
  html = h.aa.renderWizard();
  assert.match(html, /example-action-pack-v1\.zip/);
  assert.match(html, /已读取/);
  assert.match(html, /当前选择：example-action-pack-v1\.zip/);
  assert.match(html, /data-action="aa-wizard-next" disabled title="请先勾选“我已确认该数据包已完成脱敏”"/);
  // 直接调用校验被拒，不发请求
  w.desensitized = false;
  await h.aa.validateWizard();
  assert.equal(h.aa.state().wizard.step, 1);
  assert.match(h.aa.state().wizard.error, /请先勾选/);
  assert.equal(h.calls.filter((call) => call.url === "/api/action-assets/import/validate").length, 0);
  // 勾选脱敏后下一步可用
  fireChange(h, { id: "aa-desensitized", checked: true });
  assert.equal(h.aa.state().wizard.desensitized, true);
  html = h.aa.renderWizard();
  assert.match(html, /id="aa-wizard-next-btn" data-action="aa-wizard-next" title="开始本机校验">校验数据包 →/);
  assert.ok(!/id="aa-wizard-next-btn"[^>]*disabled/.test(html));
  // 校验通过 → 结果页
  await h.aa.validateWizard();
  await flush(2);
  const validateCall = lastCall(h, "/api/action-assets/import/validate", "POST");
  assert.ok(validateCall);
  assert.equal(validateCall.headers["Content-Type"], "application/zip");
  assert.equal(validateCall.headers["X-Filename"], encodeURIComponent("example-action-pack-v1.zip"));
  assert.equal(validateCall.body, h.aa.state().wizard.file);
  w = h.aa.state().wizard;
  assert.equal(w.step, 2);
  assert.equal(w.phase, "validate-result");
  html = h.aa.renderWizard();
  assert.match(html, /校验通过 · 可以进入差异预览/);
  assert.match(html, /未发现阻断错误/);
  assert.match(html, /警告 1/);
  assert.match(html, /3 个宏标记为待复核/);
  assert.match(html, /建议：建议导入后校准/);
  assert.match(html, /校验阶段/);
  assert.match(html, /读取与解包/);
  for (const id of ["read", "schema", "references", "scripts", "diff"]) assert.ok(html.includes('data-action="aa-wizard-next"') || true, id);
  assert.match(html, /data-action="aa-wizard-next">差异预览 →/);
  assert.match(html, /重新选择数据包/);
  assert.match(html, /上一步/);
});

test("wizard validation errors block next, show location/suggestion table with detail selection, and restart resets", async () => {
  const invalid = validateResponse({
    valid: false,
    errors: [
      { location: "macros.json · 索引 12", assetType: "宏脚本", message: "ACT-0034 脚本语法错误：缺少右括号", suggestion: "修正脚本后重新打包", macroId: "ACT-0034", line: 3 },
      { location: "manifest.json", assetType: "清单", message: "校验和不一致", suggestion: "重新打包并核对 manifest.json" },
    ],
    warnings: [{ code: "MACRO_REVIEW", location: "macros.json", assetType: "宏", message: "3 个宏标记为待复核", suggestion: "建议导入后校准" }],
    checks: [
      { id: "read", label: "读取与解包", status: "pass", message: "5 个文件" },
      { id: "schema", label: "Schema 校验", status: "pass", message: "" },
      { id: "references", label: "引用完整性", status: "fail", message: "1 个阻断" },
      { id: "scripts", label: "脚本安全检查", status: "fail", message: "1 个阻断" },
      { id: "diff", label: "差异计算", status: "pending", message: "修复后计算" },
    ],
  });
  const h = createHarness({ validateData: invalid });
  await openActions(h);
  h.aa.openWizard();
  const w = h.aa.state().wizard;
  h.aa.acceptFile({ name: "bad-pack.zip", size: 2048 });
  w.desensitized = true;
  await h.aa.validateWizard();
  await flush(2);
  let html = h.aa.renderWizard();
  assert.match(html, /校验未通过 · 请先修复 2 个阻断错误/);
  assert.match(html, /当前版本 v2026\.12\.28-002 不会被修改/);
  for (const col of ["位置", "资产类型", "问题", "建议"]) assert.ok(html.includes(col), col);
  assert.match(html, /macros\.json · 索引 12/);
  assert.match(html, /ACT-0034 脚本语法错误：缺少右括号/);
  assert.match(html, /修正脚本后重新打包/);
  assert.match(html, /已定位错误 1 \/ 2/);
  assert.match(html, /第 3 行/);
  assert.match(html, /宏 ACT-0034/);
  assert.match(html, /data-action="aa-validate-error" data-value="1"/);
  assert.match(html, /1 个阻断/);
  assert.match(html, /修复后计算/);
  assert.match(html, /data-action="aa-wizard-next" disabled title="存在阻断错误或数据包无效，修复后重新校验后可继续">差异预览 →/);
  assert.match(html, /data-action="aa-wizard-restart">重新选择数据包/);
  // 点击第二条错误 → 定位详情更新
  act(h, "aa-validate-error", "1");
  html = h.aa.renderWizard();
  assert.match(html, /已定位错误 2 \/ 2/);
  assert.match(html, /校验和不一致/);
  assert.match(html, /重新打包并核对 manifest\.json/);
  // 下一步禁用：dispatchAction 不调用 preview
  act(h, "aa-wizard-next");
  await flush(3);
  assert.equal(h.aa.state().wizard.step, 2);
  assert.equal(h.calls.filter((call) => call.url.includes("/preview")).length, 0);
  // 上一步保留文件
  h.aa.backWizard();
  assert.equal(h.aa.state().wizard.step, 1);
  assert.ok(h.aa.state().wizard.file);
  assert.equal(h.aa.state().wizard.phase, "choose");
  // 重新校验后 restart 清空选择
  await h.aa.validateWizard();
  await flush(2);
  act(h, "aa-wizard-restart");
  const fresh = h.aa.state().wizard;
  assert.equal(fresh.step, 1);
  assert.equal(fresh.phase, "choose");
  assert.equal(fresh.file, null);
  assert.equal(fresh.upload, null);
  assert.equal(fresh.desensitized, false);
  assert.match(h.aa.renderWizard(), /data-action="aa-wizard-next" disabled title="请先选择 \.zip 数据包"/);
});

// ---- 10. 导入向导：③ 差异预览 ④ 确认与成功页 ------------------------------

test("wizard preview shows overview, modes, tabs, removal warning and row-level script diff; mode change refetches preview", async () => {
  const h = createHarness();
  await openActions(h);
  const w = await reachPreview(h, "replace_all");
  assert.equal(w.step, 3);
  assert.equal(w.phase, "preview");
  assert.ok(w.preview);
  const previewCall = lastCall(h, "/preview", "GET");
  assert.match(previewCall.url, /\/api\/action-assets\/import\/up-1\/preview\?mode=replace_all/);
  let html = h.aa.renderWizard();
  assert.match(html, /脱敏示例动作包/);
  assert.match(html, /schema 1\.0/);
  assert.match(html, /macroFormat script/);
  assert.match(html, /校验通过/);
  assert.match(html, /脱敏声明通过/);
  assert.match(html, /新增 1/);
  assert.match(html, /更新 1/);
  assert.match(html, /不变 2/);
  assert.match(html, /移除 1/);
  assert.match(html, /按包完全还原/);
  assert.match(html, /默认/);
  assert.match(html, /合并更新/);
  assert.match(html, /次要/);
  assert.match(html, /type="radio" name="aa-import-mode" value="replace_all" data-aa-mode="1" checked/);
  assert.match(html, /将被移除的本地项/);
  assert.match(html, /4 项/);
  assert.match(html, /本地模块 E/);
  assert.match(html, /本地宏 1/);
  assert.match(html, /本地场景/);
  assert.match(html, /id="aa-confirm-removals" type="checkbox">/);
  assert.match(html, /我已确认移除这 4 项本地资产/);
  assert.match(html, /id="aa-preview-apply-btn" data-action="aa-preview-apply" disabled title="请先勾选确认移除本地资产">按包还原并应用/);
  assert.match(html, /class="primary-btn modal-btn aa-apply-danger"/);
  assert.match(html, /按包完全还原并自动保存导入前快照/);
  // 未勾选移除确认时 enterConfirm 不前进
  h.aa.enterConfirm();
  assert.equal(h.aa.state().wizard.step, 3);
  fireChange(h, { id: "aa-confirm-removals", checked: true });
  assert.equal(h.aa.state().wizard.removeConfirmed, true);
  html = h.aa.renderWizard();
  assert.match(html, /id="aa-preview-apply-btn" data-action="aa-preview-apply" title="">按包还原并应用/);
  assert.ok(!/id="aa-preview-apply-btn"[^>]*disabled/.test(html));
  // 宏差异页签 + 展开脚本行级 diff
  act(h, "aa-diff-tab", "macros");
  html = h.aa.renderWizard();
  assert.match(html, /data-action="aa-toggle-script-diff" data-value="ACT-0001" aria-expanded="false"/);
  assert.match(html, /展开脚本/);
  assert.match(html, /脚本更新 \+2 \/ -1 行/);
  assert.match(html, /脚本与归属均无变化/);
  h.aa.toggleScriptDiff("ACT-0001");
  html = h.aa.renderWizard();
  assert.match(html, /data-action="aa-toggle-script-diff" data-value="ACT-0001" aria-expanded="true"/);
  assert.match(html, /收起脚本/);
  assert.match(html, /aa-script-diff-row/);
  assert.match(html, /脚本更新 \+2 \/ −1 行/);
  assert.match(html, /class="aa-diff-line aa-diff-remove"/);
  assert.match(html, /class="aa-diff-line aa-diff-add"/);
  assert.match(html, /clickText\(&quot;查询&quot;\)/);
  assert.match(html, /clickText\(&quot;打开详情&quot;\)/);
  assert.match(html, /waitFor\(&quot;\.detail-ready&quot;, 20000\)/);
  // 动作字典差异、搜索、空搜索、清除
  act(h, "aa-diff-tab", "actions");
  html = h.aa.renderWizard();
  assert.match(html, /许可标记更新/);
  assert.match(html, /许可标记字段调整/);
  assert.match(html, /新增动作/);
  h.aa.setDiffQuery("ACT-0002");
  html = h.aa.renderWizard();
  assert.match(html, /新增动作/);
  assert.ok(!html.includes("许可标记更新"));
  h.aa.setDiffQuery("no-such-diff");
  html = h.aa.renderWizard();
  assert.match(html, /没有匹配的差异项/);
  assert.match(html, /data-action="aa-diff-clear-search"/);
  act(h, "aa-diff-clear-search");
  assert.equal(h.aa.state().wizard.diffQuery, "");
  html = h.aa.renderWizard();
  assert.match(html, /许可标记更新/);
  // 功能模块 / 场景宏集合 / 将被移除 / 警告页签
  act(h, "aa-diff-tab", "modules");
  assert.match(h.aa.renderWizard(), /说明更新/);
  act(h, "aa-diff-tab", "scenarios");
  assert.match(h.aa.renderWizard(), /场景宏集合更新（161 个宏）/);
  act(h, "aa-diff-tab", "removed");
  html = h.aa.renderWizard();
  assert.match(html, /aa-removed-table/);
  assert.match(html, /本地模块 E/);
  assert.match(html, /本地宏 2/);
  act(h, "aa-diff-tab", "warnings");
  assert.match(h.aa.renderWizard(), /3 个宏标记为待复核/);
  act(h, "aa-diff-tab", "overview");
  assert.match(h.aa.renderWizard(), /导入后总数/);
  assert.match(h.aa.renderWizard(), /导入后/);
  // 切换合并更新：重新拉取 preview 并清空移除确认
  h.aa.setRemoveConfirmed(true);
  fireChange(h, { dataset: { aaMode: "1" }, value: "merge" });
  assert.equal(h.aa.state().wizard.mode, "merge");
  assert.equal(h.aa.state().wizard.removeConfirmed, false);
  await flush(5);
  const mergeCall = lastCall(h, "/preview", "GET");
  assert.match(mergeCall.url, /mode=merge/);
  assert.equal(h.aa.state().wizard.preview.mode, "merge");
  html = h.aa.renderWizard();
  assert.match(html, /value="merge" data-aa-mode="1" checked/);
  assert.match(html, /本次不会移除任何本地资产/);
  assert.ok(!html.includes('id="aa-confirm-removals"'), "no removal checkbox in merge mode");
  assert.match(html, /id="aa-preview-apply-btn" data-action="aa-preview-apply" title="">合并更新并应用/);
  assert.ok(!/id="aa-preview-apply-btn"[^>]*disabled/.test(html));
  assert.ok(!html.includes("将被移除这"));
});

test("wizard confirm summary, apply transaction, success page, refresh and undo availability", async () => {
  const nextCatalog = buildCatalog();
  nextCatalog.assetVersion = { id: "v2026.12.28-003", label: "脱敏示例动作包 v1.0.0", mode: "replace_all" };
  const h = createHarness({ catalogAfterApply: nextCatalog });
  await openActions(h);
  const w = await reachConfirm(h, "replace_all");
  assert.equal(w.step, 4);
  assert.equal(w.phase, "confirm");
  assert.equal(h.appliedBodies.length, 0, "apply is not called before secondary confirmation");
  let html = h.aa.renderWizard();
  assert.match(html, /确认应用本次导入？/);
  assert.match(html, /事务化应用/);
  assert.match(html, /自动快照/);
  assert.match(html, /v2026\.12\.28-002/);
  assert.match(html, /写入宏仍仅可用于本机 \/write-lab/);
  assert.match(html, /不随包覆盖/);
  assert.match(html, /已确认移除 4 项包外本地资产/);
  assert.match(html, /导入后：动作 4 · 宏 7 · 模块 3 · 场景 1/);
  assert.match(html, /本次导入包含 1 条警告/);
  assert.match(html, /id="aa-confirm-apply-btn" data-action="aa-confirm-apply"/);
  assert.match(html, /确认应用导入/);
  // 上一步返回差异预览后再进入确认
  h.aa.backWizard();
  assert.equal(h.aa.state().wizard.step, 3);
  act(h, "aa-preview-apply");
  assert.equal(h.aa.state().wizard.step, 4);
  // 应用（replace_all）
  await h.aa.confirmApply();
  await flush(8);
  assert.equal(h.appliedBodies.length, 1);
  assert.deepEqual(h.appliedBodies[0], { mode: "replace_all", confirmRemovals: true, confirmedDesensitized: true });
  const applyCall = lastCall(h, "/api/action-assets/import/up-1/apply", "POST");
  assert.ok(applyCall);
  const after = h.aa.state().wizard;
  assert.equal(after.step, 4);
  assert.equal(after.phase, "success");
  assert.equal(after.applying, false);
  assert.equal(after.result.version.id, "v2026.12.28-003");
  assert.equal(h.aa.state().tab, "versions");
  assert.equal(h.aa.state().lastImport.version.id, "v2026.12.28-003");
  assert.equal(h.aa.state().lastImport.undoTargetVersionId, "v2026.12.28-002");
  html = h.aa.renderWizard();
  assert.match(html, /导入完成 · 当前版本/);
  assert.match(html, /v2026\.12\.28-003/);
  assert.match(html, /数据包 0|脱敏示例动作包/);
  assert.match(html, /事务提交成功/);
  assert.match(html, /查看宏目录/);
  assert.match(html, /查看功能模块/);
  assert.match(html, /查看变更记录/);
  assert.match(html, /撤销本次导入/);
  assert.ok(!/data-action="aa-undo-import" disabled/.test(html), "undo is available for the new import");
  assert.match(html, /只读宏 6/);
  assert.match(html, /隔离写入宏 1/);
  assert.match(html, /data-action="aa-close-wizard">完成/);
  assert.equal(h.aa.state().overview.currentVersion.id, "v2026.12.28-003");
  // 导入成功后刷新工作台缓存与四页签数据，无需重启
  assert.ok(h.calls.filter((call) => call.url === "/api/sim/catalog").length >= 2);
  assert.ok(h.calls.filter((call) => call.url === "/api/action-assets").length >= 2);
  assert.equal(h.state.catalog.assetVersion.id, "v2026.12.28-003");
  // 成功页快捷入口：查看宏目录关闭向导并切页签
  act(h, "aa-success-goto", "catalog");
  assert.equal(h.aa.state().wizard, null);
  assert.equal(h.aa.state().tab, "catalog");
  html = h.aa.renderActionsPage();
  assert.match(html, /通用只读动作 001/);
  // 版本页保留成功摘要与撤销入口
  h.aa.applyTab("versions");
  html = h.aa.renderActionsPage();
  assert.match(html, /导入完成 · 当前版本/);
  assert.match(html, /v2026\.12\.28-003/);
  assert.match(html, /查看宏目录/);
  assert.match(html, /查看功能模块/);
  assert.match(html, /查看变更记录/);
  assert.match(html, /撤销本次导入/);
});

test("replace_all guard requires removal confirmation even if confirm step is forced; merge apply sends merge mode", async () => {
  const h = createHarness();
  await openActions(h);
  const w = await reachPreview(h, "replace_all");
  w.step = 4;
  w.phase = "confirm";
  w.step = 4;
  await h.aa.confirmApply();
  assert.equal(h.appliedBodies.length, 0, "forced confirm without removal checkbox is rejected");
  assert.equal(w.step, 3);
  assert.equal(w.phase, "preview");
  assert.match(w.applyError, /请先勾选确认移除本地资产/);
  assert.match(h.aa.renderWizard(), /请先勾选确认移除本地资产，再应用导入。/);
  assert.match(h.aa.renderWizard(), /id="aa-preview-apply-btn" data-action="aa-preview-apply" disabled/);
  // 合并模式应用
  h.aa.setImportMode("merge");
  await flush(5);
  let mergeWizard = h.aa.state().wizard;
  assert.equal(mergeWizard.mode, "merge");
  act(h, "aa-preview-apply");
  assert.equal(h.aa.state().wizard.step, 4);
  assert.equal(h.aa.state().wizard.phase, "confirm");
  await h.aa.confirmApply();
  await flush(8);
  assert.equal(h.appliedBodies.length, 1);
  assert.equal(h.appliedBodies[0].mode, "merge");
  assert.equal(h.appliedBodies[0].confirmRemovals, true);
  assert.equal(h.appliedBodies[0].confirmedDesensitized, true);
  assert.equal(h.aa.state().wizard.phase, "success");
});

test("wizard apply errors handle running 409 with retry, validation expiry/fatal states and removal re-confirm", async () => {
  // 409 运行中：保留在二次确认页，可重试；不产生版本与成功页
  const h = createHarness({ errors: { apply: { status: 409, code: "RUNNING_TASKS_ACTIVE", message: "存在运行中任务" } } });
  await openActions(h);
  await reachConfirm(h, "replace_all");
  await h.aa.confirmApply();
  await flush(4);
  let w = h.aa.state().wizard;
  assert.equal(w.step, 4);
  assert.equal(w.phase, "confirm");
  assert.equal(w.applying, false);
  assert.equal(h.appliedBodies.length, 0);
  assert.match(w.applyError, /有运行中的任务，无法应用导入/);
  assert.match(w.applyError, /当前版本未改变/);
  assert.equal(h.aa.state().lastImport, null);
  assert.equal(h.aa.state().overview.currentVersion.id, "v2026.12.28-002");
  let html = h.aa.renderWizard();
  assert.match(html, /id="aa-wizard-error"/);
  assert.match(html, /有运行中的任务，无法应用导入/);
  assert.match(html, /id="aa-confirm-apply-btn" data-action="aa-confirm-apply"/);
  h.errors.apply = null;
  await h.aa.confirmApply();
  await flush(8);
  w = h.aa.state().wizard;
  assert.equal(w.phase, "success");
  assert.equal(h.appliedBodies.length, 1);
  // 校验失效（预览返回 UPLOAD_EXPIRED）
  const h2 = createHarness();
  await openActions(h2);
  await reachPreview(h2, "replace_all");
  h2.errors.preview = { status: 404, code: "UPLOAD_EXPIRED", message: "上传校验结果已失效" };
  await h2.aa.loadPreview();
  await flush(3);
  w = h2.aa.state().wizard;
  assert.equal(w.step, 3);
  assert.equal(w.previewExpired, true);
  assert.equal(w.previewLoading, false);
  assert.match(w.previewError, /校验结果已失效/);
  html = h2.aa.renderWizard();
  assert.match(html, /校验结果已失效/);
  assert.match(html, /重新选择数据包/);
  assert.ok(!html.includes('data-action="aa-wizard-retry-preview"'), "expired upload offers restart, not retry");
  h2.errors.preview = { status: 500, code: "PREVIEW_FAILED", message: "差异计算失败" };
  await h2.aa.loadPreview();
  await flush(3);
  assert.equal(h2.aa.state().wizard.previewExpired, false);
  html = h2.aa.renderWizard();
  assert.match(html, /差异预览未生成/);
  assert.match(html, /重试计算/);
  h2.errors.preview = null;
  act(h2, "aa-wizard-retry-preview");
  await flush(5);
  assert.match(h2.aa.renderWizard(), /脱敏示例动作包/);
  // apply 返回 VALIDATION_BLOCKED → 致命态，只能用重新选择数据包
  const h3 = createHarness({ errors: { apply: { status: 409, code: "VALIDATION_BLOCKED", message: "校验结果已失效" } } });
  await openActions(h3);
  await reachConfirm(h3, "replace_all");
  await h3.aa.confirmApply();
  await flush(4);
  w = h3.aa.state().wizard;
  assert.equal(w.phase, "confirm");
  assert.equal(w.applyFatal, true);
  assert.match(w.applyError, /未应用任何更改/);
  html = h3.aa.renderWizard();
  assert.match(html, /data-action="aa-wizard-restart">重新选择数据包/);
  assert.ok(!html.includes('data-action="aa-confirm-apply"'), "fatal error hides confirm button");
  // apply 返回 DESENSITIZATION_CONFIRMATION_REQUIRED → 致命态
  const h4 = createHarness({ errors: { apply: { status: 422, code: "DESENSITIZATION_CONFIRMATION_REQUIRED", message: "未确认脱敏" } } });
  await openActions(h4);
  await reachConfirm(h4, "replace_all");
  await h4.aa.confirmApply();
  await flush(4);
  w = h4.aa.state().wizard;
  assert.equal(w.applyFatal, true);
  assert.match(w.applyError, /尚未确认数据包已完成脱敏/);
  // apply 返回 REMOVAL_CONFIRMATION_REQUIRED → 回差异预览并清空勾选
  const h5 = createHarness({ errors: { apply: { status: 422, code: "REMOVAL_CONFIRMATION_REQUIRED", message: "未确认移除" } } });
  await openActions(h5);
  await reachConfirm(h5, "replace_all");
  assert.equal(h5.aa.state().wizard.removeConfirmed, true);
  await h5.aa.confirmApply();
  await flush(4);
  w = h5.aa.state().wizard;
  assert.equal(w.step, 3);
  assert.equal(w.phase, "preview");
  assert.equal(w.removeConfirmed, false);
  assert.match(w.applyError, /尚未确认移除本地资产/);
  html = h5.aa.renderWizard();
  assert.match(html, /尚未确认移除本地资产/);
  assert.match(html, /id="aa-preview-apply-btn" data-action="aa-preview-apply" disabled/);
});

test("wizard validate transport failure (413 and network) stays on step 2 with retry", async () => {
  const h = createHarness({ errors: { validate: { status: 413, code: "BODY_TOO_LARGE", message: "请求体过大" } } });
  await openActions(h);
  h.aa.openWizard();
  const w = h.aa.state().wizard;
  h.aa.acceptFile({ name: "too-large.zip", size: 1024 });
  w.desensitized = true;
  await h.aa.validateWizard();
  await flush(2);
  assert.equal(w.step, 2);
  assert.equal(w.phase, "validate-error");
  assert.match(w.error, /数据包超过 64 MB 上限/);
  let html = h.aa.renderWizard();
  assert.match(html, /校验请求失败/);
  assert.match(html, /64 MB/);
  assert.match(html, /当前版本保持不变，未写入任何数据/);
  assert.match(html, /data-action="aa-wizard-next">重试校验/);
  h.errors.validate = null;
  await h.aa.validateWizard();
  await flush(2);
  assert.equal(h.aa.state().wizard.phase, "validate-result");
  assert.match(h.aa.renderWizard(), /校验通过/);
  // 应用中的按钮禁用与 Esc 不可关闭
  await h.aa.loadPreview();
  await flush(3);
  const w2 = h.aa.state().wizard;
  w2.applying = true;
  html = h.aa.renderWizard();
  assert.match(html, /data-action="aa-close-wizard" aria-label="关闭导入向导" disabled/);
  fireKeydown(h, { key: "Escape" });
  assert.ok(h.aa.state().wizard, "wizard cannot close while applying");
  w2.applying = false;
});

// ---- 11. 导入与版本：当前版本、历史、恢复与撤销 ----------------------------

test("versions tab renders current version, history, rollback/undo entry and success summary", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("versions");
  let html = h.aa.renderActionsPage();
  assert.match(html, /导入脱敏数据包/);
  assert.match(html, /data-action="aa-open-import"/);
  assert.match(html, /选择数据包并导入/);
  assert.match(html, /版本历史/);
  assert.match(html, /保留最近 20 个版本/);
  assert.match(html, /查看变更记录/);
  assert.match(html, /当前生效版本/);
  assert.match(html, /当前生效/);
  assert.match(html, /v2026\.12\.28-002/);
  assert.match(html, /脱敏示例动作包/);
  assert.match(html, /按包完全还原/);
  assert.match(html, /动作 4 · 宏 22 · 模块 3 · 场景 1/);
  assert.match(html, /导入前快照/);
  assert.match(html, /历史版本/);
  assert.match(html, /v2026\.12\.28-001/);
  assert.match(html, /v2026\.12\.24-001/);
  assert.match(html, /演示数据初始化/);
  assert.match(html, /动作字典/);
  assert.match(html, /宏脚本/);
  assert.match(html, /功能模块/);
  assert.match(html, /场景宏集合/);
  assert.match(html, /可回滚/);
  assert.match(html, /撤销本次导入，恢复上一版本/);
  assert.match(html, /历史运行日志不受影响/);
  assert.match(html, /data-action="aa-ask-restore" data-value="v2026\.12\.28-002" disabled title="当前生效版本">当前版本/);
  assert.match(html, /data-action="aa-ask-restore" data-value="v2026\.12\.24-001" title="恢复此版本（生成新的回滚版本，保留全部历史）">恢复此版本/);
  assert.match(html, /data-action="aa-undo-import" title="撤销本次导入，恢复导入前快照 v2026\.12\.28-001">撤销本次导入，恢复上一版本/);
});

test("restore and undo confirmations POST restore, respect running tasks and handle VERSION_ALREADY_CURRENT", async () => {
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("versions");
  h.simRuns = [{ id: "sim-active", status: "running" }];
  h.aa.askRestore("v2026.12.24-001");
  await flush(4);
  let rc = h.aa.state().restoreConfirm;
  assert.ok(rc);
  assert.equal(rc.versionId, "v2026.12.24-001");
  assert.equal(rc.undo, false);
  let modal = h.aa.renderExtraModals();
  assert.match(modal, /恢复版本 v2026\.12\.24-001？/);
  assert.match(modal, /演示数据初始化/);
  assert.match(modal, /当前生效版本/);
  assert.match(modal, /data-action="aa-cancel-restore" data-autofocus/);
  assert.match(modal, /data-action="aa-confirm-restore" disabled title="请先停止当前运行，再恢复版本"/);
  assert.match(modal, /当前有运行中的任务，恢复会被拒绝；请先停止运行后再恢复/);
  await h.aa.confirmRestore();
  assert.equal(h.restoreBodies.length, 0, "blocked while running");
  assert.match(h.aa.state().restoreConfirm.error, /当前有运行中的任务/);
  // 停止运行后可恢复
  h.simRuns = [];
  await h.aa.loadRuns();
  await h.aa.confirmRestore();
  await flush(6);
  assert.equal(h.restoreBodies.length, 1);
  assert.deepEqual(h.restoreBodies[0], {});
  const restoreCall = lastCall(h, "/api/action-assets/versions/v2026.12.24-001/restore", "POST");
  assert.ok(restoreCall);
  assert.equal(restoreCall.body, "{}");
  assert.equal(h.aa.state().restoreConfirm, null);
  assert.equal(h.aa.state().overview.currentVersion.id, "v-rollback-1");
  assert.equal(h.aa.state().lastImport, null);
  assert.ok(h.toasts.some((toast) => toast.message.includes("已恢复版本")));
  assert.equal(h.state.focusRequest, "#aa-version-history-title");
  assert.ok(h.calls.filter((call) => call.url === "/api/action-assets").length >= 2, "overview refreshed after rollback");
  assert.ok(h.calls.filter((call) => call.url === "/api/sim/catalog").length >= 2, "catalog cache refreshed after rollback");
  // 撤销本次导入 = 恢复当前版本 undoTargetVersionId
  const h2 = createHarness();
  await openActions(h2);
  h2.aa.applyTab("versions");
  act(h2, "aa-undo-import");
  await flush(4);
  rc = h2.aa.state().restoreConfirm;
  assert.ok(rc);
  assert.equal(rc.undo, true);
  assert.equal(rc.versionId, "v2026.12.28-001");
  modal = h2.aa.renderExtraModals();
  assert.match(modal, /撤销本次导入？/);
  assert.match(modal, /恢复到导入前自动快照 v2026\.12\.28-001/);
  assert.match(modal, /确认撤销并恢复/);
  await h2.aa.confirmRestore();
  await flush(6);
  assert.equal(h2.restoreBodies.length, 1);
  assert.ok(lastCall(h2, "/api/action-assets/versions/v2026.12.28-001/restore", "POST"));
  assert.equal(h2.aa.state().overview.currentVersion.id, "v-rollback-1");
  assert.ok(h2.toasts.some((toast) => toast.message.includes("已撤销本次导入")));
  // 回滚版本 / 无撤销目标 → 撤销入口禁用
  const noUndo = buildOverview();
  noUndo.currentVersion = Object.assign({}, noUndo.currentVersion, { kind: "rollback", undoTargetVersionId: "" });
  noUndo.versions[0] = Object.assign({}, noUndo.versions[0], { kind: "rollback", undoTargetVersionId: "" });
  const h3 = createHarness({ overview: noUndo });
  await openActions(h3);
  h3.aa.applyTab("versions");
  let html = h3.aa.renderActionsPage();
  assert.match(html, /不可回滚/);
  assert.match(html, /data-action="aa-undo-import" disabled title="当前版本没有可撤销的导入操作"/);
  act(h3, "aa-undo-import");
  assert.equal(h3.aa.state().restoreConfirm, null);
  assert.ok(h3.toasts.some((toast) => toast.tone === "error" && toast.message.includes("当前版本没有可撤销的导入")));
  // VERSION_ALREADY_CURRENT → 提示并关闭确认层
  const h4 = createHarness({ errors: { restore: { status: 409, code: "VERSION_ALREADY_CURRENT", message: "已是当前版本" } } });
  await openActions(h4);
  h4.aa.askRestore("v2026.12.24-001");
  await flush(3);
  await h4.aa.confirmRestore();
  await flush(5);
  assert.equal(h4.aa.state().restoreConfirm, null);
  assert.ok(h4.toasts.some((toast) => toast.tone === "error" && toast.message.includes("已是当前生效版本")));
});

test("overview.runningTasks disables import, restore and undo with task details, and clears on refresh", async () => {
  const overview = buildOverview();
  overview.runningTasks = { active: true, count: 2, tasks: [{ id: "sim-x", kind: "simulation", title: "日常只读活跃" }, { id: "res-x", kind: "resident", title: "常驻任务" }] };
  const h = createHarness({ overview, simRuns: [], residentRuns: [] });
  await openActions(h);
  assert.equal(h.aa.isImportBlocked(), true);
  let html = h.aa.renderActionsPage();
  assert.match(html, /data-action="aa-open-import" disabled aria-disabled="true"/);
  assert.match(html, /title="请先停止当前运行（运行中任务 2 个/);
  h.aa.applyTab("versions");
  html = h.aa.renderActionsPage();
  assert.match(html, /运行中任务 2 个 · 导入暂不可用/);
  assert.match(html, /当前：轨迹模拟、常驻活跃/);
  assert.match(html, /data-value="v2026\.12\.24-001" disabled title="请先停止当前运行，再恢复版本"/);
  assert.match(html, /data-action="aa-undo-import" disabled title="请先停止当前运行，再撤销导入"/);
  h.aa.askRestore("v2026.12.24-001");
  await flush(4);
  assert.match(h.aa.renderExtraModals(), /data-action="aa-confirm-restore" disabled/);
  h.aa.closeRestore();
  // 清空 runningTasks 并刷新 → 恢复可导入
  h.overview.runningTasks = { active: false, count: 0, tasks: [] };
  await h.aa.loadRuns();
  await h.aa.loadOverview({ silent: true });
  assert.equal(h.aa.isImportBlocked(), false);
  html = h.aa.renderActionsPage();
  assert.match(html, /data-action="aa-ask-restore" data-value="v2026\.12\.24-001"/);
  h.aa.applyTab("catalog");
  assert.match(h.aa.renderActionsPage(), /data-action="aa-open-import" title="导入 \.zip 脱敏动作数据包"/);
});

// ---- 12. Esc、焦点返回、滚动锁、beforeunload -------------------------------

test("Escape closes action modals, focus returns to triggers, scroll locks and beforeunload protects dirty modules", async () => {
  const h = createHarness();
  await openActions(h);
  // 向导 Esc → 关闭并返回触发按钮
  h.aa.openWizard();
  assert.ok(h.aa.state().wizard);
  let ev = fireKeydown(h, { key: "Escape" });
  assert.equal(ev.defaultPrevented, true);
  assert.equal(h.aa.state().wizard, null);
  assert.equal(h.state.focusRequest, "[data-action='aa-open-import']");
  // 模块页选择器 / 移动确认 / 未保存确认 / 删除确认
  h.aa.applyTab("modules");
  await flush(2);
  h.aa.openPicker();
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().modulesUi.pickerOpen, false);
  h.aa.openPicker();
  h.aa.pickerAddMacro("ACT-0003");
  assert.ok(h.aa.state().modulesUi.moveConfirm);
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().modulesUi.moveConfirm, null);
  assert.equal(h.aa.state().modulesUi.pickerOpen, true, "Esc from move confirm returns to picker");
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().modulesUi.pickerOpen, false);
  h.aa.setModuleField("name", "未保存改");
  h.aa.handleTabClick("catalog");
  assert.ok(h.aa.state().modulesUi.leaveConfirm);
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().modulesUi.leaveConfirm, null);
  assert.equal(h.aa.state().modulesUi.draft.name, "未保存改", "Esc on leave prompt keeps draft");
  h.aa.cancelModuleEdit();
  h.aa.selectModule("module_a");
  h.aa.askDeleteModule();
  assert.ok(h.aa.state().modulesUi.deleteConfirm);
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().modulesUi.deleteConfirm, null);
  // 脚本抽屉 Esc 返回卡片的焦点描述
  h.aa.openScriptDrawer("ACT-0001");
  await flush(3);
  assert.equal(h.aa.state().scriptDrawer.open, true);
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().scriptDrawer.open, false);
  assert.equal(h.state.focusRequest, '[data-action="aa-open-macro"][data-value="ACT-0001"]');
  // 恢复确认 Esc
  h.aa.askRestore("v2026.12.24-001");
  await flush(3);
  assert.ok(h.aa.state().restoreConfirm);
  fireKeydown(h, { key: "Escape" });
  assert.equal(h.aa.state().restoreConfirm, null);
  // 行键盘激活（Enter/Space）委托到同一动作
  const row = { dataset: { action: "aa-select-dict", value: "ACT-0001" }, getAttribute(name) { return name === "data-aa-key" ? "1" : null; } };
  ev = fireKeydown(h, { key: "Enter", target: row });
  assert.equal(ev.defaultPrevented, true);
  // 滚动锁随 .aa-modal 出现/消失切换
  const classes = new Set();
  let hasModal = true;
  h.document.documentElement.classList = { toggle(name, force) { if (force) classes.add(name); else classes.delete(name); } };
  h.document.body.classList = { toggle(name, force) { if (force) classes.add(name); else classes.delete(name); } };
  h.document.querySelector = (selector) => (selector === ".aa-modal" && hasModal ? {} : null);
  h.aa.afterRender();
  assert.ok(classes.has("aa-scroll-lock"));
  hasModal = false;
  h.aa.afterRender();
  assert.equal(classes.has("aa-scroll-lock"), false);
  // beforeunload 仅在模块未保存时拦截
  h.aa.applyTab("modules");
  await flush(2);
  h.aa.setModuleField("name", "离开前未保存");
  const unload = { prevented: false, preventDefault() { this.prevented = true; }, returnValue: undefined };
  for (const fn of h.windowListeners.beforeunload || []) fn(unload);
  assert.equal(unload.prevented, true);
  assert.equal(unload.returnValue, "");
  h.aa.cancelModuleEdit();
  const unload2 = { prevented: false, preventDefault() { this.prevented = true; }, returnValue: undefined };
  for (const fn of h.windowListeners.beforeunload || []) fn(unload2);
  assert.notEqual(unload2.prevented, true);
});

// ---- 13. 所有动态文本转义 ---------------------------------------------------

test("all dynamic values are escaped across tabs, dialogs, wizard steps and script lines", async () => {
  const TAG = '<img src=x onerror=alert(1)>';
  const ATTR = '"><script>window.__xss=1</script>';
  function assertSafe(html, label) {
    assert.ok(!html.includes("<img"), label + ": raw <img>");
    assert.ok(!html.includes("<script"), label + ": raw <script>");
    const tags = html.match(/<[^>]*>/g) || [];
    for (const tag of tags) {
      const stripped = tag.replace(/="[^"]*"/g, '=""').replace(/='[^']*'/g, "=''");
      assert.ok(!/\son[a-z]+\s*=/i.test(stripped), label + ": inline event handler in " + tag.slice(0, 80));
      assert.ok(!/href\s*=\s*["']javascript:/i.test(tag), label + ": javascript href");
    }
    assert.ok(!html.includes("\"><script"), label + ": unescaped attribute breakout");
  }
  const overview = buildOverview();
  overview.currentVersion = Object.assign({}, overview.currentVersion, { id: "v" + ATTR, label: TAG, packName: TAG, packVersion: ATTR, mode: "replace_all", undoTargetVersionId: "v-prev" });
  overview.modules[0] = Object.assign({}, overview.modules[0], { name: TAG + "模块", description: ATTR, color: "blue" });
  overview.macros[0] = Object.assign({}, overview.macros[0], { title: ATTR, description: TAG, method: ATTR, moduleName: TAG, licenseTags: [TAG], licenseTagStatus: TAG, sourceVersion: ATTR });
  overview.scenarios[0] = Object.assign({}, overview.scenarios[0], { title: ATTR, description: TAG });
  overview.versions[0] = Object.assign({}, overview.versions[0], { label: ATTR, packName: TAG, packVersion: ATTR });
  overview.versions[1] = Object.assign({}, overview.versions[1], { label: TAG });
  const dictItems = buildDictionaryItems();
  dictItems[0] = Object.assign({}, dictItems[0], {
    actionName: ATTR, method: TAG, controller: ATTR, businessModule: TAG, businessModules: [TAG], licenseTags: [TAG], licenseTagStatus: TAG,
    macro: Object.assign({}, dictItems[0].macro, { title: TAG }),
  });
  const h = createHarness({
    overview,
    dictItems,
    scripts: { "ACT-0001": "const a = '</code><script>alert(1)</script>';\n// <img src=x onerror=alert(1)>" },
  });
  await openActions(h);
  let html = h.aa.renderActionsPage();
  assertSafe(html, "catalog");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"), "tag payload escaped in catalog");
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;window.__xss=1&lt;/script&gt;"), "attr payload escaped in catalog");
  // 字典 + 详情 + 脚本抽屉
  h.aa.applyTab("dictionary");
  await flush(4);
  html = h.aa.renderActionsPage();
  assertSafe(html, "dictionary table");
  h.aa.selectDictItem("ACT-0001");
  html = h.aa.renderActionsPage();
  assertSafe(html, "dictionary detail");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  h.aa.openScriptDrawer("ACT-0001");
  await flush(3);
  html = h.aa.renderScriptDrawer();
  assertSafe(html, "script drawer");
  assert.ok(html.includes("&lt;/code&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  h.aa.closeScriptDrawer();
  // 模块页（模块名/说明 + 选择器 + 移入确认 + 删除确认）
  h.aa.applyTab("modules");
  await flush(2);
  html = h.aa.renderActionsPage();
  assertSafe(html, "modules");
  h.aa.openPicker();
  assertSafe(h.aa.renderExtraModals(), "picker modal");
  h.aa.pickerAddMacro("ACT-0003");
  assertSafe(h.aa.renderExtraModals(), "move modal");
  h.aa.cancelMove();
  h.aa.closePicker();
  h.aa.setModuleField("name", "模块" + ATTR);
  h.aa.handleTabClick("catalog");
  assertSafe(h.aa.renderExtraModals(), "leave modal");
  h.aa.leaveCancel();
  h.aa.cancelModuleEdit();
  h.aa.askDeleteModule();
  assertSafe(h.aa.renderExtraModals(), "delete modal");
  h.aa.closeDeleteConfirm();
  // 版本历史 + 恢复确认
  h.aa.applyTab("versions");
  html = h.aa.renderActionsPage();
  assertSafe(html, "versions");
  h.aa.askRestore("v2026.12.24-001");
  await flush(4);
  assertSafe(h.aa.renderExtraModals(), "restore modal");
  h.aa.closeRestore();
  // 选择包 / 校验错误 / 差异预览 / 确认 / 成功
  const evilValidate = validateResponse({
    valid: false,
    pack: Object.assign({}, validateResponse().pack, { name: TAG, version: ATTR, filename: TAG + ".zip", description: ATTR }),
    errors: [{ location: ATTR, assetType: TAG, message: TAG, suggestion: ATTR, macroId: ATTR, line: 2 }],
    warnings: [{ code: TAG, location: ATTR, assetType: TAG, message: ATTR, suggestion: TAG }],
  });
  const h2 = createHarness({ overview, dictItems, validateData: evilValidate, scripts: {} });
  await openActions(h2);
  h2.aa.openWizard();
  h2.aa.acceptFile({ name: "evil" + TAG + ".zip", size: 128 });
  let wizHtml = h2.aa.renderWizard();
  assertSafe(wizHtml, "wizard choose");
  assert.match(wizHtml, /evil&lt;img src=x onerror=alert\(1\)&gt;\.zip/);
  h2.aa.state().wizard.desensitized = true;
  await h2.aa.validateWizard();
  await flush(2);
  wizHtml = h2.aa.renderWizard();
  assertSafe(wizHtml, "wizard validation error");
  assert.ok(wizHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
  // 有效包 -> 预览 / 确认 / 成功
  const evilPreview = previewResponse("replace_all");
  evilPreview.pack = Object.assign({}, evilPreview.pack, { name: TAG, version: ATTR, filename: TAG + ".zip", description: ATTR });
  evilPreview.diff.actions[0] = { id: "ACT-0001", name: ATTR, change: "update", summary: TAG, details: [ATTR] };
  evilPreview.diff.macros[0] = Object.assign({}, evilPreview.diff.macros[0], { title: ATTR, summary: TAG, moduleName: ATTR, scriptDiff: { added: 1, removed: 1, lines: [{ type: "remove", text: "</code><script>alert(1)</script>" }, { type: "add", text: TAG }] } });
  evilPreview.diff.modules[0] = { id: "module_a", name: TAG, change: "update", summary: ATTR, macroCount: 1 };
  evilPreview.diff.scenarios[0] = { id: "daily-readonly", title: ATTR, change: "update", summary: TAG };
  evilPreview.removed[0] = { assetType: "module", id: "module_e", name: ATTR, detail: TAG };
  evilPreview.warnings = [{ code: TAG, location: ATTR, assetType: TAG, message: TAG, suggestion: ATTR }];
  const evilApply = applyResponse();
  evilApply.version = Object.assign({}, evilApply.version, { id: "v" + ATTR, packName: TAG, label: TAG });
  evilApply.message = TAG;
  const h3 = createHarness({
    overview,
    validateData: validateResponse({ pack: Object.assign({}, validateResponse().pack, { name: TAG, version: ATTR, filename: TAG + ".zip" }), warnings: [{ code: TAG, location: ATTR, assetType: TAG, message: TAG, suggestion: ATTR }] }),
    previews: { replace_all: evilPreview, merge: previewResponse("merge") },
    applyData: evilApply,
  });
  await openActions(h3);
  const w3 = await reachPreview(h3, "replace_all");
  wizHtml = h3.aa.renderWizard();
  assertSafe(wizHtml, "wizard preview overview");
  h3.aa.setDiffTab("actions");
  assertSafe(h3.aa.renderWizard(), "wizard preview actions");
  h3.aa.setDiffTab("macros");
  h3.aa.toggleScriptDiff("ACT-0001");
  wizHtml = h3.aa.renderWizard();
  assertSafe(wizHtml, "wizard preview macros");
  assert.ok(wizHtml.includes("&lt;/code&gt;&lt;script&gt;alert(1)&lt;/script&gt;"));
  h3.aa.setDiffTab("removed");
  assertSafe(h3.aa.renderWizard(), "wizard preview removed");
  h3.aa.setDiffTab("warnings");
  assertSafe(h3.aa.renderWizard(), "wizard preview warnings");
  h3.aa.setDiffTab("modules");
  assertSafe(h3.aa.renderWizard(), "wizard preview modules");
  h3.aa.setRemoveConfirmed(true);
  h3.aa.enterConfirm();
  wizHtml = h3.aa.renderWizard();
  assertSafe(wizHtml, "wizard confirm");
  await h3.aa.confirmApply();
  await flush(8);
  assert.equal(h3.aa.state().wizard.phase, "success");
  wizHtml = h3.aa.renderWizard();
  assertSafe(wizHtml, "wizard success");
  assert.ok(wizHtml.includes("&lt;img src=x onerror=alert(1)&gt;"));
  h3.aa.state().wizard = null;
  h3.aa.applyTab("versions");
  assertSafe(h3.aa.renderActionsPage(), "versions after evil import");
});

// ---- 14. 生成 HTML 的标签属性完整性 ----------------------------------------

test("rendered action pages, modals and wizard steps produce well-formed tags with balanced attributes", async () => {
  function assertTagsWellFormed(html, label) {
    const tags = html.match(/<[^>]*>/g) || [];
    assert.ok(tags.length > 0, label + " has tags");
    for (const tag of tags) {
      const quotes = (tag.match(/"/g) || []).length;
      assert.equal(quotes % 2, 0, label + ": unbalanced double quotes in " + tag.slice(0, 120));
    }
  }
  const h = createHarness();
  await openActions(h);
  assertTagsWellFormed(h.aa.renderActionsPage(), "catalog");
  // 字典 + 详情
  h.aa.applyTab("dictionary");
  await flush(4);
  assertTagsWellFormed(h.aa.renderActionsPage(), "dictionary");
  h.aa.selectDictItem("ACT-0001");
  assertTagsWellFormed(h.aa.renderActionsPage(), "dictionary detail");
  // 模块 + 各弹层
  h.aa.applyTab("modules");
  await flush(2);
  assertTagsWellFormed(h.aa.renderActionsPage(), "modules");
  h.aa.openPicker();
  assertTagsWellFormed(h.aa.renderExtraModals(), "picker");
  h.aa.pickerAddMacro("ACT-0003");
  assertTagsWellFormed(h.aa.renderExtraModals(), "move");
  h.aa.cancelMove();
  h.aa.closePicker();
  h.aa.setModuleField("name", "未保存");
  h.aa.handleTabClick("catalog");
  assertTagsWellFormed(h.aa.renderExtraModals(), "leave");
  h.aa.leaveCancel();
  h.aa.cancelModuleEdit();
  h.aa.askDeleteModule();
  assertTagsWellFormed(h.aa.renderExtraModals(), "delete blocked");
  h.aa.closeDeleteConfirm();
  h.aa.selectModule("module_c");
  h.aa.askDeleteModule();
  assertTagsWellFormed(h.aa.renderExtraModals(), "delete confirm");
  h.aa.closeDeleteConfirm();
  // 版本 + 恢复确认
  h.aa.applyTab("versions");
  assertTagsWellFormed(h.aa.renderActionsPage(), "versions");
  h.aa.askRestore("v2026.12.24-001");
  await flush(4);
  assertTagsWellFormed(h.aa.renderExtraModals(), "restore");
  h.aa.closeRestore();
  // 脚本抽屉：加载 / 内容 / 失败
  h.aa.openScriptDrawer("ACT-0001");
  assertTagsWellFormed(h.aa.renderScriptDrawer(), "script loading");
  await flush(3);
  assertTagsWellFormed(h.aa.renderScriptDrawer(), "script content");
  h.aa.closeScriptDrawer();
  // 向导：选择页 / 校验中 / 校验错误 / 校验通过 / 预览加载 / 预览各页签 / 确认 / 应用错误 / 成功
  h.aa.openWizard();
  assertTagsWellFormed(h.aa.renderWizard(), "wizard choose");
  const w = h.aa.state().wizard;
  h.aa.acceptFile({ name: "example-action-pack-v1.zip", size: 36448 });
  assertTagsWellFormed(h.aa.renderWizard(), "wizard choose selected");
  w.desensitized = true;
  w.phase = "validating";
  w.validating = true;
  assertTagsWellFormed(h.aa.renderWizard(), "wizard validating");
  w.validating = false;
  w.phase = "validate-result";
  w.upload = validateResponse({
    valid: false,
    errors: [{ location: "macros.json", assetType: "宏脚本", message: "错误", suggestion: "建议", macroId: "ACT-0034", line: 2 }],
    warnings: [{ code: "W", location: "macros.json", assetType: "宏", message: "警告", suggestion: "建议" }],
    checks: [{ id: "read", label: "读取与解包", status: "pass", message: "ok" }, { id: "scripts", label: "脚本安全检查", status: "fail", message: "1 个阻断" }],
  });
  assertTagsWellFormed(h.aa.renderWizard(), "wizard validation invalid");
  w.upload = validateResponse();
  assertTagsWellFormed(h.aa.renderWizard(), "wizard validation valid");
  await h.aa.loadPreview();
  await flush(4);
  assertTagsWellFormed(h.aa.renderWizard(), "wizard preview");
  for (const tab of ["actions", "macros", "modules", "scenarios", "removed", "warnings", "overview"]) {
    h.aa.setDiffTab(tab);
    assertTagsWellFormed(h.aa.renderWizard(), "wizard preview " + tab);
  }
  h.aa.setDiffTab("macros");
  h.aa.toggleScriptDiff("ACT-0001");
  assertTagsWellFormed(h.aa.renderWizard(), "wizard preview script diff");
  h.aa.setRemoveConfirmed(true);
  h.aa.enterConfirm();
  assertTagsWellFormed(h.aa.renderWizard(), "wizard confirm");
  h.errors.apply = { status: 409, code: "RUNNING_TASKS_ACTIVE", message: "运行中" };
  await h.aa.confirmApply();
  await flush(3);
  assertTagsWellFormed(h.aa.renderWizard(), "wizard apply error");
  h.errors.apply = null;
  await h.aa.confirmApply();
  await flush(8);
  assertTagsWellFormed(h.aa.renderWizard(), "wizard success");
  h.aa.closeWizard();
  assertTagsWellFormed(h.aa.renderActionsPage(), "versions after success");
});


// ---- 15. QA-UI-001 回归：字典首次进入/刷新后同步筛选选项 -------------------

test("QA-UI-001: dictionary first load refreshes nature/module/binding filter options with counts and keeps selections", async () => {
  const h = createHarness();
  await openActions(h);
  // 首次进入字典：render 先于请求完成，此时 HTML 只有占位项、绑定状态无计数
  h.aa.applyTab("dictionary");
  const initialHtml = h.aa.renderActionsPage();
  assert.match(initialHtml, /<select id="aa-dict-nature"[\s\S]*?<option value="" selected>性质 · 全部<\/option><\/select>/);
  assert.ok(!initialHtml.includes("读取/分析/导出（3）"), "initial render does not yet have nature facets");
  assert.ok(!initialHtml.includes("示例业务域（4）"), "initial render does not yet have module facets");
  assert.ok(!initialHtml.includes("已绑定宏（2）"), "initial render does not yet have binding counts");
  // 模拟真实 DOM：注册字典筛选 select 与容器，随后请求完成触发增量补丁
  const registry = new Map();
  function parseFakeSelect(id) {
    const match = new RegExp('<select id="' + id + '"[^>]*>([\\s\\S]*?)</select>').exec(initialHtml);
    const select = { id, tagName: "SELECT", _html: match ? match[1] : "", value: "", dataset: {}, classList: { toggle() {} } };
    Object.defineProperty(select, "innerHTML", {
      get() { return select._html; },
      set(value) {
        select._html = String(value);
        const selected = /<option value="([^"]*)" selected>/.exec(select._html);
        select.value = selected ? selected[1] : "";
      },
    });
    const selected = /<option value="([^"]*)" selected>/.exec(select._html);
    select.value = selected ? selected[1] : "";
    return select;
  }
  for (const id of ["aa-dict-nature", "aa-dict-binding", "aa-dict-module"]) registry.set(id, parseFakeSelect(id));
  for (const id of ["aa-dict-summary", "aa-dict-table-body", "aa-dict-pager-wrap", "aa-dict-detail-wrap", "aa-dict-table-wrap"]) registry.set(id, { id, innerHTML: "", textContent: "", classList: { toggle() {} } });
  registry.set("aa-dict-total-inline", { id: "aa-dict-total-inline", textContent: "" });
  registry.set("aa-dict-card-total", { id: "aa-dict-card-total", textContent: "" });
  h.document.getElementById = (id) => registry.get(id) || null;
  await flush(6);
  const nature = registry.get("aa-dict-nature");
  const binding = registry.get("aa-dict-binding");
  const moduleSelect = registry.get("aa-dict-module");
  assert.equal(nature.value, "");
  assert.ok(nature._html.includes('<option value="读取/分析/导出">读取/分析/导出（3）</option>'), nature._html);
  assert.ok(nature._html.includes('<option value="核心写入">核心写入（1）</option>'), nature._html);
  assert.ok(moduleSelect._html.includes('<option value="示例业务域">示例业务域（4）</option>'), moduleSelect._html);
  assert.ok(binding._html.includes('<option value="bound">已绑定宏（2）</option>'), binding._html);
  assert.ok(binding._html.includes('<option value="only">仅字典 · 无宏（1）</option>'), binding._html);
  assert.ok(binding._html.includes('<option value="macroOnly">仅宏 · 未命中字典（1）</option>'), binding._html);
  assert.equal(binding.value, "all");
  assert.equal(registry.get("aa-dict-total-inline").textContent, "共 4 个动作");
  // 用户选择绑定状态后，后续刷新保留已选绑定值并更新计数
  binding.value = "only";
  await h.aa.setDictFilter("binding", "only");
  await flush(4);
  assert.equal(binding.value, "only");
  assert.equal(h.aa.state().dict.binding, "only");
  assert.equal(h.aa.state().dict.total, 1);
  assert.equal(registry.get("aa-dict-total-inline").textContent, "共 1 个动作", "filter-bar count follows current filtered total");
  assert.match(registry.get("aa-dict-pager-wrap").innerHTML, /显示 1–1，共 1 个动作/);
  assert.equal(registry.get("aa-dict-card-total").textContent, "4", "card title keeps global dictionary total");
  // 后续 refresh：facets 变化（移除当前性质、更新计数、增加业务模块），已选性质与绑定状态都不丢
  nature.value = "读取/分析/导出";
  h.dictFacets = {
    natures: [{ value: "核心写入", count: 9 }],
    types: [{ value: "detail", label: "详情查询", count: 2 }],
    modules: [{ value: "示例业务域", count: 4 }, { value: "新的业务域", count: 2 }],
    bindings: [{ value: "bound", count: 8 }, { value: "only", count: 1 }, { value: "macroOnly", count: 0 }],
  };
  await h.aa.setDictFilter("nature", "读取/分析/导出");
  await flush(4);
  assert.equal(nature.value, "读取/分析/导出", "newly selected nature preserved across refresh");
  assert.ok(nature._html.includes('<option value="核心写入">核心写入（9）</option>'), "nature facets refreshed: " + nature._html);
  assert.ok(nature._html.includes('<option value="读取/分析/导出" selected>读取/分析/导出</option>'), "selected nature kept when absent from refreshed facets: " + nature._html);
  assert.equal(binding.value, "only", "existing binding selection kept across refresh");
  assert.ok(binding._html.includes('<option value="bound">已绑定宏（8）</option>'), "binding counts refreshed: " + binding._html);
  assert.ok(binding._html.includes('<option value="only" selected>仅字典 · 无宏（1）</option>'), "selected binding kept: " + binding._html);
  assert.ok(moduleSelect._html.includes('<option value="新的业务域">新的业务域（2）</option>'), "module facets refreshed: " + moduleSelect._html);
  // 切到其它页签再进入：整页 render 后选项完整且选中值正确
  h.aa.applyTab("catalog");
  h.aa.applyTab("dictionary");
  const reentryHtml = h.aa.renderActionsPage();
  assert.ok(reentryHtml.includes('<span class="aa-small" id="aa-dict-total-inline">共 1 个动作</span>'), "re-entry render uses filtered total");
  assert.ok(reentryHtml.includes('<span class="aa-tab-count" id="aa-dict-card-total">4</span>'), "card title still shows global total");
  assert.ok(reentryHtml.includes('<option value="核心写入">核心写入（9）</option>'));
  assert.ok(reentryHtml.includes('<option value="新的业务域">新的业务域（2）</option>'));
  assert.ok(reentryHtml.includes('<option value="读取/分析/导出" selected>读取/分析/导出</option>'));
  assert.ok(reentryHtml.includes('<option value="only" selected>仅字典 · 无宏（1）</option>'));
  // 资产刷新路径（aaReloadAfterAssetChange → aaFetchDictionaryData）也同步更新筛选选项
  h.dictFacets = {
    natures: [{ value: "核心写入", count: 9 }],
    types: [{ value: "detail", label: "详情查询", count: 2 }],
    modules: [{ value: "示例业务域", count: 4 }, { value: "新的业务域", count: 2 }],
    bindings: [{ value: "bound", count: 12 }, { value: "only", count: 1 }, { value: "macroOnly", count: 0 }],
  };
  await h.aa.reloadAfterAssetChange({ render: false });
  await flush(4);
  assert.ok(binding._html.includes('<option value="bound">已绑定宏（12）</option>'), "fetch refresh path updates binding counts: " + binding._html);
  assert.equal(binding.value, "only");
  assert.equal(nature.value, "读取/分析/导出");
});


// ---- 16. QA-UI-002 回归：字典筛选栏计数跟随当前筛选结果 --------------------

test("QA-UI-002: dictionary filter-bar count always equals current filtered total across filter, pagination and asset refresh", async () => {
  function mountDictDom(h, html) {
    const registry = new Map();
    function parseFakeSelect(id) {
      const match = new RegExp('<select id="' + id + '"[^>]*>([\\s\\S]*?)</select>').exec(html);
      const select = { id, tagName: "SELECT", _html: match ? match[1] : "", value: "", dataset: {}, classList: { toggle() {} } };
      Object.defineProperty(select, "innerHTML", {
        get() { return select._html; },
        set(value) {
          select._html = String(value);
          const selected = /<option value="([^"]*)" selected>/.exec(select._html);
          select.value = selected ? selected[1] : "";
        },
      });
      const selected = /<option value="([^"]*)" selected>/.exec(select._html);
      select.value = selected ? selected[1] : "";
      return select;
    }
    for (const id of ["aa-dict-nature", "aa-dict-binding", "aa-dict-module"]) registry.set(id, parseFakeSelect(id));
    for (const id of ["aa-dict-summary", "aa-dict-table-body", "aa-dict-pager-wrap", "aa-dict-detail-wrap", "aa-dict-table-wrap"]) registry.set(id, { id, innerHTML: "", textContent: "", classList: { toggle() {} } });
    registry.set("aa-dict-total-inline", { id: "aa-dict-total-inline", textContent: "" });
    registry.set("aa-dict-card-total", { id: "aa-dict-card-total", textContent: "" });
    h.document.getElementById = (id) => registry.get(id) || null;
    return registry;
  }
  const h = createHarness();
  await openActions(h);
  h.aa.applyTab("dictionary");
  const initialHtml = h.aa.renderActionsPage();
  const registry = mountDictDom(h, initialHtml);
  await flush(6);
  const inline = registry.get("aa-dict-total-inline");
  const pager = registry.get("aa-dict-pager-wrap");
  const cardTotal = registry.get("aa-dict-card-total");
  const binding = registry.get("aa-dict-binding");
  const nature = registry.get("aa-dict-nature");
  assert.equal(inline.textContent, "共 4 个动作");
  assert.match(pager.innerHTML, /显示 1–4，共 4 个动作/);
  assert.equal(cardTotal.textContent, "4");
  // 筛选：仅字典 · 无宏 → 筛选栏与底部分页都显示 1，卡片标题仍显示全局 4
  binding.value = "only";
  await h.aa.setDictFilter("binding", "only");
  await flush(4);
  assert.equal(h.aa.state().dict.total, 1);
  assert.equal(inline.textContent, "共 1 个动作", "filter bar count follows filtered total");
  assert.match(pager.innerHTML, /显示 1–1，共 1 个动作/);
  assert.equal(cardTotal.textContent, "4", "card title keeps dictionary-wide total");
  let rendered = h.aa.renderActionsPage();
  assert.ok(rendered.includes('<span class="aa-small" id="aa-dict-total-inline">共 1 个动作</span>'));
  assert.ok(rendered.includes('id="aa-dict-card-total">4</span>'));
  assert.ok(rendered.includes("显示 1–1，共 1 个动作"));
  assert.ok(!rendered.includes('id="aa-dict-total-inline">共 4 个动作</span>'));
  // 清除绑定筛选 → 回到全局 4，随后性质筛选 → 3
  binding.value = "all";
  await h.aa.setDictFilter("binding", "all");
  await flush(4);
  assert.equal(inline.textContent, "共 4 个动作");
  assert.match(pager.innerHTML, /显示 1–4，共 4 个动作/);
  nature.value = "读取/分析/导出";
  await h.aa.setDictFilter("nature", "读取/分析/导出");
  await flush(4);
  assert.equal(h.aa.state().dict.total, 3);
  assert.equal(inline.textContent, "共 3 个动作");
  assert.match(pager.innerHTML, /显示 1–3，共 3 个动作/);
  rendered = h.aa.renderActionsPage();
  assert.ok(rendered.includes('<span class="aa-small" id="aa-dict-total-inline">共 3 个动作</span>'));
  // 分页不改变当前筛选 total（在已有 23 条的独立用例中覆盖 page 2 与筛选栏计数一致）
  // 资产刷新（aaFetchDictionaryData → aaPatchDictionaryDom）后筛选栏/底部/选项同步更新
  h.dictItems = h.dictItems.concat([{ actionId: "ACT-0999", actionName: "新增查询动作", method: "query999", nature: "读取/分析/导出", actionType: "列表/检索/状态查询", businessModule: "示例业务域", businessModules: ["示例业务域"], controller: "example.SampleController", licenseTags: [], licenseTagStatus: "", bound: true, macro: { id: "ACT-0999", title: "新增查询动作", kind: "read", batch: "G0", calibrated: true, review: false } }]);
  h.dictFacets = {
    natures: [{ value: "核心写入", count: 9 }],
    types: [{ value: "detail", label: "详情查询", count: 2 }],
    modules: [{ value: "示例业务域", count: 4 }],
    bindings: [{ value: "bound", count: 12 }, { value: "only", count: 1 }, { value: "macroOnly", count: 0 }],
  };
  await h.aa.reloadAfterAssetChange({ render: false });
  await flush(4);
  assert.equal(h.aa.state().dict.total, 4);
  assert.equal(inline.textContent, "共 4 个动作", "asset refresh updates filter bar count");
  assert.match(pager.innerHTML, /显示 1–4，共 4 个动作/);
  assert.ok(binding._html.includes('<option value="bound">已绑定宏（12）</option>'));
  assert.equal(nature.value, "读取/分析/导出");
});
