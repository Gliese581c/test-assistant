/**
 * Slot-limited pool of isolated browser sessions.
 *
 * Each granted slot owns one independently launched session; excess requests wait in FIFO
 * order. A slot is released exactly once when startup fails, the session is closed, or the
 * pool shuts down. shutdown() rejects queued waiters with POOL_CLOSED and closes every active
 * or still-starting session before it resolves.
 */
export const DEFAULT_MAX_SESSIONS = 2;

/** Parse TEST_ASSISTANT_MAX_BROWSERS; missing or invalid values fall back to the default. */
export function parseMaxSessions(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_SESSIONS;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return DEFAULT_MAX_SESSIONS;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_SESSIONS;
}

export class PoolClosedError extends Error {
  readonly code = 'POOL_CLOSED' as const;

  constructor(message = 'Browser pool has been shut down') {
    super(message);
    this.name = 'PoolClosedError';
  }
}

export interface AsyncClosable {
  close(): Promise<void>;
}

export interface PoolStatusSession {
  sessionId: string;
  createdAt: string;
}

export interface PoolStatus {
  maxSessions: number;
  active: number;
  waiting: number;
  sessions: PoolStatusSession[];
}

export interface BrowserPoolOptions<T extends AsyncClosable, C> {
  maxSessions?: number;
  /** Launch one independent session for the granted slot; context comes from open(context). */
  opener: (sessionId: string, context: C | undefined) => Promise<T>;
}

export interface PooledSession<T extends AsyncClosable> {
  readonly sessionId: string;
  readonly createdAt: string;
  readonly value: T;
  /** Idempotent: repeated calls share one close and release the slot once. */
  close(): Promise<void>;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface Entry<T extends AsyncClosable> {
  sessionId: string;
  createdAt: string;
  state: 'opening' | 'open' | 'closed';
  value: T | null;
  finalized: boolean;
  closePromise: Promise<void> | null;
  closeDone: Promise<void>;
  resolveCloseDone: () => void;
  /** Set when a session finishes starting after shutdown and its close fails. */
  closeError: { value: unknown } | null;
}

export class BrowserPool<T extends AsyncClosable, C = unknown> {
  private maxSessions: number;
  private readonly opener: (sessionId: string, context: C | undefined) => Promise<T>;
  private readonly active = new Map<string, Entry<T>>();
  private readonly waiters: Waiter[] = [];
  private reserved = 0;
  private nextSessionNumber = 1;
  private isShutdown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: BrowserPoolOptions<T, C>) {
    const limit = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('maxSessions must be a positive integer');
    this.maxSessions = limit;
    this.opener = options.opener;
  }

  /** Acquire a slot and open one session; waits in FIFO order while all slots are busy. */
  async open(context?: C): Promise<PooledSession<T>> {
    await this.reserveSlot();
    if (this.isShutdown) {
      this.handOffSlot();
      throw new PoolClosedError();
    }
    const sessionId = 'session-' + String(this.nextSessionNumber);
    this.nextSessionNumber += 1;
    const createdAt = new Date().toISOString();
    let resolveCloseDone: () => void = () => undefined;
    const closeDone = new Promise<void>((resolve) => {
      resolveCloseDone = resolve;
    });
    const entry: Entry<T> = {
      sessionId,
      createdAt,
      state: 'opening',
      value: null,
      finalized: false,
      closePromise: null,
      closeDone,
      resolveCloseDone,
      closeError: null,
    };
    this.active.set(sessionId, entry);
    let value: T;
    try {
      value = await this.opener(sessionId, context);
    } catch (error) {
      const closedByPool = entry.state === 'closed';
      this.finalizeEntry(entry);
      if (closedByPool) throw new PoolClosedError();
      throw error;
    }
    if (entry.state === 'closed' || this.isShutdown) {
      entry.state = 'closed';
      try {
        await value.close();
      } catch (error) {
        entry.closeError = { value: error };
      } finally {
        this.finalizeEntry(entry);
      }
      throw new PoolClosedError();
    }
    entry.value = value;
    entry.state = 'open';
    return {
      sessionId,
      createdAt,
      value,
      close: () => this.closeEntry(entry),
    };
  }

  /** Change the slot limit live. Raising it wakes queued opens; lowering it lets active sessions drain first. */
  setMaxSessions(limit: number): void {
    if (this.isShutdown) throw new PoolClosedError();
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('maxSessions must be a positive integer');
    this.maxSessions = limit;
    this.drainWaiters();
  }

  status(): PoolStatus {
    return {
      maxSessions: this.maxSessions,
      active: this.reserved,
      waiting: this.waiters.length,
      sessions: [...this.active.values()].map((entry) => ({ sessionId: entry.sessionId, createdAt: entry.createdAt })),
    };
  }

  /** Close every session, reject queued waiters with POOL_CLOSED and refuse new opens. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise;
    this.isShutdown = true;
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of waiters) waiter.reject(new PoolClosedError());
    this.shutdownPromise = (async () => {
      const entries = [...this.active.values()];
      const results = await Promise.allSettled(entries.map((entry) => this.closeEntry(entry)));
      const failures: unknown[] = [];
      for (const result of results) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'Failed to close ' + String(failures.length) + ' browser session(s) during shutdown');
      }
    })();
    return this.shutdownPromise;
  }

  private async reserveSlot(): Promise<void> {
    if (this.isShutdown) throw new PoolClosedError();
    if (this.reserved < this.maxSessions) {
      this.reserved += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
    if (this.isShutdown) {
      this.handOffSlot();
      throw new PoolClosedError();
    }
  }

  /** Release one reserved slot and wake as many FIFO waiters as the current limit allows. */
  private handOffSlot(): void {
    this.reserved -= 1;
    this.drainWaiters();
  }

  private drainWaiters(): void {
    while (!this.isShutdown && this.waiters.length > 0 && this.reserved < this.maxSessions) {
      const next = this.waiters.shift();
      if (next === undefined) break;
      this.reserved += 1;
      next.resolve();
    }
  }

  private finalizeEntry(entry: Entry<T>): void {
    if (entry.finalized) return;
    entry.finalized = true;
    entry.state = 'closed';
    entry.value = null;
    this.active.delete(entry.sessionId);
    entry.resolveCloseDone();
    this.handOffSlot();
  }

  private closeEntry(entry: Entry<T>): Promise<void> {
    if (entry.closePromise !== null) return entry.closePromise;
    entry.state = 'closed';
    const value = entry.value;
    if (value === null) {
      // Still opening: open() closes the resource and finalizes once the opener settles.
      entry.closePromise = entry.closeDone.then(() => {
        if (entry.closeError !== null) throw entry.closeError.value;
      });
      return entry.closePromise;
    }
    entry.value = null;
    entry.closePromise = (async () => {
      try {
        await value.close();
      } finally {
        this.finalizeEntry(entry);
      }
    })();
    return entry.closePromise;
  }
}
