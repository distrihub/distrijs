/**
 * The one error shape: `{ word, reason, try }`.
 *
 * - `word`: a stable lower-case word a program matches (`not_a_member`).
 * - `reason`: one sentence saying what happened.
 * - `try`: what to do next. Always written; empty when there is nothing to try.
 *
 * On the wire, on both layers, a failure is a JSON-RPC error whose `data` is an
 * array holding one `google.rpc.ErrorInfo` with `domain` `distri.dev`: its
 * `reason` is the word in capitals (`NOT_A_MEMBER`), and its `metadata` is
 * `{ reason, try }`, the sentence and what to try. An A2A method keeps A2A's
 * code and A2A's `message`. A failure with no `ErrorInfo` of ours (a bare A2A
 * error, another server) and one that never reached the hub (no network, a
 * response that is not JSON-RPC) take the same shape with a word from the code
 * or a word of their own.
 */
import type { ErrorShape } from './generated/wire';
import type { JsonObject, JsonValue } from './schema';

export { errorShapeSchema, jsonRpcErrorSchema, type ErrorShape, type JsonRpcError } from './generated/wire';

/** A JSON-RPC error as any server may send it. A hub's is a `JsonRpcError`: its `data` is a list of typed objects. */
export interface ReceivedError {
  code: number;
  message: string;
  data?: JsonValue;
}

/** The `domain` of our `ErrorInfo`s. A2A's own is `a2a-protocol.org`. */
export const ERROR_DOMAIN = 'distri.dev';
export const ERROR_INFO_TYPE = 'type.googleapis.com/google.rpc.ErrorInfo';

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

/**
 * The words the contract names, as an `ErrorInfo.reason` spells them. The
 * shape's `word` is the same word in lower case.
 */
export const REASONS = {
  /** A target that is not in the thread. With -32602. */
  NOT_A_MEMBER: 'NOT_A_MEMBER',
  /** `EditMessage` with an `ifRev` that is not the message's. With -32602. */
  STALE_REV: 'STALE_REV',
  /** A reply to an ask that is resolved, or past the time it was open until, whether or not the hub has marked it so yet. With -32602. */
  ASK_CLOSED: 'ASK_CLOSED',
  /** An interrupt when any receiver takes none (every person). With -32004. */
  INTERRUPT_UNAVAILABLE: 'INTERRUPT_UNAVAILABLE',
  /** A send whose unit of work failed: nothing of it exists. With -32603. */
  SEND_FAILED: 'SEND_FAILED',
} as const;
export type Reason = (typeof REASONS)[keyof typeof REASONS];

/** The shape's word for a reason: the same word in lower case. */
export function wordOf(reason: string): string {
  return reason.toLowerCase();
}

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
export type LocalWord = 'network' | 'http' | 'malformed' | 'aborted' | 'dropped' | 'invalid' | 'handler';

export class ProtocolError extends Error implements ErrorShape {
  readonly word: string;
  readonly reason: string;
  readonly try: string;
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
    this.try = shape.try;
    if (more.code !== undefined) this.code = more.code;
    if (more.method !== undefined) this.method = more.method;
    if (more.data !== undefined) this.data = more.data;
    if (more.status !== undefined) this.status = more.status;
  }

  /** The one shape, as plain data. */
  toShape(): ErrorShape {
    return { word: this.word, reason: this.reason, try: this.try };
  }
}

function field(value: JsonValue | undefined, key: string): JsonValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value[key] : undefined;
}

function text(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function isErrorInfo(detail: JsonValue): boolean {
  const type = text(field(detail, '@type'));
  return type !== undefined && (type === ERROR_INFO_TYPE || type.endsWith('/google.rpc.ErrorInfo') || type === 'google.rpc.ErrorInfo');
}

/** Our `ErrorInfo` in an error's `data`: the one whose domain is ours, else the only one there is. */
function errorInfo(data: JsonValue | undefined): JsonValue | undefined {
  if (!Array.isArray(data)) return undefined;
  const infos = data.filter(isErrorInfo);
  return infos.find((d) => field(d, 'domain') === ERROR_DOMAIN) ?? (infos.length === 1 ? infos[0] : undefined);
}

/**
 * Read a JSON-RPC error into the one shape: the word from `ErrorInfo.reason`
 * in lower case, the sentence from `metadata.reason`, what to try from
 * `metadata.try`.
 */
export function shapeOf(error: ReceivedError): ErrorShape {
  const fallbackWord = WORD_BY_CODE[error.code] ?? 'error';
  const info = errorInfo(error.data);
  const code = text(field(info, 'reason'));
  const metadata = field(info, 'metadata');
  return {
    word: code === undefined ? fallbackWord : wordOf(code),
    reason: text(field(metadata, 'reason')) ?? (error.message || fallbackWord),
    try: text(field(metadata, 'try')) ?? '',
  };
}

/** The `data` of a JSON-RPC error for a shape: what a hub (and the mock) writes. */
export function errorData(shape: ErrorShape): JsonObject[] {
  return [{ '@type': ERROR_INFO_TYPE, reason: shape.word.toUpperCase(), domain: ERROR_DOMAIN, metadata: { reason: shape.reason, try: shape.try } }];
}

export function errorFromJsonRpc(error: ReceivedError, method?: string): ProtocolError {
  return new ProtocolError(shapeOf(error), { code: error.code, method, data: error.data });
}

export function localError(word: LocalWord, reason: string, more: { method?: string; status?: number } = {}): ProtocolError {
  return new ProtocolError({ word, reason, try: '' }, more);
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
