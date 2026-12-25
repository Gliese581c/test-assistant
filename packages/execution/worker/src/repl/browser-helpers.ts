/**
 * Browser helper library injected into REPL cells as the trusted browser capability.
 * Helpers compose the thin kernel with ordinary TypeScript code; new browser operations are
 * added here (or imported by cells) instead of becoming new Worker RPC methods or tools.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AxNode, AxSummaryNode, AxSummaryOptions } from '../../../browser-core/src/index.ts';
import { formatAxTree, summarizeAxTree } from '../../../browser-core/src/index.ts';
import type { BrowserKernel } from '../kernel/session-kernel.ts';
import type { DwellSample, DwellSampler } from './dwell.ts';

export interface BrowserHelpersOptions {
  kernel: BrowserKernel;
  /** Trusted directory for screenshots; cells choose options but never arbitrary output paths. */
  artifactDir: string;
  /** Structured browser action sink; fill values, text output and evaluation code are never included. */
  onAction?: (record: BrowserActionRecord) => void;
  /** When present, interactive actions pause for one sampled dwell after they succeed. */
  dwell?: DwellSampler;
  /** Attach a replayable atomic payload to successful action notifications (never to public details). */
  captureAtoms?: boolean;
}

export type AtomicActionPayload = { type: string; pageUrl?: string } & Record<string, unknown>;

export interface BrowserActionRecord {
  ts: string;
  action: string;
  target: string;
  ok: boolean;
  durationMs: number;
  detail?: Record<string, unknown>;
  /** Internal replay payload for successful actions; omitted from persisted public detail. */
  atom?: AtomicActionPayload;
}

export interface PageLocation {
  url: string;
  title: string;
}

export interface ScreenshotInfo {
  path: string;
  bytes: number;
}

export interface AxInfo {
  nodes: AxSummaryNode[];
  text: string;
}

export interface PageViewport {
  width: number;
  height: number;
}

export interface PageObservation {
  url: string;
  title: string;
  viewport: PageViewport;
  ax?: AxSummaryNode[];
  screenshot?: ScreenshotInfo;
}

export interface ObserveOptions {
  includeAx?: boolean;
  includeScreenshot?: boolean;
  ax?: AxSummaryOptions;
}

export interface BrowserHelpers {
  goto(url: string, timeoutMs?: number): Promise<PageLocation>;
  evaluate<T = unknown>(expression: string, awaitPromise?: boolean): Promise<T>;
  title(): Promise<string>;
  url(): Promise<string>;
  text(selector: string): Promise<string | null>;
  click(selector: string): Promise<boolean>;
  clickText(text: string, options?: { exact?: boolean }): Promise<boolean>;
  hover(selector: string): Promise<boolean>;
  dblclick(selector: string): Promise<boolean>;
  press(key: string, selector?: string): Promise<boolean>;
  select(selector: string, valueOrLabel: string): Promise<boolean>;
  fill(selector: string, value: string): Promise<boolean>;
  waitFor(condition: string, timeoutMs?: number, intervalMs?: number): Promise<boolean>;
  waitForSelector(selector: string, timeoutMs?: number, intervalMs?: number): Promise<boolean>;
  screenshot(options?: { fullPage?: boolean }): Promise<ScreenshotInfo>;
  ax(options?: AxSummaryOptions): Promise<AxInfo>;
  observe(options?: ObserveOptions): Promise<PageObservation>;
  sleep(ms: number): Promise<void>;
  dwell(label?: string): Promise<DwellSample>;
}

type RawBrowserHelpers = Omit<BrowserHelpers, 'dwell'>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clipMs(value: unknown, fallback: number, maximum: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.min(Math.trunc(numeric), maximum);
}

function selectorLiteral(selector: unknown): string {
  return JSON.stringify(String(selector));
}

/** Resolve an element's in-viewport center after instant scrolling; optionally reject disabled targets and occluded points. */
function targetPointExpression(selector: unknown, options: { requireEnabled: boolean; hitTest: boolean }): string {
  const lines = [
    '(() => {',
    'const el = document.querySelector(' + selectorLiteral(selector) + ');',
    'if (el === null) return { ok: false, reason: "not-found" };',
  ];
  if (options.requireEnabled) lines.push('if (el.disabled === true) return { ok: false, reason: "disabled" };');
  lines.push(
    'const style = window.getComputedStyle(el);',
    'if (style.display === "none" || style.visibility === "hidden") return { ok: false, reason: "not-visible" };',
    'if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });',
    'const rect = el.getBoundingClientRect();',
    'if (!(rect.width > 0 && rect.height > 0)) return { ok: false, reason: "outside-viewport" };',
    'const x = Math.round(rect.left + rect.width / 2);',
    'const y = Math.round(rect.top + rect.height / 2);',
    'if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return { ok: false, reason: "outside-viewport" };',
  );
  if (options.hitTest) {
    lines.push(
      'const hit = document.elementFromPoint(x, y);',
      'if (hit === null || !(hit === el || el.contains(hit))) return { ok: false, reason: "occluded" };',
    );
  }
  lines.push('return { ok: true, x: x, y: y }; })()');
  return lines.join(' ');
}

function textPointExpression(text: unknown, exact: boolean): string {
  return [
    "(() => {",
    "const wanted = " + JSON.stringify(String(text)) + ";",
    "const norm = (value) => String(value ?? \"\").replace(/\\s+/g, \" \").trim();",
    "const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== \"none\" && s.visibility !== \"hidden\" && s.opacity !== \"0\"; };",
    "let nodes = Array.from(document.querySelectorAll('a,button,summary,[role=\"menuitem\"],[role=\"button\"],[role=\"tab\"],[role=\"combobox\"],[role=\"option\"],[role=\"link\"],[role=\"treeitem\"],[aria-haspopup],[aria-expanded],[class*=\"dropdown-trigger\"],[class*=\"select-selection\"],[class*=\"select-selector\"]'));",
    "let scored = [];",
    "for (const el of nodes) { if (!visible(el)) continue; const txt = norm(el.innerText || el.textContent || \"\"); if (txt.length === 0 || txt.length > 300) continue; const hit = " + (exact ? "txt === wanted" : "txt.includes(wanted)") + "; if (hit) scored.push({el, txt, area: el.getBoundingClientRect().width * el.getBoundingClientRect().height}); }",
    "if (scored.length === 0) return { ok: false, reason: \"text-not-found\" };",
    "scored.sort((a, b) => a.txt.length - b.txt.length || a.area - b.area);",
    "let rejected = \"occluded\";",
    "for (const candidate of scored) {",
    "  const el = candidate.el;",
    "  if (typeof el.scrollIntoView === \"function\") el.scrollIntoView({ block: \"center\", inline: \"center\", behavior: \"instant\" });",
    "  const rect = el.getBoundingClientRect();",
    "  const offsets = [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.25], [0.5, 0.75], [0.2, 0.25], [0.8, 0.25], [0.2, 0.75], [0.8, 0.75]];",
    "  for (const [fx, fy] of offsets) {",
    "    const x = Math.round(rect.left + rect.width * fx); const y = Math.round(rect.top + rect.height * fy);",
    "    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) { rejected = \"outside-viewport\"; continue; }",
    "    const hit = document.elementFromPoint(x, y);",
    "    if (hit !== null && (hit === el || el.contains(hit))) return { ok: true, x, y, text: candidate.txt, tag: el.tagName };",
    "  }",
    "}",
    "return { ok: false, reason: rejected };",
    "})()",
  ].join(" ");
}

const READONLY_DENY_TEXT = /保存|提交|确定|确认|新建|新增|创建|删除|移除|编辑|修改|更新|发布|导入|导出|上传|下载|复制|移动|启用|停用|授权|同步|重置|清除|撤销|审批|审核|检出|检入|执行|运行|完成|登录|退出|注销/;
function focusExpression(selector: unknown): string {
  return [
    '(() => {',
    'const el = document.querySelector(' + selectorLiteral(selector) + ');',
    'if (el === null) return { ok: false, reason: "not-found" };',
    'if (el.disabled === true) return { ok: false, reason: "disabled" };',
    'const style = window.getComputedStyle(el);',
    'if (style.display === "none" || style.visibility === "hidden") return { ok: false, reason: "not-visible" };',
    'if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });',
    'if (typeof el.focus !== "function") return { ok: false, reason: "not-focusable" };',
    'el.focus();',
    'if (document.activeElement !== el) return { ok: false, reason: "not-focusable" };',
    'return { ok: true }; })()',
  ].join(' ');
}

interface KeyStroke {
  key: string;
  code: string;
  keyCode: number;
  text: string | null;
  modifiers: number;
}

const NAMED_KEYS: Record<string, KeyStroke> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r', modifiers: 0 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9, text: null, modifiers: 0 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27, text: null, modifiers: 0 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8, text: null, modifiers: 0 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46, text: null, modifiers: 0 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ', modifiers: 0 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, text: null, modifiers: 0 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, text: null, modifiers: 0 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, text: null, modifiers: 0 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, text: null, modifiers: 0 },
};

const PUNCTUATION_KEYS: Record<string, { code: string; keyCode: number }> = {
  '-': { code: 'Minus', keyCode: 189 },
  '=': { code: 'Equal', keyCode: 187 },
  '[': { code: 'BracketLeft', keyCode: 219 },
  ']': { code: 'BracketRight', keyCode: 221 },
  '\\': { code: 'Backslash', keyCode: 220 },
  ';': { code: 'Semicolon', keyCode: 186 },
  "'": { code: 'Quote', keyCode: 222 },
  ',': { code: 'Comma', keyCode: 188 },
  '.': { code: 'Period', keyCode: 190 },
  '/': { code: 'Slash', keyCode: 191 },
  '`': { code: 'Backquote', keyCode: 192 },
};

const SHIFTED_KEYS: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};

function singleCharStroke(key: string): KeyStroke {
  const shiftedBase = SHIFTED_KEYS[key];
  const base = shiftedBase ?? key;
  let code = '';
  let keyCode = 0;
  let modifiers = shiftedBase === undefined ? 0 : 8;
  if (base >= 'a' && base <= 'z') {
    code = 'Key' + base.toUpperCase();
    keyCode = base.toUpperCase().charCodeAt(0);
  } else if (base >= 'A' && base <= 'Z') {
    code = 'Key' + base;
    keyCode = base.charCodeAt(0);
    modifiers = 8;
  } else if (base >= '0' && base <= '9') {
    code = 'Digit' + base;
    keyCode = base.charCodeAt(0);
  } else {
    const info = PUNCTUATION_KEYS[base];
    if (info !== undefined) {
      code = info.code;
      keyCode = info.keyCode;
    }
  }
  return { key, code, keyCode, text: key, modifiers };
}

function keyStroke(rawKey: unknown): KeyStroke | null {
  const key = String(rawKey);
  const named = NAMED_KEYS[key];
  if (named !== undefined) return named;
  if (key.length !== 1) return null;
  if (key === ' ') return NAMED_KEYS['Space'] ?? null;
  return singleCharStroke(key);
}

/** Create the capability object bound to a REPL context. All host IO stays inside these helpers. */
export function createBrowserHelpers(options: BrowserHelpersOptions): BrowserHelpers {
  const { kernel, artifactDir, onAction, dwell, captureAtoms = false } = options;
  let shotCounter = 0;
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  const resolveTarget = async (selector: unknown, requireEnabled: boolean): Promise<{ x: number; y: number } | null> => {
    const capability = await kernel.evaluate<unknown>(targetPointExpression(selector, { requireEnabled, hitTest: true }));
    if (!isRecord(capability) || capability.ok !== true) return null;
    const x = Number(capability.x);
    const y = Number(capability.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  };

  const moveMouse = async (x: number, y: number): Promise<void> => {
    await kernel.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  };

  // Layout/animation may move a control between resolving its rect and dispatching input.
  // Move to the point and re-resolve until two consecutive observations agree; give up on a
  // moving/occluded target rather than reporting a click that landed somewhere else.
  const resolveStableTarget = async (selector: unknown, requireEnabled: boolean): Promise<{ x: number; y: number } | null> => {
    let target = await resolveTarget(selector, requireEnabled);
    if (target === null) return null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await moveMouse(target.x, target.y);
      const confirmed = await resolveTarget(selector, requireEnabled);
      if (confirmed === null) return null;
      if (confirmed.x === target.x && confirmed.y === target.y) return confirmed;
      target = confirmed;
      await wait(70);
    }
    return null;
  };

  const helpers: RawBrowserHelpers = {
    goto: (url, timeoutMs) => kernel.navigate(String(url), timeoutMs),
    evaluate: <T = unknown>(expression: string, awaitPromise = false) => kernel.evaluate<T>(String(expression), awaitPromise === true),
    title: async () => String(await kernel.evaluate<unknown>('document.title')),
    url: async () => String(await kernel.evaluate<unknown>('location.href')),
    text: async (selector) => {
      const expression = '(() => { const el = document.querySelector(' + selectorLiteral(selector) + '); return el === null ? null : String(el.innerText ?? el.textContent ?? ""); })()';
      const value = await kernel.evaluate<unknown>(expression);
      return value === null || value === undefined ? null : String(value);
    },
    click: async (selector) => {
      // Resolve the element in the page, then dispatch trusted CDP mouse input; synthetic el.click()
      // does not produce pointer/mouse events or work for handlers that check trusted input.
      const target = await resolveStableTarget(selector, true);
      if (target === null) return false;
      await kernel.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', buttons: 1, clickCount: 1 });
      await kernel.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', buttons: 0, clickCount: 1 });
      return true;
    },
    clickText: async (text, clickOptions = {}) => {
      const exact = clickOptions.exact !== false;
      // SPA headers can render slightly after load/login; retry long enough for late menus without delaying obvious failures too much.
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const info = await kernel.evaluate<unknown>(textPointExpression(text, exact));
        if (!isRecord(info) || info.ok !== true) {
          if (attempt < 11) { await wait(150); continue; }
          return false;
        }
        const txt = String(info.text ?? "");
        if (READONLY_DENY_TEXT.test(txt)) return false;
        const x = Number(info.x); const y = Number(info.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
        await moveMouse(x, y);
        const confirmed = await kernel.evaluate<unknown>(textPointExpression(text, exact));
        if (!isRecord(confirmed) || confirmed.ok !== true) { await wait(80); continue; }
        if (Number(confirmed.x) !== x || Number(confirmed.y) !== y) { await wait(80); continue; }
        await kernel.command("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
        await kernel.command("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
        return true;
      }
      return false;
    },
    hover: async (selector) => {
      const target = await resolveStableTarget(selector, false);
      if (target === null) return false;
      return true;
    },
    dblclick: async (selector) => {
      const target = await resolveStableTarget(selector, true);
      if (target === null) return false;
      for (const clickCount of [1, 2]) {
        await kernel.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', buttons: 1, clickCount });
        await kernel.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', buttons: 0, clickCount });
      }
      return true;
    },
    press: async (key, selector) => {
      const stroke = keyStroke(key);
      if (stroke === null) return false;
      if (selector !== undefined) {
        const focused = await kernel.evaluate<unknown>(focusExpression(selector));
        if (!isRecord(focused) || focused.ok !== true) return false;
      }
      const common = { key: stroke.key, code: stroke.code, windowsVirtualKeyCode: stroke.keyCode, nativeVirtualKeyCode: stroke.keyCode, modifiers: stroke.modifiers };
      const down: Record<string, unknown> = { type: 'keyDown', ...common };
      if (stroke.text !== null) {
        down['text'] = stroke.text;
        down['unmodifiedText'] = stroke.text;
      }
      await kernel.command('Input.dispatchKeyEvent', down);
      await kernel.command('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
      return true;
    },
    select: async (selector, valueOrLabel) => {
      const literal = JSON.stringify(String(valueOrLabel));
      const expression = [
        '(() => {',
        'const el = document.querySelector(' + selectorLiteral(selector) + ');',
        'if (el === null) return { ok: false, reason: "not-found" };',
        'if (el.tagName !== "SELECT") return { ok: false, reason: "not-select" };',
        'if (el.disabled === true) return { ok: false, reason: "disabled" };',
        'const wanted = ' + literal + ';',
        'const options = Array.from(el.options);',
        'let option = options.find((item) => item.value === wanted);',
        'if (option === undefined) option = options.find((item) => String(item.label ?? item.textContent ?? "").trim() === wanted.trim());',
        'if (option === undefined) return { ok: false, reason: "option-not-found" };',
        'if (option.disabled === true) return { ok: false, reason: "option-disabled" };',
        'const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");',
        'if (descriptor && descriptor.set) descriptor.set.call(el, option.value); else el.value = option.value;',
        'if (el.value !== option.value) return { ok: false, reason: "selection-failed" };',
        'el.dispatchEvent(new Event("input", { bubbles: true }));',
        'el.dispatchEvent(new Event("change", { bubbles: true }));',
        'return { ok: true }; })()',
      ].join(' ');
      const result = await kernel.evaluate<unknown>(expression);
      return isRecord(result) && result.ok === true;
    },
    fill: async (selector, value) => {
      const literal = JSON.stringify(String(value));
      const expression = '(() => { const el = document.querySelector(' + selectorLiteral(selector) + '); if (el === null) return { ok: false, reason: "not-found" }; const value = ' + literal + '; const tag = el.tagName; if (tag === "INPUT" || tag === "TEXTAREA") { const proto = tag === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set; if (setter) setter.call(el, value); else el.value = value; } else if (el.isContentEditable) { el.textContent = value; } else { return { ok: false, reason: "not-fillable" }; } if (typeof el.focus === "function") el.focus(); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return { ok: true }; })()';
      const result = await kernel.evaluate<unknown>(expression);
      return isRecord(result) && result.ok === true;
    },
    waitFor: async (condition, timeoutMs = 10000, intervalMs = 100) => {
      const timeout = clipMs(timeoutMs, 10000, 120000);
      const interval = Math.max(10, clipMs(intervalMs, 100, 5000));
      const deadline = Date.now() + timeout;
      let lastError: unknown = null;
      for (;;) {
        try {
          if ((await kernel.evaluate<unknown>('Boolean(' + String(condition) + ')')) === true) return true;
          lastError = null;
        } catch (error) {
          lastError = error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          if (lastError !== null) throw lastError;
          return false;
        }
        await wait(Math.min(interval, remaining));
      }
    },
    waitForSelector: async (selector, timeoutMs = 10000, intervalMs = 100) => {
      return helpers.waitFor('document.querySelector(' + selectorLiteral(selector) + ') !== null', timeoutMs, intervalMs);
    },
    screenshot: async (shotOptions = {}) => {
      const bytes = await kernel.screenshot(shotOptions.fullPage === true);
      mkdirSync(artifactDir, { recursive: true });
      shotCounter += 1;
      const path = join(artifactDir, 'shot-' + String(Date.now()) + '-' + String(shotCounter) + '.png');
      writeFileSync(path, bytes);
      return { path, bytes: bytes.byteLength };
    },
    ax: async (axOptions = {}) => {
      const raw: AxNode[] = await kernel.ax();
      const nodes = summarizeAxTree(raw, axOptions);
      return { nodes, text: formatAxTree(nodes) };
    },
    observe: async (observeOptions = {}) => {
      const info = await kernel.evaluate<unknown>('({ url: location.href, title: document.title, width: innerWidth, height: innerHeight })');
      if (!isRecord(info)) throw new Error('observe: page returned an invalid location summary');
      const result: PageObservation = {
        url: String(info.url ?? ''),
        title: String(info.title ?? ''),
        viewport: {
          width: typeof info.width === 'number' ? info.width : 0,
          height: typeof info.height === 'number' ? info.height : 0,
        },
      };
      if (observeOptions.includeAx !== false) {
        const raw = await kernel.ax();
        result.ax = summarizeAxTree(raw, observeOptions.ax ?? {});
      }
      if (observeOptions.includeScreenshot === true) result.screenshot = await helpers.screenshot({});
      return result;
    },
    sleep: async (ms) => {
      await wait(clipMs(ms, 0, 120000));
    },
  };

  const emit = (action: string, target: string, started: number, ok: boolean, detail?: Record<string, unknown>, atom?: AtomicActionPayload): void => {
    if (onAction === undefined) return;
    const record: BrowserActionRecord = {
      ts: new Date(started).toISOString(),
      action,
      target: target.slice(0, 500),
      ok,
      durationMs: Math.max(0, Date.now() - started),
    };
    if (detail !== undefined) record.detail = detail;
    if (atom !== undefined) record.atom = atom;
    onAction(record);
  };

  const redactUrl = (raw: string): string => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol + '//' + parsed.host + parsed.pathname;
    } catch {
      return raw.replace(/\/\/[^/@\s]*@/g, '//');
    }
  };

  type TraceOptions<T> = { booleanResult?: boolean; detail?: (result: T) => Record<string, unknown>; atom?: (result: T) => AtomicActionPayload | undefined; pageContext?: boolean; softError?: boolean };
  const trace = async <T>(action: string, target: string, run: () => Promise<T> | T, options: TraceOptions<T> = {}): Promise<T> => {
    const started = Date.now();
    let pageUrl: string | undefined;
    if (captureAtoms && options.atom !== undefined && options.pageContext !== false) {
      try { pageUrl = String(await kernel.evaluate('location.href')); } catch { pageUrl = undefined; }
    }
    try {
      const result = await run();
      const ok = options.booleanResult === true ? result !== false : true;
      let atom: AtomicActionPayload | undefined;
      if (captureAtoms && ok && options.atom !== undefined) {
        const base = options.atom(result);
        if (base !== undefined) atom = options.pageContext === false || pageUrl === undefined ? base : { ...base, pageUrl };
      }
      emit(action, target, started, ok, ok ? options.detail?.(result) : undefined, atom);
      return result;
    } catch (error) {
      emit(action, target, started, false, { error: error instanceof Error ? error.message : String(error) });
      if (options.softError === true) return null as T;
      throw error;
    }
  };

  const performDwell = async (trigger: string): Promise<DwellSample | undefined> => {
    if (dwell === undefined) return undefined;
    const sample = dwell.sample();
    const started = Date.now();
    await wait(sample.ms);
    emit('dwell', trigger, started, true, {
      sampledMs: sample.ms,
      seed: sample.seed,
      sampleIndex: sample.sampleIndex,
      distribution: sample.distribution,
    });
    return sample;
  };

  const traced = async <T>(action: string, target: string, run: () => Promise<T> | T, options: TraceOptions<T> & { dwellAfter?: boolean } = {}): Promise<T> => {
    const result = await trace(action, target, run, options);
    const succeeded = options.booleanResult === true ? result !== false : true;
    if (succeeded && options.dwellAfter === true) await performDwell(action);
    return result;
  };

  return {
    goto: (url, timeoutMs) => traced('goto', redactUrl(String(url)), () => helpers.goto(url, timeoutMs), { dwellAfter: true, detail: (result) => ({ title: result.title }), pageContext: false, atom: () => ({ type: 'goto', url: String(url), ...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? { timeoutMs } : {}) }) }),
    evaluate: <T = unknown>(expression: string, awaitPromise = false) => traced('evaluate', 'expression', () => helpers.evaluate<T>(expression, awaitPromise), { detail: () => ({ expressionLength: String(expression).length }), softError: true, atom: () => ({ type: 'evaluate', expression: String(expression), awaitPromise: awaitPromise === true }) }),
    title: () => traced('title', 'page', () => helpers.title(), { atom: () => ({ type: 'title' }) }),
    url: () => traced('url', 'page', () => helpers.url(), { atom: () => ({ type: 'url' }) }),
    text: (selector) => traced('text', String(selector), () => helpers.text(selector), { detail: (result) => ({ resultLength: result === null ? 0 : result.length }), atom: () => ({ type: 'text', selector: String(selector) }) }),
    click: (selector) => traced('click', String(selector), () => helpers.click(selector), { booleanResult: true, dwellAfter: true, atom: () => ({ type: 'click', selector: String(selector) }) }),
    clickText: (text, clickOptions) => traced('clickText', String(text), () => helpers.clickText(text, clickOptions), { booleanResult: true, dwellAfter: true, atom: () => ({ type: 'clickText', text: String(text), exact: clickOptions?.exact !== false }) }),
    hover: (selector) => traced('hover', String(selector), () => helpers.hover(selector), { booleanResult: true, dwellAfter: true, atom: () => ({ type: 'hover', selector: String(selector) }) }),
    dblclick: (selector) => traced('dblclick', String(selector), () => helpers.dblclick(selector), { booleanResult: true, dwellAfter: true, atom: () => ({ type: 'dblclick', selector: String(selector) }) }),
    press: (key, selector) => traced('press', selector === undefined ? 'keyboard' : String(selector), () => helpers.press(key, selector), { booleanResult: true, dwellAfter: true }),
    select: (selector, valueOrLabel) => traced('select', String(selector), () => helpers.select(selector, valueOrLabel), { booleanResult: true, dwellAfter: true, detail: () => ({ valueLength: String(valueOrLabel).length }) }),
    fill: (selector, value) => traced('fill', String(selector), () => helpers.fill(selector, value), { booleanResult: true, dwellAfter: true, detail: () => ({ valueLength: String(value).length }) }),
    waitFor: (condition, timeoutMs, intervalMs) => traced('waitFor', 'condition', () => helpers.waitFor(condition, timeoutMs, intervalMs), { booleanResult: true, atom: () => ({ type: 'waitFor', condition: String(condition), ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}), ...(typeof intervalMs === 'number' ? { intervalMs } : {}) }) }),
    waitForSelector: (selector, timeoutMs, intervalMs) => traced('waitForSelector', String(selector), () => helpers.waitForSelector(selector, timeoutMs, intervalMs), { booleanResult: true, atom: () => ({ type: 'waitForSelector', selector: String(selector), ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}), ...(typeof intervalMs === 'number' ? { intervalMs } : {}) }) }),
    screenshot: (shotOptions) => traced('screenshot', 'page', () => helpers.screenshot(shotOptions), { detail: (result) => ({ bytes: result.bytes }), atom: () => ({ type: 'screenshot', fullPage: shotOptions?.fullPage === true }) }),
    ax: (axOptions) => traced('ax', 'page', () => helpers.ax(axOptions), { detail: (result) => ({ nodes: result.nodes.length }), atom: () => ({ type: 'ax', ...(axOptions === undefined ? {} : { options: axOptions }) }) }),
    observe: (observeOptions) => traced('observe', 'page', () => helpers.observe(observeOptions), { detail: (result) => ({ url: redactUrl(result.url), nodes: result.ax?.length ?? 0 }), atom: () => ({ type: 'observe', ...(observeOptions === undefined ? {} : { options: observeOptions }) }) }),
    sleep: (ms) => traced('sleep', 'timer', () => helpers.sleep(ms), { detail: () => ({ requestedMs: clipMs(ms, 0, 120000) }), pageContext: false, atom: () => ({ type: 'sleep', ms: clipMs(ms, 0, 120000) }) }),
    dwell: async (label) => {
      const sample = await performDwell(label === undefined || label.trim() === '' ? 'manual' : label);
      if (sample === undefined) throw new Error('dwell is not configured for this session');
      return sample;
    },
  };
}

/** Bindings object installed into a REPL context. */
export function browserBindings(helpers: BrowserHelpers): { browser: BrowserHelpers } {
  return { browser: helpers };
}
