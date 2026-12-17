/**
 * Rate limits and retries of the writes a client must not lose.
 *
 * The server counts requests per minute per (workspace, user), or per end
 * user for an end user's token: never per token, so every tab of one person
 * shares one bucket (100 a minute on the free tier). Past it the server
 * answers `429` with `Retry-After: <seconds>` and a JSON `{retry_after}`.
 *
 * - {@link sendWithRetry}: a write (a tool's result, a claim, a renewal, a
 *   release) is sent again on 429, on a network error and on a 5xx, with
 *   backoff and jitter, never before `Retry-After`, until a time bound (5
 *   minutes by default). Then the caller sees the last answer or error: it is
 *   never dropped quietly.
 * - {@link RateLimitGate}: a client remembers until when it is rate limited,
 *   and tells its other tabs (`BroadcastChannel`), so polls wait instead of
 *   adding to the bucket.
 */

/**
 * A short fingerprint of a string (two 32-bit lanes, 64 bits: cyrb53's
 * mixing). Not reversible: a token or an identity is never sent as it is.
 */
export function fingerprint(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Errors a client's `fetchImpl` itself threw: the request failed on the way
 * (the platform's TypeError, expo/fetch's FetchError, a timeout's abort). Only
 * these are worth sending a write again for; an error before the request (a
 * token refresh that failed, an interceptor that threw) is not.
 */
const requestFailures = new WeakSet<object>();

/** Marks an error as the request failing on the way (see {@link isRequestFailure}). */
export function markRequestFailure(error: unknown): void {
  if (error !== null && typeof error === 'object') requestFailures.add(error);
}

/** The request failed on the way (a network error): the same write may go through later. */
export function isRequestFailure(error: unknown): boolean {
  return error !== null && typeof error === 'object' && requestFailures.has(error);
}

/** How long the writes that must not be lost keep trying, in all (ms). */
export const WRITE_RETRY_TOTAL_MS = 5 * 60_000;
/** Assumed when a 429 names no wait: the server's window is a minute. */
export const DEFAULT_RETRY_AFTER_MS = 60_000;

/** The longest wait a 429 may ask for that is honoured (ms): a larger one is capped. */
export const MAX_RETRY_AFTER_MS = 120_000;

function secondsToMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v * 1000);
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) return Math.round(Number(v.trim()) * 1000);
  return undefined;
}

/**
 * How long a `429` (or a `503`) asks to wait, in ms, capped at
 * {@link MAX_RETRY_AFTER_MS}: first the JSON body's `retry_after` (seconds),
 * because a browser on another origin cannot read `Retry-After` (distri-cloud's
 * CORS does not expose it); then `Retry-After` in seconds or as an HTTP date.
 * Undefined when it names none (the caller falls back to its backoff).
 */
export function retryAfterMs(headers: Pick<Headers, 'get'> | null | undefined, payload?: unknown, now = Date.now()): number | undefined {
  const fromBody = secondsToMs(payload && typeof payload === 'object' ? (payload as Record<string, unknown>).retry_after : undefined);
  if (fromBody !== undefined) return Math.min(fromBody, MAX_RETRY_AFTER_MS);
  let raw: string | undefined;
  try {
    raw = headers?.get?.('Retry-After')?.trim() || undefined;
  } catch {
    raw = undefined;
  }
  if (!raw) return undefined;
  const seconds = secondsToMs(raw);
  if (seconds !== undefined) return Math.min(seconds, MAX_RETRY_AFTER_MS);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.min(Math.max(0, at - now), MAX_RETRY_AFTER_MS) : undefined;
}

/** A response's JSON body, read from a copy so the caller can still read it. Undefined when none. */
export async function peekJson(response: Response): Promise<unknown> {
  try {
    if (typeof response.clone !== 'function') return undefined;
    const text = await response.clone().text();
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The wait a 429 asks for (body `retry_after`, then `Retry-After`, capped), or undefined when it names none. */
export async function waitOf429(response: Response, now = Date.now()): Promise<number | undefined> {
  return retryAfterMs(response.headers, await peekJson(response), now);
}

/** Jitter on a wait the server asked for: up to a quarter more, at most 5 s, so tabs limited together do not come back together. */
export function jitterAfter(askedMs: number, random: () => number = Math.random): number {
  return askedMs + Math.round(random() * Math.min(5000, askedMs / 4));
}

/** A status worth sending the same write again for: 429, or a 5xx (not 501). */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status !== 501);
}

/**
 * Exponential backoff with jitter: a random wait in [¾·c, c], c = base·2^(n-1) capped.
 * The floor stays at ¾ so the default write retries (7 tries, 1 s base, 8 s cap)
 * always outlast a 20 s API restart (at least 23 s in all), whatever the draw.
 */
export function backoffMs(retry: number, baseDelayMs: number, maxDelayMs: number, random: () => number = Math.random): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, retry - 1));
  return Math.round((ceiling * 3) / 4 + (random() * ceiling) / 4);
}

export interface WriteRetryOptions {
  /** The longest the tries may go on, from the first (ms, default 5 minutes). */
  totalMs?: number;
  /** An absolute end (epoch ms), when sooner than `totalMs`: a renewal stops when its lease would. */
  deadline?: number;
  /** Tries in all after a network error or a 5xx (default unbounded: the time bound holds). 429s do not count. */
  attempts?: number;
  /** First backoff (ms, default 1000); doubles each retry. */
  baseDelayMs?: number;
  /** Backoff cap (ms, default 30 000). */
  maxDelayMs?: number;
  /** Stops the tries (no further send); the last answer or error is returned. */
  signal?: AbortSignal;
  /** Whether a thrown error may go through on a later try (default: every error but an abort). */
  isRetryableError?: (error: unknown) => boolean;
  /** Told of every 429 (its wait, ms): a client's {@link RateLimitGate} notes it. */
  onRateLimited?: (waitMs: number) => void;
  /** For tests. */
  random?: () => number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Waits `ms`, or less when `signal` aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Sends a write with `send` until it gets an answer that is not 429 or a 5xx,
 * or the time bound (or `attempts`, for network errors and 5xx) runs out.
 *
 * - 429: waits its JSON `retry_after`, else its `Retry-After` (capped at 120 s),
 *   plus a little jitter (up to a quarter, at most 5 s), so tabs that hit it
 *   together do not come back together; a 429 that names no wait backs off
 *   like a 5xx (uncounted);
 * - a network error or a 5xx: exponential backoff with jitter (see {@link backoffMs});
 * - a wait that would end past the bound is not waited: the last response is
 *   returned (the caller reads its status as before), or the last error thrown.
 *
 * Resolves with the last response; throws the last error when the last try
 * failed on the way, or at once for an error `isRetryableError` refuses.
 */
export async function sendWithRetry(send: (attempt: number) => Promise<Response>, options: WriteRetryOptions = {}): Promise<Response> {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const wait = options.sleep ?? sleep;
  const started = now();
  const bound = Math.min(started + (options.totalMs ?? WRITE_RETRY_TOTAL_MS), options.deadline ?? Number.POSITIVE_INFINITY);
  const attempts = options.attempts ?? Number.POSITIVE_INFINITY;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const retryable = options.isRetryableError ?? ((e: unknown) => !(e instanceof Error && e.name === 'AbortError'));
  let transientTries = 0;
  let rateLimitedTries = 0;
  for (let attempt = 1; ; attempt++) {
    let response: Response | undefined;
    let error: unknown;
    try {
      response = await send(attempt);
    } catch (e) {
      if (!retryable(e)) throw e;
      error = e;
    }
    let delay: number;
    if (response) {
      if (!isRetryableStatus(response.status)) return response;
      if (response.status === 429) {
        const asked = await waitOf429(response, now());
        rateLimitedTries += 1;
        options.onRateLimited?.(asked ?? DEFAULT_RETRY_AFTER_MS);
        delay = asked !== undefined ? jitterAfter(asked, random) : backoffMs(rateLimitedTries, baseDelayMs, maxDelayMs, random);
      } else {
        transientTries += 1;
        if (transientTries >= attempts) return response;
        const asked = response.status === 503 ? retryAfterMs(response.headers, undefined, now()) : undefined;
        delay = Math.max(asked ?? 0, backoffMs(transientTries, baseDelayMs, maxDelayMs, random));
      }
    } else {
      transientTries += 1;
      if (transientTries >= attempts) throw error;
      delay = backoffMs(transientTries, baseDelayMs, maxDelayMs, random);
    }
    if (options.signal?.aborted || now() + delay > bound) {
      if (response) return response;
      throw error;
    }
    await wait(delay, options.signal);
    if (options.signal?.aborted) {
      if (response) return response;
      throw error;
    }
  }
}

// ============================================================
// The gate: until when a client is rate limited, shared by its tabs
// ============================================================

/** The part of `BroadcastChannel` the gate and the shared poller use (tests pass fakes). */
export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  close(): void;
}

export type ChannelFactory = (name: string) => ChannelLike | null;

/** `new BroadcastChannel(name)` where there is one, else null. */
export const defaultChannelFactory: ChannelFactory = (name) => {
  const BC = (globalThis as { BroadcastChannel?: new (name: string) => ChannelLike }).BroadcastChannel;
  if (typeof BC !== 'function') return null;
  try {
    const channel = new BC(name);
    // Node's channel would keep the process alive.
    (channel as { unref?: () => void }).unref?.();
    return channel;
  } catch {
    return null;
  }
};

/**
 * Until when a client is rate limited. A 429 anywhere closes it for the wait
 * the server asked; polls ask {@link remainingMs} before they go and wait it
 * out. With a channel name, the tabs of one origin tell each other: a 429 in
 * one pauses the polls of the others signed in as the same person and
 * workspace (the server's bucket), named by {@link setIdentity} (a
 * fingerprint, never a token). A tab signed in as someone else ignores it,
 * and a change of identity opens the gate.
 */
export class RateLimitGate {
  private until = 0;
  private identity = '';
  private channel: ChannelLike | null = null;
  private listeners = new Set<(untilMs: number) => void>();

  constructor(
    channelName?: string,
    channelFactory: ChannelFactory = defaultChannelFactory,
    private readonly now: () => number = Date.now,
  ) {
    if (!channelName) return;
    this.channel = channelFactory(channelName);
    this.channel?.addEventListener('message', this.onMessage);
  }

  private onMessage = (event: { data: unknown }): void => {
    const d = event.data as { type?: unknown; until?: unknown; who?: unknown } | null;
    if (!d || d.type !== 'rate_limited' || typeof d.until !== 'number' || !Number.isFinite(d.until)) return;
    // Another person's or workspace's bucket is not ours.
    if (d.who !== this.identity) return;
    // Never longer than a server could ask (a forged message cannot pause polling for good).
    this.extend(Math.min(d.until, this.now() + MAX_RETRY_AFTER_MS + 5_000), false);
  };

  /** Whom this client sends as now (a fingerprint). Another one opens the gate: its bucket is not the old one's. */
  setIdentity(identity: string): void {
    if (identity === this.identity) return;
    this.identity = identity;
    this.until = 0;
  }

  /** Whom the gate counts for now (a fingerprint). */
  get currentIdentity(): string {
    return this.identity;
  }

  /** A 429 asked to wait `waitMs`; `sentAs` (the identity when the request went) drops it after a switch. */
  note(waitMs: number, sentAs?: string): void {
    if (sentAs !== undefined && sentAs !== this.identity) return;
    if (!Number.isFinite(waitMs)) return;
    this.extend(this.now() + Math.max(0, waitMs), true);
  }

  private extend(until: number, tell: boolean): void {
    if (until <= this.until) return;
    this.until = until;
    if (tell) {
      try {
        this.channel?.postMessage({ type: 'rate_limited', until, who: this.identity });
      } catch {
        // a closed channel: this tab still waits
      }
    }
    this.listeners.forEach((l) => {
      try {
        l(until);
      } catch {
        // one listener's failure never stops the others
      }
    });
  }

  /** How long polls should still wait (0: not limited). */
  remainingMs(): number {
    return Math.max(0, this.until - this.now());
  }

  /** Told each time the gate closes for longer (its new end, epoch ms). */
  subscribe(listener: (untilMs: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.channel?.removeEventListener('message', this.onMessage);
    this.channel?.close();
    this.channel = null;
    this.listeners.clear();
  }
}

/** Something that may say how long it is rate limited for (a `DistriClient`). */
export interface RateLimited {
  rateLimitedForMs?: () => number;
}

/** How long `api` says it is rate limited for (0 when it cannot say). */
export function rateLimitedForMs(api: unknown): number {
  const f = (api as RateLimited | null | undefined)?.rateLimitedForMs;
  if (typeof f !== 'function') return 0;
  try {
    const ms = f.call(api);
    return typeof ms === 'number' && ms > 0 ? ms : 0;
  } catch {
    return 0;
  }
}

/** The wait an error from a 429 asks for (ms), or undefined for any other error. */
export function retryAfterOfError(error: unknown): number | undefined {
  const e = error as { statusCode?: unknown; retryAfterMs?: unknown; details?: unknown } | null;
  if (!e || e.statusCode !== 429) return undefined;
  if (typeof e.retryAfterMs === 'number') return e.retryAfterMs;
  return retryAfterMs(null, e.details) ?? DEFAULT_RETRY_AFTER_MS;
}
