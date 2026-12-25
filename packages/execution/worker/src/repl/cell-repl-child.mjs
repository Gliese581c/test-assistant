/**
 * Isolated child runtime for CellRepl. Runs under Node's permission model; cells only reach
 * browser-related capabilities through explicit async proxies. Parent can terminate this process
 * on cell timeout/cancel without affecting the worker event loop.
 */
import { start } from 'node:repl';
import { PassThrough } from 'node:stream';
import { stripTypeScriptTypes } from 'node:module';
import { inspect } from 'node:util';

const ipcSend = (message) => { if (typeof process.send === 'function') process.send(message); };
// The child never needs to load other builtin modules; make a VM escape to Node less useful.
try {
  Object.defineProperty(process, 'getBuiltinModule', { value: () => { throw new Error('Node builtins are disabled in the cell runtime'); }, configurable: false, writable: false });
} catch { /* defensive only */ }
for (const name of ['fetch', 'WebSocket', 'EventSource']) { try { delete globalThis[name]; } catch { /* ignore */ } }

const ALLOWED_CONTEXT_GLOBALS = new Set(['console','setTimeout','clearTimeout','setInterval','clearInterval','queueMicrotask','structuredClone','URL','URLSearchParams','TextEncoder','TextDecoder','AbortController','AbortSignal','atob','btoa','performance']);

function jsonSafe(value, depth = 0, seen = new WeakSet()) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'symbol') return String(value);
  if (depth > 6) return '[Truncated]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) return Array.from(value).slice(0, 200).map((item) => jsonSafe(item, depth + 1, seen));
    const result = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) result[key] = jsonSafe(item, depth + 1, seen);
    return result;
  }
  return String(value);
}

function printable(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return inspect(value, { depth: 4, colors: false, breakLength: 100, maxArrayLength: 100 }); } catch { return String(value); }
}

let server = null;
let input = null;
let output = null;
let captured = '';
let maxOutputChars = 64000;
let truncated = false;
let pendingCalls = new Map();
let callSeq = 0;
let bindingsSpec = { values: {}, functions: [] };

function makeCallable(path) {
  return (...args) => new Promise((resolve, reject) => {
    const requestId = ++callSeq;
    pendingCalls.set(requestId, { resolve, reject });
    try { ipcSend({ type: 'call', requestId, path, args: args.map((arg) => jsonSafe(arg)) }); }
    catch (error) { pendingCalls.delete(requestId); reject(error); }
  });
}

function installScope(context) {
  for (const key of Object.getOwnPropertyNames(context)) {
    if (ALLOWED_CONTEXT_GLOBALS.has(key)) continue;
    try { delete context[key]; } catch { /* non-configurable */ }
  }
  for (const [key, value] of Object.entries(bindingsSpec.values || {})) context[key] = value;
  const groups = new Map();
  for (const path of bindingsSpec.functions || []) {
    if (!Array.isArray(path) || path.length === 0) continue;
    if (path.length === 1) context[path[0]] = makeCallable(path);
    else if (path.length === 2) {
      if (!groups.has(path[0])) groups.set(path[0], {});
      groups.get(path[0])[path[1]] = makeCallable(path);
    }
  }
  for (const [key, value] of groups) context[key] = value;
}

function createServer() {
  input = new PassThrough(); output = new PassThrough(); captured = ''; truncated = false;
  output.on('data', (chunk) => {
    const text = chunk.toString();
    if (captured.length < maxOutputChars + 2000) captured += text.slice(0, maxOutputChars + 2000 - captured.length);
    else truncated = true;
  });
  server = start({ prompt: '', input, output, terminal: false, useGlobal: false, breakEvalOnSigint: false, ignoreUndefined: false });
  installScope(server.context);
}

function closeServer() {
  try { server?.close(); } catch { /* ignore */ }
  try { input?.destroy(); output?.destroy(); } catch { /* ignore */ }
  server = null; input = null; output = null;
}

function evaluateCell(id, code) {
  const started = Date.now();
  let javascript;
  try { javascript = stripTypeScriptTypes(String(code ?? ''), { mode: 'strip' }); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = /return statement/i.test(message) ? ' `return` is only allowed inside a function. Leave the value as the last expression, or wrap it: `(() => { return value })()`.' : '';
    ipcSend({ type: 'result', id, result: { ok: false, output: '', error: 'TypeScript strip failed: ' + message + hint, durationMs: Date.now() - started } });
    return;
  }
  const before = captured.length;
  const active = server;
  if (active === null) { ipcSend({ type: 'result', id, result: { ok: false, output: '', error: 'REPL is closed', durationMs: 0 } }); return; }
  try {
    let settled = false;
    let poll = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (poll !== null) clearInterval(poll);
      let stdout = captured.slice(before);
      if (truncated || stdout.length > maxOutputChars) stdout = stdout.slice(0, maxOutputChars) + '\n... (output truncated)';
      captured = ''; truncated = false;
      ipcSend({ type: 'result', id, result: { durationMs: Date.now() - started, ...result, output: stdout } });
    };
    poll = setInterval(() => {
      const text = captured.slice(before);
      const match = text.match(/(?:^|\n)(Uncaught[^\n]*)\n/);
      if (!match || match[1] === undefined) return;
      let message = match[1];
      if (/^Uncaught:?$/.test(message)) {
        const detail = text.slice((match.index ?? 0) + match[0].length).match(/^([^\n]+)\n/);
        if (detail?.[1] === undefined) return;
        message += ' ' + detail[1];
      }
      finish({ ok: false, error: message });
    }, 25);
    active.eval(javascript + '\n', active.context, 'repl', (error, value) => {
      if (error !== null) finish({ ok: false, error: String(error.stack ?? error.message ?? error) });
      else finish({ ok: true, value: jsonSafe(value) });
    });
  } catch (error) {
    ipcSend({ type: 'result', id, result: { ok: false, output: captured.slice(before), error: String(error?.stack ?? error?.message ?? error), durationMs: Date.now() - started } });
  }
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'init') {
    bindingsSpec = message.bindings && typeof message.bindings === 'object' ? message.bindings : { values: {}, functions: [] };
    maxOutputChars = Number.isFinite(message.maxOutputChars) && message.maxOutputChars > 0 ? Math.trunc(message.maxOutputChars) : 64000;
    closeServer();
    createServer();
    ipcSend({ type: 'ready' });
  } else if (message.type === 'eval') {
    evaluateCell(message.id, message.code);
  } else if (message.type === 'callResult') {
    const pending = pendingCalls.get(message.requestId);
    if (!pending) return;
    pendingCalls.delete(message.requestId);
    if (message.ok === true) pending.resolve(message.value);
    else pending.reject(new Error(String(message.error || 'capability call failed')));
  } else if (message.type === 'reset') {
    closeServer(); createServer(); ipcSend({ type: 'resetDone', id: message.id });
  }
});
process.on('disconnect', () => process.exit(0));
// Silence accidental direct writes from host code paths; untrusted output is captured via REPL.
process.on('uncaughtException', (error) => ipcSend({ type: 'fatal', error: String(error?.stack ?? error) }));
