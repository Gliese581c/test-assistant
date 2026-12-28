/* 动作资产中心（/actions）：宏目录、标准动作字典、功能模块、导入与版本。
   作为 app.js / workbench-v4.js 之后最后加载的经典脚本，复用全局 state、esc、chip、render 等；
   所有动态文本均经 esc 转义；所有事件通过 data-action 委托处理，不含内联事件处理器。 */
(function () {
  "use strict";

  const AA_TABS = [
    { id: "catalog", label: "宏目录" },
    { id: "dictionary", label: "标准动作字典" },
    { id: "modules", label: "功能模块" },
    { id: "versions", label: "导入与版本" },
  ];
  const AA_MODULE_COLORS = {
    blue: { label: "蓝色", dot: "blue" },
    teal: { label: "青色", dot: "teal" },
    purple: { label: "紫色", dot: "purple" },
    orange: { label: "橙色", dot: "orange" },
    green: { label: "绿色", dot: "green" },
    pink: { label: "粉色", dot: "pink" },
  };
  const AA_MODULE_COLOR_KEYS = Object.keys(AA_MODULE_COLORS);
  const AA_TAB_LABELS = { overview: "总览", actions: "动作字典", macros: "宏", modules: "功能模块", scenarios: "场景宏集合", removed: "将被移除", warnings: "警告" };
  const AA_CHANGE_META = {
    add: { label: "新增", kind: "green", glyph: "＋" },
    update: { label: "更新", kind: "blue", glyph: "↑" },
    same: { label: "不变", kind: "neutral", glyph: "↔" },
    remove: { label: "移除", kind: "red", glyph: "−" },
  };
  const AA_ASSET_TYPE_LABELS = { action: "动作字典", actions: "动作字典", macro: "本地宏", macros: "宏", module: "功能模块", modules: "功能模块", scenario: "场景宏集合", scenarios: "场景宏集合" };
  const AA_MODE_LABELS = { replace_all: "按包完全还原", merge: "合并更新" };
  const AA_KIND_LABELS = { builtin: "内置初始版本", import: "导入", rollback: "回滚恢复" };
  const AA_MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
  const AA_SIM_ACTIVE_STATUSES = ["queued", "running", "paused", "stopping"];
  const AA_RESIDENT_ACTIVE_STATUSES = ["queued", "running", "paused", "stopping", "starting"];
  const AA_PEOPLE_LABELS = { actions: "动作字典", macros: "宏脚本", modules: "功能模块", scenarios: "场景宏集合" };
  const AA_CHECK_DEFAULT = [
    { id: "read", label: "读取与解包" },
    { id: "schema", label: "Schema 校验" },
    { id: "references", label: "引用完整性" },
    { id: "scripts", label: "脚本安全检查" },
    { id: "diff", label: "差异计算" },
  ];
  let aaDictSearchTimer = null;
  let aaModuleDragId = "";
  let aaOverviewRequestSeq = 0;

  function aaDefaultAssetsState() {
    return {
      loaded: false,
      loading: false,
      error: "",
      overview: null,
      overviewAt: 0,
      runs: { sim: [], resident: [], active: [], fetchedAt: 0, error: "" },
      tab: "catalog",
      catalog: { query: "", scenario: "", batch: "all", module: "all", reviewOnly: false, page: 1 },
      dict: { query: "", nature: "", binding: "all", module: "", page: 1, limit: 10, offset: 0, total: 0, items: [], summary: null, facets: null, loading: false, error: "", selected: null, loaded: false, requestId: 0 },
      scriptDrawer: { open: false, macroId: "", loading: false, error: "", macro: null, action: null, returnFocus: null },
      modulesUi: { selectedId: "", draft: null, original: null, dirty: false, saving: false, error: "", orderSaving: false, pickerOpen: false, pickerQuery: "", pickerFilter: "all", newDraft: false, confirmedMoves: {}, macroPage: 1, macroSearch: "", macroSelection: {}, leaveConfirm: null, deleteConfirm: null, moveConfirm: null, returnFocus: null },
      wizard: null,
      restoreConfirm: null,
      lastImport: null,
    };
  }

  function aaEnsureState() {
    if (!state.assets || typeof state.assets !== "object") state.assets = aaDefaultAssetsState();
    const assets = state.assets;
    const defaults = aaDefaultAssetsState();
    Object.keys(defaults).forEach((key) => {
      if (assets[key] === undefined || assets[key] === null && !["overview", "wizard", "restoreConfirm", "lastImport"].includes(key)) assets[key] = defaults[key];
    });
    if (!assets.runs || typeof assets.runs !== "object") assets.runs = defaults.runs;
    if (!assets.catalog) assets.catalog = defaults.catalog;
    if (!assets.dict) assets.dict = defaults.dict;
    if (!assets.modulesUi) assets.modulesUi = defaults.modulesUi;
    if (!assets.scriptDrawer) assets.scriptDrawer = defaults.scriptDrawer;
    return assets;
  }

  function aaArr(value) { return Array.isArray(value) ? value : []; }
  function aaStr(value) { return value === null || value === undefined ? "" : String(value); }
  function aaNum(value, fallback) { const n = Number(value); return Number.isFinite(n) ? n : (fallback === undefined ? 0 : fallback); }
  function aaClone(value) { return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)); }
  function aaFormatBytes(bytes) {
    const value = aaNum(bytes, 0);
    if (value >= 1024 * 1024) return (value / (1024 * 1024)).toFixed(1) + " MB";
    if (value >= 1024) return (value / 1024).toFixed(1) + " KB";
    return Math.round(value) + " B";
  }
  function aaPad2(value) { return String(value).padStart(2, "0"); }
  function aaFormatDateTime(iso) {
    if (!iso) return "—";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "—";
    return date.getFullYear() + "-" + aaPad2(date.getMonth() + 1) + "-" + aaPad2(date.getDate()) + " " + aaPad2(date.getHours()) + ":" + aaPad2(date.getMinutes()) + ":" + aaPad2(date.getSeconds());
  }
  function aaClockNow() {
    try { return new Date().toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }); } catch (error) { return "--:--"; }
  }
  function aaColorLabel(color) { return (AA_MODULE_COLORS[color] && AA_MODULE_COLORS[color].label) || AA_MODULE_COLORS.blue.label; }
  function aaColorDot(color) { return (AA_MODULE_COLORS[color] && AA_MODULE_COLORS[color].dot) || "blue"; }
  function aaModuleBadgeClass(color) { return "aa-mod-badge aa-color-" + aaColorDot(color); }
  function aaBatchKind(batch) {
    if (typeof macroBatchKind === "function") return macroBatchKind(batch);
    return batch === "G0" ? "blue" : batch === "P0" ? "teal" : batch === "P1" ? "amber" : batch === "P2" ? "purple" : "neutral";
  }
  function aaStateChip(calibrated, review) {
    let html = calibrated ? chip("已校准", "green") : chip("未校准", "neutral");
    if (review) html += chip("待复核", "amber");
    return html;
  }
  function aaBindingChip(item) {
    const macro = item && item.macro ? item.macro : null;
    if (!macro) return chip("仅字典 · 无宏", "neutral");
    if (macro.kind === "write") return chip("写入宏 · 仅隔离", "purple");
    if (macro.review) return chip("只读宏 · 待复核", "amber");
    if (macro.calibrated) return chip("只读宏 · 已校准", "green");
    return chip("只读宏 · 未校准", "neutral");
  }
  function aaLicenseText(record) {
    if (!record) return "";
    const tags = aaArr(record.licenseTags).filter((tag) => typeof tag === "string" && tag);
    if (tags.length) return tags.join(" · ");
    return aaStr(record.licenseTagStatus) || "未标记";
  }
  function aaLicenseChips(record) {
    const tags = aaArr(record && record.licenseTags).filter((tag) => typeof tag === "string" && tag);
    if (tags.length) return tags.map((tag) => chip(tag, "teal")).join("");
    const status = aaStr(record && record.licenseTagStatus);
    return status ? chip(status, "neutral") : chip("未标记", "neutral");
  }
  function aaModuleColorChip(module) {
    if (!module) return chip("未分配模块", "neutral");
    return '<span class="chip blue aa-module-chip"><span class="aa-chip-dot aa-color-' + esc(aaColorDot(module.color)) + '"></span>' + esc(module.name || module.id) + "</span>";
  }
  function aaIsReadMacro(macro) {
    if (!macro || typeof macro !== "object") return false;
    return macro.kind !== "write" && macro.readOnly !== false;
  }
  function aaSafeIdSelector(action, value) {
    return '[data-action="' + String(action).replace(/"/g, "\\\"") + '"][data-value="' + String(value).replace(/"/g, "\\\"") + '"]';
  }
  function aaSetHtml(id, html) {
    if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
    const el = document.getElementById(id);
    if (!el) return false;
    el.innerHTML = html;
    return true;
  }
  function aaErrorText(error, phase) {
    const message = aaStr(error && error.message) || "请求失败";
    const code = aaStr(error && error.code);
    if (code === "RUNNING_TASKS_ACTIVE") return "当前有运行中的任务，请先停止运行后再" + (phase === "apply" ? "应用导入" : phase === "restore" ? "恢复版本" : "继续") + "；当前版本未改变。";
    if (code === "UPLOAD_EXPIRED") return "校验结果已失效（可能已超过 30 分钟或已应用），请重新选择数据包并校验。";
    if (code === "VALIDATION_BLOCKED") return "数据包校验未通过或已失效，请返回校验结果修复后重试；当前版本未改变。";
    if (code === "UPLOAD_TOO_LARGE" || code === "BODY_TOO_LARGE") return "数据包超过 64 MB 上限，请压缩后重新选择。";
    if (code === "DESENSITIZATION_CONFIRMATION_REQUIRED") return "尚未确认数据包已完成脱敏，请返回第一步勾选确认。";
    if (code === "REMOVAL_CONFIRMATION_REQUIRED") return "尚未确认移除本地资产，请返回差异预览勾选确认。";
    if (code === "MACRO_MOVE_CONFIRMATION_REQUIRED") return "有宏仍属于其他模块，请确认移入归属后再保存。";
    if (code === "MODULE_HAS_MACROS") return message || "模块内仍有只读宏，需先迁移后再删除。";
    if (code === "VERSION_ALREADY_CURRENT") return "该版本已是当前生效版本。";
    return message + (code ? "（" + code + "）" : "");
  }

  async function aaApi(url, options) {
    const init = Object.assign({}, options || {});
    if (init.body !== undefined && init.body !== null && typeof init.body === "string" && !init.headers) init.headers = { "Content-Type": "application/json" };
    if (init.body !== undefined && init.body !== null && typeof init.body === "string" && init.headers && !init.headers["Content-Type"]) init.headers = Object.assign({ "Content-Type": "application/json" }, init.headers);
    const doFetch = (typeof window !== "undefined" && window.fetch) || (typeof fetch !== "undefined" ? fetch : null);
    if (!doFetch) throw new Error("当前环境不支持网络请求");
    let response;
    try {
      response = await doFetch(url, init);
    } catch (error) {
      const wrapped = new Error("网络请求失败：" + (error && error.message ? error.message : String(error)));
      wrapped.code = "NETWORK_ERROR";
      throw wrapped;
    }
    let data = null;
    try { data = await response.json(); } catch (error) { data = null; }
    if (!response.ok) {
      const payload = data && data.error ? data.error : {};
      const err = new Error(payload.message || ("请求失败（" + response.status + "）"));
      err.code = payload.code || "";
      err.status = response.status;
      throw err;
    }
    return data;
  }

  /* ---------- 数据读取与运行中判定 ---------- */

  function aaOverview() { return aaEnsureState().overview; }
  function aaCurrentVersion() { const o = aaOverview(); return (o && o.currentVersion) || null; }
  function aaAllMacros() { const o = aaOverview(); return aaArr(o && o.macros); }
  function aaReadMacros() { return aaAllMacros().filter(aaIsReadMacro); }
  function aaAllModules() {
    const o = aaOverview();
    return aaArr(o && o.modules).filter((m) => m && typeof m === "object" && m.id).slice().sort((a, b) => aaNum(a.order, 0) - aaNum(b.order, 0));
  }
  function aaModuleById(id) { return aaAllModules().find((m) => m.id === id) || null; }
  function aaModPhrase(name) {
    const text = aaStr(name).trim();
    if (!text) return "（未命名模块）";
    return /^模块/.test(text) ? text : "模块 " + text;
  }
  function aaMacroById(id) { return aaAllMacros().find((m) => m && m.id === id) || null; }
  function aaFindModuleForMacro(macro) {
    if (!macro) return null;
    if (macro.moduleId) return aaModuleById(macro.moduleId) || { id: macro.moduleId, name: macro.moduleName || macro.moduleId, color: "blue" };
    if (macro.moduleName) return aaAllModules().find((m) => m.name === macro.moduleName) || { id: "", name: macro.moduleName, color: "blue" };
    return null;
  }
  function aaViewerLockedForMacros() { return typeof aaModulesLocked === "function" ? aaModulesLocked() : false; }
  function aaOverviewCounts(overview) {
    const o = overview || aaOverview() || {};
    const version = o.currentVersion || null;
    const summaries = o.dictionarySummary || {};
    const macros = aaArr(o.macros);
    const modules = aaArr(o.modules);
    const versions = aaArr(o.versions);
    const read = macros.filter(aaIsReadMacro);
    const write = macros.filter((m) => m && !aaIsReadMacro(m));
    const versionCounts = (version && version.counts) || {};
    return {
      readonly: Number.isFinite(Number(versionCounts.readonlyMacros)) ? Number(versionCounts.readonlyMacros) : read.length,
      write: Number.isFinite(Number(versionCounts.writeMacros)) ? Number(versionCounts.writeMacros) : write.length,
      calibrated: read.filter((m) => m && m.calibrated === true).length,
      review: read.filter((m) => m && m.review === true).length,
      dictionaryTotal: Number.isFinite(Number(summaries.total)) ? Number(summaries.total) : 0,
      bound: Number.isFinite(Number(summaries.bound)) ? Number(summaries.bound) : 0,
      onlyDictionary: Number.isFinite(Number(summaries.onlyDictionary)) ? Number(summaries.onlyDictionary) : 0,
      macroOnly: Number.isFinite(Number(summaries.macroOnly)) ? Number(summaries.macroOnly) : 0,
      modules: modules.length,
      versions: versions.length,
      scenarios: aaArr(o.scenarios).length,
    };
  }
  function aaActiveRuns() {
    const runs = aaEnsureState().runs || {};
    return aaArr(runs.active);
  }
  function aaRunKindLabel(kind) {
    const text = aaStr(kind);
    if (text === "simulation") return "轨迹模拟";
    if (text === "resident") return "常驻活跃";
    return text || "运行任务";
  }
  function aaOverviewRunningCount() {
    const o = aaOverview();
    if (o && o.runningTasks && typeof o.runningTasks === "object") {
      const info = o.runningTasks;
      const tasks = aaArr(info.tasks);
      const count = aaNum(info.count, tasks.length);
      if (info.active === true || count > 0 || tasks.length > 0) return Math.max(1, count, tasks.length);
      if (info.active === false) return 0;
    }
    if (o && o.runningTasksActive === true) return 1;
    return -1;
  }
  function aaRunningTasksList() {
    const assets = aaEnsureState();
    const active = aaArr(assets.runs && assets.runs.active);
    if (active.length) return active;
    const overview = assets.overview;
    const info = overview && overview.runningTasks && typeof overview.runningTasks === "object" ? overview.runningTasks : null;
    const tasks = aaArr(info && info.tasks);
    return tasks.map((task) => Object.assign({}, task, { aaRunKind: aaRunKindLabel(task && (task.kind || task.aaRunKind)) }));
  }
  function aaRunningCount() {
    const overviewCount = aaOverviewRunningCount();
    const listCount = aaRunningTasksList().length;
    if (overviewCount > 0) return Math.max(overviewCount, listCount);
    return listCount;
  }
  function aaImportBlocked() {
    if (aaOverviewRunningCount() > 0) return true;
    return aaActiveRuns().length > 0 || aaRunningTasksList().length > 0;
  }
  function aaImportBlockedReason() {
    const count = aaRunningCount();
    if (count > 0) return "请先停止当前运行（运行中任务 " + count + " 个：轨迹模拟 / 常驻活跃 / 写入实验）";
    return "请先停止当前运行（轨迹模拟 / 常驻活跃 / 写入实验），再导入数据包";
  }
  function aaSyncModulesDraftFromOverview(force) {
    const assets = aaEnsureState();
    const ui = assets.modulesUi;
    const modules = aaAllModules();
    const exists = (id) => modules.some((m) => m.id === id);
    if (ui.newDraft) return;
    if (ui.draft && ui.dirty && !force) return;
    if (!modules.length) {
      ui.selectedId = "";
      ui.draft = null;
      ui.original = null;
      ui.dirty = false;
      ui.macroSelection = {};
      return;
    }
    let targetId = ui.selectedId || (ui.draft && ui.draft.id) || "";
    if (!exists(targetId)) targetId = modules[0].id;
    const module = modules.find((m) => m.id === targetId) || modules[0];
    ui.selectedId = module.id;
    ui.original = aaDraftFromModule(module);
    ui.draft = aaClone(ui.original);
    ui.dirty = false;
    ui.macroSelection = {};
    ui.error = "";
    ui.macroPage = 1;
  }
  function aaDraftFromModule(module) {
    const allowed = {};
    aaReadMacros().forEach((m) => { allowed[m.id] = true; });
    const seen = {};
    const macroIds = [];
    aaArr(module && module.macroIds).forEach((id) => { if (allowed[id] && !seen[id]) { seen[id] = true; macroIds.push(id); } });
    const color = module && AA_MODULE_COLORS[module.color] ? module.color : "blue";
    return { id: aaStr(module && module.id), name: aaStr(module && module.name), description: aaStr(module && module.description), color, order: aaNum(module && module.order, 0), macroIds };
  }
  function aaNormalizeDraft(draft) {
    return { name: aaStr(draft && draft.name).trim(), description: aaStr(draft && draft.description).trim(), color: AA_MODULE_COLORS[draft && draft.color] ? draft.color : "blue", macroIds: aaArr(draft && draft.macroIds).slice() };
  }
  function aaSyncModuleDirty() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft) { ui.dirty = false; return; }
    const current = aaNormalizeDraft(ui.draft);
    if (ui.newDraft) {
      ui.dirty = !!(current.name || current.description || current.color !== "blue" || current.macroIds.length);
    } else if (ui.original) {
      const base = aaNormalizeDraft(ui.original);
      ui.dirty = JSON.stringify(current) !== JSON.stringify(base);
    } else ui.dirty = false;
  }
  function aaDirtyChangeCount() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft) return 0;
    const current = aaNormalizeDraft(ui.draft);
    if (ui.newDraft) return (current.name ? 1 : 0) + (current.description ? 1 : 0) + (current.color !== "blue" ? 1 : 0);
    const base = ui.original ? aaNormalizeDraft(ui.original) : { name: "", description: "", color: "blue", macroIds: [] };
    let count = 0;
    if (current.name !== base.name) count += 1;
    if (current.description !== base.description) count += 1;
    if (current.color !== base.color) count += 1;
    const baseSet = {}; const curSet = {};
    base.macroIds.forEach((id) => { baseSet[id] = true; });
    current.macroIds.forEach((id) => { curSet[id] = true; });
    Object.keys(curSet).forEach((id) => { if (!baseSet[id]) count += 1; });
    Object.keys(baseSet).forEach((id) => { if (!curSet[id]) count += 1; });
    return count;
  }

  async function aaLoadOverview(options) {
    const settings = options || {};
    const assets = aaEnsureState();
    const seq = ++aaOverviewRequestSeq;
    if (!settings.silent) { assets.loading = true; assets.error = ""; }
    try {
      const data = await aaApi("/api/action-assets");
      if (seq !== aaOverviewRequestSeq) return assets.overview;
      assets.overview = data && typeof data === "object" ? data : { currentVersion: null, modules: [], macros: [], dictionarySummary: { total: 0, bound: 0, onlyDictionary: 0, macroOnly: 0 }, scenarios: [], versions: [], limits: {} };
      assets.overviewAt = Date.now();
      assets.loaded = true;
      assets.loading = false;
      assets.error = "";
      aaSyncModulesDraftFromOverview(!!settings.forceDraft);
      if (assets.dict.loaded && assets.overview && assets.overview.dictionarySummary) {
        assets.dict.summary = assets.overview.dictionarySummary;
      }
    } catch (error) {
      if (seq !== aaOverviewRequestSeq) return assets.overview;
      assets.loading = false;
      assets.error = error && error.message ? error.message : String(error);
    }
    return assets.overview;
  }

  async function aaLoadRuns() {
    const assets = aaEnsureState();
    const results = await Promise.allSettled([aaApi("/api/sim/runs?limit=100"), aaApi("/api/resident/runs?limit=100")]);
    const previous = assets.runs || { sim: [], resident: [], active: [] };
    let sim = previous.sim; let resident = previous.resident; let error = "";
    if (results[0].status === "fulfilled") sim = aaArr(results[0].value && results[0].value.runs); else error = aaStr(results[0].reason && results[0].reason.message);
    if (results[1].status === "fulfilled") resident = aaArr(results[1].value && results[1].value.runs); else error = error || aaStr(results[1].reason && results[1].reason.message);
    const active = [];
    sim.forEach((run) => { if (run && AA_SIM_ACTIVE_STATUSES.includes(run.status)) active.push(Object.assign({}, run, { aaRunKind: "轨迹模拟" })); });
    resident.forEach((run) => { if (run && AA_RESIDENT_ACTIVE_STATUSES.includes(run.status)) active.push(Object.assign({}, run, { aaRunKind: "常驻活跃" })); });
    assets.runs = { sim, resident, active, fetchedAt: Date.now(), error };
    return assets.runs;
  }

  async function aaReloadAfterAssetChange(options) {
    const settings = options || {};
    const assets = aaEnsureState();
    if (settings.catalog !== false) {
      try {
        const catalog = await aaApi("/api/sim/catalog");
        if (catalog && typeof catalog === "object" && Array.isArray(catalog.scenarios)) {
          state.catalog = catalog;
          if (typeof hydrateDefaults === "function") { try { hydrateDefaults(); } catch (error) { /* keep state */ } }
        }
      } catch (error) { /* catalog cache refresh is best-effort */ }
    }
    await aaLoadOverview({ silent: true, forceDraft: !!settings.forceDraft });
    const d = aaEnsureState().dict;
    if (d.loaded) {
      try { await aaFetchDictionaryData(); } catch (error) { /* dictionary refresh is best-effort */ }
    }
    try { await aaLoadRuns(); } catch (error) { /* runs refresh is best-effort */ }
    if (settings.render !== false && typeof render === "function") render();
  }

  /* ---------- 字典数据 ---------- */

  function aaDictionaryUrl() {
    const d = aaEnsureState().dict;
    const parts = [];
    if (d.query.trim()) parts.push("q=" + encodeURIComponent(d.query.trim()));
    if (d.nature) parts.push("nature=" + encodeURIComponent(d.nature));
    if (d.module) parts.push("module=" + encodeURIComponent(d.module));
    if (d.binding && d.binding !== "all") parts.push("binding=" + encodeURIComponent(d.binding));
    parts.push("limit=" + encodeURIComponent(String(d.limit)));
    parts.push("offset=" + encodeURIComponent(String(Math.max(0, (d.page - 1) * d.limit))));
    return "/api/action-assets/dictionary?" + parts.join("&");
  }
  async function aaRequestDictionary() {
    const d = aaEnsureState().dict;
    const seq = ++d.requestId;
    try {
      const data = await aaApi(aaDictionaryUrl());
      if (seq !== d.requestId) return { stale: true };
      const payload = data && typeof data === "object" ? data : {};
      d.items = aaArr(payload.items);
      d.total = aaNum(payload.total, 0);
      if (payload.summary && typeof payload.summary === "object") d.summary = payload.summary;
      if (payload.facets && typeof payload.facets === "object") d.facets = payload.facets;
      d.loaded = true;
      d.loading = false;
      d.error = "";
      if (!d.items.length && d.page > 1 && d.total > 0) {
        const lastPage = Math.max(1, Math.ceil(d.total / d.limit));
        if (lastPage !== d.page) { d.page = lastPage; return aaRequestDictionary(); }
      }
      return { stale: false };
    } catch (error) {
      if (seq !== d.requestId) return { stale: true };
      d.loading = false;
      d.error = error && error.message ? error.message : String(error);
      return { stale: false, error: d.error };
    }
  }
  async function aaLoadDictionary(options) {
    const settings = options || {};
    const d = aaEnsureState().dict;
    d.loading = true;
    d.error = "";
    if (settings.renderFirst !== false) aaPatchDictionaryDom();
    await aaRequestDictionary();
    aaPatchDictionaryDom();
    if (settings.render && state.page === "actions" && typeof render === "function") render();
    return d;
  }
  async function aaFetchDictionaryData() {
    const d = aaEnsureState().dict;
    const result = await aaRequestDictionary();
    if (!result.stale) { d.loaded = true; }
    if (d.error) throw new Error(d.error);
    aaPatchDictionaryDom();
    return d;
  }

  /* ---------- 页面骨架 / 公共片段 ---------- */

  function aaTabValid(tab) { return AA_TABS.some((item) => item.id === tab); }
  function aaDatasetEmpty() {
    const o = aaOverview();
    if (!o) return false;
    const summaries = o.dictionarySummary || {};
    const macros = aaArr(o.macros);
    const modules = aaArr(o.modules);
    const version = o.currentVersion || null;
    const counts = (version && version.counts) || {};
    const total = aaNum(summaries.total, 0) + macros.length + modules.length + aaNum(counts.actions, 0) + aaNum(counts.macros, 0) + aaNum(counts.modules, 0);
    return total === 0;
  }
  function aaRunningBanner() {
    if (!aaImportBlocked()) return "";
    const active = aaRunningTasksList();
    const count = aaRunningCount();
    const countText = count > 0 ? "运行中任务 " + count + " 个 · 导入暂不可用" : "存在运行中任务 · 导入暂不可用";
    const names = active.slice(0, 2).map((run) => aaStr(run.aaRunKind || run.scenarioTitle || run.title || "运行任务")).join("、");
    return '<div class="aa-running-banner" role="status">' +
      '<span class="aa-running-icon" aria-hidden="true">!</span>' +
      '<div class="aa-running-copy"><strong>' + esc(countText) + '</strong>' +
      '<div class="aa-small">请先停止当前运行；导入按钮禁用时不会自动中断、暂停或排队运行任务，任务结束或用户停止后自动恢复。' + (names ? ' 当前：' + esc(names) + '。' : '') + '</div></div>' +
      '<a class="link-btn" href="/audit">查看运行审计 ›</a>' +
    '</div>';
  }
  function aaRenderIntro() {
    const blocked = aaImportBlocked();
    const tipImport = blocked ? aaImportBlockedReason() : "导入 .zip 脱敏动作数据包";
    return '<section class="aa-intro">' +
      '<div class="aa-intro-copy">' +
        '<div class="eyebrow">' + dot("blue") + '<span>动作库 / 动作资产中心</span></div>' +
        '<h1 class="aa-title">动作资产，清晰可管。</h1>' +
        '<p class="aa-sub">维护可执行宏、标准动作字典与功能模块；每次导入都是一个可回滚的数据版本。</p>' +
      '</div>' +
      '<div class="aa-intro-actions">' +
        '<span class="aa-tip-wrap" title="导出当前配置将在后续版本提供"><button type="button" class="secondary-btn aa-export-btn" data-action="aa-export-disabled" disabled aria-disabled="true" title="导出当前配置将在后续版本提供">↓ 导出当前配置（后续）</button></span>' +
        '<span class="aa-tip-wrap" title="' + esc(tipImport) + '"><button type="button" class="primary-btn aa-import-btn" data-action="aa-open-import"' + (blocked ? ' disabled aria-disabled="true"' : '') + ' title="' + esc(tipImport) + '">↑ 导入数据包</button></span>' +
      '</div>' +
    '</section>';
  }
  function aaRenderTabs(activeTab) {
    const counts = aaOverviewCounts(aaOverview());
    const countMap = { catalog: counts.readonly, dictionary: counts.dictionaryTotal, modules: counts.modules, versions: counts.versions };
    const buttons = AA_TABS.map((tab) => '<button type="button" role="tab" id="aa-tab-' + tab.id + '" class="aa-tab' + (activeTab === tab.id ? " active" : "") + '" aria-selected="' + (activeTab === tab.id ? "true" : "false") + '" aria-controls="aa-tab-panel" data-action="aa-tab" data-value="' + tab.id + '">' +
      '<span>' + esc(tab.label) + '</span><span class="aa-tab-count">' + esc(String(countMap[tab.id] || 0)) + '</span></button>').join("");
    const synced = state.assets && state.assets.overviewAt ? aaClockNow() : "--:--";
    return '<div class="aa-tabs-row">' +
      '<div class="aa-tabs" role="tablist" aria-label="动作资产中心页签">' + buttons + '</div>' +
      '<div class="aa-tabs-right"><span class="aa-synced" role="status"><span class="dot green"></span><span>数据已同步 · ' + esc(synced) + '</span></span></div>' +
    '</div>';
  }
  function aaRenderEmptyState() {
    const blocked = aaImportBlocked();
    const tipImport = blocked ? aaImportBlockedReason() : "导入 .zip 脱敏动作数据包";
    return '<section class="aa-empty-card" aria-label="动作目录空状态">' +
      '<div class="aa-empty-icon" aria-hidden="true">▤<span>＋</span></div>' +
      '<h2 class="aa-empty-title">动作目录还是空的</h2>' +
      '<p class="aa-empty-desc">导入一份脱敏数据包，一次恢复动作字典、宏、功能模块与场景宏集合；也可以先下载格式样例准备内容。</p>' +
      '<div class="aa-empty-actions">' +
        '<button type="button" class="primary-btn" data-action="aa-open-import"' + (blocked ? ' disabled aria-disabled="true"' : '') + ' title="' + esc(tipImport) + '">↑ 导入脱敏数据包</button>' +
        '<a class="secondary-btn" href="/api/action-assets/sample" download>↓ 下载格式样例</a>' +
      '</div>' +
      '<div class="aa-empty-steps" aria-label="导入步骤">' +
        '<span class="aa-step-chip"><b>1</b>选择 .zip</span><span class="aa-step-chip"><b>2</b>校验与差异</span><span class="aa-step-chip"><b>3</b>确认并应用</span><span class="aa-step-chip"><b>4</b>完成或回滚</span>' +
      '</div>' +
      '<div class="aa-empty-files"><div class="aa-small aa-strong">导入包内应包含</div><div class="chips">' +
        ["manifest.json", "action-library.json", "macros.json", "modules.json", "scenarios.json"].map((name) => '<span class="chip neutral aa-mono-chip">' + esc(name) + '</span>').join("") +
      '</div></div>' +
      '<div class="aa-empty-note"><span aria-hidden="true">i</span><span>包只恢复动作资产；账号、登录、目标地址、模型 Key 与日志仍保留本机配置。</span><a class="link-btn" href="/api/action-assets/format" download>下载字段说明 ↓</a></div>' +
      aaRunningBanner() +
    '</section>';
  }
  function aaRenderErrorPanel(message) {
    return '<section class="aa-card aa-error-panel" role="alert">' +
      '<div class="aa-empty-icon aa-error-icon" aria-hidden="true">!</div>' +
      '<h2 class="aa-empty-title">无法读取动作资产</h2>' +
      '<p class="aa-empty-desc">' + esc(message || "服务暂时不可用，请稍后重试。") + '</p>' +
      '<div class="aa-empty-actions"><button type="button" class="primary-btn small-btn" data-action="aa-reload-overview">重试加载</button><a class="secondary-btn small-btn" href="/">返回轨迹模拟</a></div>' +
    '</section>';
  }
  function aaRenderLoadingPanel() {
    return '<section class="aa-card aa-loading-panel" role="status"><strong>正在读取动作资产…</strong><span class="aa-small">宏目录、动作字典、功能模块与版本历史</span></section>';
  }
  function aaRenderActionsPage() {
    const assets = aaEnsureState();
    const overview = assets.overview;
    let tab = aaTabValid(assets.tab) ? assets.tab : "catalog";
    assets.tab = tab;
    let body = "";
    if (assets.error && !overview) body = aaRenderErrorPanel(assets.error);
    else if (!overview) body = aaRenderLoadingPanel();
    else if (aaDatasetEmpty() && tab !== "versions") body = aaRenderEmptyState();
    else if (tab === "catalog") body = aaRenderCatalogTab(overview);
    else if (tab === "dictionary") body = aaRenderDictionaryTab(overview);
    else if (tab === "modules") body = aaRenderModulesTab(overview);
    else body = aaRenderVersionsTab(overview);
    return '<div class="actions-page aa-page">' +
      aaRenderIntro() +
      aaRenderTabs(tab) +
      '<div id="aa-tab-panel" role="tabpanel" aria-labelledby="aa-tab-' + tab + '" class="aa-tab-panel">' + body + '</div>' +
    '</div>';
  }

  /* ---------- 宏目录 ---------- */

  function aaCatalogScenarios() {
    const o = aaOverview();
    return aaArr(o && o.scenarios).filter((s) => s && typeof s === "object");
  }
  function aaCatalogFiltered() {
    const assets = aaEnsureState();
    const f = assets.catalog;
    const query = f.query.trim().toLowerCase();
    const scenario = aaCatalogScenarios().find((item) => item.id === f.scenario) || null;
    const scenarioMacroIds = scenario ? aaArr(scenario.macroIds) : null;
    const format = aaEnsureState().overview && state.assets.overview.format;
    return aaReadMacros().filter((m) => {
      if (scenarioMacroIds && !scenarioMacroIds.includes(m.id)) return false;
      if (f.batch !== "all" && aaStr(m.batch) !== f.batch) return false;
      if (f.module === "__unassigned__") { if (aaStr(m.moduleId)) return false; }
      else if (f.module !== "all" && aaStr(m.moduleId) !== f.module) return false;
      if (f.reviewOnly && m.review !== true) return false;
      if (query) {
        const haystack = [m.id, m.actionId, m.title, m.description, m.method, m.batch, m.moduleName, m.licenseTagStatus, aaArr(m.licenseTags).join(" "), m.sourceVersion].join(" ").toLowerCase();
        if (haystack.indexOf(query) < 0) return false;
      }
      return true;
    });
  }
  function aaCatalogPageInfo(list) {
    const f = aaEnsureState().catalog;
    const pageSize = 12;
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, aaNum(f.page, 1)), totalPages);
    f.page = page;
    const start = total ? (page - 1) * pageSize : 0;
    const end = Math.min(total, page * pageSize);
    return { page, totalPages, pageSize, total, start, end, items: list.slice(start, end) };
  }
  function aaBuildPager(page, totalPages, action) {
    const current = Math.min(Math.max(1, aaNum(page, 1)), Math.max(1, totalPages));
    const parts = [];
    parts.push('<button type="button" class="aa-page-btn" data-action="' + esc(action) + '" data-value="' + (current - 1) + '"' + (current <= 1 ? " disabled" : "") + '>上一页</button>');
    const nums = [];
    for (let i = 1; i <= totalPages; i += 1) {
      if (i === 1 || i === totalPages || Math.abs(i - current) <= 1) nums.push(i);
      else if (nums[nums.length - 1] !== "...") nums.push("...");
    }
    nums.forEach((n) => {
      if (n === "...") parts.push('<span class="aa-page-ellipsis" aria-hidden="true">…</span>');
      else parts.push('<button type="button" class="aa-page-btn' + (n === current ? " active" : "") + '" data-action="' + esc(action) + '" data-value="' + n + '"' + (n === current ? ' aria-current="page"' : "") + '>' + n + '</button>');
    });
    parts.push('<button type="button" class="aa-page-btn" data-action="' + esc(action) + '" data-value="' + (current + 1) + '"' + (current >= totalPages ? " disabled" : "") + '>下一页</button>');
    return '<nav class="aa-pager" aria-label="分页">' + parts.join("") + '</nav>';
  }
  function aaRenderCatalogMetric(icon, label, value, sub, tone) {
    return '<div class="aa-metric' + (tone ? " aa-tone-" + tone : "") + '">' +
      '<span class="aa-metric-icon" aria-hidden="true">' + esc(icon) + '</span>' +
      '<div class="aa-metric-copy"><div class="aa-metric-label">' + esc(label) + '</div>' +
      '<div class="aa-metric-value">' + esc(String(value)) + '</div>' +
      '<div class="aa-metric-sub">' + esc(sub) + '</div></div>' +
    '</div>';
  }
  function aaRenderCatalogCard(macro) {
    const module = aaFindModuleForMacro(macro);
    const bound = macro.actionBound !== false;
    const title = aaStr(macro.title) || aaStr(macro.id);
    const description = aaStr(macro.description).replace(/\s+/g, " ").trim();
    const chipsHtml = (module ? aaModuleColorChip(module) : chip("未分配模块", "neutral")) +
      chip(aaStr(macro.batch) || "—", aaBatchKind(macro.batch)) +
      aaStateChip(macro.calibrated === true, macro.review === true) +
      (bound ? "" : chip("仅宏 · 未命中字典", "amber"));
    return '<button type="button" class="aa-macro-card" data-action="aa-open-macro" data-value="' + esc(macro.id) + '" aria-haspopup="dialog" aria-label="查看宏 ' + esc(title) + ' 的脚本与来源版本" title="来源版本 ' + esc(aaStr(macro.sourceVersion) || "—") + '">' +
      '<div class="aa-macro-card-top"><div class="chips">' + chipsHtml + '</div><span class="aa-link-look">查看脚本 ›</span></div>' +
      '<div class="aa-macro-title">' + esc(title) + '</div>' +
      '<div class="aa-macro-meta"><span class="mono">' + esc(aaStr(macro.id)) + '</span><span class="aa-dot-sep">·</span><span class="mono">' + esc(aaStr(macro.method) || "—") + '</span></div>' +
      '<div class="aa-macro-desc">' + esc(description || "暂无业务说明") + '</div>' +
      '<div class="aa-macro-foot"><span class="' + (bound ? "aa-bound" : "aa-unbound") + '">' + (bound ? "● 动作库已绑定 · 只读" : "○ 仅宏 · 未绑定动作库") + '</span><span class="aa-macro-script-lines">脚本 ' + esc(String(aaNum(macro.scriptLines, 0))) + ' 行</span></div>' +
    '</button>';
  }
  function aaRenderCatalogResultsHtml(list) {
    const info = aaCatalogPageInfo(list);
    if (!info.total) {
      const readTotal = aaReadMacros().length;
      if (!readTotal) {
        return '<div class="aa-inline-empty"><div class="aa-inline-empty-title">当前版本没有只读宏</div><div class="aa-small">动作目录只展示只读宏；写入宏不进入宏目录。可导入包含只读宏的数据包，或检查当前版本。</div><div class="aa-inline-empty-actions"><button type="button" class="primary-btn small-btn" data-action="aa-open-import">↑ 导入脱敏数据包</button><a class="secondary-btn small-btn" href="/api/action-assets/sample" download>↓ 下载格式样例</a></div></div>';
      }
      return '<div class="aa-inline-empty"><div class="aa-inline-empty-title">没有匹配的只读宏</div><div class="aa-small">调整搜索词、场景、批次、模块或待复核筛选后再试；写入宏不会出现在宏目录。</div><button type="button" class="secondary-btn small-btn" data-action="aa-catalog-clear">清除筛选</button></div>';
    }
    return '<div class="aa-macro-grid">' + info.items.map(aaRenderCatalogCard).join("") + '</div>';
  }
  function aaRenderCatalogPagerHtml(list) {
    const info = aaCatalogPageInfo(list);
    if (!info.total) return "";
    const range = "显示 " + (info.total ? info.start + 1 : 0) + "–" + info.end + "，共 " + info.total + " 个只读宏 · 每页 12 个";
    if (info.totalPages <= 1) return '<div class="aa-list-foot"><span class="aa-small">' + esc(range) + '</span></div>';
    return '<div class="aa-list-foot"><span class="aa-small">' + esc(range) + '</span>' + aaBuildPager(info.page, info.totalPages, "aa-catalog-page") + '</div>';
  }
  function aaPatchCatalogResultsDom() {
    const assets = aaEnsureState();
    const f = assets.catalog;
    const list = aaCatalogFiltered();
    const info = aaCatalogPageInfo(list);
    const hasFilters = !!(f.query.trim() || f.scenario || f.batch !== "all" || f.module !== "all" || f.reviewOnly);
    const scenario = aaCatalogScenarios().find((item) => item.id === f.scenario) || null;
    const meta = document.getElementById ? document.getElementById("aa-catalog-meta") : null;
    if (!meta) return false;
    meta.textContent = (scenario ? scenario.title : "全部") + " · " + info.total + " 个只读宏";
    const clearBtn = document.getElementById("aa-catalog-clear");
    if (clearBtn) clearBtn.hidden = !hasFilters;
    aaSetHtml("aa-catalog-results", aaRenderCatalogResultsHtml(list));
    aaSetHtml("aa-catalog-pager-wrap", aaRenderCatalogPagerHtml(list));
    const batchCounts = aaCatalogBatchCounts();
    const batchSelect = document.getElementById("aa-catalog-batch");
    if (batchSelect && batchSelect.tagName === "SELECT") batchSelect.value = f.batch;
    return true;
  }
  function aaCatalogBatchCounts() {
    const counts = { all: aaReadMacros().length };
    aaReadMacros().forEach((m) => { const b = aaStr(m.batch); if (b) counts[b] = (counts[b] || 0) + 1; });
    return counts;
  }
  function aaOptionsHtml(options, selectedValue) {
    return aaArr(options).map((opt) => '<option value="' + esc(opt.value) + '"' + (String(opt.value) === String(selectedValue) ? " selected" : "") + '>' + esc(opt.label) + '</option>').join("");
  }
  function aaSelectHtml(id, label, value, options, extra) {
    return '<select id="' + esc(id) + '" class="aa-select" aria-label="' + esc(label) + '"' + (extra ? " " + extra : "") + '>' + aaOptionsHtml(options, value) + '</select>';
  }
  function aaRenderCatalogTab(overview) {
    const assets = aaEnsureState();
    const f = assets.catalog;
    const counts = aaOverviewCounts(overview);
    const metrics = '<div class="aa-metrics aa-metrics-4">' +
      aaRenderCatalogMetric("宏", "已启用只读宏", counts.readonly, counts.modules + " 个模块 · " + counts.scenarios + " 个场景", "blue") +
      aaRenderCatalogMetric("校", "已校准", counts.calibrated, "常驻活跃仅使用已校准宏", "green") +
      aaRenderCatalogMetric("审", "待复核", counts.review, "已标记待复核，建议导入后校准", "amber") +
      aaRenderCatalogMetric("写", "隔离写入宏", counts.write, "仅本机 /write-lab · 不进模块", "purple") +
    '</div>';
    const scenarios = aaCatalogScenarios();
    const modules = aaAllModules();
    const batchCounts = aaCatalogBatchCounts();
    const batchKeys = ["G0", "P0", "P1", "P2"].filter((b) => batchCounts[b] || f.batch === b || ["G0", "P0", "P1", "P2"].includes(b));
    Object.keys(batchCounts).forEach((b) => { if (b !== "all" && batchKeys.indexOf(b) < 0) batchKeys.push(b); });
    const scenarioOptions = [{ value: "", label: "场景 · 全部" }].concat(scenarios.map((s) => ({ value: s.id, label: s.title || s.id })));
    const batchOptions = [{ value: "all", label: "批次 · 全部" }].concat(batchKeys.map((b) => ({ value: b, label: b + "（" + (batchCounts[b] || 0) + "）" })));
    const moduleOptions = [{ value: "all", label: "模块 · 全部" }].concat(modules.map((m) => ({ value: m.id, label: m.name || m.id }))).concat([{ value: "__unassigned__", label: "未分配模块" }]);
    const list = aaCatalogFiltered();
    const info = aaCatalogPageInfo(list);
    const scenario = scenarios.find((item) => item.id === f.scenario) || null;
    const hasFilters = !!(f.query.trim() || f.scenario || f.batch !== "all" || f.module !== "all" || f.reviewOnly);
    return metrics +
      '<section class="aa-filter-bar" aria-label="只读宏筛选">' +
        '<label class="aa-search-box" for="aa-catalog-search"><span class="aa-search-icon" aria-hidden="true">⌕</span><input id="aa-catalog-search" class="aa-input" type="search" placeholder="搜索宏名称、编号、方法或许可标记" autocomplete="off" spellcheck="false" value="' + esc(f.query) + '" aria-label="搜索宏名称、编号、方法或许可标记"></label>' +
        aaSelectHtml("aa-catalog-scenario", "按场景筛选", f.scenario, scenarioOptions) +
        aaSelectHtml("aa-catalog-batch", "按批次筛选", f.batch, batchOptions) +
        aaSelectHtml("aa-catalog-module", "按模块筛选", f.module, moduleOptions) +
        '<label class="aa-check-pill" for="aa-catalog-review"><input id="aa-catalog-review" type="checkbox"' + (f.reviewOnly ? " checked" : "") + '><span>仅看待复核</span><span class="aa-tab-count">' + counts.review + '</span></label>' +
        '<div class="aa-result-wrap"><span class="aa-small" id="aa-catalog-meta">' + esc((scenario ? scenario.title : "全部") + " · " + info.total + " 个只读宏") + '</span><button type="button" class="link-btn" id="aa-catalog-clear" data-action="aa-catalog-clear"' + (hasFilters ? "" : " hidden") + '>清除筛选</button></div>' +
      '</section>' +
      '<section id="aa-catalog-results" aria-live="polite">' + aaRenderCatalogResultsHtml(list) + '</section>' +
      '<div id="aa-catalog-pager-wrap">' + aaRenderCatalogPagerHtml(list) + '</div>' +
      '<div class="aa-foot-note"><span>仅展示只读宏，不在此页运行或修改数据；写入宏请到导入与版本查看版本统计。</span><span>全部 ' + counts.readonly + ' 个只读宏 · 已校准 ' + counts.calibrated + ' · 待复核 ' + counts.review + ' · 写入宏 ' + counts.write + '</span></div>';
  }

  /* ---------- 标准动作字典 ---------- */

  function aaDictFacetOptions(facetsList, placeholder, selectedValue) {
    const rows = aaArr(facetsList).filter((row) => row && aaStr(row.value) !== "");
    const options = [{ value: "", label: placeholder }].concat(rows.map((row) => ({ value: aaStr(row.value), label: aaStr(row.value) + "（" + aaNum(row.count, 0) + "）" })));
    const current = aaStr(selectedValue);
    if (current && !options.some((option) => option.value === current)) options.push({ value: current, label: current });
    return options;
  }
  function aaDictNatureOptions() {
    const d = aaEnsureState().dict;
    return aaDictFacetOptions(d.facets && d.facets.natures, "性质 · 全部", d.nature);
  }
  function aaDictModuleOptions() {
    const d = aaEnsureState().dict;
    return aaDictFacetOptions(d.facets && d.facets.modules, "业务模块 · 全部", d.module);
  }
  function aaDictTotal(overview) {
    const d = aaEnsureState().dict;
    return d.summary && d.summary.total !== undefined ? aaNum(d.summary.total, 0) : aaOverviewCounts(overview).dictionaryTotal;
  }
  function aaDictResultTotal(overview) {
    const d = aaEnsureState().dict;
    return d.loaded ? aaNum(d.total, 0) : aaDictTotal(overview);
  }
  function aaDictBindingOptions() {
    const d = aaEnsureState().dict;
    const facetsBindings = aaArr(d.facets && d.facets.bindings);
    const counts = {};
    facetsBindings.forEach((row) => { if (row && row.value) counts[row.value] = aaNum(row.count, 0); });
    return [
      { value: "all", label: "绑定状态 · 全部" },
      { value: "bound", label: "已绑定宏" + (counts.bound !== undefined ? "（" + counts.bound + "）" : "") },
      { value: "only", label: "仅字典 · 无宏" + (counts.only !== undefined ? "（" + counts.only + "）" : "") },
      { value: "macroOnly", label: "仅宏 · 未命中字典" + (counts.macroOnly !== undefined ? "（" + counts.macroOnly + "）" : "") },
    ];
  }
  function aaUpdateDictFilterSelect(selectId, options, stateValue) {
    try {
      if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
      const select = document.getElementById(selectId);
      if (!select || String(select.tagName || "").toUpperCase() !== "SELECT") return false;
      const list = aaArr(options);
      const signature = list.map((option) => aaStr(option.value) + "\u0001" + aaStr(option.label)).join("\u0002");
      const dataset = select.dataset || null;
      if (dataset && dataset.aaOptionsSig === signature) return true;
      let chosen = aaStr(select.value);
      if (!list.some((option) => String(option.value) === chosen)) {
        const fallback = aaStr(stateValue);
        chosen = list.some((option) => String(option.value) === fallback) ? fallback : (list.length ? aaStr(list[0].value) : "");
      }
      select.innerHTML = aaOptionsHtml(list, chosen);
      select.value = chosen;
      if (dataset) dataset.aaOptionsSig = signature;
      return true;
    } catch (error) { return false; }
  }
  function aaSyncDictFilterOptionsDom() {
    const d = aaEnsureState().dict;
    aaUpdateDictFilterSelect("aa-dict-nature", aaDictNatureOptions(), d.nature);
    aaUpdateDictFilterSelect("aa-dict-binding", aaDictBindingOptions(), d.binding);
    aaUpdateDictFilterSelect("aa-dict-module", aaDictModuleOptions(), d.module);
  }
  function aaSyncDictCountsDom() {
    try {
      if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
      const assets = aaEnsureState();
      const totalInline = document.getElementById("aa-dict-total-inline");
      if (totalInline) totalInline.textContent = "共 " + aaDictResultTotal(assets.overview) + " 个动作";
      const cardTotal = document.getElementById("aa-dict-card-total");
      if (cardTotal) cardTotal.textContent = String(aaDictTotal(assets.overview));
      return true;
    } catch (error) { return false; }
  }
  function aaRenderDictSummary(overview) {
    const o = overview || aaOverview();
    const counts = aaOverviewCounts(o);
    const d = aaEnsureState().dict;
    const summary = d.summary || {};
    const total = summary.total !== undefined ? aaNum(summary.total, 0) : counts.dictionaryTotal;
    const bound = summary.bound !== undefined ? aaNum(summary.bound, 0) : counts.bound;
    const only = summary.onlyDictionary !== undefined ? aaNum(summary.onlyDictionary, 0) : counts.onlyDictionary;
    const macroOnly = summary.macroOnly !== undefined ? aaNum(summary.macroOnly, 0) : counts.macroOnly;
    const limitNote = o && o.limits ? "最多 " + fmtCount(aaNum(o.limits.maxActions, 0)) + " 条" : "";
    return '<div class="aa-metrics aa-metrics-4 aa-dict-metrics">' +
      '<div class="aa-dict-metric"><div class="aa-metric-value">' + esc(String(total)) + '</div><div><div class="aa-metric-label">字典动作</div><div class="aa-metric-sub">来自标准动作字典 · 仅目录元数据' + (limitNote ? " · " + esc(limitNote) : "") + '</div></div></div>' +
      '<div class="aa-dict-metric"><div class="aa-metric-value">' + esc(String(bound)) + '</div><div><div class="aa-metric-label">已绑定宏</div><div class="aa-metric-sub">只读 ' + counts.readonly + ' · 写入 ' + counts.write + '</div></div></div>' +
      '<div class="aa-dict-metric"><div class="aa-metric-value">' + esc(String(only)) + '</div><div><div class="aa-metric-label">仅字典动作</div><div class="aa-metric-sub">保留元数据，不生成脚本</div></div></div>' +
      '<div class="aa-dict-metric"><div class="aa-metric-value">' + esc(String(macroOnly)) + '</div><div><div class="aa-metric-label">未命中宏</div><div class="aa-metric-sub">' + (macroOnly > 0 ? "仅宏 · 未命中字典，不生成可执行脚本" : "所有宏均匹配到动作 ID") + '</div></div></div>' +
    '</div>';
  }
  function aaRenderDictRows(d) {
    if (!d.loaded && !d.items.length && !d.error) return '<tr><td colspan="8" class="aa-table-empty">正在读取标准动作字典…</td></tr>';
    if (d.error) return '<tr><td colspan="8" class="aa-table-empty"><div class="aa-inline-error" role="alert">无法读取动作字典：' + esc(d.error) + '</div><button type="button" class="secondary-btn small-btn" data-action="aa-dict-retry">重试</button></td></tr>';
    if (!d.items.length) {
      return '<tr><td colspan="8" class="aa-table-empty"><div><strong>没有匹配的动作</strong><div class="aa-small">调整搜索词、性质、绑定状态或业务模块后再试；仅字典与仅宏动作也会显示在对应筛选中。</div></div><button type="button" class="secondary-btn small-btn" data-action="aa-dict-clear">清除筛选</button></td></tr>';
    }
    return d.items.map((item) => {
      const id = aaStr(item && (item.actionId || item.id));
      const name = aaStr(item && (item.actionName || item.name)) || (item && item.macro && aaStr(item.macro.title)) || "仅宏 · 未命中字典";
      const selected = d.selected && aaStr(d.selected.actionId || d.selected.id) === id;
      const modules = aaArr(item && item.businessModules).filter((m) => typeof m === "string" && m);
      const business = modules.length ? modules.join(" · ") : (aaStr(item && item.businessModule) || "—");
      const method = aaStr(item && item.method) || "—";
      const nature = aaStr(item && item.nature) || "—";
      const type = aaStr(item && item.actionType) || "—";
      const license = aaLicenseText(item);
      return '<tr class="aa-dict-row' + (selected ? " selected" : "") + '" tabindex="0" role="button" data-aa-key="1" data-action="aa-select-dict" data-value="' + esc(id) + '" aria-pressed="' + (selected ? "true" : "false") + '" aria-label="查看动作 ' + esc(name) + ' 的详情">' +
        '<td><span class="mono aa-id-cell">' + esc(id || "—") + '</span></td>' +
        '<td><strong class="aa-dict-name" title="' + esc(name) + '">' + esc(name) + '</strong></td>' +
        '<td><span class="mono aa-soft">' + esc(method) + '</span></td>' +
        '<td><span class="aa-nature"><span class="dot blue"></span>' + esc(nature) + '</span></td>' +
        '<td>' + esc(type) + '</td>' +
        '<td title="' + esc(business) + '"><span class="aa-ellipsis">' + esc(business) + '</span></td>' +
        '<td><span class="aa-ellipsis aa-soft" title="' + esc(license) + '">' + esc(license) + '</span></td>' +
        '<td>' + aaBindingChip(item) + '</td>' +
      '</tr>';
    }).join("");
  }
  function aaRenderDictFooter(d) {
    const total = aaNum(d.total, 0);
    const limit = Math.max(1, aaNum(d.limit, 10));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(Math.max(1, aaNum(d.page, 1)), totalPages);
    const start = total ? (page - 1) * limit + 1 : 0;
    const end = Math.min(total, page * limit);
    return '<div class="aa-dict-foot"><span class="aa-small">' + esc("显示 " + start + "–" + end + "，共 " + total + " 个动作") + (d.loading ? ' · 正在更新…' : "") + '</span>' + (totalPages > 1 ? aaBuildPager(page, totalPages, "aa-dict-page") : "") + '</div>';
  }
  function aaRenderDictDetail(d) {
    const item = d.selected;
    if (!item) return "";
    const macro = item.macro && typeof item.macro === "object" ? item.macro : null;
    const id = aaStr(item.actionId || item.id);
    const name = aaStr(item.actionName || item.name) || (macro && aaStr(macro.title)) || "仅宏 · 未命中字典";
    const modules = aaArr(item.businessModules).filter((m) => typeof m === "string" && m);
    const business = modules.length ? modules.join(" · ") : (aaStr(item.businessModule) || "—");
    let macroHtml = "";
    let footBtn = "";
    if (macro) {
      const module = aaFindModuleForMacro(macro);
      const isRead = macro.kind !== "write";
      const title = aaStr(macro.title) || aaStr(macro.id);
      const first = Array.from(module ? aaStr(module.name || module.id) : "宏")[0] || "宏";
      macroHtml = '<div class="aa-bound-macro">' +
        '<div class="aa-bound-macro-badge ' + (module ? aaModuleBadgeClass(module.color) : "aa-mod-badge aa-color-blue") + '" aria-hidden="true">' + esc(first) + '</div>' +
        '<div class="aa-bound-macro-copy"><div class="aa-bound-macro-title">' + esc(title) + '</div>' +
          '<div class="aa-bound-macro-meta"><span class="mono">' + esc(aaStr(macro.id)) + '</span><span class="aa-dot-sep">·</span><span>' + esc(aaStr(macro.batch) || "—") + '</span></div>' +
          '<div class="chips">' + (isRead ? (module ? aaModuleColorChip(module) : chip("未分配模块", "neutral")) : chip("写入宏 · 仅隔离", "purple")) + chip(isRead ? "只读" : "隔离写入", isRead ? "green" : "purple") + (isRead ? aaStateChip(macro.calibrated === true, macro.review === true) : "") + '</div>' +
        '</div>' +
        '<div class="aa-bound-macro-actions"><button type="button" class="link-btn" data-action="aa-open-script" data-value="' + esc(aaStr(macro.id)) + '">脚本 ›</button>' + (isRead ? '<button type="button" class="link-btn" data-action="aa-goto-macro" data-value="' + esc(aaStr(macro.id)) + '">在宏目录中查看 ›</button>' : "") + '</div>' +
      '</div>';
      footBtn = '<button type="button" class="primary-btn aa-detail-primary" data-action="aa-open-script" data-value="' + esc(aaStr(macro.id)) + '">查看绑定的宏脚本</button>';
    } else {
      macroHtml = '<div class="aa-note-box aa-note-muted"><strong>仅字典 · 无绑定宏</strong><div class="aa-small">该动作只保留标准动作字典元数据，不会生成可执行脚本；导入或校准宏后可在此查看。</div></div>';
      footBtn = '<button type="button" class="primary-btn aa-detail-primary" disabled title="仅字典动作没有绑定宏，无法查看脚本">仅字典动作无脚本</button>';
    }
    const kv = (key, value, mono) => '<div class="aa-kv"><span class="aa-kv-key">' + esc(key) + '</span><span class="aa-kv-val' + (mono ? " mono" : "") + '">' + esc(value || "—") + '</span></div>';
    return '<aside class="aa-dict-detail" aria-label="动作详情">' +
      '<div class="aa-detail-head"><div><div class="aa-detail-kicker">动作详情</div><div class="chips">' + chip(id || "—", "blue") + aaBindingChip(item) + '</div></div>' +
        '<button type="button" class="aa-icon-btn" data-action="aa-close-dict-detail" aria-label="关闭动作详情">×</button></div>' +
      '<h2 class="aa-detail-title">' + esc(name) + '</h2>' +
      '<p class="aa-detail-desc">来自标准动作字典的脱敏元数据，用于目录展示、许可标记匹配与绑定核对，不会单独执行。</p>' +
      '<div class="aa-kv-grid">' +
        kv("方法", aaStr(item.method), true) + kv("性质", aaStr(item.nature)) +
        kv("类型", aaStr(item.actionType)) + kv("业务域", business) +
        kv("控制器", aaStr(item.controller), true) + kv("数据影响", aaStr(item.dataImpact)) +
        kv("许可标记", aaLicenseText(item)) + kv("动作键", aaStr(item.actionKey), true) +
      '</div>' +
      '<div class="aa-detail-section"><div class="aa-detail-section-head"><span>绑定的宏</span>' + chip(macro ? "1 个" : "0 个", macro ? "blue" : "neutral") + '</div>' + macroHtml + '</div>' +
      '<div class="aa-detail-foot">' + footBtn + '<div class="aa-small aa-soft">绑定关系由宏的 actionId 关联；仅字典动作不生成宏；写入宏仅用于本机 /write-lab。</div></div>' +
    '</aside>';
  }
  function aaPatchDictionaryDom() {
    const assets = aaEnsureState();
    const d = assets.dict;
    let updated = false;
    if (aaSetHtml("aa-dict-summary", aaRenderDictSummary(assets.overview))) {
      updated = true;
      aaSetHtml("aa-dict-table-body", aaRenderDictRows(d));
      aaSetHtml("aa-dict-pager-wrap", aaRenderDictFooter(d));
      aaSetHtml("aa-dict-detail-wrap", aaRenderDictDetail(d));
      const tableWrap = typeof document !== "undefined" && document && typeof document.getElementById === "function" ? document.getElementById("aa-dict-table-wrap") : null;
      if (tableWrap && tableWrap.classList) tableWrap.classList.toggle("has-detail", !!d.selected);
    }
    aaSyncDictFilterOptionsDom();
    aaSyncDictCountsDom();
    return updated;
  }
  function aaRenderDictionaryTab(overview) {
    const d = aaEnsureState().dict;
    const globalTotal = aaDictTotal(overview);
    const resultTotal = aaDictResultTotal(overview);
    return '<div id="aa-dict-summary">' + aaRenderDictSummary(overview) + '</div>' +
      '<section class="aa-filter-bar" aria-label="标准动作字典筛选">' +
        '<label class="aa-search-box" for="aa-dict-search"><span class="aa-search-icon" aria-hidden="true">⌕</span><input id="aa-dict-search" class="aa-input" type="search" placeholder="搜索动作 ID、名称、方法或控制器" autocomplete="off" spellcheck="false" value="' + esc(d.query) + '" aria-label="搜索动作 ID、名称、方法或控制器"></label>' +
        aaSelectHtml("aa-dict-nature", "按性质筛选", d.nature, aaDictNatureOptions()) +
        aaSelectHtml("aa-dict-binding", "按绑定状态筛选", d.binding, aaDictBindingOptions()) +
        aaSelectHtml("aa-dict-module", "按业务模块筛选", d.module, aaDictModuleOptions()) +
        '<div class="aa-result-wrap"><span class="aa-small" id="aa-dict-total-inline">共 ' + esc(String(resultTotal)) + ' 个动作</span></div>' +
      '</section>' +
      '<div id="aa-dict-table-wrap" class="aa-dict-body' + (d.selected ? " has-detail" : "") + '">' +
        '<section class="aa-card aa-dict-card" aria-label="标准动作字典表格">' +
          '<div class="aa-card-head"><div class="aa-card-title">标准动作字典 <span class="aa-tab-count" id="aa-dict-card-total">' + esc(String(globalTotal)) + '</span></div><span class="aa-small aa-soft">数据来源：action-library.json · 脱敏示例目录</span></div>' +
          '<div class="aa-table-scroll" role="region" aria-label="标准动作字典表格，可横向滚动" tabindex="0">' +
            '<table class="aa-table aa-dict-table">' +
              '<thead><tr><th scope="col">动作 ID</th><th scope="col">动作名称</th><th scope="col">方法</th><th scope="col">性质</th><th scope="col">类型</th><th scope="col">业务模块</th><th scope="col">许可标记</th><th scope="col">绑定状态</th></tr></thead>' +
              '<tbody id="aa-dict-table-body">' + aaRenderDictRows(d) + '</tbody>' +
            '</table>' +
          '</div>' +
          '<div id="aa-dict-pager-wrap">' + aaRenderDictFooter(d) + '</div>' +
        '</section>' +
        '<div id="aa-dict-detail-wrap">' + aaRenderDictDetail(d) + '</div>' +
      '</div>';
  }

  /* ---------- 功能模块 ---------- */

  function aaModuleStats(module) {
    if (!module) return { macros: 0, calibrated: 0, review: 0, p2: 0 };
    let ids = aaArr(module.macroIds);
    if (!ids.length && aaOverview()) ids = aaReadMacros().filter((m) => m.moduleId === module.id).map((m) => m.id);
    const set = {}; ids.forEach((id) => { set[id] = true; });
    let total = 0; let calibrated = 0; let review = 0; let p2 = 0;
    Object.keys(set).forEach((id) => {
      const macro = aaMacroById(id);
      if (!macro || !aaIsReadMacro(macro)) return;
      total += 1;
      if (macro.calibrated === true) calibrated += 1; else p2 += 1;
      if (macro.review === true) review += 1;
    });
    if (!total && (module.calibratedCount !== undefined || module.reviewCount !== undefined)) {
      return { macros: aaArr(module.macroIds).length, calibrated: aaNum(module.calibratedCount, 0), review: aaNum(module.reviewCount, 0), p2: Math.max(0, aaArr(module.macroIds).length - aaNum(module.calibratedCount, 0)) };
    }
    return { macros: total, calibrated, review, p2 };
  }
  function aaFirstChar(text) { return Array.from(aaStr(text).trim())[0] || "模"; }
  function aaRenderModuleItem(module, index, total, ui) {
    const selected = !ui.newDraft && ui.draft && ui.draft.id === module.id;
    const stats = aaModuleStats(module);
    return '<div class="aa-mod-item' + (selected ? " selected" : "") + '" data-module-id="' + esc(module.id) + '">' +
      '<span class="aa-drag-handle" draggable="true" role="img" aria-label="拖拽排序 ' + esc(module.name || module.id) + '" title="拖拽排序">⠿</span>' +
      '<button type="button" class="aa-mod-select" data-action="aa-select-module" data-value="' + esc(module.id) + '" aria-current="' + (selected ? "true" : "false") + '" aria-label="编辑模块 ' + esc(module.name || module.id) + '">' +
        '<span class="' + aaModuleBadgeClass(module.color) + '" aria-hidden="true">' + esc(aaFirstChar(module.name || module.id)) + '</span>' +
        '<span class="aa-mod-copy"><span class="aa-mod-name">' + esc(module.name || module.id) + '</span><span class="aa-mod-id mono">' + esc(module.id) + '</span><span class="aa-mod-sub">' + esc(stats.calibrated + " 已校准 · " + stats.review + " 待复核") + '</span></span>' +
        '<span class="aa-mod-count"><strong>' + esc(String(stats.macros)) + '</strong><span>宏</span></span>' +
      '</button>' +
      '<span class="aa-mod-moves">' +
        '<button type="button" class="aa-mini-btn" data-action="aa-module-move" data-value="' + esc(module.id) + '" data-dir="up" aria-label="上移模块 ' + esc(module.name || module.id) + '" title="上移"' + (index === 0 || ui.orderSaving ? " disabled" : "") + '>↑</button>' +
        '<button type="button" class="aa-mini-btn" data-action="aa-module-move" data-value="' + esc(module.id) + '" data-dir="down" aria-label="下移模块 ' + esc(module.name || module.id) + '" title="下移"' + (index === total - 1 || ui.orderSaving ? " disabled" : "") + '>↓</button>' +
      '</span>' +
    '</div>';
  }
  function aaFilteredDraftMacros(ui) {
    const draft = ui && ui.draft;
    if (!draft) return [];
    const query = aaStr(ui.macroSearch).trim().toLowerCase();
    const list = [];
    const seen = {};
    aaArr(draft.macroIds).forEach((id) => {
      if (!id || seen[id]) return;
      seen[id] = true;
      const macro = aaMacroById(id);
      if (!macro || !aaIsReadMacro(macro)) return;
      if (query) {
        const hay = [macro.id, macro.actionId, macro.title, macro.description, macro.method, macro.batch, macro.moduleName, macro.licenseTagStatus, aaArr(macro.licenseTags).join(" ")].join(" ").toLowerCase();
        if (hay.indexOf(query) < 0) return;
      }
      list.push(macro);
    });
    return list;
  }
  function aaModuleMacroPageInfo(ui) {
    const list = aaFilteredDraftMacros(ui);
    const pageSize = 8;
    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, aaNum(ui.macroPage, 1)), totalPages);
    ui.macroPage = page;
    const start = total ? (page - 1) * pageSize : 0;
    const end = Math.min(total, page * pageSize);
    return { list, page, totalPages, total, start, end, items: list.slice(start, end) };
  }
  function aaRenderModuleMacroTable(ui, isNew) {
    const info = aaModuleMacroPageInfo(ui);
    let body = "";
    if (!info.total) {
      body = '<tr><td colspan="8" class="aa-table-empty">' + (isNew ? "保存模块后即可移入只读宏；写入宏不进入功能模块。" : (aaStr(ui.macroSearch).trim() ? "没有匹配的模块内宏，调整搜索词后再试。" : "该模块暂无只读宏，点击“移入 / 移出宏”添加。")) + '</td></tr>';
    } else {
      body = info.items.map((macro) => {
        const bound = macro.actionBound !== false;
        return '<tr class="aa-mod-macro-row">' +
          '<td class="aa-check-cell"><input type="checkbox" data-aa-module-check="1" data-value="' + esc(macro.id) + '"' + (ui.macroSelection[macro.id] ? " checked" : "") + ' aria-label="选择宏 ' + esc(macro.id) + '"></td>' +
          '<td><span class="mono">' + esc(aaStr(macro.id)) + '</span></td>' +
          '<td><strong class="aa-dict-name" title="' + esc(aaStr(macro.title) || macro.id) + '">' + esc(aaStr(macro.title) || macro.id) + '</strong></td>' +
          '<td>' + chip(aaStr(macro.batch) || "—", aaBatchKind(macro.batch)) + '</td>' +
          '<td><span class="chips">' + aaStateChip(macro.calibrated === true, macro.review === true) + '</span></td>' +
          '<td><span class="' + (bound ? "aa-bound" : "aa-unbound") + '">' + (bound ? "● 已绑定 · 只读" : "○ 仅宏") + '</span></td>' +
          '<td class="aa-soft">' + esc(String(aaNum(macro.scriptLines, 0))) + ' 行</td>' +
          '<td><button type="button" class="link-btn aa-danger-link" data-action="aa-module-remove-macro" data-value="' + esc(macro.id) + '" aria-label="移出宏 ' + esc(macro.id) + '">移出</button></td>' +
        '</tr>';
      }).join("");
    }
    const range = "显示 " + (info.total ? info.start + 1 : 0) + "–" + info.end + "，共 " + info.total + " 个宏";
    return '<div class="aa-table-scroll" role="region" aria-label="模块内只读宏表格，可横向滚动" tabindex="0">' +
      '<table class="aa-table aa-mod-macro-table">' +
        '<thead><tr><th scope="col" class="aa-check-cell"><span class="aa-visually-hidden">选择</span></th><th scope="col">宏 ID</th><th scope="col">宏名称</th><th scope="col">批次</th><th scope="col">状态</th><th scope="col">动作库绑定</th><th scope="col">脚本</th><th scope="col">操作</th></tr></thead>' +
        '<tbody>' + body + '</tbody>' +
      '</table>' +
    '</div>' +
    '<div class="aa-list-foot"><span class="aa-small">' + esc(range) + '</span>' + (info.totalPages > 1 ? aaBuildPager(info.page, info.totalPages, "aa-module-macro-page") : "") + '</div>';
  }
  function aaRenderModuleEditor(ui, isNew) {
    const draft = ui.draft;
    if (!draft) return '<div class="aa-mod-placeholder"><div class="aa-inline-empty"><div class="aa-inline-empty-title">从左侧选择模块</div><div class="aa-small">修改模块名称、说明、颜色与只读宏归属；也可以新建模块。模块不保存账号或并发配置。</div></div></div>';
    const stats = aaModuleStats({ id: draft.id, macroIds: draft.macroIds });
    const nameTrimmed = aaStr(draft.name).trim();
    const nameInvalid = !nameTrimmed || nameTrimmed.length > 60;
    const canSave = ui.dirty && !ui.saving && !nameInvalid;
    const selectedCount = Object.keys(ui.macroSelection || {}).filter((id) => ui.macroSelection[id]).length;
    const colorOptions = AA_MODULE_COLOR_KEYS.map((key) => '<option value="' + key + '"' + (draft.color === key ? " selected" : "") + '>' + esc(AA_MODULE_COLORS[key].label) + '</option>').join("");
    return '<div class="aa-editor-head">' +
        '<div class="aa-editor-title-wrap">' +
          '<h2 class="aa-editor-title">' + (isNew ? "新建模块" : esc(aaStr(draft.name) || draft.id || "未命名模块")) + '</h2>' +
          '<span id="aa-module-dirty-chip" class="chip amber"' + (ui.dirty ? "" : " hidden") + '>正在编辑 · 未保存</span>' +
          (!isNew && draft.id ? '<span class="chip neutral aa-mono-chip">' + esc(draft.id) + '</span>' : "") +
        '</div>' +
        '<div class="aa-editor-actions">' +
          (!isNew ? '<button type="button" class="aa-text-danger" data-action="aa-module-delete"' + (ui.saving ? " disabled" : "") + '>删除模块</button>' : "") +
          '<button type="button" class="secondary-btn small-btn" data-action="aa-module-cancel"' + (ui.dirty || isNew ? "" : " disabled") + ' title="' + (ui.dirty || isNew ? "放弃未保存的修改" : "没有未保存的修改") + '">取消</button>' +
          '<button type="button" class="primary-btn small-btn" data-action="aa-module-save"' + (canSave ? "" : " disabled") + ' title="' + (canSave ? "保存模块信息与只读宏归属" : (!ui.dirty ? "没有未保存的修改" : nameInvalid ? "请填写 1–60 个字符的模块名称" : "正在保存")) + '">' + (ui.saving ? "正在保存…" : "✓ 保存") + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="aa-form-card">' +
        '<div class="aa-form-grid">' +
          '<label class="aa-field" for="aa-module-name"><span class="aa-field-label">名称</span><input id="aa-module-name" class="aa-input" type="text" maxlength="60" autocomplete="off" value="' + esc(draft.name) + '" placeholder="模块名称（1–60 字符）" aria-describedby="aa-module-name-hint"><span class="aa-field-hint' + (nameInvalid ? " aa-field-bad" : "") + '" id="aa-module-name-hint">' + (nameInvalid ? "名称不能为空，且不超过 60 个字符" : "1–60 个字符") + '</span></label>' +
          '<div class="aa-field"><span class="aa-field-label">模块标识（不可修改）</span><div class="aa-readonly-id"><span class="mono">' + esc(isNew ? "保存后自动生成" : draft.id) + '</span>' + chip("只读", "neutral") + '</div><span class="aa-field-hint">创建后不可修改；用于运行配置与版本快照引用</span></div>' +
          '<label class="aa-field" for="aa-module-color"><span class="aa-field-label">颜色标签</span><span class="aa-color-field"><span class="aa-color-swatch aa-color-' + esc(aaColorDot(draft.color)) + '" aria-hidden="true"></span><select id="aa-module-color" class="aa-select">' + colorOptions + '</select></span><span class="aa-field-hint">仅用于目录展示，不影响运行行为</span></label>' +
        '</div>' +
        '<div class="aa-form-grid aa-form-grid-2">' +
          '<label class="aa-field" for="aa-module-desc"><span class="aa-field-label">说明</span><input id="aa-module-desc" class="aa-input" type="text" maxlength="200" autocomplete="off" placeholder="可选，例如“日常查询”" value="' + esc(draft.description) + '"></label>' +
          '<div class="aa-field"><span class="aa-field-label">展示顺序</span><div class="aa-order-value">' + (isNew ? "保存后追加到末尾" : "第 " + aaNum(draft.order, 0) + " 位") + '</div><span class="aa-field-hint">使用左侧拖拽或 ↑ / ↓ 调整</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="aa-mod-stats-row">' +
        '<div class="chips"><span class="chip blue">宏 ' + stats.macros + '</span><span class="chip green">已校准 ' + stats.calibrated + '</span><span class="chip ' + (stats.review ? "amber" : "neutral") + '">待复核 ' + stats.review + '</span><span class="chip neutral">P2 长尾 ' + stats.p2 + '</span></div>' +
        '<span class="aa-small aa-soft">● 写入宏不进入功能模块</span>' +
      '</div>' +
      (ui.error ? '<div class="aa-inline-error" role="alert">' + esc(ui.error) + '</div>' : "") +
      '<div class="aa-mod-macro-head">' +
        '<div class="aa-mod-macro-title"><span>模块内宏</span><span class="aa-tab-count">' + stats.macros + '</span>' +
          '<button type="button" class="link-btn aa-danger-link" data-action="aa-module-remove-selected"' + (selectedCount && !ui.saving ? "" : " disabled") + ' title="' + (selectedCount ? "移出已勾选的 " + selectedCount + " 个宏（保存后生效）" : "先勾选要移出的宏") + '">移出所选' + (selectedCount ? "（" + selectedCount + "）" : "") + '</button>' +
        '</div>' +
        '<div class="aa-mod-macro-tools">' +
          '<label class="aa-search-box aa-search-sm" for="aa-module-macro-search"><span class="aa-search-icon" aria-hidden="true">⌕</span><input id="aa-module-macro-search" class="aa-input" type="search" placeholder="搜索宏名称、编号或方法" autocomplete="off" spellcheck="false" value="' + esc(ui.macroSearch) + '" aria-label="在模块内搜索只读宏"></label>' +
          '<button type="button" class="secondary-btn small-btn" data-action="aa-open-picker"' + (isNew ? " disabled" : "") + ' title="' + (isNew ? "请先保存模块，再移入只读宏" : "在全部只读宏中移入或移出") + '">＋ 移入 / 移出宏</button>' +
        '</div>' +
      '</div>' +
      (isNew
        ? '<div class="aa-note-box aa-note-muted">保存模块后即可移入只读宏；写入宏不进入功能模块。</div>'
        : '<div class="aa-note-box"><span class="aa-note-info" aria-hidden="true">i</span><span>移入已属其他模块的宏时会先确认，不会静默覆盖；“将从模块 A 移到模块 B”在保存后生效。</span></div>') +
      '<div id="aa-module-macro-wrap">' + aaRenderModuleMacroTable(ui, isNew) + '</div>';
  }
  function aaRenderModulesTab() {
    const assets = aaEnsureState();
    const ui = assets.modulesUi;
    if (!ui.draft && ui.newDraft) {
      // 新建草稿即使模块列表为空也要显示编辑器
    }
    const modules = aaAllModules();
    if (!modules.length && !ui.newDraft) {
      return '<section class="aa-empty-card aa-module-empty" aria-label="功能模块空状态">' +
        '<div class="aa-empty-icon" aria-hidden="true">◫<span>＋</span></div>' +
        '<h2 class="aa-empty-title">还没有功能模块</h2>' +
        '<p class="aa-empty-desc">功能模块只维护只读宏的归属与目录展示；新建模块后即可把只读宏移入。账号分配与每次运行并发仍在运行前配置中设置。</p>' +
        '<div class="aa-empty-actions"><button type="button" class="primary-btn" data-action="aa-module-new">＋ 新建模块</button><button type="button" class="secondary-btn" data-action="aa-tab" data-value="catalog">查看宏目录</button></div>' +
      '</section>';
    }
    const listHtml = modules.length
      ? modules.map((module, index) => aaRenderModuleItem(module, index, modules.length, ui)).join("")
      : '<div class="aa-inline-empty"><div class="aa-small">还没有已保存的模块；保存新建模块后会显示在这里。</div></div>';
    const left = '<aside class="aa-card aa-mod-panel" aria-label="功能模块列表">' +
      '<div class="aa-mod-panel-head"><div><div class="aa-card-title">功能模块 <span class="aa-tab-count">' + modules.length + '</span></div><div class="aa-small aa-soft">拖拽排序，或选中后按 Alt + ↑/↓</div></div><button type="button" class="secondary-btn small-btn" data-action="aa-module-new">＋ 新建模块</button></div>' +
      (ui.orderSaving ? '<div class="aa-small aa-saving" role="status">正在保存排序…</div>' : "") +
      '<div class="aa-mod-list" id="aa-module-list">' + listHtml + '</div>' +
      '<div class="aa-mod-note"><div class="aa-note-box"><span class="aa-note-info" aria-hidden="true">i</span><div><strong>归属与并发分离</strong><div class="aa-small">一个只读宏只属于一个模块。账号分配与每次运行并发仍在运行前配置中设置。</div></div></div>' +
      '<div class="aa-small aa-soft">● 模块标识创建后不可修改</div></div>' +
    '</aside>';
    const right = '<section class="aa-card aa-mod-editor" aria-label="模块编辑">' + aaRenderModuleEditor(ui, !!ui.newDraft) + '</section>';
    return '<div class="aa-modules-layout">' + left + right + '</div>';
  }
  function aaPickerFilteredMacros() {
    const ui = aaEnsureState().modulesUi;
    const query = aaStr(ui.pickerQuery).trim().toLowerCase();
    const draft = ui.draft;
    const draftSet = {};
    aaArr(draft && draft.macroIds).forEach((id) => { draftSet[id] = true; });
    const draftId = draft ? aaStr(draft.id) : "";
    return aaReadMacros().filter((macro) => {
      const cur = aaStr(macro.moduleId);
      if (ui.pickerFilter === "unassigned" && cur && cur !== draftId) return false;
      if (ui.pickerFilter === "this" && !draftSet[macro.id]) return false;
      if (ui.pickerFilter === "other" && !(cur && cur !== draftId)) return false;
      if (query) {
        const hay = [macro.id, macro.actionId, macro.title, macro.description, macro.method, macro.batch, macro.moduleName, cur].join(" ").toLowerCase();
        if (hay.indexOf(query) < 0) return false;
      }
      return true;
    });
  }
  function aaRenderPickerList() {
    const ui = aaEnsureState().modulesUi;
    const list = aaPickerFilteredMacros();
    if (!list.length) return '<div class="aa-inline-empty"><div class="aa-inline-empty-title">没有匹配的只读宏</div><div class="aa-small">调整搜索词或筛选条件后再试；写入宏不参与功能模块。</div></div>';
    return list.map((macro) => {
      const draft = ui.draft || { id: "", macroIds: [] };
      const inDraft = aaArr(draft.macroIds).includes(macro.id);
      const curModule = macro.moduleId ? aaModuleById(macro.moduleId) : null;
      const otherModule = macro.moduleId && macro.moduleId !== draft.id;
      const curChip = macro.moduleId
        ? (macro.moduleId === draft.id ? chip("本模块（已保存）", "blue") : chip("当前：" + (curModule ? curModule.name : macro.moduleId), "amber"))
        : chip("未分配模块", "neutral");
      return '<div class="aa-picker-row' + (inDraft ? " selected" : "") + '">' +
        '<div class="aa-picker-copy"><div class="aa-picker-title"><span class="mono aa-id-cell">' + esc(aaStr(macro.id)) + '</span><strong>' + esc(aaStr(macro.title) || macro.id) + '</strong></div>' +
          '<div class="chips">' + curChip + chip(aaStr(macro.batch) || "—", aaBatchKind(macro.batch)) + aaStateChip(macro.calibrated === true, macro.review === true) + (otherModule ? chip("跨模块移动需确认", "amber") : "") + '</div>' +
          '<div class="aa-small aa-soft">' + esc(aaStr(macro.method) || "—") + ' · 脚本 ' + esc(String(aaNum(macro.scriptLines, 0))) + ' 行</div>' +
        '</div>' +
        (inDraft
          ? '<button type="button" class="secondary-btn small-btn" data-action="aa-picker-remove" data-value="' + esc(macro.id) + '" aria-label="移出宏 ' + esc(macro.id) + '">移出</button>'
          : '<button type="button" class="primary-btn small-btn" data-action="aa-picker-add" data-value="' + esc(macro.id) + '" aria-label="移入宏 ' + esc(macro.id) + '">' + (otherModule ? "移入（需确认）" : "移入") + '</button>') +
      '</div>';
    }).join("");
  }
  function aaRenderPickerModal() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.pickerOpen || !ui.draft) return "";
    const draft = ui.draft;
    const list = aaPickerFilteredMacros();
    const selectedCount = aaArr(draft.macroIds).length;
    return '<div class="modal-backdrop aa-modal" data-aa-modal="1" data-modal="aa-macro-picker" role="dialog" aria-modal="true" aria-labelledby="aa-picker-title">' +
      '<div class="modal-card aa-picker-card">' +
        '<div class="aa-modal-head"><div><div class="aa-modal-kicker">功能模块 · 只读宏归属</div><h2 class="aa-modal-title" id="aa-picker-title">移入 / 移出宏 · ' + esc(aaStr(draft.name) || "未命名模块") + '</h2><div class="aa-small aa-soft">写入宏不参与功能模块；一个只读宏只属于一个模块。已移入项在保存模块后生效。</div></div><button type="button" class="aa-icon-btn" data-action="aa-close-picker" aria-label="关闭移入移出宏">×</button></div>' +
        '<div class="aa-picker-tools">' +
          '<label class="aa-search-box" for="aa-picker-search"><span class="aa-search-icon" aria-hidden="true">⌕</span><input id="aa-picker-search" class="aa-input" type="search" placeholder="搜索宏名称、编号、方法或当前模块" autocomplete="off" spellcheck="false" value="' + esc(ui.pickerQuery) + '" aria-label="搜索可移入的只读宏" data-autofocus></label>' +
          aaSelectHtml("aa-picker-filter", "按归属筛选可移入宏", ui.pickerFilter, [
            { value: "all", label: "全部只读宏" },
            { value: "unassigned", label: "未分配模块" },
            { value: "this", label: "已在本模块（待保存）" },
            { value: "other", label: "在其他模块（需确认）" },
          ]) +
          '<span class="aa-small aa-soft" id="aa-picker-count">匹配 ' + list.length + ' 个</span>' +
        '</div>' +
        '<div class="aa-picker-list" id="aa-picker-list" tabindex="0" aria-label="只读宏列表">' + aaRenderPickerList() + '</div>' +
        '<div class="aa-modal-foot"><span class="aa-small aa-soft">当前待保存模块将包含 ' + selectedCount + ' 个只读宏；点击“完成”返回编辑并保存。</span><button type="button" class="primary-btn small-btn" data-action="aa-close-picker">完成</button></div>' +
      '</div></div>';
  }
  function aaPatchPickerList() {
    const ui = aaEnsureState().modulesUi;
    if (!aaSetHtml("aa-picker-list", aaRenderPickerList())) return false;
    const count = document.getElementById ? document.getElementById("aa-picker-count") : null;
    if (count) count.textContent = "匹配 " + aaPickerFilteredMacros().length + " 个";
    return true;
  }

  /* ---------- 功能模块操作 ---------- */

  function aaDiscardModuleDraft() {
    const ui = aaEnsureState().modulesUi;
    ui.newDraft = false;
    ui.dirty = false;
    ui.error = "";
    ui.confirmedMoves = {};
    ui.macroSelection = {};
    const id = ui.selectedId || (ui.draft && ui.draft.id) || "";
    const mod = aaModuleById(id) || aaAllModules()[0] || null;
    if (mod) {
      ui.selectedId = mod.id;
      ui.original = aaDraftFromModule(mod);
      ui.draft = aaClone(ui.original);
    } else {
      ui.selectedId = "";
      ui.draft = null;
      ui.original = null;
    }
    ui.macroPage = 1;
    ui.macroSearch = "";
  }
  function aaRequestLeave(pending) {
    const ui = aaEnsureState().modulesUi;
    const focus = typeof describeFocus === "function" ? describeFocus(document.activeElement) : null;
    ui.leaveConfirm = Object.assign({ returnFocus: focus }, pending);
    render();
  }
  function aaCancelLeaveConfirm() {
    const ui = aaEnsureState().modulesUi;
    const pending = ui.leaveConfirm;
    ui.leaveConfirm = null;
    state.focusRequest = (pending && pending.returnFocus) || null;
    render();
  }
  function aaAfterDiscardPending(pending) {
    const ui = aaEnsureState().modulesUi;
    if (!pending) { aaDiscardModuleDraft(); render(); return; }
    if (pending.type === "href") { aaDiscardModuleDraft(); if (typeof window !== "undefined" && window.location) window.location.href = pending.href; return; }
    if (pending.type === "tab") { aaDiscardModuleDraft(); aaApplyTab(pending.tab); return; }
    if (pending.type === "module") { aaDiscardModuleDraft(); aaApplySelectModule(pending.id); return; }
    if (pending.type === "new") { aaDiscardModuleDraft(); aaProceedNewModule(); return; }
    if (pending.type === "import") { aaDiscardModuleDraft(); aaOpenWizardNow(); return; }
    if (pending.type === "delete") { aaDiscardModuleDraft(); aaOpenDeleteConfirm(pending.id); return; }
    aaDiscardModuleDraft();
    render();
  }
  function aaConfirmLeaveConfirm() {
    const ui = aaEnsureState().modulesUi;
    const pending = ui.leaveConfirm;
    ui.leaveConfirm = null;
    aaAfterDiscardPending(pending);
  }
  function aaApplySelectModule(id) {
    const ui = aaEnsureState().modulesUi;
    const module = aaModuleById(id);
    if (!module) return;
    ui.newDraft = false;
    ui.selectedId = id;
    ui.original = aaDraftFromModule(module);
    ui.draft = aaClone(ui.original);
    ui.dirty = false;
    ui.error = "";
    ui.confirmedMoves = {};
    ui.macroSelection = {};
    ui.macroPage = 1;
    ui.macroSearch = "";
    state.focusRequest = aaSafeIdSelector("aa-select-module", id);
    render();
  }
  function aaSelectModule(id) {
    const ui = aaEnsureState().modulesUi;
    if (!aaModuleById(id)) return;
    if (!ui.newDraft && ui.draft && ui.draft.id === id) return;
    if (ui.dirty) { aaRequestLeave({ type: "module", id }); return; }
    aaApplySelectModule(id);
  }
  function aaProceedNewModule() {
    const ui = aaEnsureState().modulesUi;
    ui.newDraft = true;
    ui.selectedId = "";
    ui.draft = { id: "", name: "", description: "", color: "blue", order: 0, macroIds: [] };
    ui.original = null;
    ui.dirty = false;
    ui.error = "";
    ui.confirmedMoves = {};
    ui.macroSelection = {};
    ui.macroPage = 1;
    ui.macroSearch = "";
    state.focusRequest = "#aa-module-name";
    render();
  }
  function aaStartNewModule() {
    const ui = aaEnsureState().modulesUi;
    if (ui.dirty) { aaRequestLeave({ type: "new" }); return; }
    aaProceedNewModule();
  }
  function aaCancelModuleEdit() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.dirty && !ui.newDraft) return;
    aaDiscardModuleDraft();
    state.focusRequest = ui.draft ? "#aa-module-name" : "[data-action='aa-module-new']";
    render();
  }
  function aaRemoveMacroFromDraft(id) {
    const ui = aaEnsureState().modulesUi;
    if (!id || !ui.draft || ui.saving) return;
    ui.draft.macroIds = aaArr(ui.draft.macroIds).filter((item) => item !== id);
    delete ui.macroSelection[id];
    delete ui.confirmedMoves[id];
    aaSyncModuleDirty();
    const info = aaModuleMacroPageInfo(ui);
    aaSetHtml("aa-module-macro-wrap", aaRenderModuleMacroTable(ui, !!ui.newDraft));
    if (typeof render === "function") render();
  }
  function aaToggleModuleMacroSelection(id, checked) {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft || !id) return;
    if (checked) ui.macroSelection[id] = true; else delete ui.macroSelection[id];
  }
  function aaRemoveSelectedMacros() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft || ui.saving) return;
    const selected = Object.keys(ui.macroSelection || {}).filter((id) => ui.macroSelection[id]);
    if (!selected.length) return;
    const set = {}; selected.forEach((id) => { set[id] = true; });
    ui.draft.macroIds = aaArr(ui.draft.macroIds).filter((id) => !set[id]);
    selected.forEach((id) => { delete ui.confirmedMoves[id]; });
    ui.macroSelection = {};
    aaSyncModuleDirty();
    render();
  }
  function aaOpenPicker() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft || ui.newDraft || ui.saving) return;
    ui.pickerOpen = true;
    ui.pickerQuery = "";
    ui.pickerFilter = "all";
    ui.returnFocus = typeof describeFocus === "function" ? describeFocus(document.activeElement) : null;
    state.focusRequest = "#aa-picker-search";
    render();
  }
  function aaClosePicker() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.pickerOpen) return;
    ui.pickerOpen = false;
    state.focusRequest = ui.returnFocus || "[data-action='aa-open-picker']";
    render();
  }
  function aaPickerAddMacro(id) {
    const ui = aaEnsureState().modulesUi;
    if (!id || !ui.draft || ui.newDraft || ui.saving) return;
    const macro = aaMacroById(id);
    if (!macro || !aaIsReadMacro(macro)) return;
    if (aaArr(ui.draft.macroIds).includes(id)) return;
    const currentModuleId = aaStr(macro.moduleId);
    if (currentModuleId && currentModuleId !== aaStr(ui.draft.id)) {
      ui.moveConfirm = { macroId: id, fromId: currentModuleId, toId: ui.draft.id, after: "pick", returnFocus: typeof describeFocus === "function" ? describeFocus(document.activeElement) : null };
      ui.pickerOpen = false;
      render();
      return;
    }
    ui.draft.macroIds.push(id);
    aaSyncModuleDirty();
    state.focusRequest = "#aa-picker-search";
    render();
  }
  function aaPickerRemoveMacro(id) {
    const ui = aaEnsureState().modulesUi;
    if (!id || !ui.draft || ui.saving) return;
    ui.draft.macroIds = aaArr(ui.draft.macroIds).filter((item) => item !== id);
    delete ui.macroSelection[id];
    delete ui.confirmedMoves[id];
    aaSyncModuleDirty();
    state.focusRequest = "#aa-picker-search";
    render();
  }
  function aaConfirmMove() {
    const ui = aaEnsureState().modulesUi;
    const mc = ui.moveConfirm;
    if (!mc || !ui.draft || ui.saving) return;
    ui.moveConfirm = null;
    ui.confirmedMoves[mc.macroId] = true;
    if (!aaArr(ui.draft.macroIds).includes(mc.macroId)) ui.draft.macroIds.push(mc.macroId);
    aaSyncModuleDirty();
    if (mc.after === "save") { aaSaveModule(); return; }
    ui.pickerOpen = true;
    state.focusRequest = "#aa-picker-search";
    render();
  }
  function aaCancelMove() {
    const ui = aaEnsureState().modulesUi;
    const mc = ui.moveConfirm;
    if (!mc) return;
    ui.moveConfirm = null;
    if (mc.after === "pick") {
      ui.pickerOpen = true;
      state.focusRequest = "#aa-picker-search";
    } else {
      state.focusRequest = mc.returnFocus || null;
    }
    render();
  }
  function aaLocallyUpsertModule(module) {
    const o = aaOverview();
    if (!o || !module || !module.id) return;
    const prev = aaArr(o.modules).find((m) => m.id === module.id) || {};
    const next = Object.assign({}, prev, module);
    const modules = aaArr(o.modules).filter((m) => m.id !== module.id);
    modules.push(next);
    modules.sort((a, b) => aaNum(a.order, 0) - aaNum(b.order, 0));
    o.modules = modules;
  }
  async function aaSaveModule() {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft || ui.saving) return;
    const draft = ui.draft;
    const trimmed = aaStr(draft.name).trim();
    ui.error = "";
    if (!trimmed) { ui.error = "模块名称不能为空（1–60 个字符）"; render(); return; }
    if (trimmed.length > 60) { ui.error = "模块名称不能超过 60 个字符"; render(); return; }
    if (!ui.newDraft && draft.id) {
      const cross = aaArr(draft.macroIds).filter((id) => {
        const macro = aaMacroById(id);
        return macro && macro.moduleId && macro.moduleId !== draft.id && !ui.confirmedMoves[id];
      });
      if (cross.length) {
        const macro = aaMacroById(cross[0]);
        ui.moveConfirm = { macroId: cross[0], fromId: macro ? macro.moduleId : "", toId: draft.id, after: "save", returnFocus: typeof describeFocus === "function" ? describeFocus(document.activeElement) : null };
        render();
        return;
      }
    }
    const color = AA_MODULE_COLORS[draft.color] ? draft.color : "blue";
    ui.saving = true;
    render();
    try {
      let result = null;
      if (ui.newDraft) {
        result = await aaApi("/api/action-assets/modules", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: trimmed, description: aaStr(draft.description).trim(), color }) });
        const createdId = result && result.module && result.module.id ? result.module.id : "";
        ui.saving = false;
        ui.newDraft = false;
        ui.dirty = false;
        if (createdId) {
          ui.selectedId = createdId;
          if (result && result.module) aaLocallyUpsertModule(Object.assign({ order: aaAllModules().length + 1, macroIds: [], calibratedCount: 0, reviewCount: 0 }, result.module));
        }
        await aaReloadAfterAssetChange({ forceDraft: true, catalog: true, render: false });
        showToast("已新建模块", "ok");
        state.focusRequest = "#aa-module-name";
        render();
        return;
      }
      const payload = { name: trimmed, description: aaStr(draft.description).trim(), color };
      const originalMacroIds = aaArr(ui.original && ui.original.macroIds);
      const macroChanged = JSON.stringify(aaArr(draft.macroIds)) !== JSON.stringify(originalMacroIds);
      if (macroChanged) {
        payload.macroIds = aaArr(draft.macroIds).slice();
        const crossAll = draft.macroIds.filter((id) => { const macro = aaMacroById(id); return macro && macro.moduleId && macro.moduleId !== draft.id; });
        if (crossAll.length && crossAll.every((id) => ui.confirmedMoves[id])) payload.confirmMoves = true;
      }
      const moduleId = draft.id;
      result = await aaApi("/api/action-assets/modules/" + encodeURIComponent(moduleId), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      ui.saving = false;
      ui.dirty = false;
      ui.error = "";
      ui.confirmedMoves = {};
      ui.macroSelection = {};
      if (result && result.module) aaLocallyUpsertModule(Object.assign({}, result.module, { id: moduleId }));
      await aaReloadAfterAssetChange({ forceDraft: true, catalog: true, render: false });
      showToast("模块已保存", "ok");
      state.focusRequest = "#aa-module-name";
      render();
    } catch (error) {
      ui.saving = false;
      if (error && error.code === "MACRO_MOVE_CONFIRMATION_REQUIRED" && ui.draft) {
        const cross = aaArr(ui.draft.macroIds).filter((id) => { const macro = aaMacroById(id); return macro && macro.moduleId && macro.moduleId !== ui.draft.id && !ui.confirmedMoves[id]; });
        const firstId = cross[0] || aaArr(ui.draft.macroIds).find((id) => { const macro = aaMacroById(id); return macro && macro.moduleId && macro.moduleId !== ui.draft.id; });
        if (firstId) {
          const macro = aaMacroById(firstId);
          ui.moveConfirm = { macroId: firstId, fromId: macro ? macro.moduleId : "", toId: ui.draft.id, after: "save", returnFocus: typeof describeFocus === "function" ? describeFocus(document.activeElement) : null };
          render();
          return;
        }
      }
      if (error && error.code === "MODULE_HAS_MACROS") {
        const info = aaModuleStats(ui.original || { id: ui.draft.id });
        ui.error = "模块仍有 " + info.macros + " 个只读宏，请先移出并保存后再删除；" + aaErrorText(error, "module");
      } else ui.error = aaErrorText(error, "module");
      render();
    }
  }
  async function aaApplyModuleOrder(ids, focusId) {
    const ui = aaEnsureState().modulesUi;
    if (ui.orderSaving) return;
    if (!Array.isArray(ids) || !ids.length) return;
    const known = aaAllModules().map((m) => m.id);
    if (ids.length !== known.length || known.some((id) => !ids.includes(id))) return;
    ui.orderSaving = true;
    render();
    try {
      const result = await aaApi("/api/action-assets/modules/order", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ moduleIds: ids.slice() }) });
      const o = aaOverview();
      if (o) {
        if (result && Array.isArray(result.modules)) o.modules = result.modules;
        else {
          const map = {}; aaArr(o.modules).forEach((m) => { map[m.id] = m; });
          o.modules = ids.map((id, index) => Object.assign({}, map[id] || { id }, { order: index + 1 }));
        }
      }
      ui.orderSaving = false;
      aaSyncModulesDraftFromOverview(false);
      showToast("已更新模块顺序", "ok");
      state.focusRequest = focusId ? aaSafeIdSelector("aa-select-module", focusId) : null;
      render();
    } catch (error) {
      ui.orderSaving = false;
      ui.error = aaErrorText(error, "order");
      showToast(ui.error, "error");
      render();
    }
  }
  function aaReorderModule(id, dir) {
    const ui = aaEnsureState().modulesUi;
    if (ui.orderSaving) return;
    const modules = aaAllModules();
    const index = modules.findIndex((m) => m.id === id);
    if (index < 0) return;
    const target = index + (dir === "up" ? -1 : 1);
    if (target < 0 || target >= modules.length) return;
    const ids = modules.map((m) => m.id);
    const temp = ids[index]; ids[index] = ids[target]; ids[target] = temp;
    aaApplyModuleOrder(ids, id);
  }
  function aaOpenDeleteConfirm(id) {
    const ui = aaEnsureState().modulesUi;
    const mod = aaModuleById(id);
    if (!mod) return;
    const refs = aaReadMacros().filter((m) => m.moduleId === id).length || aaModuleStats(mod).macros;
    ui.deleteConfirm = { id, name: mod.name || id, refs, error: "", busy: false };
    state.focusRequest = "[data-action='aa-close-delete']";
    render();
  }
  function aaAskDeleteModule() {
    const ui = aaEnsureState().modulesUi;
    const draft = ui.draft;
    if (!draft || ui.newDraft || !draft.id || ui.saving) return;
    if (ui.dirty) { aaRequestLeave({ type: "delete", id: draft.id }); return; }
    aaOpenDeleteConfirm(draft.id);
  }
  function aaCloseDeleteConfirm() {
    const ui = aaEnsureState().modulesUi;
    const dc = ui.deleteConfirm;
    if (!dc || dc.busy) return;
    ui.deleteConfirm = null;
    state.focusRequest = "[data-action='aa-module-delete']";
    render();
  }
  async function aaConfirmDeleteModule() {
    const ui = aaEnsureState().modulesUi;
    const dc = ui.deleteConfirm;
    if (!dc || dc.busy || dc.refs > 0) return;
    dc.busy = true;
    dc.error = "";
    render();
    try {
      await aaApi("/api/action-assets/modules/" + encodeURIComponent(dc.id), { method: "DELETE" });
      ui.deleteConfirm = null;
      if (ui.selectedId === dc.id) ui.selectedId = "";
      ui.dirty = false;
      ui.newDraft = false;
      await aaReloadAfterAssetChange({ forceDraft: true, catalog: true, render: false });
      showToast("已删除模块 " + dc.name, "ok");
      state.focusRequest = "#aa-module-name";
      render();
    } catch (error) {
      dc.busy = false;
      if (error && error.code === "MODULE_HAS_MACROS") {
        const refs = aaReadMacros().filter((m) => m.moduleId === dc.id).length;
        if (refs) dc.refs = refs;
        else {
          const match = /(\d+)/.exec(aaStr(error.message));
          dc.refs = match ? Math.max(1, Number(match[1])) : 1;
        }
      }
      dc.error = aaErrorText(error, "delete");
      render();
    }
  }

  /* ---------- 导入与版本 / 回滚 ---------- */

  function aaImportCountsChips(counts) {
    const c = counts || {};
    const parts = [
      "动作字典 " + aaNum(c.actions, 0),
      "宏 " + aaNum(c.macros, 0) + "（只读 " + aaNum(c.readonlyMacros, 0) + " / 写入 " + aaNum(c.writeMacros, 0) + "）",
      "模块 " + aaNum(c.modules, 0),
      "场景 " + aaNum(c.scenarios, 0),
    ];
    return '<div class="chips aa-count-chips">' + parts.map((text) => '<span class="chip neutral">' + esc(text) + '</span>').join("") + '</div>';
  }
  function aaVersionCountsText(counts) {
    const c = counts || {};
    return "动作 " + aaNum(c.actions, 0) + " · 宏 " + aaNum(c.macros, 0) + " · 模块 " + aaNum(c.modules, 0) + " · 场景 " + aaNum(c.scenarios, 0);
  }
  function aaRenderImportSuccessBanner(last) {
    if (!last || !last.version) return "";
    const version = last.version || {};
    const counts = last.counts || version.counts || {};
    const undoable = !!(version.id && (last.undoTargetVersionId || version.undoTargetVersionId));
    return '<section class="aa-success-banner" role="status">' +
      '<span class="aa-success-check" aria-hidden="true">✓</span>' +
      '<div class="aa-success-copy">' +
        '<div class="aa-success-title">导入完成 · 当前版本 ' + esc(version.id || "—") + '</div>' +
        '<div class="aa-small aa-soft">' + esc((version.packName || version.label || "动作数据包") + (version.packVersion ? " v" + version.packVersion : "") + " 已" + (last.mode === "merge" ? "合并更新" : "按包完全还原") + " · " + aaFormatDateTime(last.importedAt || version.createdAt) + " · 事务提交成功") + '</div>' +
        aaImportCountsChips(counts) +
      '</div>' +
      '<div class="aa-success-actions">' +
        '<button type="button" class="secondary-btn small-btn" data-action="aa-success-goto" data-value="catalog">查看宏目录</button>' +
        '<button type="button" class="secondary-btn small-btn" data-action="aa-success-goto" data-value="modules">查看功能模块</button>' +
        '<button type="button" class="secondary-btn small-btn" data-action="aa-success-goto" data-value="history">查看变更记录</button>' +
        '<button type="button" class="danger-btn small-btn" data-action="aa-undo-import"' + (undoable ? "" : " disabled") + ' title="' + (undoable ? "撤销本次导入，恢复导入前版本" : "当前版本没有可撤销的导入") + '">撤销本次导入</button>' +
      '</div>' +
    '</section>';
  }
  function aaRenderVersionRow(version, currentId, restoreBusy, blocked) {
    const isCurrent = !!version.isCurrent || version.id === currentId;
    const undoTarget = version.isUndoTarget === true;
    const pack = version.packName ? version.packName + (version.packVersion ? " v" + version.packVersion : "") : "";
    const metaParts = [];
    metaParts.push(AA_KIND_LABELS[version.kind] || version.kind || "版本");
    if (version.kind !== "builtin") {
      if (pack) metaParts.push(pack);
      if (version.mode && AA_MODE_LABELS[version.mode]) metaParts.push(AA_MODE_LABELS[version.mode]);
    }
    metaParts.push(aaVersionCountsText(version.counts || {}));
    metaParts.push(aaFormatDateTime(version.createdAt));
    const disabled = isCurrent || restoreBusy || blocked;
    const title = isCurrent ? "当前生效版本" : blocked ? "请先停止当前运行，再恢复版本" : "恢复此版本（生成新的回滚版本，保留全部历史）";
    return '<div class="aa-version-row' + (isCurrent ? " current" : "") + '">' +
      '<span class="aa-version-mark' + (isCurrent ? " current" : undoTarget ? " amber" : "") + '" aria-hidden="true">' + (isCurrent ? "✓" : "●") + '</span>' +
      '<div class="aa-version-copy">' +
        '<div class="aa-version-line"><span class="mono aa-version-id">' + esc(aaStr(version.id)) + '</span>' +
          (isCurrent ? chip("当前生效", "green") : "") +
          (undoTarget ? chip("导入前快照", "amber") : "") +
          (!isCurrent && !undoTarget ? chip("历史版本", "neutral") : "") +
        '</div>' +
        '<div class="aa-version-label">' + esc(aaStr(version.label) || aaStr(version.id)) + '</div>' +
        '<div class="aa-version-meta">' + esc(metaParts.join(" · ")) + '</div>' +
      '</div>' +
      '<button type="button" class="secondary-btn small-btn aa-version-restore" data-action="aa-ask-restore" data-value="' + esc(aaStr(version.id)) + '"' + (disabled ? " disabled" : "") + ' title="' + esc(title) + '">' + (isCurrent ? "当前版本" : "恢复此版本") + '</button>' +
    '</div>';
  }
  function aaRenderVersionsTab(overview) {
    const assets = aaEnsureState();
    const versions = aaArr(overview && overview.versions).slice().sort((a, b) => Date.parse(b && b.createdAt || 0) - Date.parse(a && a.createdAt || 0));
    const current = (overview && overview.currentVersion) || versions.find((v) => v && v.isCurrent) || null;
    const currentId = current && current.id ? current.id : "";
    const restore = assets.restoreConfirm;
    const restoreBusy = !!(restore && restore.busy);
    const blocked = aaImportBlocked();
    const undoId = current && current.undoTargetVersionId ? current.undoTargetVersionId : "";
    const undoDisabled = !undoId || restoreBusy || blocked;
    const undoTitle = !undoId ? "当前版本没有可撤销的导入操作" : blocked ? "请先停止当前运行，再撤销导入" : "撤销本次导入，恢复导入前快照 " + undoId;
    const historyRows = versions.length
      ? versions.map((version) => aaRenderVersionRow(version, currentId, restoreBusy, blocked)).join("")
      : '<div class="aa-inline-empty"><div class="aa-inline-empty-title">还没有版本记录</div><div class="aa-small">导入脱敏数据包后会自动生成可回溯的版本记录；每次成功导入前自动保存快照。</div></div>';
    const currentCard = current
      ? '<div class="aa-card-head"><div class="aa-card-title">当前生效版本</div>' + chip("已同步", "green") + '</div>' +
        '<div class="mono aa-current-version-id">' + esc(aaStr(current.id)) + '</div>' +
        '<div class="aa-current-pack"><span class="chip blue">ZIP</span><div><strong>' + esc(aaStr(current.packName || current.label) || "动作资产版本") + '</strong><div class="aa-small aa-soft">' + esc((current.packVersion ? "v" + current.packVersion + " · " : "") + (AA_MODE_LABELS[current.mode] || (current.kind === "builtin" ? "内置初始版本" : current.kind || "版本")) + " · " + aaFormatDateTime(current.createdAt)) + '</div></div></div>' +
        '<div class="aa-current-stats">' +
          '<div class="aa-current-stat"><span>动作字典</span><strong>' + esc(String(aaNum(current.counts && current.counts.actions, 0))) + '</strong></div>' +
          '<div class="aa-current-stat"><span>宏脚本</span><strong>' + esc(String(aaNum(current.counts && current.counts.macros, 0))) + '</strong></div>' +
          '<div class="aa-current-stat"><span>功能模块</span><strong>' + esc(String(aaNum(current.counts && current.counts.modules, 0))) + '</strong></div>' +
          '<div class="aa-current-stat"><span>场景宏集合</span><strong>' + esc(String(aaNum(current.counts && current.counts.scenarios, 0))) + '</strong></div>' +
        '</div>' +
        '<div class="aa-small aa-soft">写入宏仍仅用于本机隔离实验室；模板、策略与预设沿用本机配置。未覆盖账号、登录、目标地址与模型 Key。</div>'
      : '<div class="aa-card-head"><div class="aa-card-title">当前生效版本</div>' + chip("未建立", "neutral") + '</div>' +
        '<div class="aa-inline-empty"><div class="aa-inline-empty-title">尚未建立动作资产版本</div><div class="aa-small">导入脱敏数据包后会生成第一个可回滚版本。</div><button type="button" class="primary-btn small-btn" data-action="aa-open-import"' + (blocked ? " disabled" : "") + ' title="' + esc(blocked ? aaImportBlockedReason() : "选择 .zip 数据包并导入") + '">↑ 导入脱敏数据包</button></div>';
    const importEntry = '<section class="aa-card aa-import-entry">' +
      '<div><div class="aa-card-title">导入脱敏数据包</div><div class="aa-small aa-soft">按包完全还原（默认）或合并更新；应用在事务内切换 active 版本，失败不写入半套数据，导入前自动保存快照。</div></div>' +
      '<button type="button" class="primary-btn small-btn" data-action="aa-open-import"' + (blocked ? ' disabled aria-disabled="true"' : "") + ' title="' + esc(blocked ? aaImportBlockedReason() : "打开四步导入向导，选择 .zip 数据包") + '">↑ 选择数据包并导入</button>' +
    '</section>';
    return (assets.lastImport ? aaRenderImportSuccessBanner(assets.lastImport) : "") +
      importEntry +
      aaRunningBanner() +
      '<div class="aa-versions-layout">' +
        '<section class="aa-card aa-version-history" aria-label="版本历史">' +
          '<div class="aa-card-head"><div class="aa-card-title">版本历史 <span class="aa-tab-count">' + versions.length + '</span></div><div class="aa-version-head-right"><span class="aa-small aa-soft">保留最近 20 个版本</span><button type="button" class="link-btn" data-action="aa-focus-history">查看变更记录 ›</button></div></div>' +
          '<div class="aa-version-list">' + historyRows + '</div>' +
          '<div class="aa-version-foot"><span class="aa-small aa-soft">● 历史运行日志不受影响；恢复版本会生成一条新的版本记录，不覆盖现有历史。</span></div>' +
        '</section>' +
        '<div class="aa-versions-side">' +
          '<section class="aa-card aa-version-current" aria-label="当前生效版本">' + currentCard + '</section>' +
          '<section class="aa-card aa-version-undo" aria-label="回滚与撤销">' +
            '<div class="aa-card-head"><div class="aa-card-title">回滚与撤销</div>' + chip(undoId ? "可回滚" : "不可回滚", undoId ? "green" : "neutral") + '</div>' +
            '<div class="aa-small aa-soft">' + (undoId ? '撤销将恢复到导入前自动快照 <span class="mono">' + esc(undoId) + '</span>。当前版本会保留在历史中，可再次恢复。' : '当前版本没有可撤销的导入操作；可在左侧恢复任意历史版本。') + '</div>' +
            '<button type="button" class="danger-btn aa-undo-btn" data-action="aa-undo-import"' + (undoDisabled ? " disabled" : "") + ' title="' + esc(undoTitle) + '">' + (restoreBusy ? "正在恢复…" : "撤销本次导入，恢复上一版本") + '</button>' +
            '<div class="aa-small aa-soft">恢复版本会生成一条新的回滚版本记录，不覆盖现有历史。存在运行中任务时不能恢复或撤销。</div>' +
          '</section>' +
        '</div>' +
      '</div>';
  }

  function aaFindVersion(id) {
    const o = aaOverview();
    const versions = aaArr(o && o.versions);
    const found = versions.find((v) => v && v.id === id);
    if (found) return found;
    const last = aaEnsureState().lastImport;
    if (last && last.version && last.version.id === id) return last.version;
    return { id, label: id, kind: "rollback" };
  }
  function aaAskRestore(versionId, options) {
    const opts = options || {};
    const assets = aaEnsureState();
    if (assets.restoreConfirm && assets.restoreConfirm.busy) return;
    if (!versionId) return;
    const current = aaCurrentVersion();
    if (current && current.id === versionId && !opts.undo) { showToast("该版本已是当前生效版本", "error"); return; }
    const version = aaFindVersion(versionId);
    assets.restoreConfirm = {
      versionId,
      undo: opts.undo === true,
      busy: false,
      error: "",
      targetLabel: aaStr(version.label) || versionId,
      targetKind: aaStr(version.kind) || "rollback",
      fromId: current && current.id ? current.id : "",
      returnFocus: typeof describeFocus === "function" ? describeFocus(document.activeElement) : null,
    };
    if (assets.wizard) assets.wizard = null;
    state.focusRequest = "[data-action='aa-cancel-restore']";
    render();
    try {
      const promise = aaLoadRuns();
      if (promise && typeof promise.then === "function") promise.then(() => { if (state.assets.restoreConfirm && state.assets.restoreConfirm.versionId === versionId) render(); });
    } catch (error) { /* keep current state */ }
  }
  function aaAskUndoImport() {
    const assets = aaEnsureState();
    const current = aaCurrentVersion();
    const last = assets.lastImport;
    const target = (current && current.undoTargetVersionId) || (last && last.undoTargetVersionId) || "";
    if (!target) { showToast("当前版本没有可撤销的导入", "error"); return; }
    aaAskRestore(target, { undo: true });
  }
  function aaCloseRestore() {
    const assets = aaEnsureState();
    const rc = assets.restoreConfirm;
    if (!rc || rc.busy) return;
    assets.restoreConfirm = null;
    state.focusRequest = rc.returnFocus || "#aa-version-history-title";
    render();
  }
  async function aaConfirmRestore() {
    const assets = aaEnsureState();
    const rc = assets.restoreConfirm;
    if (!rc || rc.busy) return;
    if (aaImportBlocked()) { rc.error = "当前有运行中的任务，请先停止运行后再恢复版本；当前版本未改变。"; render(); return; }
    rc.busy = true;
    rc.error = "";
    render();
    try {
      const result = await aaApi("/api/action-assets/versions/" + encodeURIComponent(rc.versionId) + "/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      assets.restoreConfirm = null;
      assets.lastImport = null;
      await aaReloadAfterAssetChange({ forceDraft: true, catalog: true, render: false });
      const newVersion = result && result.version && result.version.id ? result.version.id : rc.versionId;
      showToast(rc.undo ? ("已撤销本次导入，恢复至 " + rc.versionId) : ("已恢复版本，当前版本 " + newVersion), "ok");
      state.focusRequest = "#aa-version-history-title";
      render();
    } catch (error) {
      rc.busy = false;
      if (error && error.code === "VERSION_ALREADY_CURRENT") {
        assets.restoreConfirm = null;
        showToast("该版本已是当前生效版本", "error");
        await aaReloadAfterAssetChange({ forceDraft: true, catalog: true, render: false });
        state.focusRequest = "#aa-version-history-title";
        render();
        return;
      }
      rc.error = aaErrorText(error, "restore");
      if (error && error.code === "RUNNING_TASKS_ACTIVE") aaLoadRuns();
      render();
    }
  }
  function aaSuccessGoto(tab) {
    const assets = aaEnsureState();
    if (assets.wizard) assets.wizard = null;
    if (tab === "history") {
      assets.tab = "versions";
      state.focusRequest = "#aa-version-history-title";
      render();
      return;
    }
    if (tab === "catalog" || tab === "modules") {
      assets.tab = tab;
      if (tab === "modules") aaSyncModulesDraftFromOverview(false);
      state.focusRequest = aaSafeIdSelector("aa-tab", tab);
      render();
      return;
    }
    render();
  }
  function aaFocusHistory() {
    state.assets.tab = "versions";
    state.focusRequest = "#aa-version-history-title";
    render();
  }
  function aaExportDisabled() {
    showToast("导出当前配置将在后续版本提供；当前可先查看版本历史与快照信息", "ok");
  }

  /* ---------- 导入向导：状态与渲染 ---------- */

  function aaWizardNewState() {
    return {
      step: 1, phase: "choose",
      file: null, fileName: "", fileSize: 0, fileError: "",
      desensitized: false, validating: false,
      upload: null, error: "",
      mode: "replace_all", preview: null, previewLoading: false, previewError: "", previewExpired: false, previewRequestId: 0,
      removeConfirmed: false,
      diffTab: "overview", diffQuery: "", diffPage: 1, expandedMacroId: "",
      validateErrorIndex: -1,
      applying: false, applyError: "", applyFatal: false,
      result: null,
      returnFocus: null,
    };
  }
  function aaOpenWizardNow() {
    const assets = aaEnsureState();
    const wizard = aaWizardNewState();
    wizard.returnFocus = typeof describeFocus === "function" ? describeFocus(document.activeElement) : null;
    assets.wizard = wizard;
    state.focusRequest = "[data-action='aa-choose-file']";
    render();
  }
  function aaOpenWizard() {
    const assets = aaEnsureState();
    if (aaImportBlocked()) {
      showToast("请先停止当前运行，再导入数据包", "error");
      render();
      return;
    }
    if (assets.modulesUi && assets.modulesUi.dirty) {
      aaRequestLeave({ type: "import" });
      return;
    }
    aaOpenWizardNow();
  }
  function aaCloseWizard(force) {
    const assets = aaEnsureState();
    const wizard = assets.wizard;
    if (!wizard) return;
    if (wizard.applying && !force) return;
    wizard.previewRequestId += 1;
    assets.wizard = null;
    state.focusRequest = wizard.returnFocus || "[data-action='aa-open-import']";
    render();
  }
  function aaRestartWizard() {
    const assets = aaEnsureState();
    const w = assets.wizard;
    if (!w || w.applying) return;
    const fresh = aaWizardNewState();
    fresh.returnFocus = w.returnFocus;
    assets.wizard = fresh;
    state.focusRequest = "[data-action='aa-choose-file']";
    render();
  }
  function aaWizardBack() {
    const w = aaEnsureState().wizard;
    if (!w || w.applying) return;
    if (w.step === 2 && (w.phase === "validate-result" || w.phase === "validate-error")) {
      w.step = 1; w.phase = "choose"; w.upload = null; w.error = ""; w.validating = false; w.validateErrorIndex = -1;
    } else if (w.step === 3) {
      w.step = 2; w.phase = "validate-result"; w.previewRequestId += 1; w.previewLoading = false; w.previewError = ""; w.previewExpired = false; w.preview = null; w.applyError = ""; w.applyFatal = false;
    } else if (w.step === 4 && w.phase === "confirm") {
      w.step = 3; w.phase = "preview"; w.applyError = ""; w.applyFatal = false;
    } else return;
    state.focusRequest = "#aa-wizard-step-title";
    render();
  }
  function aaAcceptFile(file) {
    const assets = aaEnsureState();
    const w = assets.wizard;
    if (!w || w.applying) return false;
    if (w.phase !== "choose" && w.step !== 1) return false;
    w.fileError = "";
    w.error = "";
    if (!file) { w.fileError = "请选择 .zip 数据包。"; render(); return false; }
    const name = aaStr(file.name);
    const resetFile = () => { w.file = null; w.fileName = ""; w.fileSize = 0; w.upload = null; w.preview = null; w.desensitized = false; };
    if (!/\.zip$/i.test(name)) {
      resetFile();
      w.fileError = "仅支持 .zip 数据包，请重新选择。";
      render();
      return false;
    }
    const limit = aaNum(aaOverview() && aaOverview().limits && aaOverview().limits.uploadMaxBytes, AA_MAX_UPLOAD_BYTES);
    const maxLabel = aaFormatBytes(limit > AA_MAX_UPLOAD_BYTES ? AA_MAX_UPLOAD_BYTES : limit);
    if (aaNum(file.size, 0) > limit || aaNum(file.size, 0) > AA_MAX_UPLOAD_BYTES) {
      resetFile();
      w.fileError = "文件超过 " + maxLabel + " 上限，请压缩后重新选择。";
      render();
      return false;
    }
    if (aaNum(file.size, 0) <= 0) {
      resetFile();
      w.fileError = "数据包为空文件，请重新选择。";
      render();
      return false;
    }
    w.file = file;
    w.fileName = name;
    w.fileSize = aaNum(file.size, 0);
    w.desensitized = false;
    w.upload = null;
    w.preview = null;
    w.previewError = "";
    w.phase = "choose";
    w.step = 1;
    state.focusRequest = "#aa-desensitized";
    render();
    return true;
  }
  async function aaValidateWizard() {
    const assets = aaEnsureState();
    const w = assets.wizard;
    if (!w || w.validating || w.applying) return;
    if (!w.file) { w.fileError = "请先选择 .zip 数据包"; render(); return; }
    if (!w.desensitized) { w.error = "请先勾选“我已确认该数据包已完成脱敏”，再校验数据包"; render(); return; }
    w.validating = true;
    w.error = "";
    w.upload = null;
    w.step = 2;
    w.phase = "validating";
    w.validateErrorIndex = -1;
    state.focusRequest = "#aa-wizard-step-title";
    render();
    try {
      const doFetch = (typeof window !== "undefined" && window.fetch) || (typeof fetch !== "undefined" ? fetch : null);
      if (!doFetch) throw new Error("当前环境不支持上传数据包");
      const response = await doFetch("/api/action-assets/import/validate", {
        method: "POST",
        headers: { "Content-Type": "application/zip", "X-Filename": encodeURIComponent(w.fileName || aaStr(w.file && w.file.name)) },
        body: w.file,
      });
      let data = null;
      try { data = await response.json(); } catch (error) { data = null; }
      if (!response.ok) {
        const payload = data && data.error ? data.error : {};
        const err = new Error(payload.message || ("校验请求失败（" + response.status + "）"));
        err.code = payload.code || "";
        err.status = response.status;
        throw err;
      }
      if (!data || typeof data !== "object") throw new Error("校验响应格式不正确，请重试");
      if (state.assets.wizard !== w) return;
      w.validating = false;
      w.upload = data;
      w.phase = "validate-result";
      w.mode = "replace_all";
      w.preview = null;
      w.previewError = "";
      w.removeConfirmed = false;
      w.applyError = "";
      w.applyFatal = false;
      w.diffTab = "overview";
      w.diffQuery = "";
      w.diffPage = 1;
      w.expandedMacroId = "";
      w.validateErrorIndex = aaArr(data.errors).length ? 0 : -1;
    } catch (error) {
      if (state.assets.wizard !== w) return;
      w.validating = false;
      w.phase = "validate-error";
      w.upload = null;
      if (error && (error.code === "UPLOAD_TOO_LARGE" || error.code === "BODY_TOO_LARGE" || error.status === 413)) w.error = "数据包超过 64 MB 上限，请压缩后重新选择。" + (error.message ? "（" + error.message + "）" : "");
      else if (error && error.code) w.error = aaErrorText(error, "validate");
      else w.error = "校验失败：" + (error && error.message ? error.message : String(error));
    }
    state.focusRequest = "#aa-wizard-step-title";
    render();
  }
  function aaWizardNext() {
    const w = aaEnsureState().wizard;
    if (!w) return;
    if (w.step === 1) { aaValidateWizard(); return; }
    if (w.step === 2) {
      if (w.phase === "validate-error") { aaValidateWizard(); return; }
      const valid = !!(w.upload && w.upload.valid === true);
      if (!valid) return;
      aaLoadPreview();
      return;
    }
    if (w.step === 3) { aaEnterConfirm(); return; }
  }
  async function aaLoadPreview(options) {
    const assets = aaEnsureState();
    const w = assets.wizard;
    if (!w || w.applying) return;
    if (!w.upload || !w.upload.uploadId) { w.previewError = "校验结果不存在或已失效，请重新校验数据包。"; w.phase = "preview-error"; render(); return; }
    const settings = options || {};
    const seq = ++w.previewRequestId;
    const mode = w.mode;
    w.step = 3;
    w.phase = "preview";
    w.previewLoading = true;
    w.previewError = "";
    w.previewExpired = false;
    w.applyError = "";
    w.applyFatal = false;
    if (!settings.keepData) {
      w.preview = null;
      w.diffTab = "overview";
      w.diffQuery = "";
      w.diffPage = 1;
      w.expandedMacroId = "";
      w.removeConfirmed = false;
    }
    state.focusRequest = "#aa-wizard-step-title";
    render();
    try {
      const data = await aaApi("/api/action-assets/import/" + encodeURIComponent(w.upload.uploadId) + "/preview?mode=" + encodeURIComponent(mode));
      if (seq !== w.previewRequestId || state.assets.wizard !== w) return;
      if (w.mode !== mode) return;
      w.preview = data && typeof data === "object" ? data : null;
      w.previewLoading = false;
      w.previewError = "";
      w.previewExpired = false;
    } catch (error) {
      if (seq !== w.previewRequestId || state.assets.wizard !== w) return;
      w.previewLoading = false;
      w.previewError = aaErrorText(error, "preview");
      w.previewExpired = !!(error && (error.code === "UPLOAD_EXPIRED" || error.status === 404));
    }
    render();
  }
  function aaSetImportMode(mode) {
    const w = aaEnsureState().wizard;
    if (!w || w.applying || w.previewLoading) return;
    if (mode !== "replace_all" && mode !== "merge") return;
    if (w.mode === mode) return;
    w.mode = mode;
    w.removeConfirmed = false;
    w.applyError = "";
    w.applyFatal = false;
    aaLoadPreview({ keepData: false });
  }
  function aaPreviewRemoveCount(preview) {
    if (!preview) return 0;
    const overview = preview.overview || {};
    const sum = ["actions", "macros", "modules", "scenarios"].reduce((total, key) => total + aaNum(overview[key] && overview[key].remove, 0), 0);
    const confirmation = preview.confirmation || {};
    const fromConfirmation = aaNum(confirmation.removeCount, 0);
    if (preview.mode === "merge") return 0;
    return confirmation.removeCount !== undefined ? fromConfirmation : sum;
  }
  function aaSetRemoveConfirmed(checked) {
    const w = aaEnsureState().wizard;
    if (!w || w.applying) return;
    w.removeConfirmed = !!checked;
    render();
  }
  function aaEnterConfirm() {
    const w = aaEnsureState().wizard;
    if (!w || w.applying || w.previewLoading || !w.preview) return;
    if (w.preview.canApply === false) return;
    const removeCount = aaPreviewRemoveCount(w.preview);
    if (w.mode === "replace_all" && removeCount > 0 && !w.removeConfirmed) return;
    w.step = 4;
    w.phase = "confirm";
    w.applyError = "";
    w.applyFatal = false;
    state.focusRequest = "[data-action='aa-confirm-apply']";
    render();
  }
  async function aaConfirmApply() {
    const assets = aaEnsureState();
    const w = assets.wizard;
    if (!w || w.applying || w.phase !== "confirm" || !w.preview || !w.upload) return;
    if (w.preview.canApply === false) { w.applyError = "当前差异不可应用，请返回差异预览检查。"; render(); return; }
    const removeCount = aaPreviewRemoveCount(w.preview);
    if (w.mode === "replace_all" && removeCount > 0 && !w.removeConfirmed) {
      w.step = 3; w.phase = "preview"; w.applyError = "请先勾选确认移除本地资产，再应用导入。"; state.focusRequest = "#aa-wizard-error"; render(); return;
    }
    if (!w.desensitized) {
      w.step = 1; w.phase = "choose"; w.error = "请先勾选“我已确认该数据包已完成脱敏”，再重新校验并导入。"; state.focusRequest = "#aa-desensitized"; render(); return;
    }
    w.applying = true;
    w.applyError = "";
    w.applyFatal = false;
    state.focusRequest = "#aa-wizard-step-title";
    render();
    try {
      const result = await aaApi("/api/action-assets/import/" + encodeURIComponent(w.upload.uploadId) + "/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: w.mode, confirmRemovals: true, confirmedDesensitized: true }),
      });
      if (state.assets.wizard !== w) return;
      w.applying = false;
      w.result = result && typeof result === "object" ? result : {};
      w.step = 4;
      w.phase = "success";
      w.applyError = "";
      w.applyFatal = false;
      const version = w.result.version || null;
      const counts = w.result.counts || (version && version.counts) || {};
      assets.lastImport = {
        version: version || { id: "", counts, createdAt: w.result.importedAt },
        counts,
        mode: w.result.mode || w.mode,
        importedAt: w.result.importedAt || (version && version.createdAt) || "",
        undoTargetVersionId: w.result.undoTargetVersionId || (version && version.undoTargetVersionId) || "",
        message: w.result.message || "导入完成",
      };
      assets.tab = "versions";
      state.focusRequest = "#aa-wizard-success-title";
      render();
      await aaReloadAfterAssetChange({ forceDraft: true, catalog: true, render: false });
      if (state.assets.wizard === w) { state.focusRequest = "#aa-wizard-success-title"; render(); }
    } catch (error) {
      if (state.assets.wizard !== w) return;
      w.applying = false;
      const code = error && error.code ? error.code : "";
      w.applyError = aaErrorText(error, "apply");
      if (code === "RUNNING_TASKS_ACTIVE") {
        w.applyError = "有运行中的任务，无法应用导入。请先停止运行后重试；当前版本未改变。" + (error && error.message ? "（" + error.message + "）" : "");
        aaLoadRuns();
        w.applyFatal = false; w.step = 4; w.phase = "confirm";
      } else if (code === "VALIDATION_BLOCKED" || code === "UPLOAD_EXPIRED" || (error && error.status === 404)) {
        w.applyFatal = true; w.step = 4; w.phase = "confirm";
        w.applyError = code === "UPLOAD_EXPIRED" || (error && error.status === 404)
          ? "校验结果已失效（可能已超过 30 分钟或已应用），未应用任何更改。请重新选择数据包并校验。"
          : "数据包校验未通过或校验结果已失效，未应用任何更改。请重新选择数据包并校验。";
      } else if (code === "DESENSITIZATION_CONFIRMATION_REQUIRED") {
        w.applyFatal = true; w.step = 4; w.phase = "confirm";
        w.applyError = "尚未确认数据包已完成脱敏，未应用任何更改。请返回第一步勾选“我已确认该数据包已完成脱敏”后重新校验。";
      } else if (code === "REMOVAL_CONFIRMATION_REQUIRED") {
        w.applyFatal = false; w.removeConfirmed = false; w.step = 3; w.phase = "preview";
        w.applyError = "尚未确认移除本地资产：请勾选“我已确认移除这些本地资产”后再应用。";
      } else {
        w.applyFatal = false; w.step = 4; w.phase = "confirm";
      }
      state.focusRequest = "#aa-wizard-error";
      render();
    }
  }

  function aaPackage(pack) {
    const p = pack && typeof pack === "object" ? pack : {};
    const counts = p.counts && typeof p.counts === "object" ? p.counts : {};
    return {
      packId: aaStr(p.packId), name: aaStr(p.name) || "未命名数据包", version: aaStr(p.version), schemaVersion: aaStr(p.schemaVersion),
      kind: aaStr(p.kind), description: aaStr(p.description), createdAt: aaStr(p.createdAt), macroFormat: aaStr(p.macroFormat),
      defaultImportMode: aaStr(p.defaultImportMode), sha256: aaStr(p.sha256), filename: aaStr(p.filename), sizeBytes: aaNum(p.sizeBytes, 0),
      desensitized: p.desensitized === true,
      counts: { modules: aaNum(counts.modules, 0), actions: aaNum(counts.actions, 0), macros: aaNum(counts.macros, 0), scenarios: aaNum(counts.scenarios, 0) },
    };
  }
  function aaWizardSteps(step, success) {
    const labels = ["选择数据包", "校验结果", "差异预览", "应用与完成"];
    const parts = [];
    labels.forEach((label, index) => {
      const n = index + 1;
      const done = success || n < step;
      const active = !success && n === step;
      parts.push('<span class="aa-wizard-step' + (done ? " done" : "") + (active ? " active" : "") + '"' + (active ? ' aria-current="step"' : "") + '><span class="aa-wizard-step-num" aria-hidden="true">' + (done ? "✓" : n) + '</span><span class="aa-wizard-step-label">' + esc(label) + '</span></span>');
      if (index < labels.length - 1) parts.push('<span class="aa-wizard-step-line" aria-hidden="true"></span>');
    });
    return '<div class="aa-wizard-steps" role="list" aria-label="导入步骤">' + parts.join("") + '</div>';
  }
  function aaWarningCard(warning, index) {
    const item = warning && typeof warning === "object" ? warning : {};
    const meta = [item.location, item.assetType, item.code].filter(Boolean).join(" · ");
    return '<div class="aa-warning-card">' +
      '<span class="aa-warning-icon" aria-hidden="true">!</span>' +
      '<div class="aa-warning-copy"><div class="aa-warning-head"><strong>' + esc(aaStr(item.message) || "警告") + '</strong>' + (meta ? '<span class="aa-small aa-soft">' + esc(meta) + '</span>' : "") + '</div>' +
      (item.suggestion ? '<div class="aa-small">建议：' + esc(aaStr(item.suggestion)) + '</div>' : "") +
      (item.macroId ? '<div class="aa-small aa-soft mono">宏 ' + esc(aaStr(item.macroId)) + '</div>' : "") +
      '</div></div>';
  }
  function aaChecksForWizard(w) {
    if (w.phase === "validating" || w.validating) {
      return AA_CHECK_DEFAULT.map((check, index) => ({ id: check.id, label: check.label, status: index === 0 ? "running" : "pending", message: index === 0 ? "正在读取与解包…" : "等待读取完成" }));
    }
    const list = aaArr(w.upload && w.upload.checks);
    if (list.length) return list.map((check) => ({ id: aaStr(check.id), label: aaStr(check.label) || aaStr(check.id), status: aaStr(check.status) || "pending", message: aaStr(check.message) }));
    return AA_CHECK_DEFAULT.map((check, index) => ({ id: check.id, label: check.label, status: index === AA_CHECK_DEFAULT.length - 1 ? "pending" : "pass", message: index === AA_CHECK_DEFAULT.length - 1 ? "通过后计算差异" : "通过" }));
  }
  function aaRenderChecks(w) {
    const checks = aaChecksForWizard(w);
    const icon = (status, index) => {
      if (status === "pass") return '<span class="aa-check-dot pass" aria-hidden="true">✓</span>';
      if (status === "fail") return '<span class="aa-check-dot fail" aria-hidden="true">!</span>';
      if (status === "running") return '<span class="aa-check-dot running" aria-hidden="true"></span>';
      return '<span class="aa-check-dot pending" aria-hidden="true">' + (index + 1) + '</span>';
    };
    const statusText = (status) => status === "pass" ? "通过" : status === "fail" ? "阻断" : status === "running" ? "进行中" : "等待";
    return '<div class="aa-checks-row" role="list" aria-label="校验阶段">' + checks.map((check, index) => '<div class="aa-check-item' + (check.status === "fail" ? " fail" : check.status === "pass" ? " pass" : "") + '" role="listitem">' +
      icon(check.status, index) +
      '<div><div class="aa-check-label">' + esc(check.label) + '</div><div class="aa-check-msg">' + esc(check.status === "pending" ? (check.message || "等待") : (check.message || statusText(check.status))) + '</div></div>' +
    '</div>').join("") + '</div>';
  }
  function aaPackFileRows() {
    const rows = [
      ["manifest.json", "版本、数量、恢复范围与 SHA-256"],
      ["action-library.json", "标准动作字典（脱敏动作与许可字段）"],
      ["macros.json", "可执行宏脚本（只读 + 写入）"],
      ["modules.json", "功能模块与顺序"],
      ["scenarios.json", "场景宏集合"],
    ];
    return '<div class="aa-pack-files">' + rows.map(([file, desc]) => '<div class="aa-pack-file"><span class="chip neutral aa-mono-chip">JSON</span><span class="mono aa-pack-file-name">' + esc(file) + '</span><span class="aa-small aa-soft aa-pack-file-desc">' + esc(desc) + '</span></div>').join("") + '</div>';
  }
  function aaRenderWizardChoose(w) {
    const maxBytes = Math.min(aaNum(aaOverview() && aaOverview().limits && aaOverview().limits.uploadMaxBytes, AA_MAX_UPLOAD_BYTES), AA_MAX_UPLOAD_BYTES);
    return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">选择数据包</h3>' +
      '<section class="aa-dropzone" aria-label="选择数据包文件">' +
        '<input id="aa-pack-input" class="aa-file-input" type="file" accept=".zip,application/zip" aria-label="选择 .zip 数据包文件">' +
        '<button type="button" class="aa-dropzone-btn" data-action="aa-choose-file" data-autofocus aria-describedby="aa-dropzone-hint">' +
          '<span class="aa-drop-icon" aria-hidden="true">↑</span>' +
          '<span class="aa-drop-title">拖拽 .zip 数据包到这里，或点击选择文件</span>' +
          '<span class="aa-drop-sub" id="aa-dropzone-hint">单个 .zip 数据包 · 大小上限 ' + esc(aaFormatBytes(maxBytes)) + ' · 读取与校验仅在本机进行</span>' +
        '</button>' +
        (w.file ? '<div class="aa-selected-file"><span class="aa-zip-badge" aria-hidden="true">ZIP</span><div class="aa-file-copy"><strong>' + esc(w.fileName) + '</strong><span class="aa-small aa-soft">' + esc(aaFormatBytes(w.fileSize)) + ' · 已读取文件头 · 等待校验</span></div>' + chip("已读取", "green") + '<button type="button" class="link-btn" data-action="aa-choose-file">更换</button></div>' : "") +
        (w.file ? '<div class="aa-small aa-soft aa-drop-foot">当前选择：' + esc(w.fileName) + ' · 拖入新文件可替换 · 更换文件后需重新勾选脱敏确认</div>' : "") +
        (w.fileError ? '<div class="aa-inline-error" role="alert">' + esc(w.fileError) + '</div>' : "") +
      '</section>' +
      '<div class="aa-wizard-grid">' +
        '<section class="aa-wizard-card"><div class="aa-card-head"><div class="aa-card-title">包内结构 <span class="aa-tab-count">5 个文件</span></div><span class="aa-small aa-soft">manifest 含版本与校验和</span></div>' + aaPackFileRows() + '<div class="aa-small aa-soft">所有文件位于包根目录（可有一层包名文件夹），导入时会按 manifest.json 逐项核对校验和。</div></section>' +
        '<section class="aa-wizard-card"><div class="aa-card-head"><div class="aa-card-title">导入范围与保留项</div>' + chip("脱敏边界", "amber") + '</div>' +
          '<div class="aa-scope-grid">' +
            '<div><div class="aa-scope-title">● 随包恢复</div><ul class="aa-scope-list">' +
              '<li>✓ 标准动作字典（脱敏动作与许可字段）</li>' +
              '<li>✓ 宏脚本（只读 + 写入）</li><li>✓ 功能模块与排序</li><li>✓ 场景宏集合</li></ul>' +
              '<div class="aa-small aa-soft">场景仅含宏集合与基础展示元数据（不含策略）</div></div>' +
            '<div><div class="aa-scope-title">● 始终保留本机配置</div><ul class="aa-scope-list aa-scope-muted">' +
              '<li>• 账号、登录与目标地址</li><li>• 模型 Key 与运行配置</li><li>• 模板、策略与预设</li><li>• 运行日志、截图与审计</li></ul>' +
              '<div class="aa-small aa-soft">写入宏仍受隔离与确认约束</div></div>' +
          '</div>' +
          '<div class="aa-note-box"><span class="aa-note-info" aria-hidden="true">i</span><span>导入后的动作库、宏、功能模块与场景宏集合立即生效；无需重启服务。</span></div>' +
        '</section>' +
      '</div>' +
      '<section class="aa-desens-card">' +
        '<label class="aa-desens-check" for="aa-desensitized"><input id="aa-desensitized" type="checkbox"' + (w.desensitized ? " checked" : "") + '><span><strong>我已确认该数据包已完成脱敏</strong><span class="aa-small aa-soft">不含真实账号、密码、Cookie、内部域名、模型 Key 或运行日志；导入只切换动作资产版本。</span></span></label>' +
        '<div class="aa-desens-links"><a class="link-btn" href="/api/action-assets/sample" download>下载格式样例 ↓</a><a class="link-btn" href="/api/action-assets/format" download>下载字段说明 ↓</a></div>' +
      '</section>' +
      (w.error ? '<div class="aa-inline-error" role="alert">' + esc(w.error) + '</div>' : "");
  }
  function aaRenderWizardValidate(w) {
    if (w.phase === "validating" || w.validating) {
      return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">校验结果</h3>' +
        '<section class="aa-validate-progress" role="status"><span class="aa-spinner" aria-hidden="true"></span><div><strong>正在校验数据包…</strong><div class="aa-small">正在本机读取与解包，随后执行 Schema、引用关系、脚本安全与差异计算准备；不会写入当前版本。</div></div></section>' +
        '<section class="aa-checks-card"><div class="aa-checks-title">校验阶段进度</div>' + aaRenderChecks(w) + '</section>';
    }
    if (w.phase === "validate-error") {
      return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">校验结果</h3>' +
        '<section class="aa-validate-banner bad" role="alert"><span class="aa-validate-icon" aria-hidden="true">!</span><div><strong>校验请求失败</strong><div class="aa-small">' + esc(w.error || "无法完成校验，请稍后重试。") + '</div><div class="aa-small aa-soft">当前版本保持不变，未写入任何数据；可重试校验或重新选择数据包。</div></div></section>' +
        '<section class="aa-checks-card"><div class="aa-checks-title">校验阶段</div>' + aaRenderChecks(w) + '</section>';
    }
    const upload = w.upload || {};
    const errors = aaArr(upload.errors);
    const warnings = aaArr(upload.warnings);
    const valid = upload.valid === true;
    const pack = aaPackage(upload.pack);
    const currentVersion = aaCurrentVersion();
    const currentId = currentVersion && currentVersion.id ? currentVersion.id : "";
    const selectedIndex = errors.length ? Math.min(Math.max(0, aaNum(w.validateErrorIndex, 0)), errors.length - 1) : -1;
    const selectedError = selectedIndex >= 0 ? errors[selectedIndex] : null;
    let errorsHtml = "";
    if (!errors.length) {
      errorsHtml = '<div class="aa-inline-empty aa-ok-empty"><div class="aa-inline-empty-title">✓ 未发现阻断错误</div><div class="aa-small">校验通过，可以进入差异预览；警告不阻断导入，但需要在差异预览中确认。</div></div>';
    } else {
      errorsHtml = '<div class="aa-table-scroll" role="region" aria-label="阻断错误表，可横向滚动" tabindex="0"><table class="aa-table aa-error-table">' +
        '<thead><tr><th scope="col">位置</th><th scope="col">资产类型</th><th scope="col">问题</th><th scope="col">建议</th></tr></thead><tbody>' +
        errors.map((errorItem, index) => {
          const item = errorItem && typeof errorItem === "object" ? errorItem : { message: aaStr(errorItem) };
          const selected = index === selectedIndex;
          return '<tr class="aa-error-row' + (selected ? " selected" : "") + '" tabindex="0" role="button" data-aa-key="1" data-action="aa-validate-error" data-value="' + index + '" aria-pressed="' + (selected ? "true" : "false") + '" aria-label="定位第 ' + (index + 1) + ' 个阻断错误">' +
            '<td><div class="mono aa-error-loc">' + esc(aaStr(item.location) || "—") + '</div>' + (item.line ? '<div class="aa-small aa-soft">第 ' + esc(String(item.line)) + ' 行</div>' : "") + '</td>' +
            '<td><span class="chip red">' + esc(aaStr(item.assetType) || "资产") + '</span></td>' +
            '<td><strong>' + esc(aaStr(item.message) || "未知错误") + '</strong></td>' +
            '<td class="aa-soft">' + esc(aaStr(item.suggestion) || "—") + '</td>' +
          '</tr>';
        }).join("") + '</tbody></table></div>' +
        '<div class="aa-error-detail" id="aa-validate-error-detail" role="region" aria-live="polite"><div class="aa-error-detail-head"><span class="aa-error-detail-kicker">已定位错误 ' + (selectedIndex + 1) + ' / ' + errors.length + '</span>' + chip("阻断", "red") + '</div>' +
          '<div class="aa-error-detail-loc"><span class="mono">' + esc(aaStr(selectedError && selectedError.location) || "—") + '</span>' + (selectedError && selectedError.line ? '<span class="aa-error-line">第 ' + esc(String(selectedError.line)) + ' 行</span>' : "") + (selectedError && selectedError.macroId ? '<span class="chip neutral">宏 ' + esc(aaStr(selectedError.macroId)) + '</span>' : "") + '</div>' +
          '<div class="aa-error-detail-msg">' + esc(aaStr(selectedError && selectedError.message) || "—") + '</div>' +
          '<div class="aa-small">建议：' + esc(aaStr(selectedError && selectedError.suggestion) || "修正后重新打包并校验") + '</div>' +
        '</div>' +
        '<div class="aa-small aa-soft">共 ' + errors.length + ' 个阻断错误；点击任意行定位详情。修复后请重新选择数据包并校验，当前版本不会改变。</div>';
    }
    const warningsHtml = warnings.length
      ? '<div class="aa-warning-list">' + warnings.map(aaWarningCard).join("") + '</div>'
      : '<div class="aa-inline-empty aa-warning-empty"><div class="aa-inline-empty-title">未发现警告</div><div class="aa-small">本次数据包没有需要额外确认的警告项。</div></div>';
    return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">校验结果</h3>' +
      '<section class="aa-validate-banner ' + (valid ? "ok" : "bad") + '" role="status">' +
        '<span class="aa-validate-icon" aria-hidden="true">' + (valid ? "✓" : "!") + '</span>' +
        '<div class="aa-validate-banner-copy"><strong>' + (valid ? "校验通过 · 可以进入差异预览" : "校验未通过 · 请先修复 " + errors.length + " 个阻断错误") + '</strong>' +
          '<div class="aa-small">' + (valid ? "所有阻断检查已清零；下一步将只读计算差异，不会写入当前版本。" : "问题修复后才能进入差异预览；当前版本 " + esc(currentId || "（未建立）") + " 不会被修改，也不会写入半套数据。") + '</div></div>' +
        '<div class="aa-validate-banner-side">' + chip("警告 " + warnings.length, warnings.length ? "amber" : "neutral") + chip("已读取文件", "neutral") + '</div>' +
      '</section>' +
      '<div class="aa-validate-grid">' +
        '<section class="aa-card aa-errors-card"><div class="aa-card-head"><div class="aa-card-title">阻断错误 <span class="aa-tab-count aa-count-red">' + errors.length + '</span></div><span class="aa-small ' + (errors.length ? "aa-strong" : "aa-soft") + '">' + (errors.length ? "必须清零后才能继续" : "无阻断错误") + '</span></div>' + errorsHtml + '</section>' +
        '<section class="aa-card aa-warnings-card"><div class="aa-card-head"><div class="aa-card-title">警告 <span class="aa-tab-count aa-count-amber">' + warnings.length + '</span></div><span class="aa-small aa-soft">不阻断导入，需在差异预览中确认</span></div>' + warningsHtml +
          '<div class="aa-small aa-soft">逐条定位与修复建议都会进入校验报告；本步骤仅校验，不改变当前版本。</div></section>' +
      '</div>' +
      '<section class="aa-checks-card"><div class="aa-checks-title">校验阶段</div>' + aaRenderChecks(w) + '</section>';
  }

  function aaOverviewRowsHtml(overview) {
    const rows = [["actions", "动作字典"], ["macros", "宏定义"], ["modules", "功能模块"], ["scenarios", "场景宏集合"]];
    return '<div class="aa-table-scroll" role="region" aria-label="四类资产差异概览，可横向滚动" tabindex="0"><table class="aa-table aa-overview-table">' +
      '<thead><tr><th scope="col">资产类型</th><th scope="col">新增</th><th scope="col">更新</th><th scope="col">不变</th><th scope="col">移除</th><th scope="col">导入后总数</th></tr></thead><tbody>' +
      rows.map(([key, label]) => {
        const item = (overview && overview[key]) || {};
        const removed = aaNum(item.remove, 0);
        return '<tr><td><strong>' + esc(label) + '</strong></td>' +
          '<td class="aa-td-add">' + esc(String(aaNum(item.add, 0))) + '</td>' +
          '<td class="aa-td-upd">' + esc(String(aaNum(item.update, 0))) + '</td>' +
          '<td>' + esc(String(aaNum(item.same, 0))) + '</td>' +
          '<td class="aa-td-rem' + (removed ? " has-removal" : "") + '">' + esc(String(removed)) + '</td>' +
          '<td><strong>' + esc(String(aaNum(item.total, 0))) + '</strong></td></tr>';
      }).join("") +
      '</tbody></table></div>';
  }
  function aaRenderOverviewCards(overview) {
    const rows = [["actions", "动作字典"], ["macros", "宏定义"], ["modules", "功能模块"], ["scenarios", "场景宏集合"]];
    return '<div class="aa-overview-cards">' + rows.map(([key, label]) => {
      const item = (overview && overview[key]) || {};
      return '<div class="aa-overview-card' + (aaNum(item.remove, 0) ? " has-remove" : "") + '">' +
        '<div class="aa-overview-head"><span>' + esc(label) + '</span><strong>' + esc(String(aaNum(item.total, 0))) + '</strong></div>' +
        '<div class="aa-overview-counts">' +
          '<span class="aa-cnt aa-cnt-add">新增 ' + esc(String(aaNum(item.add, 0))) + '</span>' +
          '<span class="aa-cnt aa-cnt-upd">更新 ' + esc(String(aaNum(item.update, 0))) + '</span>' +
          '<span class="aa-cnt aa-cnt-same">不变 ' + esc(String(aaNum(item.same, 0))) + '</span>' +
          '<span class="aa-cnt aa-cnt-rem">移除 ' + esc(String(aaNum(item.remove, 0))) + '</span>' +
        '</div></div>';
    }).join("") + '</div>';
  }
  function aaChangeBadge(change) {
    const key = aaStr(change) || "same";
    const meta = AA_CHANGE_META[key] || { label: key, kind: "neutral", glyph: "·" };
    return '<span class="chip ' + meta.kind + ' aa-change aa-change-' + esc(key) + '">' + esc(meta.glyph + " " + meta.label) + '</span>';
  }
  function aaDiffBaseItems(tab, preview) {
    const diff = (preview && preview.diff) || {};
    if (tab === "actions") return aaArr(diff.actions);
    if (tab === "macros") return aaArr(diff.macros);
    if (tab === "modules") return aaArr(diff.modules);
    if (tab === "scenarios") return aaArr(diff.scenarios);
    if (tab === "removed") return aaArr(preview && preview.removed);
    return [];
  }
  function aaDiffHaystack(tab, item) {
    if (!item || typeof item !== "object") return "";
    if (tab === "removed") return [item.assetType, AA_ASSET_TYPE_LABELS[item.assetType] || "", item.id, item.name, item.detail].join(" ").toLowerCase();
    if (tab === "actions") return [item.id, item.name, item.change, item.summary, aaArr(item.details).join(" ")].join(" ").toLowerCase();
    if (tab === "macros") return [item.id, item.title, item.change, item.kind, item.batch, item.moduleId, item.moduleName, item.summary].join(" ").toLowerCase();
    if (tab === "modules") return [item.id, item.name, item.change, item.summary, item.macroCount].join(" ").toLowerCase();
    if (tab === "scenarios") return [item.id, item.title, item.change, item.summary].join(" ").toLowerCase();
    return [item.id, item.name, item.title, item.summary].join(" ").toLowerCase();
  }
  function aaFilterDiffItems(w, tab) {
    const items = aaDiffBaseItems(tab, w.preview);
    const query = aaStr(w.diffQuery).trim().toLowerCase();
    if (!query) return items;
    return items.filter((item) => aaDiffHaystack(tab, item).indexOf(query) >= 0);
  }
  function aaRenderMacroDiffRow(macro, index, expandedId) {
    const item = macro && typeof macro === "object" ? macro : {};
    const id = aaStr(item.id);
    const expanded = expandedId === id;
    const scriptDiff = item.scriptDiff && typeof item.scriptDiff === "object" ? item.scriptDiff : null;
    const lines = scriptDiff ? aaArr(scriptDiff.lines) : [];
    const hasScript = !!(scriptDiff && lines.length);
    const moduleName = aaStr(item.moduleName) || (item.moduleId ? ((aaModuleById(item.moduleId) || {}).name || item.moduleId) : "未分配模块");
    const stateMeta = [moduleName, aaStr(item.batch) || "—", item.calibrated === true ? "已校准" : "未校准", item.review === true ? "待复核" : ""].filter(Boolean).join(" · ");
    const row = '<tr class="aa-diff-row">' +
      '<td>' + aaChangeBadge(item.change) + '</td>' +
      '<td><span class="mono aa-id-cell">' + esc(id || "—") + '</span></td>' +
      '<td><strong title="' + esc(aaStr(item.title)) + '">' + esc(aaStr(item.title) || id || "—") + '</strong></td>' +
      '<td>' + esc(aaStr(item.summary) || "脚本与归属无变化") + '</td>' +
      '<td class="aa-soft">' + esc(stateMeta) + '</td>' +
      '<td>' + (hasScript ? '<button type="button" class="link-btn" data-action="aa-toggle-script-diff" data-value="' + esc(id) + '" aria-expanded="' + (expanded ? "true" : "false") + '" aria-controls="aa-script-diff-' + index + '">' + (expanded ? "收起脚本" : "展开脚本") + '</button>' : '<span class="aa-soft">—</span>') + '</td>' +
    '</tr>';
    if (!hasScript || !expanded) return row;
    const diffLines = lines.map((line) => {
      const type = aaStr(line && line.type) === "add" ? "add" : aaStr(line && line.type) === "remove" ? "remove" : "same";
      const sign = type === "add" ? "+" : type === "remove" ? "−" : " ";
      return '<div class="aa-diff-line aa-diff-' + type + '"><span class="aa-diff-sign" aria-hidden="true">' + sign + '</span><code>' + esc(aaStr(line && line.text)) + '</code></div>';
    }).join("");
    return row + '<tr class="aa-script-diff-row" id="aa-script-diff-' + index + '"><td colspan="6"><div class="aa-script-diff-wrap">' +
      '<div class="aa-script-diff-head"><strong>脚本行级差异 · ' + esc(id) + '</strong><span class="aa-small aa-soft">脚本更新 +' + esc(String(aaNum(scriptDiff.added, 0))) + ' / −' + esc(String(aaNum(scriptDiff.removed, 0))) + ' 行</span></div>' +
      '<div class="aa-script-diff" role="group" aria-label="宏 ' + esc(id) + ' 的脚本行级差异">' + diffLines + '</div></div></td></tr>';
  }
  function aaRenderDiffTable(w, tab, items) {
    const preview = w.preview || {};
    const base = aaDiffBaseItems(tab, preview);
    const query = aaStr(w.diffQuery).trim();
    if (!items.length) {
      const label = AA_TAB_LABELS[tab] || tab;
      return '<div class="aa-inline-empty"><div class="aa-inline-empty-title">' + (base.length ? "没有匹配的差异项" : (tab === "removed" ? "没有将被移除的本地项" : "没有" + esc(label) + "差异")) + '</div>' +
        '<div class="aa-small">' + (base.length ? "调整搜索词后再试；搜索只匹配“" + esc(label) + "”页签的 ID、名称与摘要。" : (tab === "removed" ? "当前模式下没有需要移除的本地资产。" : "本次导入该类别没有差异项。")) + '</div>' +
        (base.length && query ? '<button type="button" class="secondary-btn small-btn" data-action="aa-diff-clear-search">清除搜索</button>' : "") + '</div>';
    }
    const pageSize = 8;
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, aaNum(w.diffPage, 1)), totalPages);
    w.diffPage = page;
    const start = (page - 1) * pageSize;
    const end = Math.min(total, start + pageSize);
    const slice = items.slice(start, end);
    let table = "";
    if (tab === "actions") {
      table = '<table class="aa-table aa-diff-table"><thead><tr><th scope="col">变更</th><th scope="col">动作 ID</th><th scope="col">名称</th><th scope="col">摘要与详情</th></tr></thead><tbody>' + slice.map((row) => {
        const item = row && typeof row === "object" ? row : {};
        const details = aaArr(item.details).filter((d) => typeof d === "string" && d);
        return '<tr class="aa-diff-row"><td>' + aaChangeBadge(item.change) + '</td><td><span class="mono aa-id-cell">' + esc(aaStr(item.id) || "—") + '</span></td><td><strong>' + esc(aaStr(item.name) || aaStr(item.id) || "—") + '</strong></td><td>' + esc(aaStr(item.summary) || "—") + (details.length ? '<div class="aa-small aa-soft">' + esc(details.join("；")) + '</div>' : "") + '</td></tr>';
      }).join("") + '</tbody></table>';
    } else if (tab === "macros") {
      table = '<table class="aa-table aa-diff-table aa-macro-diff-table"><thead><tr><th scope="col">变更</th><th scope="col">宏 ID</th><th scope="col">名称</th><th scope="col">摘要</th><th scope="col">归属与状态</th><th scope="col">脚本 diff</th></tr></thead><tbody>' + slice.map((macro, index) => aaRenderMacroDiffRow(macro, start + index, w.expandedMacroId)).join("") + '</tbody></table>';
    } else if (tab === "modules") {
      table = '<table class="aa-table aa-diff-table"><thead><tr><th scope="col">变更</th><th scope="col">模块 ID</th><th scope="col">名称</th><th scope="col">摘要</th><th scope="col">宏数量</th></tr></thead><tbody>' + slice.map((row) => {
        const item = row && typeof row === "object" ? row : {};
        return '<tr class="aa-diff-row"><td>' + aaChangeBadge(item.change) + '</td><td><span class="mono aa-id-cell">' + esc(aaStr(item.id) || "—") + '</span></td><td><strong>' + esc(aaStr(item.name) || aaStr(item.id) || "—") + '</strong></td><td>' + esc(aaStr(item.summary) || "—") + '</td><td>' + esc(String(aaNum(item.macroCount, 0))) + '</td></tr>';
      }).join("") + '</tbody></table>';
    } else if (tab === "scenarios") {
      table = '<table class="aa-table aa-diff-table"><thead><tr><th scope="col">变更</th><th scope="col">场景 ID</th><th scope="col">标题</th><th scope="col">摘要</th></tr></thead><tbody>' + slice.map((row) => {
        const item = row && typeof row === "object" ? row : {};
        return '<tr class="aa-diff-row"><td>' + aaChangeBadge(item.change) + '</td><td><span class="mono aa-id-cell">' + esc(aaStr(item.id) || "—") + '</span></td><td><strong>' + esc(aaStr(item.title) || aaStr(item.name) || aaStr(item.id) || "—") + '</strong></td><td>' + esc(aaStr(item.summary) || "—") + '</td></tr>';
      }).join("") + '</tbody></table>';
    } else if (tab === "removed") {
      table = '<table class="aa-table aa-diff-table aa-removed-table"><thead><tr><th scope="col">资产类型</th><th scope="col">资产 ID</th><th scope="col">名称</th><th scope="col">说明</th></tr></thead><tbody>' + slice.map((row) => {
        const item = row && typeof row === "object" ? row : {};
        const typeKey = aaStr(item.assetType);
        return '<tr class="aa-diff-row aa-removed-row"><td><span class="chip amber">' + esc(AA_ASSET_TYPE_LABELS[typeKey] || typeKey || "资产") + '</span></td><td><span class="mono aa-id-cell">' + esc(aaStr(item.id) || "—") + '</span></td><td><strong>' + esc(aaStr(item.name) || aaStr(item.id) || "—") + '</strong></td><td>' + esc(aaStr(item.detail) || "—") + '</td></tr>';
      }).join("") + '</tbody></table>';
    }
    const range = "显示 " + (start + 1) + "–" + end + "，共 " + total + " 项";
    return '<div class="aa-table-scroll" role="region" aria-label="差异表格，可横向滚动" tabindex="0">' + table + '</div>' +
      '<div class="aa-diff-foot"><span class="aa-small aa-soft">' + esc(range) + '</span>' + (totalPages > 1 ? aaBuildPager(page, totalPages, "aa-diff-page") : "") + '</div>';
  }
  function aaRenderDiffResults(w) {
    const preview = w.preview || {};
    const tab = w.diffTab;
    if (tab === "overview") {
      return '<div class="aa-small aa-soft">四类资产差异概览；切换上方页签查看逐项差异，宏页签可展开脚本行级差异。</div>' + aaOverviewRowsHtml(preview.overview) +
        '<div class="aa-small aa-soft">● 差异按稳定 ID 计算；重复导入同一个包不会叠加宏、模块或场景。' + (w.mode === "merge" ? "合并更新下不移除任何本地资产。" : "") + '</div>';
    }
    if (tab === "warnings") {
      const warnings = aaArr(preview.warnings);
      if (!warnings.length) return '<div class="aa-inline-empty"><div class="aa-inline-empty-title">没有警告</div><div class="aa-small">本次导入没有需要确认的警告项。</div></div>';
      return '<div class="aa-warning-list">' + warnings.map(aaWarningCard).join("") + '</div>';
    }
    return aaRenderDiffTable(w, tab, aaFilterDiffItems(w, tab));
  }
  function aaRenderRemovalSide(w) {
    const preview = w.preview || {};
    const warnings = aaArr(preview.warnings);
    if (w.mode === "merge") {
      return '<aside class="aa-diff-side">' +
        '<section class="aa-side-card aa-side-merge"><div class="aa-side-head"><strong>合并更新</strong>' + chip("保留本地新增项", "green") + '</div>' +
          '<div class="aa-small">仅按 ID 更新包内资产，本地新增项保留；本次不会移除任何本地资产。</div>' +
          '<div class="aa-small aa-soft">警告 ' + warnings.length + ' 条将在二次确认摘要中汇总。</div></section>' +
        '<section class="aa-side-card aa-side-next"><div class="aa-small aa-soft">下一步：二次确认摘要 → 事务化应用；确认前不会写入任何数据。</div></section>' +
      '</aside>';
    }
    const removed = aaArr(preview.removed);
    const removeCount = aaPreviewRemoveCount(preview);
    const groups = {};
    removed.forEach((item) => {
      if (!item || typeof item !== "object") return;
      const key = aaStr(item.assetType) || "other";
      if (!groups[key]) groups[key] = [];
      groups[key].push(item);
    });
    const orderList = ["module", "macro", "scenario", "action", "modules", "macros", "scenarios", "actions"];
    const order = (key) => { const i = orderList.indexOf(key); return i < 0 ? 99 : i; };
    const groupsHtml = Object.keys(groups).sort((a, b) => order(a) - order(b)).map((key) => {
      const items = groups[key];
      const label = AA_ASSET_TYPE_LABELS[key] || key;
      return '<div class="aa-removed-group"><div class="aa-removed-group-title"><span>' + esc(label) + '</span><span class="aa-tab-count">' + items.length + ' 项</span></div>' +
        items.slice(0, 5).map((item) => '<div class="aa-removed-item"><span class="mono aa-removed-id">' + esc(aaStr(item.id)) + '</span><span>' + esc(aaStr(item.name) || aaStr(item.id)) + '</span>' + (item.detail ? '<span class="aa-small aa-soft">' + esc(aaStr(item.detail)) + '</span>' : "") + '</div>').join("") +
        (items.length > 5 ? '<div class="aa-small aa-soft">另有 ' + (items.length - 5) + ' 项，可在“将被移除”页签查看全部。</div>' : "") + '</div>';
    }).join("");
    const fallback = removeCount > 0
      ? '<div class="aa-small aa-soft">将移除 ' + removeCount + ' 项包外本地资产（明细见“将被移除”页签）。</div>'
      : '<div class="aa-small aa-soft">没有将被移除的本地项。</div>';
    const confirm = removeCount > 0
      ? '<label class="aa-remove-confirm" for="aa-confirm-removals"><input id="aa-confirm-removals" type="checkbox"' + (w.removeConfirmed ? " checked" : "") + '><span><strong>我已确认移除这 ' + removeCount + ' 项本地资产</strong><span class="aa-small">移除后仍可通过导入前自动快照恢复。</span></span></label>' +
        (w.removeConfirmed ? "" : '<div class="aa-small aa-rem-required">● 勾选确认后才能“按包还原并应用”。</div>')
      : "";
    return '<aside class="aa-diff-side">' +
      '<section class="aa-side-card aa-side-warn"><div class="aa-side-head"><strong>将被移除的本地项</strong>' + chip(removeCount + " 项", removeCount ? "red" : "neutral") + '</div>' +
        '<div class="aa-small">按包完全还原会移除这些包外资产；导入前自动保存快照。</div>' + (groupsHtml || fallback) + confirm + '</section>' +
      '<section class="aa-side-card aa-side-next"><div class="aa-small aa-soft">下一步：二次确认摘要 → 事务化应用；确认前不会写入任何数据。</div></section>' +
    '</aside>';
  }
  function aaRenderWizardPreview(w) {
    if (w.previewLoading || w.phase === "preview-loading") {
      return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">差异预览</h3>' +
        '<section class="aa-validate-progress" role="status"><span class="aa-spinner" aria-hidden="true"></span><div><strong>正在计算差异…</strong><div class="aa-small">只读计算新增、更新、不变与移除项，不会写入任何数据。</div></div></section>' +
        '<section class="aa-checks-card"><div class="aa-checks-title">校验阶段</div>' + aaRenderChecks(Object.assign({}, w, { phase: "validate-result" })) + '</section>';
    }
    if (w.previewError || !w.preview) {
      return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">差异预览</h3>' +
        '<section class="aa-validate-banner bad" role="alert"><span class="aa-validate-icon" aria-hidden="true">!</span><div><strong>' + (w.previewExpired ? "校验结果已失效" : "差异预览未生成") + '</strong>' +
          '<div class="aa-small">' + esc(w.previewError || "无法读取差异预览") + '</div>' +
          '<div class="aa-small aa-soft">当前版本保持不变，未写入任何数据；' + (w.previewExpired ? "请重新选择数据包并校验。" : "可重试计算或重新选择数据包。") + '</div></div></section>';
    }
    const preview = w.preview || {};
    const overview = preview.overview || {};
    const pack = aaPackage((w.upload && w.upload.pack) || preview.pack);
    const warnings = aaArr(preview.warnings);
    const macrosTotal = aaNum(overview.macros && overview.macros.total, 0);
    const removedCount = aaPreviewRemoveCount(preview);
    const tabDefs = [
      { id: "overview", label: "总览" },
      { id: "actions", label: "动作字典" },
      { id: "macros", label: "宏", count: macrosTotal },
      { id: "modules", label: "功能模块" },
      { id: "scenarios", label: "场景宏集合" },
      { id: "removed", label: "将被移除", count: removedCount, tone: removedCount ? "danger" : "" },
      { id: "warnings", label: "警告", count: warnings.length, tone: warnings.length ? "amber" : "" },
    ];
    const tabsHtml = '<div class="aa-diff-tabs" role="tablist" aria-label="差异类别">' + tabDefs.map((tab) => '<button type="button" role="tab" id="aa-difftab-' + tab.id + '" class="aa-diff-tab' + (w.diffTab === tab.id ? " active" : "") + (tab.tone ? " tone-" + tab.tone : "") + '" aria-selected="' + (w.diffTab === tab.id ? "true" : "false") + '" aria-controls="aa-diff-results" data-action="aa-diff-tab" data-value="' + tab.id + '">' + esc(tab.label) + (tab.count !== undefined ? '<span class="aa-tab-count">' + esc(String(tab.count)) + '</span>' : "") + '</button>').join("") + '</div>';
    const showSearch = ["actions", "macros", "modules", "scenarios", "removed"].includes(w.diffTab);
    const modeCard = (value, title, tag, desc, tagKind) => '<label class="aa-mode-card' + (w.mode === value ? " selected" : "") + '"><input type="radio" name="aa-import-mode" value="' + value + '" data-aa-mode="1"' + (w.mode === value ? " checked" : "") + (w.applying ? " disabled" : "") + '><span class="aa-mode-radio" aria-hidden="true"></span><span class="aa-mode-copy"><span class="aa-mode-title">' + esc(title) + '<span class="chip ' + tagKind + '">' + esc(tag) + '</span></span><span class="aa-small aa-soft">' + esc(desc) + '</span></span></label>';
    return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">差异预览</h3>' +
      '<section class="aa-pack-strip"><span class="chip blue">ZIP</span><strong>' + esc(pack.name) + '</strong>' + (pack.version ? '<span class="aa-soft">v' + esc(pack.version) + '</span>' : "") +
        '<span class="aa-small aa-soft">schema ' + esc(pack.schemaVersion || "—") + ' · macroFormat ' + esc(pack.macroFormat || "—") + ' · 5 个文件' + (pack.sizeBytes ? ' · ' + esc(aaFormatBytes(pack.sizeBytes)) : "") + (pack.filename ? ' · ' + esc(pack.filename) : "") + '</span>' +
        '<span class="aa-pack-strip-right">' + chip("校验通过", "green") + chip(pack.desensitized ? "脱敏声明通过" : "脱敏声明未确认", pack.desensitized ? "green" : "amber") + '</span>' +
      '</section>' +
      aaRenderOverviewCards(overview) +
      '<fieldset class="aa-mode-group"><legend class="aa-visually-hidden">导入方式</legend>' +
        modeCard("replace_all", "按包完全还原", "默认", "以包为唯一来源：恢复全部四类资产，移除包外本地项并保存快照。", "blue") +
        modeCard("merge", "合并更新", "次要", "仅按 ID 更新包内资产，保留本地新增项；不移除本地资产。", "neutral") +
      '</fieldset>' +
      (w.applyError ? '<div class="aa-inline-error" role="alert" id="aa-wizard-error" tabindex="-1">' + esc(w.applyError) + '</div>' : "") +
      tabsHtml +
      '<div class="aa-diff-layout">' +
        '<section class="aa-diff-main" aria-label="差异明细">' +
          '<div class="aa-diff-search-row"' + (showSearch ? "" : " hidden") + '>' +
            '<label class="aa-search-box aa-search-sm" for="aa-diff-search"><span class="aa-search-icon" aria-hidden="true">⌕</span><input id="aa-diff-search" class="aa-input" type="search" placeholder="搜索差异 ID、名称或摘要" autocomplete="off" spellcheck="false" value="' + esc(w.diffQuery) + '" aria-label="搜索当前差异页签"></label>' +
            '<button type="button" class="link-btn" id="aa-diff-clear-search" data-action="aa-diff-clear-search"' + (w.diffQuery.trim() ? "" : " hidden") + '>清除搜索</button>' +
          '</div>' +
          '<div id="aa-diff-results" aria-live="polite">' + aaRenderDiffResults(w) + '</div>' +
        '</section>' +
        aaRenderRemovalSide(w) +
      '</div>';
  }
  function aaRenderWizardConfirm(w) {
    const preview = w.preview || {};
    const overview = preview.overview || {};
    const pack = aaPackage((w.upload && w.upload.pack) || preview.pack);
    const removeCount = aaPreviewRemoveCount(preview);
    const warnings = aaArr(preview.warnings);
    const current = aaCurrentVersion();
    const currentId = current && current.id ? current.id : "";
    const modeLabel = w.mode === "merge" ? "合并更新" : "按包完全还原";
    const totals = {
      actions: overview.actions && overview.actions.total,
      macros: overview.macros && overview.macros.total,
      modules: overview.modules && overview.modules.total,
      scenarios: overview.scenarios && overview.scenarios.total,
    };
    return '<h3 class="aa-visually-hidden" id="aa-wizard-step-title" tabindex="-1">二次确认</h3>' +
      (w.applyError ? '<div class="aa-inline-error aa-apply-error" role="alert" id="aa-wizard-error" tabindex="-1">' + esc(w.applyError) + '</div>' : "") +
      '<div class="aa-confirm-grid">' +
        '<section class="aa-wizard-card aa-confirm-card"><div class="aa-card-head"><div class="aa-card-title">确认应用本次导入？</div>' + chip(modeLabel, w.mode === "merge" ? "blue" : "amber") + '</div>' +
          '<div class="aa-confirm-pack"><span class="chip blue">ZIP</span><div><strong>' + esc(pack.name) + (pack.version ? " v" + esc(pack.version) : "") + '</strong><div class="aa-small aa-soft">schema ' + esc(pack.schemaVersion || "—") + ' · macroFormat ' + esc(pack.macroFormat || "—") + ' · ' + esc(pack.filename || "—") + '</div></div></div>' +
          aaOverviewRowsHtml(overview) +
          '<div class="aa-small aa-soft">导入后：' + esc(aaVersionCountsText(totals)) + (warnings.length ? ' · 警告 ' + warnings.length + ' 条' : "") + '</div>' +
        '</section>' +
        '<section class="aa-wizard-card aa-confirm-notes"><div class="aa-card-title">应用说明</div>' +
          '<ul class="aa-note-list">' +
            '<li><strong>事务化应用：</strong>全部校验通过后一次性切换 active 版本；失败不会产生半套数据，当前版本保持不变。</li>' +
            '<li><strong>自动快照：</strong>' + (currentId ? '应用前自动保存当前版本 <span class="mono">' + esc(currentId) + '</span>，可在“导入与版本”中撤销本次导入或恢复历史版本。' : '应用前自动保存当前状态快照，可在“导入与版本”中撤销或恢复。') + '</li>' +
            '<li><strong>写入宏边界：</strong>写入宏仍仅可用于本机 /write-lab 合成对象；不会进入功能模块选择范围。</li>' +
            '<li><strong>不随包覆盖：</strong>账号、登录、目标地址、模型 Key、模板、策略、预设与运行日志保留本机配置。</li>' +
            (w.mode === "replace_all" && removeCount > 0 ? '<li><strong>移除确认：</strong>已确认移除 ' + removeCount + ' 项包外本地资产，导入前快照可用于恢复。</li>' : "") +
            (warnings.length ? '<li><strong>警告：</strong>本次导入包含 ' + warnings.length + ' 条警告，已在差异预览中确认。</li>' : "") +
          '</ul>' +
          '<div class="aa-confirm-hint aa-small aa-soft">' + (w.applying ? "正在事务化应用并切换版本，请稍候…" : "点击“确认应用导入”后将立即写入新版本；不会自动重启服务或中断运行日志。") + '</div>' +
        '</section>' +
      '</div>';
  }
  function aaRenderWizardSuccess(w) {
    const result = w.result || {};
    const version = result.version || {};
    const counts = result.counts || version.counts || {};
    const undoable = !!(version.id && (result.undoTargetVersionId || version.undoTargetVersionId));
    const pack = aaPackage(w.upload && w.upload.pack);
    const modeText = ((result.mode || w.mode) === "merge") ? "合并更新" : "按包完全还原";
    const packTitle = (pack.name && pack.name !== "未命名数据包" ? pack.name : (version.packName || version.label || "动作数据包")) + ((pack.version || version.packVersion) ? " v" + (pack.version || version.packVersion) : "");
    const statItems = [["动作字典", counts.actions], ["宏脚本", counts.macros], ["功能模块", counts.modules], ["场景宏集合", counts.scenarios]];
    return '<section class="aa-success-panel" role="status">' +
      '<span class="aa-success-check big" aria-hidden="true">✓</span>' +
      '<h3 class="aa-success-heading" id="aa-wizard-success-title" tabindex="-1">导入完成 · 当前版本 <span class="mono">' + esc(aaStr(version.id) || "—") + '</span></h3>' +
      '<p class="aa-success-sub">' + esc(packTitle + " 已" + modeText + " · " + aaFormatDateTime(result.importedAt || version.createdAt) + " · 事务提交成功") + '</p>' +
      '<div class="aa-success-stats">' + statItems.map(([label, value]) => '<div class="aa-success-stat"><span>' + esc(label) + '</span><strong>' + esc(String(aaNum(value, 0))) + '</strong></div>').join("") + '</div>' +
      '<div class="aa-small aa-soft">只读宏 ' + esc(String(aaNum(counts.readonlyMacros, 0))) + ' · 隔离写入宏 ' + esc(String(aaNum(counts.writeMacros, 0))) + ' · 写入宏仅用于本机 /write-lab</div>' +
      '<div class="aa-success-actions aa-success-actions-center">' +
        '<button type="button" class="secondary-btn" data-action="aa-success-goto" data-value="catalog">查看宏目录</button>' +
        '<button type="button" class="secondary-btn" data-action="aa-success-goto" data-value="modules">查看功能模块</button>' +
        '<button type="button" class="secondary-btn" data-action="aa-success-goto" data-value="history">查看变更记录</button>' +
        '<button type="button" class="danger-btn" data-action="aa-undo-import"' + (undoable ? "" : " disabled") + ' title="' + (undoable ? "撤销本次导入，恢复导入前版本" : "当前版本没有可撤销的导入") + '">撤销本次导入</button>' +
      '</div>' +
      '<div class="aa-small aa-soft">' + (undoable ? "导入前的版本已自动保存为快照；撤销会生成一条新的回滚版本，历史记录与运行日志不会被覆盖。" : "当前版本没有可撤销的导入；可在“导入与版本”中恢复历史版本。") + '</div>' +
      (result.message && aaStr(result.message) !== "导入完成" ? '<div class="aa-small aa-soft">' + esc(aaStr(result.message)) + '</div>' : "") +
    '</section>';
  }
  function aaRenderWizardFooter(w) {
    const foot = (note, actions) => '<div class="aa-wizard-foot"><div class="aa-wizard-foot-note aa-small aa-soft">' + note + '</div><div class="aa-wizard-foot-actions">' + actions + '</div></div>';
    if (w.phase === "success") {
      return foot("● 历史运行日志与审计不受影响 · 当前版本可撤销或恢复", '<button type="button" class="primary-btn modal-btn" data-action="aa-close-wizard">完成</button>');
    }
    if (w.phase === "choose" || w.step === 1) {
      const can = !!(w.file && w.desensitized && !w.fileError && !w.validating);
      const title = !w.file ? "请先选择 .zip 数据包" : !w.desensitized ? "请先勾选“我已确认该数据包已完成脱敏”" : "开始本机校验";
      const hint = "● 读取与校验仅在本机进行，不上传外部服务" + (w.fileError ? " · 请重新选择数据包" : (!w.file || !w.desensitized ? " · 校验前需选择文件并确认脱敏" : ""));
      return foot(hint, '<button type="button" class="secondary-btn modal-btn" data-action="aa-close-wizard">取消</button>' +
        '<button type="button" class="primary-btn modal-btn" id="aa-wizard-next-btn" data-action="aa-wizard-next"' + (can ? "" : " disabled") + ' title="' + esc(title) + '">校验数据包 →</button>');
    }
    if (w.phase === "validating" || w.validating) {
      return foot("● 正在读取与校验，请稍候… 当前版本未改变", '<button type="button" class="secondary-btn modal-btn" data-action="aa-close-wizard">取消</button><button type="button" class="primary-btn modal-btn" disabled>正在校验…</button>');
    }
    if (w.phase === "validate-error") {
      return foot("● 校验请求失败 · 当前版本未改变", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back">上一步</button><button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-restart">重新选择数据包</button><button type="button" class="primary-btn modal-btn" data-action="aa-wizard-next">重试校验</button>');
    }
    if (w.phase === "validate-result") {
      const valid = !!(w.upload && w.upload.valid === true);
      if (valid) return foot("● 校验通过；下一步只读计算差异，不会写入任何数据", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back">上一步</button><button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-restart">重新选择数据包</button><button type="button" class="primary-btn modal-btn" data-action="aa-wizard-next">差异预览 →</button>');
      const current = aaCurrentVersion();
      return foot("● 当前版本 " + esc((current && current.id) || "（未建立）") + " 保持不变 · 未写入任何数据", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back">上一步</button><button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-next" disabled title="存在阻断错误或数据包无效，修复后重新校验后可继续">差异预览 →</button><button type="button" class="primary-btn modal-btn" data-action="aa-wizard-restart">重新选择数据包</button>');
    }
    if (w.step === 3 && w.previewLoading) {
      return foot("● 只读计算差异，不写入任何数据", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back">上一步</button><button type="button" class="primary-btn modal-btn" disabled>差异计算中…</button>');
    }
    if (w.step === 3 && (w.previewError || !w.preview)) {
      if (w.previewExpired) return foot("● 校验结果已失效 · 当前版本未改变", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-restart">重新选择数据包</button>');
      return foot("● 差异预览未生成 · 当前版本未改变", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back">上一步</button><button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-restart">重新选择数据包</button><button type="button" class="primary-btn modal-btn" data-action="aa-wizard-retry-preview">重试计算</button>');
    }
    if (w.step === 3) {
      const removeCount = aaPreviewRemoveCount(w.preview);
      const requiresRemoval = w.mode === "replace_all" && removeCount > 0;
      const canApply = w.preview.canApply !== false && (!requiresRemoval || w.removeConfirmed) && !w.previewLoading;
      const disabledTitle = w.preview.canApply === false ? "当前差异不可应用，请检查差异项或返回校验" : (!canApply ? "请先勾选确认移除本地资产" : "");
      const label = w.mode === "merge" ? "合并更新并应用" : "按包还原并应用";
      const btnClass = "primary-btn modal-btn" + (w.mode === "merge" ? "" : " aa-apply-danger");
      const note = "● 二次确认：将" + (w.mode === "merge" ? "合并更新并保留本地新增项" : "按包完全还原并自动保存导入前快照") + "；失败不会产生半套数据";
      return foot(note, '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back">上一步</button><button type="button" class="' + btnClass + '" id="aa-preview-apply-btn" data-action="aa-preview-apply"' + (canApply ? "" : " disabled") + ' title="' + esc(disabledTitle) + '">' + label + '</button>');
    }
    if (w.step === 4 && w.phase === "confirm") {
      if (w.applyFatal) {
        return foot("● 当前版本未改变 · 未写入半套数据", '<button type="button" class="primary-btn modal-btn" data-action="aa-wizard-restart">重新选择数据包</button><button type="button" class="secondary-btn modal-btn" data-action="aa-close-wizard">关闭</button>');
      }
      const btnClass = "primary-btn modal-btn" + (w.mode === "merge" ? "" : " aa-apply-danger");
      return foot("● 事务化应用：全部成功才切换版本；失败保持当前版本", '<button type="button" class="secondary-btn modal-btn" data-action="aa-wizard-back"' + (w.applying ? " disabled" : "") + '>上一步</button><button type="button" class="' + btnClass + '" id="aa-confirm-apply-btn" data-action="aa-confirm-apply"' + (w.applying ? " disabled" : "") + ' title="' + (w.applying ? "正在应用导入，请稍候" : "确认后立即事务化应用并切换版本") + '">' + (w.applying ? "正在应用…" : "确认应用导入") + '</button>');
    }
    return "";
  }
  function aaRenderWizard() {
    const w = aaEnsureState().wizard;
    if (!w) return "";
    const step = w.phase === "success" ? 4 : w.step;
    let body = "";
    if (w.phase === "success") body = aaRenderWizardSuccess(w);
    else if (w.step === 1) body = aaRenderWizardChoose(w);
    else if (w.step === 2) body = aaRenderWizardValidate(w);
    else if (w.step === 3) body = aaRenderWizardPreview(w);
    else body = aaRenderWizardConfirm(w);
    return '<div class="modal-backdrop aa-wizard-backdrop aa-modal" data-aa-modal="1" data-modal="aa-wizard" role="dialog" aria-modal="true" aria-labelledby="aa-wizard-title">' +
      '<div class="modal-card aa-wizard" tabindex="-1">' +
        '<div class="aa-wizard-head">' +
          '<div class="aa-wizard-head-left"><span class="aa-wizard-icon" aria-hidden="true">↑</span><h2 class="aa-wizard-title" id="aa-wizard-title">导入脱敏数据包</h2>' + chip("ZIP · 脱敏", "amber") + '</div>' +
          '<button type="button" class="aa-icon-btn" data-action="aa-close-wizard" aria-label="关闭导入向导"' + (w.applying ? " disabled" : "") + ' title="' + esc(w.applying ? "正在应用导入，暂时不能关闭" : "取消导入并关闭（Esc）") + '">×</button>' +
        '</div>' +
        aaWizardSteps(step, w.phase === "success") +
        '<div class="aa-wizard-body">' + body + '</div>' +
        aaRenderWizardFooter(w) +
      '</div>' +
    '</div>';
  }
  function aaPatchDiffResultsDom() {
    const w = aaEnsureState().wizard;
    if (!w) return false;
    const ok = aaSetHtml("aa-diff-results", aaRenderDiffResults(w));
    const clear = typeof document !== "undefined" && document && document.getElementById ? document.getElementById("aa-diff-clear-search") : null;
    if (clear) clear.hidden = !aaStr(w.diffQuery).trim();
    return ok;
  }
  function aaSetDiffTab(tab) {
    const w = aaEnsureState().wizard;
    if (!w || w.applying) return;
    if (!["overview", "actions", "macros", "modules", "scenarios", "removed", "warnings"].includes(tab)) return;
    w.diffTab = tab;
    w.diffQuery = "";
    w.diffPage = 1;
    w.expandedMacroId = "";
    state.focusRequest = aaSafeIdSelector("aa-diff-tab", tab);
    render();
  }
  function aaSetDiffPage(page) {
    const w = aaEnsureState().wizard;
    if (!w || w.applying) return;
    w.diffPage = Math.max(1, aaNum(page, 1));
    render();
  }
  function aaToggleScriptDiff(macroId) {
    const w = aaEnsureState().wizard;
    if (!w || w.applying || !macroId) return;
    w.expandedMacroId = w.expandedMacroId === macroId ? "" : macroId;
    render();
  }
  function aaClearDiffSearch() {
    const w = aaEnsureState().wizard;
    if (!w) return;
    w.diffQuery = "";
    w.diffPage = 1;
    state.focusRequest = "#aa-diff-search";
    render();
  }

  /* ---------- 其余弹层：未保存 / 移入确认 / 删除 / 恢复 / 脚本抽屉 ---------- */

  function aaRenderLeaveModal() {
    const ui = aaEnsureState().modulesUi;
    const lc = ui.leaveConfirm;
    if (!lc) return "";
    const draftName = aaStr(ui.draft && ui.draft.name) || "未命名模块";
    const count = aaDirtyChangeCount();
    return '<div class="modal-backdrop aa-modal" data-aa-modal="1" data-modal="aa-leave" role="dialog" aria-modal="true" aria-labelledby="aa-leave-title">' +
      '<div class="modal-card confirm-card aa-confirm-modal">' +
        '<div class="aa-modal-head"><div class="aa-confirm-head-copy"><span class="aa-confirm-icon amber" aria-hidden="true">!</span><div><div class="aa-modal-kicker">功能模块 · 未保存离开确认</div><h2 class="aa-modal-title" id="aa-leave-title">放弃未保存的更改？</h2></div></div><button type="button" class="aa-icon-btn" data-action="aa-leave-cancel" aria-label="关闭并继续编辑">×</button></div>' +
        '<div class="aa-small">' + esc(aaModPhrase(draftName)) + ' 的名称、说明或宏归属已修改但尚未保存。离开后，这些更改将丢失，无法恢复。</div>' +
        '<div class="aa-note-box"><span class="aa-note-info" aria-hidden="true">i</span><span>默认安全项是“继续编辑”；按 Esc 或点击取消都会关闭弹层并保留草稿。</span></div>' +
        '<div class="aa-confirm-bottom"><span class="aa-small aa-strong aa-warn-text">离开将丢失 ' + count + ' 项未保存更改</span>' +
          '<div class="aa-modal-actions"><button type="button" class="secondary-btn modal-btn aa-ghost-danger" data-action="aa-leave-confirm">放弃更改</button><button type="button" class="primary-btn modal-btn" data-action="aa-leave-cancel" data-autofocus>继续编辑</button></div>' +
        '</div>' +
      '</div></div>';
  }
  function aaRenderMoveModal() {
    const ui = aaEnsureState().modulesUi;
    const mc = ui.moveConfirm;
    if (!mc) return "";
    const macro = aaMacroById(mc.macroId) || { id: mc.macroId, title: "", batch: "", calibrated: false, review: false };
    const toMod = aaModuleById(mc.toId) || ui.draft || { id: mc.toId, name: "当前模块", color: "blue" };
    const fromMod = aaModuleById(mc.fromId) || { id: mc.fromId, name: mc.fromId, color: "blue" };
    const fromStats = aaModuleStats(fromMod);
    const toStats = aaModuleStats(toMod);
    const toName = aaStr(toMod.name) || aaStr(toMod.id) || "当前模块";
    const fromName = aaStr(fromMod.name) || aaStr(fromMod.id) || "原模块";
    const macroTitle = aaStr(macro.title) || aaStr(mc.macroId);
    const toPhrase = aaModPhrase(toName);
    const fromPhrase = aaModPhrase(fromName);
    return '<div class="modal-backdrop aa-modal" data-aa-modal="1" data-modal="aa-move" role="dialog" aria-modal="true" aria-labelledby="aa-move-title">' +
      '<div class="modal-card aa-confirm-modal aa-move-modal">' +
        '<div class="aa-modal-head"><div class="aa-confirm-head-copy"><span class="aa-confirm-icon amber" aria-hidden="true">!</span><div><div class="aa-modal-kicker">功能模块 · 宏归属变更确认</div><h2 class="aa-modal-title" id="aa-move-title">将宏移入' + esc(toPhrase) + '？</h2></div></div><button type="button" class="aa-icon-btn" data-action="aa-move-cancel" aria-label="取消移动">×</button></div>' +
        '<div class="aa-small"><span class="mono">' + esc(aaStr(mc.macroId)) + '</span>「' + esc(macroTitle) + '」目前已属于' + esc(fromPhrase) + '。移入' + esc(toPhrase) + ' 后，它将从' + esc(fromPhrase) + ' 移除，不会同时存在于两个模块。</div>' +
        '<div class="aa-move-visual">' +
          '<div class="aa-move-card"><span class="' + aaModuleBadgeClass(fromMod.color) + '" aria-hidden="true">' + esc(aaFirstChar(fromName)) + '</span><div><strong>' + esc(fromPhrase) + '</strong><div class="aa-small aa-soft">移出后 · ' + Math.max(0, fromStats.macros - 1) + ' 个宏</div></div></div>' +
          '<span class="aa-move-arrow" aria-hidden="true">→</span>' +
          '<div class="aa-move-card aa-move-to"><span class="' + aaModuleBadgeClass(toMod.color) + '" aria-hidden="true">' + esc(aaFirstChar(toName)) + '</span><div><strong>' + esc(toPhrase) + '</strong><div class="aa-small aa-soft">移入后 · ' + (toStats.macros + 1) + ' 个宏</div></div></div>' +
          '<span class="aa-move-effect aa-small"><span class="dot amber"></span> 保存后生效</span>' +
        '</div>' +
        '<div class="aa-confirm-bottom"><span class="aa-small aa-soft">● 不会修改账号分配或每次运行的并发</span>' +
          '<div class="aa-modal-actions"><button type="button" class="secondary-btn modal-btn" data-action="aa-move-cancel" data-autofocus>取消</button><button type="button" class="primary-btn modal-btn" data-action="aa-move-confirm">移入' + esc(toPhrase) + '</button></div>' +
        '</div>' +
      '</div></div>';
  }
  function aaRenderDeleteModal() {
    const ui = aaEnsureState().modulesUi;
    const dc = ui.deleteConfirm;
    if (!dc) return "";
    const blocked = dc.refs > 0;
    return '<div class="modal-backdrop aa-modal" data-aa-modal="1" data-modal="aa-delete" role="dialog" aria-modal="true" aria-labelledby="aa-delete-title">' +
      '<div class="modal-card aa-confirm-modal">' +
        '<div class="aa-modal-head"><div class="aa-confirm-head-copy"><span class="aa-confirm-icon ' + (blocked ? "red" : "amber") + '" aria-hidden="true">' + (blocked ? "!" : "?") + '</span><div><div class="aa-modal-kicker">功能模块 · 删除前引用检查</div><h2 class="aa-modal-title" id="aa-delete-title">' + (blocked ? "无法删除" + esc(aaModPhrase(dc.name)) : "删除" + esc(aaModPhrase(dc.name)) + "？") + '</h2></div></div><button type="button" class="aa-icon-btn" data-action="aa-close-delete" aria-label="关闭删除提示">×</button></div>' +
        (blocked
          ? '<div class="aa-small">' + esc(aaModPhrase(dc.name)) + ' 仍包含 <strong>' + esc(String(dc.refs)) + ' 个只读宏</strong>。请先在模块内移出这些只读宏并保存，再删除模块；写入宏不参与功能模块。</div>' +
            '<div class="aa-note-box aa-note-warn"><span class="aa-note-info" aria-hidden="true">!</span><span>删除前会再次检查宏引用；不会自动迁移或丢弃宏归属。</span></div>'
          : '<div class="aa-small">删除后立即生效，模块标识 <span class="mono">' + esc(dc.id) + '</span> 将从目录与运行配置的可选模块中移除；历史运行日志不受影响。</div>' +
            '<div class="aa-note-box"><span class="aa-note-info" aria-hidden="true">i</span><span>账号分配与并发配置不随模块删除而改变。</span></div>') +
        (dc.error ? '<div class="aa-inline-error" role="alert">' + esc(dc.error) + '</div>' : "") +
        '<div class="aa-confirm-bottom"><span class="aa-small aa-soft">● 删除不会修改账号、并发或运行日志</span>' +
          '<div class="aa-modal-actions">' +
            (blocked
              ? '<button type="button" class="primary-btn modal-btn" data-action="aa-close-delete" data-autofocus>知道了</button>'
              : '<button type="button" class="secondary-btn modal-btn" data-action="aa-close-delete" data-autofocus' + (dc.busy ? " disabled" : "") + '>取消</button><button type="button" class="danger-btn modal-btn" data-action="aa-confirm-delete"' + (dc.busy ? " disabled" : "") + '>' + (dc.busy ? "正在删除…" : "确认删除") + '</button>') +
          '</div>' +
        '</div>' +
      '</div></div>';
  }
  function aaRenderRestoreModal() {
    const assets = aaEnsureState();
    const rc = assets.restoreConfirm;
    if (!rc) return "";
    const current = aaCurrentVersion();
    const currentId = current && current.id ? current.id : rc.fromId || "—";
    const target = aaFindVersion(rc.versionId);
    const targetLabel = aaStr(target.label) || rc.targetLabel || rc.versionId;
    const blocked = aaImportBlocked();
    const title = rc.undo ? "撤销本次导入？" : "恢复版本 " + rc.versionId + "？";
    const desc = rc.undo
      ? "将恢复到导入前自动快照 " + rc.versionId + "（" + targetLabel + "），并生成一条新的回滚版本记录；当前版本仍保留在历史中。"
      : "将把当前生效资产切换到 " + rc.versionId + "（" + targetLabel + "），并生成一条新的回滚版本记录；当前版本仍保留在历史中。";
    return '<div class="modal-backdrop aa-modal" data-aa-modal="1" data-modal="aa-restore-confirm" role="dialog" aria-modal="true" aria-labelledby="aa-restore-title">' +
      '<div class="modal-card confirm-card aa-confirm-modal">' +
        '<div class="aa-modal-head"><div class="aa-confirm-head-copy"><span class="aa-confirm-icon ' + (rc.undo ? "amber" : "blue") + '" aria-hidden="true">' + (rc.undo ? "↺" : "⇄") + '</span><div><div class="aa-modal-kicker">导入与版本 · ' + (rc.undo ? "撤销本次导入" : "恢复历史版本") + '</div><h2 class="aa-modal-title" id="aa-restore-title">' + esc(title) + '</h2></div></div><button type="button" class="aa-icon-btn" data-action="aa-cancel-restore" aria-label="取消恢复版本"' + (rc.busy ? " disabled" : "") + '>×</button></div>' +
        '<div class="aa-small">' + esc(desc) + '</div>' +
        '<div class="aa-restore-flow"><div class="aa-restore-node"><span class="aa-small aa-soft">当前生效版本</span><strong class="mono">' + esc(currentId) + '</strong></div><span class="aa-move-arrow" aria-hidden="true">→</span><div class="aa-restore-node aa-restore-target"><span class="aa-small aa-soft">' + (rc.undo ? "恢复导入前快照" : "恢复目标版本") + '</span><strong class="mono">' + esc(rc.versionId) + '</strong><div class="aa-small aa-soft">' + esc(targetLabel) + '</div></div></div>' +
        '<div class="aa-note-box' + (blocked ? " aa-note-warn" : "") + '"><span class="aa-note-info" aria-hidden="true">' + (blocked ? "!" : "i") + '</span><span>' + (blocked ? "当前有运行中的任务，恢复会被拒绝；请先停止运行后再恢复。历史运行日志与审计不受影响。" : "历史运行日志与审计不受影响；恢复不会删除任何历史版本。存在运行中的任务时不能恢复或撤销。") + '</span></div>' +
        (rc.error ? '<div class="aa-inline-error" role="alert">' + esc(rc.error) + '</div>' : "") +
        '<div class="aa-confirm-bottom"><span class="aa-small aa-soft">● 恢复后会生成一条新的回滚版本记录，不覆盖现有历史</span>' +
          '<div class="aa-modal-actions"><button type="button" class="secondary-btn modal-btn" data-action="aa-cancel-restore" data-autofocus' + (rc.busy ? " disabled" : "") + '>取消</button><button type="button" class="' + (rc.undo ? "danger-btn" : "primary-btn") + ' modal-btn" data-action="aa-confirm-restore"' + (rc.busy || blocked ? " disabled" : "") + ' title="' + esc(blocked ? "请先停止当前运行，再恢复版本" : rc.busy ? "正在恢复，请稍候" : "确认后生成新的回滚版本") + '">' + (rc.busy ? "正在恢复…" : (rc.undo ? "确认撤销并恢复" : "恢复此版本")) + '</button></div>' +
        '</div>' +
      '</div></div>';
  }
  function aaRenderScriptDrawer() {
    const d = aaEnsureState().scriptDrawer;
    if (!d || !d.open) return "";
    const macro = d.macro && typeof d.macro === "object" ? d.macro : null;
    const action = d.action && typeof d.action === "object" ? d.action : null;
    const isRead = macro ? aaIsReadMacro(macro) : true;
    const title = macro ? (aaStr(macro.title) || aaStr(macro.id) || d.macroId) : (d.loading ? "正在读取宏脚本…" : "宏脚本");
    const chipsTop = [];
    if (d.macroId) chipsTop.push(chip(d.macroId, "neutral"));
    if (macro) {
      chipsTop.push(chip(aaStr(macro.batch) || "—", aaBatchKind(macro.batch)));
      chipsTop.push(isRead ? chip("只读", "green") : chip("隔离写入", "purple"));
      if (macro.sourceVersion) chipsTop.push(chip("来源 " + aaStr(macro.sourceVersion), "neutral"));
    }
    let body = "";
    if (d.loading) {
      body = '<div class="aa-inline-empty"><div class="aa-inline-empty-title">正在读取宏脚本…</div><div class="aa-small">' + esc(d.macroId) + '</div></div>';
    } else if (d.error) {
      body = '<div class="aa-inline-empty"><div class="aa-inline-empty-title">无法读取宏脚本</div><div class="aa-inline-error" role="alert">' + esc(d.error) + '</div><div class="aa-inline-empty-actions"><button type="button" class="secondary-btn small-btn" data-action="aa-retry-script" data-value="' + esc(d.macroId) + '">重试</button><button type="button" class="secondary-btn small-btn" data-action="aa-close-script">关闭</button></div></div>';
    } else if (!macro) {
      body = '<div class="aa-inline-empty"><div class="aa-inline-empty-title">未找到宏详情</div><div class="aa-small">该宏可能已被新版本移除，请关闭后刷新数据。</div></div>';
    } else {
      const module = aaFindModuleForMacro(macro);
      const script = aaStr(macro.script);
      const scriptLines = script ? script.replace(/\r\n/g, "\n").split("\n") : [];
      const bound = macro.actionBound !== false || !!macro.actionId && d.action !== null;
      const isWrite = !isRead;
      const boundText = macro.actionId ? "已绑定 " + aaStr(macro.actionId) : "仅宏 · 未命中字典";
      const moduleText = isWrite ? "不进入功能模块" : (module ? aaStr(module.name || module.id) : "未分配模块");
      const kv = (key, value, mono) => '<div class="aa-kv"><span class="aa-kv-key">' + esc(key) + '</span><span class="aa-kv-val' + (mono ? " mono" : "") + '">' + esc(value || "—") + '</span></div>';
      const actionRows = action ? kv("动作名称", aaStr(action.actionName)) + kv("动作性质", aaStr(action.nature)) + kv("动作类型", aaStr(action.actionType)) : "";
      body = '<div class="aa-script-chips chips">' +
          (isRead ? (module ? aaModuleColorChip(module) : chip("未分配模块", "neutral")) : chip("不进模块", "neutral")) +
          aaStateChip(macro.calibrated === true, macro.review === true) +
          chip(boundText, macro.actionId ? "green" : "amber") +
        '</div>' +
        '<div class="aa-script-desc"><div class="aa-detail-kicker">业务说明</div><p>' + esc(aaStr(macro.description) || "暂无业务说明") + '</p></div>' +
        '<div class="aa-kv-grid aa-script-kv">' +
          kv("宏编号", aaStr(macro.id) || d.macroId, true) +
          kv("动作库绑定", boundText) +
          kv("所属模块", moduleText) +
          kv("批次", aaStr(macro.batch)) +
          kv("校准状态", macro.calibrated === true ? "已校准" : "未校准") +
          kv("待复核", macro.review === true ? "是·待复核" : "否") +
          kv("来源版本", aaStr(macro.sourceVersion) || "—", true) +
          kv("脚本行数", String(aaNum(macro.scriptLines, scriptLines.length) || scriptLines.length)) +
          kv("许可标记", aaLicenseText(macro)) +
          actionRows +
        '</div>' +
        (macro.actionId && !action ? '<div class="aa-note-box"><span class="aa-note-info" aria-hidden="true">i</span><span>仅宏：未命中标准动作字典条目，仍可查看脚本与来源版本；该宏不会出现在动作字典绑定中。</span></div>' : "") +
        (isWrite ? '<div class="aa-note-box aa-note-warn"><span class="aa-note-info" aria-hidden="true">i</span><span>隔离写入宏：仅能用于本机 /write-lab 合成对象；不进入宏目录只读卡片与功能模块。</span></div>' : "") +
        '<div class="aa-script-section"><div class="aa-detail-section-head"><span>脚本正文</span><span class="chips">' + chip(scriptLines.length + " 行", "neutral") + chip("只读查看", "blue") + '</span></div>' +
          (scriptLines.length
            ? '<div class="aa-script-block" role="region" aria-label="宏脚本正文，共 ' + scriptLines.length + ' 行，可横向滚动" tabindex="0">' + scriptLines.map((line, index) => '<div class="aa-script-line"><span class="aa-script-ln" aria-hidden="true">' + (index + 1) + '</span><code>' + esc(line) + '</code></div>').join("") + '</div>'
            : '<div class="aa-inline-empty"><div class="aa-small">未提供脚本正文。</div></div>') +
        '</div>' +
        '<div class="aa-small aa-soft">仅查看，不会在此执行脚本；写入宏仅能用于本机 /write-lab 合成对象。</div>';
    }
    return '<div class="modal-backdrop drawer-backdrop aa-modal" data-aa-modal="1" data-modal="aa-script-drawer" role="dialog" aria-modal="true" aria-labelledby="aa-script-title">' +
      '<aside class="drawer-panel aa-script-drawer">' +
        '<div class="drawer-head"><div class="drawer-kicker">动作资产 · 宏脚本</div>' +
          '<div class="drawer-head-row"><div class="chips">' + chipsTop.join("") + '</div><button type="button" class="drawer-close" data-action="aa-close-script" data-autofocus aria-label="关闭宏脚本">×</button></div>' +
          '<h2 class="drawer-title" id="aa-script-title">' + esc(title) + '</h2></div>' +
        '<div class="drawer-body">' + body + '</div>' +
        '<div class="drawer-foot"><button type="button" class="secondary-btn drawer-wide-btn" data-action="aa-close-script">关闭</button></div>' +
      '</aside></div>';
  }
  function aaRenderExtraModals() {
    if (state.page !== "actions") return "";
    return aaRenderScriptDrawer() + aaRenderLeaveModal() + aaRenderMoveModal() + aaRenderDeleteModal() + aaRenderRestoreModal() + aaRenderWizard() + aaRenderPickerModal();
  }

  /* ---------- 交互动作 ---------- */

  function aaOpenScriptDrawer(macroId) {
    if (!macroId) return;
    const assets = aaEnsureState();
    const d = assets.scriptDrawer || {};
    d.open = true;
    d.macroId = macroId;
    d.loading = true;
    d.error = "";
    d.macro = null;
    d.action = null;
    d.returnFocus = typeof describeFocus === "function" ? describeFocus(document.activeElement) : null;
    assets.scriptDrawer = d;
    render();
    aaFetchMacroDetail(macroId);
  }
  async function aaFetchMacroDetail(macroId) {
    const assets = aaEnsureState();
    const d = assets.scriptDrawer;
    if (!d || d.macroId !== macroId) return;
    d.loading = true;
    d.error = "";
    try {
      const data = await aaApi("/api/action-assets/macros/" + encodeURIComponent(macroId));
      if (assets.scriptDrawer !== d || d.macroId !== macroId) return;
      d.macro = data && data.macro && typeof data.macro === "object" ? data.macro : null;
      d.action = data && data.action && typeof data.action === "object" ? data.action : null;
      d.loading = false;
      d.error = "";
      if (!d.macro) d.error = "未找到该宏的脚本详情";
    } catch (error) {
      if (assets.scriptDrawer !== d || d.macroId !== macroId) return;
      d.loading = false;
      d.error = error && error.code === "NOT_FOUND" ? "未找到该宏（可能已被新版本移除）" : aaErrorText(error, "macro");
    }
    if (typeof render === "function") render();
  }
  function aaCloseScriptDrawer() {
    const assets = aaEnsureState();
    const d = assets.scriptDrawer;
    if (!d || !d.open) return;
    const returnFocus = d.returnFocus;
    const macroId = d.macroId;
    assets.scriptDrawer = { open: false, macroId: "", loading: false, error: "", macro: null, action: null, returnFocus: null };
    state.focusRequest = returnFocus || (macroId ? aaSafeIdSelector("aa-open-macro", macroId) : null);
    render();
  }
  function aaSelectDictionaryItem(actionId) {
    const d = aaEnsureState().dict;
    const item = aaArr(d.items).find((row) => row && aaStr(row.actionId || row.id) === actionId);
    if (!item) return;
    d.selected = aaClone(item);
    render();
  }
  function aaCloseDictDetail() {
    const d = aaEnsureState().dict;
    const id = d.selected ? aaStr(d.selected.actionId || d.selected.id) : "";
    d.selected = null;
    state.focusRequest = id ? aaSafeIdSelector("aa-select-dict", id) : null;
    render();
  }
  function aaGotoMacro(macroId) {
    const assets = aaEnsureState();
    assets.dict.selected = null;
    assets.tab = "catalog";
    const f = assets.catalog;
    f.query = aaStr(macroId);
    f.scenario = "";
    f.batch = "all";
    f.module = "all";
    f.reviewOnly = false;
    f.page = 1;
    state.focusRequest = "#aa-catalog-search";
    render();
  }
  function aaSetDictQuery(value, immediate) {
    const d = aaEnsureState().dict;
    d.query = aaStr(value);
    d.page = 1;
    d.selected = null;
    if (aaDictSearchTimer) { clearTimeout(aaDictSearchTimer); aaDictSearchTimer = null; }
    if (immediate) return aaLoadDictionary();
    aaDictSearchTimer = setTimeout(() => { aaDictSearchTimer = null; aaLoadDictionary(); }, 220);
    return null;
  }
  function aaSetDictFilter(key, value) {
    const d = aaEnsureState().dict;
    if (key === "nature") d.nature = aaStr(value);
    else if (key === "module") d.module = aaStr(value);
    else if (key === "binding") d.binding = ["all", "bound", "only", "macroOnly"].includes(value) ? value : "all";
    d.page = 1;
    d.selected = null;
    return aaLoadDictionary();
  }
  async function aaDictPage(page) {
    const d = aaEnsureState().dict;
    const totalPages = Math.max(1, Math.ceil(aaNum(d.total, 0) / Math.max(1, d.limit)));
    const next = Math.min(Math.max(1, aaNum(page, 1)), totalPages);
    if (next === d.page) return;
    d.page = next;
    d.selected = null;
    await aaLoadDictionary();
    state.focusRequest = aaSafeIdSelector("aa-dict-page", next);
    render();
  }
  async function aaClearDictionaryFilters() {
    const d = aaEnsureState().dict;
    d.query = ""; d.nature = ""; d.binding = "all"; d.module = ""; d.page = 1; d.selected = null;
    if (aaDictSearchTimer) { clearTimeout(aaDictSearchTimer); aaDictSearchTimer = null; }
    state.focusRequest = "#aa-dict-search";
    render();
    await aaLoadDictionary();
  }
  function aaCatalogQueryInput(value) {
    const assets = aaEnsureState();
    assets.catalog.query = aaStr(value);
    assets.catalog.page = 1;
    if (!aaPatchCatalogResultsDom()) render();
  }
  function aaCatalogFilterChange(key, value) {
    const assets = aaEnsureState();
    const f = assets.catalog;
    if (key === "reviewOnly") f.reviewOnly = !!value;
    else if (key === "scenario") f.scenario = aaStr(value);
    else if (key === "batch") f.batch = aaStr(value) || "all";
    else if (key === "module") f.module = aaStr(value) || "all";
    f.page = 1;
    render();
  }
  function aaDictQueryInput(value) { aaSetDictQuery(value, false); }
  function aaModuleFieldInput(field, value) {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft || ui.saving) return;
    if (field === "name") ui.draft.name = aaStr(value);
    else if (field === "description") ui.draft.description = aaStr(value);
    else return;
    if (ui.error) ui.error = "";
    aaSyncModuleDirty();
    aaUpdateModuleFormDom();
  }
  function aaUpdateModuleFormDom() {
    try {
      if (typeof document === "undefined" || !document || typeof document.querySelector !== "function") return;
      const ui = aaEnsureState().modulesUi;
      const draft = ui.draft;
      if (!draft) return;
      const chipEl = document.getElementById ? document.getElementById("aa-module-dirty-chip") : null;
      if (chipEl) chipEl.hidden = !ui.dirty;
      const nameTrim = aaStr(draft.name).trim();
      const nameInvalid = !nameTrim || nameTrim.length > 60;
      const saveBtn = document.querySelector('[data-action="aa-module-save"]');
      if (saveBtn) {
        const canSave = ui.dirty && !ui.saving && !nameInvalid;
        saveBtn.disabled = !canSave;
        saveBtn.title = canSave ? "保存模块信息与只读宏归属" : (!ui.dirty ? "没有未保存的修改" : nameInvalid ? "请填写 1–60 个字符的模块名称" : "正在保存");
      }
      const cancelBtn = document.querySelector('[data-action="aa-module-cancel"]');
      if (cancelBtn) {
        const canCancel = ui.dirty || ui.newDraft;
        cancelBtn.disabled = !canCancel;
        cancelBtn.title = canCancel ? "放弃未保存的修改" : "没有未保存的修改";
      }
      const hint = document.getElementById ? document.getElementById("aa-module-name-hint") : null;
      if (hint) {
        hint.textContent = nameInvalid ? "名称不能为空，且不超过 60 个字符" : "1–60 个字符";
        if (hint.classList) hint.classList.toggle("aa-field-bad", nameInvalid);
      }
    } catch (error) { /* DOM 不可用时仅保留状态 */ }
  }
  function aaModuleMacroSearchInput(value) {
    const ui = aaEnsureState().modulesUi;
    if (!ui.draft) return;
    ui.macroSearch = aaStr(value);
    ui.macroPage = 1;
    aaSetHtml("aa-module-macro-wrap", aaRenderModuleMacroTable(ui, !!ui.newDraft));
  }
  function aaPickerSearchInput(value) {
    const ui = aaEnsureState().modulesUi;
    ui.pickerQuery = aaStr(value);
    if (!aaPatchPickerList()) render();
  }
  function aaDiffSearchInput(value) {
    const w = aaEnsureState().wizard;
    if (!w) return;
    w.diffQuery = aaStr(value);
    w.diffPage = 1;
    if (!aaPatchDiffResultsDom()) render();
  }
  function aaHandleTabClick(tab) {
    if (!aaTabValid(tab)) return;
    const assets = aaEnsureState();
    if (assets.tab === tab) { state.focusRequest = aaSafeIdSelector("aa-tab", tab); render(); return; }
    if (assets.modulesUi && assets.modulesUi.dirty) { aaRequestLeave({ type: "tab", tab }); return; }
    aaApplyTab(tab);
  }
  function aaApplyTab(tab) {
    if (!aaTabValid(tab)) return;
    const assets = aaEnsureState();
    assets.tab = tab;
    if (tab === "modules") aaSyncModulesDraftFromOverview(false);
    state.focusRequest = aaSafeIdSelector("aa-tab", tab);
    render();
    if (tab === "dictionary" && !assets.dict.loaded) aaLoadDictionary();
  }
  async function aaReloadAllAndRender() {
    const assets = aaEnsureState();
    assets.error = "";
    await Promise.all([aaLoadOverview(), aaLoadRuns(), aaLoadDictionary()]);
    render();
    if (assets.error) showToast("无法读取动作资产：" + assets.error, "error");
  }
  async function aaLoadActionsPage() {
    if (typeof renderLoading === "function") renderLoading();
    if (typeof stopPolling === "function") stopPolling();
    if (typeof stopAuditPolling === "function") stopAuditPolling();
    state.error = "";
    const assets = aaEnsureState();
    assets.loaded = false;
    assets.error = "";
    try {
      const catalog = await aaApi("/api/sim/catalog");
      state.catalog = catalog;
      if (typeof hydrateDefaults === "function") hydrateDefaults();
    } catch (error) {
      state.error = error && error.message ? error.message : String(error);
      if (typeof renderFatal === "function") { renderFatal(state.error); return; }
    }
    const tasks = [aaLoadOverview(), aaLoadRuns()];
    if (assets.dict.loaded || assets.tab === "dictionary") tasks.push(aaLoadDictionary());
    await Promise.all(tasks);
    if (typeof render === "function") render();
  }
  function aaDispatchAction(action, target, event) {
    const ds = target && target.dataset ? target.dataset : {};
    const value = ds.value || "";
    const dir = ds.dir || "";
    const assets = aaEnsureState();
    switch (action) {
      case "aa-export-disabled": aaExportDisabled(); return true;
      case "aa-reload-overview": aaReloadAllAndRender(); return true;
      case "aa-open-import": aaOpenWizard(); return true;
      case "aa-close-wizard": aaCloseWizard(); return true;
      case "aa-wizard-next": aaWizardNext(); return true;
      case "aa-wizard-back": aaWizardBack(); return true;
      case "aa-wizard-restart": aaRestartWizard(); return true;
      case "aa-wizard-retry-preview": aaLoadPreview({ keepData: false }); return true;
      case "aa-choose-file": {
        const input = typeof document !== "undefined" && document && typeof document.getElementById === "function" ? document.getElementById("aa-pack-input") : null;
        if (input && typeof input.click === "function") input.click();
        return true;
      }
      case "aa-validate-error": {
        const w = assets.wizard;
        if (w) { w.validateErrorIndex = Math.max(0, aaNum(value, 0)); render(); }
        return true;
      }
      case "aa-diff-tab": aaSetDiffTab(value); return true;
      case "aa-diff-page": aaSetDiffPage(value); return true;
      case "aa-toggle-script-diff": aaToggleScriptDiff(value); return true;
      case "aa-diff-clear-search": aaClearDiffSearch(); return true;
      case "aa-preview-apply": aaEnterConfirm(); return true;
      case "aa-confirm-apply": aaConfirmApply(); return true;
      case "aa-tab": aaHandleTabClick(value); return true;
      case "aa-catalog-clear": {
        const f = assets.catalog;
        f.query = ""; f.scenario = ""; f.batch = "all"; f.module = "all"; f.reviewOnly = false; f.page = 1;
        state.focusRequest = "#aa-catalog-search";
        render();
        return true;
      }
      case "aa-catalog-page": {
        const list = aaCatalogFiltered();
        const info = aaCatalogPageInfo(list);
        const next = Math.min(Math.max(1, aaNum(value, 1)), info.totalPages);
        assets.catalog.page = next;
        state.focusRequest = aaSafeIdSelector("aa-catalog-page", next);
        render();
        return true;
      }
      case "aa-open-macro":
      case "aa-open-script": aaOpenScriptDrawer(value); return true;
      case "aa-close-script": aaCloseScriptDrawer(); return true;
      case "aa-retry-script": {
        const d = assets.scriptDrawer;
        if (d && d.macroId) {
          d.loading = true; d.error = ""; d.macro = null; d.action = null;
          render();
          aaFetchMacroDetail(d.macroId);
        }
        return true;
      }
      case "aa-select-dict": aaSelectDictionaryItem(value); return true;
      case "aa-close-dict-detail": aaCloseDictDetail(); return true;
      case "aa-dict-page": aaDictPage(value); return true;
      case "aa-dict-retry": aaLoadDictionary(); return true;
      case "aa-dict-clear": aaClearDictionaryFilters(); return true;
      case "aa-goto-macro": aaGotoMacro(value); return true;
      case "aa-module-new": aaStartNewModule(); return true;
      case "aa-select-module": aaSelectModule(value); return true;
      case "aa-module-move": aaReorderModule(value, dir); return true;
      case "aa-module-save": aaSaveModule(); return true;
      case "aa-module-cancel": aaCancelModuleEdit(); return true;
      case "aa-module-delete": aaAskDeleteModule(); return true;
      case "aa-close-delete": aaCloseDeleteConfirm(); return true;
      case "aa-confirm-delete": aaConfirmDeleteModule(); return true;
      case "aa-open-picker": aaOpenPicker(); return true;
      case "aa-close-picker": aaClosePicker(); return true;
      case "aa-picker-add": aaPickerAddMacro(value); return true;
      case "aa-picker-remove": aaPickerRemoveMacro(value); return true;
      case "aa-module-remove-macro": aaRemoveMacroFromDraft(value); return true;
      case "aa-module-remove-selected": aaRemoveSelectedMacros(); return true;
      case "aa-module-macro-page": {
        const ui = assets.modulesUi;
        const info = aaModuleMacroPageInfo(ui);
        ui.macroPage = Math.min(Math.max(1, aaNum(value, 1)), info.totalPages);
        state.focusRequest = aaSafeIdSelector("aa-module-macro-page", ui.macroPage);
        render();
        return true;
      }
      case "aa-leave-cancel": aaCancelLeaveConfirm(); return true;
      case "aa-leave-confirm": aaConfirmLeaveConfirm(); return true;
      case "aa-move-cancel": aaCancelMove(); return true;
      case "aa-move-confirm": aaConfirmMove(); return true;
      case "aa-ask-restore": aaAskRestore(value); return true;
      case "aa-undo-import": aaAskUndoImport(); return true;
      case "aa-confirm-restore": aaConfirmRestore(); return true;
      case "aa-cancel-restore": aaCloseRestore(); return true;
      case "aa-success-goto": aaSuccessGoto(value); return true;
      case "aa-focus-history": aaFocusHistory(); return true;
      case "aa-dismiss-last-import": assets.lastImport = null; render(); return true;
      default: return false;
    }
  }

  /* ---------- 事件委托 ---------- */

  document.addEventListener("click", function (event) {
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl) return;
    const backdrop = targetEl.classList && targetEl.classList.contains("modal-backdrop") && targetEl.dataset && targetEl.dataset.aaModal === "1" ? targetEl : null;
    if (backdrop) {
      const kind = backdrop.dataset.modal || "";
      if (kind === "aa-wizard") aaCloseWizard();
      else if (kind === "aa-script-drawer") aaCloseScriptDrawer();
      else if (kind === "aa-macro-picker") aaClosePicker();
      else if (kind === "aa-leave") aaCancelLeaveConfirm();
      else if (kind === "aa-move") aaCancelMove();
      else if (kind === "aa-delete") aaCloseDeleteConfirm();
      else if (kind === "aa-restore-confirm") aaCloseRestore();
      return;
    }
    if (state.page !== "actions") return;
    const navLink = targetEl.closest("a.nav-item, a.brand");
    if (navLink && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      if (aaEnsureState().modulesUi.dirty) {
        const href = typeof navLink.getAttribute === "function" ? navLink.getAttribute("href") : "";
        if (href && href.charAt(0) !== "#") { event.preventDefault(); aaRequestLeave({ type: "href", href }); return; }
      }
    }
    const target = targetEl.closest("[data-action]");
    if (!target) return;
    const action = target.dataset && target.dataset.action ? target.dataset.action : "";
    if (action.indexOf("aa-") !== 0) return;
    if (target.disabled || (typeof target.getAttribute === "function" && target.getAttribute("aria-disabled") === "true")) return;
    event.preventDefault();
    aaDispatchAction(action, target, event);
  });

  document.addEventListener("input", function (event) {
    if (state.page !== "actions") return;
    const target = event.target;
    if (!target || !target.id) return;
    if (target.id === "aa-catalog-search") { aaCatalogQueryInput(target.value); return; }
    if (target.id === "aa-dict-search") { aaDictQueryInput(target.value); return; }
    if (target.id === "aa-module-name") { aaModuleFieldInput("name", target.value); return; }
    if (target.id === "aa-module-desc") { aaModuleFieldInput("description", target.value); return; }
    if (target.id === "aa-module-macro-search") { aaModuleMacroSearchInput(target.value); return; }
    if (target.id === "aa-picker-search") { aaPickerSearchInput(target.value); return; }
    if (target.id === "aa-diff-search") { aaDiffSearchInput(target.value); return; }
  });

  document.addEventListener("change", function (event) {
    if (state.page !== "actions") return;
    const target = event.target;
    if (!target) return;
    const assets = aaEnsureState();
    const ds = target.dataset || {};
    if (target.id === "aa-catalog-scenario") { aaCatalogFilterChange("scenario", target.value); return; }
    if (target.id === "aa-catalog-batch") { aaCatalogFilterChange("batch", target.value); return; }
    if (target.id === "aa-catalog-module") { aaCatalogFilterChange("module", target.value); return; }
    if (target.id === "aa-catalog-review") { aaCatalogFilterChange("reviewOnly", !!target.checked); return; }
    if (target.id === "aa-dict-nature") { aaSetDictFilter("nature", target.value); return; }
    if (target.id === "aa-dict-binding") { aaSetDictFilter("binding", target.value); return; }
    if (target.id === "aa-dict-module") { aaSetDictFilter("module", target.value); return; }
    if (target.id === "aa-module-color") {
      const ui = assets.modulesUi;
      if (ui.draft) {
        ui.draft.color = AA_MODULE_COLORS[target.value] ? target.value : "blue";
        aaSyncModuleDirty();
        render();
      }
      return;
    }
    if (target.id === "aa-desensitized") {
      const w = assets.wizard;
      if (w) { w.desensitized = !!target.checked; w.error = ""; render(); }
      return;
    }
    if (target.id === "aa-confirm-removals") { aaSetRemoveConfirmed(!!target.checked); return; }
    if (target.id === "aa-pack-input") {
      const file = target.files && target.files[0];
      try { target.value = ""; } catch (error) { /* ignore */ }
      if (file) aaAcceptFile(file);
      return;
    }
    if (ds.aaMode) { aaSetImportMode(target.value); return; }
    if (target.id === "aa-picker-filter") {
      const ui = assets.modulesUi;
      ui.pickerFilter = ["all", "unassigned", "this", "other"].includes(target.value) ? target.value : "all";
      aaPatchPickerList();
      return;
    }
    if (ds.aaModuleCheck) {
      const ui = assets.modulesUi;
      aaToggleModuleMacroSelection(ds.value || "", !!target.checked);
      try {
        if (typeof document !== "undefined" && document && typeof document.querySelector === "function") {
          const btn = document.querySelector('[data-action="aa-module-remove-selected"]');
          const count = Object.keys(ui.macroSelection || {}).filter((id) => ui.macroSelection[id]).length;
          if (btn) {
            btn.disabled = count === 0 || ui.saving;
            btn.textContent = "移出所选" + (count ? "（" + count + "）" : "");
            btn.title = count ? "移出已勾选的 " + count + " 个宏（保存后生效）" : "先勾选要移出的宏";
          }
        }
      } catch (error) { /* ignore */ }
      return;
    }
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      const assets = aaEnsureState();
      const ui = assets.modulesUi;
      if (ui.leaveConfirm) { event.preventDefault(); aaCancelLeaveConfirm(); return; }
      if (ui.moveConfirm) { event.preventDefault(); aaCancelMove(); return; }
      if (ui.deleteConfirm) { event.preventDefault(); aaCloseDeleteConfirm(); return; }
      if (assets.restoreConfirm) { event.preventDefault(); aaCloseRestore(); return; }
      if (assets.scriptDrawer.open) { event.preventDefault(); aaCloseScriptDrawer(); return; }
      if (ui.pickerOpen) { event.preventDefault(); aaClosePicker(); return; }
      if (assets.wizard) { event.preventDefault(); aaCloseWizard(); return; }
      return;
    }
    if (state.page !== "actions") return;
    const target = event.target;
    if (target && typeof target.getAttribute === "function" && target.getAttribute("data-aa-key") === "1" && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      aaDispatchAction(target.dataset.action || "", target, event);
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      const assets = aaEnsureState();
      if (assets.tab !== "modules" || assets.wizard || assets.restoreConfirm) return;
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const tag = active && active.tagName ? active.tagName : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const ui = assets.modulesUi;
      if (!ui.draft || ui.newDraft || !ui.draft.id) return;
      event.preventDefault();
      aaReorderModule(ui.draft.id, event.key === "ArrowUp" ? "up" : "down");
    }
  });

  function aaHandleDragStart(event) {
    const target = event.target && typeof event.target.closest === "function" ? event.target.closest(".aa-drag-handle") : null;
    if (!target) return;
    const item = target.closest(".aa-mod-item");
    if (!item || !item.dataset.moduleId) return;
    aaModuleDragId = item.dataset.moduleId;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      try { event.dataTransfer.setData("text/plain", aaModuleDragId); } catch (error) { /* ignore */ }
    }
    if (item.classList) item.classList.add("dragging");
  }
  function aaHandleDragOver(event) {
    if (!aaModuleDragId) return;
    const item = event.target && typeof event.target.closest === "function" ? event.target.closest(".aa-mod-item") : null;
    if (!item) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const list = item.parentElement;
    if (list && typeof list.querySelectorAll === "function") {
      Array.from(list.querySelectorAll(".aa-mod-item")).forEach((el) => {
        if (el.classList) el.classList.toggle("drop-target", el === item && (el.dataset.moduleId || "") !== aaModuleDragId);
      });
    }
  }
  function aaHandleDrop(event) {
    if (!aaModuleDragId) return;
    const item = event.target && typeof event.target.closest === "function" ? event.target.closest(".aa-mod-item") : null;
    if (!item) return;
    event.preventDefault();
    const targetId = item.dataset.moduleId || "";
    const dragId = aaModuleDragId;
    aaModuleDragId = "";
    if (item.classList) item.classList.remove("drop-target");
    if (!targetId || !dragId || targetId === dragId) return;
    const ids = aaAllModules().map((m) => m.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, dragId);
    aaApplyModuleOrder(ids, dragId);
  }
  function aaHandleDragEnd() {
    aaModuleDragId = "";
    try {
      if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
        Array.from(document.querySelectorAll(".aa-mod-item")).forEach((el) => { if (el.classList) el.classList.remove("dragging", "drop-target"); });
      }
    } catch (error) { /* ignore */ }
  }
  document.addEventListener("dragstart", aaHandleDragStart);
  document.addEventListener("dragover", aaHandleDragOver);
  document.addEventListener("drop", aaHandleDrop);
  document.addEventListener("dragend", aaHandleDragEnd);

  window.addEventListener("focus", function () {
    if (state.page !== "actions" || aaEnsureState().wizard) return;
    const before = aaImportBlocked();
    const overviewWasActive = aaOverviewRunningCount() > 0;
    aaLoadRuns().then(async () => {
      if (overviewWasActive && !aaActiveRuns().length) await aaLoadOverview({ silent: true });
      const after = aaImportBlocked();
      if (state.page === "actions" && !aaEnsureState().wizard && before !== after) render();
    }).catch(function () { /* ignore */ });
  });

  window.addEventListener("beforeunload", function (event) {
    if (state.page === "actions" && aaEnsureState().modulesUi && aaEnsureState().modulesUi.dirty) {
      event.preventDefault();
      event.returnValue = "";
      return "";
    }
  });

  /* ---------- 接入现有渲染与页面入口 ---------- */

  function aaAfterRender() {
    try {
      if (typeof document === "undefined" || !document) return;
      const hasModal = typeof document.querySelector === "function" && !!document.querySelector(".aa-modal");
      const rootEl = document.documentElement;
      const body = document.body;
      if (rootEl && rootEl.classList) rootEl.classList.toggle("aa-scroll-lock", hasModal);
      if (body && body.classList) body.classList.toggle("aa-scroll-lock", hasModal);
    } catch (error) { /* DOM 不可用时忽略 */ }
  }

  const aaPreviousRender = typeof window.render === "function" ? window.render : null;
  if (aaPreviousRender) {
    window.render = function aaRenderWrapped() {
      const result = aaPreviousRender.apply(this, arguments);
      aaAfterRender();
      return result;
    };
  }
  const aaPreviousRenderModals = typeof window.renderModals === "function" ? window.renderModals : null;
  window.renderModals = function aaRenderModalsWrapped() {
    let html = aaPreviousRenderModals ? aaPreviousRenderModals.apply(this, arguments) : "";
    if (state.page === "actions") html += aaRenderExtraModals();
    return html;
  };
  const aaPreviousRenderHeader = typeof window.renderHeader === "function" ? window.renderHeader : null;
  if (aaPreviousRenderHeader) {
    window.renderHeader = function aaRenderHeaderWrapped() {
      let html = aaPreviousRenderHeader.apply(this, arguments);
      if (state.page === "actions") {
        const overview = aaOverview();
        const version = overview && overview.currentVersion;
        if (version && version.id) {
          const insert = '<span class="hdr-chip aa-version-chip" title="当前动作资产版本">' + dot("blue") + '<span>' + esc(aaStr(version.id)) + '</span></span>';
          const marker = '<span class="hdr-chip guard';
          const index = html.indexOf(marker);
          if (index >= 0) html = html.slice(0, index) + insert + html.slice(index);
        }
      }
      return html;
    };
  }
  window.renderActionsPage = aaRenderActionsPage;
  window.loadActionsPage = aaLoadActionsPage;

  window.__aa = {
    state: aaEnsureState,
    defaultState: aaDefaultAssetsState,
    overviewCounts: aaOverviewCounts,
    isImportBlocked: aaImportBlocked,
    activeRuns: aaActiveRuns,
    loadActionsPage: aaLoadActionsPage,
    renderActionsPage: aaRenderActionsPage,
    renderExtraModals: aaRenderExtraModals,
    renderScriptDrawer: aaRenderScriptDrawer,
    renderWizard: aaRenderWizard,
    renderModulesTab: aaRenderModulesTab,
    renderVersionsTab: aaRenderVersionsTab,
    renderDictionaryTab: aaRenderDictionaryTab,
    renderCatalogTab: aaRenderCatalogTab,
    renderEmptyState: aaRenderEmptyState,
    loadOverview: aaLoadOverview,
    loadRuns: aaLoadRuns,
    loadDictionary: aaLoadDictionary,
    reloadAllAndRender: aaReloadAllAndRender,
    reloadAfterAssetChange: aaReloadAfterAssetChange,
    openWizard: aaOpenWizard,
    openWizardNow: aaOpenWizardNow,
    closeWizard: aaCloseWizard,
    restartWizard: aaRestartWizard,
    acceptFile: aaAcceptFile,
    validateWizard: aaValidateWizard,
    wizardNext: aaWizardNext,
    backWizard: aaWizardBack,
    loadPreview: aaLoadPreview,
    setImportMode: aaSetImportMode,
    setRemoveConfirmed: aaSetRemoveConfirmed,
    enterConfirm: aaEnterConfirm,
    confirmApply: aaConfirmApply,
    setDiffTab: aaSetDiffTab,
    setDiffPage: aaSetDiffPage,
    toggleScriptDiff: aaToggleScriptDiff,
    setDiffQuery: aaDiffSearchInput,
    clearDiffSearch: aaClearDiffSearch,
    previewRemoveCount: aaPreviewRemoveCount,
    openScriptDrawer: aaOpenScriptDrawer,
    closeScriptDrawer: aaCloseScriptDrawer,
    fetchMacroDetail: aaFetchMacroDetail,
    selectDictItem: aaSelectDictionaryItem,
    closeDictDetail: aaCloseDictDetail,
    gotoMacro: aaGotoMacro,
    setDictQuery: aaSetDictQuery,
    setDictFilter: aaSetDictFilter,
    dictPage: aaDictPage,
    clearDictFilters: aaClearDictionaryFilters,
    setCatalogQuery: aaCatalogQueryInput,
    setCatalogFilter: aaCatalogFilterChange,
    startNewModule: aaStartNewModule,
    selectModule: aaSelectModule,
    cancelModuleEdit: aaCancelModuleEdit,
    setModuleField: aaModuleFieldInput,
    saveModule: aaSaveModule,
    removeMacroFromDraft: aaRemoveMacroFromDraft,
    toggleModuleMacroSelection: aaToggleModuleMacroSelection,
    removeSelectedMacros: aaRemoveSelectedMacros,
    setModuleMacroSearch: aaModuleMacroSearchInput,
    openPicker: aaOpenPicker,
    closePicker: aaClosePicker,
    pickerAddMacro: aaPickerAddMacro,
    pickerRemoveMacro: aaPickerRemoveMacro,
    setPickerQuery: aaPickerSearchInput,
    setPickerFilter: function (value) { aaEnsureState().modulesUi.pickerFilter = ["all", "unassigned", "this", "other"].includes(value) ? value : "all"; aaPatchPickerList(); },
    confirmMove: aaConfirmMove,
    cancelMove: aaCancelMove,
    reorderModule: aaReorderModule,
    applyModuleOrder: aaApplyModuleOrder,
    askDeleteModule: aaAskDeleteModule,
    closeDeleteConfirm: aaCloseDeleteConfirm,
    confirmDeleteModule: aaConfirmDeleteModule,
    leaveCancel: aaCancelLeaveConfirm,
    leaveConfirm: aaConfirmLeaveConfirm,
    askRestore: aaAskRestore,
    askUndoImport: aaAskUndoImport,
    closeRestore: aaCloseRestore,
    confirmRestore: aaConfirmRestore,
    successGoto: aaSuccessGoto,
    focusHistory: aaFocusHistory,
    handleTabClick: aaHandleTabClick,
    applyTab: aaApplyTab,
    dispatchAction: aaDispatchAction,
    patchDictionaryDom: aaPatchDictionaryDom,
    syncDictFilterOptionsDom: aaSyncDictFilterOptionsDom,
    dictFilterOptions: function () { return { nature: aaDictNatureOptions(), binding: aaDictBindingOptions(), module: aaDictModuleOptions() }; },
    patchCatalogDom: aaPatchCatalogResultsDom,
    patchDiffDom: aaPatchDiffResultsDom,
    syncModulesDraftFromOverview: aaSyncModulesDraftFromOverview,
    syncModuleDirty: aaSyncModuleDirty,
    dirtyChangeCount: aaDirtyChangeCount,
    moduleStats: aaModuleStats,
    formatBytes: aaFormatBytes,
    formatDateTime: aaFormatDateTime,
    afterRender: aaAfterRender,
  };
})();
