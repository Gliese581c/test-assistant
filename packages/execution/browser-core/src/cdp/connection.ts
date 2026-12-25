/**
 * Zero-dependency CDP client over Node's global WebSocket.
 * Adapted from brower-use/src/cdp/cdp.ts for the test-assistant thin kernel: typed results and
 * no implicit any. Protocol: JSON messages with optional sessionId for flattened sessions.
 */
export type CdpEventHandler = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class CdpConnection {
  #ws: WebSocket;
  #nextId = 1;
  #pending = new Map<number, PendingCall>();
  #handlers = new Set<CdpEventHandler>();
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
  }

  static async connect(url: string, timeoutMs = 15000): Promise<CdpConnection> {
    const ws = new WebSocket(url);
    const connection = new CdpConnection(ws);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onOpen = (): void => settle();
      const onError = (): void => settle(new Error('CDP websocket error: ' + url));
      const timer = setTimeout(() => settle(new Error('CDP websocket timeout: ' + url)), timeoutMs);
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onError, { once: true });
    });
    ws.addEventListener('message', (event) => connection.#onMessage(String(event.data)));
    ws.addEventListener('close', () => connection.#onClose());
    return connection;
  }

  #onMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    if (typeof parsed.id === 'number' && this.#pending.has(parsed.id)) {
      const entry = this.#pending.get(parsed.id);
      if (entry === undefined) return;
      this.#pending.delete(parsed.id);
      if (isRecord(parsed.error)) entry.reject(new Error(entry.method + ': ' + JSON.stringify(parsed.error)));
      else entry.resolve(parsed.result ?? {});
      return;
    }
    if (typeof parsed.method === 'string') {
      const params = isRecord(parsed.params) ? parsed.params : {};
      const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId : undefined;
      for (const handler of this.#handlers) {
        try {
          handler(parsed.method, params, sessionId);
        } catch {
          // A broken event listener must not break the shared CDP socket.
        }
      }
    }
  }

  #onClose(): void {
    this.#closed = true;
    for (const entry of this.#pending.values()) entry.reject(new Error(entry.method + ': CDP connection closed'));
    this.#pending.clear();
  }

  get closed(): boolean {
    return this.#closed;
  }

  onEvent(handler: CdpEventHandler): () => void {
    this.#handlers.add(handler);
    return () => {
      this.#handlers.delete(handler);
    };
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30000): Promise<T> {
    if (this.#closed) return Promise.reject(new Error(method + ': CDP connection closed'));
    const id = this.#nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId !== undefined && sessionId !== '') payload.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(method + ': CDP call timed out'));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        method,
      });
      try {
        this.#ws.send(JSON.stringify(payload));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    try {
      this.#ws.close();
    } catch {
      // Closing an already-broken socket is best effort.
    }
  }
}
