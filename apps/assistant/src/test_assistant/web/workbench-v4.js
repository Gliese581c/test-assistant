/* 三卡工作台 v4（模块并发版）：日常只读活跃 / 常驻活跃 / 隔离写入实验。挂在 app.js 之后加载，复用其全局状态与工具。 */
(function () {
  "use strict";
  const CARD_KEYS = ["daily", "resident", "write"];
  const CARD_SCENARIO = { daily: "daily-readonly", resident: "resident-active", write: "write-isolated" };
  const CARD_SCENARIO_REV = { "daily-readonly": "daily", "resident-active": "resident", "write-isolated": "write" };
  const CARD_PREF_KEY = "trajectory-card-configs-v2";
  const RESIDENT_MIN_MS = 29 * 60 * 1000;
  const RESIDENT_MAX_MS = 31 * 60 * 1000;
  const WRITE_TYPE_ORDER = ["新增/创建/复制/添加", "修改/保存/扩展", "修订/升版", "检出/检入/取消检出", "删除/移除/解除关联"];
  const ACCOUNT_MATCH_EXTENSIONS = [".xlsx", ".xls", ".csv", ".tsv"];
  const ACCOUNT_MATCH_MAX_BYTES = 5 * 1024 * 1024;
  const UPDATE_PHASES = ["idle", "checking", "up-to-date", "available", "downloading", "verifying", "ready", "installing", "error"];
  const UPDATE_POLL_INTERVAL_MS = 2000;
  const UPDATE_RELEASE_NOTES_MAX = 4000;

  state.activeCard = state.activeCard || "daily";
  state.cardConfig = state.cardConfig || {};
  if (!state.cardConfig.write || typeof state.cardConfig.write !== "object") state.cardConfig.write = emptyWriteConfig();
  state.cardConfigUi = state.cardConfigUi || {};
  Object.assign(state.cardConfigUi, { open: false, card: null, draft: null, showMacroList: false, macroSearch: "", accounts: null, accountsLoading: false, accountsError: "", accountSearch: "", macroModuleId: "", accountModuleId: "", moduleMacroSearch: "", accountPasteModuleId: "", accountPasteText: "", accountBatchBusy: false, accountBatchError: "", accountBatchResult: null, accountBatchUndo: null, accountBatchToken: 0 }, state.cardConfigUi);
  state.resident = state.resident || null;
  state.residentPollTimer = state.residentPollTimer || null;
  state.residentConfirm = state.residentConfirm || null;
  state.residentResumeConfirm = state.residentResumeConfirm || null;
  state.concurrencyUi = state.concurrencyUi || { open: false, value: "", busy: false, error: "" };
  state.diagnosticsUi = state.diagnosticsUi || { open: false, loading: false, data: null, error: "" };
  state.targetUi = state.targetUi || { open: false, value: "", error: "", busy: false };
  state.cardConfigLoaded = state.cardConfigLoaded || false;
  state.moduleAccounts = state.moduleAccounts || null;
  state.dailySampleDetail = state.dailySampleDetail || null;
  state.updateUi = Object.assign({ supported: false, state: null, subscribed: false, unsubscribe: null, subscribeToken: 0, updaterRef: null, disposed: false, modalOpen: false, dismissedVersion: "", returnFocus: null, busyAction: "", manualChecking: false, manualError: "", actionError: "", installMessage: "", installAccepted: false, pollTimer: null, lastPhase: "" }, state.updateUi || {});

  function cssEscape(value) { return (window.CSS && typeof window.CSS.escape === "function") ? window.CSS.escape(String(value)) : String(value).replace(/["\\]/g, "\\$&"); }
  function cardConfigFor(card) { return state.cardConfig[card]; }

  // ---- Catalog helpers --------------------------------------------------
  function catalogBatches() { return (state.catalog && state.catalog.macros && state.catalog.macros.batches) || []; }
  function batchById(id) { return catalogBatches().find((item) => item.id === id) || null; }
  function readCoreMacros() { const b = batchById("G0P0P1"); return (b && b.macros) || []; }
  function readP2Macros() { const b = batchById("P2"); return (b && b.macros) || []; }
  function writeMacros() { const b = batchById("write"); return (b && b.macros) || []; }
  function moduleDefs() {
    const list = state.catalog && Array.isArray(state.catalog.modules) ? state.catalog.modules.slice() : [];
    return list.filter((item) => item && typeof item.id === "string").sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
  }
  function moduleDef(id) { return moduleDefs().find((item) => item.id === id) || null; }
  function moduleLimits() {
    const raw = (state.catalog && state.catalog.moduleLimits) || {};
    const maxAccounts = Number.isInteger(raw.maxAccounts) && raw.maxAccounts > 0 ? Math.min(64, raw.maxAccounts) : 64;
    const maxConcurrencyTotal = Number.isInteger(raw.maxConcurrencyTotal) && raw.maxConcurrencyTotal > 0 ? Math.min(64, raw.maxConcurrencyTotal) : 64;
    return { maxAccounts, maxConcurrencyTotal };
  }
  function moduleMacroIds(def, card) {
    if (!def) return [];
    const raw = card === "resident" ? def.calibratedMacroIds : def.macroIds;
    return Array.isArray(raw) ? raw.slice() : [];
  }
  function moduleReviewMacroIds(def, card) {
    const review = Array.isArray(def && def.reviewMacroIds) ? def.reviewMacroIds : [];
    const allowed = new Set(moduleMacroIds(def, card));
    return review.filter((id) => allowed.has(id));
  }
  function macroLookup() {
    const map = new Map();
    const add = (macro) => { if (macro && macro.id && !map.has(macro.id)) map.set(macro.id, macro); };
    const catalog = state.catalog || {};
    if (catalog.macros && Array.isArray(catalog.macros.enabled)) catalog.macros.enabled.forEach(add);
    catalogBatches().forEach((batch) => (batch.macros || []).forEach(add));
    return map;
  }
  function allowedMacros(card) {
    if (card === "write") return writeMacros();
    const ids = [];
    moduleDefs().forEach((def) => moduleMacroIds(def, card).forEach((id) => { if (!ids.includes(id)) ids.push(id); }));
    if (ids.length) { const lookup = macroLookup(); return ids.map((id) => lookup.get(id) || { id, title: id, batch: "", code: "x" }); }
    if (card === "resident") return readCoreMacros();
    return readCoreMacros().concat(readP2Macros());
  }
  function macroGroups(card) {
    if (card === "write") {
      const map = new Map();
      writeMacros().forEach((macro) => { const key = macro.actionType || "写入"; if (!map.has(key)) map.set(key, []); map.get(key).push(macro); });
      return Array.from(map, ([key, macros]) => ({ key, label: key, count: macros.length, macros, disabled: false })).sort((a, b) => { const ai = WRITE_TYPE_ORDER.indexOf(a.label); const bi = WRITE_TYPE_ORDER.indexOf(b.label); return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi); });
    }
    const core = readCoreMacros();
    const groups = ["G0", "P0", "P1"].map((batch) => { const macros = core.filter((m) => m.batch === batch); return { key: batch, label: batch, count: macros.length, macros, disabled: false }; });
    const p2 = readP2Macros();
    groups.push({ key: "P2", label: "P2", count: p2.length, macros: p2, disabled: card === "resident" });
    return groups;
  }
  function moduleGroups(def, card) {
    const calibrated = Array.isArray(def.calibratedMacroIds) ? def.calibratedMacroIds.slice() : [];
    const all = Array.isArray(def.macroIds) ? def.macroIds.slice() : [];
    const calSet = new Set(calibrated);
    const p2 = all.filter((id) => !calSet.has(id));
    const groups = [];
    if (calibrated.length) groups.push({ key: "calibrated", label: "已校准 G0/P0/P1", macros: calibrated, disabled: false, status: "已校准" });
    if (p2.length) groups.push({ key: "P2", label: "P2 待校准", macros: p2, disabled: card === "resident", status: "待校准" });
    return groups;
  }

  // ---- Account pool -----------------------------------------------------
  function rawAccounts() {
    if (Array.isArray(state.moduleAccounts)) return state.moduleAccounts;
    return state.cardConfigUi && Array.isArray(state.cardConfigUi.accounts) ? state.cardConfigUi.accounts : [];
  }
  function accountPool() {
    return rawAccounts().filter((account) => account && typeof account.userId === "string" && account.userId.trim());
  }
  function accountIdsPool() {
    const ids = [];
    accountPool().forEach((account) => { const id = account.userId.trim(); if (!ids.includes(id)) ids.push(id); });
    return ids;
  }
  function accountById(id) { return accountPool().find((account) => account.userId === id) || null; }
  async function loadModuleAccounts() {
    try {
      const payload = await api("/api/accounts");
      const list = Array.isArray(payload && payload.accounts) ? payload.accounts : [];
      state.moduleAccounts = list;
      state.cardConfigUi.accounts = list;
      state.cardConfigUi.accountsError = "";
    } catch (error) {
      // Keep the last good pool (or null) so a transient read failure cannot sanitize and erase saved module account selections.
      state.cardConfigUi.accountsError = error.message || String(error);
    }
    return state.moduleAccounts;
  }

  // ---- Module config shape ----------------------------------------------
  function cloneModules(modules) {
    return (Array.isArray(modules) ? modules : []).map((m) => ({ moduleId: m && m.moduleId, enabled: !!(m && m.enabled), macroIds: Array.isArray(m && m.macroIds) ? m.macroIds.slice() : [], userIds: Array.isArray(m && m.userIds) ? m.userIds.slice() : [], concurrency: Number(m && m.concurrency) }));
  }
  function normalizeModuleEntry(raw, def, card) {
    const allowed = moduleMacroIds(def, card);
    const allowedSet = new Set(allowed);
    const source = raw && typeof raw === "object" ? raw : {};
    let macroIds;
    if (Array.isArray(source.macroIds)) { const seen = new Set(); macroIds = []; source.macroIds.forEach((id) => { if (allowedSet.has(id) && !seen.has(id)) { seen.add(id); macroIds.push(id); } }); }
    else macroIds = [];
    let userIds = [];
    if (Array.isArray(source.userIds)) { const seen = new Set(); source.userIds.forEach((id) => { if (typeof id === "string" && id.trim() && !seen.has(id.trim())) { seen.add(id.trim()); userIds.push(id.trim()); } }); }
    let concurrency = Number(source.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1) concurrency = 1;
    concurrency = Math.min(64, concurrency);
    if (!userIds.length) concurrency = 1;
    return { moduleId: def.id, enabled: userIds.length > 0, macroIds, userIds, concurrency };
  }
  function normalizeModules(rawModules, card) {
    return moduleDefs().map((def) => normalizeModuleEntry(Array.isArray(rawModules) ? rawModules.find((m) => m && m.moduleId === def.id) : null, def, card));
  }
  function collectModuleAccounts(modules) {
    const union = new Set();
    (modules || []).forEach((m) => { if (m && Array.isArray(m.userIds)) m.userIds.forEach((id) => { if (typeof id === "string" && id.trim()) union.add(id.trim()); }); });
    return union;
  }
  function countModuleAccounts(modules) { return collectModuleAccounts(modules).size; }
  function sanitizeModuleAccounts(modules, pool) {
    const allowed = new Set(pool); const union = new Set(); const maxAccounts = moduleLimits().maxAccounts;
    return (modules || []).map((m) => {
      const userIds = []; const seen = new Set();
      (Array.isArray(m.userIds) ? m.userIds : []).forEach((id) => {
        if (!allowed.has(id) || seen.has(id)) return;
        if (!union.has(id) && union.size >= maxAccounts) return;
        seen.add(id); userIds.push(id); union.add(id);
      });
      let concurrency = Number.isInteger(Number(m.concurrency)) && Number(m.concurrency) >= 1 ? Math.min(64, Number(m.concurrency)) : 1;
      if (userIds.length && concurrency > userIds.length) concurrency = userIds.length;
      if (!userIds.length) concurrency = 1;
      return Object.assign({}, m, { userIds, enabled: userIds.length > 0, concurrency });
    });
  }
  function emptyWriteConfig() {
    return { macroIds: [], accountSource: "random", userIds: [], count: 0, intensity: "light" };
  }
  function normalizeWriteConfig(raw) {
    const base = emptyWriteConfig();
    if (!raw || typeof raw !== "object") return base;
    const allowedIds = new Set(writeMacros().map((m) => m.id));
    const macroIds = Array.isArray(raw.macroIds) ? raw.macroIds.filter((id) => allowedIds.has(id)) : [];
    const sources = ["random", "specified"];
    const accountSource = sources.includes(raw.accountSource) ? raw.accountSource : "random";
    const seen = new Set(); const userIds = [];
    if (Array.isArray(raw.userIds)) raw.userIds.forEach((id) => { if (typeof id === "string" && id.trim() && !seen.has(id.trim())) { seen.add(id.trim()); userIds.push(id.trim()); } });
    let count = Number(raw.count);
    const max = maxAccountsFor("write");
    if (!Number.isInteger(count) || count < 0) count = 0;
    count = Math.min(max, Math.max(0, count));
    const intensity = ["light", "standard", "peak"].includes(raw.intensity) ? raw.intensity : "light";
    return { macroIds, accountSource, userIds: userIds.slice(0, max), count, intensity };
  }
  function maxAccountsFor(card) {
    if (card === "write") return Math.max(0, eligibleCount());
    return moduleLimits().maxAccounts;
  }
  function maxConcurrencyFor() { return moduleLimits().maxConcurrencyTotal; }
  function eligibleAccountCount() { return Math.max(0, eligibleCount()); }

  // ---- Preferences / empty state -----------------------------------------
  function readCardPrefs() {
    try {
      const raw2 = window.localStorage.getItem(CARD_PREF_KEY);
      if (raw2) { const parsed = JSON.parse(raw2); if (parsed && typeof parsed === "object") return { version: 2, data: parsed }; }
    } catch (error) { return null; }
    return null;
  }
  function saveCardPrefs() {
    try {
      const cards = {};
      if (state.cardConfig.daily) cards.daily = { modules: cloneModules(state.cardConfig.daily.modules), intensity: state.cardConfig.daily.intensity || "standard" };
      if (state.cardConfig.resident) cards.resident = { accountSource: state.cardConfig.resident.accountSource === "daily-sample" ? "daily-sample" : "custom", dailyRunId: state.cardConfig.resident.dailyRunId || "", modules: cloneModules(state.cardConfig.resident.modules) };
      if (state.cardConfig.write) cards.write = Object.assign({}, state.cardConfig.write, { macroIds: (state.cardConfig.write.macroIds || []).slice(), userIds: (state.cardConfig.write.userIds || []).slice() });
      window.localStorage.setItem(CARD_PREF_KEY, JSON.stringify({ version: 2, activeCard: state.activeCard, cards }));
    } catch (error) { /* storage unavailable */ }
  }
  function blankModules(card) { return normalizeModules([], card); }
  function blankDailyConfig() { return { modules: blankModules("daily"), intensity: "standard" }; }
  function blankResidentConfig() { return { accountSource: "custom", dailyRunId: "", modules: blankModules("resident") }; }
  function ensureCardConfigs() {
    if (!state.catalog) return;
    const saved = readCardPrefs();
    const poolLoaded = Array.isArray(state.moduleAccounts);
    const pool = accountIdsPool();
    if (saved && saved.version === 2) {
      const cards = saved.data.cards && typeof saved.data.cards === "object" ? saved.data.cards : {};
      const dailyRaw = cards.daily && typeof cards.daily === "object" ? cards.daily : {};
      let dailyModules = normalizeModules(Array.isArray(dailyRaw.modules) ? dailyRaw.modules : [], "daily");
      if (poolLoaded) dailyModules = sanitizeModuleAccounts(dailyModules, pool);
      state.cardConfig.daily = { modules: dailyModules, intensity: ["light", "standard", "peak"].includes(dailyRaw.intensity) ? dailyRaw.intensity : "standard" };
      const residentRaw = cards.resident && typeof cards.resident === "object" ? cards.resident : {};
      const source = residentRaw.accountSource === "daily-sample" ? "daily-sample" : "custom";
      let residentModules = normalizeModules(Array.isArray(residentRaw.modules) ? residentRaw.modules : [], "resident");
      if (poolLoaded) residentModules = sanitizeModuleAccounts(residentModules, pool);
      state.cardConfig.resident = { accountSource: source, dailyRunId: typeof residentRaw.dailyRunId === "string" ? residentRaw.dailyRunId : "", modules: residentModules };
      state.cardConfig.write = normalizeWriteConfig(cards.write);
      state.activeCard = CARD_KEYS.includes(saved.data.activeCard) ? saved.data.activeCard : (state.scenarioId === "write-isolated" ? "write" : "daily");
    } else {
      state.cardConfig.daily = blankDailyConfig();
      state.cardConfig.resident = blankResidentConfig();
      state.cardConfig.write = emptyWriteConfig();
      state.activeCard = state.scenarioId === "write-isolated" ? "write" : "daily";
    }
    if (!state.cardConfig.write) state.cardConfig.write = emptyWriteConfig();
    if (!state.cardConfigLoaded) { state.cardConfigLoaded = true; saveCardPrefs(); }
    syncActiveCardState();
  }
  function syncModuleAccountsIntoConfigs() {
    if (!Array.isArray(state.moduleAccounts)) return;
    const pool = accountIdsPool();
    let changed = false;
    ["daily", "resident"].forEach((card) => {
      const cfg = state.cardConfig[card]; if (!cfg || !Array.isArray(cfg.modules)) return;
      const before = JSON.stringify(cfg.modules);
      const modules = sanitizeModuleAccounts(normalizeModules(cfg.modules, card), pool);
      if (JSON.stringify(modules) !== before) { cfg.modules = modules; changed = true; }
    });
    if (changed) { syncActiveCardState(); saveCardPrefs(); }
  }
  function syncActiveCardState() {
    const card = state.activeCard;
    const cfg = state.cardConfig[card];
    if (!cfg) return;
    state.scenarioId = card === "write" ? "write-isolated" : "daily-readonly";
    if (card === "write") { state.intensity = cfg.intensity || "light"; state.userCount = cfg.accountSource === "specified" ? cfg.userIds.length : cfg.count; }
    else if (card === "daily") { state.intensity = cfg.intensity || "standard"; state.userCount = moduleTotals(cfg, "daily").accounts; }
    else { state.userCount = moduleTotals(cfg, "resident").accounts; }
  }

  // ---- Daily samples ----------------------------------------------------
  function latestDailySample() {
    return (state.runs || []).find((item) => item.scenarioId === "daily-readonly" && ["completed", "stopped", "failed"].includes(item.status)) || null;
  }
  function extractSampleModules(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return [];
    const config = snapshot.config && typeof snapshot.config === "object" ? snapshot.config : null;
    const raw = Array.isArray(snapshot.modules) ? snapshot.modules : (config && Array.isArray(config.modules) ? config.modules : []);
    const users = Array.isArray(snapshot.users) ? snapshot.users : [];
    const defs = moduleDefs();
    const result = [];
    const seen = new Set();
    raw.forEach((item) => {
      if (!item || typeof item !== "object") return;
      const moduleId = String(item.moduleId || item.id || "");
      if (!moduleId || seen.has(moduleId)) return;
      let userIds = Array.isArray(item.userIds) ? item.userIds.filter((id) => typeof id === "string") : [];
      if (!userIds.length && users.length) userIds = users.filter((u) => u && u.moduleId === moduleId && typeof u.userId === "string").map((u) => u.userId);
      const count = Number(item.userCount ?? item.count ?? userIds.length);
      const userCount = Number.isFinite(count) && count >= 0 ? count : userIds.length;
      const def = moduleDef(moduleId);
      const conc = Number(item.concurrency);
      result.push({ moduleId, moduleName: item.moduleName || (def && def.name) || moduleId, userIds, userCount, concurrency: Number.isInteger(conc) && conc >= 1 ? Math.min(64, conc) : 1, macroIds: Array.isArray(item.macroIds) ? item.macroIds.slice() : [] });
      seen.add(moduleId);
    });
    if (!result.length && users.length) {
      const order = defs.map((d) => d.id);
      users.forEach((u) => {
        if (!u || !u.moduleId) return;
        const moduleId = String(u.moduleId);
        let existing = result.find((r) => r.moduleId === moduleId);
        if (!existing) { const def = moduleDef(moduleId); existing = { moduleId, moduleName: u.moduleName || (def && def.name) || moduleId, userIds: [], userCount: 0, concurrency: 1, macroIds: [] }; result.push(existing); }
        if (typeof u.userId === "string") existing.userIds.push(u.userId);
        existing.userCount = existing.userIds.length;
      });
      result.sort((a, b) => { const ai = order.indexOf(a.moduleId); const bi = order.indexOf(b.moduleId); return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi); });
    }
    return result.filter((m) => m.userCount > 0 || m.userIds.length > 0);
  }
  function currentSampleModules() {
    const sample = latestDailySample();
    if (!sample) return [];
    if (Array.isArray(sample.modules) && sample.modules.length) return extractSampleModules({ modules: sample.modules });
    if (sample.config && Array.isArray(sample.config.modules) && sample.config.modules.length) return extractSampleModules(sample.config);
    const detail = state.dailySampleDetail;
    if (detail && (!detail.id || detail.id === sample.id)) return extractSampleModules(detail);
    return [];
  }
  async function ensureDailySampleDetail(force = false) {
    const sample = latestDailySample();
    if (!sample) { state.dailySampleDetail = null; return null; }
    if (Array.isArray(sample.modules) && sample.modules.length) return { id: sample.id, config: { modules: sample.modules } };
    if (sample.config && Array.isArray(sample.config.modules) && sample.config.modules.length) return { id: sample.id, config: sample.config };
    if (!force && state.dailySampleDetail && state.dailySampleDetail.id === sample.id) return state.dailySampleDetail;
    try { const snapshot = await api("/api/sim/runs/" + encodeURIComponent(sample.id)); state.dailySampleDetail = snapshot && typeof snapshot === "object" ? Object.assign({ id: snapshot.id || sample.id }, snapshot) : null; }
    catch (error) { state.dailySampleDetail = null; }
    return state.dailySampleDetail;
  }

  // ---- Config totals / validation ---------------------------------------
  function orderedDraftEntries(draft) {
    return moduleDefs().map((def) => {
      const found = draft && Array.isArray(draft.modules) ? draft.modules.find((m) => m && m.moduleId === def.id) : null;
      return { def, entry: found || { moduleId: def.id, enabled: false, macroIds: [], userIds: [], concurrency: 1 } };
    });
  }
  function moduleTotals(cfg, card) {
    const defs = moduleDefs();
    const entries = defs.map((def) => ({ def, entry: cfg && Array.isArray(cfg.modules) ? cfg.modules.find((m) => m && m.moduleId === def.id) || null : null }));
    if (card === "resident" && cfg && cfg.accountSource === "daily-sample") {
      const smods = currentSampleModules();
      const modules = smods.map((sm) => {
        const def = moduleDef(sm.moduleId) || { id: sm.moduleId, name: sm.moduleName || sm.moduleId, order: 99 };
        const entry = cfg && Array.isArray(cfg.modules) ? cfg.modules.find((m) => m && m.moduleId === sm.moduleId) || null : null;
        return { def, entry, accounts: Number(sm.userCount || 0), concurrency: entry ? (Number.isFinite(Number(entry.concurrency)) ? Number(entry.concurrency) : 0) : 0, enabled: true, sample: sm };
      });
      const sampleIds = new Set(); let hasSampleIds = false; modules.forEach((m) => { if (m.sample && Array.isArray(m.sample.userIds) && m.sample.userIds.length) { hasSampleIds = true; m.sample.userIds.forEach((id) => { if (typeof id === "string" && id) sampleIds.add(id); }); } });
      const sampleAccounts = hasSampleIds ? sampleIds.size : modules.reduce((s, m) => s + m.accounts, 0);
      return { moduleCount: modules.length, accounts: sampleAccounts, concurrency: modules.reduce((s, m) => s + m.concurrency, 0), macroCount: modules.reduce((s, m) => s + (m.entry && Array.isArray(m.entry.macroIds) ? m.entry.macroIds.length : 0), 0), modules };
    }
    const active = entries.filter((x) => x.entry && Array.isArray(x.entry.userIds) && x.entry.userIds.length > 0);
    const modules = active.map((x) => ({ def: x.def, entry: x.entry, accounts: x.entry.userIds.length, concurrency: Number.isFinite(Number(x.entry.concurrency)) ? Number(x.entry.concurrency) : 0, enabled: true }));
    return { moduleCount: modules.length, accounts: countModuleAccounts(modules.map((m) => m.entry)), concurrency: modules.reduce((s, m) => s + m.concurrency, 0), macroCount: modules.reduce((s, m) => s + (m.entry && Array.isArray(m.entry.macroIds) ? m.entry.macroIds.length : 0), 0), modules };
  }
  function writeCfgProblem(draft) {
    const allowedIds = new Set(writeMacros().map((m) => m.id));
    const selected = (draft.macroIds || []).filter((id) => allowedIds.has(id));
    if (!selected.length) return "尚未配置：请至少选择 1 个写入宏";
    const eligible = eligibleCount();
    if (eligible <= 0) return "没有已授权账号，请先导入账号";
    if (draft.accountSource === "specified") {
      if (!draft.userIds || !draft.userIds.length) return "至少指定 1 个账号";
      if (draft.userIds.length > eligible) return "指定账号不能超过授权账号数 " + eligible;
    } else if (!Number.isInteger(draft.count) || draft.count < 1 || draft.count > eligible) return "模拟用户数必须在 1–" + eligible + " 之间";
    return "";
  }
  function cfgProblem(draft, card) {
    if (!draft) return "";
    if (card === "write") return writeCfgProblem(draft);
    if (card !== "daily" && card !== "resident") return "";
    const defs = moduleDefs();
    if (!defs.length) return "服务端尚未提供功能模块配置（catalog.modules）";
    const limits = moduleLimits();
    if (card === "daily") {
      const entries = orderedDraftEntries(draft);
      const active = entries.filter((x) => x.entry.enabled || (Array.isArray(x.entry.userIds) && x.entry.userIds.length > 0));
      if (!active.length) return "尚未配置：请至少为 1 个模块选择账号与宏";
      for (const { def, entry } of active) {
        if (!Array.isArray(entry.userIds) || !entry.userIds.length) return "「" + def.name + "」已启用，请至少设置 1 个账号";
        const allowed = new Set(moduleMacroIds(def, "daily"));
        const selected = (entry.macroIds || []).filter((id) => allowed.has(id));
        if (!selected.length) return "请为「" + def.name + "」至少选择 1 个只读宏";
        if (!Number.isInteger(entry.concurrency) || entry.concurrency < 1) return "「" + def.name + "」并发 N 必须是 1–" + entry.userIds.length + " 的整数";
        if (entry.concurrency > entry.userIds.length) return "「" + def.name + "」并发 N 不能超过该模块账号人数 " + entry.userIds.length;
      }
      const totalAccounts = countModuleAccounts(active.map((x) => x.entry));
      if (totalAccounts > limits.maxAccounts) return "日常账号池合计 " + totalAccounts + " 人（按去重账号计），超过上限 " + limits.maxAccounts;
      const totalConcurrency = active.reduce((s, x) => s + x.entry.concurrency, 0);
      if (totalConcurrency > limits.maxConcurrencyTotal) return "各模块并发合计 " + totalConcurrency + " 超过上限 " + limits.maxConcurrencyTotal + "，请调低模块并发 N";
      return "";
    }
    if (draft.accountSource === "daily-sample") {
      const sample = latestDailySample();
      if (!sample) return "还没有已完成的日常只读活跃任务，无法沿用样本";
      const sampleCount = Number(sample.userCount || 0);
      if (sampleCount > limits.maxAccounts) return "最近日常样本有 " + sampleCount + " 人，超过常驻上限 " + limits.maxAccounts + "；请改用自定义分配或先将日常样本调小";
      const smods = currentSampleModules();
      if (!smods.length) return "最近日常样本不是模块配置模式或尚无可用的模块归属，无法沿用；请先运行一次新的日常只读任务";
      const entries = orderedDraftEntries(draft);
      const sampleIds = collectModuleAccounts(smods.map((sm) => ({ userIds: sm.userIds || [] })));
      const totalAccounts = sampleIds.size > 0 ? sampleIds.size : smods.reduce((s, sm) => s + Number(sm.userCount || 0), 0);
      if (totalAccounts > limits.maxAccounts) return "常驻账号池合计 " + totalAccounts + " 人（按去重账号计），超过上限 " + limits.maxAccounts;
      let totalConcurrency = 0;
      for (const sm of smods) {
        const def = moduleDef(sm.moduleId);
        if (!def) return "样本包含未知功能模块：" + sm.moduleId;
        if (!(Number(sm.userCount) >= 1)) return "样本模块「" + def.name + "」没有可用账号";
        const entry = entries.find((x) => x.def.id === sm.moduleId).entry;
        if (!entry || !Array.isArray(entry.macroIds)) return "「" + def.name + "」缺少宏与并发配置";
        const allowed = new Set(moduleMacroIds(def, "resident"));
        const selected = entry.macroIds.filter((id) => allowed.has(id));
        if (selected.length < 2) return "「" + def.name + "」常驻至少选择 2 个已校准只读宏，确保同一账号连续两次不重复同一宏";
        if (!Number.isInteger(entry.concurrency) || entry.concurrency < 1 || entry.concurrency > Number(sm.userCount)) return "「" + def.name + "」并发 N 必须是 1–" + Number(sm.userCount) + " 的整数";
        totalConcurrency += entry.concurrency;
      }
      if (totalConcurrency > limits.maxConcurrencyTotal) return "各模块并发合计 " + totalConcurrency + " 超过上限 " + limits.maxConcurrencyTotal + "，请调低模块并发 N";
      return "";
    }
    const entries = orderedDraftEntries(draft);
    const active = entries.filter((x) => x.entry.enabled || (Array.isArray(x.entry.userIds) && x.entry.userIds.length > 0));
    if (!active.length) return "尚未配置：请至少为 1 个模块选择账号与宏";
    for (const { def, entry } of active) {
      if (!Array.isArray(entry.userIds) || !entry.userIds.length) return "「" + def.name + "」已启用，请至少设置 1 个账号";
      const calibrated = moduleMacroIds(def, "resident");
      if (calibrated.length < 2) return "「" + def.name + "」已校准宏不足 2 个，不能用于常驻";
      const allowed = new Set(calibrated);
      const selected = (entry.macroIds || []).filter((id) => allowed.has(id));
      if (selected.length < 2) return "「" + def.name + "」常驻至少选择 2 个已校准只读宏，确保同一账号连续两次不重复同一宏";
      if (!Number.isInteger(entry.concurrency) || entry.concurrency < 1) return "「" + def.name + "」并发 N 必须是 1–" + entry.userIds.length + " 的整数";
      if (entry.concurrency > entry.userIds.length) return "「" + def.name + "」并发 N 不能超过该模块账号人数 " + entry.userIds.length;
    }
    const totalAccounts = countModuleAccounts(active.map((x) => x.entry));
    if (totalAccounts > limits.maxAccounts) return "常驻账号池合计 " + totalAccounts + " 人（按去重账号计），超过上限 " + limits.maxAccounts;
    const totalConcurrency = active.reduce((s, x) => s + x.entry.concurrency, 0);
    if (totalConcurrency > limits.maxConcurrencyTotal) return "各模块并发合计 " + totalConcurrency + " 超过上限 " + limits.maxConcurrencyTotal + "，请调低模块并发 N";
    return "";
  }
  function cardReady(card) {
    const eligible = eligibleAccountCount();
    if (card === "write") {
      const scenario = getScenario(CARD_SCENARIO[card]);
      const cfg = state.cardConfig[card];
      if (!scenario || !scenario.ready || eligible <= 0 || !cfg || !(cfg.macroIds || []).length) return false;
      if (cfg.accountSource === "specified") return cfg.userIds.length >= 1 && cfg.userIds.length <= eligible;
      return cfg.count >= 1 && cfg.count <= eligible;
    }
    const cfg = state.cardConfig[card];
    if (!cfg || eligible <= 0 || !moduleDefs().length) return false;
    if (card === "daily") {
      const scenario = getScenario("daily-readonly");
      if (!scenario || !scenario.ready) return false;
    }
    if (card === "resident" && cfg.accountSource === "daily-sample") {
      const sample = latestDailySample();
      if (!sample || !currentSampleModules().length) return false;
    }
    return cfgProblem(cfg, card) === "";
  }
  function selectWorkbenchCard(card) {
    if (!CARD_KEYS.includes(card)) return;
    if (!cardReady(card) && card === "write") { const s = getScenario("write-isolated"); showToast((s && s.unavailableReason) || "隔离写入实验当前不可启动", "error"); return; }
    if (state.activeCard === card) return;
    state.activeCard = card;
    state.quotaOverrides = null;
    syncActiveCardState();
    saveCardPrefs();
    render();
  }
  window.selectWorkbenchCard = selectWorkbenchCard;
  window.selectScenario = function (id) {
    if (CARD_SCENARIO_REV[id]) return selectWorkbenchCard(CARD_SCENARIO_REV[id]);
    if (id === "highfreq-read" || id === "light-longtail" || id === "p2-longtail-readonly") return selectWorkbenchCard("daily");
  };
  window.setCount = function (delta) { adjustActiveCount(delta); };
  window.setIntensity = function (id) {
    if (!getIntensity(id)) return;
    const card = state.activeCard;
    if (card !== "daily" && card !== "write") return;
    state.cardConfig[card].intensity = id;
    state.intensity = id;
    saveCardPrefs();
    render();
  };
  function adjustActiveCount(delta) {
    const card = state.activeCard;
    if (card !== "write") return;
    const cfg = state.cardConfig[card];
    if (cfg.accountSource === "specified") return;
    const max = maxAccountsFor(card);
    const next = Math.min(max, Math.max(0, Number(cfg.count || 0) + delta));
    if (next === cfg.count) return;
    cfg.count = next;
    syncActiveCardState();
    saveCardPrefs();
    render();
  }
  window.refreshRunsOnly = async function () {
    try {
      const data = await api("/api/sim/runs?limit=50");
      state.runs = data.runs || [];
      state.lastRun = state.runs.find((item) => ["completed", "stopped", "failed"].includes(item.status)) || null;
    } catch (error) { /* keep previous */ }
  };

  function isWriteContext() {
    if (state.page !== "workbench") return false;
    if (state.view === "resident") return false;
    if (state.view === "running" || state.view === "report" || state.view === "advanced") {
      if (state.snapshot && state.snapshot.config && state.snapshot.config.macroMode === "isolated_synthetic_write_lab") return true;
      return state.activeCard === "write";
    }
    return state.activeCard === "write";
  }

  function targetRawUrl() {
    return String((state.catalog && state.catalog.limits && state.catalog.limits.targetUrl) || "").trim();
  }
  function targetIsConfigured(raw) {
    const value = raw === undefined ? targetRawUrl() : String(raw || "").trim();
    return /^https?:\/\//i.test(value) && !/example\.invalid/i.test(value);
  }
  function validateTargetInput(raw) {
    const value = String(raw || "").trim();
    if (!value) return "请输入目标系统地址";
    if (value.length > 2048) return "目标地址不能超过 2048 个字符";
    if (/[\u0000-\u001f\u007f]/.test(value)) return "目标地址不能包含控制字符";
    if (/\s/.test(value)) return "目标地址不能包含空白字符";
    let parsed;
    try { parsed = new URL(value); } catch (error) { return "目标地址必须是 http:// 或 https:// 开头的有效地址"; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "目标地址必须是 http:// 或 https:// 开头的有效地址";
    if (!parsed.hostname) return "目标地址缺少主机名";
    if (parsed.username || parsed.password) return "目标地址不能包含账号或密码";
    const host = parsed.hostname.replace(/\.$/, "");
    if (/(^|\.)invalid$/i.test(host)) return "请输入真实可访问的目标系统地址，不能使用示例占位域名";
    return "";
  }
  function allowedDomainsFromCatalog() {
    const limits = state.catalog && state.catalog.limits;
    const list = limits && Array.isArray(limits.allowedDomains) ? limits.allowedDomains : [];
    return list.map((item) => String(item || "").trim()).filter(Boolean);
  }
  function normalizeAllowedDomainInputItem(item) {
    const raw = String(item || "").trim();
    if (!raw) return { value: "", error: "" };
    if (raw.length > 512) return { value: "", error: "单个允许域名不能超过 512 个字符" };
    if (/[\u0000-\u001f\u007f]/.test(raw)) return { value: "", error: "允许域名不能包含控制字符" };
    if (/\s/.test(raw)) return { value: "", error: "允许域名不能包含空白字符" };
    const value = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw;
    let parsed;
    try { parsed = new URL(value); } catch (error) { return { value: "", error: "允许域名格式无效：" + raw.slice(0, 80) }; }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { value: "", error: "允许域名仅支持 http:// 或 https://：" + raw.slice(0, 80) };
    if (parsed.username || parsed.password) return { value: "", error: "允许域名不能包含账号或密码" };
    if ((parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) return { value: "", error: "允许域名只填写协议与域名（可含端口或 *. 通配），不要包含路径、查询或片段" };
    let host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    let wildcard = false;
    if (host.startsWith("*.")) { wildcard = true; host = host.slice(2); }
    if (!host || host.includes("*") || host.includes("?") || (wildcard && (!host.includes(".") || host.includes(":")))) return { value: "", error: "允许域名仅支持在开头使用 *. 通配一个子域，例如 https://*.example.com" };
    return { value: parsed.protocol + "//" + (wildcard ? "*." : "") + host, error: "" };
  }
  function normalizeAllowedDomainsInput(raw) {
    const items = String(raw || "").split(/[\n,，;；]+/).map((item) => item.trim()).filter(Boolean);
    if (items.length > 64) return { values: [], error: "允许域名最多配置 64 个" };
    const values = [];
    for (const item of items) {
      const normalized = normalizeAllowedDomainInputItem(item);
      if (normalized.error) return { values: [], error: normalized.error };
      if (!values.includes(normalized.value)) values.push(normalized.value);
    }
    return { values, error: "" };
  }
  function validateAllowedDomainsInput(raw) { return normalizeAllowedDomainsInput(raw).error; }
  function openTargetModal() {
    if (state.targetUi && state.targetUi.open) return;
    const raw = targetRawUrl();
    state.targetUi = { open: true, value: targetIsConfigured(raw) ? raw : "", allowedValue: allowedDomainsFromCatalog().join("\n"), error: "", allowedError: "", busy: false };
    state.modalReturnFocus = describeFocus(document.activeElement);
    state.focusRequest = "#target-url-input";
    render();
  }
  function closeTargetModal() {
    const ui = state.targetUi;
    if (!ui || !ui.open || ui.busy) return;
    ui.open = false; ui.error = ""; ui.allowedError = "";
    state.focusRequest = state.modalReturnFocus || '[data-action="rc-open-target"]';
    state.modalReturnFocus = null;
    render();
  }
  async function saveTargetUrl() {
    const ui = state.targetUi;
    if (!ui || !ui.open || ui.busy) return;
    const value = String(ui.value || "").trim();
    const problem = validateTargetInput(value);
    const allowed = normalizeAllowedDomainsInput(ui.allowedValue);
    ui.error = problem; ui.allowedError = allowed.error;
    if (problem || allowed.error) { state.focusRequest = problem ? "#target-url-input" : "#allowed-domains-input"; render(); return; }
    ui.busy = true; ui.error = ""; ui.allowedError = ""; render();
    try {
      const result = await api("/api/settings/target", { method: "PUT", body: JSON.stringify({ targetUrl: value, allowedDomains: allowed.values }) });
      if (state.targetUi !== ui) return;
      ui.busy = false; ui.open = false; ui.value = ""; ui.allowedValue = ""; ui.error = ""; ui.allowedError = "";
      if (state.catalog) {
        state.catalog.limits = state.catalog.limits || {};
        state.catalog.limits.targetUrl = String((result && result.targetUrl) || value);
        state.catalog.limits.allowedDomains = Array.isArray(result && result.allowedDomains) ? result.allowedDomains.map((item) => String(item)) : allowed.values;
      }
      state.focusRequest = state.modalReturnFocus || '[data-action="rc-open-target"]';
      state.modalReturnFocus = null;
      render(); showToast("目标地址和允许域名已保存，将用于后续新建会话", "ok");
    } catch (error) {
      const message = error.message || String(error);
      ui.busy = false;
      if (error && error.code === "INVALID_ALLOWED_DOMAINS") { ui.allowedError = message; state.focusRequest = "#allowed-domains-input"; }
      else { ui.error = message; state.focusRequest = "#target-url-input"; }
      render(); showToast(message, "error");
    }
  }

  window.renderHeader = function renderHeaderV4() {    const catalog = state.catalog;
    const rawTarget = (catalog && catalog.limits && catalog.limits.targetUrl) || "";
    const target = /example\.invalid/i.test(rawTarget) ? "" : rawTarget;
    const snap = state.snapshot;
    const page = state.page || "workbench";
    let statusLabel = "服务正常", statusKind = "green";
    if (page === "workbench" && state.view === "resident" && state.resident && state.resident.run) {
      const st = state.resident.run.status;
      if (st === "paused") { statusLabel = "常驻已暂停"; statusKind = "amber"; }
      else if (st === "running") { statusLabel = "常驻运行中"; statusKind = "green"; }
      else if (st === "stopping") { statusLabel = "停止中"; statusKind = "amber"; }
      else if (st === "failed") { statusLabel = "失败"; statusKind = "amber"; }
    } else if (page === "workbench" && snap && state.view === "running") {
      if (snap.status === "paused") { statusLabel = "已暂停"; statusKind = "amber"; }
      else if (snap.status === "stopping") { statusLabel = "停止中"; statusKind = "amber"; }
      else if (snap.status === "running") { statusLabel = "运行中"; statusKind = "green"; }
      else if (snap.status === "failed") { statusLabel = "失败"; statusKind = "amber"; }
    } else if (page === "workbench" && state.view === "advanced") { statusLabel = "高级设置"; statusKind = "neutral"; }
    const targetHref = /^https?:\/\//i.test(target) ? target : "";
    const targetChip = targetHref
      ? '<span class="hdr-chip target target-configured" role="group" aria-label="目标系统">' +
          '<button type="button" class="target-chip-main" data-action="rc-open-target" aria-label="配置目标地址：' + esc(target) + '" title="配置目标地址">' + dot("blue") + '<span class="target-chip-text">目标：' + esc(target) + '</span><span class="target-chip-edit">配置</span></button>' +
          '<a class="target-chip-open" href="' + esc(targetHref) + '" target="_blank" rel="noopener noreferrer" title="在新窗口打开目标系统" aria-label="在新窗口打开目标系统">↗</a></span>'
      : '<button type="button" class="hdr-chip target target-unset" data-action="rc-open-target" aria-label="目标地址未配置，点击配置目标地址" title="配置目标地址">' + dot("gray") + '<span class="target-chip-text">目标地址未配置</span><span class="target-chip-edit">去配置 ›</span></button>';
    const writeMode = isWriteContext();
    const guard = writeMode
      ? '<span class="hdr-chip guard guard-write">' + dot("amber") + '<span>隔离写入 · 仅合成对象</span></span>'
      : '<span class="hdr-chip guard">' + dot("green") + '<span>只读护栏已启用</span></span>';
    return '<header class="app-header">' +
      '<div class="brand-area">' +
        '<a class="brand" href="/" title="返回轨迹模拟工作台" aria-label="返回轨迹模拟工作台"><img class="brand-mark" src="/brand-icon.svg" alt=""><span class="brand-title">用户操作模拟台</span></a>' +
        '<nav class="nav-group" aria-label="主导航">' +
          '<a class="nav-item' + (page === "workbench" ? " active" : "") + '" href="/"' + (page === "workbench" ? ' aria-current="page"' : '') + '>轨迹模拟</a>' +
          '<a class="nav-item' + (page === "actions" ? " active" : "") + '" href="/actions"' + (page === "actions" ? ' aria-current="page"' : '') + '>动作库</a>' +
          '<a class="nav-item' + (page === "audit" ? " active" : "") + '" href="/audit"' + (page === "audit" ? ' aria-current="page"' : '') + '>运行审计</a>' +
        '</nav>' +
      '</div>' +
      '<div class="header-chips">' +
        targetChip +
        guard +
        renderUpdateHeaderChip() +
        '<span class="hdr-chip status ' + statusKind + '">' + dot(statusKind === "amber" ? "amber" : statusKind === "green" ? "green" : "gray") + '<span>' + esc(statusLabel) + '</span></span>' +
      '</div>' +
    '</header>';
  };

  window.renderSidebar = function renderSidebarV4() {
    const catalog = state.catalog;
    const profiles = (catalog && catalog.profiles) || { layers: [], totalAccounts: 0 };
    const total = Number(profiles.totalAccounts || 0);
    const layers = Array.isArray(profiles.layers) ? profiles.layers : [];
    const layerTags = layers.map((layer) => '<div class="profile-layer-item">' + dot("blue") + '<span>' + esc(layer.label) + '</span></div>').join("");
    const writeMode = isWriteContext();
    const residentRun = state.view === "resident" && state.resident && state.resident.run ? state.resident.run : null;
    let auth;
    if (residentRun) {
      const confTotal = residentConcurrencyTotal();
      const currentMax = Number(residentRun.currentMaxBrowsers ?? (catalog && catalog.limits && catalog.limits.maxBrowsers) ?? 0);
      const originalMax = Number(residentRun.originalMaxBrowsers ?? residentRun.raisedMaxBrowsers ?? currentMax);
      auth = '<div class="auth-card auth-card-resident">' +
          '<div class="auth-line"><span class="auth-check">✓</span><span class="auth-title">常驻在线槽自动匹配</span></div>' +
          '<div class="auth-line subtle">启动前原设置：' + esc(String(originalMax)) + ' 个在线槽</div>' +
          '<div class="auth-line subtle">停止常驻后恢复原设置</div>' +
        '</div>';
    } else if (writeMode) {
      auth = '<div class="auth-card auth-card-write">' +
          '<div class="auth-line"><span class="auth-check">!</span><span class="auth-title">隔离写入实验室生效</span></div>' +
          '<div class="auth-line subtle">仅本机 /write-lab 合成对象</div>' +
          '<div class="auth-line subtle">不连接真实目标系统 · 写入不自动重试</div>' +
        '</div>';
    } else {
      auth = '<div class="auth-card">' +
          '<div class="auth-line"><span class="auth-check">✓</span><span class="auth-title">已确认授权：只读范围</span></div>' +
          '<div class="auth-line subtle">生产写入未启用</div>' +
          '<div class="auth-line subtle">写 / 导出 / 副作用硬拦截</div>' +
        '</div>';
    }
    const maxSlots = (catalog && catalog.limits && catalog.limits.maxBrowsers) ?? "—";
    let foot;
    if (residentRun) {
      const confTotal = residentConcurrencyTotal();
      const currentMax = Number(residentRun.currentMaxBrowsers ?? maxSlots) || 0;
      foot = '<div class="divider"></div>' +
        '<div class="slot-line"><span>模块并发合计</span><span class="mono strong">' + esc(String(confTotal)) + ' / 64</span></div>' +
        '<div class="slot-line"><span>全局在线槽</span><span class="slot-config-value"><span class="mono strong">' + esc(String(currentMax)) + '</span><span class="slot-suffix">· 自动匹配</span></span></div>' +
        '<div class="scope-note soft">模块并发 N 同时限制同时登录的账号与同时执行的宏；账号仅在自己批次内登录在线，任务完成后保留至下一批开始前退出登录。</div>' +
        '<button type="button" class="sidebar-link link-button sidebar-diagnostics-link" data-action="rc-open-diagnostics">系统日志与诊断 ›</button>';
    } else {
      const slotButton = '<button type="button" class="slot-line slot-config-trigger" data-action="rc-open-concurrency" aria-label="配置并发槽，当前 ' + esc(String(maxSlots)) + '">' +
        '<span>并发槽</span>' +
        '<span class="slot-config-value"><span class="mono strong">' + esc(String(maxSlots)) + '</span><span class="slot-edit">调整 ›</span></span>' +
      '</button>';
      foot = '<div class="divider"></div>' + slotButton +
        '<div class="scope-note soft">点击调整 1–64；立即同步浏览器池并保存，影响后续启动并发。</div>' +
        '<button type="button" class="sidebar-link link-button sidebar-diagnostics-link" data-action="rc-open-diagnostics">系统日志与诊断 ›</button>';
    }
    return '<aside class="sidebar">' +
      '<div class="sidebar-top">' +
        '<div class="sidebar-head"><span>模拟范围</span><button type="button" class="sidebar-link link-button" data-action="open-accounts">管理账号</button></div>' +
        '<div class="scope-block"><div class="scope-total"><span class="scope-num">' + fmtCount(total) + '</span><span class="scope-unit">个已授权账号</span></div>' +
          '<div class="scope-note">全部可用于配置</div></div>' +
        '<div class="divider"></div>' +
        '<div class="section-label">画像 · 运行时随机</div>' +
        '<div class="scope-note soft">开始只读模拟时，对本次参与的账号随机分配画像；一次运行内固定。</div>' +
        '<div class="profile-layer-tags" aria-label="随机画像类型">' + layerTags + '</div>' +
        '<div class="divider"></div>' + auth +
      '</div>' +
      '<div class="sidebar-foot"><div class="sidebar-profile-foot"><div class="tiny strong">运行前不预设画像</div><div class="scope-note soft">账号不会因画像被排除；随机结果不写回账号清单。</div></div><div class="divider"></div>' + foot + '</div>' +
    '</aside>';
  };
  function moduleBreakdownHtml(card, totals) {
    const defs = moduleDefs();
    if (!defs.length) return "";
    const color = card === "resident" ? "green" : "blue";
    const items = defs.map((def) => {
      const found = totals.modules.find((m) => m.def.id === def.id);
      const count = found ? found.accounts : 0;
      return '<span class="module-chip' + (count > 0 ? "" : " empty") + '">' + dot(color) + '<span class="module-chip-name">' + esc(def.name) + '</span><span class="module-chip-count mono">' + fmtCount(count) + '</span></span>';
    }).join("");
    return '<div class="scn-module-list" aria-label="各模块账号">' + items + '</div>';
  }
  function infoRow(label, full, compact, extraClass) {
    return '<div class="scn-info-row' + (extraClass ? " " + extraClass : "") + '"><span class="scn-info-label">' + esc(label) + '</span><span class="scn-info-value"><span class="scn-info-full">' + esc(full) + '</span><span class="scn-info-compact">' + esc(compact) + '</span></span></div>';
  }
  function statItem(label, value) {
    return '<div class="scn-stat"><div class="scn-stat-label">' + esc(label) + '</div><div class="scn-stat-value">' + esc(value) + '</div></div>';
  }
  function statLink(label, value, card, ariaLabel) {
    return '<div class="scn-stat"><div class="scn-stat-label">' + esc(label) + '</div><button type="button" class="scn-stat-value scn-stat-link" data-action="rc-open-config" data-value="' + esc(card) + '" aria-label="' + esc(ariaLabel) + '" title="' + esc(ariaLabel) + '">' + esc(value) + '</button></div>';
  }
  function renderCardV4(card) {
    const cfg = state.cardConfig[card];
    const selected = state.activeCard === card;
    const eligible = eligibleAccountCount();
    const scenario = card === "resident" ? null : getScenario(CARD_SCENARIO[card]);
    let title, tag, profilesText, desc, topClass, mFull, mCompact, aFull, aCompact, stats, lowerExtra = "", disabled, settingsDisabled;
    if (card === "daily") {
      const totals = moduleTotals(cfg, "daily");
      const limits = moduleLimits();
      const unconfigured = totals.accounts === 0;
      title = "日常只读活跃"; topClass = "scn-daily";
      tag = '<span class="scn-tag">推荐</span>';
      profilesText = "按功能模块 · 只读";
      desc = "按功能模块分配宏与账号；同模块同时最多 N 个账号运行，账号可多于 N，其余排队等待。";
      mFull = totals.moduleCount ? totals.moduleCount + " 个模块 · " + totals.macroCount + " 个只读宏" : (!moduleDefs().length ? "服务端未提供模块配置" : "未选择");
      mCompact = totals.moduleCount ? totals.moduleCount + " 个 · " + totals.macroCount + " 宏" : "未选择";
      aFull = unconfigured ? "未选择" : totals.accounts + " 人 · 并发合计 " + totals.concurrency;
      aCompact = unconfigured ? "未选择" : totals.accounts + " 人 · 并发 " + totals.concurrency;
      stats = statItem("功能模块", unconfigured ? "—" : totals.moduleCount + " 个") + statLink("账号人数", unconfigured ? "—" : totals.accounts + " 人", "daily", "调整日常只读活跃账号人数（当前 " + totals.accounts + " 人）") + statLink("模块并发合计", unconfigured ? "—" : totals.concurrency + " / " + limits.maxConcurrencyTotal, "daily", "调整日常只读活跃模块并发（当前 " + totals.concurrency + " / " + limits.maxConcurrencyTotal + "）");
      lowerExtra = unconfigured ? "" : sparkBarsV4("daily");
      disabled = !(scenario && scenario.ready && eligible > 0 && moduleDefs().length);
      settingsDisabled = !moduleDefs().length;
    } else if (card === "resident") {
      const totals = moduleTotals(cfg, "resident");
      const limits = moduleLimits();
      const unconfigured = totals.accounts === 0;
      title = "常驻活跃"; topClass = "scn-resident";
      tag = chip("常驻", "green");
      profilesText = "30±6 分钟 · 只读";
      desc = "账号按批次登录执行；每批开始间隔 30±6 分钟，各模块每次各取 N 个账号执行 1 个所属模块只读宏；任务完成后在线至下一批开始前退出登录；账号池轮完一遍自动结束。";
      mFull = totals.moduleCount ? totals.moduleCount + " 个模块 · " + totals.macroCount + " 个已校准" : "未选择";
      mCompact = totals.moduleCount ? totals.moduleCount + " 个 · " + totals.macroCount + " 已校准" : "未选择";
      if (unconfigured) { aFull = "未选择"; aCompact = "未选择"; }
      else if (cfg && cfg.accountSource === "daily-sample") { aFull = "沿用日常样本 · " + totals.accounts + " 人"; aCompact = "沿用日常 · " + totals.accounts + " 人"; }
      else { aFull = "自定义分配 · " + totals.accounts + " 人"; aCompact = "自定义 · " + totals.accounts + " 人"; }
      stats = statItem("功能模块", unconfigured ? "—" : totals.moduleCount + " 个") + statLink("账号池", unconfigured ? "—" : totals.accounts + " 人", "resident", "调整常驻活跃账号池（当前 " + totals.accounts + " 人）") + statLink("模块并发合计", unconfigured ? "—" : totals.concurrency + " / " + limits.maxConcurrencyTotal, "resident", "调整常驻活跃模块并发（当前 " + totals.concurrency + " / " + limits.maxConcurrencyTotal + "）");
      lowerExtra = unconfigured ? "" : sparkBarsV4("resident");
      disabled = eligible <= 0 || !moduleDefs().length;
      settingsDisabled = !moduleDefs().length;
    } else {
      const allowedIds = new Set(writeMacros().map((m) => m.id));
      const macroCount = (cfg.macroIds || []).filter((id) => allowedIds.has(id)).length;
      const accountCount = cfg.accountSource === "specified" ? cfg.userIds.length : Number(cfg.count || 0);
      const unconfigured = macroCount === 0 && accountCount === 0;
      title = "隔离写入实验"; topClass = "scn-write";
      tag = chip("写入", "amber");
      profilesText = "仅本机合成对象";
      desc = "仅在本机 /write-lab 合成对象执行新增、修改、检出检入、删除演练并回读；不连接真实目标系统，不产生真实下游副作用。";
      mFull = macroCount ? macroCount + " 个隔离写入宏 · 5 类写入" : "未选择"; mCompact = macroCount ? macroCount + " 个 · 写入" : "未选择";
      if (unconfigured) { aFull = "未选择"; aCompact = "未选择"; }
      else if (cfg.accountSource === "specified") { aFull = "指定账号 · " + accountCount + " 人"; aCompact = "指定 · " + accountCount + " 人"; }
      else { aFull = "随机抽取 · " + accountCount + " 人"; aCompact = "随机 · " + accountCount + " 人"; }
      stats = statItem("可用宏", macroCount ? macroCount + " 个" : "—") + statItem("账号人数", accountCount ? accountCount + " 人" : "—") + statItem("写入范围", "合成对象");
      lowerExtra = unconfigured ? "" : sparkBarsV4("write");
      disabled = !scenario || !scenario.ready || eligible <= 0;
      settingsDisabled = disabled;
    }
    const mark = '<span class="scn-select-mark" aria-hidden="true">' + (selected ? "✓" : "") + '</span>';
    const settings = '<button type="button" class="scn-settings" data-action="rc-open-config" data-value="' + card + '"' + (settingsDisabled ? " disabled" : "") + '>设置 ›</button>';
    return '<div class="scn-card ' + topClass + (selected ? ' selected' : '') + (disabled ? ' unavailable' : '') + (card === "write" ? "" : " has-modules") + '" role="radio" aria-checked="' + (selected ? "true" : "false") + '" aria-disabled="' + (disabled ? "true" : "false") + '" tabindex="' + (selected && !disabled ? "0" : "-1") + '" data-action="select-scenario" data-value="' + CARD_SCENARIO[card] + '" aria-label="' + esc(title) + '">' +
      '<div class="scn-upper">' +
        '<div class="scn-top"><div class="scn-meta"><span class="chip neutral mono">' + (card === "daily" ? "01" : card === "resident" ? "02" : "03") + '</span>' + tag + '<span class="scn-profiles">' + esc(profilesText) + '</span></div><div class="scn-actions">' + settings + mark + '</div></div>' +
        '<div class="scn-title">' + esc(title) + '</div><div class="scn-desc">' + esc(desc) + '</div>' +
        '<div class="scn-config">' + infoRow("业务宏", mFull, mCompact, card === "write" ? "write-info" : "") + infoRow("账号", aFull, aCompact, card === "write" ? "write-info" : "") + '</div>' +
      '</div>' +
      '<div class="scn-lower">' + lowerExtra + '<div class="scn-stats">' + stats + '</div></div>' +
    '</div>';
  }
  function sparkBarsV4(card) {
    const patterns = {
      daily: [8,12,16,12,20,17,25,18,22,29,23,18,26,21,16,24,19,13,21,16,22,18,14,20,17,12,16,20,15,24,19,14,22,18,12,16,21,15,20,17],
      resident: [6,12,9,18,14,10,22,16,12,26,18,14,24,20,13,22,16,10,20,15,24,18,12,22,17,11,19,15,23,17,12,20,16,10,18,14,21,16,11,18],
      write: [9,14,11,20,16,24,18,12,22,28,20,16,25,19,14,23,18,11,20,15,23,17,12,20,16,10,18,14,22,17,12,19,15,9,17,13,21,15,11,18],
    };
    const colors = { daily: ["#0A7CFF", "#4B9AF0", "#7CB7F7"], resident: ["#2E9D55", "#6CB98A", "#9DD6B4"], write: ["#B45309", "#D97706", "#F59E0B"] }[card] || ["#4B9AF0"];
    const heights = patterns[card] || patterns.daily;
    return '<div class="scn-spark-bars" aria-hidden="true">' + heights.map((height, index) => '<span class="scn-spark-bar" style="height:' + Math.min(100, Math.round(height * 3.1)) + '%;background:' + colors[index % colors.length] + '"></span>').join("") + '</div>';
  }
  function renderIntroV4() {
    const card = state.activeCard;
    const sample = latestDailySample();
    let note, sub;
    let heading = "选一个场景，点开始。";
    const eyebrowColor = card === "write" ? "amber" : "blue";
    const eyebrowLabel = card === "write" ? "轨迹模拟 · 隔离写入" : "轨迹模拟 · 只读场景";
    const dailyCfg = state.cardConfig.daily;
    const residentCfg = state.cardConfig.resident;
    const writeCfg = state.cardConfig.write;
    const noCards = moduleTotals(dailyCfg, "daily").accounts === 0 && moduleTotals(residentCfg, "resident").accounts === 0 && !((writeCfg.macroIds || []).length || Number(writeCfg.count || 0) || (writeCfg.userIds || []).length);
    if (noCards && !sample) {
      heading = "尚未配置，先设置。";
      note = '<div class="scn-note"><div class="scn-note-title">当前状态</div><div class="scn-note-main">尚未配置任何卡片</div><div class="scn-note-sub">配置仅在点击「应用配置」后生效</div></div>';
      sub = "一次性日常模拟、常驻活跃，或在本机合成对象上演练隔离写入；按功能模块配置宏、账号与并发。";
    } else if (card === "write") {
      const scenario = getScenario("write-isolated");
      note = '<div class="scn-note write-note"><div class="scn-note-title">隔离写入实验</div><div class="scn-note-main">仅本机 /write-lab 合成对象</div><div class="scn-note-sub">' + (scenario && scenario.ready ? "不连接真实目标系统 · 需运行前确认" : esc((scenario && scenario.unavailableReason) || "隔离写入实验室未就绪")) + '</div></div>';
      sub = "前两张卡片与之前一致；第三张只在本机合成对象上演练写入，不连接真实业务系统。";
    } else if (sample) {
      note = '<div class="scn-note"><div class="scn-note-title">最近日常样本</div><div class="scn-note-main">' + fmtCount(sample.userCount) + ' 人 · ' + esc(statusText(sample.status)) + ' · ' + esc(formatWhen(sample.finishedAt || sample.createdAt)) + '</div><button type="button" class="scn-note-link" data-action="rc-use-daily-sample">用这批账号开启常驻 →</button></div>';
      sub = "一次性日常模拟、常驻活跃，或在本机合成对象上演练隔离写入；按功能模块配置宏、账号与并发。";
    } else {
      note = '<div class="scn-note"><div class="scn-note-title">尚未配置</div><div class="scn-note-main">进入卡片“设置”选择账号与宏</div><div class="scn-note-sub">画像在开始只读模拟时随机分配。</div></div>';
      sub = "一次性日常模拟、常驻活跃，或在本机合成对象上演练隔离写入；按功能模块配置宏、账号与并发。";
    }
    return '<div class="intro-row workbench-intro"><div class="intro-copy"><div class="eyebrow ' + eyebrowColor + '">' + dot(eyebrowColor) + '<span>' + eyebrowLabel + '</span></div><h1>' + esc(heading) + '</h1><p class="intro-sub">' + esc(sub) + '</p></div>' + note + '</div>';
  }
  function renderControlStripV4() {
    const card = state.activeCard;
    const cfg = state.cardConfig[card];
    const maxSlotsNow = Number(state.catalog.limits.maxBrowsers || 0);
    if (card === "write") {
      const eligible = eligibleCount();
      const cfgW = state.cardConfig.write;
      const preset = getIntensity(cfgW.intensity) || state.catalog.intensities[0];
      const intensityButtons = (state.catalog.intensities || []).map((item) =>
        '<button type="button" class="seg-btn' + (item.id === cfgW.intensity ? ' selected' : '') + '" data-action="rc-set-intensity" data-value="' + esc(item.id) + '" aria-pressed="' + (item.id === cfgW.intensity ? "true" : "false") + '">' + esc(item.label) + '</button>').join("");
      const countValue = cfgW.accountSource === "specified" ? cfgW.userIds.length : cfgW.count;
      const countBlock = cfgW.accountSource === "specified"
        ? '<div class="count-group"><div class="strip-title-row"><label class="strip-title">模拟用户数</label>' + chip("指定账号", "blue") + '</div><div class="count-row"><span class="specified-count">已指定 ' + fmtCount(countValue) + ' 人</span><button type="button" class="link-btn" data-action="rc-open-config" data-value="write">修改指定账号 ›</button></div><div class="tiny soft muted">仅在本机 /write-lab 合成对象执行</div></div>'
        : '<div class="count-group"><div class="strip-title-row"><label class="strip-title" for="card-count-input">模拟用户数</label>' + chip("随机抽取", "blue") + '</div><div class="count-row"><button type="button" class="step-btn" data-action="rc-count-dec" aria-label="减少模拟用户数">−</button><label class="count-box"><input id="card-count-input" type="number" inputmode="numeric" min="0" max="' + eligible + '" step="1" value="' + esc(String(cfgW.count)) + '" data-card-count-input="write" aria-label="模拟用户数（人）"><span>人</span></label><button type="button" class="step-btn" data-action="rc-count-inc" aria-label="增加模拟用户数">+</button><span class="count-max">/ ' + fmtCount(eligible) + ' 个授权账号</span></div><div class="tiny soft muted">设置本轮用于隔离写入的账号数。</div></div>';
      return '<div class="control-strip write-control-strip">' + countBlock +
        '<div class="control-divider"></div>' +
        '<div class="intensity-group"><div class="strip-title">强度 / 节律</div><div class="segmented" role="group" aria-label="强度档">' + intensityButtons + '</div></div>' +
        '<div class="control-info"><div class="control-title amber-text">' + esc("隔离写入边界") + '</div><div class="tiny soft">仅在本机 /write-lab 合成对象执行；不连接真实目标系统；写入宏不自动重试、不自动 LLM 自愈。</div><div class="tiny soft">写入不自动重试；运行前必须确认。</div></div>' +
        '<button type="button" class="secondary-btn small-btn" data-action="rc-open-config" data-value="write">高级设置 ›</button>' +
      '</div>';
    }
    if (card === "daily") {
      const totals = moduleTotals(cfg, "daily");
      const preset = getIntensity(cfg.intensity) || state.catalog.intensities[0];
      const intensityButtons = (state.catalog.intensities || []).map((item) =>
        '<button type="button" class="seg-btn' + (item.id === cfg.intensity ? ' selected' : '') + '" data-action="rc-set-intensity" data-value="' + esc(item.id) + '" aria-pressed="' + (item.id === cfg.intensity ? "true" : "false") + '">' + esc(item.label) + '</button>').join("");
      const configured = totals.accounts > 0;
      const left = '<div class="count-group module-strip-summary"><div class="strip-title-row"><span class="strip-title">模块与并发</span>' + chip(configured ? totals.moduleCount + " 个功能模块" : "未配置", configured ? "blue" : "neutral") + '</div><button type="button" class="module-strip-main module-strip-link" data-action="rc-open-config" data-value="daily" aria-label="调整日常只读活跃账号人数与模块并发（当前 ' + fmtCount(totals.accounts) + ' 人，并发合计 ' + totals.concurrency + ' / ' + maxConcurrencyFor() + '）">' + (configured ? fmtCount(totals.accounts) + ' 人 · 并发合计 ' + totals.concurrency + ' / ' + maxConcurrencyFor() : "尚未选择模块、宏与账号") + '<span class="module-strip-edit">调整 ›</span></button><div class="tiny soft muted">同模块同时最多 N 个账号运行。</div></div>';
      return '<div class="control-strip">' + left +
        '<div class="control-divider"></div>' +
        '<div class="intensity-group"><div class="strip-title">强度 / 节律</div><div class="segmented" role="group" aria-label="强度档">' + intensityButtons + '</div><div class="tiny soft muted">' + esc(preset.label + " · " + preset.stepsPerUser + " 步") + '</div></div>' +
        '<div class="control-info"><div class="control-title">' + esc(preset.label + " · 日常查询节律") + '</div><div class="tiny soft">' + esc((preset.description || "日常查询节律") + "；每人 " + preset.stepsPerUser + " 步。") + '</div></div>' +
        '<button type="button" class="secondary-btn small-btn" data-action="rc-open-config" data-value="daily">模块设置 ›</button>' +
      '</div>';
    }
    const totals = moduleTotals(cfg, "resident");
    const isSample = cfg.accountSource === "daily-sample";
    const configured = totals.accounts > 0;
    const left = '<div class="count-group module-strip-summary"><div class="strip-title-row"><span class="strip-title">模块与并发</span>' + chip(configured ? totals.moduleCount + " 个功能模块" : "未配置", configured ? "green" : "neutral") + '</div><button type="button" class="module-strip-main module-strip-link" data-action="rc-open-config" data-value="resident" aria-label="调整常驻活跃账号人数与模块并发（当前 ' + fmtCount(totals.accounts) + ' 人，并发合计 ' + totals.concurrency + ' / ' + maxConcurrencyFor() + '）">' + (configured ? fmtCount(totals.accounts) + ' 人 · 并发合计 ' + totals.concurrency + ' / ' + maxConcurrencyFor() : "尚未选择模块、宏与账号") + '<span class="module-strip-edit">调整 ›</span></button><div class="tiny soft muted">同模块同时最多 N 个账号登录并执行，其余等待下一批。</div></div>';
    return '<div class="control-strip resident-control-strip">' + left +
      '<div class="control-divider"></div>' +
      '<div class="intensity-group resident-macro-group"><div class="strip-title-row"><span class="strip-title">活动节奏</span>' + chip("已校准", "green") + '</div><div class="control-title">每批间隔 30±6 分钟随机轮转</div><div class="tiny soft">每模块各取 N 个账号 · 账号池轮完一遍自动结束 · 连续两次不重复同一宏</div></div>' +
      '<div class="control-info"><div class="control-title">在线槽自动匹配</div><div class="tiny soft">启动时全局在线槽自动匹配为 ≥ 账号池人数 且 ≤64，停止后恢复当前设置（' + esc(String(maxSlotsNow)) + '）；模块并发 N 同时限制同时登录的账号与同时执行的宏；账号仅在批次内登录，任务完成后在线至下一批开始前退出登录。</div></div>' +
      '<button type="button" class="secondary-btn small-btn" data-action="rc-open-config" data-value="resident">模块设置 ›</button>' +
    '</div>';
  }

  function safeItemHtml(color, text) { return '<span class="safety-item">' + dot(color) + esc(text) + '</span>'; }
  function renderActionBarV4() {
    const card = state.activeCard;
    const eligible = eligibleCount();
    const cfg = state.cardConfig[card];
    if (card === "write") {
      const scenario = getScenario("write-isolated");
      const preset = getIntensity(cfg.intensity) || state.catalog.intensities[0];
      const ready = cardReady("write") && !state.busy;
      const problem = cfgProblem(cfg, "write");
      const count = cfg.accountSource === "specified" ? cfg.userIds.length : cfg.count;
      const macroCount = (cfg.macroIds || []).length;
      const sampleLine = cfg.accountSource === "specified" ? "账号：指定 " + count + " 人" : "样本：随机抽取 " + count + " 人 · 预计 " + formatEstimate(estimateMs(Math.max(1, count), cfg.intensity));
      const titleChips = chip(count + " 人", "blue") + chip(preset.label, "neutral") + chip("写入", "amber") + chip(macroCount + " 个宏", "neutral");
      return '<div class="action-bar write-action-bar"><div class="action-info"><div class="action-title-row"><span class="action-title">隔离写入实验</span>' + titleChips + '</div>' +
        '<div class="action-line write-line">仅在本机 /write-lab 合成对象执行新增/修改/删除演练并回读；不连接真实目标系统。</div>' +
        '<div class="action-line accent write-accent">启动前需二次确认 · 写入不自动重试、不自动 LLM 自愈</div>' +
        (ready ? "" : '<div class="action-line warning">' + esc((scenario && scenario.unavailableReason) || problem || "请先完成卡片配置。") + '</div>') +
        '</div><div class="btn-col"><button type="button" class="primary-btn big write-primary-btn" data-action="start-run" aria-keyshortcuts="Control+Enter" aria-busy="' + (state.busy ? "true" : "false") + '"' + (!ready ? " disabled" : "") + '>' + (state.busy ? "正在创建…" : "▶ 开始写入实验") + '</button><span class="tiny soft kbd-hint"><kbd>Ctrl</kbd> + <kbd>Enter</kbd> 开始 · 需运行前确认</span></div></div>' +
        '<div class="safety-line"><div class="safety-items">' + safeItemHtml("amber", "仅本机 /write-lab 合成对象") + safeItemHtml("green", "不连接真实目标系统") + safeItemHtml("amber", "写入不自动重试 / 自愈") + '</div><span class="tiny soft">不使用 LLM · 写入与回读写入真实日志</span></div>';
    }
    if (card === "daily") {
      const scenario = getScenario("daily-readonly");
      const preset = getIntensity(cfg.intensity) || state.catalog.intensities[0];
      const totals = moduleTotals(cfg, "daily");
      const problem = cfgProblem(cfg, "daily");
      const ready = cardReady("daily") && !state.busy;
      const emptyConfig = totals.accounts === 0 && eligible > 0 && !!(scenario && scenario.ready);
      const unavailable = !(scenario && scenario.ready) ? ((scenario && scenario.unavailableReason) || "该场景当前不可启动") : (eligible <= 0 ? "没有可用账号，请先导入账号" : problem || "请先完成卡片配置或导入账号。");
      const titleChips = emptyConfig ? chip("未配置", "neutral") + chip(preset.label, "neutral") + chip("只读", "green") : chip(totals.accounts + " 人", "blue") + chip(totals.moduleCount + " 个模块", "neutral") + chip("并发合计 " + totals.concurrency, "neutral") + chip("只读", "green");
      const leadLine = emptyConfig ? "尚未配置模块、宏与账号；配置完成后可开始只读模拟。" : "按功能模块执行一次性只读批次；同模块同时最多 N 个账号运行，账号可多于 N，其余排队等待。";
      const accentLine = "画像在开始只读模拟时随机分配 · 一次运行内固定；本次实际账号与模块归属将作为最近日常样本，常驻可沿用并锁定。";
      const hint = ready ? '<kbd>Ctrl</kbd> + <kbd>Enter</kbd> 开始 · 只读' : "应用配置后可开始";
      return '<div class="action-bar"><div class="action-info"><div class="action-title-row"><span class="action-title">日常只读活跃</span>' + titleChips + '</div>' +
        '<div class="action-line">' + esc(leadLine) + '</div>' +
        '<div class="action-line accent">' + esc(accentLine) + '</div>' +
        (!ready && !emptyConfig ? '<div class="action-line warning">' + esc(unavailable) + '</div>' : "") +
        '</div><div class="btn-col"><button type="button" class="primary-btn big" data-action="start-run" aria-keyshortcuts="Control+Enter" aria-busy="' + (state.busy ? "true" : "false") + '"' + (!ready ? " disabled" : "") + '>' + (state.busy ? "正在创建…" : "▶ 开始只读模拟") + '</button><span class="tiny soft kbd-hint">' + hint + '</span></div></div>' +
        '<div class="safety-line"><div class="safety-items">' + safeItemHtml("green", "G0/P0/P1 + P2 只读业务宏白名单") + safeItemHtml("green", "写 / 导出 / 副作用未加载") + safeItemHtml("green", "验证码 / 登录提示自动暂停") + '</div><span class="tiny soft">不使用 LLM 逐条思考 · 每个动作写入真实日志</span></div>';
    }
    const totals = moduleTotals(cfg, "resident");
    const count = totals.accounts;
    const ready = cardReady("resident") && !state.busy;
    const sourceLabel = cfg.accountSource === "daily-sample" ? "沿用日常样本" : "自定义分配";
    const currentMax = Number(state.catalog.limits.maxBrowsers || 0);
    const warn = count > 0 ? "启动后进入专用运行面板；全局在线槽自动匹配为 ≥ " + count + " 且 ≤64（当前 " + currentMax + "，停止后恢复）" : "请先完成常驻账号池配置";
    const problem = cfgProblem(cfg, "resident");
    const unavailable = !ready ? (eligibleAccountCount() <= 0 ? "没有可用账号" : (problem || "请检查业务宏与账号池配置")) : "";
    return '<div class="action-bar resident-action-bar"><div class="action-info"><div class="action-title-row"><span class="action-title">常驻活跃</span>' + chip((count || 0) + " 个账号", "blue") + chip(sourceLabel, "blue") + chip("只读", "green") + '</div>' +
      '<div class="action-line">账号按批次登录执行：仅本批选中账号登录，任务完成后保持在线至下一批开始前退出登录；每批开始间隔 30±6 分钟，各模块每次各取 N 个账号执行 1 个所属模块只读宏；账号池轮完一遍自动结束。</div>' +
      '<div class="action-line ' + (count > 15 ? "amber-text" : "accent") + '">' + esc(warn) + '</div>' +
      (unavailable ? '<div class="action-line warning">' + esc(unavailable) + '</div>' : '') +
      '</div><div class="btn-col"><button type="button" class="primary-btn big" data-action="rc-start-resident" aria-busy="' + (state.busy ? "true" : "false") + '"' + (!ready ? " disabled" : "") + '>' + (state.busy ? "正在启动…" : "▶ 开始常驻活跃") + '</button><span class="tiny soft kbd-hint">关闭应用即停止 · 不后台常驻</span></div></div>' +
      '<div class="safety-line"><div class="safety-items">' + safeItemHtml("green", "仅 G0/P0/P1 已校准只读宏") + safeItemHtml("green", "常驻与一次性模拟互斥") + safeItemHtml("green", "验证码只暂停该账号") + '</div><span class="tiny soft">应用关闭即停止 · 不后台常驻</span></div>';
  }

  window.renderWorkbench = function renderWorkbenchV4() {
    if (!state.catalog) return "";
    return '<div class="workbench-v4">' + renderIntroV4() + renderUpdateBanner() +
      '<div class="scn-grid-v4" role="radiogroup" aria-label="模拟场景">' + CARD_KEYS.map(renderCardV4).join("") + '</div>' +
      renderControlStripV4() + renderActionBarV4() + '</div>';
  };

  // ---- Run request / write confirmation --------------------------------
  window.buildRunRequest = function buildRunRequestV4(overrides = {}) {
    if (!state.catalog) return null;
    const scenarioId = overrides.scenarioId ?? state.scenarioId;
    const scenario = getScenario(scenarioId);
    if (!scenario || !scenario.ready) { showToast((scenario && scenario.unavailableReason) || "该场景当前不可启动", "error"); return null; }
    if (scenario.requiresWrite === true) {
      const cfg = state.cardConfig.write;
      const intensityId = overrides.intensity ?? cfg.intensity ?? state.intensity;
      const preset = getIntensity(intensityId);
      if (!preset) { showToast("强度档无效", "error"); return null; }
      const eligible = eligibleCount();
      let userIds = null;
      if (Array.isArray(overrides.userIds)) userIds = overrides.userIds.slice();
      else if (overrides.userCount === undefined && cfg.accountSource === "specified") userIds = cfg.userIds.slice();
      const count = userIds ? userIds.length : Number(overrides.userCount ?? state.userCount ?? cfg.count);
      if (!Number.isInteger(count) || count < 1 || count > eligible) { showToast("模拟用户数必须在 1–" + eligible + " 之间", "error"); return null; }
      const seedValue = Number(overrides.seed ?? state.seed);
      if (!Number.isInteger(seedValue) || seedValue < 0 || seedValue > 2147483647) { showToast("随机种子必须是 0–2147483647 的整数", "error"); return null; }
      const macroIds = Array.isArray(overrides.macroIds) ? overrides.macroIds.slice() : (cfg.macroIds || []).slice();
      if (!macroIds.length) { showToast("至少需要选择 1 个业务宏", "error"); return null; }
      const body = { scenarioId, intensity: intensityId, userCount: count, seed: seedValue, macroIds };
      if (userIds) body.userIds = userIds;
      const quotaBody = Object.prototype.hasOwnProperty.call(overrides, "quotas") ? overrides.quotas : state.quotaOverrides;
      if (quotaBody && !userIds) body.quotas = quotaBody;
      if (count === eligible && overrides.confirmAll === true) body.confirmAll = true;
      if (overrides.confirmWrites === true) body.confirmWrites = true;
      return body;
    }
    const cfg = state.cardConfig.daily;
    const intensityId = overrides.intensity ?? (cfg && cfg.intensity) ?? state.intensity;
    if (!getIntensity(intensityId)) { showToast("强度档无效", "error"); return null; }
    const seedValue = Number(overrides.seed ?? state.seed);
    if (!Number.isInteger(seedValue) || seedValue < 0 || seedValue > 2147483647) { showToast("随机种子必须是 0–2147483647 的整数", "error"); return null; }
    const problem = cfgProblem(cfg, "daily");
    if (problem) { showToast(problem, "error"); return null; }
    const modules = moduleTotals(cfg, "daily").modules.map((m) => ({ moduleId: m.def.id, macroIds: m.entry.macroIds.slice(), userIds: m.entry.userIds.slice(), concurrency: m.entry.concurrency }));
    if (!modules.length) { showToast("请至少为 1 个模块设置账号人数", "error"); return null; }
    return { scenarioId: "daily-readonly", intensity: intensityId, seed: seedValue, modules };
  };

  async function launchRunV4(body) {
    if (state.busy) return;
    state.runConfirm = null;
    state.busy = true;
    state.scenarioId = body.scenarioId; state.intensity = body.intensity; state.seed = body.seed;
    if (Array.isArray(body.modules)) state.userCount = countModuleAccounts(body.modules);
    else state.userCount = body.userCount;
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
      state.dailySampleDetail = null;
      if (typeof savePrefs === "function") savePrefs();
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
  window.launchRun = launchRunV4;

  window.startRun = function startRunV4(overrides = {}) {
    if (state.busy || !state.catalog) return;
    const body = buildRunRequest(overrides);
    if (!body) return;
    const scenario = getScenario(body.scenarioId);
    if (scenario && scenario.requiresWrite === true && overrides.confirmWrites !== true) {
      state.runConfirm = Object.assign({}, body, { confirmWrites: true }, body.userCount === eligibleCount() ? { confirmAll: true } : {});
      state.modalReturnFocus = describeFocus(document.activeElement);
      render();
      return;
    }
    if (!Array.isArray(body.modules) && body.userCount === eligibleCount() && overrides.confirmAll !== true) {
      state.runConfirm = Object.assign({}, body, { confirmAll: true }, scenario && scenario.requiresWrite === true ? { confirmWrites: true } : {});
      state.modalReturnFocus = describeFocus(document.activeElement);
      render();
      return;
    }
    launchRunV4(body);
  };

  window.renderRunConfirmModal = function renderRunConfirmModalV4() {
    if (!state.runConfirm) return "";
    const request = state.runConfirm;
    const scenario = getScenario(request.scenarioId);
    const isWrite = scenario && scenario.requiresWrite === true;
    if (!isWrite) {
      const count = Number(request.userCount || 0);
      const preset = getIntensity(request.intensity) || getIntensity("standard");
      return '<div class="modal-backdrop" data-modal="run-confirm" role="dialog" aria-modal="true" aria-labelledby="run-confirm-title">' +
        '<div class="modal-card"><div class="modal-head"><div class="modal-head-left"><span class="modal-icon">!</span><div><div class="modal-eyebrow">全量样本 · 运行前确认</div><div class="modal-title" id="run-confirm-title">确认用全部可模拟账号运行？</div></div></div>' + chip(count + " 人", "amber") + '</div>' +
        '<div class="modal-body"><p>本次会选中全部 ' + fmtCount(count) + ' 个可模拟账号，使用「' + esc(scenario ? scenario.title : "日常只读活跃") + '」和「' + esc(preset ? preset.label : "标准") + '」节律；不会一次打开全部会话，按当前并发槽分批执行。</p></div>' +
        '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="cancel-run-confirm" data-autofocus>← 取消，返回修改</button><button type="button" class="primary-btn modal-btn" data-action="confirm-run">确认并开始</button></div></div></div>';
    }
    const macroCount = Array.isArray(request.macroIds) ? request.macroIds.length : 166;
    const count = Number(request.userCount || 0);
    const sample = request.userIds ? "指定账号 " + count + " 人" : "随机抽取 " + count + " 人";
    const writeList = writeMacros();
    const chosenMacros = new Set(Array.isArray(request.macroIds) && request.macroIds.length ? request.macroIds : writeList.map((m) => m.id));
    const typeOrder = WRITE_TYPE_ORDER.map((type) => ({ type, count: writeList.filter((m) => (m.actionType || "写入") === type && chosenMacros.has(m.id)).length }));
    writeList.forEach((m) => { const type = m.actionType || "写入"; if (!WRITE_TYPE_ORDER.includes(type) && chosenMacros.has(m.id)) { let extra = typeOrder.find((item) => item.type === type); if (!extra) { extra = { type, count: 0 }; typeOrder.push(extra); } extra.count += 1; } });
    const breakdown = typeOrder.filter((item) => item.count > 0).map((item) => item.type + " " + item.count).join(" · ");
    const allFive = WRITE_TYPE_ORDER.every((type) => typeOrder.some((item) => item.type === type && item.count > 0));
    return '<div class="modal-backdrop" data-modal="run-confirm" role="dialog" aria-modal="true" aria-labelledby="run-confirm-title">' +
      '<div class="modal-card write-confirm-card"><div class="write-confirm-head"><span class="write-confirm-icon">!</span><div class="write-confirm-copy"><div class="modal-eyebrow write-eyebrow">隔离写入实验 · 运行前确认</div><div class="modal-title" id="run-confirm-title">确认开始隔离写入实验？</div><div class="tiny soft">只在本机合成对象实验室执行，不影响真实业务数据。</div></div>' + chip("写入", "amber") + '</div>' +
      '<div class="write-confirm-detail">' +
        writeConfirmRow("执行范围", "仅本机 /write-lab 合成对象（当前浏览器上下文）") +
        writeConfirmRow("账号与规模", sample + " · 轻量") +
        writeConfirmRow("写入宏", macroCount + " 个隔离写入宏" + (allFive ? " · 5 类构成" : " · 已选分类") + "：" + breakdown) +
        writeConfirmRow("安全边界", "不连接真实目标系统；不自动重试、不自动 LLM 自愈；每步写入后回读并写入双层日志。") +
      '</div>' +
      '<div class="write-confirm-safe">' + dot("green") + '<span>不会写入真实业务数据</span><span class="soft">· 只操作本机合成对象</span></div>' +
      '<div class="write-confirm-actions"><button type="button" class="secondary-btn modal-btn write-cancel-btn" data-action="cancel-run-confirm" data-autofocus>取消，返回检查</button><span class="write-esc-hint">Esc 取消</span><button type="button" class="modal-btn write-confirm-btn" data-action="confirm-run">确认开始隔离写入</button></div>' +
      '<div class="write-confirm-foot">' + dot("green") + '<span>取消不会打开任何账号会话 · 确认后仍需按现有流程暂停 / 停止</span></div>' +
    '</div></div>';
  };
  function writeConfirmRow(label, value) {
    return '<div class="write-confirm-row"><span class="write-confirm-key">' + esc(label) + '</span><span class="write-confirm-val">' + esc(value) + '</span></div>';
  }

  // ---- Card configuration drawer ---------------------------------------
  function cardDisplayName(card) { return card === "daily" ? "日常只读活跃" : card === "resident" ? "常驻活跃" : "隔离写入实验"; }
  function cloneCardDraft(card) {
    const cfg = state.cardConfig[card] || {};
    if (card === "write") return { macroIds: (cfg.macroIds || []).slice(), accountSource: cfg.accountSource || "random", userIds: (cfg.userIds || []).slice(), count: Number(cfg.count) || 0, intensity: cfg.intensity || "light" };
    if (card === "daily") return { modules: normalizeModules(cfg.modules, "daily"), intensity: cfg.intensity || "standard" };
    const draft = { accountSource: cfg.accountSource === "daily-sample" ? "daily-sample" : "custom", dailyRunId: cfg.dailyRunId || "", modules: normalizeModules(cfg.modules, "resident") };
    if (draft.accountSource === "daily-sample") syncDraftWithSample(draft);
    return draft;
  }
  function nextAccountBatchToken(ui) { ui.accountBatchToken = (Number(ui.accountBatchToken) || 0) + 1; return ui.accountBatchToken; }
  function resetAccountBatchState(ui) {
    if (!ui) return;
    ui.accountPasteModuleId = ""; ui.accountPasteText = ""; ui.accountBatchBusy = false; ui.accountBatchError = ""; ui.accountBatchResult = null; ui.accountBatchUndo = null;
    nextAccountBatchToken(ui);
  }
  function clearAccountBatchForManualChange(ui, moduleId) {
    if (!ui) return;
    const touchesResult = ui.accountBatchResult && ui.accountBatchResult.moduleId === moduleId;
    const touchesUndo = ui.accountBatchUndo && ui.accountBatchUndo.moduleId === moduleId;
    if (touchesResult || touchesUndo || ui.accountBatchError) { ui.accountBatchResult = null; ui.accountBatchUndo = null; ui.accountBatchError = ""; }
  }
  function resetDrawerPickers(ui) { ui.showMacroList = false; ui.macroSearch = ""; ui.accountSearch = ""; ui.macroModuleId = ""; ui.accountModuleId = ""; ui.moduleMacroSearch = ""; resetAccountBatchState(ui); }
  async function openCardConfigDrawer(card) {
    if (!CARD_KEYS.includes(card)) return;
    state.modalReturnFocus = describeFocus(document.activeElement);
    const ui = state.cardConfigUi;
    ui.open = true; ui.card = card; ui.draft = cloneCardDraft(card); resetDrawerPickers(ui); ui.accountsError = "";
    render();
    let changed = false;
    if (!Array.isArray(state.moduleAccounts)) {
      ui.accountsLoading = true; render();
      await loadModuleAccounts();
      await ensureDailySampleDetail();
      syncModuleAccountsIntoConfigs();
      ui.accountsLoading = false; changed = true;
    } else if (card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") {
      const before = currentSampleModules().length;
      await ensureDailySampleDetail();
      if (!before && currentSampleModules().length) changed = true;
    }
    if (changed && ui.open && ui.card === card) { ui.draft = cloneCardDraft(card); render(); }
  }
  function closeCardConfigDrawer() {
    const ui = state.cardConfigUi;
    if (!ui.open) return;
    const card = ui.card;
    ui.open = false; ui.card = null; ui.draft = null; resetDrawerPickers(ui);
    state.focusRequest = state.modalReturnFocus || ("[data-action='rc-open-config'][data-value='" + card + "']");
    state.modalReturnFocus = null;
    render();
  }
  function syncDraftWithSample(draft) {
    const smods = currentSampleModules();
    if (!smods.length || !draft) return draft;
    const entries = orderedDraftEntries(draft).map((x) => x.entry);
    smods.forEach((sm) => {
      const def = moduleDef(sm.moduleId);
      if (!def) return;
      let entry = entries.find((e) => e.moduleId === sm.moduleId);
      if (!entry) { entry = { moduleId: sm.moduleId, enabled: true, macroIds: moduleMacroIds(def, "resident"), userIds: [], concurrency: Math.max(1, Math.min(1, sm.userCount || 1)) }; entries.push(entry); }
      if (!Array.isArray(entry.macroIds)) entry.macroIds = moduleMacroIds(def, "resident");
      let conc = Number(entry.concurrency);
      if (!Number.isInteger(conc) || conc < 1) conc = Math.max(1, Math.min(1, sm.userCount || 1));
      if (sm.userCount > 0 && conc > sm.userCount) conc = sm.userCount;
      entry.concurrency = conc;
    });
    draft.modules = entries;
    return draft;
  }
  function draftModuleEntry(moduleId) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || !ui.draft) return null;
    return (ui.draft.modules || []).find((m) => m && m.moduleId === moduleId) || null;
  }
  function draftModuleAccountCount(moduleId) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.draft) return 0;
    if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") { const sm = currentSampleModules().find((m) => m.moduleId === moduleId); return sm ? Number(sm.userCount || 0) : 0; }
    const entry = draftModuleEntry(moduleId);
    return entry && Array.isArray(entry.userIds) ? entry.userIds.length : 0;
  }
  function clampEntryConcurrency(entry) {
    if (!entry) return;
    let conc = Number(entry.concurrency);
    if (!Number.isInteger(conc) || conc < 1) conc = 1;
    const len = Array.isArray(entry.userIds) ? entry.userIds.length : 0;
    entry.concurrency = len > 0 ? Math.min(conc, len) : 1;
  }
  function clampDraftConcurrency(moduleId) { clampEntryConcurrency(draftModuleEntry(moduleId)); }
  function focusActionFor(action, moduleId) { return '[data-action="' + action + '"][data-value="' + moduleId + '"]'; }
  function draftModuleMaxAccountCount(moduleId) {
    const ui = state.cardConfigUi; const entry = draftModuleEntry(moduleId);
    if (!ui || !ui.draft || !entry) return 0;
    const limits = moduleLimits();
    const pool = accountIdsPool();
    const current = Array.isArray(entry.userIds) ? entry.userIds : [];
    const currentSet = new Set(current);
    const others = collectModuleAccounts((ui.draft.modules || []).filter((m) => m && m.moduleId !== moduleId));
    const union = new Set([...others, ...currentSet]);
    const slots = Math.max(0, limits.maxAccounts - union.size);
    const addExisting = pool.filter((id) => !currentSet.has(id) && others.has(id)).length;
    const addNew = pool.filter((id) => !currentSet.has(id) && !union.has(id)).length;
    return Math.max(0, Math.min(limits.maxAccounts, current.length + addExisting + Math.min(addNew, slots)));
  }
  function draftAccountLimitMessage(moduleId) {
    const ui = state.cardConfigUi;
    const max = moduleLimits().maxAccounts;
    return "没有更多可用账号可分配到该模块（账号池共 " + accountIdsPool().length + " 人，去重后合计最多 " + max + " 人）";
  }
  function applyDraftAccountCount(moduleId, target) {
    const ui = state.cardConfigUi; const entry = draftModuleEntry(moduleId);
    if (!ui || !ui.draft || !entry) return 0;
    if (ui.accountBatchBusy) return Array.isArray(entry.userIds) ? entry.userIds.length : 0;
    if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") return Array.isArray(entry.userIds) ? entry.userIds.length : 0;
    const limits = moduleLimits();
    const pool = accountIdsPool();
    const others = collectModuleAccounts((ui.draft.modules || []).filter((m) => m && m.moduleId !== moduleId));
    let ids = Array.isArray(entry.userIds) ? entry.userIds.slice() : [];
    const desired = Math.max(0, Math.floor(Number(target) || 0));
    if (desired < ids.length) ids = ids.slice(0, desired);
    const union = new Set([...others, ...ids]);
    while (ids.length < desired) {
      const next = pool.find((id) => !ids.includes(id) && (union.has(id) || union.size < limits.maxAccounts));
      if (!next) break;
      ids.push(next); union.add(next);
    }
    entry.userIds = ids;
    entry.enabled = ids.length > 0;
    clampEntryConcurrency(entry);
    clearAccountBatchForManualChange(ui, moduleId);
    return ids.length;
  }
  function adjustDraftAccountCount(moduleId, delta) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft || ui.card === "write" || ui.accountBatchBusy) return;
    if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") return;
    const entry = draftModuleEntry(moduleId); if (!entry) return;
    const current = Array.isArray(entry.userIds) ? entry.userIds.length : 0;
    const max = draftModuleMaxAccountCount(moduleId);
    if (delta > 0 && current >= max) { showToast(draftAccountLimitMessage(moduleId), "error"); return; }
    const target = Math.max(0, Math.min(64, current + delta));
    if (target === current) return;
    const after = applyDraftAccountCount(moduleId, target);
    const nextMax = draftModuleMaxAccountCount(moduleId);
    let action = delta > 0 ? "cfg-module-accounts-inc" : "cfg-module-accounts-dec";
    if (action === "cfg-module-accounts-inc" && after >= nextMax) action = "cfg-module-accounts-dec";
    if (action === "cfg-module-accounts-dec" && after <= 0) action = "cfg-module-accounts-inc";
    const chosenDisabled = (action === "cfg-module-accounts-inc" && after >= nextMax) || (action === "cfg-module-accounts-dec" && after <= 0);
    state.focusRequest = chosenDisabled ? "#cfg-account-count-" + moduleId : focusActionFor(action, moduleId);
    render();
  }
  function setDraftAccountCount(moduleId, rawValue) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft || ui.card === "write" || ui.accountBatchBusy) return false;
    if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") return false;
    const entry = draftModuleEntry(moduleId); if (!entry) return false;
    const text = String(rawValue ?? "").trim();
    if (!/^\d+$/.test(text)) { showToast("账号人数必须是 0 以上的整数", "error"); render(); return false; }
    let target = Number(text);
    if (!Number.isSafeInteger(target) || target < 0) { showToast("账号人数必须是 0 以上的整数", "error"); render(); return false; }
    const max = draftModuleMaxAccountCount(moduleId);
    if (target > max) target = max;
    if (target > 64) target = 64;
    applyDraftAccountCount(moduleId, target);
    if (Number(text) > target) showToast("账号人数最多 " + target + " 人（受账号池与去重合计上限约束）", "error");
    render();
    return true;
  }
  function setDraftConcurrencyValue(moduleId, rawValue) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft || ui.accountBatchBusy) return false;
    const entry = draftModuleEntry(moduleId); if (!entry) return false;
    const text = String(rawValue ?? "").trim();
    const value = Number(text);
    if (!/^\d+$/.test(text) || !Number.isInteger(value) || value < 1 || value > 64) { showToast("并发 N 必须是 1–64 的整数", "error"); render(); return false; }
    entry.concurrency = value;
    clearAccountBatchForManualChange(ui, moduleId);
    render();
    return true;
  }
  function toggleDraftAccount(moduleId, userId) {
    const ui = state.cardConfigUi;
    if (!ui.open || !ui.draft || !ui.draft.modules || ui.accountBatchBusy) return;
    if (ui.card === "write") {
      const max = maxAccountsFor("write");
      const set = new Set(ui.draft.userIds);
      if (set.has(userId)) set.delete(userId);
      else if (set.size < max) set.add(userId);
      else { showToast("最多选择 " + max + " 个账号", "error"); return; }
      ui.draft.userIds = Array.from(set);
      render(); return;
    }
    if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") return;
    const def = moduleDef(moduleId);
    const entry = draftModuleEntry(moduleId);
    if (!def || !entry) return;
    if (!Array.isArray(entry.userIds)) entry.userIds = [];
    if (ui.card === "daily" || ui.card === "resident") {
      const raw = rawAccounts().find((a) => a && a.userId === userId);
      if (!raw) { showToast("该账号不存在，不能加入模块", "error"); return; }
    }
    if (entry.userIds.includes(userId)) {
      entry.userIds = entry.userIds.filter((id) => id !== userId);
      entry.enabled = entry.userIds.length > 0;
      clampDraftConcurrency(moduleId);
      clearAccountBatchForManualChange(ui, moduleId);
      render(); return;
    }
    const union = collectModuleAccounts(ui.draft.modules);
    const max = moduleLimits().maxAccounts;
    if (!union.has(userId) && union.size >= max) { showToast("账号池合计最多 " + max + " 人（同一账号加入多个模块不重复计数）", "error"); return; }
    entry.userIds = entry.userIds.concat([userId]);
    entry.enabled = true;
    clampDraftConcurrency(moduleId);
    clearAccountBatchForManualChange(ui, moduleId);
    render();
  }
  function toggleDraftModuleGroup(moduleId, groupKey) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
    const def = moduleDef(moduleId); const entry = draftModuleEntry(moduleId); if (!def || !entry) return;
    const group = moduleGroups(def, ui.card).find((g) => g.key === groupKey); if (!group || group.disabled) return;
    const allowed = new Set(moduleMacroIds(def, ui.card));
    const selected = new Set((entry.macroIds || []).filter((id) => allowed.has(id)));
    const allSelected = group.macros.length > 0 && group.macros.every((id) => selected.has(id));
    group.macros.forEach((id) => { if (allSelected) selected.delete(id); else selected.add(id); });
    entry.macroIds = Array.from(selected);
    render();
  }
  function toggleDraftModuleMacro(moduleId, macroId) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
    const def = moduleDef(moduleId); const entry = draftModuleEntry(moduleId); if (!def || !entry) return;
    const allowed = new Set(moduleMacroIds(def, ui.card)); if (!allowed.has(macroId)) return;
    const set = new Set((entry.macroIds || []).filter((id) => allowed.has(id)));
    if (set.has(macroId)) set.delete(macroId); else set.add(macroId);
    entry.macroIds = Array.from(set);
    render();
  }
  function setDraftModuleMacros(moduleId, mode) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
    const def = moduleDef(moduleId); const entry = draftModuleEntry(moduleId); if (!def || !entry) return;
    if (mode === "none") entry.macroIds = [];
    else if (mode === "calibrated") entry.macroIds = Array.isArray(def.calibratedMacroIds) ? def.calibratedMacroIds.slice() : [];
    else entry.macroIds = moduleMacroIds(def, ui.card);
    render();
  }
  function adjustDraftConcurrency(moduleId, delta) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft || ui.accountBatchBusy) return;
    const entry = draftModuleEntry(moduleId); if (!entry) return;
    const count = draftModuleAccountCount(moduleId);
    if (count <= 0) return;
    let current = Number(entry.concurrency); if (!Number.isInteger(current) || current < 1) current = 1;
    const maxConc = Math.min(64, count);
    const next = Math.min(maxConc, Math.max(1, current + delta));
    if (next === entry.concurrency) return;
    entry.concurrency = next;
    clearAccountBatchForManualChange(ui, moduleId);
    let action = delta > 0 ? "cfg-module-concurrency-inc" : "cfg-module-concurrency-dec";
    if (action === "cfg-module-concurrency-inc" && entry.concurrency >= maxConc) action = "cfg-module-concurrency-dec";
    if (action === "cfg-module-concurrency-dec" && entry.concurrency <= 1) action = "cfg-module-concurrency-inc";
    const chosenDisabled = (action === "cfg-module-concurrency-inc" && entry.concurrency >= maxConc) || (action === "cfg-module-concurrency-dec" && entry.concurrency <= 1);
    state.focusRequest = chosenDisabled ? "#cfg-concurrency-" + moduleId : focusActionFor(action, moduleId);
    render();
  }
  function applyCardConfig() {
    const ui = state.cardConfigUi;
    const card = ui.card;
    const draft = ui.draft;
    if (!ui.open || !card || !draft || ui.accountBatchBusy) return;
    const problem = cfgProblem(draft, card);
    if (problem) { showToast(problem, "error"); return; }
    if (card === "write") {
      const cfg = state.cardConfig.write;
      const allowed = new Set(writeMacros().map((m) => m.id));
      cfg.macroIds = draft.macroIds.filter((id) => allowed.has(id));
      cfg.accountSource = draft.accountSource;
      cfg.userIds = draft.userIds.slice();
      cfg.count = Number(draft.count);
      cfg.intensity = draft.intensity;
    } else if (card === "daily") {
      const modules = normalizeModules(draft.modules, "daily").map((m) => ({ moduleId: m.moduleId, enabled: m.userIds.length > 0, macroIds: m.macroIds.slice(), userIds: m.userIds.slice(), concurrency: m.concurrency }));
      state.cardConfig.daily = { modules, intensity: ["light", "standard", "peak"].includes(draft.intensity) ? draft.intensity : "standard" };
    } else {
      const modules = normalizeModules(draft.modules, "resident").map((m) => ({ moduleId: m.moduleId, enabled: m.userIds.length > 0, macroIds: m.macroIds.slice(), userIds: m.userIds.slice(), concurrency: m.concurrency }));
      state.cardConfig.resident = { accountSource: draft.accountSource === "daily-sample" ? "daily-sample" : "custom", dailyRunId: draft.accountSource === "daily-sample" ? (draft.dailyRunId || (latestDailySample() ? latestDailySample().id : "")) : "", modules };
    }
    if (state.activeCard === card) syncActiveCardState();
    saveCardPrefs();
    ui.open = false; ui.card = null; ui.draft = null; resetDrawerPickers(ui);
    state.focusRequest = state.modalReturnFocus || ("[data-action='rc-open-config'][data-value='" + card + "']");
    state.modalReturnFocus = null;
    render();
    showToast(cardDisplayName(card) + " 的卡片配置已应用", "ok");
  }

  // ---- Module account selector: Excel upload / paste list -----------------
  function normalizePastedAccountText(text) { return String(text ?? "").replace(/\r\n?/g, "\n"); }
  function revealAccountPickerElement(selector) {
    const el = document.querySelector(selector);
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }
  function isEditableFocusTarget(element) {
    return element instanceof Element && (element.tagName === "INPUT" || element.tagName === "TEXTAREA" || element.tagName === "SELECT" || element.isContentEditable || !!element.closest("[contenteditable='true']"));
  }
  function accountArrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk));
    return window.btoa(binary);
  }
  function classifyAccountMatch(ui, moduleId, matchedUserIds) {
    const pool = accountPool();
    const poolSet = new Set(pool.map((a) => String(a.userId || "")));
    const available = []; const unavailable = []; const seen = new Set();
    (Array.isArray(matchedUserIds) ? matchedUserIds : []).forEach((raw) => {
      if (typeof raw !== "string" || !raw || seen.has(raw)) return;
      seen.add(raw);
      if (!poolSet.has(raw)) { unavailable.push(raw); return; }
      available.push(raw);
    });
    return { available, owned: [], unavailable };
  }
  function accountBatchNoMatchMessage(counts) {
    const parts = [];
    if (counts.unavailableCount > 0) parts.push("不可用 " + counts.unavailableCount + " 人");
    if (counts.missingCount > 0) parts.push("未找到 " + counts.missingCount + " 人");
    if (counts.ambiguousCount > 0) parts.push("姓名重复 " + counts.ambiguousCount + " 人");
    if (!parts.length) parts.push("没有匹配到可用账号");
    return "未匹配并选中任何账号：" + parts.join("、") + "；原选择未改变。";
  }
  function applyModuleAccountMatchResult(moduleId, result, meta) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || !ui.draft || ui.accountModuleId !== moduleId) return false;
    if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") return false;
    const entry = draftModuleEntry(moduleId);
    if (!entry) return false;
    const source = meta && meta.source === "file" ? "file" : "paste";
    const filename = meta && typeof meta.filename === "string" ? meta.filename : "";
    const matched = result && Array.isArray(result.matchedUserIds) ? result.matchedUserIds : [];
    const classified = classifyAccountMatch(ui, moduleId, matched);
    const available = classified.available; const ownedCount = classified.owned.length; const unavailableCount = classified.unavailable.length;
    const missingCount = Number(result && result.missingCount) || 0;
    const ambiguousCount = Number(result && result.ambiguousCount) || 0;
    const duplicateCount = Number(result && result.duplicateCount) || 0;
    const rowCount = Number(result && result.rowCount) || 0;
    const matchedCount = Number(result && result.matchedCount) || matched.length;
    const counts = { ownedCount, unavailableCount, missingCount, ambiguousCount };
    if (!available.length) {
      ui.accountBatchResult = null; ui.accountBatchUndo = null;
      ui.accountBatchError = accountBatchNoMatchMessage(counts);
      if (source === "paste") { ui.accountPasteModuleId = moduleId; state.focusRequest = "#cfg-account-paste-input"; }
      else { state.focusRequest = '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]'; }
      render();
      revealAccountPickerElement(source === "paste" ? "#cfg-account-paste-input" : '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]');
      return false;
    }
    const othersUnion = collectModuleAccounts((ui.draft.modules || []).filter((m) => m && m.moduleId !== moduleId));
    const unionAfter = new Set([...othersUnion, ...available]);
    if (unionAfter.size > moduleLimits().maxAccounts) {
      ui.accountBatchResult = null; ui.accountBatchUndo = null;
      ui.accountBatchError = "账号池按去重人数合计 " + unionAfter.size + " 人，超过上限 " + moduleLimits().maxAccounts + " 人；请减少名单或先移除其他模块的部分账号。";
      if (source === "paste") { ui.accountPasteModuleId = moduleId; state.focusRequest = "#cfg-account-paste-input"; }
      else { state.focusRequest = '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]'; }
      render();
      revealAccountPickerElement(source === "paste" ? "#cfg-account-paste-input" : '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]');
      return false;
    }
    const oldIds = Array.isArray(entry.userIds) ? entry.userIds.slice() : [];
    const oldConcRaw = Number(entry.concurrency);
    const oldConc = Number.isInteger(oldConcRaw) && oldConcRaw >= 1 ? Math.min(64, oldConcRaw) : 1;
    const oldEnabled = typeof entry.enabled === "boolean" ? entry.enabled : oldIds.length > 0;
    const snapshot = { moduleId, userIds: oldIds.slice(), concurrency: oldConc, enabled: oldEnabled };
    entry.userIds = available.slice();
    entry.enabled = true;
    entry.concurrency = Math.max(1, Math.min(oldConc, available.length));
    const unmatchedCount = missingCount + ambiguousCount + unavailableCount;
    ui.accountBatchUndo = snapshot;
    ui.accountBatchResult = {
      moduleId, source, filename, label: source === "file" ? filename : "粘贴名单",
      selectedCount: available.length, ownedCount, unavailableCount, missingCount, ambiguousCount, unmatchedCount, duplicateCount, rowCount, matchedCount, previousCount: oldIds.length,
    };
    ui.accountBatchError = "";
    ui.accountPasteModuleId = ""; ui.accountPasteText = "";
    state.focusRequest = '[data-action="cfg-module-accounts-undo"][data-value="' + moduleId + '"]';
    render();
    revealAccountPickerElement(".cfg-batch-result");
    return true;
  }
  function undoModuleAccountBatch(moduleId) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || ui.accountBatchBusy) return false;
    const targetId = moduleId || ui.accountModuleId;
    const undo = ui.accountBatchUndo;
    if (!undo || undo.moduleId !== targetId) return false;
    const entry = draftModuleEntry(targetId);
    if (!entry) return false;
    const source = ui.accountBatchResult && ui.accountBatchResult.source;
    entry.userIds = Array.isArray(undo.userIds) ? undo.userIds.slice() : [];
    entry.concurrency = Number.isInteger(Number(undo.concurrency)) && Number(undo.concurrency) >= 1 ? Math.min(64, Number(undo.concurrency)) : 1;
    entry.enabled = !!undo.enabled;
    ui.accountBatchUndo = null; ui.accountBatchResult = null; ui.accountBatchError = "";
    state.focusRequest = source === "paste" ? '[data-action="cfg-module-accounts-paste-toggle"][data-value="' + targetId + '"]' : '[data-action="cfg-module-accounts-upload"][data-value="' + targetId + '"]';
    render();
    revealAccountPickerElement(source === "paste" ? '[data-action="cfg-module-accounts-paste-toggle"][data-value="' + targetId + '"]' : '[data-action="cfg-module-accounts-upload"][data-value="' + targetId + '"]');
    return true;
  }
  function triggerModuleAccountUpload(moduleId) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || ui.accountModuleId !== moduleId || ui.accountBatchBusy) return;
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
    const input = typeof $ === "function" ? $("#cfg-module-accounts-upload-input") : null;
    if (input && typeof input.click === "function") input.click();
  }
  async function handleModuleAccountUploadFile(file) {
    const ui = state.cardConfigUi;
    if (!file || ui.accountBatchBusy || !ui.open || !ui.accountModuleId) return;
    const moduleId = ui.accountModuleId;
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
    ui.accountBatchError = "";
    const lower = String(file.name || "").toLowerCase();
    if (!ACCOUNT_MATCH_EXTENSIONS.some((ext) => lower.endsWith(ext))) { ui.accountBatchError = "仅支持 Excel（.xlsx / .xls）或 CSV / TSV 名单文件"; state.focusRequest = '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]'; render(); return; }
    if (!file.size) { ui.accountBatchError = "文件为空"; state.focusRequest = '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]'; render(); return; }
    if (file.size > ACCOUNT_MATCH_MAX_BYTES) { ui.accountBatchError = "文件不能超过 5 MB"; state.focusRequest = '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]'; render(); return; }
    ui.accountBatchBusy = true; const token = nextAccountBatchToken(ui);
    render();
    try {
      const contentBase64 = accountArrayBufferToBase64(await file.arrayBuffer());
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId || state.cardConfigUi.accountBatchToken !== token) return;
      const result = await api("/api/accounts/match", { method: "POST", body: JSON.stringify({ filename: file.name, contentBase64 }) });
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId || state.cardConfigUi.accountBatchToken !== token) return;
      ui.accountBatchBusy = false;
      applyModuleAccountMatchResult(moduleId, result, { source: "file", filename: file.name });
    } catch (error) {
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId || state.cardConfigUi.accountBatchToken !== token) return;
      ui.accountBatchBusy = false; ui.accountBatchResult = null; ui.accountBatchUndo = null;
      ui.accountBatchError = error && error.message ? error.message : String(error);
      state.focusRequest = '[data-action="cfg-module-accounts-upload"][data-value="' + moduleId + '"]';
      render();
    }
  }
  function toggleModuleAccountPasteEditor(moduleId) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || ui.accountModuleId !== moduleId || ui.accountBatchBusy) return;
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
    if (ui.accountPasteModuleId === moduleId) {
      ui.accountPasteModuleId = ""; ui.accountPasteText = ""; ui.accountBatchError = "";
      state.focusRequest = '[data-action="cfg-module-accounts-paste-toggle"][data-value="' + moduleId + '"]';
      render(); return;
    }
    ui.accountPasteModuleId = moduleId; ui.accountBatchError = "";
    state.focusRequest = "#cfg-account-paste-input";
    render();
    revealAccountPickerElement("#cfg-account-paste-input");
  }
  function closeModuleAccountPasteEditor() {
    const ui = state.cardConfigUi;
    if (!ui || !ui.accountModuleId || ui.accountPasteModuleId !== ui.accountModuleId) return false;
    const moduleId = ui.accountModuleId;
    ui.accountPasteModuleId = ""; ui.accountPasteText = ""; ui.accountBatchError = "";
    state.focusRequest = '[data-action="cfg-module-accounts-paste-toggle"][data-value="' + moduleId + '"]';
    render();
    return true;
  }
  async function readModuleAccountClipboard() {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || !ui.accountModuleId || ui.accountBatchBusy) return;
    const moduleId = ui.accountModuleId;
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
    ui.accountPasteModuleId = moduleId; ui.accountBatchError = "";
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") throw new Error("clipboard unavailable");
      const text = await navigator.clipboard.readText();
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId) return;
      if (typeof text !== "string" || text.trim() === "") {
        showToast("剪贴板中没有可用的文本内容，请直接在文本框中按 Ctrl+V 粘贴", "error");
        state.focusRequest = "#cfg-account-paste-input"; render(); revealAccountPickerElement("#cfg-account-paste-input"); return;
      }
      ui.accountPasteText = normalizePastedAccountText(text); ui.accountBatchError = "";
      state.focusRequest = "#cfg-account-paste-input";
      render();
      revealAccountPickerElement("#cfg-account-paste-input");
    } catch (error) {
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId) return;
      showToast("读取剪贴板失败，请直接在文本框中按 Ctrl+V 粘贴", "error");
      state.focusRequest = "#cfg-account-paste-input";
      render();
      revealAccountPickerElement("#cfg-account-paste-input");
    }
  }
  async function submitModuleAccountPaste() {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || !ui.accountModuleId || ui.accountBatchBusy) return;
    const moduleId = ui.accountModuleId;
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
    ui.accountPasteModuleId = moduleId;
    ui.accountBatchError = "";
    const content = String(ui.accountPasteText || "");
    if (!content.trim()) {
      ui.accountBatchError = "请先粘贴账号或姓名名单（每行一个账号或姓名，或含“账号/姓名”表头的列）";
      state.focusRequest = "#cfg-account-paste-input"; render(); revealAccountPickerElement("#cfg-account-paste-input"); return;
    }
    let byteLength = 0;
    try { byteLength = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(content).length : new Blob([content]).size; } catch (error) { byteLength = content.length * 3; }
    if (byteLength > ACCOUNT_MATCH_MAX_BYTES) {
      ui.accountBatchError = "粘贴内容不能超过 5 MB"; state.focusRequest = "#cfg-account-paste-input"; render(); revealAccountPickerElement("#cfg-account-paste-input"); return;
    }
    ui.accountBatchBusy = true; const token = nextAccountBatchToken(ui);
    render();
    try {
      const result = await api("/api/accounts/match", { method: "POST", body: JSON.stringify({ content }) });
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId || state.cardConfigUi.accountBatchToken !== token) return;
      ui.accountBatchBusy = false;
      applyModuleAccountMatchResult(moduleId, result, { source: "paste" });
    } catch (error) {
      if (!state.cardConfigUi.open || state.cardConfigUi.accountModuleId !== moduleId || state.cardConfigUi.accountBatchToken !== token) return;
      ui.accountBatchBusy = false; ui.accountBatchResult = null; ui.accountBatchUndo = null;
      ui.accountBatchError = error && error.message ? error.message : String(error);
      state.focusRequest = "#cfg-account-paste-input";
      render();
      revealAccountPickerElement("#cfg-account-paste-input");
    }
  }
  // legacy write macro/account pickers
  function renderMacroPicker(draft, card) {
    const ui = state.cardConfigUi;
    const groups = macroGroups(card);
    const tiles = groups.map((group) => {
      const checked = group.disabled ? false : group.macros.length > 0 && group.macros.every((m) => draft.macroIds.includes(m.id));
      const some = !checked && group.macros.some((m) => draft.macroIds.includes(m.id));
      const stateClass = checked ? " checked" : (some ? " partial" : "");
      return '<button type="button" class="cfg-group' + stateClass + (group.disabled ? " disabled" : "") + '" data-action="cfg-toggle-group" data-value="' + esc(group.key) + '" aria-pressed="' + (checked ? "true" : "false") + '"' + (group.disabled ? ' disabled' : '') + '><span class="cfg-check">' + (checked ? "✓" : (some ? "−" : "")) + '</span><span class="cfg-group-label">' + esc(group.label) + '</span><span class="cfg-group-count">' + group.count + ' 个</span><span class="cfg-group-status">' + (group.key === "P2" ? "待校准" : "已校准") + '</span></button>';
    }).join("");
    let listHtml = "";
    if (ui.showMacroList) {
      const query = ui.macroSearch.trim().toLowerCase();
      const rows = allowedMacros(card).filter((m) => {
        if (!query) return true;
        return [m.id, m.title, m.description || "", m.actionType || "", m.batch || ""].join(" ").toLowerCase().includes(query);
      });
      const selectedSet = new Set(draft.macroIds);
      listHtml = '<div class="cfg-macro-list-wrap"><input id="cfg-macro-search" class="cfg-search" type="search" data-cfg-search="macro" placeholder="搜索宏编号、名称或说明" autocomplete="off" spellcheck="false" value="' + esc(ui.macroSearch) + '" aria-label="搜索业务宏"><div class="cfg-macro-list">' + (rows.length ? rows.map((m) => '<button type="button" class="cfg-macro-row' + (selectedSet.has(m.id) ? " checked" : "") + '" data-action="cfg-toggle-macro" data-value="' + esc(m.id) + '" aria-pressed="' + (selectedSet.has(m.id) ? "true" : "false") + '"><span class="cfg-check">' + (selectedSet.has(m.id) ? "✓" : "") + '</span><span class="cfg-macro-id mono">' + esc(m.id) + '</span><span class="cfg-macro-title">' + esc(m.title) + '</span>' + (card === "write" ? '<span class="cfg-macro-batch">写入</span>' : '<span class="cfg-macro-batch">' + esc(m.batch || "") + '</span>') + '</button>').join("") : '<div class="tiny soft cfg-empty">没有匹配的业务宏</div>') + '</div></div>';
    }
    return '<div class="cfg-section"><div class="cfg-section-head"><span class="cfg-section-title">业务宏</span>' + chip("已选 " + draft.macroIds.length + " / " + allowedMacros(card).length, "blue") + '</div><div class="cfg-groups">' + tiles + '</div><div class="cfg-macro-links"><span class="tiny soft">请选择要执行的隔离写入宏；它们只在本机合成对象上演练。</span><button type="button" class="link-btn" data-action="cfg-toggle-macro-list">' + (ui.showMacroList ? "收起逐项选择 ›" : "逐项选择宏 ›") + '</button></div>' + listHtml + '</div>';
  }
  function renderAccountPicker(draft, card, max) {
    const ui = state.cardConfigUi;
    if (draft.accountSource !== "specified") return "";
    if (ui.accountsLoading) return '<div class="cfg-account-note">正在读取账号清单…</div>';
    if (ui.accountsError) return '<div class="cfg-account-note warning">账号清单读取失败：' + esc(ui.accountsError) + '</div>';
    const accounts = accountPool();
    const query = ui.accountSearch.trim().toLowerCase();
    const rows = accounts.filter((a) => !query || [a.userId, a.displayName || "", a.role || ""].join(" ").toLowerCase().includes(query));
    const selected = new Set(draft.userIds);
    return '<div class="cfg-account-picker"><div class="cfg-picker-head"><input id="cfg-account-search" class="cfg-search" type="search" data-cfg-search="account" placeholder="搜索姓名、角色或账号" autocomplete="off" spellcheck="false" value="' + esc(ui.accountSearch) + '" aria-label="搜索指定账号"><span class="tiny soft">已选 ' + draft.userIds.length + ' / ' + max + '</span></div><div class="cfg-account-list">' + (rows.length ? rows.map((a) => {
      const id = String(a.userId || "");
      const checked = selected.has(id);
      return '<button type="button" class="cfg-account-row' + (checked ? " checked" : "") + '" data-action="cfg-toggle-account" data-value="' + esc(id) + '" aria-pressed="' + (checked ? "true" : "false") + '"><span class="cfg-check">' + (checked ? "✓" : "") + '</span><span class="cfg-account-name">' + esc(a.displayName || id) + '</span><span class="cfg-account-role">' + esc(a.role || "未指定") + '</span><span class="cfg-account-id mono">' + esc(id) + '</span></button>';
    }).join("") : '<div class="tiny soft cfg-empty">没有匹配账号</div>') + '</div></div>';
  }

  // new module macro/account panels
  function visibleDraftModuleIds(ui) {
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") { const smods = currentSampleModules(); if (smods.length) return smods.map((m) => m.moduleId); }
    return moduleDefs().map((d) => d.id);
  }
  function renderModuleMacroPanel(ui, card) {
    const moduleId = ui.macroModuleId;
    if (!moduleId || !visibleDraftModuleIds(ui).includes(moduleId)) return "";
    const def = moduleDef(moduleId);
    const entry = draftModuleEntry(moduleId);
    if (!def || !entry) return "";
    const allowed = new Set(moduleMacroIds(def, card));
    const groups = moduleGroups(def, card);
    const tiles = groups.map((group) => {
      const selected = group.macros.filter((id) => (entry.macroIds || []).includes(id));
      const checked = !group.disabled && group.macros.length > 0 && selected.length === group.macros.length;
      const some = !group.disabled && selected.length > 0 && !checked;
      return '<button type="button" class="cfg-group' + (checked ? " checked" : some ? " partial" : "") + (group.disabled ? " disabled" : "") + '" data-action="cfg-module-group" data-module="' + esc(moduleId) + '" data-value="' + esc(group.key) + '" aria-pressed="' + (checked ? "true" : "false") + '"' + (group.disabled ? " disabled" : "") + '><span class="cfg-check">' + (checked ? "✓" : some ? "−" : "") + '</span><span class="cfg-group-label">' + esc(group.label) + '</span><span class="cfg-group-count">' + group.macros.length + ' 个</span><span class="cfg-group-status">' + esc(group.status) + '</span></button>';
    }).join("");
    const query = (ui.moduleMacroSearch || "").trim().toLowerCase();
    const lookup = macroLookup();
    const rows = moduleMacroIds(def, card).filter((id) => {
      if (!allowed.has(id)) return false;
      if (!query) return true;
      const macro = lookup.get(id) || {};
      return [id, macro.title || "", macro.description || "", macro.batch || ""].join(" ").toLowerCase().includes(query);
    });
    const selectedSet = new Set((entry.macroIds || []).filter((id) => allowed.has(id)));
    const rowHtml = rows.length ? rows.map((id) => {
      const macro = lookup.get(id) || { id, title: id, batch: "" };
      const checked = selectedSet.has(id);
      const batch = macro.batch || (Array.isArray(def.calibratedMacroIds) && def.calibratedMacroIds.includes(id) ? "已校准" : "P2");
      return '<button type="button" class="cfg-macro-row' + (checked ? " checked" : "") + '" data-action="cfg-module-macro" data-module="' + esc(moduleId) + '" data-value="' + esc(id) + '" aria-pressed="' + (checked ? "true" : "false") + '"><span class="cfg-check">' + (checked ? "✓" : "") + '</span><span class="cfg-macro-id mono">' + esc(id) + '</span><span class="cfg-macro-title">' + esc(macro.title || id) + '</span><span class="cfg-macro-batch">' + esc(batch) + '</span></button>';
    }).join("") : '<div class="tiny soft cfg-empty">没有匹配的业务宏</div>';
    const quick = '<button type="button" class="link-btn" data-action="cfg-module-quick" data-module="' + esc(moduleId) + '" data-value="all">全选</button>' + (card === "daily" ? '<button type="button" class="link-btn" data-action="cfg-module-quick" data-module="' + esc(moduleId) + '" data-value="calibrated">仅已校准</button>' : "") + '<button type="button" class="link-btn" data-action="cfg-module-quick" data-module="' + esc(moduleId) + '" data-value="none">清空</button>';
    return '<div class="cfg-module-panel cfg-macro-list-wrap" role="group" aria-label="选择' + esc(def.name) + '业务宏"><div class="cfg-panel-head"><strong>选择宏 · ' + esc(def.name) + '</strong><span class="cfg-quick-actions">' + quick + '</span><button type="button" class="link-btn" data-action="cfg-close-module-macros">收起</button></div><div class="cfg-groups">' + tiles + '</div><input id="cfg-module-macro-search" class="cfg-search" type="search" data-cfg-search="module-macro" placeholder="搜索宏编号、名称或说明" autocomplete="off" spellcheck="false" value="' + esc(ui.moduleMacroSearch || "") + '" aria-label="搜索业务宏"><div class="cfg-macro-list">' + rowHtml + '</div></div>';
  }
  function renderModuleAccountPanel(ui, card) {
    const moduleId = ui.accountModuleId;
    if (!moduleId || !visibleDraftModuleIds(ui).includes(moduleId)) return "";
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return "";
    const def = moduleDef(moduleId);
    const entry = draftModuleEntry(moduleId);
    if (!def || !entry) return "";
    const current = new Set(Array.isArray(entry.userIds) ? entry.userIds : []);
    const total = countModuleAccounts(ui.draft.modules);
    const head = '<div class="cfg-panel-head"><strong>指定账号 · ' + esc(def.name) + '</strong><span class="tiny soft">已选 ' + current.size + ' 人 · 账号池 ' + total + ' / ' + moduleLimits().maxAccounts + '</span><button type="button" class="link-btn" data-action="cfg-close-module-accounts">收起</button></div>';
    if (ui.accountsLoading) return '<div class="cfg-module-panel cfg-account-picker" role="group" aria-label="为' + esc(def.name) + '指定账号">' + head + '<div class="cfg-account-note">正在读取账号清单…</div></div>';
    if (ui.accountsError) return '<div class="cfg-module-panel cfg-account-picker" role="group" aria-label="为' + esc(def.name) + '指定账号">' + head + '<div class="cfg-account-note warning">账号清单读取失败：' + esc(ui.accountsError) + '</div></div>';
    const accounts = accountPool();
    const query = (ui.accountSearch || "").trim().toLowerCase();
    const rows = accounts.filter((a) => !query || [a.userId, a.displayName || "", a.role || ""].join(" ").toLowerCase().includes(query));
    const busy = !!ui.accountBatchBusy;
    const disabledAttr = busy ? " disabled" : "";
    const pasteOpen = ui.accountPasteModuleId === moduleId;
    const rowHtml = rows.length ? rows.map((a) => {
      const id = String(a.userId || "");
      const checked = current.has(id);
      return '<button type="button" class="cfg-account-row' + (checked ? " checked" : "") + '" data-action="cfg-toggle-account" data-module="' + esc(moduleId) + '" data-value="' + esc(id) + '" aria-pressed="' + (checked ? "true" : "false") + '"' + disabledAttr + '><span class="cfg-check">' + (checked ? "✓" : "") + '</span><span class="cfg-account-name">' + esc(a.displayName || id) + '</span><span class="cfg-account-role">' + esc(a.role || "未指定") + '</span><span class="cfg-account-id mono">' + esc(id) + '</span></button>';
    }).join("") : '<div class="tiny soft cfg-empty">' + (accounts.length ? "没有匹配账号" : "尚未导入账号；请先在“管理账号”中导入账号") + '</div>';
    const toolbar = '<div class="cfg-account-toolbar" role="group" aria-label="批量选择' + esc(def.name) + '账号">' +
      '<input id="cfg-account-search" class="cfg-search" type="search" data-cfg-search="account" placeholder="搜索姓名、角色或账号" autocomplete="off" spellcheck="false" value="' + esc(ui.accountSearch || "") + '" aria-label="搜索姓名、角色或账号">' +
      '<button type="button" class="cfg-account-tool-btn" data-action="cfg-module-accounts-upload" data-value="' + esc(moduleId) + '" aria-label="上传 Excel 名单" title="上传 Excel 名单（.xlsx / .xls / .csv / .tsv，≤5 MB）"' + disabledAttr + '><span class="cfg-tool-icon" aria-hidden="true">↑</span>上传 Excel</button>' +
      '<button type="button" class="cfg-account-tool-btn' + (pasteOpen ? " active" : "") + '" data-action="cfg-module-accounts-paste-toggle" data-value="' + esc(moduleId) + '" aria-label="' + (pasteOpen ? "收起粘贴名单" : "粘贴名单") + '" aria-expanded="' + (pasteOpen ? "true" : "false") + '" aria-controls="cfg-account-paste-panel"' + disabledAttr + '>粘贴名单</button>' +
      '<input id="cfg-module-accounts-upload-input" class="sr-only cfg-account-file-input" type="file" accept=".xlsx,.xls,.csv,.tsv" tabindex="-1" aria-hidden="true" data-account-upload-input="true"' + disabledAttr + '>' +
    '</div>';
    const busyHtml = busy ? '<div class="cfg-batch-busy" role="status">正在匹配账号名单…</div>' : "";
    const errorHtml = ui.accountBatchError ? '<div class="cfg-batch-error" role="alert">' + esc(ui.accountBatchError) + '</div>' : "";
    let areaHtml = "";
    if (pasteOpen) {
      areaHtml = '<div class="cfg-account-paste-panel" id="cfg-account-paste-panel">' +
        '<div class="cfg-paste-head"><strong>粘贴账号名单</strong><span class="tiny soft">每行一个账号或姓名，或从 Excel 复制含“账号/姓名”表头的列</span></div>' +
        '<textarea id="cfg-account-paste-input" class="cfg-account-paste-input" data-account-paste-input="true" rows="4" spellcheck="false" autocomplete="off" placeholder="每行一个账号或姓名；也可粘贴含“账号/姓名”表头的列" aria-label="粘贴账号或姓名名单"' + disabledAttr + '>' + esc(ui.accountPasteText || "") + '</textarea>' +
        '<div class="cfg-paste-actions"><button type="button" class="secondary-btn small-btn" data-action="cfg-module-accounts-read-clipboard" data-value="' + esc(moduleId) + '"' + disabledAttr + '>读取剪贴板</button><button type="button" class="primary-btn small-btn" data-action="cfg-module-accounts-paste-submit" data-value="' + esc(moduleId) + '"' + disabledAttr + '>解析并选中</button><span class="cfg-paste-hint tiny soft">支持 Ctrl+V / Ctrl+Enter</span></div></div>';
    } else if (ui.accountBatchResult && ui.accountBatchResult.moduleId === moduleId) {
      const r = ui.accountBatchResult;
      const detailParts = [];
      if (r.missingCount > 0) detailParts.push("未找到 " + r.missingCount + " 人");
      if (r.ambiguousCount > 0) detailParts.push("姓名重复 " + r.ambiguousCount + " 人");
      if (r.unavailableCount > 0) detailParts.push("不可用 " + r.unavailableCount + " 人");
      const detailTitle = detailParts.join(" · ") || "全部匹配";
      const sourceLabel = r.source === "file" ? r.filename : "粘贴名单";
      const chipsHtml = '<span class="chip green">已匹配并选中 ' + fmtCount(r.selectedCount) + ' 人</span>' +
        (r.unmatchedCount > 0 ? '<span class="chip neutral cfg-batch-unmatched" title="' + esc(detailTitle) + '" aria-label="' + esc("未匹配 " + r.unmatchedCount + " 人：" + detailTitle) + '">未匹配 ' + fmtCount(r.unmatchedCount) + ' 人</span>' : "");
      areaHtml = '<div class="cfg-batch-result" data-account-batch-result="' + esc(r.source) + '" role="status"><div class="cfg-batch-result-row"><span class="cfg-batch-icon" aria-hidden="true">' + (r.source === "file" ? "X" : "≡") + '</span><strong class="cfg-batch-source">' + esc(sourceLabel) + '</strong>' + chipsHtml +
        '<button type="button" class="link-btn cfg-batch-undo" data-action="cfg-module-accounts-undo" data-value="' + esc(moduleId) + '"' + disabledAttr + '>撤销本次批量选择</button></div><div class="cfg-batch-note tiny soft">已替换本模块草稿选择（原 ' + fmtCount(r.previousCount) + ' 人）；其他模块不受影响，点“应用配置”才生效。</div></div>';
    } else {
      areaHtml = '<div class="cfg-account-hint">' + dot("blue") + '<span>按账号或姓名批量选中本模块账号；其他模块的账号选择不受影响。</span></div>';
    }
    return '<div class="cfg-module-panel cfg-account-picker" role="group" aria-label="为' + esc(def.name) + '指定账号">' + head + toolbar + busyHtml + errorHtml + areaHtml + '<div class="cfg-account-list">' + rowHtml + '</div></div>';
  }
  function renderModuleRows(draft, card, lockSample) {
    const ui = state.cardConfigUi;
    const entries = orderedDraftEntries(draft);
    const sampleMap = new Map((lockSample || []).map((sm) => [sm.moduleId, sm]));
    return entries.map(({ def, entry }) => {
      const sm = sampleMap.get(def.id);
      if (lockSample && lockSample.length && !sm) return "";
      if (!sm && sampleMap.size > 0 && lockSample) return "";
      const allowed = moduleMacroIds(def, card);
      const selected = (entry.macroIds || []).filter((id) => allowed.includes(id));
      const reviewIds = moduleReviewMacroIds(def, card);
      const accountsCount = sm ? Number(sm.userCount || 0) : (Array.isArray(entry.userIds) ? entry.userIds.length : 0);
      const enabled = sm ? true : accountsCount > 0;
      let macroLabel;
      if (!selected.length) macroLabel = "未选择";
      else if (card === "resident") macroLabel = (allowed.length > 0 && selected.length === allowed.length) ? allowed.length + " 个已校准" : "已选 " + selected.length + " / " + allowed.length + " 个已校准";
      else macroLabel = (allowed.length > 0 && selected.length === allowed.length) ? allowed.length + " 个只读宏" : "已选 " + selected.length + " / " + allowed.length + " 个只读宏";
      const reviewChip = reviewIds.length ? '<span class="chip amber cfg-review-chip">待复核 ' + reviewIds.length + '</span>' : "";
      const macroCell = '<div class="cfg-module-cell macro" data-label="宏范围"><div class="cfg-module-macro-line"><span class="cfg-module-macro-main">' + esc(macroLabel) + '</span>' + reviewChip + '</div><button type="button" class="link-btn cfg-module-link" data-action="cfg-open-module-macros" data-value="' + esc(def.id) + '">' + (ui.macroModuleId === def.id ? "收起宏选择 ›" : "选择宏 ›") + '</button></div>';
      let accountCell;
      if (sm) {
        accountCell = '<div class="cfg-module-cell accounts locked" data-label="账号人数"><div class="cfg-account-count-readonly" aria-label="' + esc(def.name + "账号人数 " + fmtCount(sm.userCount) + " 人，已锁定") + '"><strong>' + fmtCount(sm.userCount) + '</strong> 人 · 已锁定</div><div class="cfg-module-lock">随样本沿用</div></div>';
      } else {
        const maxCount = draftModuleMaxAccountCount(def.id);
        accountCell = '<div class="cfg-module-cell accounts" data-label="账号人数"><div class="cfg-num-stepper cfg-account-stepper" role="group" aria-label="' + esc(def.name + "账号人数") + '">' +
          '<button type="button" class="step-btn" data-action="cfg-module-accounts-dec" data-value="' + esc(def.id) + '" aria-label="减少' + esc(def.name) + '账号人数"' + (accountsCount <= 0 ? " disabled" : "") + '>−</button>' +
          '<input id="cfg-account-count-' + esc(def.id) + '" class="cfg-num-input cfg-account-count-input" type="number" inputmode="numeric" min="0" max="' + maxCount + '" step="1" value="' + esc(String(accountsCount)) + '" data-module-account-count="' + esc(def.id) + '" aria-label="' + esc(def.name + "账号人数") + '" title="可直接输入账号人数，或点“指定账号 ›”手工选择">' +
          '<button type="button" class="step-btn" data-action="cfg-module-accounts-inc" data-value="' + esc(def.id) + '" aria-label="增加' + esc(def.name) + '账号人数"' + (accountsCount >= maxCount ? " disabled" : "") + '>＋</button>' +
          '</div><div class="cfg-account-cell-links"><button type="button" class="link-btn cfg-module-link" data-action="cfg-open-module-accounts" data-value="' + esc(def.id) + '">' + (ui.accountModuleId === def.id ? "收起账号选择 ›" : "指定账号 ›") + '</button>' + (enabled ? "" : '<span class="tiny soft">未启用</span>') + '</div></div>';
      }
      const rawConc = Number(entry.concurrency);
      const conc = accountsCount > 0 ? (Number.isInteger(rawConc) && rawConc >= 1 ? Math.min(64, rawConc) : 1) : 1;
      const maxConc = accountsCount > 0 ? Math.max(1, Math.min(64, accountsCount)) : 1;
      const concDisabled = accountsCount <= 0;
      const concValue = concDisabled ? "" : String(conc);
      const concCell = '<div class="cfg-module-cell concurrency" data-label="并发 N"><div class="cfg-num-stepper" role="group" aria-label="' + esc(def.name + "并发 N") + '"><button type="button" class="step-btn" data-action="cfg-module-concurrency-dec" data-value="' + esc(def.id) + '" aria-label="减少' + esc(def.name) + '并发 N"' + (concDisabled || conc <= 1 ? " disabled" : "") + '>−</button><input id="cfg-concurrency-' + esc(def.id) + '" class="cfg-num-input" type="number" inputmode="numeric" min="1" max="' + maxConc + '" step="1" value="' + esc(concValue) + '" placeholder="—" data-module-concurrency="' + esc(def.id) + '" aria-label="' + esc(def.name + "并发 N") + '"' + (concDisabled ? " disabled" : "") + '><button type="button" class="step-btn" data-action="cfg-module-concurrency-inc" data-value="' + esc(def.id) + '" aria-label="增加' + esc(def.name) + '并发 N"' + (concDisabled || conc >= maxConc ? " disabled" : "") + '>＋</button></div></div>';
      const nameCell = '<div class="cfg-module-cell name"><div class="cfg-module-name">' + dot(card === "resident" ? "green" : "blue") + '<span>' + esc(def.name) + '</span></div></div>';
      return '<div class="cfg-module-row' + (card === "resident" ? " resident" : "") + (enabled ? "" : " disabled") + '" data-module-row="' + esc(def.id) + '">' + nameCell + macroCell + accountCell + concCell + '</div>';
    }).join("");
  }
  function renderDailyNotesHtml() {
    const defs = moduleDefs();
    const parts = []; let total = 0;
    defs.forEach((def) => { const ids = moduleReviewMacroIds(def, "daily"); if (ids.length) { total += ids.length; parts.push(def.name + " " + ids.length + " 个（" + ids.join("、") + "）"); } });
    return '<div class="cfg-notes"><div class="cfg-note-line">' + dot("blue") + '<span>每个模块需分别选择宏和账号；0 人表示该模块不启用且不参与本次模拟。</span></div><div class="cfg-note-line">' + dot("blue") + '<span>账号人数可直接用 −/＋ 从可模拟账号池按顺序补齐，或点“指定账号 ›”手工精确选择（支持搜索、上传 Excel 或粘贴名单）；人数减少时并发 N 自动钳制到不超过人数。</span></div><div class="cfg-note-line">' + dot("blue") + '<span>同一账号可加入多个模块；每轮运行每个账号只开一个浏览器会话，按所属模块执行宏并受各模块并发 N 限制。</span></div>' + (total ? '<div class="cfg-note-line amber">' + dot("amber") + '<span>待复核 ' + total + ' 个暂按建议归属：' + esc(parts.join("；")) + '。</span></div>' : "") + '</div>';
  }
  function renderResidentNotesHtml() {
    const defs = moduleDefs(); const limits = moduleLimits();
    let totalCal = 0; let revTotal = 0; const parts = [];
    defs.forEach((def) => { totalCal += moduleMacroIds(def, "resident").length; const ids = moduleReviewMacroIds(def, "resident"); if (ids.length) { revTotal += ids.length; parts.push(def.name + " " + ids.join("、")); } });
    return '<div class="cfg-notes"><div class="cfg-note-line">' + dot("blue") + '<span>常驻按批次运行：每批开始时各模块各取 N 个账号（合计即批次账号数），批次开始间隔 30±6 分钟（24–36 分钟）；同一账号可加入多个模块，同批可依次执行各模块的 1 个已校准宏；账号池轮完一整遍后任务自动结束；未被本批选中的账号不登录，上一批账号在下一批开始前退出登录。账号人数可用 −/＋ 从可模拟账号池按顺序补齐或点“指定账号 ›”手工精确选择（支持搜索、上传 Excel 或粘贴名单）；0 人表示该模块不启用，账号池按去重人数 ≤' + limits.maxAccounts + '。</span></div>' + (totalCal ? '<div class="cfg-note-line amber">' + dot("amber") + '<span>常驻仅用已校准 G0/P0/P1 共 ' + totalCal + ' 个；' + (revTotal ? '其中待复核 ' + revTotal + ' 个（' + esc(parts.join("；")) + '）暂按建议归属计入各模块，': "") + '其余 ' + (totalCal - revTotal) + ' 个已确认。</span></div>' : "") + '</div>';
  }
  function renderProfileNoteHtml() {
    return '<div class="cfg-profile-note">' + dot("blue") + '<div><div class="cfg-profile-note-title">画像 · 开始只读模拟时随机分配</div><div class="tiny soft">本次参与账号随机分配到五类画像；一次运行内固定，不写回账号清单。</div></div></div>';
  }
  function renderModuleSummaryBoxes(card, draft) {
    const totals = moduleTotals(draft, card);
    const limits = moduleLimits();
    const concurrency = totals.concurrency;
    const over = concurrency > limits.maxConcurrencyTotal;
    const pct = Math.max(0, Math.min(100, Math.round(concurrency / limits.maxConcurrencyTotal * 100)));
    const accounts = totals.accounts;
    const currentMax = Number((state.catalog && state.catalog.limits && state.catalog.limits.maxBrowsers) || 0);
    const autoSlots = Math.min(64, Math.max(currentMax, accounts));
    const meter = '<div class="cfg-meter" role="presentation"><div class="cfg-meter-fill' + (over ? " over" : "") + '" style="width:' + pct + '%"></div></div>';
    if (totals.moduleCount === 0) return '<div class="cfg-empty-summary" role="status">' + dot("gray") + '<strong>尚未配置</strong><span class="tiny soft">至少配置 1 个模块后应用</span></div>';
    if (card === "daily") {
      return '<div class="cfg-summary-grid single"><div class="cfg-summary-box"><div class="cfg-summary-head"><span class="cfg-section-title">模块并发合计</span>' + chip(over ? "超过 " + limits.maxConcurrencyTotal : "未超过 " + limits.maxConcurrencyTotal, over ? "red" : "green") + '<span class="cfg-summary-value"><strong>' + concurrency + '</strong> / ' + limits.maxConcurrencyTotal + '</span></div>' + meter + '<div class="tiny soft">各模块 N 相加不得超过 ' + limits.maxConcurrencyTotal + '；账号可多于并发 N，超出部分在同一模块内排队等待。</div></div><div class="cfg-sample-note">' + dot("blue") + '<div><div class="cfg-sample-title">日常样本可沿用 <span class="chip green">应用后生效</span></div><div class="tiny soft">应用后，以上各模块账号及归属将成为“最近日常样本”；常驻沿用时会锁定账号与模块，仍可调整并发与宏范围。</div></div></div></div>';
    }
    return '<div class="cfg-summary-grid"><div class="cfg-summary-box"><div class="cfg-summary-head"><span class="cfg-section-title">模块并发合计</span><span class="cfg-summary-value"><strong>' + concurrency + '</strong> / ' + limits.maxConcurrencyTotal + '</span></div>' + meter + '<div class="tiny soft">同时限制同一时刻登录的账号数与执行宏的账号数；每批仅登录本批选中的账号，任务完成后在线至下一批开始前退出登录。</div></div><div class="cfg-summary-box"><div class="cfg-summary-head"><span class="cfg-section-title">账号池与全局槽</span>' + chip("自动匹配", "green") + '</div><div class="cfg-auto-slots"><strong>' + accounts + '</strong> 人账号池 <span class="arrow">→</span> 全局在线槽 ≥' + autoSlots + '</div><div class="tiny soft">启动时自动匹配（≤64），不要求等于模块并发合计；原设置 ' + currentMax + '，停止常驻后恢复。</div></div></div>';
  }
  function renderWriteDrawer(ui) {
    const draft = ui.draft; const max = maxAccountsFor("write"); const problem = cfgProblem(draft, "write");
    const accountPanel = '<div class="cfg-custom-box">' +
      (draft.accountSource === "specified"
        ? '<div class="cfg-custom-row"><span class="specified-count">已指定 ' + draft.userIds.length + ' 个账号</span><button type="button" class="link-btn" data-action="cfg-account-mode" data-value="random">改用随机抽样 ›</button></div>'
        : '<div class="cfg-custom-row"><span class="cfg-stepper"><button type="button" class="step-btn" data-action="cfg-count-dec" aria-label="减少人数">−</button><span class="cfg-count-value">' + esc(String(draft.count)) + ' 人</span><button type="button" class="step-btn" data-action="cfg-count-inc" aria-label="增加人数">＋</button><span class="count-max">/ ' + max + ' 人</span></span><button type="button" class="link-btn" data-action="cfg-account-mode" data-value="specified">指定账号 ›</button></div>') +
      '<div class="tiny soft">仅在本机 /write-lab 合成对象上执行。</div>' + renderAccountPicker(draft, "write", max) + '</div>';
    const effect = '<div class="cfg-effect"><div class="cfg-effect-title">应用后</div><div class="chips">' + chip(draft.macroIds.length + " 个业务宏", "blue") + chip((draft.accountSource === "specified" ? draft.userIds.length : draft.count) + " 人 · " + (draft.accountSource === "specified" ? "指定" : "随机"), "neutral") + chip(getIntensity(draft.intensity)?.label || "轻量", "neutral") + '</div><div class="tiny soft">仅在本机 /write-lab 合成对象执行；不自动重试、不自愈；启动前需确认。</div></div>';
    return '<div class="modal-backdrop drawer-backdrop" data-modal="card-config" role="dialog" aria-modal="true" aria-labelledby="card-config-title"><aside class="drawer-panel card-config-drawer"><div class="drawer-head"><div class="drawer-kicker">隔离写入实验 · 卡片配置</div><div class="drawer-head-row"><h2 class="drawer-title" id="card-config-title">配置宏与账号</h2><span class="drawer-head-right"><button type="button" class="drawer-close" data-action="close-card-config" data-autofocus aria-label="关闭卡片配置">×</button></span></div><div class="tiny soft">只作用于“隔离写入实验”卡片。</div></div><div class="drawer-body cfg-body">' + renderMacroPicker(draft, "write") + '<div class="cfg-section"><div class="cfg-section-head"><span class="cfg-section-title">账号来源</span><span class="tiny soft">只影响本卡片</span></div><div class="cfg-account-title">自定义账号</div>' + accountPanel + '</div>' + effect + '</div><div class="drawer-foot"><div class="cfg-footer"><span class="tiny soft">' + (problem ? esc(problem) : "仅作用于当前卡片") + '</span><div class="cfg-footer-actions"><button type="button" class="secondary-btn small-btn" data-action="close-card-config">取消</button><button type="button" class="primary-btn small-btn" data-action="apply-card-config"' + (problem ? " disabled" : "") + '>应用配置</button></div></div></div></aside></div>';
  }
  window.renderCardConfigDrawer = function renderCardConfigDrawer() {
    const ui = state.cardConfigUi;
    if (!ui.open || !ui.card || !ui.draft) return "";
    if (ui.card === "write") return renderWriteDrawer(ui);
    const card = ui.card; const draft = ui.draft; const isResident = card === "resident"; const problem = cfgProblem(draft, card); const limits = moduleLimits();
    const header = '<div class="drawer-head"><div class="drawer-kicker">' + esc(cardDisplayName(card)) + ' · 卡片配置</div><div class="drawer-head-row"><h2 class="drawer-title" id="card-config-title">' + (isResident ? "配置常驻模块" : "配置日常模块") + '</h2><span class="drawer-head-right"><button type="button" class="drawer-close" data-action="close-card-config" data-autofocus aria-label="关闭卡片配置">×</button></span></div><div class="tiny soft">只作用于“' + esc(cardDisplayName(card)) + '”卡片；同一账号可加入多个模块，每轮运行每个账号只开一个浏览器会话。</div></div>';
    let body = "";
    if (!moduleDefs().length) {
      body = '<div class="cfg-account-note warning">服务端尚未提供功能模块配置（catalog.modules），暂时无法配置日常与常驻模块。</div>';
    } else if (isResident) {
      const tabs = '<div class="cfg-seg cfg-resident-tabs" role="group" aria-label="账号来源"><button type="button" class="cfg-seg-btn' + (draft.accountSource === "daily-sample" ? " selected" : "") + '" data-action="cfg-account-source" data-value="daily-sample" aria-pressed="' + (draft.accountSource === "daily-sample" ? "true" : "false") + '">沿用日常样本</button><button type="button" class="cfg-seg-btn' + (draft.accountSource === "custom" ? " selected" : "") + '" data-action="cfg-account-source" data-value="custom" aria-pressed="' + (draft.accountSource === "custom" ? "true" : "false") + '">自定义分配</button></div>';
      if (draft.accountSource === "daily-sample") {
        const sample = latestDailySample(); const smods = currentSampleModules();
        let banner;
        if (!sample) banner = '<div class="cfg-account-note warning">还没有已完成的日常只读活跃任务；请先运行一次日常模拟，或改用“自定义分配”。</div>';
        else if (Number(sample.userCount || 0) > limits.maxAccounts) banner = '<div class="cfg-account-note warning">最近日常样本有 ' + fmtCount(sample.userCount) + ' 人，超过常驻上限 ' + limits.maxAccounts + '；请改用“自定义分配”或将日常样本调小。</div>';
        else if (!smods.length) banner = '<div class="cfg-account-note warning">最近日常样本没有可沿用的模块归属（可能由旧版本创建）；请先运行一次新的日常只读任务，或改用“自定义分配”。</div>';
        else banner = '<div class="cfg-account-note cfg-sample-banner"><div class="cfg-sample-title">最近日常样本 · ' + fmtCount(sample.userCount) + ' 人 · ' + smods.length + ' 个模块</div>' + chip("账号与模块已锁定", "green") + '<div class="tiny soft">账号及各自所属模块沿用最近完成的日常样本并锁定；下方并发 N 与宏范围仍可调整。</div></div>';
        const rows = smods.length ? '<div class="cfg-section-head cfg-resident-section-head"><span class="cfg-section-title">按模块配置并发与宏</span><span class="tiny soft">账号归属来自日常样本 · 已锁定</span></div><div class="cfg-module-head"><span>功能模块</span><span>宏范围</span><span>账号人数</span><span>并发 N</span></div>' + renderModuleRows(draft, card, smods) : "";
        body = '<div class="cfg-section">' + tabs + banner + rows + renderModuleMacroPanel(ui, card) + '</div>' + renderResidentNotesHtml() + renderModuleSummaryBoxes(card, draft);
      } else {
        const totals = moduleTotals(draft, "resident");
        body = '<div class="cfg-section">' + tabs + '<div class="cfg-account-note cfg-custom-banner"><div><span class="cfg-custom-title">自定义分配账号 · ' + fmtCount(totals.accounts) + ' 人</span> ' + chip("同一账号可跨模块", "blue") + '</div><div class="tiny soft">可直接用各模块“账号人数” −/＋ 从可模拟账号池按顺序补齐，或点“指定账号 ›”手工精确选择（支持搜索、上传 Excel 或粘贴名单）；同一账号可加入多个模块，账号池按去重人数不超过 ' + limits.maxAccounts + ' 人，0 人表示该模块不启用。</div></div><div class="cfg-section-head cfg-resident-section-head"><span class="cfg-section-title">按模块配置并发与宏</span><span class="tiny soft">账号池 ' + fmtCount(totals.accounts) + ' / ' + limits.maxAccounts + ' 人</span></div><div class="cfg-module-head"><span>功能模块</span><span>宏范围</span><span>账号人数</span><span>并发 N</span></div>' + renderModuleRows(draft, card, null) + renderModuleMacroPanel(ui, card) + renderModuleAccountPanel(ui, card) + '</div>' + renderResidentNotesHtml() + renderModuleSummaryBoxes(card, draft);
      }
    } else {
      const totals = moduleTotals(draft, "daily");
      body = '<div class="cfg-section"><div class="cfg-section-head"><span class="cfg-section-title">功能模块</span><span class="tiny soft">' + moduleDefs().length + ' 个模块 · 仅已配置的模块参与模拟</span></div><div class="cfg-module-head"><span>功能模块</span><span>宏</span><span>账号人数</span><span>并发 N</span></div>' + renderModuleRows(draft, card, null) + renderModuleMacroPanel(ui, card) + renderModuleAccountPanel(ui, card) + '</div>' + renderDailyNotesHtml() + renderProfileNoteHtml() + renderModuleSummaryBoxes(card, draft);
    }
    const blankDraft = !(draft.modules || []).some((m) => m && Array.isArray(m.userIds) && m.userIds.length);
    const footerHint = "仅作用于" + (isResident ? "常驻" : "日常") + "卡片 · 取消 / Esc 不保存";
    const footer = '<div class="drawer-foot"><div class="cfg-footer"><span class="' + (problem && !blankDraft ? "cfg-footer-problem" : "tiny soft") + '">' + esc(problem && !blankDraft ? problem : footerHint) + '</span><div class="cfg-footer-actions"><button type="button" class="secondary-btn small-btn" data-action="close-card-config">取消</button><button type="button" class="primary-btn small-btn" data-action="apply-card-config"' + (problem ? " disabled" : "") + '>应用配置</button></div></div></div>';
    return '<div class="modal-backdrop drawer-backdrop" data-modal="card-config" role="dialog" aria-modal="true" aria-labelledby="card-config-title"><aside class="drawer-panel card-config-drawer module-drawer">' + header + '<div class="drawer-body cfg-body">' + body + '</div>' + footer + '</aside></div>';
  };

  // ---- Runtime browser concurrency slot ----------------------------------
  function concurrencyValue(raw) {
    const text = String(raw ?? "").trim();
    if (!/^\d+$/.test(text)) return null;
    const value = Number(text);
    return Number.isInteger(value) && value >= 1 && value <= 64 ? value : null;
  }
  function updateConcurrencyValidationDom() {
    const ui = state.concurrencyUi;
    if (!ui || !ui.open) return;
    const valid = concurrencyValue(ui.value) !== null;
    const input = $("#concurrency-input");
    if (input instanceof HTMLInputElement) input.setAttribute("aria-invalid", valid ? "false" : "true");
    const errorEl = $("#concurrency-error");
    if (errorEl) { errorEl.textContent = valid ? "" : "并发槽必须是 1–64 的整数"; errorEl.classList.toggle("hidden", valid); }
    const save = $('[data-action="rc-save-concurrency"]');
    if (save instanceof HTMLButtonElement) save.disabled = ui.busy || !valid;
  }
  function openConcurrencyModal() {
    if (state.busy) return;
    if (state.view === "resident" && state.resident) { showToast("常驻活跃运行中临时匹配并发槽，请停止常驻后再调整", "error"); return; }
    state.concurrencyUi = { open: true, value: String(Number(state.catalog?.limits?.maxBrowsers || 2)), busy: false, error: "" };
    state.modalReturnFocus = describeFocus(document.activeElement);
    render();
  }
  function closeConcurrencyModal() {
    const ui = state.concurrencyUi;
    if (!ui || !ui.open || ui.busy) return;
    ui.open = false;
    state.focusRequest = state.modalReturnFocus || '[data-action="rc-open-concurrency"]';
    state.modalReturnFocus = null;
    render();
  }
  function adjustConcurrencyDraft(delta) {
    const ui = state.concurrencyUi;
    if (!ui || !ui.open || ui.busy) return;
    const parsed = concurrencyValue(ui.value);
    const base = parsed !== null ? parsed : Number(state.catalog?.limits?.maxBrowsers || 2);
    const next = Math.min(64, Math.max(1, base + delta));
    ui.value = String(next); ui.error = "";
    const input = $("#concurrency-input");
    if (input instanceof HTMLInputElement) input.value = String(next);
    updateConcurrencyValidationDom();
  }
  async function saveConcurrency() {
    const ui = state.concurrencyUi;
    if (!ui || !ui.open || ui.busy) return;
    if (state.view === "resident" && state.resident) { showToast("常驻活跃运行中临时匹配并发槽，请停止常驻后再调整", "error"); return; }
    const input = $("#concurrency-input");
    if (input instanceof HTMLInputElement) ui.value = input.value;
    const value = concurrencyValue(ui.value);
    if (value === null) { ui.error = "并发槽必须是 1–64 的整数"; updateConcurrencyValidationDom(); showToast(ui.error, "error"); return; }
    ui.busy = true; ui.error = "";
    render();
    try {
      const result = await api("/api/settings/runtime", { method: "PUT", body: JSON.stringify({ maxBrowsers: value }) });
      ui.busy = false;
      if (state.catalog) { state.catalog.limits = state.catalog.limits || {}; state.catalog.limits.maxBrowsers = Number(result.maxBrowsers ?? value); }
      ui.open = false;
      state.focusRequest = state.modalReturnFocus || '[data-action="rc-open-concurrency"]';
      state.modalReturnFocus = null;
      render();
      showToast("并发槽已更新为 " + value + "，浏览器池已同步；新运行按此槽位并发", "ok");
    } catch (error) {
      ui.busy = false;
      ui.error = error.message || String(error);
      render();
      showToast(ui.error, "error");
    }
  }
  function renderConcurrencyModal() {
    const ui = state.concurrencyUi;
    if (!ui || !ui.open) return "";
    const current = Number(state.catalog?.limits?.maxBrowsers || 0);
    const raw = ui.value === undefined || ui.value === null ? "" : String(ui.value);
    const valid = concurrencyValue(raw) !== null;
    const residentActive = !!(state.resident && state.resident.run && ["running", "paused"].includes(state.resident.run.status));
    return '<div class="modal-backdrop" data-modal="concurrency" role="dialog" aria-modal="true" aria-labelledby="concurrency-title">' +
      '<div class="modal-card concurrency-card">' +
        '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon">⇄</span><div><div class="modal-eyebrow">运行时设置</div><div class="modal-title" id="concurrency-title">配置并发浏览器槽</div></div></div>' + chip("当前 " + current + " 槽", "blue") + '</div>' +
        '<div class="modal-body">' +
          '<p class="concurrency-copy">控制同时打开的账号浏览器会话上限（1–64）。保存后立即同步本机 Worker 池并写入 runtime.local.json；下一次模拟按新槽位限制并发，降低不会关闭已有会话。</p>' +
          '<div class="concurrency-picker"><button type="button" class="step-btn" data-action="rc-concurrency-dec" aria-label="减少并发槽">−</button><label class="count-box concurrency-count-box"><input id="concurrency-input" type="number" inputmode="numeric" min="1" max="64" step="1" value="' + esc(raw) + '" data-concurrency-input="true" aria-label="并发槽（1–64）"' + (ui.busy ? " disabled" : "") + '><span>槽</span></label><button type="button" class="step-btn" data-action="rc-concurrency-inc" aria-label="增加并发槽">+</button><span class="count-max">/ 64</span></div>' +
          '<div class="tiny concurrency-error' + (valid ? " hidden" : "") + '" id="concurrency-error" role="alert">' + esc(valid ? "" : "并发槽必须是 1–64 的整数") + '</div>' +
          '<div class="concurrency-note">' + dot("blue") + '<span>当前生效 <strong>' + esc(String(current)) + '</strong> 槽；常驻活跃启动时会临时提升到账号池规模，停止后恢复这里保存的值。</span></div>' +
          (residentActive ? '<div class="concurrency-note amber">' + dot("amber") + '<span>常驻活跃运行中，暂不允许修改并发槽；请先停止常驻。</span></div>' : '') +
        '</div>' +
        '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="rc-cancel-concurrency" data-autofocus' + (ui.busy ? " disabled" : "") + '>取消</button><button type="button" class="primary-btn modal-btn" data-action="rc-save-concurrency"' + (ui.busy || !valid || residentActive ? " disabled" : "") + '>' + (ui.busy ? "正在应用…" : "保存并应用") + '</button></div>' +
      '</div></div>';
  }

  // ---- System logs / diagnostics modal --------------------------------
  async function copyPlainText(text, label) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        showToast(label + "已复制", "ok");
        return;
      }
    } catch (error) { /* fallback below */ }
    try {
      const area = document.createElement("textarea");
      area.value = text; area.style.position = "fixed"; area.style.opacity = "0";
      document.body.appendChild(area); area.select();
      const copied = document.execCommand("copy");
      area.remove();
      showToast(copied ? label + "已复制" : "复制失败，请手动选择文本", copied ? "ok" : "error");
    } catch (error) { showToast("复制失败：" + (error.message || String(error)), "error"); }
  }
  // ---- Auto-update UI (desktop preload window.testAssistantUpdater) -------
  function updaterApi() {
    const api = window.testAssistantUpdater;
    if (!api || typeof api !== "object") return null;
    if (typeof api.getState !== "function" || typeof api.onState !== "function") return null;
    return api;
  }
  function emptyUpdateState() {
    return { phase: "idle", currentVersion: "", latestVersion: null, releaseTitle: null, releaseNotes: null, publishedAt: null, assetName: null, size: null, progress: null, checkedAt: null, error: null, installBlockedReason: null };
  }
  function normalizeUpdateState(raw, base) {
    const fallback = base || emptyUpdateState();
    const src = raw && typeof raw === "object" ? raw : {};
    const has = (key) => Object.prototype.hasOwnProperty.call(src, key);
    const phase = UPDATE_PHASES.includes(src.phase) ? src.phase : fallback.phase;
    const progressRaw = has("progress") ? src.progress : fallback.progress;
    let progress = null;
    if (progressRaw && typeof progressRaw === "object") {
      const received = Math.max(0, Number(progressRaw.received) || 0);
      const total = Math.max(0, Number(progressRaw.total) || 0);
      let percent = Number(progressRaw.percent);
      if (!Number.isFinite(percent)) percent = total > 0 ? received / total * 100 : 0;
      progress = { received, total, percent: Math.max(0, Math.min(100, percent)) };
    }
    const errorRaw = has("error") ? src.error : fallback.error;
    let error = null;
    if (errorRaw && typeof errorRaw === "object") {
      const context = ["check", "download", "verify", "install"].includes(errorRaw.context) ? errorRaw.context : "check";
      error = { code: String(errorRaw.code || ""), message: String(errorRaw.message || "更新失败"), context, retryable: errorRaw.retryable === true };
    }
    const blockedRaw = has("installBlockedReason") ? src.installBlockedReason : fallback.installBlockedReason;
    let installBlockedReason = null;
    if (blockedRaw && typeof blockedRaw === "object") installBlockedReason = { code: String(blockedRaw.code || ""), message: String(blockedRaw.message || "") };
    const nullableString = (key) => { const value = has(key) ? src[key] : fallback[key]; return value == null ? null : String(value); };
    let size = null;
    if (has("size")) { const value = Number(src.size); size = src.size != null && Number.isFinite(value) && value >= 0 ? value : null; }
    else size = fallback.size == null ? null : Number(fallback.size);
    return {
      phase,
      currentVersion: has("currentVersion") && src.currentVersion != null ? String(src.currentVersion) : (fallback.currentVersion || ""),
      latestVersion: nullableString("latestVersion"),
      releaseTitle: nullableString("releaseTitle"),
      releaseNotes: nullableString("releaseNotes"),
      publishedAt: nullableString("publishedAt"),
      assetName: nullableString("assetName"),
      size, progress,
      checkedAt: nullableString("checkedAt"),
      error,
      installBlockedReason,
    };
  }
  function versionLabel(value) {
    if (value == null) return "—";
    const text = String(value).trim();
    if (!text) return "—";
    return /^v/i.test(text) ? text : "v" + text;
  }
  function formatUpdateSize(bytes) {
    const value = Number(bytes);
    if (bytes == null || !Number.isFinite(value) || value < 0) return "—";
    return (value / (1024 * 1024)).toFixed(1) + " MB";
  }
  function formatUpdateMB(bytes) {
    const value = Number(bytes);
    if (bytes == null || !Number.isFinite(value) || value < 0) return "0.0";
    return (value / (1024 * 1024)).toFixed(1);
  }
  function formatUpdateDate(iso) {
    if (!iso) return "—";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return "—";
    const pad = (value) => String(value).padStart(2, "0");
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
  }
  function updateCheckedDiff(iso) {
    if (!iso) return null;
    const time = Date.parse(iso);
    if (!Number.isFinite(time)) return null;
    return Math.max(0, Date.now() - time);
  }
  function formatUpdateCheckedAt(iso) {
    if (!iso) return "尚未检查";
    const diff = updateCheckedDiff(iso);
    if (diff == null) return "—";
    if (diff < 60 * 1000) return "刚刚";
    if (diff < 60 * 60 * 1000) return Math.floor(diff / (60 * 1000)) + " 分钟前";
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / (60 * 60 * 1000)) + " 小时前";
    const date = new Date(Date.parse(iso));
    const pad = (value) => String(value).padStart(2, "0");
    return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
  }
  function formatUpdateCheckedPhrase(iso) {
    const text = formatUpdateCheckedAt(iso);
    if (text === "尚未检查") return "已检查";
    if (text === "刚刚" || text === "—") return text === "刚刚" ? "刚刚检查" : "已检查";
    if (/前$/.test(text)) return text + "检查";
    return text + " 检查";
  }
  function updatePercent(st) {
    if (!st) return 0;
    const progress = st.progress;
    if (progress) {
      let percent = Number(progress.percent);
      if (!Number.isFinite(percent)) { const total = Number(progress.total) || 0; percent = total > 0 ? (Number(progress.received) || 0) / total * 100 : 0; }
      return Math.max(0, Math.min(100, Math.round(percent)));
    }
    return 0;
  }
  function renderUpdateNotes(rawNotes) {
    let text = String(rawNotes ?? "").replace(/\r\n?/g, "\n").trim();
    if (!text) return { html: '<p class="update-note-paragraph soft">暂无更新说明。</p>', count: 0 };
    let clipped = false;
    if (text.length > UPDATE_RELEASE_NOTES_MAX) { text = text.slice(0, UPDATE_RELEASE_NOTES_MAX); clipped = true; }
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    let html = ""; let count = 0; let bullets = [];
    const flush = () => {
      if (!bullets.length) return;
      html += '<ul class="update-notes-list">' + bullets.map((item) => '<li>' + esc(item) + '</li>').join("") + '</ul>';
      count += bullets.length; bullets = [];
    };
    lines.forEach((line) => {
      const match = /^[-*•]\s+(.+)$/.exec(line);
      if (match) { bullets.push(match[1]); return; }
      flush();
      html += '<p class="update-note-paragraph">' + esc(line) + '</p>';
      count += 1;
    });
    flush();
    if (clipped) html += '<p class="update-note-paragraph soft">…（更新说明已截断）</p>';
    return { html, count };
  }
  function updateSummaryText(st) {
    const notes = String(st.releaseNotes || "").replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/^\s*[-*•]\s+/, "").trim()).filter(Boolean);
    let text = (st.releaseTitle && String(st.releaseTitle).trim()) || notes[0] || "建议更新到最新版本，获取最新改进与修复。";
    text = text.replace(/\s+/g, " ").trim();
    if (text.length > 140) text = text.slice(0, 140) + "…";
    return text;
  }
  function updateErrorMessage(error) {
    if (error && typeof error.message === "string" && error.message.trim()) return error.message.trim();
    if (typeof error === "string" && error.trim()) return error.trim();
    return "请稍后重试";
  }
  function isUpdateInstalling(ui) { return !!(ui && (ui.installAccepted || (ui.state && ui.state.phase === "installing"))); }
  function isUpdateModalPhase(st) {
    if (!st) return false;
    if (["available", "downloading", "verifying", "ready", "installing"].includes(st.phase)) return true;
    if (st.phase === "error" && st.error && ["download", "verify", "install"].includes(st.error.context)) return true;
    return false;
  }
  function renderUpdateHeaderChip() {
    const ui = state.updateUi; const st = ui && ui.state;
    if (!ui || !ui.supported || !st) return "";
    let text = ""; let cls = ""; let aria = "";
    if (st.phase === "available") { text = "↑ " + versionLabel(st.latestVersion) + " 可用"; cls = "available"; aria = "发现新版本 " + versionLabel(st.latestVersion) + "，点击查看更新详情"; }
    else if (st.phase === "downloading") { text = "↓ 下载中 " + updatePercent(st) + "%"; cls = "downloading"; aria = "正在下载更新 " + updatePercent(st) + "%，点击查看下载进度"; }
    else if (st.phase === "verifying") { text = "校验中…"; cls = "verifying"; aria = "正在校验更新包，点击查看进度"; }
    else if (st.phase === "ready") { text = "已下载待重启"; cls = "ready"; aria = "更新已下载并通过校验，点击查看并重启更新"; }
    else return "";
    return '<button type="button" class="hdr-chip update-chip update-chip-' + cls + '" data-action="rc-open-update" aria-label="' + esc(aria) + '" title="' + esc(aria) + '"><span>' + esc(text) + '</span></button>';
  }
  function renderUpdateBanner() {
    const ui = state.updateUi; const st = ui && ui.state;
    if (!ui || !ui.supported || !st || st.phase !== "available") return "";
    if (state.page !== "workbench" || state.view !== "workbench") return "";
    const versionKey = versionLabel(st.latestVersion || st.currentVersion);
    if (ui.dismissedVersion === versionKey) return "";
    const summary = updateSummaryText(st);
    return '<div class="update-banner" role="region" aria-label="发现新版本"><span class="update-banner-icon" aria-hidden="true">↑</span><div class="update-banner-main"><div class="update-banner-title-row"><strong class="update-banner-title">新版本 ' + esc(versionLabel(st.latestVersion)) + ' 可用</strong><span class="update-banner-meta">当前 ' + esc(versionLabel(st.currentVersion)) + '</span><span class="update-banner-meta soft">自动静默检查 · 不阻塞启动</span></div><div class="update-banner-summary" title="' + esc(summary) + '">' + esc(summary) + '</div></div><div class="update-banner-actions"><button type="button" class="secondary-btn small-btn" data-action="rc-update-dismiss-banner">稍后</button><button type="button" class="primary-btn small-btn" data-action="rc-open-update">查看更新</button></div></div>';
  }
  function renderUpdateModal() {
    const ui = state.updateUi; const st = ui && ui.state;
    if (!ui || !ui.supported || !ui.modalOpen || !st) return "";
    if (!isUpdateModalPhase(st)) return "";
    const installing = isUpdateInstalling(ui);
    const latest = versionLabel(st.latestVersion || st.currentVersion);
    const current = versionLabel(st.currentVersion);
    const blocked = st.installBlockedReason && st.installBlockedReason.message ? String(st.installBlockedReason.message) : "";
    const actionErrorHtml = ui.actionError ? '<div class="update-error-box" role="alert">' + esc(ui.actionError) + '</div>' : "";
    let icon = "↑"; let iconClass = "update-head-icon"; let kicker = "软件更新 · GitHub Releases";
    let title = "发现新版本 " + latest; let subtitle = "适用于 Windows x64 · 正式稳定版 · 来自官方 GitHub Releases";
    let rightChips = chip("稳定版", "green"); let body = ""; let footerLeft = ""; let actions = "";
    if (installing || st.phase === "installing") {
      icon = "↻"; iconClass = "update-head-icon installing"; kicker = "软件更新 · 正在安装";
      title = "正在重启并更新…"; subtitle = "正在应用 " + latest + "，请稍候，不要手动关闭应用。";
      rightChips = chip("安装中", "blue");
      body = '<div class="update-ready-box installing" role="status"><span class="update-ready-check">↻</span><div><div class="update-ready-title">正在重启并更新…</div><div class="update-ready-sub">应用即将自动关闭并完成安装，重新启动后生效；账号、配置、日志和历史运行数据会保留。</div></div></div>';
      footerLeft = "请勿手动结束进程 · 安装完成后将自动重启";
      actions = '<button type="button" class="primary-btn modal-btn update-btn" disabled>正在重启并更新…</button>';
    } else if (st.phase === "ready") {
      icon = "✓"; iconClass = "update-head-icon ready"; kicker = "软件更新 · 安装准备就绪";
      title = "更新已就绪：" + latest; subtitle = "当前 " + current + " → 最新 " + latest + " · Windows x64 · " + formatUpdateSize(st.size);
      rightChips = chip("已下载", "green");
      const installErr = ui.installMessage || (st.error && st.error.context === "install" ? st.error.message : "");
      const pendingInstall = ui.busyAction === "install";
      const installDisabled = !!blocked || pendingInstall;
      const installLabel = blocked ? blocked : pendingInstall ? "正在准备更新…" : "立即重启并更新";
      body = '<div class="update-ready-box"><span class="update-ready-check">✓</span><div><div class="update-ready-title">更新包已下载并通过校验（SHA-256）</div><div class="update-ready-sub">安装包来自 GitHub Releases，已完成完整性校验，可以安全安装。</div></div></div>' +
        '<div class="update-info-box">' + dot("blue") + '<div><strong>重启并更新时会发生什么</strong><div class="tiny soft">点击后应用将自动关闭，完成安装后重新启动；账号、配置、日志和历史运行数据会保留。</div><div class="tiny soft">升级只替换程序文件，不修改或清空 userData。</div></div></div>' +
        '<div class="update-warn-box' + (blocked ? " blocked" : "") + '">' + dot("amber") + '<div>' + (blocked ? '<strong>' + esc(blocked) + '</strong><div class="tiny soft">请先停止运行中的模拟 / 常驻任务后再更新；稍后不会自动重启。</div>' : '<span>若检测到模拟 / 常驻任务正在运行，主按钮将变为“请先停止运行中的任务”并保持禁用；不会静默中断任务或强制重启。</span>') + '</div></div>' +
        (installErr ? '<div class="update-error-box" role="alert">' + esc(installErr) + '</div>' : "") + actionErrorHtml;
      footerLeft = "尚未安装 · 稍后不自动重启，可继续当前工作";
      actions = '<button type="button" class="secondary-btn modal-btn" data-action="rc-update-close"' + (pendingInstall ? " disabled" : "") + '>稍后</button><button type="button" class="primary-btn modal-btn update-btn" data-action="rc-update-install"' + (installDisabled ? " disabled" : "") + '>' + esc(installLabel) + '</button>';
    } else if (st.phase === "downloading") {
      const percent = updatePercent(st);
      const progress = st.progress || null;
      const total = progress && Number(progress.total) > 0 ? Number(progress.total) : (Number(st.size) > 0 ? Number(st.size) : 0);
      const received = progress ? Math.max(0, Number(progress.received) || 0) : 0;
      icon = "↓"; kicker = "软件更新 · 正在下载";
      title = "正在下载 " + latest; subtitle = "来自官方 GitHub Releases · 可继续使用工作台或后台下载";
      rightChips = "";
      body = '<div class="update-progress-panel"><div class="update-progress-head"><span>正在从 GitHub Releases 下载更新包…</span><strong class="update-progress-pct">' + percent + '%</strong></div><div class="update-progress-track" role="progressbar" aria-label="下载进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '"><div class="update-progress-fill" style="width:' + percent + '%"></div></div><div class="update-progress-meta"><span>已下载 ' + esc(formatUpdateMB(received)) + ' / ' + esc(formatUpdateMB(total)) + ' MB</span><span>下载源 · GitHub Releases</span></div></div>' +
        '<div class="update-info-box">' + dot("blue") + '<div><strong>可以继续工作</strong><div class="tiny soft">下载在后台进行，不会阻止启动、切换卡片或运行模拟。收起弹窗后可从 header 的“↓ 下载中 ' + percent + '%”再次查看进度；取消下载会保留已下载部分，再次下载可继续。</div></div></div>' + actionErrorHtml;
      footerLeft = "可后台进行 · 完成校验后再次确认重启";
      actions = '<button type="button" class="secondary-btn modal-btn" data-action="rc-update-cancel"' + (ui.busyAction ? " disabled" : "") + '>' + (ui.busyAction === "cancel" ? "正在取消…" : "取消下载") + '</button><button type="button" class="primary-btn modal-btn update-btn" data-action="rc-update-close"' + (ui.busyAction ? " disabled" : "") + '>后台下载</button>';
    } else if (st.phase === "verifying") {
      icon = "…"; iconClass = "update-head-icon verifying"; kicker = "软件更新 · 正在校验";
      title = "正在校验更新包…"; subtitle = "下载完成，正在校验 SHA-256 与来源（" + latest + "）";
      rightChips = chip("校验中", "blue");
      body = '<div class="update-progress-panel"><div class="update-progress-head"><span>正在校验更新包完整性与来源…</span><strong class="update-progress-pct">校验中</strong></div><div class="update-progress-track indeterminate" role="progressbar" aria-label="正在校验更新包" aria-valuetext="校验中"><div class="update-progress-fill"></div></div><div class="update-progress-meta"><span>校验通过后才会出现安装按钮</span><span>来源 · GitHub Releases</span></div></div>' +
        '<div class="update-info-box">' + dot("blue") + '<div><strong>请稍候</strong><div class="tiny soft">校验完成前不会安装或重启应用；可先收起弹窗，header 会显示“校验中…”，完成后可再次点开。</div></div></div>' + actionErrorHtml;
      footerLeft = "校验通过后才可安装 · 不会自动重启";
      actions = '<button type="button" class="secondary-btn modal-btn" data-action="rc-update-close">后台校验</button>';
    } else if (st.phase === "error") {
      const err = st.error || { context: "download", message: "更新失败，请稍后重试", retryable: true };
      const context = err.context; const retryable = context === "download" || context === "verify";
      icon = "!"; iconClass = "update-head-icon error"; kicker = "软件更新 · 更新失败";
      title = context === "download" ? "下载更新失败" : context === "verify" ? "更新包校验失败" : "安装更新失败";
      subtitle = "当前 " + current + (latest !== "—" ? " → " + latest : "") + " · 未完成安装，当前版本可继续使用";
      rightChips = chip("失败", "red");
      body = '<div class="update-error-box" role="alert">' + esc(err.message || "更新失败，请稍后重试") + '</div>' +
        (ui.installMessage && ui.installMessage !== err.message ? '<div class="update-error-box">' + esc(ui.installMessage) + '</div>' : "") + actionErrorHtml +
        '<div class="update-note-line">' + dot("amber") + '<span>' + (retryable ? (context === "verify" ? "校验未通过，不会安装或重启应用；请重试下载。" : "下载未完成，不会安装或重启应用；请检查网络后重试，已下载的部分会自动续传。") : "安装未完成，当前版本可继续使用；请稍后重试。") + '</span></div>';
      footerLeft = retryable ? "不会自动安装 · 可继续当前工作" : "当前版本可继续使用";
      actions = retryable ? '<button type="button" class="secondary-btn modal-btn" data-action="rc-update-close"' + (ui.busyAction ? " disabled" : "") + '>稍后</button><button type="button" class="primary-btn modal-btn update-btn" data-action="rc-update-download"' + (ui.busyAction ? " disabled" : "") + '>' + (ui.busyAction === "download" ? "正在重试…" : "重试下载") + '</button>' : '<button type="button" class="secondary-btn modal-btn" data-action="rc-update-close"' + (ui.busyAction ? " disabled" : "") + '>稍后</button>';
    } else {
      const notes = renderUpdateNotes(st.releaseNotes);
      const notesChip = notes.count > 0 ? chip(notes.count + " 项改进", "blue") : "";
      body = '<div class="update-compare"><div class="update-versions"><div class="update-version-col"><span>当前版本</span><strong class="mono">' + esc(current) + '</strong></div><span class="update-version-arrow" aria-hidden="true">→</span><div class="update-version-col latest"><span>最新版本</span><strong class="mono">' + esc(latest) + '</strong></div></div><div class="update-published"><span>发布日期</span><strong>' + esc(formatUpdateDate(st.publishedAt)) + '</strong></div></div>' +
        '<div class="update-section"><div class="update-section-head"><span>更新内容</span>' + notesChip + '</div><div class="update-notes">' + notes.html + '</div></div>' +
        '<div class="update-package"><div class="update-package-title">安装包信息</div><div class="update-package-row"><span>安装包大小</span><strong>' + esc(formatUpdateSize(st.size)) + ' · Windows x64 · 稳定版</strong></div><div class="update-package-row"><span>下载来源</span><strong>GitHub Releases · github.com/Gliese581c/test-assistant/releases</strong></div></div>' +
        '<div class="update-note-line">' + dot("green") + '<span>下载完成后会再次确认重启，不打断当前操作；下载可在后台进行并支持断点续传，可正常使用工作台。</span></div>' + actionErrorHtml;
      footerLeft = "当前操作不会被打断 · 仅下载，不自动安装";
      actions = '<button type="button" class="secondary-btn modal-btn" data-action="rc-update-close"' + (ui.busyAction ? " disabled" : "") + '>稍后</button><button type="button" class="primary-btn modal-btn update-btn" data-action="rc-update-download"' + (ui.busyAction ? " disabled" : "") + '>' + (ui.busyAction === "download" ? "正在启动下载…" : "立即下载更新") + '</button>';
    }
    const closeButton = installing ? "" : '<button type="button" class="drawer-close update-close" data-action="rc-update-close" data-autofocus aria-label="关闭更新详情" title="关闭">×</button>';
    return '<div class="modal-backdrop" data-modal="update" role="dialog" aria-modal="true" aria-labelledby="update-dialog-title"><div class="modal-card update-card">' +
      '<div class="update-head"><div class="update-head-left"><span class="' + iconClass + '" aria-hidden="true">' + icon + '</span><div class="update-head-copy"><div class="update-kicker">' + esc(kicker) + '</div><h2 class="update-title" id="update-dialog-title">' + esc(title) + '</h2><div class="update-subtitle">' + esc(subtitle) + '</div></div></div><div class="update-head-right">' + rightChips + closeButton + '</div></div>' +
      '<div class="update-body">' + body + '</div><div class="update-foot"><div class="update-foot-left">' + esc(footerLeft) + '</div><div class="update-foot-actions">' + actions + '</div></div></div></div>';
  }
  function renderUpdateManualSection() {
    const ui = state.updateUi || {};
    if (!ui.supported) {
      return '<section class="update-manual-section" aria-label="版本与更新"><div class="update-manual-head"><span class="update-manual-title">版本与更新</span>' + chip("仅桌面端支持", "neutral") + '</div><div class="update-manual-meta"><div class="update-manual-meta-row"><span class="update-manual-key">当前版本</span><strong class="mono">—</strong></div><div class="update-manual-meta-row"><span class="update-manual-key">上次检查</span><span>尚未检查</span></div></div><div class="update-manual-controls"><button type="button" class="secondary-btn small-btn" data-action="rc-update-check" aria-label="检查更新" disabled>检查更新</button></div><div class="update-manual-result tiny soft">自动更新检查仅桌面端支持；当前为浏览器访问或未连接桌面更新服务。</div></section>';
    }
    const st = ui.state;
    const currentLabel = st && st.currentVersion ? versionLabel(st.currentVersion) : "—";
    const checkedText = st ? formatUpdateCheckedAt(st.checkedAt) : "尚未检查";
    const checking = ui.manualChecking || !!(st && st.phase === "checking" && !ui.manualError);
    const checkFailed = !!ui.manualError || !!(st && st.phase === "error" && st.error && st.error.context === "check");
    const buttonLabel = checking ? "检查中…" : (checkFailed ? "重试" : "检查更新");
    const buttonDisabled = checking ? " disabled" : "";
    let result = ""; let inlineActions = "";
    if (ui.manualError) {
      result = '<div class="update-manual-result error" role="alert">' + esc(ui.manualError) + '</div>';
    } else if (checking) {
      result = '<div class="update-manual-result checking" role="status">正在检查更新…</div>';
    } else if (!st) {
      result = '<div class="update-manual-result tiny soft">尚未读取更新状态。</div>';
    } else if (st.phase === "idle") {
      result = '<div class="update-manual-result tiny soft">尚未检查更新。</div>';
    } else if (st.phase === "checking") {
      result = '<div class="update-manual-result checking" role="status">正在检查更新…</div>';
    } else if (st.phase === "up-to-date") {
      result = '<div class="update-manual-result ok">✓ 已是最新 ' + esc(versionLabel(st.latestVersion || st.currentVersion)) + ' · ' + esc(formatUpdateCheckedPhrase(st.checkedAt)) + '</div>';
    } else if (st.phase === "available") {
      result = '<div class="update-manual-result available"><span>发现新版本 ' + esc(versionLabel(st.latestVersion)) + '</span><button type="button" class="secondary-btn small-btn" data-action="rc-open-update">查看更新</button></div>';
    } else if (st.phase === "downloading") {
      result = '<div class="update-manual-result available"><span>正在下载 ' + esc(versionLabel(st.latestVersion)) + ' · ' + updatePercent(st) + '%</span><button type="button" class="secondary-btn small-btn" data-action="rc-open-update">查看进度</button></div>';
    } else if (st.phase === "verifying") {
      result = '<div class="update-manual-result available"><span>正在校验更新包…</span><button type="button" class="secondary-btn small-btn" data-action="rc-open-update">查看进度</button></div>';
    } else if (st.phase === "ready") {
      result = '<div class="update-manual-result ok"><span>更新已就绪：' + esc(versionLabel(st.latestVersion)) + '</span><button type="button" class="secondary-btn small-btn" data-action="rc-open-update">查看更新</button></div>';
    } else if (st.phase === "installing") {
      result = '<div class="update-manual-result checking" role="status">正在重启并更新，请稍候…</div>';
    } else if (st.phase === "error") {
      const err = st.error || {};
      const label = err.context === "check" ? "检查更新失败" : err.context === "verify" ? "更新包校验失败" : err.context === "install" ? "安装更新失败" : "下载更新失败";
      result = '<div class="update-manual-result error" role="alert">' + esc(label + "：" + (err.message || "未知错误")) + '</div>';
      if (err.context !== "check") inlineActions = '<div class="update-manual-controls"><button type="button" class="secondary-btn small-btn" data-action="rc-open-update">查看详情</button></div>';
    }
    return '<section class="update-manual-section" aria-label="版本与更新"><div class="update-manual-head"><span class="update-manual-title">版本与更新</span>' + chip("GitHub Releases", "neutral") + '</div>' +
      '<div class="update-manual-meta"><div class="update-manual-meta-row"><span class="update-manual-key">当前版本</span><strong class="mono">' + esc(currentLabel) + '</strong></div><div class="update-manual-meta-row"><span class="update-manual-key">上次检查</span><span>' + esc(checkedText) + '</span></div></div>' +
      '<div class="update-manual-controls"><button type="button" class="secondary-btn small-btn" data-action="rc-update-check" aria-label="检查更新"' + buttonDisabled + '>' + esc(buttonLabel) + '</button>' + inlineActions + '</div>' + result + '</section>';
  }
  function stopUpdateReadyPolling() { const ui = state.updateUi; if (ui && ui.pollTimer) { window.clearTimeout(ui.pollTimer); ui.pollTimer = null; } }
  async function safeGetUpdateState() {
    const api = updaterApi();
    if (!api || typeof api.getState !== "function") return null;
    try { const next = await api.getState(); return next && typeof next === "object" ? next : null; } catch (error) { return null; }
  }
  function scheduleUpdateReadyPoll() {
    const ui = state.updateUi;
    if (!ui || ui.pollTimer) return;
    if (!ui.modalOpen || !ui.supported || !ui.state || ui.state.phase !== "ready" || isUpdateInstalling(ui)) return;
    ui.pollTimer = window.setTimeout(async () => {
      const cur = state.updateUi; if (!cur) return;
      cur.pollTimer = null;
      if (!cur.modalOpen || !cur.supported || !cur.state || cur.state.phase !== "ready" || isUpdateInstalling(cur)) return;
      const next = await safeGetUpdateState();
      if (!cur.modalOpen || !cur.supported || !cur.state || cur.state.phase !== "ready" || isUpdateInstalling(cur)) return;
      if (next) applyUpdateState(next); else render();
      scheduleUpdateReadyPoll();
    }, UPDATE_POLL_INTERVAL_MS);
  }
  function startUpdateReadyPolling(immediate) {
    const ui = state.updateUi;
    if (!ui || !ui.modalOpen || !ui.supported || !ui.state || ui.state.phase !== "ready" || isUpdateInstalling(ui)) { stopUpdateReadyPolling(); return; }
    if (immediate) {
      safeGetUpdateState().then((next) => {
        if (!next || !ui.modalOpen || !ui.supported || !ui.state || ui.state.phase !== "ready" || isUpdateInstalling(ui)) return;
        applyUpdateState(next);
      });
    }
    scheduleUpdateReadyPoll();
  }
  function applyUpdateState(next) {
    const ui = state.updateUi; if (!ui || !ui.supported || ui.disposed) return false;
    if (!next || typeof next !== "object") return false;
    const prevPhase = ui.state ? ui.state.phase : "";
    const normalized = normalizeUpdateState(next, ui.state);
    ui.state = normalized; ui.lastPhase = normalized.phase;
    if (normalized.phase !== "error" || !normalized.error || normalized.error.context !== "check") ui.manualError = "";
    if (normalized.phase === "error" && normalized.error && normalized.error.context === "check") ui.manualError = "";
    if (ui.installAccepted && normalized.phase === "error" && normalized.error) {
      ui.installAccepted = false;
      ui.installMessage = normalized.error.context === "install" ? normalized.error.message : "";
    }
    if (ui.installAccepted && !["ready", "installing", "error"].includes(normalized.phase)) ui.installAccepted = false;
    if (ui.modalOpen && !isUpdateModalPhase(normalized)) { ui.modalOpen = false; ui.installAccepted = false; ui.installMessage = ""; ui.actionError = ""; stopUpdateReadyPolling(); }
    if (ui.modalOpen && ui.state.phase === "ready" && !isUpdateInstalling(ui)) startUpdateReadyPolling(false);
    else stopUpdateReadyPolling();
    if (ui.modalOpen && prevPhase && prevPhase !== ui.state.phase && isUpdateModalPhase(ui.state)) {
      const phase = ui.state.phase;
      if (phase === "downloading") state.focusRequest = '[data-action="rc-update-cancel"]';
      else if (phase === "ready") state.focusRequest = (ui.state.installBlockedReason && ui.state.installBlockedReason.message) ? '[data-action="rc-update-close"]' : '[data-action="rc-update-install"]';
      else if (phase === "error") state.focusRequest = (ui.state.error && (ui.state.error.context === "download" || ui.state.error.context === "verify")) ? '[data-action="rc-update-download"]' : '[data-action="rc-update-close"]';
      else if (phase === "installing") state.focusRequest = null;
      else state.focusRequest = '[data-action="rc-update-close"]';
    }
    render();
    return true;
  }
  function openUpdateModal() {
    const ui = state.updateUi; if (!ui || !ui.supported) return;
    if (!ui.state || !isUpdateModalPhase(ui.state) || ui.modalOpen) return;
    if (state.diagnosticsUi && state.diagnosticsUi.open) {
      state.diagnosticsUi.open = false; state.diagnosticsUi.loading = false;
      ui.returnFocus = '[data-action="rc-open-diagnostics"]';
    } else {
      ui.returnFocus = describeFocus(document.activeElement) || null;
    }
    ui.modalOpen = true; ui.installMessage = ""; ui.actionError = ""; ui.installAccepted = false;
    render();
    if (ui.state && ui.state.phase === "ready") startUpdateReadyPolling(true);
  }
  function closeUpdateModal() {
    const ui = state.updateUi; if (!ui || !ui.modalOpen) return;
    if (isUpdateInstalling(ui) || ui.busyAction === "install") return;
    stopUpdateReadyPolling();
    ui.modalOpen = false; ui.installMessage = ""; ui.actionError = ""; ui.installAccepted = false;
    state.focusRequest = ui.returnFocus || (renderUpdateHeaderChip() ? '[data-action="rc-open-update"]' : '[data-action="rc-open-diagnostics"]');
    ui.returnFocus = null;
    render();
  }
  function dismissUpdateBanner() {
    const ui = state.updateUi; const st = ui && ui.state;
    if (!ui || !st) return;
    ui.dismissedVersion = versionLabel(st.latestVersion || st.currentVersion);
    render();
  }
  async function startUpdateDownload() {
    const ui = state.updateUi; const api = updaterApi();
    if (!ui || !ui.supported || !api || typeof api.startDownload !== "function" || ui.busyAction) return;
    if (isUpdateInstalling(ui)) return;
    ui.busyAction = "download"; ui.actionError = ""; ui.installMessage = ""; render();
    try {
      const next = await api.startDownload();
      ui.busyAction = "";
      if (next && typeof next === "object") applyUpdateState(next);
      else { const fetched = await safeGetUpdateState(); if (fetched) applyUpdateState(fetched); else render(); }
    } catch (error) {
      ui.busyAction = ""; ui.actionError = "启动下载失败：" + updateErrorMessage(error); render();
    }
  }
  async function cancelUpdateDownload() {
    const ui = state.updateUi; const api = updaterApi();
    if (!ui || !ui.supported || !api || typeof api.cancelDownload !== "function" || ui.busyAction) return;
    if (isUpdateInstalling(ui)) return;
    ui.busyAction = "cancel"; ui.actionError = ""; render();
    try {
      const next = await api.cancelDownload();
      ui.busyAction = "";
      if (next && typeof next === "object") applyUpdateState(next);
      else { const fetched = await safeGetUpdateState(); if (fetched) applyUpdateState(fetched); else render(); }
    } catch (error) {
      ui.busyAction = ""; ui.actionError = "取消下载失败：" + updateErrorMessage(error); render();
    }
  }
  async function installUpdate() {
    const ui = state.updateUi; const api = updaterApi(); const st = ui && ui.state;
    if (!ui || !ui.supported || !api || typeof api.install !== "function") return;
    if (ui.busyAction || ui.installAccepted || !st || st.phase !== "ready") return;
    if (st.installBlockedReason && st.installBlockedReason.message) return;
    ui.busyAction = "install"; ui.installMessage = ""; ui.actionError = ""; render();
    try {
      const result = await api.install();
      ui.busyAction = "";
      if (result && result.ok === true) { ui.installAccepted = true; ui.installMessage = "正在重启并更新…"; stopUpdateReadyPolling(); render(); }
      else { ui.installAccepted = false; ui.installMessage = result && result.message ? String(result.message) : "安装更新失败，请稍后重试"; render(); }
    } catch (error) {
      ui.busyAction = ""; ui.installAccepted = false; ui.installMessage = "安装更新失败：" + updateErrorMessage(error); render();
    }
  }
  async function manualCheckForUpdates() {
    const ui = state.updateUi; const api = updaterApi();
    if (!ui || !ui.supported || !api || typeof api.check !== "function") return;
    if (ui.manualChecking || (ui.state && ui.state.phase === "checking")) return;
    ui.manualChecking = true; ui.manualError = ""; ui.actionError = ""; render();
    try {
      const next = await api.check();
      if (!ui.supported) return;
      ui.manualChecking = false;
      if (next && typeof next === "object") applyUpdateState(next);
      else { const fetched = await safeGetUpdateState(); if (fetched) applyUpdateState(fetched); else render(); }
    } catch (error) {
      ui.manualChecking = false; ui.manualError = "检查更新失败：" + updateErrorMessage(error); render();
    }
  }
  function disposeUpdateUi() {
    const ui = state.updateUi; if (!ui) return;
    stopUpdateReadyPolling();
    ui.subscribeToken = (Number(ui.subscribeToken) || 0) + 1;
    if (typeof ui.unsubscribe === "function") { try { ui.unsubscribe(); } catch (error) { /* ignore */ } }
    ui.unsubscribe = null; ui.subscribed = false; ui.disposed = true; ui.modalOpen = false; ui.installAccepted = false; ui.busyAction = ""; ui.manualChecking = false;
  }
  function initUpdateUi() {
    const ui = state.updateUi; const api = updaterApi();
    if (!api) { ui.supported = false; ui.state = null; ui.subscribed = false; ui.updaterRef = null; return false; }
    if (ui.subscribed && ui.updaterRef === api && !ui.disposed) return true;
    if (typeof ui.unsubscribe === "function") { try { ui.unsubscribe(); } catch (error) { /* ignore */ } }
    ui.supported = true; ui.disposed = false; ui.updaterRef = api; ui.unsubscribe = null; ui.subscribed = false;
    const token = (Number(ui.subscribeToken) || 0) + 1; ui.subscribeToken = token;
    try {
      const off = api.onState(function (next) { if (ui.disposed || ui.subscribeToken !== token || ui.updaterRef !== api) return; applyUpdateState(next); });
      ui.unsubscribe = typeof off === "function" ? off : null; ui.subscribed = true;
    } catch (error) { ui.subscribed = false; ui.actionError = "无法订阅更新状态"; }
    if (typeof api.getState === "function") {
      Promise.resolve().then(() => api.getState()).then((next) => { if (ui.disposed || ui.subscribeToken !== token || ui.updaterRef !== api) return; applyUpdateState(next); }).catch(() => { /* silent: auto update state read must not disturb the workbench */ });
    }
    return true;
  }
  function openDiagnosticsModal() {
    state.diagnosticsUi = { open: true, loading: true, data: null, error: "" };
    state.modalReturnFocus = describeFocus(document.activeElement);
    render();
    loadDiagnostics();
  }
  function closeDiagnosticsModal() {
    const ui = state.diagnosticsUi;
    if (!ui || !ui.open) return;
    ui.open = false;
    state.focusRequest = state.modalReturnFocus || '[data-action="rc-open-diagnostics"]';
    state.modalReturnFocus = null;
    render();
  }
  async function loadDiagnostics() {
    const ui = state.diagnosticsUi;
    if (!ui || !ui.open) return;
    ui.loading = true; ui.error = "";
    render();
    try {
      const data = await api("/api/diagnostics");
      if (!state.diagnosticsUi.open) return;
      state.diagnosticsUi.data = data; state.diagnosticsUi.loading = false; state.diagnosticsUi.error = "";
      render();
    } catch (error) {
      if (!state.diagnosticsUi.open) return;
      state.diagnosticsUi.loading = false; state.diagnosticsUi.error = error.message || String(error);
      render();
      showToast("读取诊断信息失败：" + state.diagnosticsUi.error, "error");
    }
  }
  async function openDiagnosticsFolder() {
    try {
      const result = await api("/api/diagnostics/open-logs", { method: "POST", body: JSON.stringify({}) });
      if (result && result.ok) showToast("已打开日志文件夹" + (result.path ? "：" + result.path : ""), "ok");
      else showToast("无法打开日志文件夹：" + ((result && result.error) || "未知错误"), "error");
    } catch (error) { showToast(error.message || String(error), "error"); }
  }
  function renderDiagnosticsBody(data) {
    const worker = data.worker || {};
    const browser = data.browser;
    const logs = Array.isArray(data.logs) ? data.logs : [];
    const workerText = worker.ok ? "正常" : ("异常：" + (worker.error || "Worker 不可用"));
    let browserText;
    if (browser && browser.found) browserText = '<span class="green-text">已找到</span> <code>' + esc(String(browser.executable || "")) + '</code>';
    else if (browser && browser.found === false) browserText = '<span class="red-text">未找到 Chrome / Edge</span>';
    else browserText = '<span class="amber-text">无法检查</span>';
    const checked = browser && browser.found === false && Array.isArray(browser.checked) && browser.checked.length
      ? '<details class="diagnostics-checked"><summary>已检查位置（' + browser.checked.length + ' 处）</summary><pre>' + esc(browser.checked.join("\n")) + '</pre></details>' : "";
    const pool = worker.pool && typeof worker.pool === "object" ? worker.pool : null;
    const poolText = pool ? ("并发槽 " + esc(String(pool.maxSessions ?? "—")) + " · 活跃 " + esc(String(pool.active ?? 0)) + " · 等待 " + esc(String(pool.waiting ?? 0))) : "";
    const items = [
      ["应用版本 / 平台", esc(String(data.version || "—")) + " · " + esc(String(data.platform || "")) + " " + esc(String(data.machine || "")) + " · Python " + esc(String(data.python || ""))],
      ["目标地址", esc(String(data.targetUrl || "—"))],
      ["数据目录", '<code>' + esc(String(data.dataDir || "—")) + '</code>'],
      ["账号 / 并发槽", "可读取 " + esc(String(data.accountsCount ?? "—")) + " 个账号 · 当前上限 " + esc(String(data.maxBrowsers ?? "—")) + " 槽" + (data.loginEnabled ? " · 自动登录开" : " · 自动登录关")],
      ["Worker / 浏览器池", '<span class="' + (worker.ok ? "green-text" : "red-text") + '">' + esc(workerText) + '</span>' + (poolText ? " · " + poolText : "")],
      ["Chrome / Edge 检测", browserText],
    ];
    const grid = '<div class="diagnostics-grid">' + items.map(([label, value]) => '<div class="diagnostics-item"><span class="diagnostics-key">' + esc(label) + '</span><span class="diagnostics-value">' + value + '</span></div>').join("") + '</div>';
    const hint = data.browserHint ? '<div class="diagnostics-hint">' + esc(String(data.browserHint)) + '</div>' : '';
    const logsHtml = logs.map((log) => {
      const path = String(log.path || "");
      return '<div class="diagnostics-log"><div class="diagnostics-log-head"><strong>' + esc(String(log.label || "日志")) + '</strong><code class="diagnostics-log-path">' + esc(path) + '</code>' +
        '<button type="button" class="secondary-btn small-btn" data-action="rc-copy-log-path" data-value="' + esc(path) + '">复制路径</button></div>' +
        (log.exists && log.tail ? '<pre class="diagnostics-log-tail">' + esc(String(log.tail)) + '</pre>' : '<div class="tiny soft">' + (log.exists ? "暂无日志内容。" : "日志尚未生成。") + '</div>') + '</div>';
    }).join("");
    return grid + hint + checked + '<div class="diagnostics-logs">' + (logsHtml || '<div class="tiny soft">暂无可用日志文件。</div>') + '</div>';
  }
  function renderDiagnosticsModal() {
    const ui = state.diagnosticsUi;
    if (!ui || !ui.open) return "";
    const body = ui.data ? renderDiagnosticsBody(ui.data)
      : (ui.loading ? '<div class="diagnostics-loading" role="status">正在读取系统诊断与日志…</div>'
        : '<div class="diagnostics-hint">读取诊断信息失败：' + esc(ui.error || "未知错误") + '</div>');
    return '<div class="modal-backdrop" data-modal="diagnostics" role="dialog" aria-modal="true" aria-labelledby="diagnostics-title">' +
      '<div class="modal-card diagnostics-card">' +
        '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon">≡</span><div><div class="modal-eyebrow">运行时诊断</div><div class="modal-title" id="diagnostics-title">系统日志与诊断</div></div></div>' + chip(ui.data ? "v" + String(ui.data.version || "") : "本机", "neutral") + '</div>' +
        '<div class="modal-body diagnostics-body">' + body + (ui.error && ui.data ? '<div class="diagnostics-hint">刷新失败：' + esc(ui.error) + '</div>' : '') + renderUpdateManualSection() + '</div>' +
        '<div class="modal-actions confirm-actions diagnostics-actions">' +
          '<button type="button" class="secondary-btn modal-btn" data-action="rc-copy-log-path" data-value="' + esc(String(ui.data && ui.data.logDirectory || "")) + '"' + (ui.data ? '' : ' disabled') + '>复制日志目录</button>' +
          '<button type="button" class="secondary-btn modal-btn" data-action="rc-open-log-folder">打开日志文件夹</button>' +
          '<button type="button" class="primary-btn modal-btn" data-action="rc-refresh-diagnostics"' + (ui.loading ? ' disabled' : '') + '>' + (ui.loading ? "读取中…" : "刷新") + '</button>' +
          '<button type="button" class="secondary-btn modal-btn" data-action="rc-close-diagnostics" data-autofocus>关闭</button>' +
        '</div>' +
      '</div></div>';
  }

  function renderTargetModal() {
    const ui = state.targetUi;
    if (!ui || !ui.open) return "";
    const raw = targetRawUrl();
    const configured = targetIsConfigured(raw);
    const href = configured && /^https?:\/\//i.test(raw) ? raw : "";
    const value = ui.value === undefined || ui.value === null ? "" : String(ui.value);
    const allowedValue = ui.allowedValue === undefined || ui.allowedValue === null ? "" : String(ui.allowedValue);
    const current = configured
      ? '<strong class="target-current-value">' + esc(raw) + '</strong>' + (href ? '<a class="link-btn target-open-link" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">在新窗口打开 ↗</a>' : "")
      : '<span class="target-unset-text">尚未配置（当前为示例占位地址）</span>';
    return '<div class="modal-backdrop" data-modal="target" role="dialog" aria-modal="true" aria-labelledby="target-title">' +
      '<div class="modal-card target-card">' +
        '<div class="modal-head"><div class="modal-head-left"><span class="modal-icon modal-icon-blue">◎</span><div><div class="modal-eyebrow modal-eyebrow-blue">目标系统 · 本机配置</div><div class="modal-title" id="target-title">配置目标地址</div></div></div>' + chip(configured ? "已配置" : "未配置", configured ? "green" : "neutral") + '</div>' +
        '<div class="modal-body target-body">' +
          '<p class="target-copy">只读模拟与常驻活跃会从这里登录目标系统；调整目标地址不会改变账号、宏或动作资产。</p>' +
          '<div class="target-current"><span class="tiny soft">当前生效</span><div class="target-current-row">' + current + '</div></div>' +
          '<div class="target-field"><label class="target-label" for="target-url-input">目标系统地址</label>' +
            '<input id="target-url-input" class="target-url-input" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="2048" placeholder="https://your-target-system.example.com/" value="' + esc(value) + '" data-target-url-input="true" aria-describedby="target-url-help target-url-error" aria-invalid="' + (ui.error ? "true" : "false") + '"' + (ui.busy ? " disabled" : "") + ' data-autofocus>' +
            '<div class="target-help" id="target-url-help">仅支持 http:// 或 https://，地址中不能包含账号密码；不能使用示例占位域名。</div>' +
            '<div class="target-error' + (ui.error ? "" : " hidden") + '" id="target-url-error" role="alert">' + esc(ui.error || "") + '</div>' +
          '</div>' +
          '<div class="target-field"><label class="target-label" for="allowed-domains-input">附加允许域名（可选）</label>' +
            '<textarea id="allowed-domains-input" class="target-url-input target-domains-input" rows="3" spellcheck="false" autocomplete="off" autocapitalize="off" maxlength="32768" placeholder="https://api.example.com&#10;https://*.example.com" data-allowed-domains-input="true" aria-describedby="allowed-domains-help allowed-domains-error" aria-invalid="' + (ui.allowedError ? "true" : "false") + '"' + (ui.busy ? " disabled" : "") + '>' + esc(allowedValue) + '</textarea>' +
            '<div class="target-help" id="allowed-domains-help">每行一个域名或匹配模式（可省略 https://，支持 *.example.com）；目标地址所在域会自动允许。登录、接口或静态资源在其他域名时请在此补充，端口不参与匹配。</div>' +
            '<div class="target-error' + (ui.allowedError ? "" : " hidden") + '" id="allowed-domains-error" role="alert">' + esc(ui.allowedError || "") + '</div>' +
          '</div>' +
          '<div class="target-note">' + dot("blue") + '<span>保存后写入本机 <code>config.local.json</code>，并立即用于后续新建的浏览器会话；已有浏览器会话会关闭。存在运行中的任务时需先停止。</span></div>' +
        '</div>' +
        '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="rc-close-target"' + (ui.busy ? " disabled" : "") + '>取消</button><button type="button" class="primary-btn modal-btn" data-action="rc-save-target"' + (ui.busy ? " disabled" : "") + '>' + (ui.busy ? "正在保存…" : "保存目标地址") + '</button></div>' +
      '</div></div>';
  }

  // make drawer renderer available to existing renderModals via wrapper
  window.renderModals = function renderModalsV4() {    return renderExceptionModal() + renderRunConfirmModal() + renderPresetNameModal() + renderLeavePromptModal() + renderMacroDetailModal() + renderAccountsDrawer() + (state.cardConfigUi && state.cardConfigUi.open ? renderCardConfigDrawer() : "") + (state.concurrencyUi && state.concurrencyUi.open ? renderConcurrencyModal() : "") + (state.diagnosticsUi && state.diagnosticsUi.open ? renderDiagnosticsModal() : "") + (state.targetUi && state.targetUi.open ? renderTargetModal() : "") + renderResidentConfirmModal() + renderUpdateModal();
  };

  // Placeholder assigned in part 2
  let renderResidentConfirmModal = function () { return ""; };
  window.__rcSetResidentConfirmRenderer = function (fn) { renderResidentConfirmModal = fn; };

  // ---- Resident-active running panel ------------------------------------
  function residentAccountOnline(account) {
    if (!account) return false;
    if (typeof account.sessionOnline === "boolean") return account.sessionOnline;
    return ["active", "running"].includes(account.status);
  }
  function residentRunSourceLabel(source) {
    return source === "daily-sample" ? "沿用日常样本" : "自定义分配";
  }
  function residentStatusLabel(status) {
    return ({ running: "运行中", paused: "已暂停", completed: "已完成", stopped: "已停止", failed: "失败", starting: "启动中", active: "活跃", needs_attention: "需处理", queued: "排队中", waiting: "等待中" })[status] || status || "未知";
  }
  function residentStatusKind(status) {
    if (status === "active" || status === "running" || status === "completed") return "green";
    if (status === "needs_attention" || status === "failed") return "red";
    if (status === "starting") return "blue";
    if (status === "paused") return "amber";
    return "neutral";
  }
  function remainingLabel(account, run) {
    if (run.status === "paused") return "已暂停";
    if (account.status === "needs_attention") return "已暂停";
    if (account.status === "starting") return "启动中";
    if (account.status === "queued") return "排队中";
    if (["stopped", "failed"].includes(account.status)) return "已停止";
    const due = Date.parse(account.nextDueAt || "");
    if (!Number.isFinite(due)) return "等待计时";
    const ms = due - Date.now();
    if (ms <= 0) return "即将执行";
    const totalSec = Math.ceil(ms / 1000);
    if (totalSec < 60) return totalSec + " 秒后";
    return String(Math.floor(totalSec / 60)).padStart(2, "0") + " 分 " + String(totalSec % 60).padStart(2, "0") + " 秒后";
  }
  function residentModulesSummary(snap) {
    const run = snap && snap.run ? snap.run : {};
    const accounts = snap && Array.isArray(snap.accounts) ? snap.accounts : [];
    const top = snap && Array.isArray(snap.modules) ? snap.modules : [];
    const config = snap && snap.config && typeof snap.config === "object" ? snap.config : (run.config && typeof run.config === "object" ? run.config : {});
    const cfgModules = Array.isArray(config.modules) ? config.modules : [];
    const moduleIdsOf = (a) => {
      if (!a) return [];
      if (Array.isArray(a.moduleIds) && a.moduleIds.length) return a.moduleIds.filter(Boolean);
      if (Array.isArray(a.modules) && a.modules.length) return a.modules.map((m) => m && (m.moduleId || m.id)).filter(Boolean);
      return a.moduleId ? [a.moduleId] : [];
    };
    const ids = [];
    const addId = (id) => { if (id && !ids.includes(id)) ids.push(id); };
    cfgModules.forEach((m) => addId(m && (m.moduleId || m.id)));
    top.forEach((m) => addId(m && (m.moduleId || m.id)));
    accounts.forEach((a) => moduleIdsOf(a).forEach(addId));
    const defsOrder = moduleDefs().map((d) => d.id);
    ids.sort((a, b) => { const ai = defsOrder.indexOf(a), bi = defsOrder.indexOf(b); return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi); });
    return ids.map((id) => {
      const cfgM = cfgModules.find((m) => m && (m.moduleId || m.id) === id) || {};
      const topM = top.find((m) => m && (m.moduleId || m.id) === id) || null;
      const def = moduleDef(id);
      const list = accounts.filter((a) => moduleIdsOf(a).includes(id));
      let concurrency = 0;
      if (Number.isFinite(Number(cfgM.concurrency))) concurrency = Number(cfgM.concurrency);
      else if (topM && Number.isFinite(Number(topM.concurrency))) concurrency = Number(topM.concurrency);
      const computedOnline = list.filter(residentAccountOnline).length;
      const computedExecuting = list.filter((a) => typeof a.executing === "boolean" ? a.executing : ["active", "running"].includes(a.status)).length;
      const online = topM && Number.isFinite(Number(topM.online)) ? Number(topM.online) : computedOnline;
      const executing = topM && Number.isFinite(Number(topM.executing)) ? Number(topM.executing) : computedExecuting;
      const waiting = topM && Number.isFinite(Number(topM.waiting)) ? Number(topM.waiting) : Math.max(0, online - executing);
      return { moduleId: id, moduleName: (topM && topM.moduleName) || cfgM.moduleName || (def && def.name) || id, concurrency, online, executing, waiting, total: list.length };
    });
  }
  function residentConcurrencyTotal() {
    const snap = state.resident;
    if (snap && snap.run) {
      const mods = residentModulesSummary(snap);
      if (mods.length) return mods.reduce((sum, m) => sum + m.concurrency, 0);
      if (Number.isFinite(Number(snap.run.concurrencyTotal))) return Number(snap.run.concurrencyTotal);
    }
    return moduleTotals(state.cardConfig.resident, "resident").concurrency;
  }
  function renderResidentRunning() {
    if (!state.resident || !state.resident.run) return "";
    const snap = state.resident;
    const run = snap.run;
    const accounts = Array.isArray(snap.accounts) ? snap.accounts : [];
    const count = accounts.length || Number(run.poolSize || 0);
    const needsCount = accounts.filter((a) => a.status === "needs_attention").length;
    const onlineCount = accounts.length ? accounts.filter(residentAccountOnline).length : Number(run.onlineAccounts ?? 0);
    const completedTotal = accounts.reduce((sum, a) => sum + Number(a.activitiesCompleted || 0), 0);
    const failedTotal = accounts.reduce((sum, a) => sum + Number(a.activitiesFailed || 0), 0);
    const totalActivities = completedTotal + failedTotal;
    const mods = residentModulesSummary(snap);
    const concurrencyTotal = mods.length ? mods.reduce((sum, m) => sum + m.concurrency, 0) : Number(run.concurrencyTotal ?? 0);
    const executingTotal = mods.reduce((sum, m) => sum + m.executing, 0);
    const maxConc = moduleLimits().maxConcurrencyTotal;
    const currentMax = Number(run.currentMaxBrowsers ?? (state.catalog && state.catalog.limits && state.catalog.limits.maxBrowsers) ?? 0);
    const originalMax = Number(run.originalMaxBrowsers ?? run.raisedMaxBrowsers ?? currentMax);
    const running = run.status === "running";
    const paused = run.status === "paused";
    const elapsed = Number(run.elapsedMs) > 0 ? formatDuration(Number(run.elapsedMs)) : "刚刚启动";
    const sourceLabel = residentRunSourceLabel(run.accountSource);
    const buttons = '<button type="button" class="secondary-btn small-btn" data-action="' + (running ? "rc-resident-pause" : "rc-resident-resume") + '"' + (state.busy || !["running", "paused"].includes(run.status) ? " disabled" : "") + '>' + (running ? "暂停常驻" : "继续常驻") + '</button>' +
      '<button type="button" class="danger-btn small-btn" data-action="rc-resident-stop"' + (state.busy ? " disabled" : "") + '>停止常驻</button>';
    const kpis = '<div class="resident-kpis">' +
      '<div class="resident-kpi"><div class="resident-kpi-label">模块并发合计</div><div class="resident-kpi-value"><strong>' + fmtCount(concurrencyTotal) + '</strong><span>/ ' + maxConc + '</span></div><div class="resident-kpi-sub">此刻执行中 ' + fmtCount(executingTotal) + ' · 同时限制登录账号与执行宏</div></div>' +
      '<div class="resident-kpi"><div class="resident-kpi-label">在线账号</div><div class="resident-kpi-value"><strong>' + fmtCount(onlineCount) + '</strong><span>/ ' + fmtCount(count) + ' 人</span></div><div class="resident-kpi-sub">' + (needsCount > 0 ? fmtCount(needsCount) + " 个需处理 · 其余按批次登录" : "仅本批账号登录 · 任务完成后保留至下一批开始前退出登录") + '</div></div>' +
      '<div class="resident-kpi"><div class="resident-kpi-label">全局在线槽</div><div class="resident-kpi-value green"><strong>' + fmtCount(currentMax) + '</strong><span>个 · 已自动匹配</span></div><div class="resident-kpi-sub">原设置 ' + fmtCount(originalMax) + ' · 停止常驻后恢复</div></div>' +
      '<div class="resident-kpi"><div class="resident-kpi-label">累计活动</div><div class="resident-kpi-value"><strong>' + fmtCount(totalActivities) + '</strong><span>次</span></div><div class="resident-kpi-sub">' + (failedTotal > 0 ? "失败 " + fmtCount(failedTotal) + " 次 · " : "") + (run.lastActivityAt ? "最近一次 " + esc(formatWhen(run.lastActivityAt)) : "尚无活动") + ' · 每批间隔 30±6 分钟</div></div>' +
    '</div>';
    const moduleCards = mods.map((m) => {
      const remain = m.concurrency - m.executing;
      const quotaText = remain <= 0 ? "名额已满" : (m.executing === 0 ? "名额空闲 " + remain : "名额余 " + remain);
      const pct = m.concurrency > 0 ? Math.max(0, Math.min(100, Math.round(m.executing / m.concurrency * 100))) : 0;
      return '<div class="resident-module-card"><div class="resident-module-head">' + dot("green") + '<span class="resident-module-name">' + esc(m.moduleName) + '</span><span class="resident-module-online">在线 ' + fmtCount(m.online) + ' / ' + fmtCount(m.total) + '</span></div><div class="resident-module-exec"><span>执行中</span><strong class="mono">' + fmtCount(m.executing) + ' / ' + fmtCount(m.concurrency) + '</strong><span class="resident-module-quota">· ' + esc(quotaText) + '</span></div><div class="resident-module-track"><div class="resident-module-fill" style="width:' + pct + '%"></div></div></div>';
    }).join("");
    const moduleSummary = mods.length ? '<section class="resident-module-summary" aria-label="模块并发摘要"><div class="resident-module-summary-head"><div class="resident-module-summary-title"><span>模块并发摘要</span>' + chip("合计 " + fmtCount(concurrencyTotal) + " / " + maxConc, "green") + '</div><div class="resident-module-summary-note">N 为同一模块每批选取的账号数，同时限制该模块同时登录的账号数与同时执行的宏；仅本批选中账号登录并执行，任务完成后保留至下一批开始前退出登录。</div></div><div class="resident-module-grid">' + moduleCards + '</div></section>' : "";
    const rows = accounts.map((account) => {
      const name = account.displayName || account.userId || "未知账号";
      const initial = Array.from(String(name))[0] || "?";
      const needs = account.status === "needs_attention";
      const lastTitle = account.lastMacroTitle || "尚无活动";
      let lastMeta = account.lastActivityAt ? formatWhen(account.lastActivityAt) + (account.lastResult === "completed" ? " · 成功" : account.lastResult === "failed" ? " · 失败" : "") : (needs && account.error ? account.error : "—");
      if (account.lastActivityAt && account.lastResult === "completed" && Number(account.lastDurationMs) > 0) lastMeta += " · " + formatDuration(Number(account.lastDurationMs));
      const action = needs
        ? '<button type="button" class="secondary-btn small-btn" data-action="rc-resident-resume-account" data-value="' + esc(account.userId) + '"' + (state.busy || !["running", "paused"].includes(run.status) ? " disabled" : "") + '>恢复账号</button>'
        : '<span class="resident-row-dash">—</span>';
      const multiNames = Array.isArray(account.moduleNames) && account.moduleNames.length
        ? account.moduleNames.filter(Boolean).join(" / ")
        : (Array.isArray(account.modules) && account.modules.length ? account.modules.map((m) => m && (m.moduleName || (moduleDef(m.moduleId) || {}).name || m.moduleId)).filter(Boolean).join(" / ") : "");
      const moduleName = multiNames || account.moduleName || (moduleDef(account.moduleId) && moduleDef(account.moduleId).name) || (account.moduleId ? account.moduleId : "未归属");
      return '<div class="resident-account-row' + (needs ? " needs-attention" : "") + '">' +
        '<div class="resident-acct-cell"><span class="resident-avatar" aria-hidden="true">' + esc(initial) + '</span><div class="resident-acct-copy"><div class="resident-acct-name">' + esc(name) + '</div><div class="resident-acct-sub">' + esc((account.role || "未指定角色") + " · " + (account.userId || "")) + '</div></div></div>' +
        '<div class="resident-module-cell"><span class="chip neutral resident-module-chip">' + esc(moduleName) + '</span></div>' +
        '<div class="resident-status-cell">' + chip(residentStatusLabel(account.status), residentStatusKind(account.status)) + '</div>' +
        '<div class="resident-next-cell">' + esc(remainingLabel(account, run)) + '</div>' +
        '<div class="resident-recent-cell"><div class="resident-recent-title">' + esc(needs && account.error ? "需处理：" + account.error : lastTitle) + '</div><div class="resident-recent-sub">' + esc(lastMeta) + '</div></div>' +
        '<div class="resident-count-cell mono">' + fmtCount(account.activitiesCompleted || 0) + ' 次</div>' +
        '<div class="resident-op-cell">' + action + '</div>' +
      '</div>';
    }).join("");
    const panel = '<section class="resident-panel">' +
      '<div class="resident-panel-head"><div class="resident-panel-title"><span>常驻账号</span>' + chip(fmtCount(count) + " 个账号", "neutral") + chip(sourceLabel, "blue") + '</div><div class="resident-panel-note">' + (needsCount > 0 ? '<span class="red-text">' + fmtCount(needsCount) + ' 个账号需处理</span><span class="soft"> · 其余 ' + fmtCount(Math.max(0, count - needsCount)) + ' 个按批次轮转；恢复后重新登录并回到所属模块轮转</span>' : '<span class="soft">批次按各模块并发 N 轮转 · 点击操作列可恢复需处理账号</span>') + '</div></div>' +
      '<div class="resident-table-wrap"><div class="resident-table-head"><span>账号</span><span>模块</span><span>状态</span><span>下一批倒计时</span><span>最近活动</span><span>累计</span><span>操作</span></div>' +
      '<div class="resident-accounts-list">' + (rows || '<div class="empty-note">该常驻任务暂无账号记录。</div>') + '</div></div>' +
      '<div class="resident-panel-foot"><span>每批按各模块并发 N 各取 N 个账号（合计为批次账号数）；仅本批账号登录并执行，任务完成后在线至下一批开始前退出登录；批次开始间隔 30±6 分钟；账号池轮完一整遍后自动结束；瞬时失败只记该轮，需处理账号不自动重试挑战。</span><a class="text-link" href="/audit">完整活动时间线见运行审计 ›</a></div>' +
    '</section>';
    const intro = '<div class="resident-run-head"><div class="resident-run-left"><div class="eyebrow">' + dot("blue") + '<span>轨迹模拟 / 常驻活跃</span></div><div class="resident-title-row"><h1>' + (running ? "常驻活跃运行中。" : paused ? "常驻活跃已暂停。" : "常驻活跃。") + '</h1>' + chip(fmtCount(count) + " 个账号", "blue") + chip(sourceLabel, "blue") + chip("只读", "green") + '</div><p class="resident-run-sub">每批开始间隔 30±6 分钟，各模块每次各取 N 个账号；仅本批选中账号登录并执行，任务完成后在线至下一批开始前退出登录；并发 N 同时限制登录账号与执行宏；账号池轮完一整遍后自动结束。</p></div>' +
      '<div class="resident-run-right"><div class="resident-run-actions">' + buttons + '</div><div class="resident-run-meta"><span>已运行 ' + esc(elapsed) + ' · ' + fmtCount(totalActivities) + ' 次活动 · </span><a class="text-link" href="/audit">查看运行审计 ›</a></div></div></div>';
    return '<div class="resident-run-v4">' + intro + kpis + moduleSummary + panel +
      '<div class="safety-line"><div class="safety-items">' + safeItemHtml("green", "常驻与一次性日常互斥") + safeItemHtml("green", "暂停保留上一批在线会话") + safeItemHtml("green", "停止关闭常驻会话并恢复原全局槽设置") + safeItemHtml("green", "验证码 / 登录失败只暂停该账号") + '</div><span class="tiny soft">应用关闭即停止 · 不后台常驻</span></div></div>';
  }
  window.renderResidentRunning = renderResidentRunning;

  function renderResidentMainConfirmV4() {
    const req = state.residentConfirm;
    if (!req) return "";
    const currentMax = Number((state.catalog && state.catalog.limits && state.catalog.limits.maxBrowsers) || 0);
    const sourceLabel = residentRunSourceLabel(req.payload && req.payload.accountSource);
    const autoSlots = Math.min(64, Math.max(currentMax, Number(req.count || 0)));
    const rows = [
      ["常驻账号池", req.count + " 个账号 · " + sourceLabel + (req.payload && req.payload.accountSource === "daily-sample" ? "（账号与模块已锁定）" : "")],
      ["模块并发", (req.payload && req.payload.modules ? req.payload.modules.length : 0) + " 个模块 · 并发合计 " + (req.payload && req.payload.modules ? req.payload.modules.reduce((sum, m) => sum + Number(m.concurrency || 0), 0) : 0) + " / " + moduleLimits().maxConcurrencyTotal + "（同时限制同时登录的账号与执行的宏）"],
      ["全局在线槽", "当前 " + currentMax + "，启动常驻时自动匹配为 ≥" + req.count + " 且 ≤64（本次 " + autoSlots + "），停止后恢复原设置"],
      ["活动宏", req.macroCount + " 个已校准只读宏（仅 G0/P0/P1，各模块至少 2 个）"],
      ["运行节奏", "每批各模块各取 N 个账号；批次开始间隔 30±6 分钟（24–36 分钟）；启动后 0–60 秒错峰开始第 1 批，仅本批账号登录；任务完成后保持在线至下一批开始前退出登录；账号池轮完一整遍后自动结束"],
    ];
    return '<div class="modal-backdrop" data-modal="resident-confirm" role="dialog" aria-modal="true" aria-labelledby="resident-confirm-title">' +
      '<div class="modal-card resident-confirm-card">' +
        '<div class="resident-confirm-head"><span class="resident-confirm-icon">!</span><div class="resident-confirm-copy"><div class="modal-eyebrow">常驻活跃 · 启动前确认</div><div class="modal-title" id="resident-confirm-title">确认让 ' + fmtCount(req.count) + ' 个账号开始常驻活跃？</div><div class="tiny soft">每个批次仅登录本批选中的账号；并发 N 同时限制登录账号与执行宏，高并发会占用更多本机内存与目标系统容量。</div></div></div>' +
        '<div class="resident-confirm-detail">' + rows.map(([key, value]) => '<div class="write-confirm-row"><span class="write-confirm-key">' + esc(key) + '</span><span class="write-confirm-val">' + esc(value) + '</span></div>').join("") + '</div>' +
        (req.count > 15 ? '<div class="resident-confirm-warn">' + dot("amber") + '<span>账号池大于 15 个：请确认本机资源与目标系统可承受，再开始。</span></div>' : '') +
        '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="rc-cancel-resident-confirm" data-autofocus>取消，返回修改</button><button type="button" class="primary-btn modal-btn" data-action="rc-confirm-resident"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "正在启动…" : "确认开始常驻活跃") + '</button></div>' +
      '</div></div>';
  }
  function renderResidentResumeConfirmV4() {
    const req = state.residentResumeConfirm;
    if (!req) return "";
    return '<div class="modal-backdrop" data-modal="resident-resume" role="dialog" aria-modal="true" aria-labelledby="resident-resume-title">' +
      '<div class="modal-card resident-confirm-card">' +
        '<div class="resident-confirm-head"><span class="resident-confirm-icon">!</span><div class="resident-confirm-copy"><div class="modal-eyebrow">常驻活跃 · 恢复账号</div><div class="modal-title" id="resident-resume-title">恢复账号「' + esc(req.displayName) + '」？</div><div class="tiny soft">请确认已处理该账号的登录失效、验证码 / MFA 等人工验证问题。</div></div></div>' +
        '<div class="resident-confirm-detail"><div class="write-confirm-row"><span class="write-confirm-key">账号</span><span class="write-confirm-val">' + esc(req.displayName) + ' · ' + esc(req.userId) + '</span></div>' + (req.moduleName ? '<div class="write-confirm-row"><span class="write-confirm-key">所属模块</span><span class="write-confirm-val">' + esc(req.moduleName) + '（模块归属不变）</span></div>' : "") + '<div class="write-confirm-row"><span class="write-confirm-key">需处理原因</span><span class="write-confirm-val">' + esc(req.error || "需要人工确认") + '</span></div><div class="write-confirm-row"><span class="write-confirm-key">恢复后</span><span class="write-confirm-val">恢复后等待后续批次轮转；批次选中时重新登录并执行，任务完成后在线至下一批开始前退出登录；未轮过的账号会在后续批次被选中，已轮过的账号不影响任务结束进度。其他账号不受影响。</span></div></div>' +
        '<div class="modal-actions confirm-actions"><button type="button" class="secondary-btn modal-btn" data-action="rc-cancel-resume-account" data-autofocus>取消</button><button type="button" class="primary-btn modal-btn" data-action="rc-confirm-resume-account"' + (state.busy ? " disabled" : "") + '>' + (state.busy ? "正在恢复…" : "确认已处理，恢复账号") + '</button></div>' +
      '</div></div>';
  }
  renderResidentConfirmModal = function renderResidentConfirmModalImpl() {
    return renderResidentMainConfirmV4() + renderResidentResumeConfirmV4();
  };

  function stopResidentPolling() { if (state.residentPollTimer) { window.clearTimeout(state.residentPollTimer); state.residentPollTimer = null; } }
  function residentEndedMessage(status) { return status === "failed" ? "常驻活跃异常停止，请查看运行审计" : status === "completed" ? "常驻活跃已完成：账号池已轮完一整遍" : "常驻活跃已停止"; }
  async function refreshAfterResident() {
    try {
      const [catalog, runsPayload] = await Promise.all([api("/api/sim/catalog"), api("/api/sim/runs?limit=50")]);
      state.catalog = catalog; state.runs = runsPayload.runs || [];
      state.lastRun = state.runs.find((item) => ["completed", "stopped", "failed"].includes(item.status)) || null;
      await ensureDailySampleDetail();
      state.cardConfigLoaded = false; ensureCardConfigs(); syncModuleAccountsIntoConfigs(); syncActiveCardState();
    } catch (error) { /* keep current catalog */ }
  }
  async function finishResidentToWorkbench(snap, toastMessage) {
    stopResidentPolling();
    state.resident = null; state.view = "workbench"; state.page = "workbench"; state.busy = false;
    state.activeCard = "resident"; syncActiveCardState();
    await refreshAfterResident();
    state.focusRequest = '[data-action="rc-start-resident"]';
    render();
    if (toastMessage) showToast(toastMessage, snap && snap.run && snap.run.status === "failed" ? "error" : "ok");
  }
  function startResidentPolling() {
    stopResidentPolling();
    const schedule = () => { state.residentPollTimer = window.setTimeout(tick, 1500); };
    const tick = async () => {
      state.residentPollTimer = null;
      if (state.page !== "workbench" || state.view !== "resident" || !state.resident) return;
      const id = state.resident.run.id;
      try {
        const snap = await api("/api/resident/runs/" + encodeURIComponent(id));
        if (state.view !== "resident" || !state.resident || state.resident.run.id !== id) return;
        state.resident = snap;
        if (state.catalog && state.catalog.limits && snap.run.currentMaxBrowsers) state.catalog.limits.maxBrowsers = snap.run.currentMaxBrowsers;
        if (["stopped", "failed", "completed"].includes(snap.run.status)) { await finishResidentToWorkbench(snap, residentEndedMessage(snap.run.status)); return; }
        render();
      } catch (error) { /* transient polling failure */ }
      if (state.view === "resident" && state.resident && ["running", "paused"].includes(state.resident.run.status)) schedule();
    };
    schedule();
  }
  async function loadWorkbenchPageV4() {
    renderLoading(); stopPolling(); stopResidentPolling(); state.error = "";
    try {
      const [catalog, runsPayload, residentActive] = await Promise.all([
        api("/api/sim/catalog"), api("/api/sim/runs?limit=50"), api("/api/resident/active"),
      ]);
      state.catalog = catalog; state.runs = runsPayload.runs || [];
      await loadModuleAccounts(); state.cardConfigUi.accountsLoading = false;
      hydrateDefaults();
      await ensureDailySampleDetail();
      ensureCardConfigs(); syncModuleAccountsIntoConfigs();
      if (residentActive && residentActive.run && ["running", "paused"].includes(residentActive.run.status)) {
        state.resident = residentActive; state.view = "resident"; state.snapshot = null; state.activeRunId = null;
        if (catalog.limits && residentActive.run.currentMaxBrowsers) catalog.limits.maxBrowsers = residentActive.run.currentMaxBrowsers;
        state.activeCard = "resident"; syncActiveCardState();
        render(); startResidentPolling(); return;
      }
      state.resident = null;
      const active = state.runs.find((item) => ["queued", "running", "paused", "stopping"].includes(item.status));
      if (active) {
        try {
          const snapshot = await api("/api/sim/runs/" + encodeURIComponent(active.id));
          state.snapshot = snapshot; state.activeRunId = snapshot.id;
          state.activeCard = snapshot.config && snapshot.config.macroMode === "isolated_synthetic_write_lab" ? "write" : "daily";
          if (snapshot.scenarioId) state.scenarioId = snapshot.scenarioId;
          state.view = ["running", "paused", "stopping", "queued"].includes(snapshot.status) ? "running" : "report";
          if (state.view === "running") startPolling();
          render(); return;
        } catch (error) { /* fall through */ }
      }
      state.lastRun = state.runs.find((item) => ["completed", "stopped", "failed"].includes(item.status)) || null;
      state.view = "workbench";
      if (state.activeCard !== "daily" && !cardReady(state.activeCard)) state.activeCard = "daily";
      syncActiveCardState();
      render();
    } catch (error) {
      state.error = error.message || String(error);
      renderFatal(state.error);
    }
  }
  window.loadWorkbenchPage = loadWorkbenchPageV4;

  function buildResidentRequest() {
    const cfg = state.cardConfig.resident;
    const problem = cfgProblem(cfg, "resident");
    if (problem) { showToast(problem, "error"); return null; }
    if (cfg.accountSource === "daily-sample") {
      const sample = latestDailySample();
      const smods = currentSampleModules();
      if (!sample || !smods.length) { showToast("还没有可沿用的模块化日常样本，请先运行一次日常只读活跃", "error"); return null; }
      const entries = orderedDraftEntries(cfg);
      const modules = smods.map((sm) => {
        const def = moduleDef(sm.moduleId);
        const entry = entries.find((x) => x.def.id === sm.moduleId).entry;
        const allowed = new Set(moduleMacroIds(def, "resident"));
        return { moduleId: sm.moduleId, macroIds: (entry.macroIds || []).filter((id) => allowed.has(id)), concurrency: entry.concurrency };
      });
      const sampleIds = collectModuleAccounts(smods.map((sm) => ({ userIds: sm.userIds || [] })));
      const count = sampleIds.size > 0 ? sampleIds.size : smods.reduce((sum, sm) => sum + Number(sm.userCount || 0), 0);
      const macroCount = modules.reduce((sum, m) => sum + m.macroIds.length, 0);
      return { payload: { accountSource: "daily-sample", dailyRunId: sample.id, modules }, count, macroCount, source: "daily-sample" };
    }
    const totals = moduleTotals(cfg, "resident");
    const modules = totals.modules.map((m) => ({ moduleId: m.def.id, macroIds: m.entry.macroIds.slice(), userIds: m.entry.userIds.slice(), concurrency: m.entry.concurrency }));
    if (!modules.length) { showToast("请至少为 1 个模块设置常驻账号人数", "error"); return null; }
    return { payload: { accountSource: "custom", modules }, count: totals.accounts, macroCount: totals.macroCount, source: "custom" };
  }
  async function launchResident(req) {
    if (state.busy) return;
    state.residentConfirm = null; state.modalReturnFocus = null; state.busy = true; state.focusRequest = "#main-content"; render();
    try {
      const snap = await api("/api/resident/runs", { method: "POST", body: JSON.stringify(req.payload) });
      state.busy = false; state.resident = snap; state.view = "resident";
      state.snapshot = null; state.activeRunId = null; stopPolling();
      if (state.catalog && state.catalog.limits && snap.run.currentMaxBrowsers) state.catalog.limits.maxBrowsers = snap.run.currentMaxBrowsers;
      state.focusRequest = snap.run.status === "running" ? '[data-action="rc-resident-pause"]' : "#main-content";
      render(); startResidentPolling();
      showToast("常驻活跃已启动，" + fmtCount(req.count) + " 个账号将按批次登录执行", "ok");
    } catch (error) {
      state.busy = false; state.residentConfirm = null;
      state.focusRequest = '[data-action="rc-start-resident"]';
      render(); showToast(error.message || String(error), "error");
    }
  }
  function requestStartResident() {
    if (state.busy || !state.catalog) return;
    const req = buildResidentRequest();
    if (!req) return;
    if (req.count > 15) {
      state.residentConfirm = req;
      state.modalReturnFocus = describeFocus(document.activeElement);
      render(); return;
    }
    launchResident(req);
  }
  function cancelResidentConfirm() {
    if (state.busy) return;
    state.residentConfirm = null;
    state.focusRequest = state.modalReturnFocus || '[data-action="rc-start-resident"]';
    state.modalReturnFocus = null; render();
  }
  function confirmResidentStart() {
    if (!state.residentConfirm || state.busy) return;
    launchResident(state.residentConfirm);
  }
  function requestResumeAccount(userId) {
    if (!state.resident) return;
    const account = (state.resident.accounts || []).find((item) => item.userId === userId);
    if (!account) return;
    state.residentResumeConfirm = { userId: account.userId, displayName: account.displayName || account.userId, error: account.error || "", moduleId: account.moduleId || "", moduleName: account.moduleName || (account.moduleId && moduleDef(account.moduleId) ? moduleDef(account.moduleId).name : "") };
    state.modalReturnFocus = describeFocus(document.activeElement);
    render();
  }
  function cancelResumeAccount() {
    if (state.busy) return;
    state.residentResumeConfirm = null;
    state.focusRequest = state.modalReturnFocus || '[data-action="rc-resident-pause"]';
    state.modalReturnFocus = null;
    render();
  }
  function confirmResumeAccount() {
    const req = state.residentResumeConfirm;
    if (!req || state.busy) return;
    state.residentResumeConfirm = null; state.modalReturnFocus = null;
    controlResident("resume-account", req.userId);
  }
  async function controlResident(kind, userId) {
    if (state.busy || !state.resident) return;
    const id = state.resident.run.id;
    state.busy = true;
    state.focusRequest = kind === "stop" ? "#main-content" : kind === "pause" ? '[data-action="rc-resident-resume"]' : kind === "resume" ? '[data-action="rc-resident-pause"]' : '[data-action="rc-resident-pause"]';
    render();
    try {
      const url = kind === "resume-account"
        ? "/api/resident/runs/" + encodeURIComponent(id) + "/accounts/" + encodeURIComponent(userId) + "/resume"
        : "/api/resident/runs/" + encodeURIComponent(id) + "/" + kind;
      const snap = await api(url, { method: "POST", body: JSON.stringify({}) });
      state.busy = false;
      if (kind === "stop") {
        if (snap.run && !["stopped", "failed", "completed"].includes(snap.run.status)) {
          state.resident = snap; state.busy = false; state.focusRequest = "#main-content"; render(); startResidentPolling();
          showToast("正在停止常驻，等待会话释放…", "ok"); return;
        }
        await finishResidentToWorkbench(snap, snap.run && snap.run.status === "completed" ? residentEndedMessage("completed") : "已停止常驻活跃，全部常驻会话已关闭");
        return;
      }
      if (!state.resident || state.resident.run.id !== id) return;
      state.resident = snap;
      if (state.catalog && state.catalog.limits && snap.run.currentMaxBrowsers) state.catalog.limits.maxBrowsers = snap.run.currentMaxBrowsers;
      if (kind === "pause") state.focusRequest = '[data-action="rc-resident-resume"]';
      else if (kind === "resume") state.focusRequest = '[data-action="rc-resident-pause"]';
      else state.focusRequest = '[data-action="rc-resident-pause"]';
      render(); startResidentPolling();
      showToast(kind === "pause" ? "已暂停常驻：保留全部浏览器会话，不发起新活动" : kind === "resume" ? "已继续常驻活跃" : "已恢复账号，重新登录后回到所属模块批次轮转", "ok");
    } catch (error) {
      state.busy = false; render(); showToast(error.message || String(error), "error");
    }
  }
  async function useDailySample() {
    const sample = latestDailySample();
    if (!sample) { showToast("还没有可沿用的日常样本，请先运行一次日常只读活跃", "error"); return; }
    const limits = moduleLimits();
    if (Number(sample.userCount || 0) > limits.maxAccounts) { showToast("最近日常样本有 " + sample.userCount + " 人，超过常驻上限 " + limits.maxAccounts + "，请使用自定义分配", "error"); return; }
    await ensureDailySampleDetail();
    const smods = currentSampleModules();
    if (!smods.length) { showToast("最近日常样本不是模块配置模式或缺少模块归属，无法沿用；请先运行一次新的日常只读任务", "error"); return; }
    const cfg = state.cardConfig.resident;
    cfg.accountSource = "daily-sample"; cfg.dailyRunId = sample.id;
    const draft = { accountSource: "daily-sample", dailyRunId: sample.id, modules: normalizeModules(cfg.modules, "resident") };
    syncDraftWithSample(draft);
    cfg.modules = draft.modules;
    state.activeCard = "resident"; state.quotaOverrides = null;
    syncActiveCardState(); saveCardPrefs();
    state.focusRequest = '[data-action="rc-start-resident"]';
    render();
    const problem = cfgProblem(cfg, "resident");
    if (problem) showToast(problem, "error");
    else showToast("已沿用最近日常样本 · " + sample.userCount + " 人；账号与模块已锁定", "ok");
  }

  // ---- events ------------------------------------------------------------
  function adjustDraftCount(delta) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
    const max = maxAccountsFor("write");
    const current = Number(ui.draft.count || 0);
    const next = Math.min(max, Math.max(0, current + delta));
    ui.draft.count = next; render();
  }
  function toggleDraftGroup(key) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
    const group = macroGroups(ui.card).find((g) => g.key === key);
    if (!group || group.disabled) return;
    const selected = new Set(ui.draft.macroIds);
    const allSelected = group.macros.length > 0 && group.macros.every((m) => selected.has(m.id));
    group.macros.forEach((m) => { if (allSelected) selected.delete(m.id); else selected.add(m.id); });
    ui.draft.macroIds = Array.from(selected);
    render();
  }
  function toggleDraftMacro(id) {
    const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
    const macro = allowedMacros(ui.card).find((m) => m.id === id);
    if (!macro) return;
    const set = new Set(ui.draft.macroIds);
    if (set.has(id)) set.delete(id); else set.add(id);
    ui.draft.macroIds = Array.from(set);
    render();
  }
  function focusModulePanel() {
    const panel = document.querySelector(".cfg-module-panel");
    if (!panel || typeof panel.scrollIntoView !== "function") return;
    panel.scrollIntoView({ block: "nearest" });
    const search = panel.querySelector("input.cfg-search");
    if (search && typeof search.focus === "function") search.focus({ preventScroll: true });
  }
  document.addEventListener("click", function (event) {
    const element = event.target instanceof Element ? event.target : null;
    if (!element) return;
    const backdrop = element.classList.contains("modal-backdrop") ? element : null;
    if (backdrop && backdrop.dataset.modal === "card-config") { closeCardConfigDrawer(); return; }
    if (backdrop && backdrop.dataset.modal === "resident-confirm") { cancelResidentConfirm(); return; }
    if (backdrop && backdrop.dataset.modal === "resident-resume") { cancelResumeAccount(); return; }
    if (backdrop && backdrop.dataset.modal === "concurrency") { closeConcurrencyModal(); return; }
    if (backdrop && backdrop.dataset.modal === "diagnostics") { closeDiagnosticsModal(); return; }
    if (backdrop && backdrop.dataset.modal === "target") { closeTargetModal(); return; }
    if (backdrop && backdrop.dataset.modal === "update") { closeUpdateModal(); return; }
    const target = element.closest("[data-action]");
    if (!target) return;
    const action = target.dataset.action || "";
    const value = target.dataset.value || "";
    const moduleId = target.dataset.module || "";
    if (action === "rc-open-config") { openCardConfigDrawer(value); return; }
    if (action === "close-card-config") { closeCardConfigDrawer(); return; }
    if (action === "apply-card-config") { applyCardConfig(); return; }
    if (action === "cfg-toggle-group") { toggleDraftGroup(value); return; }
    if (action === "cfg-toggle-macro") { toggleDraftMacro(value); return; }
    if (action === "cfg-toggle-macro-list") { state.cardConfigUi.showMacroList = !state.cardConfigUi.showMacroList; render(); return; }
    if (action === "cfg-account-source") {
      const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
      if (value === "daily-sample") { ui.draft.accountSource = "daily-sample"; syncDraftWithSample(ui.draft); } else { ui.draft.accountSource = "custom"; }
      resetAccountBatchState(ui); ui.accountModuleId = ""; render(); return;
    }
    if (action === "cfg-account-mode") {
      const ui = state.cardConfigUi; if (!ui.open || !ui.draft) return;
      ui.draft.accountSource = value === "specified" ? "specified" : "random";
      render(); return;
    }
    if (action === "cfg-count-dec") { adjustDraftCount(-1); return; }
    if (action === "cfg-count-inc") { adjustDraftCount(1); return; }
    if (action === "cfg-toggle-account") { toggleDraftAccount(target.dataset.module || moduleId || (state.cardConfigUi.card === "write" ? "write" : ""), value); return; }
    if (action === "cfg-open-module-macros") {
      const ui = state.cardConfigUi; if (!ui.open || ui.card === "write") return;
      ui.macroModuleId = ui.macroModuleId === value ? "" : value; resetAccountBatchState(ui); ui.accountModuleId = ""; ui.moduleMacroSearch = ""; render(); focusModulePanel(); return;
    }
    if (action === "cfg-close-module-macros") { const id = state.cardConfigUi.macroModuleId; state.cardConfigUi.macroModuleId = ""; state.focusRequest = id ? '[data-action="cfg-open-module-macros"][data-value="' + id + '"]' : null; render(); return; }
    if (action === "cfg-module-group") { toggleDraftModuleGroup(moduleId, value); return; }
    if (action === "cfg-module-macro") { toggleDraftModuleMacro(moduleId, value); return; }
    if (action === "cfg-module-quick") { setDraftModuleMacros(moduleId, value); return; }
    if (action === "cfg-open-module-accounts") {
      const ui = state.cardConfigUi; if (!ui.open || ui.card === "write") return;
      if (ui.card === "resident" && ui.draft.accountSource === "daily-sample") return;
      if (ui.accountBatchBusy) return;
      resetAccountBatchState(ui);
      ui.accountModuleId = ui.accountModuleId === value ? "" : value; ui.macroModuleId = ""; ui.accountSearch = ""; render(); focusModulePanel(); return;
    }
    if (action === "cfg-close-module-accounts") { const cui = state.cardConfigUi; if (cui.accountBatchBusy) return; const id = cui.accountModuleId; resetAccountBatchState(cui); cui.accountModuleId = ""; state.focusRequest = id ? '[data-action="cfg-open-module-accounts"][data-value="' + id + '"]' : null; render(); return; }
    if (action === "cfg-module-accounts-upload") { triggerModuleAccountUpload(value || state.cardConfigUi.accountModuleId); return; }
    if (action === "cfg-module-accounts-paste-toggle") { toggleModuleAccountPasteEditor(value || state.cardConfigUi.accountModuleId); return; }
    if (action === "cfg-module-accounts-read-clipboard") { readModuleAccountClipboard(); return; }
    if (action === "cfg-module-accounts-paste-submit") { submitModuleAccountPaste(); return; }
    if (action === "cfg-module-accounts-undo") { undoModuleAccountBatch(value || state.cardConfigUi.accountModuleId); return; }
    if (action === "cfg-module-accounts-dec") { adjustDraftAccountCount(value, -1); return; }
    if (action === "cfg-module-accounts-inc") { adjustDraftAccountCount(value, 1); return; }
    if (action === "cfg-module-concurrency-dec") { adjustDraftConcurrency(value, -1); return; }
    if (action === "cfg-module-concurrency-inc") { adjustDraftConcurrency(value, 1); return; }
    if (action === "rc-count-dec") { adjustActiveCount(-1); return; }
    if (action === "rc-count-inc") { adjustActiveCount(1); return; }
    if (action === "rc-set-intensity") {
      if (!getIntensity(value)) return;
      window.setIntensity(value); return;
    }
    if (action === "rc-use-daily-sample") { useDailySample(); return; }
    if (action === "rc-start-resident") { requestStartResident(); return; }
    if (action === "rc-cancel-resident-confirm") { cancelResidentConfirm(); return; }
    if (action === "rc-confirm-resident") { confirmResidentStart(); return; }
    if (action === "rc-resident-pause") { controlResident("pause"); return; }
    if (action === "rc-resident-resume") { controlResident("resume"); return; }
    if (action === "rc-resident-stop") { controlResident("stop"); return; }
    if (action === "rc-resident-resume-account") { requestResumeAccount(value); return; }
    if (action === "rc-cancel-resume-account") { cancelResumeAccount(); return; }
    if (action === "rc-confirm-resume-account") { confirmResumeAccount(); return; }
    if (action === "audit-type") { setAuditTypeV4(value); return; }
    if (action === "rc-open-concurrency") { openConcurrencyModal(); return; }
    if (action === "rc-cancel-concurrency") { closeConcurrencyModal(); return; }
    if (action === "rc-save-concurrency") { saveConcurrency(); return; }
    if (action === "rc-concurrency-dec") { adjustConcurrencyDraft(-1); return; }
    if (action === "rc-concurrency-inc") { adjustConcurrencyDraft(1); return; }
    if (action === "rc-open-update") { openUpdateModal(); return; }
    if (action === "rc-update-close" || action === "rc-update-later") { closeUpdateModal(); return; }
    if (action === "rc-update-dismiss-banner") { dismissUpdateBanner(); return; }
    if (action === "rc-update-download") { startUpdateDownload(); return; }
    if (action === "rc-update-cancel") { cancelUpdateDownload(); return; }
    if (action === "rc-update-install") { installUpdate(); return; }
    if (action === "rc-update-check") { manualCheckForUpdates(); return; }
    if (action === "rc-open-target") { openTargetModal(); return; }
    if (action === "rc-close-target") { closeTargetModal(); return; }
    if (action === "rc-save-target") { saveTargetUrl(); return; }
    if (action === "rc-open-diagnostics") { openDiagnosticsModal(); return; }
    if (action === "rc-close-diagnostics") { closeDiagnosticsModal(); return; }
    if (action === "rc-refresh-diagnostics") { loadDiagnostics(); return; }
    if (action === "rc-open-log-folder") { openDiagnosticsFolder(); return; }
    if (action === "rc-copy-log-path") { copyPlainText(value || (state.diagnosticsUi && state.diagnosticsUi.data ? state.diagnosticsUi.data.logDirectory : ""), "日志路径"); return; }
  });
  document.addEventListener("input", function (event) {
    const target = event.target;
    if (target instanceof HTMLTextAreaElement) {
      if (target.id === "cfg-account-paste-input") state.cardConfigUi.accountPasteText = target.value;
      else if (target.id === "allowed-domains-input" && state.targetUi && state.targetUi.open) {
        state.targetUi.allowedValue = target.value;
        if (state.targetUi.allowedError) {
          state.targetUi.allowedError = ""; target.setAttribute("aria-invalid", "false");
          const errorEl = typeof $ === "function" ? $("#allowed-domains-error") : null;
          if (errorEl) { errorEl.textContent = ""; errorEl.classList.add("hidden"); }
        }
      }
      return;
    }
    if (!(target instanceof HTMLInputElement)) return;
    if (target.id === "cfg-macro-search") { state.cardConfigUi.macroSearch = target.value; render(); return; }
    if (target.id === "cfg-module-macro-search") { state.cardConfigUi.moduleMacroSearch = target.value; render(); return; }
    if (target.id === "cfg-account-search") { state.cardConfigUi.accountSearch = target.value; render(); return; }
    if (target.id === "concurrency-input") { state.concurrencyUi.value = target.value; state.concurrencyUi.error = ""; updateConcurrencyValidationDom(); return; }
    if (target.id === "target-url-input" && state.targetUi && state.targetUi.open) {
      state.targetUi.value = target.value;
      if (state.targetUi.error) {
        state.targetUi.error = ""; target.setAttribute("aria-invalid", "false");
        const errorEl = typeof $ === "function" ? $("#target-url-error") : null;
        if (errorEl) { errorEl.textContent = ""; errorEl.classList.add("hidden"); }
      }
      return;
    }
  });
  document.addEventListener("change", function (event) {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (target.dataset.accountUploadInput || target.id === "cfg-module-accounts-upload-input") {
      const file = target.files && target.files[0];
      target.value = "";
      if (file) handleModuleAccountUploadFile(file);
      return;
    }
    if (target.dataset.moduleAccountCount) {
      setDraftAccountCount(target.dataset.moduleAccountCount, target.value); return;
    }
    if (target.dataset.moduleConcurrency) {
      setDraftConcurrencyValue(target.dataset.moduleConcurrency, target.value); return;
    }
    if (target.dataset.cardCountInput) {
      const card = target.dataset.cardCountInput;
      if (card !== "write") return;
      const value = Number(target.value);
      const max = maxAccountsFor(card);
      if (!Number.isInteger(value) || value < 1 || value > max) { showToast("人数必须在 1–" + max + " 之间", "error"); render(); return; }
      state.cardConfig[card].count = value; syncActiveCardState(); saveCardPrefs(); render(); return;
    }
  });
  document.addEventListener("paste", function (event) {
    const ui = state.cardConfigUi;
    if (!ui || !ui.open || state.page !== "workbench" || ui.card === "write") return;
    if (!ui.accountModuleId || ui.accountBatchBusy) return;
    if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
    if (isEditableFocusTarget(document.activeElement)) return;
    const text = event.clipboardData && typeof event.clipboardData.getData === "function" ? event.clipboardData.getData("text/plain") : "";
    if (!text) return;
    event.preventDefault();
    ui.accountPasteModuleId = ui.accountModuleId;
    ui.accountPasteText = normalizePastedAccountText(text);
    ui.accountBatchError = "";
    state.focusRequest = "#cfg-account-paste-input";
    render();
  });
  window.addEventListener("keydown", function (event) {
    const ui = state.cardConfigUi;
    if (ui && ui.open && (event.ctrlKey || event.metaKey) && event.key === "Enter" && event.target instanceof HTMLTextAreaElement && event.target.id === "cfg-account-paste-input") { event.preventDefault(); event.stopPropagation(); submitModuleAccountPaste(); return; }
    if (ui && ui.open && ui.accountModuleId && !ui.accountBatchBusy && ui.card !== "write" && (event.ctrlKey || event.metaKey) && !event.altKey && String(event.key || "").toLowerCase() === "v" && !isEditableFocusTarget(document.activeElement)) {
      const moduleId = ui.accountModuleId;
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        navigator.clipboard.readText().then((text) => {
          if (typeof text !== "string" || !text) return;
          if (!ui.open || ui.accountModuleId !== moduleId || ui.accountBatchBusy) return;
          if (ui.card === "resident" && ui.draft && ui.draft.accountSource === "daily-sample") return;
          if (ui.accountPasteText === text && ui.accountPasteModuleId === moduleId) return;
          ui.accountPasteModuleId = moduleId; ui.accountPasteText = normalizePastedAccountText(text); ui.accountBatchError = "";
          state.focusRequest = "#cfg-account-paste-input"; render();
        }).catch(() => { /* fall back to the browser paste event if available */ });
      }
    }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.id === "target-url-input" && state.targetUi && state.targetUi.open) { event.preventDefault(); event.stopPropagation(); saveTargetUrl(); return; }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.id === "concurrency-input" && state.concurrencyUi && state.concurrencyUi.open) { event.preventDefault(); event.stopPropagation(); saveConcurrency(); return; }
    if (event.key === "Enter" && event.target instanceof HTMLInputElement && ui && ui.open) {
      if (event.target.dataset.moduleAccountCount) { event.preventDefault(); event.stopPropagation(); setDraftAccountCount(event.target.dataset.moduleAccountCount, event.target.value); return; }
      if (event.target.dataset.moduleConcurrency) { event.preventDefault(); event.stopPropagation(); setDraftConcurrencyValue(event.target.dataset.moduleConcurrency, event.target.value); return; }
    }
    if (event.key === "Escape") {
      if (state.targetUi && state.targetUi.open) { event.preventDefault(); event.stopPropagation(); closeTargetModal(); return; }
      if (state.updateUi && state.updateUi.modalOpen) { event.preventDefault(); event.stopPropagation(); if (!isUpdateInstalling(state.updateUi) && state.updateUi.busyAction !== "install") closeUpdateModal(); return; }
      if (state.diagnosticsUi && state.diagnosticsUi.open) { event.preventDefault(); event.stopPropagation(); closeDiagnosticsModal(); return; }
      if (state.concurrencyUi && state.concurrencyUi.open) { event.preventDefault(); event.stopPropagation(); closeConcurrencyModal(); return; }
      if (state.residentResumeConfirm) { event.preventDefault(); event.stopPropagation(); cancelResumeAccount(); return; }
      if (state.residentConfirm) { event.preventDefault(); event.stopPropagation(); cancelResidentConfirm(); return; }
      if (ui && ui.open) {
        event.preventDefault(); event.stopPropagation();
        if (ui.accountModuleId && ui.accountPasteModuleId === ui.accountModuleId && !ui.accountBatchBusy && ui.card !== "write") { closeModuleAccountPasteEditor(); return; }
        closeCardConfigDrawer(); return;
      }
    }
    if (state.page !== "workbench" || !["workbench"].includes(state.view) || (ui && ui.open)) return;
    const target = event.target instanceof Element ? event.target : null;
    if (event.altKey && !event.ctrlKey && !event.metaKey && ["1", "2", "3"].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      selectWorkbenchCard(CARD_KEYS[Number(event.key) - 1]);
      state.focusRequest = '[data-action="select-scenario"][data-value="' + CARD_SCENARIO[state.activeCard] + '"]';
      render(); return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      if (state.busy) return;
      if (state.activeCard === "resident") { event.preventDefault(); event.stopPropagation(); requestStartResident(); }
      return;
    }
    const cardEl = target && target.closest(".scn-card");
    if (!cardEl) return;
    if (target !== cardEl && target.closest("button, input, a, select")) return;
    if (["Enter", " "].includes(event.key)) { event.preventDefault(); event.stopPropagation(); const key = CARD_SCENARIO_REV[cardEl.dataset.value || ""]; if (key) selectWorkbenchCard(key); return; }
    if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const index = CARD_KEYS.indexOf(state.activeCard);
      const nextKey = CARD_KEYS[(index + (event.key === "ArrowRight" ? 1 : -1) + CARD_KEYS.length) % CARD_KEYS.length];
      if (nextKey === "write" && !getScenario("write-isolated")?.ready) return;
      state.focusRequest = '[data-action="select-scenario"][data-value="' + CARD_SCENARIO[nextKey] + '"]';
      selectWorkbenchCard(nextKey); return;
    }
  }, true);

  // ---- render() override ------------------------------------------------
  window.render = function renderV4() {
    const app = $("#app");
    if (!app) return;
    if (!state.catalog) return;
    const context = captureUiContext();
    const cfgBody = $(".cfg-body");
    const cfgBodyScroll = cfgBody ? cfgBody.scrollTop : 0;
    const cfgMacroList = $(".cfg-macro-list");
    const cfgMacroScroll = cfgMacroList ? cfgMacroList.scrollTop : 0;
    const cfgAccountList = $(".cfg-account-list");
    const cfgAccountScroll = cfgAccountList ? cfgAccountList.scrollTop : 0;
    let main = "";
    let mainClass = "";
    const page = state.page || "workbench";
    const withSidebar = page === "workbench";
    if (page === "actions") { main = renderActionsPage(); mainClass = "actions-main"; }
    else if (page === "audit") { main = renderAuditPage(); mainClass = "audit-main"; }
    else if (state.view === "resident") { main = renderResidentRunning(); mainClass = "resident-main"; }
    else if (state.view === "running") { main = renderRunning(); mainClass = "running-main"; }
    else if (state.view === "report") { main = renderReport(); mainClass = "report-main"; }
    else if (state.view === "advanced") { main = renderAdvanced(); mainClass = "advanced-main"; }
    else { main = renderWorkbench(); mainClass = "workbench-main"; }
    app.innerHTML = '<div class="app-window">' + renderHeader() +
      '<div class="app-body">' + (withSidebar ? renderSidebar() : '') + '<main class="main ' + mainClass + '" id="main-content" tabindex="-1">' + main + '</main></div></div>' +
      renderModals();
    document.title = page === "actions" ? "动作库 · 用户操作模拟台" : page === "audit" ? "运行审计 · 用户操作模拟台" : state.view === "resident" ? "常驻活跃 · 用户操作模拟台" : "轨迹模拟 · 用户操作模拟台";
    const modal = $(".modal-backdrop");
    const modalOpened = !!modal && context.modal !== (modal.dataset.modal || "modal");
    let focused = false;
    if (state.focusRequest) { focused = focusByDescriptor(normalizeFocusRequest(state.focusRequest)); state.focusRequest = null; }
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
    const cfgBodyRestored = $(".cfg-body"); if (cfgBodyRestored) cfgBodyRestored.scrollTop = cfgBodyScroll;
    const cfgMacroRestored = $(".cfg-macro-list"); if (cfgMacroRestored) cfgMacroRestored.scrollTop = cfgMacroScroll;
    const cfgAccountRestored = $(".cfg-account-list"); if (cfgAccountRestored) cfgAccountRestored.scrollTop = cfgAccountScroll;
    if (!focused && modalOpened) { const card = modal && modal.querySelector(".modal-card"); if (card instanceof HTMLElement) card.focus({ preventScroll: true }); }
    else if (!focused && state.busy) { const fallback = $("#main-content"); if (fallback instanceof HTMLElement) fallback.focus({ preventScroll: true }); }
  };

  // ---- Audit integration: trajectory tasks + long-lived resident tasks ----
  state.auditState.type = state.auditState.type || "all";

  function auditMergeTasksV4(simRuns, residentRuns) {
    const sims = (simRuns || []).map((task) => Object.assign({}, task, { taskType: "simulation" }));
    const residents = (residentRuns || []).map((task) => {
      const start = Date.parse(task.startedAt || task.createdAt || "");
      const end = task.finishedAt ? Date.parse(task.finishedAt) : Date.now();
      const elapsedMs = Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : 0;
      return Object.assign({}, task, {
        taskType: "resident", scenarioId: "resident-active", scenarioTitle: "常驻活跃",
        intensityLabel: "约 30 分钟（30±6 分钟）", elapsedMs,
      });
    });
    return sims.concat(residents).sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
  }
  async function fetchAuditDataV4() {
    const [catalog, simPayload, residentPayload] = await Promise.all([
      api("/api/sim/catalog"), api("/api/sim/runs?limit=100"), api("/api/resident/runs?limit=100"),
    ]);
    return { catalog, tasks: auditMergeTasksV4(simPayload.runs || [], residentPayload.runs || []) };
  }
  function filteredAuditTasksV4() {
    const s = state.auditState;
    const now = Date.now();
    return (s.tasks || []).filter((task) => {
      if (s.type && s.type !== "all" && task.taskType !== s.type) return false;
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
  function auditTaskTitleV4(task) {
    if (task && task.taskType === "resident") return task.title || "常驻活跃";
    const scenario = getScenario(task && task.scenarioId);
    return (scenario && scenario.title) || String((task && task.title) || "").replace(/^\[轨迹模拟\]\s*/, "") || "轨迹模拟";
  }
  function auditIntensityLabelV4(task) {
    if (task && task.taskType === "resident") return "约 30 分钟（30±6 分钟）";
    const intensity = getIntensity(task && task.intensity);
    return (intensity && intensity.label) || (task && task.intensityLabel) || (task && task.intensity) || "—";
  }
  function renderAuditTaskCardV4(task) {
    const selected = state.auditState.selectedId === task.id;
    const active = ["queued", "running", "paused", "stopping"].includes(task.status);
    const duration = auditDurationMs(task);
    let meta = fmtCount(task.userCount || 0) + " 人 · " + auditIntensityLabelV4(task);
    if (task.taskType === "resident") meta += " · 已执行 " + fmtCount(task.totalActivities || 0) + " 次活动";
    if (active) meta += " · 进行中";
    else if (duration > 0) meta += " · " + formatDuration(duration);
    return '<button type="button" class="audit-task-card' + (selected ? " selected" : "") + '" data-action="select-audit-task" data-value="' + esc(task.id) + '" aria-pressed="' + (selected ? "true" : "false") + '">' +
      '<div class="audit-task-top">' + chip(auditStatusLabel(task.status), auditStatusKind(task.status)) + '<span class="audit-task-when">' + esc(formatWhen(task.createdAt) || "—") + '</span></div>' +
      '<div class="audit-task-title">' + esc(auditTaskTitleV4(task)) + '</div>' +
      '<div class="audit-task-meta">' + esc(meta) + '</div>' +
      (task.taskType === "resident" ? '<div class="audit-task-kind">常驻活跃 · 长期只读任务</div>' : "") +
    '</button>';
  }
  function renderAuditAccountRowV4(account, residentMode) {
    const s = state.auditState;
    const expanded = s.expandedUserId === account.userId;
    const name = account.displayName || account.userId || "未知账号";
    const initial = Array.from(String(name))[0] || "?";
    const steps = Array.isArray(account.steps) ? account.steps : [];
    const roleLine = [account.role, account.userId].filter(Boolean).join(" · ");
    let progressText, status, kind, duration, stepsHtml = "";
    if (residentMode) {
      const completed = Number(account.activitiesCompleted || 0);
      const failed = Number(account.activitiesFailed || 0);
      progressText = fmtCount(completed) + " 次活动" + (failed > 0 ? " · 失败 " + fmtCount(failed) : "");
      status = account.status || "stopped";
      kind = residentStatusKind(status);
      duration = account.lastActivityAt ? "最近 " + formatLogTime(account.lastActivityAt) : (status === "needs_attention" ? "需处理" : "尚无活动");
    } else {
      const planned = Math.max(Number(account.stepsPlanned || 0), steps.length);
      const completed = Number(account.stepsCompleted || 0);
      progressText = completed + " / " + planned + " 步";
      status = account.status || "queued";
      kind = status === "completed" ? "green" : status === "failed" ? "red" : ["skipped", "stopped", "paused"].includes(status) ? "amber" : status === "running" ? "blue" : "neutral";
      duration = Number.isFinite(Number(account.durationMs)) && Number(account.durationMs) > 0 ? formatDuration(Number(account.durationMs)) : (status === "running" ? "进行中" : "—");
    }
    if (expanded) {
      const caption = residentMode ? '<div class="audit-steps-caption">账号活动时间线 · 实际时间 / 随机宏 / 状态 / 耗时 / 失败原因</div>' : "";
      const stepRows = steps.length ? steps.map((step, stepPosition) => {
        const when = step.startedAt ? formatLogTime(step.startedAt) : "";
        const metaParts = [];
        if (step.macroId) metaParts.push(step.macroId);
        if (when) metaParts.push(when);
        if (step.durationMs !== null && step.durationMs !== undefined && Number.isFinite(Number(step.durationMs))) metaParts.push("耗时 " + formatDuration(Number(step.durationMs)));
        return '<li class="audit-step"><span class="audit-step-num">' + esc(String(stepPosition + 1)) + '</span><div class="audit-step-body">' +
          '<div class="audit-step-head"><span class="audit-step-title">' + esc(step.title || step.macroId || "业务步骤") + '</span>' + chip(stepStatusLabel(step.status), stepChipKind(step.status)) + '</div>' +
          (metaParts.length ? '<div class="audit-step-meta">' + esc(metaParts.join(" · ")) + '</div>' : '') +
          (step.error ? '<div class="audit-step-error">失败原因：' + esc(step.error) + '</div>' : '') +
          '</div></li>';
      }).join("") : '<li class="audit-step-empty">' + (residentMode ? "该账号尚无活动记录；首次活动会在启动后 0–60 秒内按随机错峰触发。" : "该账号暂无业务步骤记录。") + '</li>';
      stepsHtml = '<div class="audit-account-steps">' + caption + (account.error ? '<div class="audit-account-error">' + esc(account.error) + '</div>' : '') + '<ol class="audit-steps-list">' + stepRows + '</ol></div>';
    }
    const statusLabel = residentMode ? residentStatusLabel(status) : auditAccountStatusLabel(status);
    return '<div class="audit-account">' +
      '<button type="button" class="audit-account-row' + (expanded ? " expanded" : "") + '" data-action="toggle-audit-account" data-value="' + esc(account.userId) + '" aria-expanded="' + (expanded ? "true" : "false") + '">' +
        '<span class="audit-avatar" aria-hidden="true">' + esc(initial) + '</span>' +
        '<span class="audit-account-copy"><span class="audit-account-name">' + esc(name) + '</span><span class="audit-account-sub">' + esc(roleLine || "未指定角色") + '</span></span>' +
        (account.layer ? '<span class="chip neutral audit-layer-chip">' + esc(account.layer) + '</span>' : '') +
        '<span class="audit-account-progress mono">' + esc(progressText) + '</span>' +
        '<span class="audit-account-meta">' + chip(statusLabel, kind) + '<span class="audit-account-duration">' + esc(duration) + '</span></span>' +
        '<span class="audit-account-chevron" aria-hidden="true">' + (expanded ? "⌃" : "⌄") + '</span>' +
      '</button>' + stepsHtml + '</div>';
  }
  function renderAuditDetailPanelV4(selectedTask, visible) {
    const s = state.auditState;
    const hasSelected = selectedTask && visible.some((item) => item.id === s.selectedId);
    if (!hasSelected) {
      return '<div class="audit-empty audit-empty-detail"><span class="audit-empty-icon" aria-hidden="true">▤</span><div class="audit-empty-title">选择一个运行任务</div><div class="tiny soft">从左侧任务列表选择一次轨迹模拟或常驻活跃任务，查看参与账号与业务记录。</div></div>';
    }
    if (s.detailError) {
      return '<div class="audit-empty audit-empty-detail"><div class="audit-empty-title">无法读取任务详情</div><div class="tiny soft">' + esc(s.detailError) + '</div><button type="button" class="secondary-btn small-btn" data-action="audit-retry-detail">重试</button></div>';
    }
    if (!s.detail || s.detail.task?.id !== s.selectedId) {
      return '<div class="audit-empty audit-empty-detail" role="status"><div class="audit-empty-title">正在读取任务详情…</div><div class="tiny soft">聚合任务账号与业务记录。</div></div>';
    }
    const task = s.detail.task || {};
    const metrics = s.detail.metrics || {};
    const accounts = Array.isArray(s.detail.accounts) ? s.detail.accounts : [];
    const isResident = task.taskType === "resident";
    const selected = Number(metrics.selectedUsers ?? task.userCount ?? 0);
    const started = formatWhen(task.startedAt || task.createdAt) || "—";
    const ended = task.finishedAt ? formatWhen(task.finishedAt) : "未结束";
    const elapsed = Number(task.elapsedMs) > 0 ? formatDuration(Number(task.elapsedMs)) : "—";
    let metricDefs, accountsHead, accountsHtml;
    if (isResident) {
      metricDefs = [
        ["常驻账号", fmtCount(selected), "人", "ink"],
        ["正常活动", fmtCount(Number(metrics.activeUsers || 0)), "个账号", "green"],
        ["需处理", fmtCount(Number(metrics.needsAttentionUsers || 0)), "个账号", Number(metrics.needsAttentionUsers || 0) > 0 ? "red" : "ink"],
        ["累计活动", fmtCount(Number(metrics.totalActivities || 0)), "次", "ink"],
        ["成功率", Number(metrics.successRatePct || 0).toFixed(1), "%", Number(metrics.failedActivities || 0) > 0 ? "red" : "green"],
      ];
      accountsHead = '<div class="audit-accounts-head"><span class="audit-accounts-title">参与账号</span><span class="audit-accounts-hint">点击账号查看活动时间线（实际时间、随机宏、状态、耗时、失败原因）</span><span class="chip neutral">' + accounts.length + ' 个账号</span></div>';
      accountsHtml = accounts.length ? accounts.map((account) => renderAuditAccountRowV4(account, true)).join("") : '<div class="audit-empty-inline">该常驻任务暂无账号记录。</div>';
    } else {
      const succeeded = Number(metrics.succeededUsers || 0);
      const failed = Number(metrics.failedUsers || 0);
      const skipped = Number(metrics.skippedUsers || 0);
      const completedSteps = Number(metrics.completedSteps || 0);
      const plannedSteps = Number(metrics.plannedSteps ?? (completedSteps + Number(metrics.failedSteps || 0)));
      const rate = metrics.successRatePct !== undefined ? Number(metrics.successRatePct) : (selected > 0 ? succeeded / selected * 100 : 0);
      metricDefs = [
        ["参与账号", fmtCount(selected), "人", "ink"],
        ["完成账号", fmtCount(succeeded), "人", "green"],
        ["失败 / 跳过", fmtCount(failed) + " / " + fmtCount(skipped), "", failed > 0 ? "red" : "ink"],
        ["业务步骤", fmtCount(completedSteps) + " / " + fmtCount(plannedSteps), "", "ink"],
        ["成功率", (Number.isFinite(rate) ? rate : 0).toFixed(1), "%", failed > 0 ? "red" : "green"],
      ];
      accountsHead = '<div class="audit-accounts-head"><span class="audit-accounts-title">参与账号</span><span class="audit-accounts-hint">点击账号查看其业务步骤</span><span class="chip neutral">' + accounts.length + ' 个账号</span></div>';
      accountsHtml = accounts.length ? accounts.map((account) => renderAuditAccountRowV4(account, false)).join("") : '<div class="audit-empty-inline">该任务暂无逐账号记录。</div>';
    }
    const metricsHtml = metricDefs.map(([label, value, suffix, tone]) => '<div class="audit-metric"><span class="audit-metric-label">' + esc(label) + '</span><span class="audit-metric-value ' + tone + '"><strong>' + esc(value) + '</strong>' + (suffix ? '<span>' + esc(suffix) + '</span>' : '') + '</span></div>').join("");
    return '<div class="audit-detail-head"><div class="audit-detail-title-wrap"><div class="audit-detail-title-row"><h2 class="audit-detail-title">' + esc(task.title || auditTaskTitleV4(selectedTask)) + '</h2>' + chip(auditIntensityLabelV4(task), "neutral") + chip(fmtCount(task.userCount || selected) + " 人", "blue") + chip(auditStatusLabel(task.status), auditStatusKind(task.status)) + '</div>' +
        '<div class="audit-detail-sub">开始 ' + esc(started) + ' · 结束 ' + esc(ended) + ' · 耗时 ' + esc(elapsed) + '</div></div>' +
        '<span class="audit-task-id mono">' + esc(task.id || "") + '</span></div>' +
      '<div class="audit-metrics">' + metricsHtml + '</div>' + accountsHead + '<div class="audit-accounts">' + accountsHtml + '</div>';
  }
  function renderAuditPageV4() {
    const s = state.auditState;
    const all = s.tasks || [];
    const visible = filteredAuditTasksV4();
    const activeCount = all.filter((task) => ["queued", "running", "paused", "stopping"].includes(task.status)).length;
    const selectedTask = visible.find((task) => task.id === s.selectedId) || null;
    const shown = visible.slice(0, s.limit);
    const isFiltered = s.status !== "all" || s.scenarioId !== "all" || s.range !== "all" || (s.type && s.type !== "all");
    const statusDefs = [["all", "全部状态"], ["active", "进行中"], ["paused", "已暂停"], ["completed", "已完成"], ["stopped", "已停止"], ["failed", "失败"]];
    const statusButtons = statusDefs.map(([id, label]) => '<button type="button" class="filter-pill' + (s.status === id ? " active" : "") + '" data-action="audit-status" data-value="' + id + '" aria-pressed="' + (s.status === id ? "true" : "false") + '">' + esc(label) + '</button>').join("");
    const typeDefs = [["all", "全部类型"], ["simulation", "轨迹模拟"], ["resident", "常驻活跃"]];
    const typeButtons = typeDefs.map(([id, label]) => '<button type="button" class="filter-pill' + ((s.type || "all") === id ? " active" : "") + '" data-action="audit-type" data-value="' + id + '" aria-pressed="' + ((s.type || "all") === id ? "true" : "false") + '">' + esc(label) + '</button>').join("");
    const scenarioOptions = ['<option value="all"' + (s.scenarioId === "all" ? " selected" : "") + '>全部场景</option>', '<option value="resident-active"' + (s.scenarioId === "resident-active" ? " selected" : "") + '>常驻活跃</option>'].concat((state.catalog?.scenarios || []).map((scenario) => '<option value="' + esc(scenario.id) + '"' + (s.scenarioId === scenario.id ? " selected" : "") + '>' + esc(scenario.title || scenario.id) + '</option>')).join("");
    const rangeOptions = [["all", "全部时间"], ["30", "近 30 天"], ["7", "近 7 天"]].map(([id, label]) => '<option value="' + id + '"' + (s.range === id ? " selected" : "") + '>' + label + '</option>').join("");
    let listHtml = "";
    if (!all.length) listHtml = '<div class="audit-empty"><div class="audit-empty-title">还没有运行任务</div><div class="tiny soft">在轨迹模拟工作台启动一次只读模拟、常驻活跃或隔离写入实验后，这里会显示任务、账号和业务记录。</div></div>';
    else if (!visible.length) listHtml = '<div class="audit-empty"><div class="audit-empty-title">没有符合条件的任务</div><div class="tiny soft">调整类型、状态、场景或时间筛选；所有筛选只影响查看，不会修改运行记录。</div><button type="button" class="secondary-btn small-btn" data-action="audit-clear-filters">清除筛选</button></div>';
    else listHtml = shown.map(renderAuditTaskCardV4).join("") + (visible.length > s.limit ? '<button type="button" class="secondary-btn small-btn audit-load-more" data-action="audit-load-more">加载更多（还有 ' + (visible.length - s.limit) + ' 条）</button>' : "");
    const refreshed = s.refreshedAt ? "最近刷新 " + formatTimeShort(s.refreshedAt) : "数据来自轨迹模拟与常驻活跃日志";
    return '<div class="audit-page">' +
      '<section class="audit-header-row"><div class="audit-intro-copy"><div class="eyebrow">' + dot("blue") + '<span>运行审计 · 业务视角</span></div><h1 class="audit-title">谁，在什么时候，模拟了什么，结果怎么样。</h1><p class="audit-sub">查看轨迹模拟、常驻活跃与隔离写入任务；按任务 → 参与账号 → 业务步骤逐层展开，不显示浏览器动作与技术参数。</p></div>' +
        '<div class="audit-top-right"><div class="audit-count-chips">' + chip("共 " + all.length + " 个任务", "blue") + (activeCount ? chip(activeCount + " 个进行中", "green") : "") + '</div><div class="audit-refresh-row"><span class="audit-refreshed">' + esc(refreshed) + '</span><button type="button" class="secondary-btn small-btn audit-refresh-btn" data-action="audit-refresh">↻ 刷新</button></div></div></section>' +
      '<section class="audit-filter-row" aria-label="运行审计筛选"><div class="audit-type-filter" role="group" aria-label="按任务类型筛选">' + typeButtons + '</div><div class="audit-status-filter" role="group" aria-label="按状态筛选">' + statusButtons + '</div><div class="audit-selects"><label class="audit-select-wrap"><span class="sr-only">按场景筛选</span><select id="audit-scenario-select" aria-label="按场景筛选">' + scenarioOptions + '</select></label><label class="audit-select-wrap"><span class="sr-only">按时间范围筛选</span><select id="audit-time-select" aria-label="按时间范围筛选">' + rangeOptions + '</select></label>' + (isFiltered ? '<button type="button" class="link-btn" data-action="audit-clear-filters">清除筛选</button>' : '') + '</div></section>' +
      '<div class="audit-body"><section class="audit-panel audit-tasks-panel" aria-label="运行任务列表"><div class="audit-panel-head"><span class="audit-panel-title">运行任务</span><span class="chip neutral">' + visible.length + ' 条</span></div><div class="audit-task-list" id="audit-task-list">' + listHtml + '</div></section>' +
        '<section class="audit-panel audit-detail-panel" id="audit-detail-panel" aria-label="任务详情" tabindex="-1">' + renderAuditDetailPanelV4(selectedTask, visible) + '</section></div>' +
      '<div class="audit-foot">仅展示业务步骤与活动记录；浏览器动作与底层技术日志不在此页显示。</div>' +
    '</div>';
  }
  function auditDetailUrlV4(taskId) {
    const task = (state.auditState.tasks || []).find((item) => item.id === taskId);
    return task && task.taskType === "resident"
      ? "/api/resident/runs/" + encodeURIComponent(taskId) + "/audit"
      : "/api/sim/runs/" + encodeURIComponent(taskId) + "/audit";
  }
  function stopAuditPollingV4() { if (state.auditState.pollTimer) { window.clearTimeout(state.auditState.pollTimer); state.auditState.pollTimer = null; } }
  function syncAuditPollingV4() {
    if (state.page !== "audit") { stopAuditPollingV4(); return; }
    const active = (state.auditState.tasks || []).some((task) => ["queued", "running", "paused", "stopping"].includes(task.status));
    if (!active) { stopAuditPollingV4(); return; }
    if (!state.auditState.pollTimer) state.auditState.pollTimer = window.setTimeout(auditPollTickV4, 2000);
  }
  async function auditPollTickV4() {
    state.auditState.pollTimer = null;
    if (state.page !== "audit") return;
    try {
      const { tasks } = await fetchAuditDataV4();
      if (state.page !== "audit") return;
      state.auditState.tasks = tasks;
      const visible = filteredAuditTasksV4();
      if (state.auditState.selectedId && visible.some((task) => task.id === state.auditState.selectedId)) {
        const detail = await api(auditDetailUrlV4(state.auditState.selectedId));
        if (state.page === "audit" && state.auditState.selectedId === detail.task?.id) {
          state.auditState.detail = detail; state.auditState.detailError = ""; state.auditState.refreshedAt = new Date().toISOString();
        }
      }
      render();
    } catch (error) { /* transient polling failures keep last render */ }
    syncAuditPollingV4();
  }
  async function loadAuditDetailV4(taskId, options = {}) {
    const s = state.auditState;
    if (!taskId) { s.detail = null; s.detailLoading = false; s.detailError = ""; return; }
    if (!options.silent) { s.detail = null; s.detailLoading = true; s.detailError = ""; }
    try {
      const detail = await api(auditDetailUrlV4(taskId));
      if (s.selectedId === taskId) { s.detail = detail; s.detailLoading = false; s.detailError = ""; s.refreshedAt = new Date().toISOString(); }
    } catch (error) {
      if (s.selectedId === taskId) { s.detailLoading = false; s.detailError = error.message || String(error); }
    }
  }
  async function refreshAuditDataV4(options = {}) {
    const s = state.auditState;
    const previousId = s.selectedId;
    try {
      const { catalog, tasks } = await fetchAuditDataV4();
      if (state.page !== "audit") return;
      state.catalog = catalog;
      s.tasks = tasks; s.error = "";
      const visible = filteredAuditTasksV4();
      const target = options.keepSelection !== false && visible.some((task) => task.id === s.selectedId) ? s.selectedId : (visible[0]?.id || "");
      if (target !== previousId) { s.detail = null; s.expandedUserId = ""; s.detailError = ""; }
      s.selectedId = target;
      if (target) { s.detailLoading = !s.detail || s.detail.task?.id !== target; await loadAuditDetailV4(target, { silent: true }); }
      else { s.detail = null; s.detailLoading = false; s.detailError = ""; }
      render(); syncAuditPollingV4();
      if (options.manual) showToast("运行审计已刷新", "ok");
    } catch (error) {
      if (!options.silent && state.page === "audit") showToast(error.message || String(error), "error");
    }
  }
  async function applyAuditFilterChangeV4() {
    const s = state.auditState;
    s.limit = 20; s.selectedId = ""; s.expandedUserId = ""; s.detail = null; s.detailLoading = true; s.detailError = "";
    const first = filteredAuditTasksV4()[0];
    if (first) { s.selectedId = first.id; await loadAuditDetailV4(first.id, { silent: true }); }
    else s.detailLoading = false;
    if (state.page === "audit") { render(); syncAuditPollingV4(); }
  }
  function setAuditStatusV4(value) {
    if (!["all", "active", "paused", "completed", "stopped", "failed"].includes(value)) return;
    state.auditState.status = value;
    applyAuditFilterChangeV4();
  }
  function setAuditTypeV4(value) {
    if (!["all", "simulation", "resident"].includes(value)) return;
    state.auditState.type = value;
    applyAuditFilterChangeV4();
  }
  function clearAuditFiltersV4() {
    const s = state.auditState;
    s.status = "all"; s.scenarioId = "all"; s.range = "all"; s.type = "all"; s.limit = 20;
    applyAuditFilterChangeV4();
  }
  async function selectAuditTaskV4(id) {
    const s = state.auditState;
    if (!id) return;
    if (id === s.selectedId && s.detail && s.detail.task?.id === id) return;
    s.selectedId = id; s.expandedUserId = ""; s.detail = null; s.detailLoading = true; s.detailError = "";
    render();
    await loadAuditDetailV4(id, { silent: true });
    if (state.page === "audit") { render(); syncAuditPollingV4(); }
  }
  function toggleAuditAccountV4(userId) {
    state.auditState.expandedUserId = state.auditState.expandedUserId === userId ? "" : userId;
    render();
  }
  function retryAuditDetailV4() {
    const id = state.auditState.selectedId;
    if (!id) return;
    state.auditState.detailError = ""; state.auditState.detailLoading = true;
    render();
    loadAuditDetailV4(id, { silent: true }).then(() => { if (state.page === "audit") render(); });
  }
  async function loadAuditPageV4() {
    renderLoading(); stopPolling(); stopResidentPolling(); stopAuditPollingV4(); state.error = "";
    try {
      const { catalog, tasks } = await fetchAuditDataV4();
      state.catalog = catalog; hydrateDefaults(); ensureCardConfigs();
      const s = state.auditState;
      s.tasks = tasks; s.error = ""; s.status = "all"; s.scenarioId = "all"; s.range = "all"; s.type = "all"; s.limit = 20;
      s.selectedId = ""; s.expandedUserId = ""; s.detail = null; s.detailError = ""; s.detailLoading = true; s.refreshedAt = new Date().toISOString();
      const first = filteredAuditTasksV4()[0];
      if (first) { s.selectedId = first.id; await loadAuditDetailV4(first.id, { silent: true }); } else s.detailLoading = false;
      render(); syncAuditPollingV4();
    } catch (error) {
      state.error = error.message || String(error);
      renderFatal(state.error);
    }
  }
  window.loadAuditPage = loadAuditPageV4;
  window.loadAuditDetail = loadAuditDetailV4;
  window.refreshAuditData = refreshAuditDataV4;
  window.applyAuditFilterChange = applyAuditFilterChangeV4;
  window.setAuditStatus = setAuditStatusV4;
  window.clearAuditFilters = clearAuditFiltersV4;
  window.selectAuditTask = selectAuditTaskV4;
  window.toggleAuditAccount = toggleAuditAccountV4;
  window.retryAuditDetail = retryAuditDetailV4;
  window.renderAuditPage = renderAuditPageV4;

  // Keep legacy advanced count edits in sync with the written card config.
  (function wrapAdvancedForCards() {
    const original = window.applyAdvanced;
    if (typeof original !== "function" || window.__rcAdvancedWrapped) return;
    window.__rcAdvancedWrapped = true;
    window.applyAdvanced = async function applyAdvancedWithCardSync(...args) {
      await original.apply(this, args);
      if (state.view === "workbench" && state.activeCard === "write") {
        const value = Number(state.userCount);
        if (Number.isInteger(value) && value >= 1 && value <= maxAccountsFor("write")) {
          state.cardConfig.write.count = value;
          saveCardPrefs();
        }
        render();
      }
    };
  })();

  initUpdateUi();
  window.addEventListener("beforeunload", disposeUpdateUi);
  window.addEventListener("pagehide", disposeUpdateUi);

  // exported internals for tests / integration
  window.__rc = {
    CARD_KEYS: CARD_KEYS, CARD_SCENARIO: CARD_SCENARIO, latestDailySample: latestDailySample, cardReady: cardReady,
    allowedMacros: allowedMacros, macroGroups: macroGroups, readCoreMacros: readCoreMacros, writeMacros: writeMacros,
    maxAccountsFor: maxAccountsFor, maxConcurrencyFor: maxConcurrencyFor, selectWorkbenchCard: selectWorkbenchCard, saveCardPrefs: saveCardPrefs, syncActiveCardState: syncActiveCardState,
    openCardConfigDrawer: openCardConfigDrawer, closeCardConfigDrawer: closeCardConfigDrawer, applyCardConfig: applyCardConfig,
    cardDisplayName: cardDisplayName, adjustActiveCount: adjustActiveCount,
    cfgProblem: cfgProblem, cloneCardDraft: cloneCardDraft, isWriteContext: isWriteContext,
    concurrencyValue: concurrencyValue, renderConcurrencyModal: renderConcurrencyModal, renderDiagnosticsModal: renderDiagnosticsModal, renderDiagnosticsBody: renderDiagnosticsBody,
    ensureCardConfigs: ensureCardConfigs, syncModuleAccountsIntoConfigs: syncModuleAccountsIntoConfigs,
    moduleDefs: moduleDefs, moduleDef: moduleDef, moduleLimits: moduleLimits, moduleTotals: moduleTotals, moduleMacroIds: moduleMacroIds, moduleReviewMacroIds: moduleReviewMacroIds, moduleGroups: moduleGroups,
    accountPool: accountPool, accountIdsPool: accountIdsPool, loadModuleAccounts: loadModuleAccounts, rawAccounts: rawAccounts, collectModuleAccounts: collectModuleAccounts, countModuleAccounts: countModuleAccounts,
    targetIsConfigured: targetIsConfigured, validateTargetInput: validateTargetInput, normalizeAllowedDomainsInput: normalizeAllowedDomainsInput, validateAllowedDomainsInput: validateAllowedDomainsInput, openTargetModal: openTargetModal, closeTargetModal: closeTargetModal, saveTargetUrl: saveTargetUrl, renderTargetModal: renderTargetModal,
    extractSampleModules: extractSampleModules, currentSampleModules: currentSampleModules, ensureDailySampleDetail: ensureDailySampleDetail, syncDraftWithSample: syncDraftWithSample,
    normalizeModules: normalizeModules, orderedDraftEntries: orderedDraftEntries,
    buildResidentRequest: buildResidentRequest, launchResident: launchResident, requestStartResident: requestStartResident, launchRun: launchRunV4,
    toggleDraftAccount: toggleDraftAccount, toggleDraftModuleGroup: toggleDraftModuleGroup, toggleDraftModuleMacro: toggleDraftModuleMacro, setDraftModuleMacros: setDraftModuleMacros, adjustDraftConcurrency: adjustDraftConcurrency, adjustDraftAccountCount: adjustDraftAccountCount, setDraftAccountCount: setDraftAccountCount, setDraftConcurrencyValue: setDraftConcurrencyValue, draftModuleMaxAccountCount: draftModuleMaxAccountCount,
    classifyAccountMatch: classifyAccountMatch, applyModuleAccountMatchResult: applyModuleAccountMatchResult, undoModuleAccountBatch: undoModuleAccountBatch, handleModuleAccountUploadFile: handleModuleAccountUploadFile, toggleModuleAccountPasteEditor: toggleModuleAccountPasteEditor, closeModuleAccountPasteEditor: closeModuleAccountPasteEditor, readModuleAccountClipboard: readModuleAccountClipboard, submitModuleAccountPaste: submitModuleAccountPaste, triggerModuleAccountUpload: triggerModuleAccountUpload, resetAccountBatchState: resetAccountBatchState, renderModuleAccountPanel: renderModuleAccountPanel,
    renderCardConfigDrawer: window.renderCardConfigDrawer, renderModuleRows: renderModuleRows, renderModuleSummaryBoxes: renderModuleSummaryBoxes,
    renderSidebar: window.renderSidebar, renderHeader: window.renderHeader, renderCard: renderCardV4, renderControlStrip: renderControlStripV4, renderActionBar: renderActionBarV4, renderIntro: renderIntroV4,
    renderResidentRunning: renderResidentRunning, renderResidentConfirmModal: renderResidentMainConfirmV4, renderResidentResumeConfirm: renderResidentResumeConfirmV4,
    remainingLabel: remainingLabel, residentModulesSummary: residentModulesSummary, residentConcurrencyTotal: residentConcurrencyTotal,
    useDailySample: useDailySample, requestResumeAccount: requestResumeAccount, closeConcurrencyModal: closeConcurrencyModal, auditIntensityLabel: auditIntensityLabelV4, auditMergeTasks: auditMergeTasksV4,
    initUpdateUi: initUpdateUi, disposeUpdateUi: disposeUpdateUi, applyUpdateState: applyUpdateState, normalizeUpdateState: normalizeUpdateState, renderUpdateHeaderChip: renderUpdateHeaderChip, renderUpdateBanner: renderUpdateBanner, renderUpdateModal: renderUpdateModal, renderUpdateManualSection: renderUpdateManualSection, openUpdateModal: openUpdateModal, closeUpdateModal: closeUpdateModal, dismissUpdateBanner: dismissUpdateBanner, startUpdateDownload: startUpdateDownload, cancelUpdateDownload: cancelUpdateDownload, installUpdate: installUpdate, manualCheckForUpdates: manualCheckForUpdates, startUpdateReadyPolling: startUpdateReadyPolling, stopUpdateReadyPolling: stopUpdateReadyPolling, updatePercent: updatePercent, formatUpdateSize: formatUpdateSize, formatUpdateDate: formatUpdateDate, formatUpdateCheckedAt: formatUpdateCheckedAt, renderUpdateNotes: renderUpdateNotes, isUpdateInstalling: isUpdateInstalling,
  };

})();
