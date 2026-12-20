/**
 * The one error shape: `{ word, reason, try }`.
 *
 * - `word`: what kind of failure, in one word a program can switch on.
 * - `reason`: why. When the hub names a reason code (`NOT_A_MEMBER`,
 *   `INTERRUPT_UNAVAILABLE`, `STALE_REV`), it is that code; otherwise it is the
 *   hub's sentence.
 * - `try`: what to do next, when the hub says.
 *
 * On the wire a failure is a JSON-RPC error. Its `data` may be the shape
 * itself, or A2A's array of typed details (`google.rpc.ErrorInfo` for the
 * reason, `google.rpc.Help` for what to try). Both are read into the one
 * shape, and a failure that never reached the hub (no network, a response that
 * is not JSON-RPC) takes the same shape with a word of its own.
 */
import type { JsonValue } from './schema';

export interface ErrorShape {
  word: string;
  reason: string;
  try?: string;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: JsonValue;
}

/** JSON-RPC's own codes and A2A 1.0's (-32001 to -32009). */
export const ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
} as const;

/** Reason codes CONTRACT.md names. */
export const REASONS = {
  NOT_A_MEMBER: 'NOT_A_MEMBER',
  INTERRUPT_UNAVAILABLE: 'INTERRUPT_UNAVAILABLE',
  STALE_REV: 'STALE_REV',
} as const;

const WORD_BY_CODE: Record<number, string> = {
  [-32700]: 'malformed',
  [-32600]: 'invalid',
  [-32601]: 'unknown_method',
  [-32602]: 'invalid',
  [-32603]: 'internal',
  [-32001]: 'not_found',
  [-32002]: 'not_cancelable',
  [-32003]: 'unsupported',
  [-32004]: 'unsupported',
  [-32005]: 'unsupported_content',
  [-32006]: 'invalid_response',
  [-32007]: 'unsupported',
  [-32008]: 'extension_required',
  [-32009]: 'unsupported_version',
};

/** Words for a failure that never reached a method. */
export type LocalWord = 'network' | 'http' | 'malformed' | 'aborted' | 'dropped';

export class ProtocolError extends Error implements ErrorShape {
  readonly word: string;
  readonly reason: string;
  readonly try?: string;
  /** The JSON-RPC code, when the hub answered. */
  readonly code?: number;
  /** The method that failed. */
  readonly method?: string;
  /** The error's `data` as it came. */
  readonly data?: JsonValue;
  /** The HTTP status, when it was not 200. */
  readonly status?: number;

  constructor(shape: ErrorShape, more: { message?: string; code?: number; method?: string; data?: JsonValue; status?: number } = {}) {
    super(more.message ?? shape.reason);
    this.name = 'ProtocolError';
    this.word = shape.word;
    this.reason = shape.reason;
    if (shape.try !== undefined) this.try = shape.try;
    if (more.code !== undefined) this.code = more.code;
    if (more.method !== undefined) this.method = more.method;
    if (more.data !== undefined) this.data = more.data;
    if (more.status !== undefined) this.status = more.status;
  }

  /** The one shape, as plain data. */
  toShape(): ErrorShape {
    return this.try === undefined ? { word: this.word, reason: this.reason } : { word: this.word, reason: this.reason, try: this.try };
  }
}

function field(value: JsonValue | undefined, key: string): JsonValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value[key] : undefined;
}

function text(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function typed(details: JsonValue[], name: string): JsonValue | undefined {
  return details.find((d) => {
    const type = text(field(d, '@type'));
    return type !== undefined && (type === name || type.endsWith(`/${name}`));
  });
}

/** Read a JSON-RPC error into the one shape. */
export function shapeOf(error: JsonRpcError): ErrorShape {
  const fallbackWord = WORD_BY_CODE[error.code] ?? 'error';
  let word: string | undefined;
  let reason: string | undefined;
  let attempt: string | undefined;

  const data = error.data;
  if (Array.isArray(data)) {
    const info = typed(data, 'google.rpc.ErrorInfo');
    reason = text(field(info, 'reason'));
    const metadata = field(info, 'metadata');
    word = text(field(metadata, 'word'));
    attempt = text(field(metadata, 'try'));
    if (attempt === undefined) {
      const links = field(typed(data, 'google.rpc.Help'), 'links');
      const first = Array.isArray(links) ? links[0] : undefined;
      attempt = text(field(first, 'description')) ?? text(field(first, 'url'));
    }
  } else {
    word = text(field(data, 'word'));
    reason = text(field(data, 'reason'));
    attempt = text(field(data, 'try'));
  }

  const shape: ErrorShape = { word: word ?? fallbackWord, reason: reason ?? (error.message || fallbackWord) };
  if (attempt !== undefined) shape.try = attempt;
  return shape;
}

export function errorFromJsonRpc(error: JsonRpcError, method?: string): ProtocolError {
  return new ProtocolError(shapeOf(error), { message: error.message || undefined, code: error.code, method, data: error.data });
}

export function localError(word: LocalWord, reason: string, more: { method?: string; status?: number } = {}): ProtocolError {
  return new ProtocolError({ word, reason }, more);
}

export function isProtocolError(value: unknown): value is ProtocolError {
  return value instanceof ProtocolError;
}

/** Any thrown value as a `ProtocolError`. */
export function asProtocolError(value: unknown, method?: string): ProtocolError {
  if (value instanceof ProtocolError) return value;
  const reason = value instanceof Error ? value.message : String(value);
  const aborted = value instanceof Error && value.name === 'AbortError';
  return localError(aborted ? 'aborted' : 'network', reason, { method });
}
