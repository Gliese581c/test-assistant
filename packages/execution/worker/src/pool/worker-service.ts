/**
 * Worker RPC service: session pool plus one isolated browser, helper set and persistent REPL
 * per active session. The service validates wire-level parameters and returns JSON-safe data.
 */
import { randomInt } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { diagnoseChrome, SharedBrowser, SharedBrowserUnavailableError, type DomainPolicy, type TsBrowserSession } from '../../../browser-core/src/index.ts';
import { createSessionKernel } from '../kernel/session-kernel.ts';
import { CellRepl } from '../repl/cell-repl.ts';
import { browserBindings, createBrowserHelpers, type BrowserActionRecord, type BrowserHelpers } from '../repl/browser-helpers.ts';
import { DwellSampler, parseDwellPolicy, parseDwellSeed, type DwellPolicy } from '../repl/dwell.ts';
import { BrowserPool, PoolClosedError, type AsyncClosable, type PooledSession } from './browser-pool.ts';
import { RpcError, WORKER_PROTOCOL_VERSION, isRecord } from './protocol.ts';

export interface WorkerServiceOptions {
  /** Maximum concurrent browser sessions; defaults to the pool default (2). */
  maxSessions?: number;
  /** Base directory for per-session artifact subdirectories. */
  baseArtifactDir?: string;
  /** Run Chrome headless (default true). Set false for visible demo runs. */
  headless?: boolean;
  /** Structured browser action sink; the process entry streams these as notifications. */
  onAction?: (event: WorkerActionEvent) => void;
}

export type DwellView = DwellPolicy & { seed: number };

export interface WorkerActionEvent extends BrowserActionRecord {
  sessionId: string;
  userId?: string;
  role?: string;
}

export interface SessionView {
  sessionId: string;
  createdAt: string;
  url?: string;
  userId?: string;
  role?: string;
  parked?: boolean;
}

export interface PoolView {
  maxSessions: number;
  active: number;
  waiting: number;
  sessions: SessionView[];
}

export interface PingResult {
  protocolVersion: typeof WORKER_PROTOCOL_VERSION;
  pid: number;
  pool: PoolView;
}

export interface SessionOpenResult {
  sessionId: string;
  headless: boolean;
  artifactDir: string;
  userId?: string;
  role?: string;
  dwell?: DwellView;
}

interface SessionOpenContext {
  policy: DomainPolicy;
  userId?: string;
  role?: string;
  dwellPolicy?: DwellPolicy;
  dwellSeed?: number;
}

interface AtomicRunResult { ok: boolean; error?: string }

interface WorkerResource extends AsyncClosable {
  browser: TsBrowserSession;
  repl: CellRepl;
  artifactDir: string;
  runAtomic: (payload: unknown) => Promise<AtomicRunResult>;
  /** Release the page renderer and REPL process while keeping the logged-in BrowserContext. */
  park: () => Promise<void>;
  /** Recreate the page target in the kept BrowserContext when the next command arrives. */
  unpark: () => Promise<void>;
  userId?: string;
  role?: string;
  dwell?: DwellView;
}

interface SessionRecord {
  pooled: PooledSession<WorkerResource>;
  resource: WorkerResource;
  userId?: string;
  role?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readSessionId(params: Record<string, unknown>): string {
  const value = params['sessionId'];
  if (typeof value !== 'string' || value.length === 0) {
    throw new RpcError('INVALID_PARAMS', 'sessionId must be a non-empty string');
  }
  return value;
}

function readDomains(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new RpcError('INVALID_PARAMS', field + ' must be an array of strings');
  const domains: string[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== 'string') throw new RpcError('INVALID_PARAMS', field + ' must be an array of strings');
    domains.push(item);
  }
  return domains;
}

function readOptionalString(params: Record<string, unknown>, field: string, maxLength: number): string | undefined {
  const value = params[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    throw new RpcError('INVALID_PARAMS', field + ' must be a non-empty string of at most ' + String(maxLength) + ' characters');
  }
  return value;
}

function readPolicy(params: Record<string, unknown>): DomainPolicy {
  const raw = params['policy'];
  if (raw === undefined) return {};
  if (!isRecord(raw)) throw new RpcError('INVALID_PARAMS', 'policy must be an object');
  const policy: DomainPolicy = {};
  const allowedDomains = readDomains(raw['allowedDomains'], 'policy.allowedDomains');
  if (allowedDomains !== undefined) policy.allowedDomains = allowedDomains;
  const prohibitedDomains = readDomains(raw['prohibitedDomains'], 'policy.prohibitedDomains');
  if (prohibitedDomains !== undefined) policy.prohibitedDomains = prohibitedDomains;
  return policy;
}

export class WorkerService {
  private readonly pool: BrowserPool<WorkerResource, SessionOpenContext>;
  private readonly baseArtifactDir: string;
  private readonly headless: boolean;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly sessionUrls = new Map<string, string>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly closedSessions = new Set<string>();
  private readonly pendingUsers = new Set<string>();
  private readonly onAction: WorkerServiceOptions['onAction'];
  private sharedBrowser: SharedBrowser | null = null;
  private sharedBrowserOpening: Promise<SharedBrowser> | null = null;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: WorkerServiceOptions = {}) {
    this.baseArtifactDir = options.baseArtifactDir ?? join(process.cwd(), '.test-assistant', 'artifacts');
    this.headless = options.headless !== false;
    this.onAction = options.onAction;
    this.pool = new BrowserPool<WorkerResource, SessionOpenContext>({
      ...(options.maxSessions === undefined ? {} : { maxSessions: options.maxSessions }),
      opener: (sessionId, context) => this.openResource(sessionId, context ?? { policy: {} }),
    });
  }

  ping(): PingResult {
    return { protocolVersion: WORKER_PROTOCOL_VERSION, pid: process.pid, pool: this.poolStatus() };
  }

  browserDiagnosis(): ReturnType<typeof diagnoseChrome> {
    return diagnoseChrome(undefined, { headless: this.headless });
  }

  /** Change the live concurrency limit; active sessions are never closed by lowering it. */
  setMaxSessions(params: Record<string, unknown>): PoolView {
    const value = params['maxSessions'];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 64) {
      throw new RpcError('INVALID_PARAMS', 'maxSessions must be an integer between 1 and 64');
    }
    try {
      this.pool.setMaxSessions(value);
    } catch (error) {
      if (error instanceof PoolClosedError) throw new RpcError('POOL_CLOSED', error.message);
      throw new RpcError('INVALID_PARAMS', errorMessage(error));
    }
    return this.poolStatus();
  }

  poolStatus(): PoolView {
    const status = this.pool.status();
    return {
      maxSessions: status.maxSessions,
      active: status.active,
      waiting: status.waiting,
      sessions: status.sessions.map((session) => {
        const record = this.sessions.get(session.sessionId);
        const view: SessionView = { sessionId: session.sessionId, createdAt: session.createdAt };
        const url = this.sessionUrls.get(session.sessionId);
        if (url !== undefined) view.url = url;
        if (record?.userId !== undefined) view.userId = record.userId;
        if (record?.role !== undefined) view.role = record.role;
        if (record?.resource.browser.parked === true) view.parked = true;
        return view;
      }),
    };
  }

  /** Open one real headless Chrome session for the granted slot. */
  async openSession(params: Record<string, unknown>): Promise<SessionOpenResult> {
    const policy = readPolicy(params);
    const userId = readOptionalString(params, 'userId', 256);
    const role = readOptionalString(params, 'role', 256);
    let dwellPolicy: DwellPolicy | undefined;
    try {
      dwellPolicy = parseDwellPolicy(params['dwell']);
    } catch (error) {
      throw new RpcError('INVALID_PARAMS', error instanceof Error ? error.message : String(error));
    }
    let dwellSeed: number | undefined;
    try {
      dwellSeed = parseDwellSeed(params['dwellSeed']);
    } catch (error) {
      throw new RpcError('INVALID_PARAMS', error instanceof Error ? error.message : String(error));
    }
    if (userId !== undefined) {
      const inUse = this.pendingUsers.has(userId) || [...this.sessions.values()].some((record) => record.userId === userId);
      if (inUse) throw new RpcError('USER_ALREADY_OPEN', 'User already has an open browser session: ' + userId);
      this.pendingUsers.add(userId);
    }
    let pooled: PooledSession<WorkerResource>;
    try {
      pooled = await this.pool.open({ policy, ...(userId === undefined ? {} : { userId }), ...(role === undefined ? {} : { role }), ...(dwellPolicy === undefined ? {} : { dwellPolicy }), ...(dwellSeed === undefined ? {} : { dwellSeed }) });
    } catch (error) {
      if (userId !== undefined) this.pendingUsers.delete(userId);
      if (error instanceof PoolClosedError) throw new RpcError('POOL_CLOSED', error.message);
      throw error;
    }
    if (userId !== undefined) this.pendingUsers.delete(userId);
    if (this.shuttingDown) {
      await pooled.close();
      throw new RpcError('POOL_CLOSED', 'Browser pool has been shut down');
    }
    const resource = pooled.value;
    this.sessions.set(pooled.sessionId, { pooled, resource, ...(userId === undefined ? {} : { userId }), ...(role === undefined ? {} : { role }) });
    return {
      sessionId: pooled.sessionId,
      headless: this.headless,
      artifactDir: resource.artifactDir,
      ...(userId === undefined ? {} : { userId }),
      ...(role === undefined ? {} : { role }),
      ...(resource.dwell === undefined ? {} : { dwell: resource.dwell }),
    };
  }

  /** Execute one cell in the session REPL and return CellResult unchanged. */
  async evalInSession(params: Record<string, unknown>): Promise<unknown> {
    const sessionId = readSessionId(params);
    const code = params['code'];
    if (typeof code !== 'string') throw new RpcError('INVALID_PARAMS', 'code must be a string');
    const rawReset = params['reset'];
    if (rawReset !== undefined && typeof rawReset !== 'boolean') {
      throw new RpcError('INVALID_PARAMS', 'reset must be a boolean');
    }
    const record = this.requireSession(sessionId);
    await record.resource.unpark();
    return await record.resource.repl.execute(code, rawReset === true ? { reset: true } : {});
  }

  /** Execute one atomic browser action on an open session; failures are returned, not thrown. */
  async runAtomicAction(params: Record<string, unknown>): Promise<AtomicRunResult> {
    const sessionId = readSessionId(params);
    const record = this.requireSession(sessionId);
    await record.resource.unpark();
    return await record.resource.runAtomic(params['action']);
  }

  /** Release the idle page renderer and REPL process while keeping the session's logged-in BrowserContext. */
  async parkSession(params: Record<string, unknown>): Promise<{ parked: true }> {
    const sessionId = readSessionId(params);
    const record = this.requireSession(sessionId);
    await record.resource.park();
    return { parked: true };
  }

  /** Cancel the running or next awaited cell of a session. */
  cancelInSession(params: Record<string, unknown>): { cancelled: true } {
    const sessionId = readSessionId(params);
    const rawReason = params['reason'];
    if (rawReason !== undefined && typeof rawReason !== 'string') {
      throw new RpcError('INVALID_PARAMS', 'reason must be a string');
    }
    const record = this.requireSession(sessionId);
    const reason = typeof rawReason === 'string' && rawReason.length > 0 ? rawReason : undefined;
    record.resource.repl.cancel(reason);
    return { cancelled: true };
  }

  /** Close REPL and browser and release the slot; closing an already closed session is a no-op. */
  async closeSession(params: Record<string, unknown>): Promise<{ closed: true }> {
    const sessionId = readSessionId(params);
    const pending = this.closingSessions.get(sessionId);
    if (pending !== undefined) {
      await pending;
      return { closed: true };
    }
    const record = this.sessions.get(sessionId);
    if (record === undefined) {
      if (this.closedSessions.has(sessionId)) return { closed: true };
      throw new RpcError('SESSION_NOT_FOUND', 'Session not found: ' + sessionId);
    }
    this.sessions.delete(sessionId);
    this.sessionUrls.delete(sessionId);
    const closing = record.pooled.close();
    this.closingSessions.set(sessionId, closing);
    try {
      await closing;
    } finally {
      this.closingSessions.delete(sessionId);
      this.closedSessions.add(sessionId);
    }
    return { closed: true };
  }

  /** Close every session and reject queued opens; idempotent. */
  async shutdown(): Promise<{ stopped: true }> {
    if (this.shutdownPromise === null) {
      this.shuttingDown = true;
      for (const sessionId of this.sessions.keys()) this.closedSessions.add(sessionId);
      this.shutdownPromise = (async () => {
        try {
          await this.pool.shutdown();
          const host = this.sharedBrowser;
          this.sharedBrowser = null;
          if (host !== null) await host.close();
        } finally {
          this.sessions.clear();
          this.sessionUrls.clear();
        }
      })();
    }
    await this.shutdownPromise;
    return { stopped: true };
  }

  async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'ping':
        return this.ping();
      case 'diagnostics.browser':
        return this.browserDiagnosis();
      case 'pool.status':
        return this.poolStatus();
      case 'pool.setMaxSessions':
        return this.setMaxSessions(params);
      case 'action.run':
        return await this.runAtomicAction(params);
      case 'session.open':
        return await this.openSession(params);
      case 'repl.eval':
        return await this.evalInSession(params);
      case 'repl.cancel':
        return this.cancelInSession(params);
      case 'session.park':
        return await this.parkSession(params);
      case 'session.close':
        return await this.closeSession(params);
      case 'shutdown':
        return await this.shutdown();
      default:
        throw new RpcError('METHOD_NOT_FOUND', 'Unknown method: ' + method);
    }
  }

  private requireSession(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (record === undefined) throw new RpcError('SESSION_NOT_FOUND', 'Session not found: ' + sessionId);
    return record;
  }

  private async openResource(sessionId: string, context: SessionOpenContext): Promise<WorkerResource> {
    const artifactDir = join(this.baseArtifactDir, sessionId);
    const browser = await this.openSharedSession(context.policy);
    try {
      mkdirSync(artifactDir, { recursive: true });
      const kernel = createSessionKernel(browser);
      const sampler = context.dwellPolicy === undefined
        ? undefined
        : new DwellSampler(context.dwellPolicy, context.dwellSeed ?? randomInt(0, 0x1_0000_0000));
      const dwell = sampler === undefined ? undefined : { ...sampler.policy, seed: sampler.seed };
      const onAction = this.onAction;
      let captureSink: BrowserActionRecord[] | null = null;
      const helpers = createBrowserHelpers({
        kernel,
        artifactDir,
        captureAtoms: true,
        ...(sampler === undefined ? {} : { dwell: sampler }),
        onAction: (record: BrowserActionRecord) => {
          if (captureSink !== null) captureSink.push(record);
          if (onAction !== undefined) onAction({
            sessionId,
            ...(context.userId === undefined ? {} : { userId: context.userId }),
            ...(context.role === undefined ? {} : { role: context.role }),
            ...record,
          });
        },
      });
      const tracked: BrowserHelpers = {
        ...helpers,
        goto: async (url, timeoutMs) => {
          const location = await helpers.goto(url, timeoutMs);
          this.sessionUrls.set(sessionId, location.url);
          return location;
        },
      };
      const runAtomic = async (payload: unknown): Promise<AtomicRunResult> => {
        if (!isRecord(payload) || typeof payload['type'] !== 'string') return { ok: false, error: 'invalid atomic action' };
        const type = payload['type'];
        const textArg = (key: string): string => {
          const value = payload[key];
          if (typeof value !== 'string') throw new Error('missing atomic argument: ' + key);
          return value;
        };
        const numberArg = (key: string): number | undefined => {
          const value = payload[key];
          return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
        };
        if (type !== 'goto' && type !== 'sleep' && typeof payload['pageUrl'] === 'string' && payload['pageUrl'] !== '') {
          let current = '';
          try { current = String(await kernel.evaluate('location.href')); } catch { current = ''; }
          if (current !== payload['pageUrl']) {
            try {
              await kernel.navigate(payload['pageUrl'], 30000);
              this.sessionUrls.set(sessionId, payload['pageUrl']);
              const readyDeadline = Date.now() + 3000;
              while (Date.now() < readyDeadline) {
                await new Promise((resolve) => setTimeout(resolve, 120));
                try {
                  const length = Number(await kernel.evaluate('document.body ? document.body.innerText.trim().length : 0'));
                  if (Number.isFinite(length) && length > 0) break;
                } catch { /* page may still be navigating; retry until deadline */ }
              }
              await new Promise((resolve) => setTimeout(resolve, 200));
            } catch (error) {
              return { ok: false, error: '恢复原子动作页面失败：' + errorMessage(error) };
            }
          }
        }
        const captured: BrowserActionRecord[] = [];
        captureSink = captured;
        try {
          switch (type) {
            case 'goto': {
              const location = await tracked.goto(textArg('url'), numberArg('timeoutMs'));
              this.sessionUrls.set(sessionId, location.url);
              break;
            }
            case 'evaluate': await tracked.evaluate(textArg('expression'), payload['awaitPromise'] === true); break;
            case 'title': await tracked.title(); break;
            case 'url': await tracked.url(); break;
            case 'text': await tracked.text(textArg('selector')); break;
            case 'click': await tracked.click(textArg('selector')); break;
            case 'clickText': await tracked.clickText(textArg('text'), { exact: payload['exact'] !== false }); break;
            case 'hover': await tracked.hover(textArg('selector')); break;
            case 'dblclick': await tracked.dblclick(textArg('selector')); break;
            case 'press': {
              const selector = typeof payload['selector'] === 'string' ? payload['selector'] : undefined;
              await tracked.press(textArg('key'), selector);
              break;
            }
            case 'select': await tracked.select(textArg('selector'), textArg('valueOrLabel')); break;
            case 'fill': await tracked.fill(textArg('selector'), textArg('value')); break;
            case 'waitFor': await tracked.waitFor(textArg('condition'), numberArg('timeoutMs'), numberArg('intervalMs')); break;
            case 'waitForSelector': await tracked.waitForSelector(textArg('selector'), numberArg('timeoutMs'), numberArg('intervalMs')); break;
            case 'screenshot': await tracked.screenshot({ fullPage: payload['fullPage'] === true }); break;
            case 'ax': {
              const options = isRecord(payload['options']) ? payload['options'] as Parameters<BrowserHelpers['ax']>[0] : undefined;
              await tracked.ax(options);
              break;
            }
            case 'observe': {
              const options = isRecord(payload['options']) ? payload['options'] as Parameters<BrowserHelpers['observe']>[0] : undefined;
              await tracked.observe(options);
              break;
            }
            case 'sleep': await tracked.sleep(numberArg('ms') ?? 0); break;
            default: return { ok: false, error: 'unsupported atomic action: ' + type };
          }
        } catch (error) {
          const failed = [...captured].reverse().find((record) => record.action === type);
          return { ok: false, error: String(failed?.detail?.['error'] ?? errorMessage(error)) };
        } finally {
          captureSink = null;
        }
        const main = captured.find((record) => record.action === type);
        if (main === undefined) return { ok: false, error: '原子动作没有产生日志' };
        if (!main.ok) return { ok: false, error: String(main.detail?.['error'] ?? '动作返回失败') };
        return { ok: true };
      };
      const repl = new CellRepl({ bindings: browserBindings(tracked), timeoutMs: 120000 });
      let resumeUrl = '';
      const park = async (): Promise<void> => {
        if (browser.parked) return;
        try {
          const current = await browser.evaluate<unknown>('location.href');
          if (typeof current === 'string' && current !== '' && current !== 'about:blank') resumeUrl = current;
        } catch { /* keep the last known URL */ }
        repl.park();
        await browser.park();
      };
      const unpark = async (): Promise<void> => {
        if (!browser.parked) return;
        await browser.resume(resumeUrl === '' ? undefined : resumeUrl);
      };
      const resource: WorkerResource = {
        browser,
        repl,
        artifactDir,
        runAtomic,
        park,
        unpark,
        ...(context.userId === undefined ? {} : { userId: context.userId }),
        ...(context.role === undefined ? {} : { role: context.role }),
        ...(dwell === undefined ? {} : { dwell }),
        close: async () => {
          try {
            await repl.close();
          } finally {
            await browser.close();
          }
        },
      };
      return resource;
    } catch (error) {
      try {
        await browser.close();
      } catch (closeError) {
        throw new AggregateError(
          [error, closeError],
          'Failed to initialize browser session: ' + errorMessage(error) + '; cleanup failed: ' + errorMessage(closeError),
        );
      }
      throw error;
    }
  }

  /** Lazily launch one shared Chromium process; sessions are isolated BrowserContexts inside it. */
  private async ensureSharedBrowser(): Promise<SharedBrowser> {
    if (this.shuttingDown) throw new RpcError('POOL_CLOSED', 'Browser pool has been shut down');
    if (this.sharedBrowser !== null && !this.sharedBrowser.closed) return this.sharedBrowser;
    if (this.sharedBrowserOpening !== null) return await this.sharedBrowserOpening;
    const opening = SharedBrowser.open({ headless: this.headless, chromiumSandbox: 'auto' });
    this.sharedBrowserOpening = opening;
    try {
      const host = await opening;
      if (this.shuttingDown) {
        await host.close();
        throw new RpcError('POOL_CLOSED', 'Browser pool has been shut down');
      }
      this.sharedBrowser = host;
      return host;
    } finally {
      if (this.sharedBrowserOpening === opening) this.sharedBrowserOpening = null;
    }
  }

  private async openSharedSession(policy: DomainPolicy): Promise<TsBrowserSession> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const host = await this.ensureSharedBrowser();
      try {
        return await host.newSession(policy);
      } catch (error) {
        if (!(error instanceof SharedBrowserUnavailableError)) throw error;
        if (this.sharedBrowser === host) this.sharedBrowser = null;
      }
    }
    throw new RpcError('INTERNAL_ERROR', 'Shared browser became unavailable while opening a session');
  }
}
