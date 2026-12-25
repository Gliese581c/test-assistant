/**
 * Newline-delimited JSON-RPC protocol constants and structured worker errors.
 */

/** Version shared with the Python control plane; increment on incompatible RPC changes. */
export const WORKER_PROTOCOL_VERSION = 1 as const;

export type RpcErrorCode =
  | 'INVALID_REQUEST'
  | 'METHOD_NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'SESSION_NOT_FOUND'
  | 'USER_ALREADY_OPEN'
  | 'POOL_CLOSED'
  | 'INTERNAL_ERROR';

/** Error that carries a stable RPC error code to the transport boundary. */
export class RpcError extends Error {
  readonly code: RpcErrorCode;

  constructor(code: RpcErrorCode, message: string) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
