/**
 * Adapter that exposes the trimmed browser-core session as the minimal capability consumed by
 * REPL helpers. Keeping this interface narrow makes helpers testable without launching Chrome.
 */
import type { AxNode, TsBrowserSession, SessionLocation } from '../../../browser-core/src/index.ts';
import { getAxTree } from '../../../browser-core/src/index.ts';

export interface BrowserKernel {
  navigate(url: string, timeoutMs?: number): Promise<SessionLocation>;
  evaluate<T = unknown>(expression: string, awaitPromise?: boolean): Promise<T>;
  command<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  screenshot(fullPage?: boolean): Promise<Uint8Array>;
  ax(): Promise<AxNode[]>;
  close(): Promise<void>;
}

export function createSessionKernel(session: TsBrowserSession): BrowserKernel {
  return {
    navigate: (url, timeoutMs) => session.navigate(url, timeoutMs),
    evaluate: <T = unknown>(expression: string, awaitPromise = false) => session.evaluate<T>(expression, awaitPromise),
    command: <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => session.command<T>(method, params),
    screenshot: async (fullPage = false) => new Uint8Array(await session.screenshot(fullPage)),
    ax: () => getAxTree(session),
    close: () => session.close(),
  };
}
