/**
 * Browser session over flattened CDP, adapted from brower-use/src/browser/session.ts.
 * Owns one page target: launch/attach, policy-guarded navigation and Fetch-level request blocking, page evaluation and screenshots.
 */
import { CdpConnection } from '../cdp/connection.ts';
import { launchBrowser, type LaunchOptions, type LaunchedBrowser } from './launcher.ts';
import { assertUrlAllowed, isUrlAllowed, type DomainPolicy } from '../policy/domain.ts';

export interface SessionOptions extends LaunchOptions {
  policy?: DomainPolicy;
}

export interface SessionLocation {
  url: string;
  title: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const LOCAL_REQUEST_SCHEME = /^(?:data|blob|about):/i;
const NAVIGATION_STATE_TIMEOUT_MS = 5000;
const NAVIGATION_STATE_EXPRESSION = '({ url: String(location.href || ""), title: String(document.title || ""), readyState: String(document.readyState || "") })';

function hasDomainPolicy(policy: DomainPolicy): boolean {
  const allowed = Array.isArray(policy.allowedDomains) ? policy.allowedDomains.filter(Boolean) : [];
  const prohibited = Array.isArray(policy.prohibitedDomains) ? policy.prohibitedDomains.filter(Boolean) : [];
  return allowed.length > 0 || prohibited.length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLoadEventTimeout(error: unknown): boolean {
  return error instanceof Error && error.message === 'Page.loadEventFired: timeout';
}

function isAboutBlankUrl(value: string): boolean {
  return /^about:blank(?:[?#].*)?$/i.test(value.trim());
}

/** A stale Fetch interception is already gone in Chromium; it is cleanup noise, not a blocked live request. */
export function isStaleInterceptionError(error: unknown): boolean {
  const message = errorMessage(error);
  return message.includes('Invalid InterceptionId') && message.includes('-32602');
}

function attachedBrowser(wsUrl: string): LaunchedBrowser {
  return {
    process: null,
    wsUrl,
    port: 0,
    executable: '',
    sandbox: true,
    userDataDir: '',
    temporaryProfile: false,
    kill: async () => undefined,
  };
}

async function attachPage(connection: CdpConnection): Promise<{ sessionId: string; targetId: string }> {
  await connection.send('Target.setDiscoverTargets', { discover: true });
  let target = await findPageTarget(connection);
  if (target === undefined) {
    const created = await connection.send<Record<string, unknown>>('Target.createTarget', { url: 'about:blank' });
    if (typeof created.targetId !== 'string' || created.targetId === '') throw new Error('Target.createTarget returned no targetId');
    target = { targetId: created.targetId };
  }
  const attached = await connection.send<Record<string, unknown>>('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  if (typeof attached.sessionId !== 'string' || attached.sessionId === '') throw new Error('Target.attachToTarget returned no sessionId');
  const sessionId = attached.sessionId;
  await connection.send('Target.activateTarget', { targetId: target.targetId }).catch(() => undefined);
  await connection.send('Page.enable', {}, sessionId);
  await connection.send('Runtime.enable', {}, sessionId);
  await connection.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
  return { sessionId, targetId: target.targetId };
}

export class TsBrowserSession {
  #browser: LaunchedBrowser;
  #connection: CdpConnection;
  #sessionId: string;
  #targetId: string;
  #ownsBrowser: boolean;
  #policy: DomainPolicy;
  #closeHook: (() => Promise<void>) | null;
  #browserContextId: string | null;
  #parked = false;
  #closed = false;
  #removeFetchListener: (() => void) | null = null;
  #interceptedSessions = new Set<string>();

  private constructor(browser: LaunchedBrowser, connection: CdpConnection, sessionId: string, targetId: string, ownsBrowser: boolean, policy: DomainPolicy, closeHook: (() => Promise<void>) | null = null, browserContextId: string | null = null) {
    this.#browser = browser;
    this.#connection = connection;
    this.#sessionId = sessionId;
    this.#targetId = targetId;
    this.#ownsBrowser = ownsBrowser;
    this.#policy = policy;
    this.#closeHook = closeHook;
    this.#browserContextId = browserContextId;
  }

  static async open(options: SessionOptions = {}): Promise<TsBrowserSession> {
    const { policy: _policy, ...launchOptions } = options;
    const browser = await launchBrowser(launchOptions);
    const connection = await CdpConnection.connect(browser.wsUrl);
    try {
      const attached = await attachPage(connection);
      const session = new TsBrowserSession(browser, connection, attached.sessionId, attached.targetId, true, options.policy ?? {});
      await session.#enablePolicy();
      return session;
    } catch (error) {
      connection.close();
      await browser.kill();
      throw error;
    }
  }

  /** Attach to an existing Chrome via http(s)://host:port or ws:// debugger URL. */
  static async connect(endpoint: string, policy: DomainPolicy = {}): Promise<TsBrowserSession> {
    let wsUrl = endpoint.trim();
    if (/^https?:/i.test(wsUrl)) {
      const base = wsUrl.replace(/\/+$/, '');
      const response = await fetch(base + '/json/version');
      if (!response.ok) throw new Error('CDP endpoint failed: HTTP ' + String(response.status) + ' ' + base);
      const info: unknown = await response.json();
      wsUrl = isRecord(info) && typeof info.webSocketDebuggerUrl === 'string' ? info.webSocketDebuggerUrl : '';
      if (wsUrl === '') throw new Error('CDP endpoint returned no webSocketDebuggerUrl: ' + endpoint);
    }
    const connection = await CdpConnection.connect(wsUrl);
    try {
      const attached = await attachPage(connection);
      const session = new TsBrowserSession(attachedBrowser(wsUrl), connection, attached.sessionId, attached.targetId, false, policy);
      await session.#enablePolicy();
      return session;
    } catch (error) {
      connection.close();
      throw error;
    }
  }

  /** @internal Attach to a page target already created inside a SharedBrowser context. */
  static async _fromSharedTarget(browser: LaunchedBrowser, connection: CdpConnection, targetId: string, policy: DomainPolicy, closeHook: () => Promise<void>, browserContextId: string | null = null): Promise<TsBrowserSession> {
    const attached = await connection.send<Record<string, unknown>>('Target.attachToTarget', { targetId, flatten: true });
    if (typeof attached.sessionId !== 'string' || attached.sessionId === '') throw new Error('Target.attachToTarget returned no sessionId');
    const sessionId = attached.sessionId;
    try {
      await connection.send('Page.enable', {}, sessionId);
      await connection.send('Runtime.enable', {}, sessionId);
      await connection.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
      const session = new TsBrowserSession(browser, connection, sessionId, targetId, false, policy, closeHook, browserContextId);
      await session.#enablePolicy();
      return session;
    } catch (error) {
      try {
        await connection.send('Target.detachFromTarget', { sessionId });
      } catch {
        // The target may already be gone.
      }
      throw error;
    }
  }

  get debugWsUrl(): string { return this.#browser.wsUrl; }
  get targetId(): string { return this.#targetId; }
  get userDataDir(): string { return this.#browser.userDataDir; }
  get pageSessionId(): string { return this.#sessionId; }
  get connection(): CdpConnection { return this.#connection; }
  get ownsBrowser(): boolean { return this.#ownsBrowser; }

  /** True while the page target is closed and only the isolated BrowserContext (cookies/localStorage) is kept. */
  get parked(): boolean { return this.#parked; }

  /** Release the page renderer while keeping this session's BrowserContext for a later resume(). */
  async park(): Promise<void> {
    if (this.#closed) throw new Error('Browser session is closed');
    if (this.#parked) return;
    if (this.#browserContextId === null) throw new Error('Only an isolated shared BrowserContext session can be parked');
    await this.#stopPolicyInterception();
    try { await this.#connection.send('Target.closeTarget', { targetId: this.#targetId }, undefined, 5000); } catch { /* target may already be closed */ }
    try { await this.#connection.send('Target.detachFromTarget', { sessionId: this.#sessionId }, undefined, 2000); } catch { /* detach is best-effort */ }
    this.#targetId = '';
    this.#sessionId = '';
    this.#parked = true;
  }

  /** Recreate a page target in the kept BrowserContext, restore domain policy interception and reload `url` when given. */
  async resume(url?: string): Promise<void> {
    if (this.#closed) throw new Error('Browser session is closed');
    if (!this.#parked) return;
    if (this.#browserContextId === null) throw new Error('Browser session has no kept BrowserContext to resume');
    const created = await this.#connection.send<Record<string, unknown>>('Target.createTarget', { url: 'about:blank', browserContextId: this.#browserContextId });
    if (typeof created.targetId !== 'string' || created.targetId === '') throw new Error('Target.createTarget returned no targetId');
    const targetId = created.targetId;
    try {
      const attached = await this.#connection.send<Record<string, unknown>>('Target.attachToTarget', { targetId, flatten: true });
      if (typeof attached.sessionId !== 'string' || attached.sessionId === '') throw new Error('Target.attachToTarget returned no sessionId');
      this.#targetId = targetId;
      this.#sessionId = attached.sessionId;
      await this.#connection.send('Page.enable', {}, this.#sessionId);
      await this.#connection.send('Runtime.enable', {}, this.#sessionId);
      await this.#connection.send('Page.bringToFront', {}, this.#sessionId).catch(() => undefined);
      await this.#enablePolicy();
      this.#parked = false;
    } catch (error) {
      try { await this.#connection.send('Target.closeTarget', { targetId }, undefined, 2000); } catch { /* closing the fresh target is best-effort */ }
      this.#targetId = '';
      this.#sessionId = '';
      await this.#stopPolicyInterception();
      throw error;
    }
    if (typeof url === 'string' && url !== '' && url !== 'about:blank') {
      try { await this.navigate(url, 30000); } catch { /* keep the blank page; the next navigation can still recover */ }
    }
  }

  /** Attach (flattened) to another page target and make it the current session. */
  async attachTarget(targetId: string): Promise<void> {
    const attached = await this.#connection.send<Record<string, unknown>>('Target.attachToTarget', { targetId, flatten: true });
    if (typeof attached.sessionId !== 'string' || attached.sessionId === '') throw new Error('Target.attachToTarget returned no sessionId');
    const previousSessionId = this.#sessionId;
    const nextSessionId = attached.sessionId;
    try {
      await this.#connection.send('Page.enable', {}, nextSessionId);
      await this.#connection.send('Runtime.enable', {}, nextSessionId);
      if (hasDomainPolicy(this.#policy)) {
        this.#ensureFetchListener();
        await this.#enableFetchOn(nextSessionId);
      }
    } catch (error) {
      try {
        await this.#connection.send('Target.detachFromTarget', { sessionId: nextSessionId });
      } catch {
        // The newly attached session may already be gone.
      }
      throw error;
    }
    this.#sessionId = nextSessionId;
    this.#targetId = targetId;
    if (previousSessionId !== nextSessionId && this.#interceptedSessions.has(previousSessionId)) {
      try {
        await this.#connection.send('Fetch.disable', {}, previousSessionId, 2000);
        this.#interceptedSessions.delete(previousSessionId);
      } catch {
        // Keep answering the previous session's paused requests rather than leave them hanging.
      }
    }
  }

  /** Send one CDP command in this page session for trusted helpers. */
  command<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.#connection.send<T>(method, params, this.#sessionId);
  }

  async navigate(url: string, timeoutMs = 30000): Promise<SessionLocation> {
    assertUrlAllowed(url, this.#policy);
    const [loaded, cancelLoaded] = this.#waitFor('Page.loadEventFired', timeoutMs);
    // Page.navigate can be slower than the load timer (e.g. a stalled response); keep the timer's rejection observed until awaited below.
    void loaded.catch(() => undefined);
    let mainFrameCommitted = false;
    const removeCommitListener = this.#connection.onEvent((method, params, sessionId) => {
      if (sessionId !== this.#sessionId) return;
      if (method === 'Page.navigatedWithinDocument') {
        mainFrameCommitted = true;
        return;
      }
      if (method !== 'Page.frameNavigated') return;
      const frame = isRecord(params.frame) ? params.frame : undefined;
      if (frame === undefined) return;
      if (typeof frame.parentId === 'string' && frame.parentId !== '') return;
      mainFrameCommitted = true;
    });
    try {
      let result: Record<string, unknown> | null = null;
      let navigateRpcTimedOut = false;
      try {
        result = await this.#connection.send<Record<string, unknown>>('Page.navigate', { url }, this.#sessionId, timeoutMs);
      } catch (error) {
        // A stalled response can keep the navigate RPC pending past the same timeout. The command was
        // already sent; let the bounded state probe decide whether a usable document committed.
        if (error instanceof Error && error.message === 'Page.navigate: CDP call timed out') {
          navigateRpcTimedOut = true;
          cancelLoaded();
        } else {
          cancelLoaded();
          throw error;
        }
      }
      if (result !== null && typeof result.errorText === 'string' && result.errorText !== '') {
        cancelLoaded();
        throw new Error('navigation failed: ' + result.errorText);
      }
      let loadTimedOut = navigateRpcTimedOut;
      if (!loadTimedOut) {
        try {
          await loaded;
        } catch (error) {
          if (!isLoadEventTimeout(error)) {
            cancelLoaded();
            throw error;
          }
          loadTimedOut = true;
        }
      }
      if (!loadTimedOut) {
        return { url: String(await this.evaluate('location.href')), title: String(await this.evaluate('document.title')) };
      }
      // Slow subresources (or a busy main thread) can delay loadEventFired indefinitely even after the
      // document is usable. Probe the committed document once with a short, bounded CDP call.
      const snapshot = await this.#readinessSnapshot(NAVIGATION_STATE_TIMEOUT_MS);
      const requestedBlank = isAboutBlankUrl(url);
      const snapshotBlank = isAboutBlankUrl(snapshot.url);
      const committed = mainFrameCommitted || (requestedBlank && snapshotBlank);
      const usableDocument = requestedBlank || !snapshotBlank;
      const ready = snapshot.readyState === 'interactive' || snapshot.readyState === 'complete';
      if (!committed || !usableDocument || !ready) {
        throw new Error('Page.readyState: navigation not ready (loadEventFired=timeout, committed=' + String(committed) + ', readyState=' + snapshot.readyState + ')');
      }
      return { url: snapshot.url, title: snapshot.title };
    } finally {
      removeCommitListener();
    }
  }

  async #readinessSnapshot(timeoutMs: number): Promise<{ url: string; title: string; readyState: string }> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.#connection.send<Record<string, unknown>>('Runtime.evaluate', {
        expression: NAVIGATION_STATE_EXPRESSION,
        returnByValue: true,
      }, this.#sessionId, timeoutMs);
    } catch (error) {
      throw new Error('Page.readyState: snapshot unavailable (' + errorMessage(error) + ')');
    }
    const remote = isRecord(raw.result) ? raw.result : undefined;
    const value = remote !== undefined && isRecord(remote.value) ? remote.value : undefined;
    if (isRecord(raw.exceptionDetails) || value === undefined || typeof value['url'] !== 'string' || typeof value['readyState'] !== 'string') {
      throw new Error('Page.readyState: snapshot unavailable (Runtime.evaluate returned no usable document state)');
    }
    return {
      url: value['url'],
      title: typeof value['title'] === 'string' ? value['title'] : '',
      readyState: value['readyState'],
    };
  }

  async evaluate<T = unknown>(expression: string, awaitPromise = false): Promise<T> {
    const result = await this.#connection.send<Record<string, unknown>>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise },
      this.#sessionId,
    );
    if (isRecord(result.exceptionDetails)) {
      const exception = result.exceptionDetails.exception;
      const message = isRecord(exception) && typeof exception.description === 'string'
        ? exception.description
        : typeof result.exceptionDetails.text === 'string' ? result.exceptionDetails.text : 'JavaScript exception';
      throw new Error('evaluate failed: ' + message);
    }
    const remote = isRecord(result.result) ? result.result : undefined;
    return remote?.value as T;
  }

  async screenshot(fullPage = false): Promise<Buffer> {
    const result = await this.#connection.send<Record<string, unknown>>(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: fullPage },
      this.#sessionId,
    );
    if (typeof result.data !== 'string') throw new Error('Page.captureScreenshot returned no data');
    return Buffer.from(result.data, 'base64');
  }

  #waitFor(method: string, timeoutMs: number): [Promise<Record<string, unknown>>, () => void] {
    let cancel = (): void => undefined;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      let off = (): void => undefined;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        off();
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(method + ': timeout'));
      }, timeoutMs);
      off = this.#connection.onEvent((eventMethod, params, sessionId) => {
        if (eventMethod !== method || sessionId !== this.#sessionId) return;
        cleanup();
        resolve(params);
      });
      cancel = cleanup;
    });
    return [promise, cancel];
  }

  #ensureFetchListener(): void {
    if (this.#removeFetchListener !== null) return;
    this.#removeFetchListener = this.#connection.onEvent((method, params, sessionId) => {
      if (method !== 'Fetch.requestPaused' || sessionId === undefined || !this.#interceptedSessions.has(sessionId)) return;
      this.#onRequestPaused(sessionId, params);
    });
  }

  async #enableFetchOn(sessionId: string): Promise<void> {
    this.#interceptedSessions.add(sessionId);
    try {
      await this.#connection.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, sessionId);
    } catch (error) {
      this.#interceptedSessions.delete(sessionId);
      throw error;
    }
  }

  async #enablePolicy(): Promise<void> {
    if (!hasDomainPolicy(this.#policy)) return;
    this.#ensureFetchListener();
    try {
      await this.#enableFetchOn(this.#sessionId);
    } catch (error) {
      if (this.#interceptedSessions.size === 0) {
        this.#removeFetchListener?.();
        this.#removeFetchListener = null;
      }
      throw error;
    }
  }

  #onRequestPaused(sessionId: string, params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' && params.requestId !== '' ? params.requestId : null;
    if (requestId === null) return;
    const request = isRecord(params.request) ? params.request : undefined;
    const url = request !== undefined && typeof request.url === 'string' ? request.url : '';
    let allowed = false;
    try {
      allowed = LOCAL_REQUEST_SCHEME.test(url) || isUrlAllowed(url, this.#policy).allowed;
    } catch (error) {
      console.warn('browser-core: policy check failed for ' + url + ': ' + errorMessage(error));
    }
    void this.#answerPausedRequest(sessionId, requestId, allowed);
  }

  async #answerPausedRequest(sessionId: string, requestId: string, allowed: boolean): Promise<void> {
    if (allowed) {
      try {
        await this.#connection.send('Fetch.continueRequest', { requestId }, sessionId);
      } catch (error) {
        if (this.#closed || this.#connection.closed || isStaleInterceptionError(error)) return;
        try {
          await this.#connection.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
        } catch (fallbackError) {
          if (!this.#closed && !this.#connection.closed) {
            console.warn('browser-core: could not unblock paused request ' + requestId + ': ' + errorMessage(error) + '; Fetch.failRequest failed: ' + errorMessage(fallbackError));
          }
        }
      }
      return;
    }
    try {
      await this.#connection.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId);
    } catch (error) {
      if (!this.#closed && !this.#connection.closed && !isStaleInterceptionError(error)) {
        console.warn('browser-core: Fetch.failRequest failed for paused request ' + requestId + ': ' + errorMessage(error));
      }
    }
  }

  async #stopPolicyInterception(): Promise<void> {
    const sessions = [...this.#interceptedSessions];
    for (const sessionId of sessions) {
      try {
        await this.#connection.send('Fetch.disable', {}, sessionId, 2000);
      } catch {
        // The session or connection may already be gone; target teardown releases paused requests.
      }
      this.#interceptedSessions.delete(sessionId);
    }
    this.#removeFetchListener?.();
    this.#removeFetchListener = null;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#stopPolicyInterception();
    if (this.#closeHook !== null) {
      const hook = this.#closeHook;
      this.#closeHook = null;
      await hook();
      return;
    }
    if (this.#ownsBrowser) {
      try {
        await this.#connection.send('Target.closeTarget', { targetId: this.#targetId });
      } catch {
        // Target may already be closed.
      }
    }
    this.#connection.close();
    if (this.#ownsBrowser) await this.#browser.kill();
  }
}

export class SharedBrowserUnavailableError extends Error {
  readonly code = 'SHARED_BROWSER_UNAVAILABLE' as const;

  constructor(message = 'Shared browser is unavailable') {
    super(message);
    this.name = 'SharedBrowserUnavailableError';
  }
}

interface SharedContextRecord {
  targetId: string;
}

/**
 * One headless Chromium process shared by many isolated BrowserContexts/pages.
 * Each newSession() gets its own CDP BrowserContext (cookies/storage/cache isolated) and page
 * target. Closing the last session closes the shared browser so idle memory returns to baseline.
 */
export class SharedBrowser {
  #browser: LaunchedBrowser;
  #connection: CdpConnection;
  #contexts = new Map<string, SharedContextRecord>();
  #closed = false;
  #closePromise: Promise<void> | null = null;

  private constructor(browser: LaunchedBrowser, connection: CdpConnection) {
    this.#browser = browser;
    this.#connection = connection;
  }

  static async open(options: LaunchOptions = {}): Promise<SharedBrowser> {
    const browser = await launchBrowser(options);
    let connection: CdpConnection;
    try {
      connection = await CdpConnection.connect(browser.wsUrl);
    } catch (error) {
      await browser.kill().catch(() => undefined);
      throw error;
    }
    return new SharedBrowser(browser, connection);
  }

  get closed(): boolean { return this.#closed; }
  get wsUrl(): string { return this.#browser.wsUrl; }
  get executable(): string { return this.#browser.executable; }
  get contextCount(): number { return this.#contexts.size; }

  async newSession(policy: DomainPolicy = {}): Promise<TsBrowserSession> {
    if (this.#closed) throw new SharedBrowserUnavailableError('Shared browser is closed');
    let created: Record<string, unknown>;
    try {
      created = await this.#connection.send<Record<string, unknown>>('Target.createBrowserContext', {});
    } catch (error) {
      if (this.#closed) throw new SharedBrowserUnavailableError('Shared browser closed while creating a context');
      throw error;
    }
    if (typeof created.browserContextId !== 'string' || created.browserContextId === '') throw new Error('Target.createBrowserContext returned no browserContextId');
    const browserContextId = created.browserContextId;
    if (this.#closed) {
      await this.#disposeContext(browserContextId);
      throw new SharedBrowserUnavailableError('Shared browser closed while creating a context');
    }
    this.#contexts.set(browserContextId, { targetId: '' });
    try {
      const createdTarget = await this.#connection.send<Record<string, unknown>>('Target.createTarget', { url: 'about:blank', browserContextId });
      if (typeof createdTarget.targetId !== 'string' || createdTarget.targetId === '') throw new Error('Target.createTarget returned no targetId');
      const targetId = createdTarget.targetId;
      this.#contexts.set(browserContextId, { targetId });
      let released = false;
      const closeHook = async (): Promise<void> => {
        if (released) return;
        released = true;
        try {
          await this.#disposeContext(browserContextId);
        } finally {
          this.#contexts.delete(browserContextId);
          if (this.#contexts.size === 0) await this.close();
        }
      };
      return await TsBrowserSession._fromSharedTarget(this.#browser, this.#connection, targetId, policy, closeHook, browserContextId);
    } catch (error) {
      this.#contexts.delete(browserContextId);
      await this.#disposeContext(browserContextId);
      if (this.#contexts.size === 0) await this.close().catch(() => undefined);
      if (this.#closed) throw new SharedBrowserUnavailableError('Shared browser closed while creating a session');
      throw error;
    }
  }

  async #disposeContext(browserContextId: string): Promise<void> {
    try {
      await this.#connection.send('Target.disposeBrowserContext', { browserContextId }, undefined, 5000);
    } catch {
      // Context may already be disposed or the shared connection may be closed.
    }
  }

  async close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      for (const browserContextId of [...this.#contexts.keys()]) {
        try {
          await this.#connection.send('Target.disposeBrowserContext', { browserContextId }, undefined, 3000);
        } catch {
          // Continue closing remaining contexts and the browser.
        }
      }
      this.#contexts.clear();
      this.#connection.close();
      try {
        await this.#browser.kill();
      } catch {
        // Child may already have exited.
      }
    })();
    return this.#closePromise;
  }
}

async function findPageTarget(connection: CdpConnection): Promise<{ targetId: string } | undefined> {
  const result = await connection.send<Record<string, unknown>>('Target.getTargets');
  const infos = Array.isArray(result.targetInfos) ? result.targetInfos : [];
  for (const info of infos) {
    if (isRecord(info) && info.type === 'page' && typeof info.targetId === 'string') return { targetId: info.targetId };
  }
  return undefined;
}
