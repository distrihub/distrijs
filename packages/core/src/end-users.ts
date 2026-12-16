/**
 * End-user records (`/v1/end-users`): the people a product names on the
 * tokens it mints, kept by the workspace with a name, an account, groups,
 * notes and metadata. Shapes follow the Customers contract (T7068, Routes).
 *
 * These routes are for workspace members and server keys only: an end-user,
 * embed or run token gets 403, even for its own record. Call them from your
 * server with a server key, never from a browser holding an end-user token.
 */

/** One end-user record, as the server sends it (snake_case, like the wire). */
export interface EndUser {
  id: string;
  /** `user:<provider>:<external_id>`, the key written on tasks and threads. */
  end_user_key: string;
  /** `api` for `POST /v1/token`; an embed's own provider for identified embed users. */
  provider: string;
  /** The product's id for the person (1 to 64 characters). */
  external_id: string;
  name: string | null;
  /** A label the product chooses, such as `school:42` (≤ 128 characters). */
  account: string | null;
  groups: string[];
  /** Seen by members and server keys only; agents and end users never read it. */
  notes: string | null;
  /** Free JSON (≤ 16 KB); agents and end users never read it. */
  metadata: Record<string, unknown>;
  created_via: 'pass' | 'api' | 'backfill' | string;
  first_seen_at: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at?: string | null;
}

export interface EndUserCounts {
  tasks: number;
  threads: number;
  /** `null` in the list (files have no index); one record's page counts them over its latest 200 tasks. */
  files: number | null;
  memory: number;
  spend_30d_usd: number;
}

/** A row of the list: the record with its counts. */
export interface EndUserWithCounts extends EndUser {
  counts: EndUserCounts;
}

/** The end_user spend limit, when one is set. */
export interface EndUserCap {
  id?: string;
  period: 'day' | 'week' | 'month' | string;
  max_cost_usd: number | null;
  max_tokens?: number | null;
  used_cost_usd?: number | null;
  used_tokens?: number | null;
  exhausted?: boolean;
}

/** `GET /v1/end-users/{external_id}`: the record, its counts, cap and sign-ins. */
export interface EndUserDetail extends EndUserWithCounts {
  cap: EndUserCap | null;
  /** `counts.files` covers this many of the latest tasks. */
  files_window_tasks?: number;
  /** The person's own connection sign-ins (lane 4). */
  sign_ins?: EndUserSignIn[];
}

export interface EndUserSignIn {
  connection_id: string;
  connection_name: string;
  kind: 'oauth' | 'api_key' | string;
  expires_at: string | null;
}

export interface EndUserPage {
  items: EndUserWithCounts[];
  next_cursor: string | null;
  /** Records matching the filters across every page (the cursor does not change it). */
  total: number;
}

/** `GET /v1/end-users/facets`: distinct accounts and groups of live records (at most 200 each). */
export interface EndUserFacets {
  accounts: string[];
  groups: string[];
}

export interface EndUserListQuery {
  /** Matches name, external id and account. */
  search?: string;
  account?: string;
  group?: string;
  provider?: string;
  includeDeleted?: boolean;
  cursor?: string;
  /** Up to 200; the server's default is 50. */
  limit?: number;
}

/** Selects one record: `provider` defaults to `api` on the server. */
export interface EndUserRef {
  externalId: string;
  provider?: string;
}

export interface NewEndUser {
  external_id: string;
  provider?: string;
  name?: string;
  account?: string;
  /** Needs a server key or an admin. */
  groups?: string[];
  notes?: string;
  metadata?: Record<string, unknown>;
}

/** A field left out is unchanged; an explicit `null` clears it. */
export interface EndUserPatch {
  name?: string | null;
  account?: string | null;
  groups?: string[] | null;
  notes?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** `DELETE /v1/end-users/{external_id}` (lane 4): what was removed. */
export interface EndUserDeleted {
  deleted: {
    threads: number;
    tasks: number;
    messages: number;
    memory: number;
    files: number;
    sign_ins: number;
  };
}

export interface EndUserExportJob {
  job_id: string;
}

export interface EndUserExportStatus {
  status: 'pending' | 'running' | 'done' | 'failed' | 'expired' | string;
  /** A signed link that lasts 15 minutes; only when `status` is `done`. */
  url?: string;
  expires_at?: string;
}

export function endUserListQueryString(query: EndUserListQuery = {}): string {
  const sp = new URLSearchParams();
  if (query.search) sp.set('search', query.search);
  if (query.account) sp.set('account', query.account);
  if (query.group) sp.set('group', query.group);
  if (query.provider) sp.set('provider', query.provider);
  if (query.includeDeleted) sp.set('include_deleted', 'true');
  if (query.cursor) sp.set('cursor', query.cursor);
  if (query.limit !== undefined) sp.set('limit', String(query.limit));
  return sp.toString();
}

/**
 * `/end-users/{external_id}[suffix]?provider=` for one record. An id of `.` or `..` is refused: encoding
 * leaves dots alone, and a URL parser would resolve it to another route.
 */
export function endUserPath(ref: EndUserRef, suffix = ''): string {
  if (ref.externalId === '.' || ref.externalId === '..') {
    throw new TypeError(`"${ref.externalId}" cannot be used as an end user's id in a URL`);
  }
  const base = `/end-users/${encodeURIComponent(ref.externalId)}${suffix}`;
  return ref.provider && ref.provider !== 'api' ? `${base}?provider=${encodeURIComponent(ref.provider)}` : base;
}

/** Splits `user:<provider>:<external_id>` (the external id may hold `:`). */
export function parseEndUserKey(key: string): EndUserRef | null {
  const m = /^user:([^:]+):(.+)$/.exec(key);
  return m ? { provider: m[1], externalId: m[2] } : null;
}
