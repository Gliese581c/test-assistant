/**
 * Persistent TypeScript cell runtime for test-assistant.
 *
 * Cells run in a dedicated child process started with Node's permission model and a bounded V8 heap.
 * The parent can terminate the child on cell timeout/cancel, so a synchronous loop cannot wedge the
 * worker event loop. Browser helpers are exposed only through explicit async IPC proxies; host
 * modules, filesystem access, child processes and worker threads are unavailable to cells.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';

export interface CellReplOptions {
  /** Trusted host functions/objects exposed to cells (for example the browser capability). */
  bindings?: Record<string, unknown>;
  /** Per-cell wall-clock timeout. On expiry the isolated runtime is terminated. */
  timeoutMs?: number;
  /** Upper bound for captured stdout returned to the caller. */
  maxOutputChars?: number;
  /** V8 heap limit for the isolated child runtime; defaults to 256 MiB. */
  memoryLimitMb?: number;
  /** Maximum time to wait for the child runtime to initialize; defaults to 10 seconds. */
  startupTimeoutMs?: number;
}

export interface CellResult {
  ok: boolean;
  output: string;
  value?: unknown;
  error?: string;
  durationMs: number;
}

interface ChildCellResult {
  ok?: boolean; output?: string; value?: unknown; error?: string; durationMs?: number;
}

interface CurrentEvaluation { id: number; resolve: (result: ChildCellResult) => void; reject: (error: Error) => void }
interface CallableBinding { owner: unknown; fn: (...args: unknown[]) => unknown }
interface BindingsSpec { values: Record<string, unknown>; functions: string[][] }

function jsonSafe(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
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
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) result[key] = jsonSafe(item, depth + 1, seen);
    return result;
  }
  return String(value);
}

export function printable(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return inspect(value, { depth: 4, colors: false, breakLength: 100, maxArrayLength: 100 });
  } catch {
    return String(value);
  }
}

function pathKey(path: string[]): string { return path.join('\u0000'); }

export class CellRepl {
  private readonly options: CellReplOptions;
  private readonly timeoutMs: number;
  private readonly maxOutputChars: number;
  private readonly memoryLimitMb: number;
  private readonly startupTimeoutMs: number;
  private readonly childPath: string;
  private readonly bindingsSpec: BindingsSpec;
  private readonly callable = new Map<string, CallableBinding>();
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private startupTimer: NodeJS.Timeout | null = null;
  private currentEvaluation: CurrentEvaluation | null = null;
  private requestSeq = 0;
  private stderrTail = '';
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private cancelReason = '';
  private readonly cancelListeners = new Set<() => void>();

  constructor(options: CellReplOptions = {}) {
    this.options = options;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0 ? Number(options.timeoutMs) : 180_000;
    this.maxOutputChars = Number.isFinite(options.maxOutputChars) && (options.maxOutputChars ?? 0) > 0 ? Math.trunc(Number(options.maxOutputChars)) : 64_000;
    this.memoryLimitMb = Number.isFinite(options.memoryLimitMb) && (options.memoryLimitMb ?? 0) >= 32 ? Math.trunc(Number(options.memoryLimitMb)) : 256;
    this.startupTimeoutMs = Number.isFinite(options.startupTimeoutMs) && (options.startupTimeoutMs ?? 0) > 0 ? Number(options.startupTimeoutMs) : 10_000;
    this.childPath = fileURLToPath(new URL('./cell-repl-child.mjs', import.meta.url));
    this.bindingsSpec = this.describeBindings(options.bindings ?? {});
  }

  /** Terminate the current cell on timeout/cancel; the next non-cancelled cell starts a fresh runtime. */
  cancel(reason = 'REPL cancelled'): void {
    this.cancelReason = reason;
    for (const listener of [...this.cancelListeners]) listener();
    this.cancelListeners.clear();
  }

  private describeBindings(bindings: Record<string, unknown>): BindingsSpec {
    const values: Record<string, unknown> = {};
    const functions: string[][] = [];
    for (const [key, value] of Object.entries(bindings)) {
      if (typeof value === 'function') {
        functions.push([key]);
        this.callable.set(pathKey([key]), { owner: bindings, fn: value as (...args: unknown[]) => unknown });
        continue;
      }
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const methods = Object.entries(value).filter((entry): entry is [string, (...args: unknown[]) => unknown] => typeof entry[1] === 'function');
        if (methods.length > 0) {
          for (const [method, fn] of methods) {
            functions.push([key, method]);
            this.callable.set(pathKey([key, method]), { owner: value, fn });
          }
          continue;
        }
      }
      values[key] = jsonSafe(value);
    }
    return { values, functions };
  }

  private sendToChild(message: unknown): boolean {
    const child = this.child;
    if (child === null || !child.connected) return false;
    try {
      child.send(message as never, (error: Error | null) => { if (error) this.failRuntime(child, error.message); });
      return true;
    } catch (error) {
      this.failRuntime(child, error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private failRuntime(child: ChildProcess, message: string): void {
    if (this.child === child) this.killChild(message);
  }

  private spawnChild(): void {
    const args = [
      '--permission',
      '--allow-fs-read=' + this.childPath,
      '--disable-warning=ExperimentalWarning',
      '--max-old-space-size=' + String(this.memoryLimitMb),
      this.childPath,
    ];
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'LD_LIBRARY_PATH']) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env, windowsHide: true });
    this.child = child;
    this.stderrTail = '';
    this.ready = new Promise<void>((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.startupTimer = setTimeout(() => {
      this.killChild('isolated REPL runtime did not initialize within ' + String(this.startupTimeoutMs) + 'ms');
    }, this.startupTimeoutMs);
    this.startupTimer.unref?.();
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });
    child.on('message', (message: unknown) => this.handleMessage(child, message));
    child.on('error', (error: Error) => this.handleExit(child, null, null, error));
    child.on('exit', (code, signal) => this.handleExit(child, code, signal));
    if (!this.sendToChild({ type: 'init', bindings: this.bindingsSpec, maxOutputChars: this.maxOutputChars })) {
      this.killChild('failed to initialize isolated REPL runtime');
    }
  }

  private async ensureChild(): Promise<void> {
    if (this.child !== null && this.child.exitCode === null && !this.child.killed) {
      if (this.ready !== null) await this.ready;
      return;
    }
    this.spawnChild();
    if (this.ready !== null) await this.ready;
  }

  private killChild(reason?: string): void {
    if (this.startupTimer !== null) { clearTimeout(this.startupTimer); this.startupTimer = null; }
    const child = this.child;
    this.child = null;
    this.ready = null;
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    const evaluation = this.currentEvaluation;
    this.currentEvaluation = null;
    const message = reason || 'isolated REPL runtime terminated';
    if (reject !== null) reject(new Error(message));
    if (evaluation !== null) evaluation.reject(new Error(message));
    if (child !== null) {
      try { child.kill(); } catch { /* already exited */ }
    }
  }

  private handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    if (this.child !== child) return;
    this.child = null;
    if (this.startupTimer !== null) { clearTimeout(this.startupTimer); this.startupTimer = null; }
    const detail = error?.message || ('code=' + String(code) + (signal === null ? '' : ', signal=' + signal)) + (this.stderrTail ? ': ' + this.stderrTail.slice(-600) : '');
    this.ready = null;
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    const evaluation = this.currentEvaluation;
    this.currentEvaluation = null;
    const failure = new Error('isolated REPL runtime exited (' + detail + ')');
    if (reject !== null) reject(failure);
    if (evaluation !== null) evaluation.reject(failure);
  }

  private handleMessage(child: ChildProcess, raw: unknown): void {
    if (this.child !== child || raw === null || typeof raw !== 'object') return;
    const message = raw as Record<string, unknown>;
    if (message.type === 'ready') {
      if (this.startupTimer !== null) { clearTimeout(this.startupTimer); this.startupTimer = null; }
      const resolve = this.readyResolve;
      this.readyResolve = null;
      this.readyReject = null;
      resolve?.();
    } else if (message.type === 'result') {
      const evaluation = this.currentEvaluation;
      if (evaluation === null || evaluation.id !== message.id) return;
      this.currentEvaluation = null;
      evaluation.resolve((message.result ?? {}) as ChildCellResult);
    } else if (message.type === 'call') {
      this.handleBindingCall(child, message);
    } else if (message.type === 'fatal') {
      this.failRuntime(child, 'isolated REPL runtime fatal error: ' + String(message.error ?? 'unknown'));
    }
  }

  private handleBindingCall(child: ChildProcess, message: Record<string, unknown>): void {
    const requestId = message.requestId;
    const path = Array.isArray(message.path) && message.path.every((item) => typeof item === 'string') ? message.path as string[] : null;
    const args = Array.isArray(message.args) ? message.args as unknown[] : null;
    if (typeof requestId !== 'number' || path === null || args === null) return;
    const binding = this.callable.get(pathKey(path));
    if (binding === undefined) {
      if (this.child === child) this.sendToChild({ type: 'callResult', requestId, ok: false, error: 'capability is not exposed' });
      return;
    }
    Promise.resolve().then(() => binding.fn.apply(binding.owner, args)).then((value) => {
      if (this.child === child) this.sendToChild({ type: 'callResult', requestId, ok: true, value: jsonSafe(value) });
    }, (error: unknown) => {
      if (this.child === child) this.sendToChild({ type: 'callResult', requestId, ok: false, error: error instanceof Error ? error.message : String(error) });
    });
  }

  /** Run one cell; cells are serialized because a REPL has a single lexical context. */
  execute(code: string, options: { reset?: boolean } = {}): Promise<CellResult> {
    const run = this.queue.then(() => this.runCell(code, options), () => this.runCell(code, options));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private normalizeResult(result: ChildCellResult, fallbackDuration: number): CellResult {
    let output = typeof result.output === 'string' ? result.output : '';
    if (output.length > this.maxOutputChars) output = output.slice(0, this.maxOutputChars) + '\n... (output truncated)';
    const durationMs = typeof result.durationMs === 'number' && Number.isFinite(result.durationMs) ? result.durationMs : fallbackDuration;
    if (result.ok === true) return { ok: true, output, ...(result.value === undefined ? {} : { value: result.value }), durationMs };
    return { ok: false, output, error: typeof result.error === 'string' ? result.error : 'REPL cell failed', durationMs };
  }

  private async runCell(code: string, options: { reset?: boolean }): Promise<CellResult> {
    const started = Date.now();
    if (this.closed) return { ok: false, output: '', error: 'REPL is closed', durationMs: 0 };
    if (options.reset === true) { this.killChild(); this.cancelReason = ''; }
    if (this.cancelReason !== '') return { ok: false, output: '', error: this.cancelReason, durationMs: 0 };
    try {
      await this.ensureChild();
    } catch (error) {
      return { ok: false, output: '', error: String(error instanceof Error ? error.message : error), durationMs: Date.now() - started };
    }
    if (this.cancelReason !== '') { this.killChild(this.cancelReason); return { ok: false, output: '', error: this.cancelReason, durationMs: Date.now() - started }; }
    if (this.child === null) return { ok: false, output: '', error: 'isolated REPL runtime unavailable', durationMs: Date.now() - started };
    const id = ++this.requestSeq;
    const evaluation = new Promise<ChildCellResult>((resolve, reject) => {
      this.currentEvaluation = { id, resolve, reject };
      if (!this.sendToChild({ type: 'eval', id, code: String(code ?? '') })) {
        this.killChild('failed to send cell to isolated REPL runtime');
      }
    });
    let cancelListener: (() => void) | null = null;
    const cancelled = new Promise<never>((_, reject) => {
      cancelListener = () => { this.killChild(this.cancelReason || 'REPL cancelled'); reject(new Error(this.cancelReason || 'REPL cancelled')); };
      this.cancelListeners.add(cancelListener);
    });
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        this.killChild('REPL cell timed out after ' + String(this.timeoutMs) + 'ms; isolated runtime was terminated');
        reject(new Error('REPL cell timed out after ' + String(this.timeoutMs) + 'ms; isolated runtime was terminated'));
      }, this.timeoutMs);
      timeoutHandle.unref?.();
    });
    try {
      const result = await Promise.race([evaluation, cancelled, timedOut]);
      return this.normalizeResult(result, Date.now() - started);
    } catch (error) {
      return { ok: false, output: '', error: String(error instanceof Error ? error.message : error), durationMs: Date.now() - started };
    } finally {
      if (cancelListener !== null) this.cancelListeners.delete(cancelListener);
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }

  /** Release the isolated runtime process while keeping this REPL reusable; the next execute() starts a fresh runtime. */
  park(): void {
    if (this.closed) return;
    this.killChild('REPL runtime parked');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.cancel('REPL closed');
    this.closed = true;
    this.killChild('REPL closed');
  }
}
