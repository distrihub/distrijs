/**
 * Background client tools: a browser serves the client tool calls of runs it
 * did not start (a workflow's `client_tool` step, a webhook's task).
 *
 * The server parks such a call as a pending call with a list of who may take
 * it. Every open browser of someone on that list that registered the tool with
 * `background: true` sees it, on `GET /v1/pending-calls?kind=client_tool&tools=…`
 * and on the live feed (`client_tool.waiting|claimed|closed`). Then:
 *
 * - a look-up (a tool that waits on no person) runs in exactly one of them:
 *   the first to claim it (`POST /v1/pending-calls/{id}/claim`). The claim
 *   lasts 120 s and is renewed while the tool runs (`/renew`); a tab that
 *   closes or unmounts gives it back (`/release`). A claim that is lost (409
 *   or 404) stops quietly: the result is thrown away, never sent;
 * - a tool that waits on a person (`waitsOnPerson`) never runs unattended: it
 *   becomes a card on every screen, and the first answer wins.
 *
 * The result goes to `POST /v1/pending-calls/{id}/complete {result, instance_id?}`
 * (only the holder of a live claim may complete a claimed call), or to
 * `POST /v1/pending-calls/{id}/answer` for a question or an approval. A 404
 * (unknown, or not the caller's to take) ends the call quietly, like a lost
 * claim; no other route is tried after a refusal.
 *
 * Contract: distri-cloud wiki `distri-cloud/design/b-lane-plan-and-api-contract-t6084`
 * (N5), the server in distri-cloud #397, the design in distri-cloud #384.
 */
import type { DistriClient } from './distri-client';
import { ToolCallClosedError, type QuestionAnswer, type TaskEvent } from './durable-runs';
import { ApiError, type ToolWaitsOnPerson } from './types';
import { uuid } from './uuid';
import {
  DEFAULT_RETRY_AFTER_MS,
  WRITE_RETRY_TOTAL_MS,
  backoffMs,
  fingerprint,
  isRequestFailure,
  jitterAfter,
  rateLimitedForMs,
  retryAfterMs,
  retryAfterOfError,
  sendWithRetry,
  sleep,
  type WriteRetryOptions,
} from './rate-limit';

/** A claim's lease: 2 minutes (design #384, A4). */
export const BACKGROUND_CLAIM_LEASE_SECS = 120;
/** How often a held claim is renewed while its tool runs (a third of the lease). */
export const BACKGROUND_RENEW_EVERY_MS = 40_000;

/** The result a background look-up sends when its handler throws: generic, never the raw error. */
export const BACKGROUND_TOOL_FAILED = 'The tool failed in the browser that ran it';

/** The feed's events about a background client tool call. */
export const CLIENT_TOOL_WAITING = 'client_tool.waiting';
export const CLIENT_TOOL_CLAIMED = 'client_tool.claimed';
export const CLIENT_TOOL_CLOSED = 'client_tool.closed';

/** One open client tool call a background tool may serve. */
export interface BackgroundCall {
  /** The pending call's id (`/pending-calls/{id}/…`). */
  callId: string;
  /** The run's task. */
  taskId: string;
  threadId?: string;
  /** The tool's name. */
  tool: string;
  input: unknown;
  /** The call waits on a person: a card, never run unattended. */
  waitsOnPerson?: ToolWaitsOnPerson;
  /** RFC 3339: when the call expires. */
  deadlineAt?: string;
  /** The client instance (a tab) that holds its claim; members only. */
  claimedBy?: string;
  /** RFC 3339 end of that claim. */
  claimedUntil?: string;
  /** RFC 3339. */
  askedAt: string;
}

type Wire = Record<string, unknown>;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

function waitsOnPersonOf(v: unknown): ToolWaitsOnPerson | undefined {
  return v === 'approval' || v === 'question' ? v : undefined;
}

/**
 * A row of `GET /v1/pending-calls?kind=client_tool`, or a `client_tool.waiting`
 * feed event, → {@link BackgroundCall}. Null when it names no call or no tool.
 */
export function backgroundCallFromWire(raw: unknown): BackgroundCall | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Wire;
  const request = o.request && typeof o.request === 'object' ? (o.request as Wire) : undefined;
  const callId = str(o.call_id) ?? str(o.callId) ?? str(o.id);
  const tool = str(o.tool) ?? str(o.tool_name) ?? str(request?.tool_name);
  const taskId = str(o.task_id) ?? str(o.taskId);
  if (!callId || !tool || !taskId) return null;
  const call: BackgroundCall = {
    callId,
    taskId,
    tool,
    input: o.input !== undefined ? o.input : request?.input ?? null,
    askedAt: str(o.asked_at) ?? (typeof o.at === 'number' ? new Date(o.at).toISOString() : new Date().toISOString()),
  };
  const threadId = str(o.thread_id) ?? str(o.threadId);
  if (threadId) call.threadId = threadId;
  const w = waitsOnPersonOf(o.waits_on_person ?? o.waitsOnPerson);
  if (w) call.waitsOnPerson = w;
  const deadline = str(o.deadline_at) ?? str(o.deadline);
  if (deadline) call.deadlineAt = deadline;
  const by = str(o.claimed_by);
  if (by) call.claimedBy = by;
  const until = str(o.claimed_until) ?? str(o.claim_until);
  if (until) call.claimedUntil = until;
  return call;
}

/** The fields of a `client_tool.*` feed event (the server's flat payload). */
function eventFields(ev: TaskEvent): Wire {
  const data = ev.data && typeof ev.data === 'object' ? (ev.data as Wire) : {};
  return { ...data, ...(ev.callId ? { call_id: ev.callId } : {}), ...(ev.taskId ? { task_id: ev.taskId } : {}) };
}

/** What the client calls; a `DistriClient` is one (tests pass a stub). */
export type BackgroundCallsClient = Pick<DistriClient, 'fetch' | 'answerQuestion' | 'subscribeEvents'> &
  Partial<Pick<DistriClient, 'getTokens' | 'workspaceId' | 'ensureAccessToken'>>;

/** Extra headers for one request: the exact `Authorization` the runner checked. */
export type RequestHeaders = Record<string, string>;

/** A JWT's claims, or null for any other token. */
function tokenClaims(token: string | null | undefined): Record<string, unknown> | null {
  if (!token) return null;
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const payload = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

function claim(claims: Record<string, unknown> | null, ...names: string[]): string | null {
  for (const n of names) {
    const v = claims?.[n];
    if (typeof v === 'string' || typeof v === 'number') return String(v);
  }
  return null;
}

/** A token's subject (`sub`, `user_id` or `uid` of a JWT), or null when it has none readable. */
export function tokenSubject(token: string | null | undefined): string | null {
  return claim(tokenClaims(token), 'sub', 'user_id', 'uid');
}

/**
 * A fingerprint of a token (two 32-bit lanes, 64 bits: cyrb53's mixing), so a
 * token with no readable subject still names one person, and two such tokens
 * all but never collide. Not reversible; the token itself is never kept.
 */
const tokenFingerprint = fingerprint;

/**
 * Who a token signs in, for background serving: its `sub`, else (no readable
 * subject) the token itself, so every change of such a token counts as a new
 * person (the safe side). Empty with no token.
 */
export function tokenIdentity(token: string | null | undefined): string {
  if (!token) return '';
  const claims = tokenClaims(token);
  const sub = claim(claims, 'sub', 'user_id', 'uid');
  if (sub === null) return `token:${tokenFingerprint(token)}`;
  // An embed's token names its minter in `sub`; the end user it acts for is in
  // end_user_provider + end_user_external_id (or end_user_key). Kept as a fingerprint.
  const external = claim(claims, 'end_user_external_id');
  const endUser = external !== null ? `${claim(claims, 'end_user_provider') ?? ''}:${external}` : claim(claims, 'end_user_key');
  return endUser !== null ? `sub:${sub}|eu:${tokenFingerprint(endUser)}` : `sub:${sub}`;
}

/**
 * The person and workspace a client sends as now: its workspace and its
 * token's identity. The runner sends nothing once this differs from the key it
 * started with.
 */
export function backgroundCredentialKey(client: Partial<Pick<DistriClient, 'getTokens' | 'workspaceId'>>, token?: string): string {
  let t = token;
  if (t === undefined) {
    try {
      t = client.getTokens?.().accessToken;
    } catch {
      t = undefined;
    }
  }
  return `${client.workspaceId ?? ''}#${tokenIdentity(t)}`;
}

/**
 * Two credential keys: `same`; `unknown` when `now` has no token but `then`
 * had one (a refresh in progress clears the client's token: not known yet,
 * never another person); else `different` (another workspace, or a token
 * that names someone else).
 */
export function compareCredentialKeys(then: string, now: string): 'same' | 'unknown' | 'different' {
  if (then === now) return 'same';
  const [wsThen, idThen = ''] = then.split('#');
  const [wsNow, idNow = ''] = now.split('#');
  if (wsThen !== wsNow) return 'different';
  if (idNow === '' && idThen !== '') return 'unknown';
  return 'different';
}

/** The outcome of a claim or a renewal. */
export type LeaseOutcome =
  | { held: true; until?: string }
  /** Another instance holds it: retry later, never done (409 `status: "claimed"`, `mine: false`). */
  | { held: false; reason: 'held_elsewhere'; claimedBy?: string; until?: string }
  /** This instance's own claim, whose lease ran out: claim it again (409 `status: "claimed"`, `mine: true`). */
  | { held: false; reason: 'mine'; until?: string }
  /** It closed (409 with any other `status`: completed, expired, canceled). */
  | { held: false; reason: 'closed'; status?: string }
  /** Unknown, or not the caller's to take (404). */
  | { held: false; reason: 'not_found' };

/**
 * What a 409 says (contract r2, B's ruling): read `status`, not `claimed_by`
 * (absent for end users). `status: "claimed"` is held, and `mine` says whose (a
 * missing `mine` is false). A body with no `status` but a lease (`until` or
 * `claimed_by`) is held too: the claim and renew routes before `mine`, and an
 * end user's. `claimed_by` naming this very instance also counts as `mine`
 * until every server sends `mine`. Any other `status` is closed.
 */
function conflictOf(
  payload: Wire | undefined,
  instanceId?: string,
): { held: true; mine: boolean; claimedBy?: string; until?: string } | { held: false; status?: string } {
  const status = str(payload?.status);
  const until = str(payload?.until);
  const by = str(payload?.claimed_by);
  if (status === 'claimed' || (!status && (until || by))) {
    const mine = payload?.mine === true || (!!instanceId && by === instanceId);
    return { held: true, mine, ...(by ? { claimedBy: by } : {}), ...(until ? { until } : {}) };
  }
  return { held: false, ...(status ? { status } : {}) };
}

async function readJson(response: Response): Promise<Wire | undefined> {
  try {
    const text = await response.text();
    const v = text ? JSON.parse(text) : undefined;
    return v && typeof v === 'object' ? (v as Wire) : undefined;
  } catch {
    return undefined;
  }
}

function leaseOutcome(
  status: number,
  payload: Wire | undefined,
  what: string,
  id: string,
  instanceId: string,
  headers?: Pick<Headers, 'get'>,
): LeaseOutcome {
  if (status === 404) return { held: false, reason: 'not_found' };
  if (status === 409) {
    const c = conflictOf(payload, instanceId);
    if (c.held && c.mine) return { held: false, reason: 'mine', ...(c.until ? { until: c.until } : {}) };
    if (c.held) return { held: false, reason: 'held_elsewhere', ...(c.claimedBy ? { claimedBy: c.claimedBy } : {}), ...(c.until ? { until: c.until } : {}) };
    return { held: false, reason: 'closed', ...(c.status ? { status: c.status } : {}) };
  }
  if (status >= 200 && status < 300) return { held: true, ...(str(payload?.until) ? { until: str(payload?.until) } : {}) };
  throw apiError(`Failed to ${what} pending call ${id}: ${status}`, status, payload, headers);
}

/** An ApiError; a 429's carries the wait the server asked for (`retryAfterMs`). */
function apiError(message: string, status: number, payload: Wire | undefined, headers?: Pick<Headers, 'get'>): ApiError {
  const error = new ApiError(message, status, payload);
  if (status === 429) (error as ApiError & { retryAfterMs?: number }).retryAfterMs = retryAfterMs(headers, payload) ?? DEFAULT_RETRY_AFTER_MS;
  return error;
}

/**
 * `GET /v1/pending-calls?kind=client_tool&tools=a,b`: the open background client
 * tool calls the caller may take, for these tools only, newest first. Follows
 * `X-Next-Before` for up to `maxPages` pages. `complete` is false when pages
 * were left unread.
 */
export async function listBackgroundCalls(
  client: Pick<DistriClient, 'fetch'>,
  tools: string[],
  options: { limit?: number; maxPages?: number; headers?: RequestHeaders } = {},
): Promise<{ calls: BackgroundCall[]; complete: boolean }> {
  if (tools.length === 0) return { calls: [], complete: true };
  const limit = options.limit ?? 50;
  const maxPages = options.maxPages ?? 4;
  const calls: BackgroundCall[] = [];
  let before: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const sp = new URLSearchParams({ kind: 'client_tool', tools: tools.join(','), limit: String(limit) });
    if (before) sp.set('before', before);
    const response = await client.fetch(`/pending-calls?${sp.toString()}`, options.headers ? { headers: options.headers } : undefined);
    if (!response.ok) {
      throw apiError(`Failed to list background calls: ${response.status}`, response.status, await readJson(response), response.headers);
    }
    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : [];
    } catch {
      payload = [];
    }
    const rows = Array.isArray(payload) ? payload : [];
    for (const row of rows) {
      const call = backgroundCallFromWire(row);
      // The server filters by tool too; a call for a tool not asked for is never served.
      if (call && tools.includes(call.tool)) calls.push(call);
    }
    before = response.headers.get('X-Next-Before') ?? undefined;
    if (!before || rows.length < limit) return { calls, complete: true };
  }
  return { calls, complete: false };
}

/**
 * How a claim, a renewal or a release is sent again on a 429 (after its
 * `Retry-After`), the network failing or a 5xx: {@link WriteRetryOptions}, for
 * at most 5 minutes by default (a renewal: until its lease would end), or
 * `false` for one try.
 */
export type LeaseRetry = WriteRetryOptions | false;

function lease(
  client: Pick<DistriClient, 'fetch'>,
  op: 'claim' | 'renew' | 'release',
  id: string,
  body: Wire,
  init: RequestInit = {},
  headers?: RequestHeaders,
  retry: LeaseRetry = {},
): Promise<Response> {
  const send = () =>
    client.fetch(
      `/pending-calls/${encodeURIComponent(id)}/${op}`,
      {
        ...init,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      },
      // The retries are here: the client's own would stack on them.
      retry === false ? undefined : { retryAttempts: 0 },
    );
  // Only the request failing on the way is tried again, never an error before it
  // (a token refresh that failed): that one is the caller's to see.
  return retry === false ? send() : sendWithRetry(send, { isRetryableError: isRequestFailure, ...retry });
}

/** `POST /v1/pending-calls/{id}/claim {instance_id, lease_secs}`. */
export async function claimBackgroundCall(
  client: Pick<DistriClient, 'fetch'>,
  id: string,
  instanceId: string,
  leaseSecs = BACKGROUND_CLAIM_LEASE_SECS,
  headers?: RequestHeaders,
  retry?: LeaseRetry,
): Promise<LeaseOutcome> {
  const response = await lease(client, 'claim', id, { instance_id: instanceId, lease_secs: leaseSecs }, {}, headers, retry);
  return leaseOutcome(response.status, await readJson(response), 'claim', id, instanceId, response.headers);
}

/**
 * `POST /v1/pending-calls/{id}/renew {instance_id, lease_secs}`: the holder only.
 * Give `retry.deadline` the end of the lease it renews: a renewal is worth
 * nothing once the lease is over (the runner claims the call again instead).
 */
export async function renewBackgroundCall(
  client: Pick<DistriClient, 'fetch'>,
  id: string,
  instanceId: string,
  leaseSecs = BACKGROUND_CLAIM_LEASE_SECS,
  headers?: RequestHeaders,
  retry?: LeaseRetry,
): Promise<LeaseOutcome> {
  const response = await lease(client, 'renew', id, { instance_id: instanceId, lease_secs: leaseSecs }, {}, headers, retry);
  return leaseOutcome(response.status, await readJson(response), 'renew', id, instanceId, response.headers);
}

/**
 * `POST /v1/pending-calls/{id}/release {instance_id}`: give a held call back.
 * True when this instance held it. `keepalive` lets it finish as the page
 * unloads (best effort, one try). Otherwise sent again on a 429, the network
 * failing or a 5xx (`retry`). Never throws.
 */
export async function releaseBackgroundCall(
  client: Pick<DistriClient, 'fetch'>,
  id: string,
  instanceId: string,
  options: { keepalive?: boolean; headers?: RequestHeaders; retry?: LeaseRetry } = {},
): Promise<boolean> {
  try {
    const response = await lease(
      client,
      'release',
      id,
      { instance_id: instanceId },
      options.keepalive ? { keepalive: true } : {},
      options.headers,
      options.keepalive ? false : options.retry,
    );
    if (!response.ok) return false;
    return (await readJson(response))?.released === true;
  } catch {
    return false;
  }
}

/**
 * How a completion ended.
 * - `completed`, or `duplicate`: an earlier try of the same result went through;
 * - `closed`: answered first by someone else, expired or canceled (409); done;
 * - `lost`: unknown, or not the caller's to take (404), or `signal` aborted; done;
 * - `held_elsewhere`: another instance holds the claim (409 `claimed`, `mine: false`);
 *   not done: a later list may take it after a release or the lease running out;
 * - `mine`: this instance's own claim, whose lease ran out (409 `claimed`, `mine: true`):
 *   claim it again and send the same result.
 */
export type BackgroundCompleteOutcome = 'completed' | 'duplicate' | 'closed' | 'lost' | 'held_elsewhere' | 'mine';

const wait = sleep;

/**
 * Retries of `complete` (the result is the one write a client must not lose):
 * after a network error or a 5xx, `attempts` tries; after a 429, its
 * `Retry-After` (plus jitter), uncounted. All within `totalMs`.
 */
export interface BackgroundCompleteRetry {
  /** Attempts in total after network errors and 5xx (default 4: waits of 1, 2 and 4 s). */
  attempts?: number;
  baseDelayMs?: number;
  /** The longest the tries go on, 429s included (ms, default 300 000: 5 minutes). */
  totalMs?: number;
}

/**
 * `POST /v1/pending-calls/{id}/complete {result, instance_id?}`. `instanceId`
 * is the claim's holder (a look-up); a card's answer sends none. A 409
 * `{status: "completed"}` after a retry of a call this instance holds is its
 * own first try (only the holder may complete it): `duplicate`. Once `signal`
 * aborts (the call was given back, or the person signed out), no further try
 * is sent: `lost`.
 */
export async function completeBackgroundCall(
  client: Pick<DistriClient, 'fetch'>,
  id: string,
  result: unknown,
  options: {
    instanceId?: string;
    retry?: BackgroundCompleteRetry;
    signal?: AbortSignal;
    /** A resend of a result an earlier round may already have delivered. */
    resend?: boolean;
    /** Send as the page unloads (one try). */
    keepalive?: boolean;
    /**
     * Asked before each try: the headers to send it with (the exact token checked),
     * or null to send nothing more (`lost`): the person or workspace changed.
     */
    authorize?: () => Promise<RequestHeaders | null>;
  } = {},
): Promise<BackgroundCompleteOutcome> {
  const signal = options.signal;
  const attempts = options.keepalive ? 1 : Math.max(1, options.retry?.attempts ?? 4);
  const baseDelayMs = options.retry?.baseDelayMs ?? 1000;
  const bound = Date.now() + (options.retry?.totalMs ?? WRITE_RETRY_TOTAL_MS);
  let rateLimited = 0;
  const body = JSON.stringify({ result: result === undefined ? null : result, ...(options.instanceId ? { instance_id: options.instanceId } : {}) });
  let lastError: unknown;
  let authRetried = false;
  let sentAuth: RequestHeaders = {};
  /** After a 401: the token refused, which a retry must not send again. */
  let refused: string | undefined;
  let refusal: ApiError | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) return 'lost';
    let response: Response;
    let auth: RequestHeaders | null;
    try {
      auth = options.authorize ? await options.authorize() : {};
    } catch (e) {
      lastError = e;
      if (attempt < attempts) {
        await wait(backoffMs(attempt, baseDelayMs * 2, Number.POSITIVE_INFINITY), signal);
        continue;
      }
      throw e;
    }
    if (auth && refused !== undefined) {
      // The refreshed token is the one refused (an embed's cached token): don't resend it.
      if (auth.Authorization === refused) throw new TokenRefusedError(refusal);
      refused = undefined;
    }
    try {
      if (auth) sentAuth = auth;
      if (auth === null || signal?.aborted) return 'lost';
      response = await client.fetch(`/pending-calls/${encodeURIComponent(id)}/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body,
        ...(options.keepalive ? { keepalive: true } : {}),
      });
    } catch (e) {
      lastError = e;
      if (attempt < attempts) {
        await wait(backoffMs(attempt, baseDelayMs * 2, Number.POSITIVE_INFINITY), signal);
        continue;
      }
      throw e;
    }
    if (response.ok) return 'completed';
    const payload = await readJson(response);
    if (response.status === 401 && options.authorize && sentAuth.Authorization && !authRetried) {
      // A checked token the server refused (skew, a rotated key): once more with the
      // refreshed one (authorize checks it again); a second 401 ends the call.
      authRetried = true;
      refused = sentAuth.Authorization;
      refusal = new ApiError(`Failed to complete pending call ${id}: 401`, 401, payload);
      attempt--;
      continue;
    }
    if (response.status === 404) return 'lost';
    if (response.status === 429) {
      // Rate limited (every tab of this person shares the bucket): wait what the
      // server asks, plus jitter, uncounted, as long as the bound allows.
      const asked = retryAfterMs(response.headers, payload);
      rateLimited += 1;
      const delay = asked !== undefined ? jitterAfter(asked) : backoffMs(rateLimited, baseDelayMs, 30_000);
      lastError = apiError(`Failed to complete pending call ${id}: 429`, 429, payload, response.headers);
      if (options.keepalive || Date.now() + delay > bound) throw lastError;
      await wait(delay, signal);
      attempt--;
      continue;
    }
    if (response.status === 409) {
      const c = conflictOf(payload, options.instanceId);
      if (c.held) return c.mine ? 'mine' : 'held_elsewhere';
      // Only the holder may complete a held call: a 409 completed after an earlier
      // try (or round) of ours is that try having gone through.
      if (c.status === 'completed' && options.instanceId && (attempt > 1 || options.resend)) return 'duplicate';
      return 'closed';
    }
    lastError = new ApiError(`Failed to complete pending call ${id}: ${response.status}`, response.status, payload);
    if (response.status >= 500 && attempt < attempts && Date.now() + baseDelayMs * 2 ** (attempt - 1) <= bound) {
      await wait(backoffMs(attempt, baseDelayMs * 2, Number.POSITIVE_INFINITY), signal);
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

// ============================================================
// The runner
// ============================================================

/** What a background tool needs: a name, the opt-in, and a handler or a card. */
export interface BackgroundToolSpec {
  name: string;
  /** Opts the tool in: background tasks may use it. Tools without it are never served here. */
  background?: boolean;
  /** The tool waits on a person: a card, never run unattended. */
  waitsOnPerson?: ToolWaitsOnPerson;
  /** The wire spelling of {@link waitsOnPerson}; either is read. */
  waits_on_person?: ToolWaitsOnPerson;
  /**
   * Runs a look-up. The second argument's `signal` aborts when the claim is
   * lost or the runner stops; the result is then thrown away.
   */
  handler?: (input: any, context?: BackgroundRunContext) => unknown;
}

export interface BackgroundRunContext {
  call: BackgroundCall;
  signal: AbortSignal;
}

/** A call that waits on a person, as a card shows it. */
export interface BackgroundCard {
  call: BackgroundCall;
  /**
   * `waiting` for an answer; `sending` one; `answered` here; `closed`: answered
   * elsewhere (`answeredBy`), expired or canceled.
   */
  status: 'waiting' | 'sending' | 'answered' | 'closed';
  answeredBy?: string;
  error?: Error;
}

/** A look-up this tab ran, for a line such as "lookup_customer ran here 10:02". */
export interface BackgroundRun {
  call: BackgroundCall;
  /** RFC 3339. */
  at: string;
  outcome: BackgroundCompleteOutcome | 'failed' | 'claim_lost';
}

export interface BackgroundCallsState {
  /** Look-ups this tab holds and is running now. */
  running: BackgroundCall[];
  /** Calls waiting on this person, as cards (the newest first). */
  cards: BackgroundCard[];
  /** The last look-ups this tab ran (the newest first, at most 20). */
  recent: BackgroundRun[];
}

/** A feed of events; `null` is a tick to re-read everything (a reconnect, a poll). */
export interface BackgroundEventSource {
  subscribe(listener: (event: TaskEvent | null) => void): () => void;
  /**
   * The credential key ({@link backgroundCredentialKey}) the stream now open was
   * opened with. When given, the runner takes nothing from an event unless it is
   * the key the runner started with: a stream signed in as someone else.
   */
  streamKey?: () => string | undefined;
}

/** Where `pagehide` and `pageshow` are heard; `window` in a browser. */
export type UnloadTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>;

export interface BackgroundCallRunnerOptions {
  client: BackgroundCallsClient;
  /** The app's tools; only those with `background: true` are served. */
  tools: BackgroundToolSpec[];
  /** This tab's id on claims (default: a new uuid). */
  instanceId?: string;
  /** Claim lease in seconds (default 120). */
  leaseSecs?: number;
  /** Renew a held claim this often (ms, default 40 000). */
  renewEveryMs?: number;
  /**
   * The live feed. Default: the runner's own `client.subscribeEvents`, reopened
   * with backoff. `DistriProvider` passes the task hooks' shared stream.
   */
  events?: BackgroundEventSource;
  /** Re-read the list this often as a safety net (ms, default 60 000; 0 = never). */
  pollMs?: number;
  /** Default `window` when there is one; `null` listens to nothing. */
  unloadTarget?: UnloadTarget | null;
  onChange?: (state: BackgroundCallsState) => void;
  /** Retries of a completion after a network error or a 5xx. */
  completeRetry?: BackgroundCompleteRetry;
  /**
   * When those retries run out, send the same result again this many rounds in all
   * (default 5), this far apart (default 30 000 ms), still holding the claim.
   */
  resendRounds?: number;
  resendEveryMs?: number;
  /** A list, claim or completion failed (never a lost claim, which is quiet). */
  onError?: (error: unknown, call?: BackgroundCall) => void;
  /**
   * How claims, renewals and releases are sent again on a 429, the network
   * failing or a 5xx (default: for up to 5 minutes; a renewal only until its
   * lease would end). `false`: one try each.
   */
  leaseRetry?: LeaseRetry;
}

interface Held {
  call: BackgroundCall;
  abort: AbortController;
  renewTimer?: ReturnType<typeof setInterval>;
  /** A result waiting to be sent again (after a network error or a 5xx). */
  resendTimer?: ReturnType<typeof setTimeout>;
  /** The handler's result, once it has one (sent, or waiting for a resend). */
  result?: { value: unknown };
  /** A completion is on its way: a renewal now would race it. */
  sending?: boolean;
  /** Our lapsed lease could not be claimed again (the network, a 5xx): try on the next renewal tick. */
  needsReclaim?: boolean;
  /** Re-claims since the lease was last confirmed; bounded (resendRounds). */
  reclaimTries: number;
  /** When the lease last confirmed ends (epoch ms): a renewal never retries past it. */
  leaseUntil: number;
  /** A renewal is on its way (with its retries): the next tick does not stack another. */
  renewing?: boolean;
  /** The last renewal failed after its retries. */
  renewFailed?: boolean;
  /** The result to send once the call is claimed again, and its round. */
  pendingResend?: { result: unknown; round: number };
  lost: boolean;
}

/**
 * A 401, and the refresh handed back the same token (an embed's cached one):
 * not a refusal of the result, so a passing error. The result is held and sent
 * again later (bounded by `resendRounds`), each time under the same check.
 */
export class TokenRefusedError extends Error {
  constructor(readonly cause: unknown) {
    super('The server refused the token, and the refresh handed back the same one');
    this.name = 'TokenRefusedError';
  }
}

/** A network error, a 429 or a 5xx: the same result may go through later. */
function isTransient(e: unknown): boolean {
  return !(e instanceof ApiError) || e.statusCode >= 500 || e.statusCode === 429;
}

/** When a lease ends: the server's `until`, else `leaseSecs` from now. */
function leaseEnd(until: string | undefined, leaseSecs: number): number {
  const at = until ? Date.parse(until) : NaN;
  return Number.isFinite(at) ? at : Date.now() + leaseSecs * 1000;
}

/** A renewal stops retrying this long before its lease ends, so it never outlives it. */
const RENEW_MARGIN_MS = 2_000;

/** Aborts when either does. */
function anySignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (a.aborted) return a;
  if (b.aborted) return b;
  const c = new AbortController();
  const stop = () => c.abort();
  a.addEventListener('abort', stop, { once: true });
  b.addEventListener('abort', stop, { once: true });
  return c.signal;
}

/** At most this many call ids are remembered as done; then the oldest go. */
const DONE_MAX = 1000;
/** At most this many answered or closed cards are kept; then the oldest go. */
const SETTLED_CARDS_MAX = 50;

function isBackground(tool: BackgroundToolSpec): boolean {
  return tool.background === true;
}

function toolWaitsOnPerson(tool: BackgroundToolSpec): ToolWaitsOnPerson | undefined {
  return waitsOnPersonOf(tool.waitsOnPerson ?? tool.waits_on_person);
}

const RECENT_MAX = 20;

/**
 * Serves the background client tool calls a tab may take: lists them, follows
 * the feed, claims and runs look-ups, keeps cards for those that wait on a
 * person, and completes them. One per tab; `DistriProvider` makes it.
 */
export class BackgroundCallRunner {
  readonly instanceId: string;
  private client: BackgroundCallsClient;
  private tools = new Map<string, BackgroundToolSpec>();
  private leaseSecs: number;
  private renewEveryMs: number;
  private pollMs: number;
  private events?: BackgroundEventSource;
  private unloadTarget: UnloadTarget | null;
  private onChange?: (state: BackgroundCallsState) => void;
  private onError?: (error: unknown, call?: BackgroundCall) => void;
  private completeRetry?: BackgroundCompleteRetry;
  private resendRounds: number;
  private resendEveryMs: number;
  private leaseRetry: LeaseRetry;
  /** Aborted on stop: claims retrying then send nothing more. */
  private life = new AbortController();
  /** Aborted on halt (another person, a sign-out): releases still retrying stop too. */
  private haltAbort = new AbortController();
  /** No list before this (epoch ms): a 429 asked to wait. */
  private listPausedUntil = 0;
  private listRetryTimer?: ReturnType<typeof setTimeout>;
  /** The page is going away (pagehide): take nothing new until it shows again. */
  private unloading = false;
  /** The client's workspace and person when serving started (see {@link backgroundCredentialKey}). */
  private credentialKey?: string;
  /** They changed in place: nothing more is sent until the runner starts again. */
  private halted = false;
  /** Started with no token known yet (and no fixed header seen to stand for one). */
  private keyPending = false;

  private held = new Map<string, Held>();
  /** Claims being asked for now, so an event and a list never claim twice. */
  private claiming = new Set<string>();
  private cardsById = new Map<string, BackgroundCard>();
  /** Calls this tab finished or saw close: never taken again. */
  private done = new Set<string>();
  private recentRuns: BackgroundRun[] = [];
  private started = false;
  private unsubscribe?: () => void;
  private pollTimer?: ReturnType<typeof setInterval>;
  private ownStream?: { abort: AbortController; retry?: ReturnType<typeof setTimeout>; key?: string };
  private listing?: Promise<void>;
  private listAgain = false;
  private snapshot: BackgroundCallsState = { running: [], cards: [], recent: [] };

  constructor(options: BackgroundCallRunnerOptions) {
    this.client = options.client;
    this.instanceId = options.instanceId ?? `tab-${uuid()}`;
    this.leaseSecs = options.leaseSecs ?? BACKGROUND_CLAIM_LEASE_SECS;
    this.renewEveryMs = options.renewEveryMs ?? BACKGROUND_RENEW_EVERY_MS;
    this.pollMs = options.pollMs ?? 60_000;
    this.events = options.events;
    this.unloadTarget =
      options.unloadTarget !== undefined
        ? options.unloadTarget
        : typeof window !== 'undefined' && typeof window.addEventListener === 'function'
          ? window
          : null;
    this.onChange = options.onChange;
    this.onError = options.onError;
    this.completeRetry = options.completeRetry;
    this.resendRounds = Math.max(1, options.resendRounds ?? 5);
    this.resendEveryMs = options.resendEveryMs ?? 30_000;
    this.leaseRetry = options.leaseRetry ?? {};
    this.setTools(options.tools);
  }

  /** The tools served: only those with `background: true`. */
  setTools(tools: BackgroundToolSpec[]): void {
    const before = [...this.tools.keys()].sort().join(',');
    this.tools = new Map(tools.filter(isBackground).map((t) => [t.name, t]));
    const after = [...this.tools.keys()].sort().join(',');
    if (this.started && before !== after) void this.refresh();
  }

  /** The tool names this tab serves. */
  get toolNames(): string[] {
    return [...this.tools.keys()];
  }

  get state(): BackgroundCallsState {
    return this.snapshot;
  }

  /** Lists what waits, follows the feed and listens for the tab closing. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.halted = false;
    this.life = new AbortController();
    this.haltAbort = new AbortController();
    this.credentialKey = backgroundCredentialKey(this.client);
    // Started while a refresh had cleared the token: the first token seen is the person's.
    this.keyPending = this.credentialKey.endsWith('#');
    if (this.events) {
      this.unsubscribe = this.events.subscribe((ev) => this.onEvent(ev));
    } else {
      this.openOwnStream(1000);
    }
    if (this.pollMs > 0) this.pollTimer = setInterval(() => void this.refresh(), this.pollMs);
    this.unloadTarget?.addEventListener('pagehide', this.onUnload);
    this.unloadTarget?.addEventListener('pageshow', this.onShow);
    void this.refresh();
  }

  /**
   * Stops following, gives back every call this tab holds (the result of a
   * tool still running is thrown away) and clears the cards. Called on
   * unmount, sign-out and a change of person.
   */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.life.abort();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (this.listRetryTimer) clearTimeout(this.listRetryTimer);
    this.listRetryTimer = undefined;
    if (this.ownStream) {
      this.ownStream.abort.abort();
      if (this.ownStream.retry) clearTimeout(this.ownStream.retry);
      this.ownStream = undefined;
    }
    this.unloadTarget?.removeEventListener('pagehide', this.onUnload);
    this.unloadTarget?.removeEventListener('pageshow', this.onShow);
    const held = [...this.held.values()];
    // The client may already send as the next person or workspace: then give nothing back
    // under their credentials (the leases run out instead).
    const mayRelease = this.credentialsHold();
    for (const h of held) this.drop(h);
    // A stopped runner shows nothing: its cards were for the person it served.
    this.cardsById.clear();
    this.emit();
    if (!mayRelease || held.length === 0) return;
    const auth = await this.authorize().catch(() => null);
    if (!auth) return;
    await Promise.all(held.map((h) => releaseBackgroundCall(this.client, h.call.callId, this.instanceId, { headers: auth, retry: this.releaseRetry() })));
  }

  /** The client still sends as the person and workspace serving started with. */
  private credentialsHold(): boolean {
    if (this.halted) return false;
    if (this.credentialKey === undefined || this.keyPending) return true;
    // No token right now (a refresh in progress) is not known yet, never another person.
    return compareCredentialKeys(this.credentialKey, backgroundCredentialKey(this.client)) !== 'different';
  }

  /**
   * Before a request: waits for the client's token (a refresh in progress), checks
   * that it names the person and workspace serving started with, and returns the
   * headers to send with exactly that token (the client never replaces a set
   * `Authorization`, also on its 401 retry). Null: someone else now; the runner
   * halts and nothing is sent. Throws (a passing error: try later) when no token
   * can be had yet.
   */
  private async authorize(): Promise<RequestHeaders | null> {
    if (this.halted) return null;
    if (this.client.ensureAccessToken) {
      try {
        await this.client.ensureAccessToken();
      } catch (e) {
        throw new Error(`No token yet: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (this.halted) return null;
    return this.checkToken(true);
  }

  /**
   * Sends one request with the checked headers. A 401 on a checked token (clock
   * skew, a rotated key: the client refreshes on it but resends the header it was
   * given) is tried once more with the refreshed token, its identity checked again;
   * a second 401 is thrown. Null: someone else now, nothing sent.
   */
  private async withAuth<T>(send: (auth: RequestHeaders) => Promise<T>): Promise<T | null> {
    const auth = await this.authorize();
    if (!auth) return null;
    try {
      return await send(auth);
    } catch (e) {
      if (!(e instanceof ApiError && e.statusCode === 401) || !auth.Authorization) throw e;
      const fresh = await this.authorize();
      if (!fresh) return null;
      // The same token again (an embed's cached token): a resend would only be refused too.
      if (fresh.Authorization === auth.Authorization) throw new TokenRefusedError(e);
      return await send(fresh);
    }
  }

  /** The same check with the token the client holds now (the page is going: no waiting). */
  private authorizeNow(): RequestHeaders | null {
    if (this.halted) return null;
    try {
      return this.checkToken(false);
    } catch {
      return null;
    }
  }

  private checkToken(mayThrow: boolean): RequestHeaders | null {
    let token: string | undefined;
    try {
      token = this.client.getTokens?.().accessToken || undefined;
    } catch {
      token = undefined;
    }
    const now = backgroundCredentialKey(this.client, token ?? '');
    if (this.keyPending && token && this.credentialKey && now.split('#')[0] === this.credentialKey.split('#')[0]) {
      this.credentialKey = now;
      this.keyPending = false;
    }
    const verdict = this.credentialKey === undefined ? 'same' : compareCredentialKeys(this.credentialKey, now);
    if (verdict === 'different') {
      this.halt();
      return null;
    }
    if (verdict === 'unknown') {
      if (mayThrow) throw new Error('No token yet: the client is refreshing it');
      return null;
    }
    const workspaceId = this.client.workspaceId;
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
    };
  }

  /**
   * Asked before every request: false (and the runner halts) once the shared
   * client sends as someone else, before React stops the runner.
   */
  private guard(): boolean {
    if (this.credentialsHold()) return true;
    if (!this.halted) this.halt();
    return false;
  }

  /** The person or workspace changed in place: forget everything, send nothing (no release either). */
  private halt(): void {
    this.halted = true;
    // Claims and releases still retrying stop: they would go on with the previous person's token.
    this.life.abort();
    this.haltAbort.abort();
    for (const h of [...this.held.values()]) this.drop(h);
    this.cardsById.clear();
    this.emit();
  }

  /** Gives a held call back, unless the client now sends as someone else. */
  private release(callId: string, keepalive = false): void {
    if (!this.guard()) return;
    if (keepalive) {
      const auth = this.authorizeNow();
      if (auth) void releaseBackgroundCall(this.client, callId, this.instanceId, { keepalive: true, headers: auth });
      return;
    }
    void this.authorize()
      .catch(() => null)
      .then((auth) => auth && releaseBackgroundCall(this.client, callId, this.instanceId, { headers: auth, retry: this.releaseRetry() }));
  }

  /** The tab is closing: give back what it holds, with `keepalive` (best effort). */
  private onUnload = (): void => {
    this.unloading = true;
    // The token the client holds now, checked (no waiting as the page goes; none
    // during a refresh: the leases run out instead).
    const auth = this.guard() ? this.authorizeNow() : null;
    for (const h of [...this.held.values()]) {
      // A result this tab has (waiting for a resend or a re-claim, or on its way now)
      // goes once more, with keepalive, before the release. Best effort: no token
      // refresh as the page goes, and a keepalive body is at most 64 KB.
      const waiting = h.result;
      this.drop(h);
      if (!auth) continue;
      const release = () => releaseBackgroundCall(this.client, h.call.callId, this.instanceId, { keepalive: true, headers: auth });
      if (waiting) {
        void completeBackgroundCall(this.client, h.call.callId, waiting.value, {
          instanceId: this.instanceId,
          keepalive: true,
          resend: true,
          authorize: async () => auth,
        })
          .catch(() => 'lost')
          .finally(release);
      } else {
        void release();
      }
    }
  };

  /** The page shows again (back from the back-forward cache): serve again. */
  private onShow = (): void => {
    if (!this.unloading) return;
    this.unloading = false;
    void this.refresh();
  };

  /** Re-reads the open calls; at most one list runs at a time. */
  refresh(): Promise<void> {
    if (!this.started) return Promise.resolve();
    // Rate limited (a 429 here, or anywhere on this client or its other tabs):
    // one list when the wait is over, never a stack of them.
    const limited = Math.max(this.listPausedUntil - Date.now(), rateLimitedForMs(this.client));
    if (limited > 0) {
      if (!this.listRetryTimer) {
        this.listRetryTimer = setTimeout(() => {
          this.listRetryTimer = undefined;
          void this.refresh();
        }, limited);
      }
      return Promise.resolve();
    }
    if (this.listing) {
      this.listAgain = true;
      return this.listing;
    }
    this.listing = (async () => {
      do {
        this.listAgain = false;
        await this.listOnce();
      } while (this.listAgain && this.started);
    })().finally(() => {
      this.listing = undefined;
    });
    return this.listing;
  }

  private async listOnce(): Promise<void> {
    const names = this.toolNames;
    if (names.length === 0) {
      this.reconcileCards(new Set(), true);
      return;
    }
    if (!this.guard()) return;
    let result: { calls: BackgroundCall[]; complete: boolean };
    try {
      const listed = await this.withAuth((auth) => listBackgroundCalls(this.client, names, { headers: auth }));
      if (!listed) return;
      result = listed;
    } catch (e) {
      const asked = retryAfterOfError(e);
      if (asked !== undefined) this.listPausedUntil = Date.now() + asked;
      this.onError?.(e);
      return;
    }
    if (!this.started || !this.guard()) return;
    for (const call of result.calls) this.take(call);
    this.reconcileCards(new Set(result.calls.map((c) => c.callId)), result.complete);
  }

  /** A card whose call is no longer open closed elsewhere (answered, expired, canceled). */
  private reconcileCards(open: Set<string>, complete: boolean): void {
    if (!complete) return;
    let changed = false;
    for (const card of this.cardsById.values()) {
      if (card.status === 'waiting' && !open.has(card.call.callId)) {
        card.status = 'closed';
        this.markDone(card.call.callId);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /** The key the stream this runner follows was opened with. */
  private streamKey(): string | undefined {
    if (this.events) return this.events.streamKey ? this.events.streamKey() : this.credentialKey;
    return this.ownStream?.key;
  }

  private onEvent(ev: TaskEvent | null): void {
    if (!this.started) return;
    if (ev === null) {
      void this.refresh();
      return;
    }
    if (!ev.type.startsWith('client_tool.')) return;
    // Only from a stream signed in as the person and workspace this runner serves: a
    // stream opened before a switch carries the previous person's calls.
    if (!this.guard() || this.streamKey() !== this.credentialKey) return;
    const fields = eventFields(ev);
    const callId = str(fields.call_id);
    if (!callId) return;
    if (ev.type === CLIENT_TOOL_WAITING) {
      const call = backgroundCallFromWire(fields);
      if (call) this.take(call);
    } else if (ev.type === CLIENT_TOOL_CLAIMED) {
      const by = str(fields.by);
      const h = this.held.get(callId);
      // Another tab took it over (our lease ran out): stop, send nothing.
      if (h && by && by !== this.instanceId) this.lose(h);
    } else if (ev.type === CLIENT_TOOL_CLOSED) {
      this.closed(callId, str(fields.answered_by));
    }
  }

  /** A waiting call: a card when it waits on a person, else claim and run it. */
  private take(call: BackgroundCall): void {
    const tool = this.tools.get(call.tool);
    if (!tool || this.done.has(call.callId) || this.unloading || this.halted) return;
    const waitsOnPerson = toolWaitsOnPerson(tool) ?? call.waitsOnPerson;
    if (waitsOnPerson) {
      const existing = this.cardsById.get(call.callId);
      if (existing) {
        existing.call = { ...existing.call, ...call, waitsOnPerson };
      } else {
        this.cardsById.set(call.callId, { call: { ...call, waitsOnPerson }, status: 'waiting' });
      }
      this.emit();
      return;
    }
    if (this.held.has(call.callId) || this.claiming.has(call.callId)) return;
    // Held by another tab whose lease still runs (an end user sees no claimed_by, only
    // claimed_until; a call this tab holds is in `held`): its claim would only answer 409.
    if (call.claimedBy !== this.instanceId && call.claimedUntil && Date.parse(call.claimedUntil) > Date.now()) {
      return;
    }
    if (!tool.handler) return;
    void this.claimAndRun(call, tool);
  }

  private async claimAndRun(call: BackgroundCall, tool: BackgroundToolSpec): Promise<void> {
    if (!this.guard()) return;
    this.claiming.add(call.callId);
    let outcome: LeaseOutcome;
    try {
      const claimed = await this.withAuth((auth) =>
        claimBackgroundCall(this.client, call.callId, this.instanceId, this.leaseSecs, auth, this.claimRetry()),
      );
      if (!claimed) return;
      outcome = claimed;
    } catch (e) {
      this.onError?.(e, call);
      return;
    } finally {
      this.claiming.delete(call.callId);
    }
    if (!outcome.held && outcome.reason !== 'mine') {
      // Another tab holds it (a later list may take it), or the call closed (done).
      if (outcome.reason !== 'held_elsewhere') this.markDone(call.callId);
      return;
    }
    if (!this.started || this.unloading || this.halted) {
      // Stopped, or the page went away, while the claim was on its way: give it back, run nothing.
      if (!this.started && !this.credentialsHold()) return;
      this.release(call.callId, this.unloading);
      return;
    }
    const h: Held = {
      call,
      abort: new AbortController(),
      lost: false,
      reclaimTries: 0,
      leaseUntil: leaseEnd(outcome.held ? outcome.until : undefined, this.leaseSecs),
    };
    this.held.set(call.callId, h);
    h.renewTimer = setInterval(() => void this.renew(h), this.renewEveryMs);
    this.emit();

    let result: unknown;
    try {
      result = await tool.handler!(call.input, { call, signal: h.abort.signal });
    } catch (e) {
      // The run sees that the tool failed, never the raw error (it may name the app's
      // internals); the error itself stays in this tab (onError).
      result = { success: false, error: BACKGROUND_TOOL_FAILED };
      this.onError?.(e, call);
    }
    if (h.lost || this.held.get(call.callId) !== h) {
      // The claim was lost or given back while it ran: the result is never sent.
      return;
    }
    await this.sendResult(h, result, 1);
  }

  /**
   * Sends a look-up's result while holding its claim. A network error or a 5xx
   * after the retries keeps the claim (still renewed) and the result, and sends
   * the same result again later: the handler never runs twice. A refusal (a 4xx
   * other than 404/409), or the last round failing, ends the call here for good.
   */
  private async sendResult(h: Held, result: unknown, round: number): Promise<void> {
    const call = h.call;
    if (h.lost || this.held.get(call.callId) !== h || !this.started) return;
    h.result = { value: result };
    h.resendTimer = undefined;
    if (h.needsReclaim) {
      // Our lease lapsed and is not claimed again yet: the renewal tick sends it once it is.
      h.pendingResend = { result, round };
      return;
    }
    let done: BackgroundCompleteOutcome;
    h.sending = true;
    try {
      done = await completeBackgroundCall(this.client, call.callId, result, {
        instanceId: this.instanceId,
        retry: this.completeRetry,
        signal: h.abort.signal,
        resend: round > 1,
        authorize: () => this.authorize(),
      });
    } catch (e) {
      h.sending = false;
      if (h.lost || this.held.get(call.callId) !== h) return;
      this.onError?.(e, call);
      if (isTransient(e) && round < this.resendRounds) {
        this.scheduleResend(h, result, round + 1);
        return;
      }
      // Never run again in this tab: the server refused the result, or it could not
      // be sent. The claim goes back; another tab may still serve the call before its
      // deadline.
      this.giveUp(h);
      return;
    }
    h.sending = false;
    // Given back or stopped while it was being sent: whoever dropped it has said so.
    if (h.abort.signal.aborted && this.held.get(call.callId) !== h) return;
    if (done === 'mine') {
      // Our own lease ran out while the result waited: claim it again and send the same result.
      if (round >= this.resendRounds + 1) return this.giveUp(h);
      if (await this.reclaim(h)) return this.sendResult(h, result, round + 1);
      // Not claimed again yet (the network): kept, with its result, for the next renewal tick.
      if (h.needsReclaim && !h.lost && this.held.get(call.callId) === h) h.pendingResend = { result, round: round + 1 };
      return;
    }
    if (done === 'held_elsewhere') {
      // Another tab holds it now: drop our result, never mark it done here.
      this.lose(h);
      return;
    }
    this.drop(h);
    this.markDone(call.callId);
    this.record(call, done);
    this.emit();
  }

  private scheduleResend(h: Held, result: unknown, round: number): void {
    h.resendTimer = setTimeout(() => void this.sendResult(h, result, round), this.resendEveryMs);
  }

  private giveUp(h: Held): void {
    this.drop(h);
    this.markDone(h.call.callId);
    this.record(h.call, 'failed');
    this.emit();
    this.release(h.call.callId);
  }

  /**
   * Claims a call this instance held again, after its lease ran out. True when
   * it holds it again. A network error or a 5xx keeps the call and its result
   * (`needsReclaim`: the next renewal tick tries again); only another holder, a
   * close or a 404 lets it go. At most `resendRounds` tries in a row, then the
   * call is given up here (never run again).
   */
  private async reclaim(h: Held): Promise<boolean> {
    if (h.reclaimTries >= this.resendRounds) {
      this.giveUp(h);
      return false;
    }
    h.reclaimTries += 1;
    if (!this.guard()) return false;
    let outcome: LeaseOutcome;
    try {
      const claimed = await this.withAuth((auth) =>
        claimBackgroundCall(this.client, h.call.callId, this.instanceId, this.leaseSecs, auth, this.claimRetry(h.abort.signal)),
      );
      if (!claimed) return false;
      outcome = claimed;
    } catch (e) {
      if (h.lost || this.held.get(h.call.callId) !== h) return false;
      this.onError?.(e, h.call);
      if (isTransient(e)) {
        h.needsReclaim = true;
        return false;
      }
      // Refused (a 4xx other than 404/409): not ours to finish.
      this.giveUp(h);
      return false;
    }
    if (h.lost || this.held.get(h.call.callId) !== h) return false;
    if (outcome.held || outcome.reason === 'mine') {
      h.needsReclaim = false;
      h.renewFailed = false;
      if (outcome.held) h.leaseUntil = leaseEnd(outcome.until, this.leaseSecs);
      return true;
    }
    if (outcome.reason !== 'held_elsewhere') this.markDone(h.call.callId);
    this.lose(h);
    return false;
  }

  /** A release's retries: stopped by a halt (never by stop, which gives calls back). */
  private releaseRetry(): LeaseRetry {
    return this.leaseRetry === false ? false : { ...this.leaseRetry, signal: this.haltAbort.signal };
  }

  /** A claim's retries: the runner's, stopped when the runner stops (or `signal`: the call is dropped). */
  private claimRetry(signal?: AbortSignal): LeaseRetry {
    if (this.leaseRetry === false) return false;
    return { ...this.leaseRetry, signal: signal ? anySignal(this.life.signal, signal) : this.life.signal };
  }

  /**
   * Renews a held claim. Retries (a 429, the network, a 5xx) stop before the
   * lease ends: a renewal never outlives the 120 s claim. When every try
   * failed and the lease is over, the call is marked to be claimed again on
   * the next tick: if no other tab took it meanwhile, this tab keeps running it
   * and sends its result; if one did, this tab's run is dropped (its result is
   * never sent) and that tab serves the call.
   */
  private async renew(h: Held): Promise<void> {
    if (h.lost || this.held.get(h.call.callId) !== h || h.sending || h.renewing) return;
    h.renewing = true;
    try {
      await this.renewOnce(h);
    } finally {
      h.renewing = false;
    }
  }

  private async renewOnce(h: Held): Promise<void> {
    // The lease is over and its last renewal failed: claim the call again instead of renewing past it.
    if (!h.needsReclaim && h.renewFailed && Date.now() >= h.leaseUntil - RENEW_MARGIN_MS) h.needsReclaim = true;
    if (h.needsReclaim) {
      if (!(await this.reclaim(h))) return;
      const pending = h.pendingResend;
      h.pendingResend = undefined;
      if (pending) await this.sendResult(h, pending.result, pending.round);
      return;
    }
    if (!this.guard()) return;
    let outcome: LeaseOutcome;
    const retry: LeaseRetry =
      this.leaseRetry === false ? false : { ...this.leaseRetry, deadline: h.leaseUntil - RENEW_MARGIN_MS, signal: h.abort.signal };
    try {
      const renewed = await this.withAuth((auth) => renewBackgroundCall(this.client, h.call.callId, this.instanceId, this.leaseSecs, auth, retry));
      if (!renewed) return;
      outcome = renewed;
    } catch (e) {
      if (h.lost || this.held.get(h.call.callId) !== h) return;
      // Every try failed (the network, a 429, a 5xx). While the lease runs the
      // next tick tries again; once it is over, claim the call again instead.
      this.onError?.(e, h.call);
      h.renewFailed = true;
      if (Date.now() >= h.leaseUntil - RENEW_MARGIN_MS) h.needsReclaim = true;
      return;
    }
    if (h.lost || this.held.get(h.call.callId) !== h) return;
    h.renewFailed = false;
    if (outcome.held) {
      h.reclaimTries = 0;
      h.leaseUntil = leaseEnd(outcome.until, this.leaseSecs);
      return;
    }
    if (outcome.reason === 'mine') {
      // Our own lease ran out (a long resend, a sleeping laptop): claim it again.
      await this.reclaim(h);
      return;
    }
    if (outcome.reason === 'closed' || outcome.reason === 'not_found') this.markDone(h.call.callId);
    this.lose(h);
  }

  /** The claim is gone (409 or 404): stop quietly, send nothing. */
  private lose(h: Held): void {
    if (h.lost) return;
    h.lost = true;
    this.drop(h);
    this.record(h.call, 'claim_lost');
    this.emit();
  }

  /** Forget a held call: no more renewals, abort its handler. */
  private drop(h: Held): void {
    if (h.renewTimer) clearInterval(h.renewTimer);
    h.renewTimer = undefined;
    if (h.resendTimer) clearTimeout(h.resendTimer);
    h.resendTimer = undefined;
    if (!h.abort.signal.aborted) h.abort.abort();
    if (this.held.get(h.call.callId) === h) this.held.delete(h.call.callId);
  }

  private closed(callId: string, answeredBy?: string): void {
    this.markDone(callId);
    const h = this.held.get(callId);
    if (h) this.lose(h);
    const card = this.cardsById.get(callId);
    if (card && card.status !== 'answered') {
      card.status = 'closed';
      if (answeredBy) card.answeredBy = answeredBy;
      this.emit();
    }
  }

  /** Never take this call again; the set stays bounded. */
  private markDone(callId: string): void {
    this.done.delete(callId);
    this.done.add(callId);
    while (this.done.size > DONE_MAX) this.done.delete(this.done.values().next().value as string);
  }

  private record(call: BackgroundCall, outcome: BackgroundRun['outcome']): void {
    this.recentRuns = [{ call, at: new Date().toISOString(), outcome }, ...this.recentRuns].slice(0, RECENT_MAX);
  }

  private card(callId: string): BackgroundCard {
    const card = this.cardsById.get(callId);
    if (!card) throw new ApiError(`No background call ${callId} waits here`, 404);
    return card;
  }

  private async settleCard(card: BackgroundCard, send: () => Promise<BackgroundCompleteOutcome>): Promise<void> {
    if (card.status !== 'waiting') return;
    if (!this.guard()) throw new ApiError('Signed out: this answer was not sent', 401);
    card.status = 'sending';
    card.error = undefined;
    this.emit();
    try {
      const outcome = await send();
      if (outcome === 'held_elsewhere' || outcome === 'mine') {
        throw new ApiError('Someone else is answering this now', 409);
      }
      this.markDone(card.call.callId);
      card.status = outcome === 'completed' || outcome === 'duplicate' ? 'answered' : 'closed';
    } catch (e) {
      card.status = 'waiting';
      card.error = e instanceof Error ? e : new Error(String(e));
      this.emit();
      throw card.error;
    }
    this.emit();
  }

  /**
   * A person answered a card with the tool's result (`respond({approved: true})`):
   * sent to `POST /v1/pending-calls/{id}/complete`. The first answer wins: one that came second
   * closes the card.
   */
  respond(callId: string, value: unknown): Promise<void> {
    const card = this.card(callId);
    return this.settleCard(card, () =>
      completeBackgroundCall(this.client, callId, value, { retry: this.completeRetry, authorize: () => this.authorize() }),
    );
  }

  /** A person answered a card through `POST /v1/pending-calls/{id}/answer`. */
  answer(callId: string, answer: QuestionAnswer): Promise<void> {
    const card = this.card(callId);
    return this.settleCard(card, async () => {
      try {
        // Sent with exactly the token and workspace checked (a 401 is not an answer
        // taken: once more with the refreshed token, checked again).
        const sent = await this.withAuth(async (auth) => {
          await this.client.answerQuestion(callId, answer, { headers: auth });
          return true;
        });
        if (!sent) throw new ApiError('Signed out: this answer was not sent', 401);
        return 'completed';
      } catch (e) {
        if (e instanceof ToolCallClosedError) return 'closed';
        if (e instanceof ApiError && e.statusCode === 404) return 'lost';
        throw e;
      }
    });
  }

  /** Hide a closed or answered card. */
  dismiss(callId: string): void {
    const card = this.cardsById.get(callId);
    if (card && card.status !== 'waiting' && card.status !== 'sending') {
      this.cardsById.delete(callId);
      this.emit();
    }
  }

  private emit(): void {
    const settled = [...this.cardsById.values()].filter((c) => c.status === 'answered' || c.status === 'closed');
    for (const c of settled.slice(0, Math.max(0, settled.length - SETTLED_CARDS_MAX))) this.cardsById.delete(c.call.callId);
    this.snapshot = {
      running: [...this.held.values()].map((h) => h.call),
      cards: [...this.cardsById.values()]
        .map((c) => ({ ...c }))
        .sort((a, b) => b.call.askedAt.localeCompare(a.call.askedAt)),
      recent: this.recentRuns,
    };
    try {
      this.onChange?.(this.snapshot);
    } catch {
      // a listener's failure never stops the runner
    }
  }

  /** The runner's own feed when none is given: reopened with backoff, re-listing each time. */
  private openOwnStream(backoffMs: number): void {
    if (!this.started) return;
    const abort = new AbortController();
    const own: { abort: AbortController; retry?: ReturnType<typeof setTimeout>; key?: string } = { abort };
    this.ownStream = own;
    let opened = false;
    const again = () => {
      if (!this.started || abort.signal.aborted) return;
      const next = opened ? 1000 : Math.min(backoffMs * 2, 30_000);
      this.ownStream!.retry = setTimeout(() => this.openOwnStream(next), opened ? 1000 : backoffMs);
    };
    // Signed in with exactly the token checked, and keyed on it when the request goes.
    this.authorize()
      .then((auth) => {
        if (!auth || abort.signal.aborted) throw new Error('not sent');
        own.key = this.credentialKey;
        return this.client.subscribeEvents((ev) => this.onEvent(ev), {
          signal: abort.signal,
          headers: auth,
          onOpen: () => {
            // Catch up on what changed while it was closed.
            if (opened) return;
            opened = true;
          },
        });
      })
      .then(
        () => {
          this.onEvent(null);
          again();
        },
        () => again(),
      );
  }
}
