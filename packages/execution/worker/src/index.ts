/**
 * Public surface of the browser execution worker: wire protocol baseline, persistent REPL
 * framework, browser helpers, kernel adapter, session pool and RPC service.
 */
import { WORKER_PROTOCOL_VERSION } from './pool/protocol.ts';

export { WORKER_PROTOCOL_VERSION };

/** Correlation fields every worker request carries across the local process boundary. */
export interface WorkerRequestEnvelope {
  readonly protocolVersion: typeof WORKER_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly runId: string;
  readonly sessionId?: string;
}

/** Structured worker result envelope; payloads are validated by their concrete method contracts. */
export type WorkerResponseEnvelope =
  | { readonly protocolVersion: typeof WORKER_PROTOCOL_VERSION; readonly requestId: string; readonly ok: true; readonly result: unknown }
  | { readonly protocolVersion: typeof WORKER_PROTOCOL_VERSION; readonly requestId: string; readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export { CellRepl, printable, type CellReplOptions, type CellResult } from './repl/cell-repl.ts';
export {
  createBrowserHelpers,
  browserBindings,
  type BrowserHelpers,
  type BrowserHelpersOptions,
  type BrowserActionRecord,
  type AtomicActionPayload,
  type PageLocation,
  type ScreenshotInfo,
  type AxInfo,
  type PageObservation,
  type ObserveOptions,
} from './repl/browser-helpers.ts';
export {
  DwellSampler,
  parseDwellPolicy,
  parseDwellSeed,
  MAX_DWELL_MS,
  type DwellPolicy,
  type UniformDwellPolicy,
  type LognormalDwellPolicy,
  type DwellSample,
} from './repl/dwell.ts';
export { createSessionKernel, type BrowserKernel } from './kernel/session-kernel.ts';
export {
  BrowserPool,
  PoolClosedError,
  DEFAULT_MAX_SESSIONS,
  parseMaxSessions,
  type AsyncClosable,
  type BrowserPoolOptions,
  type PooledSession,
  type PoolStatus,
  type PoolStatusSession,
} from './pool/browser-pool.ts';
export {
  WorkerService,
  type WorkerServiceOptions,
  type PingResult,
  type PoolView,
  type SessionOpenResult,
  type SessionView,
  type DwellView,
  type WorkerActionEvent,
} from './pool/worker-service.ts';
export { RpcError, type RpcErrorCode } from './pool/protocol.ts';
