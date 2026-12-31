import { uuid } from './uuid';
import {
  DEFAULT_RETRY_AFTER_MS,
  RateLimitGate,
  WRITE_RETRY_TOTAL_MS,
  fingerprint,
  isRequestFailure,
  markRequestFailure,
  peekJson,
  retryAfterMs,
  sendWithRetry,
  sleep,
} from './rate-limit';
import { backgroundCredentialKey, compareCredentialKeys } from './background-calls';
import { DistriWikiClient, type DistriWikiClientConfig } from './wiki';
import {
  endUserListQueryString,
  endUserPath,
  type EndUser,
  type EndUserDeleted,
  type EndUserDetail,
  type EndUserExportJob,
  type EndUserExportStatus,
  type EndUserFacets,
  type EndUserListQuery,
  type EndUserPage,
  type EndUserPatch,
  type EndUserRef,
  type NewEndUser,
} from './end-users';
import { Message, MessageSendParams, Task, Part } from '@a2a-js/sdk';
import {
  DistriMessage,
  DistriPart,
  ConfigurationResponse,
  DistriConfiguration,
  AgentDefinition,
  AgentCard,
  DistriThread,
  InvokeContext,
  DistriClientConfig,
  DistriError,
  ApiError,
  A2AProtocolError,
  A2AStreamEventData,
  SpeechToTextConfig,
  ToolResult,
  LLMResponse,
  LlmExecuteOptions,
  ToolDefinition,
  DEFAULT_BASE_URL,
  AgentConfigWithTools,
  ThreadListParams,
  ThreadListResponse,
  AgentUsageInfo,
  MessageReadStatus,
  MessageVote,
  MessageVoteSummary,
  VoteMessageRequest,
  DynamicMetadata,
  ProviderModelsStatus,
  ModelWithProvider,
  TtsSpeechRequest,
  TtsSpeechResponse,
  CompactTaskResult,
  TaskSummary,
  ListTasksParams,
  DecisionQuestions,
  DecisionRequest,
  DecisionResponse,
  McpAppReadResourceResult,
  McpAppCallToolResult,
} from './types';
import { DistriEvent } from './events';
import { convertA2AMessageToDistri, convertDistriMessageToA2A } from './encoder';
import {
  ClaimPendingCallResult,
  CompleteToolOutcome,
  CompleteToolRetryOptions,
  PendingCall,
  ToolCallClosedError,
  cardHasDurableRuns,
  NewTask,
  Question,
  QuestionAnswer,
  TaskCounts,
  TaskCountsQuery,
  TaskDetail,
  TaskDetailQuery,
  TaskEvent,
  TaskKind,
  TaskListQuery,
  TaskPage,
  TaskRetryConflictError,
  TaskRetryOptions,
  TaskRetryResult,
  TaskRow,
  TaskStateFilter,
  TaskThreadPage,
  TaskThreadQuery,
  childTasksFromRun,
  isQuestionCall,
  newTaskToWire,
  questionAnswerToWire,
  questionFromWire,
  taskCountsFromWire,
  taskEventFromWire,
  taskKindFromWire,
  taskPageFromWire,
  taskQuestionsFromWire,
  taskRowFromWire,
  taskRowStateToWire,
  taskStepsFromWire,
  taskThreadPageFromWire,
} from './durable-runs';

/**
 * The states a list query names (`state` and `states`), deduplicated. `unknown`
 * is not a server state (it would be a 400) and is dropped, also when a caller
 * without types passes it.
 */
function queryStates(query: TaskListQuery): TaskStateFilter[] {
  const all = [...(query.state ? [query.state] : []), ...(query.states ?? [])];
  return all.filter((s, i) => (s as string) !== 'unknown' && all.indexOf(s) === i);
}

/** Whether a list query makes the server send `no_reply` (and so is read strictly). */
function asksNoReply(query: TaskListQuery): boolean {
  return !!query.withNoReply || queryStates(query).includes('no_reply');
}

function timeParam(v: string | Date): string {
  return v instanceof Date ? v.toISOString() : v;
}

/** The `GET /v1/tasks` query string of a {@link TaskListQuery}. */
function taskListParams(query: TaskListQuery): URLSearchParams {
  const sp = new URLSearchParams();
  if (query.kind) sp.set('kind', query.kind);
  for (const tag of query.tags ?? []) sp.append('tag', tag);
  if (query.agentId) sp.set('agent_id', query.agentId);
  if (query.startedBy) sp.set('started_by', query.startedBy);
  if (query.startedOnly) sp.set('started_only', 'true');
  const states = queryStates(query);
  if (states.length) sp.set('state', states.map(taskRowStateToWire).join(','));
  if (query.rootsOnly) sp.set('roots_only', 'true');
  if (query.parentTaskId) sp.set('parent_task_id', query.parentTaskId);
  if (query.threadId) sp.set('thread_id', query.threadId);
  if (query.order) sp.set('order', query.order);
  if (query.search?.trim()) sp.set('search', query.search.trim());
  if (query.since) sp.set('since', timeParam(query.since));
  if (query.until) sp.set('until', timeParam(query.until));
  if (query.withNoReply) sp.set('with_no_reply', '1');
  if (query.limit !== undefined) sp.set('limit', String(query.limit));
  if (query.offset !== undefined) sp.set('offset', String(query.offset));
  return sp;
}
import {
  A2A_EXTENSIONS_HEADER,
  A2A_METHODS,
  A2A_VERSION,
  A2A_VERSION_HEADER,
  A2AStreamFrame,
  agentRefPath,
  DEFAULT_CLIENT_EXTENSIONS,
  fromWire,
  fromWireSendResult,
  parseExtensionsHeader,
  resolveExtensions,
  toWireSendParams,
  toWireTaskState,
} from './a2a';

/** `ListTasks` params (A2A 1.0). */
export interface A2AListTasksParams {
  contextId?: string;
  /** Internal (`working`) or wire (`TASK_STATE_WORKING`) state name. */
  status?: string;
  pageSize?: number;
  pageToken?: string;
  historyLength?: number;
  includeArtifacts?: boolean;
}

/** `ListTasks` result, tasks in the internal shape. */
export interface A2AListTasksResult {
  tasks: Task[];
  nextPageToken: string;
  pageSize: number;
  totalSize: number;
}

/** Options for one A2A call. */
export interface A2ACallOptions {
  signal?: AbortSignal;
  /** Extensions to activate instead of the client's configured set. */
  extensions?: readonly string[];
  /** Called with the extensions the server activated (the echoed `A2A-Extensions`). */
  onActivated?: (uris: string[]) => void;
}

/** One answer to a pending client-tool call, for {@link DistriClient.respondToTask}. */
export interface TaskToolAnswer {
  tool_call_id: string;
  result: unknown;
}

export type ChatCompletionRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatCompletionMessage {
  role: ChatCompletionRole;
  content: string;
}

export type ChatCompletionResponseFormat =
  | { type: 'text' }
  | {
    type: 'json_schema';
    json_schema: {
      name: string;
      schema: Record<string, unknown>;
      strict?: boolean;
    };
  };

export interface ChatCompletionRequest {
  model?: string;
  messages: ChatCompletionMessage[];
  temperature?: number;
  max_tokens?: number;
  response_format?: ChatCompletionResponseFormat;
  tools?: unknown[];
  tool_choice?: 'none' | 'auto' | Record<string, unknown>;
}

export interface ChatCompletionChoice {
  index: number;
  finish_reason?: string | null;
  message: ChatCompletionMessage;
}

export interface ChatCompletionResponse {
  id: string;
  created: number;
  model: string;
  object: string;
  choices: ChatCompletionChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

/**
 * Configuration with resolved defaults
 */
interface ResolvedConfig
  extends Required<
    Omit<DistriClientConfig, 'accessToken' | 'refreshToken' | 'tokenRefreshSkewMs' | 'onTokenRefresh' | 'clientId' | 'workspaceId'>
  > {
  onTokenRefresh?: () => Promise<string | null>;
  clientId?: string;
  workspaceId?: string;
}

/**
 * Enhanced Distri Client that wraps A2AClient and adds Distri-specific features
 *
 * @example
 * // Local development
 * const client = new DistriClient({ baseUrl: 'http://localhost:3033' });
 *
 * // Cloud with default URL (https://api.distri.dev)
 * const client = DistriClient.create();
 */
/** Dynamic tool factory registered on the client.
 * Note: `type` matches the wire format (Rust uses `#[serde(rename = "type")]`).
 */
export interface DynamicToolFactory {
  name: string;
  type: string;
  config: Record<string, unknown>;
  description?: string;
}

// ============================================================
// Token issuance — see DistriClient.issueToken for usage docs
// ============================================================

/** Scope under which the minted token operates. Matches cloud spec §6. */
export type TokenScope = 'workspace' | 'user';

/** Built-in role names. Cloud rejects any other string. */
export type TokenRole = 'owner' | 'admin' | 'member' | 'viewer' | 'end_user';

/**
 * Resource kinds known to cloud's typed authorization model. Used as keys
 * in `IssueTokenOptions.permissions`. PascalCase to match the wire form.
 */
export type ResourceKind =
  | 'Completion'
  | 'Agent'
  | 'Skill'
  | 'Workflow'
  | 'Note'
  | 'Bot'
  | 'Secret'
  | 'ConnectionWorkspace'
  | 'ConnectionUser'
  | 'Workspace'
  | 'Observability'
  | 'Mcp';

/**
 * Bitmask of allowed actions on a resource. Cloud serialises `ActionSet`
 * as a `u8`; combine flags with bitwise OR.
 */
export const TokenAction = {
  Read: 1,
  Write: 2,
  Manage: 4,
  Execute: 8,
} as const;
export type TokenActionValue = number;

/** Per-token rate-limit overrides. Cloud caps at user-tier defaults. */
export interface TokenLimits {
  daily_calls?: number;
  weekly_calls?: number;
}

/** Optional body for [`DistriClient.issueToken`]. */
export interface IssueTokenOptions {
  scope?: TokenScope;
  role?: TokenRole;
  /** Per-resource bitmask of allowed actions. */
  permissions?: Partial<Record<ResourceKind, TokenActionValue>>;
  identifier_id?: string;
  limits?: TokenLimits;
  /**
   * The end user's groups. Only a server key minting `scope: 'user'` may
   * send them; with none, cloud puts the record's groups on the token.
   */
  groups?: string[];
  /** Saved on the end-user record (server key, `scope: 'user'` only; else 403). */
  name?: string;
  /** A label the product picks, such as `school:42` (server key only). */
  account?: string;
  /** Kept on the record for members; agents and end users never read it (server key only). */
  notes?: string;
  /** Free JSON on the record, ≤ 16 KB; agents and end users never read it (server key only). */
  metadata?: Record<string, unknown>;
}

/** Cloud's response body for `POST /v1/token`. Fields beyond `access_token`,
 *  `refresh_token`, and `expires_at` are optional and informational —
 *  permissions/scope/role reflect what cloud actually granted (post §6.1
 *  attenuation). */
export interface IssueTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  identifier_id?: string;
  limits?: TokenLimits;
  permissions?: Partial<Record<ResourceKind, TokenActionValue>>;
  scope?: TokenScope;
}

/** Build the JSON body cloud expects on `POST /v1/token`. Cloud accepts
 *  unknown fields silently per spec §6; we only emit fields the caller set. */
function serializeIssueTokenOptions(opts: IssueTokenOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (opts.scope !== undefined) out.scope = opts.scope;
  if (opts.role !== undefined) out.role = opts.role;
  if (opts.permissions !== undefined) out.permissions = opts.permissions;
  if (opts.identifier_id !== undefined) out.identifier_id = opts.identifier_id;
  if (opts.limits !== undefined) out.limits = opts.limits;
  if (opts.groups !== undefined) out.groups = opts.groups;
  if (opts.name !== undefined) out.name = opts.name;
  if (opts.account !== undefined) out.account = opts.account;
  if (opts.notes !== undefined) out.notes = opts.notes;
  if (opts.metadata !== undefined) out.metadata = opts.metadata;
  return out;
}


/**
 * A write that must not be lost was waiting to be sent again when the client
 * was signed in as someone else, switched workspace, or signed out: it is not
 * sent under the new identity. The caller decides (the chat shows it on the call).
 */
export class CredentialsChangedError extends DistriError {
  constructor(message: string) {
    super(message, 'CREDENTIALS_CHANGED');
    this.name = 'CredentialsChangedError';
  }
}

/**
 * A write that must not be lost found no token to send with: the client
 * manages tokens and its refresh gave none (signed out, the refresh failed).
 * Nothing was sent. A passing error: the same write may go after sign-in.
 */
export class NoTokenError extends DistriError {
  constructor(cause: unknown) {
    super('No token to send this write with: it was not sent', 'NO_TOKEN', cause);
    this.name = 'NoTokenError';
  }
}

export class DistriClient {
  private config: ResolvedConfig;
  private accessToken?: string;
  private refreshToken?: string;
  private tokenRefreshSkewMs: number;
  private onTokenRefresh?: () => Promise<string | null>;
  private refreshPromise?: Promise<void>;
  /** Agent cards by agent id (a failed fetch is not cached). */
  private cardCache = new Map<string, Promise<AgentCard>>();
  /** What the server activated on the last A2A call per agent (echoed `A2A-Extensions`). */
  private activatedByAgent = new Map<string, string[]>();
  private registeredTools: DynamicToolFactory[] = [];
  /** Per-agent durable-runs answer from the agent card. */
  private durableRunsByAgent = new Map<string, Promise<boolean>>();
  private a2aRequestId = 0;
  /**
   * Until when the server rate limits this client (a 429's `Retry-After`),
   * shared with the other tabs of this origin, which count in the same bucket.
   * Polls ask {@link rateLimitedForMs} and wait it out.
   */
  readonly rateLimit: RateLimitGate;
  /** Told when whom the client sends as changes (see {@link onCredentialsChange}). */
  private credentialListeners = new Set<() => void>();
  /** The credential key last announced. */
  private announcedKey?: string;
  /** The client has been given a token, a refresh token or a refresh callback: it manages tokens. */
  private tokensManaged = false;

  constructor(config: DistriClientConfig) {
    const headers: Record<string, string> = { ...config.headers };

    // Add workspace header if workspaceId is provided
    if (config.workspaceId) {
      headers['X-Workspace-Id'] = config.workspaceId;
    }

    this.accessToken = config.accessToken;
    this.refreshToken = config.refreshToken;
    this.tokenRefreshSkewMs = config.tokenRefreshSkewMs ?? 60000;
    this.onTokenRefresh = config.onTokenRefresh;

    this.config = {
      baseUrl: config.baseUrl?.replace(/\/$/, '') || DEFAULT_BASE_URL,
      apiVersion: config.apiVersion || 'v1',
      timeout: config.timeout ?? 30000,
      retryAttempts: config.retryAttempts ?? 3,
      retryDelay: config.retryDelay ?? 1000,
      debug: config.debug ?? false,
      fetchImpl: config.fetchImpl ?? globalThis.fetch.bind(globalThis),
      headers,
      interceptor: config.interceptor ?? (async (init?: RequestInit) => Promise.resolve(init)),
      completeToolRetry: {
        attempts: config.completeToolRetry?.attempts ?? 7,
        baseDelayMs: config.completeToolRetry?.baseDelayMs ?? 1000,
        maxDelayMs: config.completeToolRetry?.maxDelayMs ?? 8000,
        totalMs: config.completeToolRetry?.totalMs ?? WRITE_RETRY_TOTAL_MS,
      },
      onTokenRefresh: config.onTokenRefresh,
      clientId: config.clientId,
      workspaceId: config.workspaceId,
      a2aExtensions: config.a2aExtensions ?? DEFAULT_CLIENT_EXTENSIONS,
      runTree: config.runTree ?? true,
    };
    // Only a browser page has other tabs to tell.
    this.rateLimit = new RateLimitGate(typeof window !== 'undefined' ? `distri-rate-limit:${this.config.baseUrl}` : undefined);
    this.tokensManaged = config.accessToken !== undefined || !!config.refreshToken || !!config.onTokenRefresh;
    this.credentialsChanged();

    // Auto-register distri_request so agents can call the platform API
    this.registerHttpTool('distri_request', {
      base_url: this.config.baseUrl,
      headers: this.buildAuthHeaders(),
    });
  }

  /** Build auth headers for tool factories from client config. */
  private buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.config.headers['Authorization']) {
      headers['Authorization'] = this.config.headers['Authorization'];
    }
    if (this.config.headers['x-api-key']) {
      headers['x-api-key'] = this.config.headers['x-api-key'];
    }
    if (this.config.workspaceId) {
      headers['x-workspace-id'] = this.config.workspaceId;
    }
    return headers;
  }

  /**
   * Register a dynamic tool factory. It will be included in every outgoing
   * message's `definition_overrides.dynamic_tools`, deduplicated by name.
   */
  registerDynamicTool(factory: DynamicToolFactory): void {
    const idx = this.registeredTools.findIndex((t) => t.name === factory.name);
    if (idx >= 0) {
      this.registeredTools[idx] = factory;
    } else {
      this.registeredTools.push(factory);
    }
  }

  /**
   * Convenience: register an HTTP dynamic tool factory.
   */
  registerHttpTool(name: string, config: { base_url: string; headers: Record<string, string> }): void {
    this.registerDynamicTool({
      name,
      type: 'http',
      config,
      description: `Call the ${name} REST API. Input: {path, method, headers?, body?}`,
    });
  }

  /**
   * Get the configured client ID.
   */
  get clientId(): string | undefined {
    return this.config.clientId;
  }

  /**
   * Set the client ID for embed token issuance.
   */
  set clientId(value: string | undefined) {
    this.config.clientId = value;
  }

  /**
   * Get the configured workspace ID.
   */
  get workspaceId(): string | undefined {
    return this.config.workspaceId;
  }

  /**
   * Set the workspace ID for multi-tenant support.
   * Updates the X-Workspace-Id header for all subsequent requests.
   */
  set workspaceId(value: string | undefined) {
    this.config.workspaceId = value;
    if (value) {
      this.config.headers['X-Workspace-Id'] = value;
    } else {
      delete this.config.headers['X-Workspace-Id'];
    }
    this.credentialsChanged();
  }

  /**
   * Told whenever whom the client sends as changes: another person's token
   * (`setTokens`, a refresh that names someone else), a sign-out, another
   * workspace. A refresh of the same person's token is not a change. Returns
   * the unsubscribe.
   */
  onCredentialsChange(listener: () => void): () => void {
    this.credentialListeners.add(listener);
    return () => this.credentialListeners.delete(listener);
  }

  /**
   * Whether requests carry a fixed auth header from `config.headers` (an API
   * key, a non-Bearer `Authorization`) rather than a token the client manages:
   * then the client cannot say whom it signs in as.
   */
  hasStaticAuth(): boolean {
    return this.hasStaticAuthHeader();
  }

  /**
   * Whom the client sends as, as it last announced it (`workspace#identity`,
   * {@link backgroundCredentialKey}; the identity is a token's `sub` or a
   * fingerprint, never the token). Stable while a refresh runs: the token the
   * client clears meanwhile is not a sign-out. Changes only with
   * {@link onCredentialsChange}.
   */
  credentialKey(): string {
    return this.announcedKey ?? backgroundCredentialKey(this);
  }

  /**
   * Whether the client manages tokens (it was given a token, a refresh token or
   * a refresh callback). One that does and holds none is signed out, or not
   * signed in yet; one that does not (a local server, cookie auth) never will.
   */
  managesTokens(): boolean {
    return this.tokensManaged && !this.hasStaticAuthHeader();
  }

  /**
   * Closes what the client holds open (the rate-limit channel to the other
   * tabs). Safe to call twice. `DistriProvider` does not call it (React's
   * StrictMode would close a client still in use): a host that makes its own
   * clients calls it when it drops one.
   */
  dispose(): void {
    this.rateLimit.close();
    this.credentialListeners.clear();
  }

  /** Re-keys the rate-limit gate and tells the listeners when whom the client sends as changed. */
  private credentialsChanged(): void {
    const key = backgroundCredentialKey(this);
    if (key === this.announcedKey) return;
    this.announcedKey = key;
    this.rateLimit?.setIdentity(fingerprint(key));
    this.credentialListeners?.forEach((l) => {
      try {
        l();
      } catch {
        // one listener's failure never stops the others
      }
    });
  }

  /**
   * Create a client with default cloud configuration.
   *
   * @param overrides - Optional overrides for the default config
   */
  static create(overrides: Partial<DistriClientConfig> = {}): DistriClient {
    return new DistriClient({
      baseUrl: DEFAULT_BASE_URL,
      ...overrides
    });
  }

  /**
   * Check if this client has authentication configured.
   */
  hasAuth(): boolean {
    return !!this.accessToken || !!this.refreshToken;
  }

  /**
   * Check if this client is configured for local development.
   */
  isLocal(): boolean {
    return this.config.baseUrl.includes('localhost') || this.config.baseUrl.includes('127.0.0.1');
  }

  /**
   * Session store: set a value (optionally with expiry)
   */
  async setSessionValue(sessionId: string, key: string, value: unknown, expiry?: Date | string): Promise<void> {
    const body: any = { key, value };
    if (expiry) {
      body.expiry = typeof expiry === 'string' ? expiry : (expiry as Date).toISOString();
    }
    const resp = await this.fetch(`/sessions/${encodeURIComponent(sessionId)}/values`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify(body),
    });
    if (!resp.ok && resp.status !== 204) {
      const errorData = await resp.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to set session value', resp.status);
    }
  }

  /**
   * Session store: get a single value
   */
  async getSessionValue<T = unknown>(sessionId: string, key: string): Promise<T | null> {
    const resp = await this.fetch(`/sessions/${encodeURIComponent(sessionId)}/values/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: {
        ...this.config.headers,
      },
    });
    if (!resp.ok) {
      const errorData = await resp.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to get session value', resp.status);
    }
    const data = await resp.json().catch(() => ({ value: null }));
    return (data?.value ?? null) as T | null;
  }

  /**
   * Session store: get all values in a session
   */
  async getSessionValues(sessionId: string): Promise<Record<string, unknown>> {
    const resp = await this.fetch(`/sessions/${encodeURIComponent(sessionId)}/values`, {
      method: 'GET',
      headers: {
        ...this.config.headers,
      },
    });
    if (!resp.ok) {
      const errorData = await resp.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to get session values', resp.status);
    }
    const data = await resp.json().catch(() => ({ values: {} }));
    return (data?.values ?? {}) as Record<string, unknown>;
  }

  /**
   * Session store: delete a single key
   */
  async deleteSessionValue(sessionId: string, key: string): Promise<void> {
    const resp = await this.fetch(`/sessions/${encodeURIComponent(sessionId)}/values/${encodeURIComponent(key)}`, {
      method: 'DELETE',
      headers: {
        ...this.config.headers,
      },
    });
    if (!resp.ok && resp.status !== 204) {
      const errorData = await resp.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to delete session value', resp.status);
    }
  }

  /**
   * Session store: clear all keys in a session
   */
  async clearSession(sessionId: string): Promise<void> {
    const resp = await this.fetch(`/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: {
        ...this.config.headers,
      },
    });
    if (!resp.ok && resp.status !== 204) {
      const errorData = await resp.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to clear session', resp.status);
    }
  }

  // ============================================================
  // Token API
  // ============================================================
  // Issue access + refresh tokens for temporary authentication (e.g., frontend use)

  /**
   * Response from the token endpoint
   */
  static readonly TokenType = {
    Main: 'main',
    Short: 'short',
  } as const;

  /**
   * Issue an access token + refresh token for temporary authentication.
   * Requires an existing authenticated session (bearer token).
   *
   * Cloud spec §6: the request body is optional. When supplied, it lets the
   * caller request a specific token shape:
   *
   *  - `scope`: `'workspace'` (the default for SDK callers) or `'user'`
   *    (for tokens that represent an end-user identifier; requires
   *    `identifier_id`).
   *  - `role`: a named permission bundle (`owner | admin | member | viewer | end_user`).
   *    Takes precedence over `permissions`. Caller must hold equal-or-higher
   *    rank, else cloud responds 403.
   *  - `permissions`: an explicit `(ResourceKind, Action)` map for fine
   *    control. Cloud intersects this against the caller's own ceiling.
   *  - `identifier_id`: a per-tenant customer identifier (e.g.
   *    `'blinksheets'`); when set, cloud mints a `scope=user` token bound
   *    to that external actor.
   *  - `limits`: per-token rate-limit overrides.
   *  - `groups`, `name`, `account`, `notes`, `metadata`: saved on the end
   *    user's record (`/v1/end-users`). Only a server key minting
   *    `scope: 'user'` may send them; any other caller gets 403. Fields left
   *    out are kept as they are on the record.
   *
   * Defaults (no body) → cloud mints a `scope=workspace` token with
   * full workspace-member permissions, suitable for typical SDK usage.
   *
   * @returns Token response with access/refresh token strings; cloud also
   *          surfaces the granted permissions/scope/role for inspection.
   * @throws ApiError if not authenticated or token issuance fails
   *
   * @example
   * ```typescript
   * // Default — workspace-member token
   * const { access_token, refresh_token } = await client.issueToken();
   *
   * // Read-only viewer token
   * await client.issueToken({ role: 'viewer' });
   *
   * // End-user-scoped token bound to a customer identifier
   * await client.issueToken({
   *   scope: 'user',
   *   identifier_id: 'customer-42',
   * });
   *
   * // Fine-grained — only completion + agent.read
   * await client.issueToken({
   *   scope: 'workspace',
   *   permissions: {
   *     Completion: 8,  // Execute
   *     Agent: 1,       // Read
   *   },
   * });
   * // Persist the refresh token and use access_token for requests
   * ```
   */
  async issueToken(
    options?: IssueTokenOptions,
  ): Promise<IssueTokenResponse> {
    const body = options ? JSON.stringify(serializeIssueTokenOptions(options)) : undefined;
    const response = await this.fetch('/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      ...(body ? { body } : {}),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to issue token', response.status);
    }

    const tokens = await response.json();
    if (!tokens?.access_token || !tokens?.refresh_token || typeof tokens?.expires_at !== 'number') {
      throw new ApiError('Invalid token response', response.status);
    }
    this.applyTokens(tokens.access_token, tokens.refresh_token);
    return tokens;
  }

  /**
   * Get the current access/refresh tokens.
   */
  getTokens(): { accessToken?: string; refreshToken?: string } {
    return { accessToken: this.accessToken, refreshToken: this.refreshToken };
  }

  /**
   * Update the access/refresh tokens in memory.
   */
  setTokens(tokens: { accessToken?: string; refreshToken?: string }): void {
    if (tokens.accessToken || tokens.refreshToken) this.tokensManaged = true;
    this.accessToken = tokens.accessToken;
    if (tokens.refreshToken) {
      this.refreshToken = tokens.refreshToken;
    }
    this.credentialsChanged();
  }

  /**
   * Reset all authentication tokens.
   */
  resetTokens(): void {
    this.accessToken = undefined;
    this.refreshToken = undefined;
    this.credentialsChanged();
  }

  /**
   * Transcribe audio blob to text using speech-to-text API
   */
  async transcribe(audioBlob: Blob, config: SpeechToTextConfig = {}): Promise<string> {
    try {
      // Convert blob to base64
      const arrayBuffer = await audioBlob.arrayBuffer();
      const uint8Array = new Uint8Array(arrayBuffer);
      const base64String = btoa(String.fromCharCode(...uint8Array));

      const requestBody = {
        audio: base64String,
        model: config.model || 'whisper-1',
        ...(config.provider && { provider: config.provider }),
        ...(config.language && { language: config.language }),
        ...(config.temperature !== undefined && { temperature: config.temperature }),
      };

      this.debug('Transcribing audio:', {
        model: requestBody.model,
        language: config.language,
        audioSize: audioBlob.size
      });

      const response = await this.fetch(`/tts/transcribe`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.config.headers,
        },
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMessage = errorData.error || `Transcription failed: ${response.status}`;
        throw new ApiError(errorMessage, response.status);
      }

      const result = await response.json();
      const transcription = result.text || '';

      this.debug('Transcription result:', { text: transcription });
      return transcription;

    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to transcribe audio', 'TRANSCRIPTION_ERROR', error);
    }
  }

  async getConfiguration(): Promise<ConfigurationResponse> {
    const response = await this.fetch(`/configuration`, {
      method: 'GET',
      headers: {
        ...this.config.headers,
      },
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to load configuration', response.status);
    }

    return response.json();
  }

  async updateConfiguration(configuration: DistriConfiguration): Promise<ConfigurationResponse> {
    const response = await this.fetch(`/configuration`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify(configuration),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to update configuration', response.status);
    }

    return response.json();
  }

  /**
   * Minimal LLM helper that proxies to the Distri server using Distri messages.
   */
  async llm(messages: DistriMessage[], tools: ToolDefinition[] = [], options?: LlmExecuteOptions): Promise<LLMResponse> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const response = await this.fetch(`/llm/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages, tools, ...options }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      const message = errorData?.error || response.statusText || 'LLM request failed';
      throw new ApiError(`LLM request failed: ${message}`, response.status);
    }

    return response.json();
  }

  /**
   * Answer typed questions about a state with a decision model
   * (`POST /v1/decisions`, TypeSafe System One wire format). With a literal
   * request the answers are typed per question: a choice answer's `choice`
   * is one of that question's option keys.
   */
  async decide<const Q extends DecisionQuestions>(request: DecisionRequest<Q>): Promise<DecisionResponse<Q>> {
    const response = await this.fetch(`/decisions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      const message = errorData?.error || response.statusText || 'Decision request failed';
      throw new ApiError(`Decision request failed: ${message}`, response.status);
    }

    return response.json();
  }

  /**
   * MCP Apps: read a resource (a `ui://` app's HTML) from one of the
   * workspace's MCP connections. `server` is the connection name carried in
   * the resource link's `meta.distri.server`.
   */
  async readMcpAppResource(server: string, uri: string): Promise<McpAppReadResourceResult> {
    const response = await this.fetch(`/mcp-apps/resources/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server, uri }),
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      const message = errorData?.error || response.statusText || 'resources/read failed';
      throw new ApiError(`MCP App resource ${uri}: ${message}`, response.status);
    }
    return response.json();
  }

  /**
   * MCP Apps: call a tool on an app's MCP connection on behalf of the app
   * (the app's `tools/call`). The server only allows tools whose
   * `_meta.ui.visibility` includes `"app"`.
   */
  async callMcpAppTool(
    server: string,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<McpAppCallToolResult> {
    const response = await this.fetch(`/mcp-apps/tools/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server, name, arguments: args ?? {} }),
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      const message = errorData?.error || response.statusText || 'tools/call failed';
      throw new ApiError(`MCP App tool ${server}/${name}: ${message}`, response.status);
    }
    return response.json();
  }

  /**
   * Get all available agents from the Distri server.
   *
   * NOTE: This is the HEAVY admin list — it returns full {@link AgentDefinition}
   * objects including system prompts, tools, and model settings. Reserve it for
   * admin/edit surfaces that genuinely need the full definition. For
   * listings/pickers that only need discovery metadata (name, description,
   * version, icon), use the lightweight {@link getAgentCards} bulk card list (or
   * {@link getAgentCard} for a single card) instead.
   */
  async getAgents(): Promise<AgentDefinition[]> {
    try {
      const response = await this.fetch(`/agents`, {
        headers: {
          ...this.config.headers,
        }
      });
      if (!response.ok) {
        throw new ApiError(`Failed to fetch agents: ${response.statusText}`, response.status);
      }

      const agents: AgentDefinition[] = await response.json();

      return agents;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch agents', 'FETCH_ERROR', error);
    }
  }

  /**
   * The agent's definition (`GET /agents/{id}`): instructions, tools, model
   * settings. A developer API — it needs the developer permission
   * (`Agent:Write`); end-user and embed tokens get 403. Runtime paths
   * (`Agent.create`, `useAgent`, `Agent.list`) use the A2A card instead.
   */
  async getAgent(agentId: string): Promise<AgentConfigWithTools> {
    try {
      const response = await this.fetch(`/agents/${agentId}`, {
        headers: {
          ...this.config.headers,
        }
      });
      if (!response.ok) {
        if (response.status === 404) {
          throw new ApiError(`Agent not found: ${agentId}`, 404);
        }
        throw new ApiError(`Failed to fetch agent: ${response.statusText}`, response.status);
      }

      const agent: AgentDefinition = await response.json();
      return agent;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to fetch agent ${agentId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Fetch the lightweight A2A agent card for a single agent.
   *
   * Returns only the public metadata the A2A protocol exposes
   * (name, description, version, icon, skills, capabilities) — it does NOT
   * include the full {@link AgentDefinition} (system prompt, tools, model
   * settings). The card's `agent` extension carries what a client needs to
   * run it (see `agentDescriptorFromCard`). Served at
   * `GET /agents/{ref}/.well-known/agent-card.json` (A2A 1.0); readable with
   * an end-user token. `agentId` is a reference: `name` or `name@N` (a saved
   * version, or `latest`) — the pinned card for `name@N`.
   */
  async getAgentCard(agentId: string): Promise<AgentCard> {
    try {
      const response = await this.fetch(`/agents/${agentRefPath(agentId)}/.well-known/agent-card.json`, {
        headers: {
          ...this.config.headers,
        }
      });
      if (!response.ok) {
        if (response.status === 404) {
          throw new ApiError(`Agent not found: ${agentId}`, 404);
        }
        throw new ApiError(`Failed to fetch agent card: ${response.statusText}`, response.status);
      }

      const card: AgentCard = await response.json();
      return card;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to fetch agent card ${agentId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Fetch the lightweight A2A agent cards for all agents.
   *
   * This is the LIGHTWEIGHT client/discovery list: it hits `GET /agents/cards`
   * and returns only the public A2A {@link AgentCard} metadata (name,
   * description, version, icon, skills, capabilities) — NOT the full
   * {@link AgentDefinition} (system prompt, tools, model settings). Prefer this
   * for listings, pickers, and any UI that only needs discovery metadata.
   *
   * Use the HEAVY admin list {@link getAgents} when full definitions are
   * required (admin/edit surfaces), or {@link getAgentCard} for a single card.
   */
  async getAgentCards(): Promise<AgentCard[]> {
    try {
      const response = await this.fetch(`/agents/cards`, {
        headers: {
          ...this.config.headers,
        }
      });
      if (!response.ok) {
        throw new ApiError(`Failed to fetch agent cards: ${response.statusText}`, response.status);
      }

      const cards: AgentCard[] = await response.json();
      return cards;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch agent cards', 'FETCH_ERROR', error);
    }
  }

  /**
   * Delete an agent by name
   */
  async deleteAgent(agentId: string): Promise<void> {
    try {
      const response = await this.fetch(`/agents/${agentId}`, {
        method: 'DELETE',
        headers: {
          ...this.config.headers,
        }
      });
      if (!response.ok) {
        if (response.status === 404) {
          throw new ApiError(`Agent not found: ${agentId}`, 404);
        }
        if (response.status === 403) {
          throw new ApiError(`Cannot delete this agent`, 403);
        }
        throw new ApiError(`Failed to delete agent: ${response.statusText}`, response.status);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to delete agent', 'DELETE_ERROR', error);
    }
  }

  /**
   * Fetch all available models grouped by provider, with configuration status.
   * Each provider includes `configured: boolean` indicating whether the
   * provider's required API key(s) are set on the server.
   */
  /**
   * Fetch all models with provider info. Returns flat ModelWithProvider[].
   */
  async fetchModels(): Promise<ModelWithProvider[]> {
    try {
      const response = await this.fetch(`/models`, {
        headers: { ...this.config.headers },
      });
      if (!response.ok) {
        throw new ApiError(`Failed to fetch models: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch models', 'FETCH_ERROR', error);
    }
  }

  /**
   * @deprecated Use fetchModels() and group client-side if needed.
   */
  async fetchAvailableModels(): Promise<ProviderModelsStatus[]> {
    const flat = await this.fetchModels();
    const grouped = new Map<string, ProviderModelsStatus>();
    for (const m of flat) {
      if (!grouped.has(m.provider_id)) {
        grouped.set(m.provider_id, {
          provider_id: m.provider_id,
          provider_label: m.provider_label,
          configured: m.configured,
          models: [],
        });
      }
      grouped.get(m.provider_id)!.models.push({ id: m.id, name: m.name });
    }
    return Array.from(grouped.values());
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Text-to-Speech API
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Generate speech from text via the TTS endpoint.
   *
   * Returns an ArrayBuffer of audio bytes along with metadata.
   * When model/provider/voice are omitted, the server resolves them from
   * workspace defaults (configured in Agent Settings > Text-to-Speech).
   *
   * @example
   * ```typescript
   * const client = new DistriClient({ baseUrl: 'https://api.distri.dev' });
   *
   * // Use workspace defaults
   * const result = await client.ttsSpeech({ input: 'Hello world' });
   * const blob = new Blob([result.audio], { type: result.contentType });
   *
   * // Explicit model and voice
   * const result = await client.ttsSpeech({
   *   input: 'Hello world',
   *   model: 'tts-1-hd',
   *   voice: 'nova',
   *   provider: 'openai',
   * });
   * ```
   */
  async ttsSpeech(request: TtsSpeechRequest): Promise<TtsSpeechResponse> {
    const response = await this.fetch(`/audio/speech`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => '');
      throw new ApiError(
        `TTS speech failed: ${errorBody || response.statusText}`,
        response.status,
      );
    }

    const audio = await response.arrayBuffer();
    return {
      audio,
      contentType: response.headers.get('content-type') || 'audio/mpeg',
      provider: response.headers.get('x-tts-provider') || undefined,
      model: response.headers.get('x-tts-model') || undefined,
      voice: response.headers.get('x-tts-voice') || undefined,
    };
  }

  /**
   * List available TTS models and voices.
   *
   * Returns model info grouped by provider, including available voices
   * and supported audio formats.
   */
  async fetchTtsModels(): Promise<any[]> {
    try {
      const response = await this.fetch(`/audio/models`, {
        headers: { ...this.config.headers },
      });
      if (!response.ok) {
        throw new ApiError(`Failed to fetch TTS models: ${response.statusText}`, response.status);
      }
      const data: { models: any[] } = await response.json();
      return data.models;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch TTS models', 'FETCH_ERROR', error);
    }
  }

  /**
   * List TTS provider definitions (required keys, models, configuration status).
   */
  async fetchTtsProviders(): Promise<any[]> {
    try {
      const response = await this.fetch(`/audio/providers`, {
        headers: { ...this.config.headers },
      });
      if (!response.ok) {
        throw new ApiError(`Failed to fetch TTS providers: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch TTS providers', 'FETCH_ERROR', error);
    }
  }

  /**
   * Update an agent's definition (markdown only)
   */
  async updateAgent(agentId: string, update: { markdown: string }): Promise<AgentConfigWithTools> {
    try {
      const response = await this.fetch(`/agents/${agentId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...this.config.headers,
        },
        body: JSON.stringify(update),
      });
      if (!response.ok) {
        if (response.status === 404) {
          throw new ApiError(`Agent not found: ${agentId}`, 404);
        }
        throw new ApiError(`Failed to update agent: ${response.statusText}`, response.status);
      }

      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to update agent ${agentId}`, 'UPDATE_ERROR', error);
    }
  }

  /**
   * The agent card, fetched once per agent reference (`name`, `name@3` and
   * `name@latest` are separate cards) and reused (the durable-runs answer and
   * `Agent.create` read the same card). A failed fetch is not cached.
   */
  async getCachedAgentCard(agentId: string): Promise<AgentCard> {
    let card = this.cardCache.get(agentId);
    if (!card) {
      card = this.getAgentCard(agentId);
      this.cardCache.set(agentId, card);
      const pending = card;
      pending.catch(() => {
        if (this.cardCache.get(agentId) === pending) this.cardCache.delete(agentId);
      });
    }
    return card;
  }

  /**
   * The extensions the server activated on the last A2A call to `agentId`
   * (the echoed `A2A-Extensions` header); empty before any call.
   */
  activatedExtensions(agentId: string): string[] {
    return [...(this.activatedByAgent.get(agentId) ?? [])];
  }

  /** The extensions configured for every A2A call (short names or URIs). */
  get a2aExtensions(): readonly string[] {
    return this.config.a2aExtensions;
  }

  /**
   * JSON-RPC endpoint of an agent: always `${baseUrl}/agents/{ref}`, never the
   * card's advertised URL (the server may only know its internal address).
   * `agentId` is a reference (`name` or `name@N`); see `agentRefPath`.
   */
  private a2aUrl(agentId: string): string {
    return `${this.config.baseUrl}/agents/${agentRefPath(agentId)}`;
  }

  /** `A2A-Version` and `A2A-Extensions` for one call. */
  private a2aHeaders(extensions: string[], accept: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: accept,
      [A2A_VERSION_HEADER]: A2A_VERSION,
    };
    if (extensions.length > 0) headers[A2A_EXTENSIONS_HEADER] = extensions.join(', ');
    return headers;
  }

  /**
   * `A2A-Version` and `A2A-Extensions` for distri's own REST routes that
   * return A2A objects or event envelopes (`GET /tasks/{id}/events`,
   * `GET /threads/{id}/messages`): envelopes of an extension are only sent
   * when the request activates it, the same as on an A2A stream.
   */
  private restA2AHeaders(accept: string, extensions?: readonly string[]): Record<string, string> {
    const uris = resolveExtensions(extensions ?? this.config.a2aExtensions);
    const headers: Record<string, string> = { Accept: accept, [A2A_VERSION_HEADER]: A2A_VERSION };
    if (uris.length > 0) headers[A2A_EXTENSIONS_HEADER] = uris.join(', ');
    return headers;
  }

  private recordActivation(agentId: string, response: Response, requested: string[], options?: A2ACallOptions): string[] {
    const echoed = response.headers?.get?.(A2A_EXTENSIONS_HEADER);
    // A server that does not echo the header is taken to have activated what
    // it was asked for (it honours them, or ignores the unknown ones).
    const activated = echoed === null || echoed === undefined ? requested : parseExtensionsHeader(echoed);
    this.activatedByAgent.set(agentId, activated);
    options?.onActivated?.(activated);
    return activated;
  }

  private rpcBody(method: string, params: unknown): string {
    this.a2aRequestId += 1;
    return JSON.stringify({ jsonrpc: '2.0', id: `${Date.now().toString(36)}-${this.a2aRequestId}`, method, params });
  }

  private async rpcError(response: Response, method: string): Promise<never> {
    const payload = await this.readJson(response) as { error?: { message?: string; code?: number } } | undefined;
    if (payload?.error) throw new A2AProtocolError(payload.error.message ?? `${method} failed`, payload.error);
    throw new ApiError(`${method} failed: ${response.statusText || response.status}`, response.status, payload);
  }

  /** One A2A JSON-RPC call; returns the raw `result`. */
  async a2aCall(
    agentId: string,
    method: string,
    params: unknown,
    options?: A2ACallOptions & { metadata?: Record<string, unknown> | null },
  ): Promise<unknown> {
    const extensions = resolveExtensions(options?.extensions ?? this.config.a2aExtensions, options?.metadata);
    const response = await this.fetchAbsolute(this.a2aUrl(agentId), {
      method: 'POST',
      headers: this.a2aHeaders(extensions, 'application/json'),
      body: this.rpcBody(method, params),
    }, { signal: options?.signal });
    this.recordActivation(agentId, response, extensions, options);
    if (!response.ok) await this.rpcError(response, method);
    const payload = await this.readJson(response) as { result?: unknown; error?: { message?: string; code?: number } } | undefined;
    if (payload?.error) throw new A2AProtocolError(payload.error.message ?? `${method} failed`, payload.error);
    if (!payload || !('result' in payload)) throw new DistriError('Invalid response format', 'INVALID_RESPONSE', payload);
    return payload.result;
  }

  /**
   * One streaming A2A JSON-RPC call (SSE); yields each frame's `result`
   * normalized to the internal shape. A JSON-RPC error frame throws.
   */
  async *a2aStream(
    agentId: string,
    method: string,
    params: unknown,
    options?: A2ACallOptions & { metadata?: Record<string, unknown> | null },
  ): AsyncGenerator<A2AStreamFrame> {
    const extensions = resolveExtensions(options?.extensions ?? this.config.a2aExtensions, options?.metadata);
    const response = await this.fetchAbsolute(this.a2aUrl(agentId), {
      method: 'POST',
      headers: this.a2aHeaders(extensions, 'text/event-stream'),
      body: this.rpcBody(method, params),
    }, { signal: options?.signal });
    this.recordActivation(agentId, response, extensions, options);
    if (!response.ok) await this.rpcError(response, method);

    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!response.body || contentType.includes('application/json')) {
      // A single JSON-RPC response (an early error, or a runtime without
      // streaming bodies).
      const text = await response.text();
      for (const data of text.includes('data:') ? sseDataBlocks(text) : [text]) {
        const frame = this.parseRpcFrame(data, method);
        if (frame) yield frame;
      }
      return;
    }

    const reader = response.body.getReader();
    const signal = options?.signal;
    const onAbort = () => { reader.cancel().catch(() => { /* already closed */ }); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const data of sseDataBlocks(block)) {
            const frame = this.parseRpcFrame(data, method);
            if (frame) yield frame;
          }
        }
      }
      buffer += decoder.decode();
      for (const data of sseDataBlocks(buffer)) {
        const frame = this.parseRpcFrame(data, method);
        if (frame) yield frame;
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      reader.cancel().catch(() => { /* already closed */ });
    }
  }

  private parseRpcFrame(data: string, method: string): A2AStreamFrame | null {
    const trimmed = data.trim();
    if (!trimmed || trimmed === '[DONE]') return null;
    let payload: { result?: unknown; error?: { message?: string; code?: number } };
    try {
      payload = JSON.parse(trimmed);
    } catch {
      this.debug('Skipping non-JSON SSE data:', trimmed);
      return null;
    }
    if (payload?.error) {
      throw new A2AProtocolError(payload.error.message ?? `${method} failed`, payload.error);
    }
    return fromWire(payload && 'result' in payload ? payload.result : payload);
  }

  /**
   * Merge registered dynamic tools into message params metadata,
   * deduplicating by name. Caller-provided tools take precedence.
   */
  private mergeRegisteredTools(params: MessageSendParams): MessageSendParams {
    if (this.registeredTools.length === 0) return params;

    const metadata = (params.metadata ?? {}) as Record<string, unknown>;
    const existing = (metadata.definition_overrides ?? {}) as Record<string, unknown>;
    const dynamicTools: DynamicToolFactory[] = Array.isArray(existing.dynamic_tools)
      ? [...existing.dynamic_tools] as DynamicToolFactory[]
      : [];

    for (const tool of this.registeredTools) {
      if (!dynamicTools.some((t) => t.name === tool.name)) {
        dynamicTools.push(tool);
      }
    }

    return {
      ...params,
      metadata: {
        ...metadata,
        definition_overrides: {
          ...existing,
          dynamic_tools: dynamicTools,
        },
      },
    };
  }

  /**
   * Send a message to an agent (A2A `SendMessage`). Returns the result Task
   * (or Message) in the internal shape.
   */
  async sendMessage(agentId: string, params: MessageSendParams, options?: A2ACallOptions): Promise<Message | Task> {
    try {
      params = this.mergeRegisteredTools(params);
      const result = await this.a2aCall(agentId, A2A_METHODS.SEND_MESSAGE, toWireSendParams(params), {
        ...options,
        metadata: params.metadata,
      });
      const out = fromWireSendResult(result);
      this.debug(`Message sent to ${agentId}, got ${out.kind}:`, out);
      return out;
    } catch (error) {
      if (error instanceof A2AProtocolError || error instanceof DistriError) throw error;
      throw new DistriError(`Failed to send message to agent ${agentId}`, 'SEND_MESSAGE_ERROR', error);
    }
  }

  /**
   * Send a streaming message to an agent (A2A `SendStreamingMessage`). Yields
   * the frames in the internal shape; decode with `A2AStreamDecoder` (or use
   * `Agent.invokeStream`). `options.onActivated` gets the extensions the
   * server activated, which decide the stream mode.
   */
  async * sendMessageStream(
    agentId: string,
    params: MessageSendParams,
    options?: A2ACallOptions,
  ): AsyncGenerator<A2AStreamEventData> {
    try {
      params = this.mergeRegisteredTools(params);
      yield* this.a2aStream(agentId, A2A_METHODS.SEND_STREAMING_MESSAGE, toWireSendParams(params), {
        ...options,
        metadata: params.metadata,
      });
    } catch (error) {
      const errorMessage = this.extractErrorMessage(error);
      throw new DistriError(errorMessage, 'STREAM_MESSAGE_ERROR', error);
    }
  }

  /**
   * Extract a user-friendly error message from potentially nested errors
   */
  private extractErrorMessage(error: unknown): string {
    if (!error) return 'Unknown error occurred';

    // Handle JSON-RPC style errors (from A2A protocol)
    if (typeof error === 'object' && error !== null) {
      const err = error as Record<string, unknown>;

      // Check for JSON-RPC error structure: { error: { message: "..." } }
      if (err.error && typeof err.error === 'object') {
        const jsonRpcError = err.error as Record<string, unknown>;
        if (typeof jsonRpcError.message === 'string') {
          return jsonRpcError.message;
        }
      }

      // Check for standard Error with message
      if (err.message && typeof err.message === 'string') {
        return err.message;
      }

      // Check for A2AProtocolError or DistriError with details
      if (err.details && typeof err.details === 'object') {
        const details = err.details as Record<string, unknown>;
        if (details.message && typeof details.message === 'string') {
          return details.message;
        }
        // Check nested error structure in details
        if (details.error && typeof details.error === 'object') {
          const nestedError = details.error as Record<string, unknown>;
          if (typeof nestedError.message === 'string') {
            return nestedError.message;
          }
        }
      }

      // Check for cause (newer Error pattern)
      if (err.cause && typeof err.cause === 'object') {
        return this.extractErrorMessage(err.cause);
      }
    }

    // Fallback: try to extract the real error from A2A SDK wrapped messages
    if (error instanceof Error) {
      const msg = error.message;
      // "SSE event contained an error: <real message> (Code: -32603) Data: ..."
      const sseMatch = msg.match(/SSE event contained an error:\s*(.+?)\s*\(Code:/);
      if (sseMatch) return sseMatch[1];
      // "HTTP error establishing stream ... RPC Error: <real message> (Code: ...)"
      const rpcMatch = msg.match(/RPC Error:\s*(.+?)\s*\(Code:/);
      if (rpcMatch) return rpcMatch[1];
      return msg;
    }

    return String(error);
  }

  /**
   * Get a task (A2A `GetTask`), in the internal shape.
   */
  async getTask(agentId: string, taskId: string, options?: A2ACallOptions & { historyLength?: number }): Promise<Task> {
    try {
      const params: Record<string, unknown> = { id: taskId };
      if (typeof options?.historyLength === 'number') params.historyLength = options.historyLength;
      const result = await this.a2aCall(agentId, A2A_METHODS.GET_TASK, params, options);
      const task = fromWireSendResult(result) as Task;
      this.debug(`Got task ${taskId} from ${agentId}:`, task);
      return task;
    } catch (error) {
      if (error instanceof A2AProtocolError || error instanceof DistriError) throw error;
      throw new DistriError(`Failed to get task ${taskId} from agent ${agentId}`, 'GET_TASK_ERROR', error);
    }
  }

  /**
   * List an agent's tasks (A2A `ListTasks`). For the server's enriched task
   * summaries use {@link listTasks} (`GET /tasks`).
   */
  async listAgentTasks(agentId: string, params: A2AListTasksParams = {}, options?: A2ACallOptions): Promise<A2AListTasksResult> {
    const wire: Record<string, unknown> = { ...params };
    if (typeof params.status === 'string') wire.status = toWireTaskState(params.status);
    for (const key of Object.keys(wire)) if (wire[key] === undefined) delete wire[key];
    const result = (await this.a2aCall(agentId, A2A_METHODS.LIST_TASKS, wire, options)) as Record<string, unknown> | undefined;
    const list = Array.isArray(result?.tasks) ? (result!.tasks as unknown[]) : [];
    const tasks = list.map((t) => fromWireSendResult({ task: t }) as Task);
    return {
      tasks,
      nextPageToken: typeof result?.nextPageToken === 'string' ? result.nextPageToken : '',
      pageSize: typeof result?.pageSize === 'number' ? result.pageSize : tasks.length,
      totalSize: typeof result?.totalSize === 'number' ? result.totalSize : tasks.length,
    };
  }

  /**
   * Re-attach to a task's stream (A2A `SubscribeToTask`, SSE).
   *
   * Read-only twin of {@link sendMessageStream}: instead of starting a new turn
   * it replays the task's server-side event log, then follows the live tail,
   * then (for an already-terminal task) receives a synthesized final status.
   * Yields the frames in the internal shape — decode with `A2AStreamDecoder`
   * (or use {@link Agent.resubscribe}, which decodes for you).
   */
  async *resubscribeTask(agentId: string, taskId: string, opts?: A2ACallOptions): AsyncGenerator<A2AStreamEventData> {
    try {
      yield* this.a2aStream(agentId, A2A_METHODS.SUBSCRIBE_TO_TASK, { id: taskId }, opts);
    } catch (error) {
      const errorMessage = this.extractErrorMessage(error);
      throw new DistriError(errorMessage, 'RESUBSCRIBE_TASK_ERROR', error);
    }
  }

  /**
   * Cancel a task (A2A `CancelTask`).
   */
  async cancelTask(agentId: string, taskId: string): Promise<void> {
    try {
      await this.a2aCall(agentId, A2A_METHODS.CANCEL_TASK, { id: taskId });
      this.debug(`Cancelled task ${taskId} on agent ${agentId}`);
    } catch (error) {
      throw new DistriError(`Failed to cancel task ${taskId} on agent ${agentId}`, 'CANCEL_TASK_ERROR', error);
    }
  }

  /**
   * Interrupt any active root task(s) on `threadId` (`POST /threads/{threadId}/interrupt`).
   * Idempotent when the thread is already idle.
   */
  async interruptThread(
    threadId: string,
  ): Promise<{ interrupted: boolean; thread_id: string; task_ids: string[] }> {
    try {
      const response = await this.fetch(`/threads/${encodeURIComponent(threadId)}/interrupt`, {
        method: 'POST',
      });
      if (!response.ok) {
        const text = await response.text();
        throw new DistriError(
          `Failed to interrupt thread ${threadId}: ${response.status} ${text}`,
          'INTERRUPT_THREAD_ERROR',
        );
      }
      return (await response.json()) as { interrupted: boolean; thread_id: string; task_ids: string[] };
    } catch (error) {
      if (error instanceof DistriError) throw error;
      throw new DistriError(`Failed to interrupt thread ${threadId}`, 'INTERRUPT_THREAD_ERROR', error);
    }
  }

  /**
   * Manually compact the conversation history for a task. Calls
   * `POST /v1/tasks/{taskId}/compact`. The server runs the same compactor as
   * the agent loop's auto-trigger, unconditionally.
   *
   * Returns the parsed JSON body — `{ compacted, tokens_before, tokens_after,
   * entries_affected, usage_ratio, tier }` when compaction ran, or
   * `{ compacted: false, reason }` when there was nothing to compact.
   */
  async compactTask(taskId: string): Promise<CompactTaskResult> {
    try {
      const response = await this.fetch(`/tasks/${encodeURIComponent(taskId)}/compact`, {
        method: 'POST',
      });
      if (!response.ok) {
        const text = await response.text();
        throw new DistriError(
          `Failed to compact task ${taskId}: ${response.status} ${text}`,
          'COMPACT_TASK_ERROR'
        );
      }
      return (await response.json()) as CompactTaskResult;
    } catch (error) {
      if (error instanceof DistriError) throw error;
      throw new DistriError(`Failed to compact task ${taskId}`, 'COMPACT_TASK_ERROR', error);
    }
  }

  // ============================================================
  // Task monitor API
  // ============================================================
  // Enriched, cross-agent task listing served by the distri-server task
  // routes (`GET /tasks`, `GET /tasks/{id}`, `GET /tasks/{id}/events`).
  // Distinct from the per-agent A2A `getTask(agentId, taskId)` surface.

  /**
   * List enriched tasks, optionally filtered by thread, parent task
   * (sub-tree scope — the parent itself is excluded), or status.
   *
   * Returns the server's snake_case {@link TaskSummary} objects untouched.
   */
  async listTasks(params: ListTasksParams = {}): Promise<TaskSummary[]> {
    try {
      const searchParams = new URLSearchParams();
      if (params.threadId) searchParams.set('thread_id', params.threadId);
      if (params.parentTaskId) searchParams.set('parent_task_id', params.parentTaskId);
      if (params.status) searchParams.set('status', params.status);
      if (params.limit !== undefined) searchParams.set('limit', params.limit.toString());
      if (params.offset !== undefined) searchParams.set('offset', params.offset.toString());

      const query = searchParams.toString();
      const url = query ? `/tasks?${query}` : '/tasks';

      const response = await this.fetch(url);
      if (!response.ok) {
        throw new ApiError(`Failed to list tasks: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to list tasks', 'FETCH_ERROR', error);
    }
  }

  /**
   * Fetch a single enriched task by id via `GET /tasks/{id}`.
   *
   * Named `getTaskById` to avoid clashing with the A2A
   * {@link getTask}(agentId, taskId) surface.
   *
   * @throws ApiError with status 404 when the task is unknown.
   */
  async getTaskById(taskId: string): Promise<TaskSummary> {
    try {
      const response = await this.fetch(`/tasks/${encodeURIComponent(taskId)}`);
      if (!response.ok) {
        if (response.status === 404) {
          throw new ApiError(`Task not found: ${taskId}`, 404);
        }
        throw new ApiError(`Failed to fetch task: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to fetch task ${taskId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Subscribe to a task's live event stream (`GET /tasks/{id}/events`, SSE).
   *
   * Each `data:` line is a serialized AgentEvent JSON — the same envelope
   * the chat stream uses (every variant carries `taskId`/`parentTaskId`).
   * `onEvent` is invoked once per event; the returned promise resolves when
   * the server closes the stream (the task reached its own terminal state)
   * or when `options.signal` is aborted.
   */
  async subscribeTaskEvents(
    taskId: string,
    onEvent: (event: DistriEvent) => void,
    options?: { signal?: AbortSignal; extensions?: readonly string[] }
  ): Promise<void> {
    // Replay is `event-stream`'s own method; the other extensions' envelopes
    // (`client-tools`, `durable-runs`) follow this request's `A2A-Extensions`.
    const response = await this.fetch(`/tasks/${encodeURIComponent(taskId)}/events`, {
      method: 'GET',
      headers: {
        ...this.config.headers,
        ...this.restA2AHeaders('text/event-stream', options?.extensions),
      },
    });
    if (!response.ok) {
      if (response.status === 404) {
        throw new ApiError(`Task not found: ${taskId}`, 404);
      }
      throw new ApiError(`Failed to subscribe to task events: ${response.statusText}`, response.status);
    }
    if (!response.body) {
      throw new DistriError('Task event stream has no body', 'STREAM_ERROR');
    }

    const reader = response.body.getReader();
    const signal = options?.signal;
    const onAbort = () => {
      reader.cancel().catch(() => { /* already closed */ });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];

    const dispatch = () => {
      if (dataLines.length === 0) return;
      const raw = dataLines.join('\n');
      dataLines = [];
      if (!raw || raw === '[DONE]') return;
      try {
        onEvent(JSON.parse(raw));
      } catch {
        this.debug('Skipping non-JSON SSE data line:', raw);
      }
    };

    const consumeLine = (line: string) => {
      if (line === '') {
        // Blank line = end of one SSE event.
        dispatch();
      } else if (line.startsWith('data:')) {
        // Strip the field name and the single optional leading space.
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
      // Other fields (`event:`, `id:`, `retry:`, comments) are ignored.
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
          buffer = buffer.slice(newlineIdx + 1);
          consumeLine(line);
        }
      }
      // Flush a trailing event that wasn't newline-terminated.
      const tail = buffer.replace(/\r$/, '');
      if (tail) consumeLine(tail);
      dispatch();
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Get threads from Distri server with filtering and pagination
   */
  async getThreads(params: ThreadListParams = {}): Promise<ThreadListResponse> {
    try {
      const searchParams = new URLSearchParams();
      if (params.agent_id) searchParams.set('agent_id', params.agent_id);
      if (params.external_id) searchParams.set('external_id', params.external_id);
      if (params.search) searchParams.set('search', params.search);
      if (params.from_date) searchParams.set('from_date', params.from_date);
      if (params.to_date) searchParams.set('to_date', params.to_date);
      if (params.tags?.length) searchParams.set('tags', params.tags.join(','));
      if (params.limit !== undefined) searchParams.set('limit', params.limit.toString());
      if (params.offset !== undefined) searchParams.set('offset', params.offset.toString());

      const queryString = searchParams.toString();
      const url = queryString ? `/threads?${queryString}` : '/threads';

      const response = await this.fetch(url);
      if (!response.ok) {
        throw new ApiError(`Failed to fetch threads: ${response.statusText}`, response.status);
      }

      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch threads', 'FETCH_ERROR', error);
    }
  }

  /**
   * Get agents sorted by thread count (most active first).
   * Includes all registered agents, even those with 0 threads.
   * Optionally filter by name with search parameter.
   */
  async getAgentsByUsage(options?: { search?: string }): Promise<AgentUsageInfo[]> {
    try {
      const params = new URLSearchParams();
      if (options?.search) {
        params.set('search', options.search);
      }
      const query = params.toString();
      const url = query ? `/threads/agents?${query}` : '/threads/agents';
      const response = await this.fetch(url);
      if (!response.ok) {
        throw new ApiError(`Failed to fetch agents by usage: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError('Failed to fetch agents by usage', 'FETCH_ERROR', error);
    }
  }

  async getThread(threadId: string): Promise<DistriThread> {
    try {
      const response = await this.fetch(`/threads/${threadId}`);
      if (!response.ok) {
        throw new ApiError(`Failed to fetch thread: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to fetch thread ${threadId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Thread history (`GET /threads/{id}/messages`): the server returns A2A 1.0
   * `{message}` / `{statusUpdate}` objects; they come back in the internal
   * `kind`-tagged shape (messages, and status updates carrying event
   * envelopes) — decode each with `decodeA2AStreamEvent`.
   */
  async getThreadMessages(threadId: string): Promise<Message[]> {
    try {
      const response = await this.fetch(`/threads/${threadId}/messages`, {
        headers: this.restA2AHeaders('application/json'),
      });
      if (!response.ok) {
        if (response.status === 404) {
          return []; // Thread not found, return empty messages
        }
        throw new ApiError(`Failed to fetch thread messages: ${response.statusText}`, response.status);
      }

      const items: unknown = await response.json();
      if (!Array.isArray(items)) return [];
      return items
        .map((item) => fromWire(item))
        .filter((item): item is A2AStreamFrame => item !== null) as unknown as Message[];
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to fetch messages for thread ${threadId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Get messages from a thread as DistriMessage format
   */
  async getThreadMessagesAsDistri(threadId: string): Promise<DistriMessage[]> {
    const messages = await this.getThreadMessages(threadId);
    // History also holds status updates and task records, which have no
    // `parts`; converting those threw and lost the whole thread.
    return messages
      .filter((item) => (item as { kind?: string }).kind === 'message' && Array.isArray((item as { parts?: unknown }).parts))
      .map(convertA2AMessageToDistri);
  }

  // ========== Message Read Status Methods ==========

  /**
   * Mark a message as read
   */
  async markMessageRead(threadId: string, messageId: string): Promise<MessageReadStatus> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/read`,
        { method: 'POST' }
      );
      if (!response.ok) {
        throw new ApiError(`Failed to mark message as read: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to mark message ${messageId} as read`, 'MARK_READ_ERROR', error);
    }
  }

  /**
   * Get read status for a specific message
   */
  async getMessageReadStatus(threadId: string, messageId: string): Promise<MessageReadStatus | null> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/read`
      );
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw new ApiError(`Failed to get message read status: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to get read status for message ${messageId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Get read status for all messages in a thread
   */
  async getThreadReadStatus(threadId: string): Promise<MessageReadStatus[]> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/read-status`
      );
      if (!response.ok) {
        throw new ApiError(`Failed to get thread read status: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to get read status for thread ${threadId}`, 'FETCH_ERROR', error);
    }
  }

  // ========== Message Voting Methods ==========

  /**
   * Vote on a message (upvote or downvote)
   * Downvotes require a comment explaining the issue
   */
  async voteMessage(threadId: string, messageId: string, request: VoteMessageRequest): Promise<MessageVote> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/vote`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        }
      );
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new ApiError(errorData.error || `Failed to vote on message: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to vote on message ${messageId}`, 'VOTE_ERROR', error);
    }
  }

  /**
   * Remove vote from a message
   */
  async removeVote(threadId: string, messageId: string): Promise<void> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/vote`,
        { method: 'DELETE' }
      );
      if (!response.ok && response.status !== 204) {
        throw new ApiError(`Failed to remove vote: ${response.statusText}`, response.status);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to remove vote from message ${messageId}`, 'VOTE_ERROR', error);
    }
  }

  /**
   * Get vote summary for a message (counts + current user's vote)
   */
  async getMessageVoteSummary(threadId: string, messageId: string): Promise<MessageVoteSummary> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/vote`
      );
      if (!response.ok) {
        throw new ApiError(`Failed to get vote summary: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to get vote summary for message ${messageId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Get all votes for a message (admin/analytics use)
   */
  async getMessageVotes(threadId: string, messageId: string): Promise<MessageVote[]> {
    try {
      const response = await this.fetch(
        `/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/votes`
      );
      if (!response.ok) {
        throw new ApiError(`Failed to get message votes: ${response.statusText}`, response.status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new DistriError(`Failed to get votes for message ${messageId}`, 'FETCH_ERROR', error);
    }
  }

  /**
   * Send a DistriMessage to a thread
   */
  async sendDistriMessage(threadId: string, message: DistriMessage, context: InvokeContext): Promise<void> {
    const a2aMessage = convertDistriMessageToA2A(message, context);
    const contextMetadata = context.getMetadata?.() || {};
    const params: MessageSendParams = {
      message: a2aMessage,
      metadata: contextMetadata
    };
    await this.sendMessage(threadId, params);
  }

  /**
   * Complete an external tool call.
   *
   * Durable runs make this the one write a client must not lose, so it:
   *  - retries with exponential backoff on network errors and 5xx;
   *  - treats `200 {status:"duplicate"}` (the same answer was already stored) as success;
   *  - throws {@link ToolCallClosedError} on 409 (`expired` or `conflict`), so callers
   *    can show the call as expired instead of failing the run;
   *  - throws {@link ApiError} 404 when the server knows no such pending call (400 from a
   *    server before distri-cloud#393).
   */
  /**
   * `options.asIdentity`: whom the result belongs to (a `credentialKey()` taken
   * when it was first sent). A result kept and sent again later goes only as
   * that person and workspace: anyone else (signed in since) gets a
   * {@link CredentialsChangedError} and nothing is sent.
   */
  async completeTool(agentId: string, result: ToolResult, options: { signal?: AbortSignal; asIdentity?: string } = {}): Promise<CompleteToolOutcome> {
    const body = JSON.stringify({
      tool_call_id: result.tool_call_id,
      tool_response: {
        tool_call_id: result.tool_call_id,
        tool_name: result.tool_name,
        parts: result.parts,
        parts_metadata: result.parts_metadata
      }
    });
    const { attempts, baseDelayMs, maxDelayMs, totalMs } = this.config.completeToolRetry as Required<CompleteToolRetryOptions>;
    const url = `${this.config.baseUrl}/agents/${agentRefPath(agentId)}/complete-tool`;

    let response: Response;
    try {
      response = await this.sendWrite(
        (pinned) =>
          // Send parts in Distri format (part_type/data) - backend expects this format
          this.fetchAbsolute(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...this.config.headers,
              ...pinned,
            },
            body,
            ...(options.signal ? { signal: options.signal } : {}),
          }, { retryAttempts: 0, retryOnAuth: false, signal: options.signal }),
        { attempts: Math.max(1, attempts), baseDelayMs, maxDelayMs, totalMs, signal: options.signal, asIdentity: options.asIdentity },
      );
    } catch (error) {
      // Signed in as someone else (or signed out) during a wait: the write
      // is theirs no more, and never goes out under the new identity.
      if (error instanceof CredentialsChangedError || error instanceof NoTokenError) throw error;
      // Only the request failing on the way (thrown by fetchImpl, whatever
      // its class) was tried again. An error before the request (an expired
      // token with no refresh, an interceptor that throws) is the caller's to
      // see: thrown as it is, never retried or kept.
      if (!isRequestFailure(error)) throw error;
      throw new DistriError(
        `Failed to complete tool ${result.tool_name} (${result.tool_call_id}) for agent ${agentId}`,
        'COMPLETE_TOOL_ERROR',
        error,
      );
    }

    if (response.ok) {
      const payload = await this.readJson(response);
      const duplicate = payload && typeof payload === 'object' && (payload as { status?: unknown }).status === 'duplicate';
      this.debug(`Tool ${duplicate ? 'already completed' : 'completed'}: ${result.tool_name} (${result.tool_call_id}) for agent ${agentId}`);
      return { status: duplicate ? 'duplicate' : 'completed' };
    }

    if (response.status === 409) {
      const payload = await this.readJson(response);
      const reason = (payload as { status?: unknown } | undefined)?.status === 'expired' ? 'expired' : 'conflict';
      throw new ToolCallClosedError(result.tool_call_id, reason, payload);
    }

    throw await this.writeError(response, `Failed to complete tool: ${response.statusText || response.status}`);
  }

  /**
   * Sends a write that must not be lost (see `rate-limit.ts`): again on a 429
   * (after its `Retry-After`), on the request failing on the way and on a 5xx,
   * with backoff and jitter, for at most `totalMs` (5 minutes). Resolves with
   * the last response; throws when the last try failed on the way, or at once
   * for an error raised before the request.
   */
  private sendWrite(
    send: (pinned: Record<string, string>) => Promise<Response>,
    options: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number; totalMs?: number; signal?: AbortSignal; asIdentity?: string } = {},
  ): Promise<Response> {
    const { asIdentity, ...retry } = options;
    // Whom the write is from: every try goes as exactly that person and workspace, or not at all.
    // A given identity (a kept answer's owner) is never replaced.
    let from = asIdentity ?? this.credentialKey();
    // Started before any token was known (an embed's first one on its way): the first try's identity is the writer's.
    // Adopted once only: a 401's refresh that names someone else is compared, never adopted.
    let adopt = asIdentity === undefined && from.slice(from.indexOf('#') + 1) === '';
    /** Waits for the token (a refresh in progress), checks whom it names, and pins it with the workspace. */
    const checked = async (attempt: number): Promise<Record<string, string>> => {
      if (this.managesTokens()) {
        let refusal: unknown;
        await this.ensureAccessToken().catch((e) => {
          refusal = e;
        });
        // No token after the wait: send nothing (fetchAbsolute's own refresh would skip the check).
        if (!this.accessToken) throw new NoTokenError(refusal);
      }
      if (attempt === 1 && adopt) {
        from = this.credentialKey();
        adopt = false;
      }
      if (compareCredentialKeys(from, this.credentialKey()) !== 'same') {
        throw new CredentialsChangedError('Signed in as someone else, or signed out, while this write waited: it was not sent');
      }
      // The token and workspace checked, pinned on the request (a set header is never replaced).
      const pinned: Record<string, string> = {};
      if (this.accessToken && !this.hasStaticAuthHeader()) pinned.Authorization = `Bearer ${this.accessToken}`;
      if (this.config.workspaceId) pinned['X-Workspace-Id'] = this.config.workspaceId;
      return pinned;
    };
    return sendWithRetry(async (attempt) => {
      const pinned = await checked(attempt);
      const response = await send(pinned);
      // The server refused the pinned token (revoked, clock skew): one more try with a
      // refreshed token, checked again; never the refused one again.
      if (response.status !== 401 || !pinned.Authorization || !(this.refreshToken || this.onTokenRefresh)) return response;
      const refreshed = await this.refreshTokens().then(() => true, () => false);
      if (!refreshed || !this.accessToken) return response;
      const again = await checked(attempt);
      if (again.Authorization === pinned.Authorization) return response;
      return send(again);
    }, {
      ...retry,
      isRetryableError: isRequestFailure,
      sleep: (ms, signal) => sleep(ms, signal),
    });
  }

  /** The error for a write's last refusal; a 429 says how long the server asked to wait (`retryAfterMs`). */
  private async writeError(response: Response, message: string): Promise<ApiError> {
    const payload = await this.readJson(response);
    const error = new ApiError(
      response.status === 429 ? `${message} (still rate limited after retrying; try again later)` : message,
      response.status,
      payload,
    );
    if (response.status === 429) {
      (error as ApiError & { retryAfterMs?: number }).retryAfterMs = retryAfterMs(response.headers, payload) ?? DEFAULT_RETRY_AFTER_MS;
    }
    return error;
  }

  /** How long this client is still rate limited for (ms, 0: not). Polls wait this out. */
  rateLimitedForMs(): number {
    return this.rateLimit.remainingMs();
  }

  /**
   * Answer a task parked in `INPUT_REQUIRED` the plain-A2A way: a new
   * `SendMessage` on the same task. Each answer is a DataPart
   * `{tool_call_id, result}` completing that call; a string is a text reply,
   * which the server applies when exactly one call is pending.
   *
   * For integrators speaking plain A2A. distri's own chat keeps using
   * {@link completeTool} (`client-tools`). The server applies the same rules:
   * the first answer wins, a duplicate is fine, an expired or conflicting one
   * is a JSON-RPC `-32602` ({@link A2AProtocolError}). Resolves with the task
   * at its next terminal state or park (a blocking `SendMessage`).
   */
  async respondToTask(
    agentId: string,
    taskId: string,
    answers: TaskToolAnswer[] | string,
    options?: A2ACallOptions & { contextId?: string },
  ): Promise<Message | Task> {
    const parts: Part[] = typeof answers === 'string'
      ? [{ kind: 'text', text: answers }]
      : answers.map((a) => ({ kind: 'data', data: { tool_call_id: a.tool_call_id, result: a.result ?? null } }) as Part);
    const message: Message = {
      kind: 'message',
      messageId: uuid(),
      role: 'user',
      taskId,
      ...(options?.contextId ? { contextId: options.contextId } : {}),
      parts,
    };
    const result = await this.a2aCall(agentId, A2A_METHODS.SEND_MESSAGE, toWireSendParams({ message }), options);
    return fromWireSendResult(result);
  }

  // ========== Durable runs ==========

  /**
   * Whether the server runs this agent durably: the agent card declares the
   * durable-runs A2A extension (`capabilities.extensions[].uri`). Cached per
   * client and agent; a failed card fetch is not cached and answers `false`.
   */
  async supportsDurableRuns(agentId?: string): Promise<boolean> {
    if (!agentId) return false;
    let answer = this.durableRunsByAgent.get(agentId);
    if (!answer) {
      const pending: Promise<boolean> = this.getCachedAgentCard(agentId).then(cardHasDurableRuns);
      answer = pending;
      this.durableRunsByAgent.set(agentId, pending);
      pending.catch(() => {
        if (this.durableRunsByAgent.get(agentId) === pending) this.durableRunsByAgent.delete(agentId);
      });
    }
    try {
      return await answer;
    } catch {
      return false;
    }
  }

  /**
   * List the pending calls (waits) of a thread's or a task's parked runs:
   * `GET /threads/{id}/pending-calls` or `GET /tasks/{id}/pending-calls`.
   * A server without durable runs (404) has none.
   */
  async listPendingCalls(target: { threadId: string } | { taskId: string }): Promise<PendingCall[]> {
    const path = 'threadId' in target
      ? `/threads/${encodeURIComponent(target.threadId)}/pending-calls`
      : `/tasks/${encodeURIComponent(target.taskId)}/pending-calls`;
    const response = await this.fetch(path);
    if (response.status === 404) return [];
    if (!response.ok) {
      throw new ApiError(`Failed to list pending calls: ${response.statusText || response.status}`, response.status);
    }
    const payload = await this.readJson(response);
    if (Array.isArray(payload)) return payload as PendingCall[];
    const wrapped = (payload as { pending_calls?: unknown } | undefined)?.pending_calls;
    return Array.isArray(wrapped) ? (wrapped as PendingCall[]) : [];
  }

  /**
   * Claim a pending call before running it, so two windows never both run a
   * tool: `POST /pending-calls/{id}/claim {instance_id}`. A 409 means another
   * instance holds the claim (`claimed: false`).
   */
  async claimPendingCall(id: string, instanceId: string, options: { signal?: AbortSignal } = {}): Promise<ClaimPendingCallResult> {
    // Sent again on a 429, the network failing or a 5xx (bounded): a claim refused
    // by the rate limit would leave the call to run nowhere. `signal` stops the
    // tries (a chat that unmounts): the last answer, or an abort, is thrown.
    const response = await this.sendWrite(
      (pinned) =>
        this.fetchAbsolute(`${this.config.baseUrl}/pending-calls/${encodeURIComponent(id)}/claim`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...pinned },
          body: JSON.stringify({ instance_id: instanceId }),
        }, { retryAttempts: 0, retryOnAuth: false, signal: options.signal }),
      { signal: options.signal },
    );
    const payload = (await this.readJson(response)) as Record<string, unknown> | undefined;
    if (response.status === 409) {
      return {
        claimed: false,
        ...(typeof payload?.claimed_by === 'string' ? { claimed_by: payload.claimed_by } : {}),
        ...(typeof payload?.until === 'string' ? { until: payload.until } : {}),
      };
    }
    if (!response.ok) {
      const error = new ApiError(`Failed to claim pending call ${id}: ${response.statusText || response.status}`, response.status, payload);
      if (response.status === 429) (error as ApiError & { retryAfterMs?: number }).retryAfterMs = retryAfterMs(response.headers, payload) ?? DEFAULT_RETRY_AFTER_MS;
      throw error;
    }
    return { claimed: true, ...(typeof payload?.until === 'string' ? { until: payload.until } : {}) };
  }

  // ============================================================
  // Tasks, questions and live events (phase 1)
  // ============================================================
  // Screen-facing calls. Every list is scoped by the server to the caller
  // in the token (an end user sees only their own tasks); nothing here
  // passes a user. Rows come back as camelCase TaskRow via the tolerant
  // `*FromWire` mappers in durable-runs.ts.

  /**
   * `GET /v1/tasks` with the filters, as {@link TaskRow}s (a bare array).
   * A query that asks for `no_reply` (`withNoReply`, or a `no_reply` state)
   * is read strictly: a state word this client does not know is `unknown`,
   * never `working`. For the total use {@link listTaskPage}.
   */
  async listTaskRows(query: TaskListQuery = {}): Promise<TaskRow[]> {
    const strict = asksNoReply(query);
    const states = queryStates(query);
    const qs = taskListParams(query).toString();
    const payload = await this.getJson(qs ? `/tasks?${qs}` : '/tasks', 'list tasks');
    const rows = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { tasks?: unknown })?.tasks)
        ? (payload as { tasks: unknown[] }).tasks
        : [];
    // Also filtered here, so a server that ignores a filter (today's
    // /v1/tasks reads only thread_id, parent_task_id and status) still
    // returns what was asked.
    return rows
      .map((r) => taskRowFromWire(r, { strict }))
      .filter(
        (t) =>
          (!query.rootsOnly || !t.parentTaskId) &&
          (states.length === 0 || (states as string[]).includes(t.state)) &&
          (!query.kind || t.kind === query.kind) &&
          (!query.agentId || t.agentId === query.agentId) &&
          // 'me' is known only to the server (the token).
          (!query.startedBy || query.startedBy === 'me' || !t.startedBy || t.startedBy.id === query.startedBy) &&
          (query.tags ?? []).every((tag) => t.tags.includes(tag)),
      );
  }

  /**
   * One page of `GET /v1/tasks` with its total (`with_total=1`): `{rows,
   * total, hasMore}`. Always asks for `no_reply` (`with_no_reply=1`) and
   * reads states strictly: an unknown word is `unknown`, never `working`.
   */
  async listTaskPage(query: TaskListQuery = {}): Promise<TaskPage> {
    const sp = taskListParams({ ...query, withNoReply: true });
    sp.set('with_total', '1');
    const payload = await this.getJson(`/tasks?${sp.toString()}`, 'list tasks');
    return taskPageFromWire(payload, query.offset ?? 0);
  }

  /**
   * `GET /v1/task-threads`: the caller's own conversations (phase 1: Mine),
   * each with its root tasks rolled up, paged by thread. `no_reply` comes as
   * its own state; states are read strictly.
   */
  async listTaskThreads(query: TaskThreadQuery = {}): Promise<TaskThreadPage> {
    const sp = new URLSearchParams();
    if (query.status === 'open') sp.set('open', '1');
    if (query.status === 'ended') sp.set('ended', '1');
    const tags = (query.tags ?? []).map((t) => t.trim()).filter(Boolean);
    if (tags.length) sp.set('tags', tags.join(','));
    if (query.kind) sp.set('kind', query.kind);
    if (query.agentId) sp.set('agent_id', query.agentId);
    if (query.search?.trim()) sp.set('search', query.search.trim());
    if (query.order) sp.set('order', query.order);
    if (query.limit !== undefined) sp.set('limit', String(query.limit));
    if (query.offset !== undefined) sp.set('offset', String(query.offset));
    const qs = sp.toString();
    const payload = await this.getJson(qs ? `/task-threads?${qs}` : '/task-threads', 'list threads');
    return taskThreadPageFromWire(payload, query.offset ?? 0);
  }

  /**
   * `POST /v1/tasks/{id}/retry`: start a failed, canceled or no-reply task
   * again, as the caller now (only its starter may). Sent once, never
   * retried by the client: pass a `clientRef` so that sending it again
   * answers with the same new task (`existing: true`).
   *
   * @throws TaskRetryConflictError (409) when `clientRef` names another
   *   task's start, or the task cannot be retried.
   * @throws ApiError for any other refusal (402, 403, 404, 429, …).
   */
  async retryTask(taskId: string, options: TaskRetryOptions = {}): Promise<TaskRetryResult> {
    const body = options.clientRef ? { client_ref: options.clientRef } : {};
    const response = await this.postOnce(`/tasks/${encodeURIComponent(taskId)}/retry`, body);
    const payload = await this.readJson(response);
    if (response.status === 409) {
      const message = typeof (payload as { error?: unknown })?.error === 'string'
        ? (payload as { error: string }).error
        : typeof (payload as { message?: unknown })?.message === 'string'
          ? (payload as { message: string }).message
          : `Task ${taskId} cannot be retried`;
      throw new TaskRetryConflictError(taskId, message, payload);
    }
    if (!response.ok) {
      throw new ApiError(`Failed to retry task ${taskId}: ${response.statusText || response.status}`, response.status, payload);
    }
    const raw = (payload as { task?: unknown })?.task ?? payload;
    return { task: taskRowFromWire(raw, { strict: true }), existing: response.status === 200 };
  }

  /**
   * One task with its smaller tasks: the row from `GET /v1/tasks/{id}`,
   * the children from the run tree `GET /v1/runs/{id}` (falling back to
   * `GET /v1/tasks?parent_task_id=` direct children when the run route is
   * closed to the caller). With `runTree: false` (distri cloud, which has no
   * run tree route) the run tree is never asked for.
   *
   * @throws ApiError 404 when the task is unknown or not the caller's.
   */
  async getTaskDetail(taskId: string, query: TaskDetailQuery = {}): Promise<TaskDetail> {
    const id = encodeURIComponent(taskId);
    const strict = !!query.withNoReply;
    const [rowRaw, runRaw, filesRaw] = await Promise.all([
      this.getJson(strict ? `/tasks/${id}?with_no_reply=1` : `/tasks/${id}`, `fetch task ${taskId}`),
      this.config.runTree ? this.getJson(`/runs/${id}`, `fetch run ${taskId}`).catch(() => undefined) : Promise.resolve(undefined),
      // Signed links (15 min) are made only here, not on list rows.
      this.getJson(`/tasks/${id}/files`, `list files of ${taskId}`).catch(() => undefined),
    ]);
    const row = taskRowFromWire(rowRaw, { strict });
    if (row.files.length === 0 && filesRaw) {
      const files = Array.isArray(filesRaw) ? filesRaw : (filesRaw as { files?: unknown })?.files;
      row.files = taskRowFromWire({ files }).files;
    }
    let childTasks: TaskRow[];
    if (runRaw && typeof runRaw === 'object') {
      childTasks = childTasksFromRun(runRaw);
    } else {
      const under = await this.listTaskRows({ parentTaskId: taskId }).catch(() => [] as TaskRow[]);
      childTasks = under.filter((t) => t.parentTaskId === taskId);
    }
    if (row.children.total === 0 && childTasks.length > 0) {
      row.children = {
        total: childTasks.length,
        done: childTasks.filter((t) => t.state === 'done').length,
        failed: childTasks.filter((t) => t.state === 'failed').length,
        needsInput: childTasks.filter((t) => t.needsInput).length,
      };
    }
    // The row's own question, else an open one from its pending calls.
    if (!row.question && row.state === 'needs_input') {
      const calls = await this.listPendingCalls({ taskId }).catch(() => [] as PendingCall[]);
      const open = calls.find((c) => isQuestionCall(c) && c.status === 'pending');
      row.question = open ? questionFromWire(open, taskId) : null;
    }
    const rawObj = rowRaw && typeof rowRaw === 'object' ? (rowRaw as { inputs?: unknown; steps?: unknown; questions?: unknown }) : undefined;
    const inputs = rawObj?.inputs;
    return {
      ...row,
      childTasks,
      // Only from a server that sends them (the Tasks redesign); absent otherwise.
      ...(Array.isArray(rawObj?.steps) ? { steps: taskStepsFromWire(rawObj!.steps) } : {}),
      ...(Array.isArray(rawObj?.questions) ? { questions: taskQuestionsFromWire(rawObj!.questions, row.id || taskId) } : {}),
      ...(inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? { inputs: inputs as Record<string, unknown> } : {}),
    };
  }

  /**
   * `POST /v1/tasks/{id}/cancel`: stop a task and the smaller tasks under it.
   * Canceling a finished task is a no-op on the server. (Named apart from
   * the A2A {@link cancelTask}(agentId, taskId).)
   */
  async cancelTaskById(taskId: string): Promise<void> {
    await this.sendJson(`/tasks/${encodeURIComponent(taskId)}/cancel`, {}, `cancel task ${taskId}`);
  }

  /** `POST /v1/tasks`: start one task by kind (or agent). */
  async createTask(task: NewTask): Promise<TaskRow> {
    const payload = await this.sendJson('/tasks', newTaskToWire(task), 'start task');
    const raw = (payload as { task?: unknown })?.task ?? payload;
    return taskRowFromWire(raw);
  }

  /** `POST /v1/tasks/batch`: start several at once, all or none. */
  async createTasks(tasks: NewTask[]): Promise<TaskRow[]> {
    const payload = await this.sendJson('/tasks/batch', { tasks: tasks.map(newTaskToWire) }, 'start tasks');
    const raw = Array.isArray(payload) ? payload : (payload as { tasks?: unknown[] })?.tasks ?? [];
    return raw.map((r) => taskRowFromWire(r));
  }

  /** `GET /v1/task-kinds`: the kinds the caller may start (filtered by the server). */
  async listTaskKinds(): Promise<TaskKind[]> {
    const payload = await this.getJson('/task-kinds', 'list task kinds');
    const raw = Array.isArray(payload) ? payload : (payload as { kinds?: unknown[] })?.kinds ?? [];
    return raw.map((k) => taskKindFromWire(k)).filter((k): k is TaskKind => k !== null);
  }

  /** `GET /v1/runs/counts`: the caller's tasks by state. */
  async getTaskCounts(query: TaskCountsQuery = {}): Promise<TaskCounts> {
    const params = new URLSearchParams();
    if (query.startedOnly) params.set('started_only', 'true');
    if (query.startedBy) params.set('started_by', query.startedBy);
    if (query.kind) params.set('kind', query.kind);
    const tags = (query.tags ?? []).map((t) => t.trim()).filter(Boolean);
    if (tags.length) params.set('tags', tags.join(','));
    if (query.withNoReply) params.set('with_no_reply', '1');
    const qs = params.toString();
    return taskCountsFromWire(await this.getJson(qs ? `/runs/counts?${qs}` : '/runs/counts', 'fetch task counts'));
  }

  /** `GET /v1/questions`: open questions across the caller's tasks. */
  async listQuestions(): Promise<Question[]> {
    const payload = await this.getJson('/questions', 'list questions');
    const raw = Array.isArray(payload) ? payload : (payload as { questions?: unknown[] })?.questions ?? [];
    return raw.map((q) => questionFromWire(q)).filter((q): q is Question => q !== null);
  }

  /**
   * `POST /v1/pending-calls/{callId}/answer`: answer a server question with
   * text, a choice or an approval. The server checks the caller may read the
   * task and wakes the run. A 409 means it was already answered or closed.
   */
  async answerQuestion(callId: string, answer: QuestionAnswer, options?: { headers?: Record<string, string> }): Promise<void> {
    const response = await this.postOnce(`/pending-calls/${encodeURIComponent(callId)}/answer`, questionAnswerToWire(answer), options?.headers);
    if (response.status === 409) {
      throw new ToolCallClosedError(callId, 'conflict', await this.readJson(response));
    }
    if (!response.ok) {
      throw new ApiError(`Failed to answer ${callId}: ${response.statusText || response.status}`, response.status, await this.readJson(response));
    }
  }

  /**
   * The caller's live stream, `GET /v1/events` (SSE over fetch, so the
   * bearer header goes with it). `onEvent` runs once per event; the promise
   * resolves when the server closes the stream or `signal` aborts, and
   * rejects when the stream cannot be opened (the hooks then poll).
   */
  async subscribeEvents(
    onEvent: (event: TaskEvent) => void,
    options?: {
      signal?: AbortSignal;
      lastEventId?: string;
      onOpen?: () => void;
      /** Sent as they are (e.g. the exact `Authorization` a caller checked). */
      headers?: Record<string, string>;
    },
  ): Promise<void> {
    const response = await this.fetch('/events', {
      method: 'GET',
      headers: {
        ...options?.headers,
        Accept: 'text/event-stream',
        ...(options?.lastEventId ? { 'Last-Event-ID': options.lastEventId } : {}),
      },
      signal: options?.signal,
    });
    if (!response.ok || !response.body) {
      throw new ApiError(`Failed to open events: ${response.statusText || response.status}`, response.status);
    }
    options?.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName: string | undefined;
    let eventId: string | undefined;
    let data: string[] = [];
    const dispatch = () => {
      if (data.length === 0) {
        eventName = undefined;
        eventId = undefined;
        return;
      }
      const text = data.join('\n');
      data = [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const ev = taskEventFromWire(parsed, eventName, eventId);
      eventName = undefined;
      eventId = undefined;
      if (ev) onEvent(ev);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        // Line ends are CRLF, LF or CR; a CR at the chunk's end may be half of a CRLF.
        let m: RegExpExecArray | null;
        while ((m = /\r\n|\n|\r(?=[^\n])/.exec(buffer))) {
          const line = buffer.slice(0, m.index);
          buffer = buffer.slice(m.index + m[0].length);
          if (line === '') dispatch();
          else if (line.startsWith(':')) continue;
          else if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('id:')) eventId = line.slice(3).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      // An event cut off by the end of the stream is discarded (SSE spec).
    } catch (error) {
      if (options?.signal?.aborted) return;
      throw error;
    } finally {
      reader.releaseLock?.();
    }
  }

  // ============================================================
  // End-user records (`/v1/end-users`): members and server keys only
  // ============================================================

  /** `GET /v1/end-users`: records with their counts, most recently seen first, keyset paged. */
  async listEndUsers(query: EndUserListQuery = {}): Promise<EndUserPage> {
    const qs = endUserListQueryString(query);
    const payload = (await this.getJson(qs ? `/end-users?${qs}` : '/end-users', 'list end users')) as Partial<EndUserPage> | undefined;
    const items = payload?.items ?? [];
    return { items, next_cursor: payload?.next_cursor ?? null, total: typeof payload?.total === 'number' ? payload.total : items.length };
  }

  /** `GET /v1/end-users/facets`: the distinct accounts and groups of live records (at most 200 each), for filters. */
  async getEndUserFacets(): Promise<EndUserFacets> {
    const payload = (await this.getJson('/end-users/facets', 'fetch end-user facets')) as Partial<EndUserFacets> | undefined;
    return { accounts: payload?.accounts ?? [], groups: payload?.groups ?? [] };
  }

  /** `GET /v1/end-users/{external_id}`: the record, counts and cap. @throws ApiError 404 when missing or deleted. */
  async getEndUser(ref: EndUserRef): Promise<EndUserDetail> {
    return (await this.getJson(endUserPath(ref), `fetch end user ${ref.externalId}`)) as EndUserDetail;
  }

  /** `POST /v1/end-users`: create a record ahead of the first pass. @throws ApiError 409 when it exists. */
  async createEndUser(record: NewEndUser): Promise<EndUser> {
    return (await this.sendJson('/end-users', record, 'create end user')) as EndUser;
  }

  /** `PATCH /v1/end-users/{external_id}`: change fields; `null` clears one. */
  async updateEndUser(ref: EndUserRef, patch: EndUserPatch): Promise<EndUser> {
    return (await this.sendEndUser('PATCH', endUserPath(ref), patch, `update end user ${ref.externalId}`)) as EndUser;
  }

  /** `DELETE /v1/end-users/{external_id}`: remove the person's data (idempotent). */
  async deleteEndUser(ref: EndUserRef): Promise<EndUserDeleted> {
    return (await this.sendEndUser('DELETE', endUserPath(ref), undefined, `delete end user ${ref.externalId}`)) as EndUserDeleted;
  }

  /** `POST /v1/end-users/{external_id}/export`: start an export job. */
  async exportEndUser(ref: EndUserRef): Promise<EndUserExportJob> {
    return (await this.sendJson(endUserPath(ref, '/export'), {}, `export end user ${ref.externalId}`)) as EndUserExportJob;
  }

  /** `GET /v1/end-users/{external_id}/export/{job_id}`: the job's state and, when ready, a 15-minute link. */
  async getEndUserExport(ref: EndUserRef, jobId: string): Promise<EndUserExportStatus> {
    return (await this.getJson(endUserPath(ref, `/export/${encodeURIComponent(jobId)}`), `fetch export ${jobId}`)) as EndUserExportStatus;
  }

  /** A PATCH or DELETE sent once (no retries), like {@link sendJson}. */
  private async sendEndUser(method: 'PATCH' | 'DELETE', path: string, body: unknown, what: string): Promise<unknown> {
    const response = await this.fetchAbsolute(`${this.config.baseUrl}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }, { retryAttempts: 0 });
    if (!response.ok) {
      throw new ApiError(`Failed to ${what}: ${response.statusText || response.status}`, response.status, await this.readJson(response));
    }
    return this.readJson(response);
  }

  private async getJson(path: string, what: string): Promise<unknown> {
    const response = await this.fetch(path);
    if (!response.ok) {
      throw new ApiError(`Failed to ${what}: ${response.statusText || response.status}`, response.status, await this.readJson(response));
    }
    return this.readJson(response);
  }

  /**
   * A POST that is sent once: starting a task, cancelling, answering. The client's default retries would
   * start a task twice when the first try reached the server and only the reply was lost, and turn an
   * answer that went through into a 409.
   */
  private postOnce(path: string, body: unknown, headers?: Record<string, string>): Promise<Response> {
    return this.fetchAbsolute(`${this.config.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }, { retryAttempts: 0 });
  }

  private async sendJson(path: string, body: unknown, what: string): Promise<unknown> {
    const response = await this.postOnce(path, body);
    if (!response.ok) {
      throw new ApiError(`Failed to ${what}: ${response.statusText || response.status}`, response.status, await this.readJson(response));
    }
    return this.readJson(response);
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      const text = await response.text();
      return text ? JSON.parse(text) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Complete an inline hook with a mutation payload.
   */
  async completeInlineHook(hookId: string, mutation: any): Promise<void> {
    const response = await this.fetch(`/event/hooks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify({
        hook_id: hookId,
        mutation,
      }),
    });

    if (!response.ok) {
      throw new ApiError(`Failed to complete inline hook: ${response.statusText}`, response.status);
    }
  }

  /**
   * Get the base URL for making direct requests
   */
  get baseUrl(): string {
    return this.config.baseUrl;
  }

  private applyTokens(accessToken: string, refreshToken?: string): void {
    this.accessToken = accessToken;
    if (refreshToken) {
      this.refreshToken = refreshToken;
    }
    // The token cleared while a refresh runs is not announced: only whom the new one names.
    this.credentialsChanged();
  }

  /**
   * Ensure access token is valid, refreshing if necessary.
   * Call this before starting operations (e.g. sending messages) to
   * proactively refresh an expiring token instead of failing mid-request.
   *
   * Skipped entirely when the caller has supplied a static auth signal
   * in `config.headers` — `x-api-key` or a non-Bearer `Authorization`
   * (e.g. a long-lived JWT). Those auths are stamped on every request
   * via `applyHeaders(this.config.headers)` in `fetchAbsolute`, so the
   * managed-token path is unused.
   */
  async ensureAccessToken(): Promise<void> {
    if (this.hasStaticAuthHeader()) {
      return;
    }
    if (!this.accessToken || this.isTokenExpiring(this.accessToken)) {
      if (this.refreshToken || this.onTokenRefresh) {
        await this.refreshTokens();
      } else if (!this.accessToken) {
        throw new ApiError('No access token available', 401);
      } else {
        throw new ApiError('Access token expired and no refresh mechanism available', 401);
      }
    }
  }

  /** True iff the user provided a static auth header in `config.headers`. */
  private hasStaticAuthHeader(): boolean {
    const h = this.config.headers;
    if (!h) return false;
    return Boolean(h['x-api-key'] || h['X-Api-Key'] || h['Authorization'] || h['authorization']);
  }

  private async refreshTokens(): Promise<void> {
    if (!this.refreshToken && !this.onTokenRefresh) {
      return;
    }
    if (!this.refreshPromise) {
      this.refreshPromise = this.performTokenRefresh().finally(() => {
        this.refreshPromise = undefined;
      });
    }
    return this.refreshPromise;
  }

  private async performTokenRefresh(): Promise<void> {
    if (this.onTokenRefresh) {
      // If we are using a callback, we MUST reset the token first to ensure
      // any concurrent requests also wait for the new token.
      this.accessToken = undefined;
      const newToken = await this.onTokenRefresh();
      if (newToken) {
        this.applyTokens(newToken);
        return;
      }
    }

    if (!this.refreshToken) {
      return;
    }

    const response = await this.fetchAbsolute(
      `${this.config.baseUrl}/token`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...this.config.headers,
        },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: this.refreshToken,
        }),
      },
      { skipAuth: true, retryOnAuth: false }
    );

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to refresh token', response.status);
    }

    const tokens = await response.json();
    if (!tokens?.access_token || !tokens?.refresh_token) {
      throw new ApiError('Invalid token response', response.status);
    }
    this.applyTokens(tokens.access_token, tokens.refresh_token);
  }

  private isTokenExpiring(token: string): boolean {
    const expiresAt = this.getTokenExpiry(token);
    if (!expiresAt) {
      return false;
    }
    return expiresAt <= Date.now() + this.tokenRefreshSkewMs;
  }

  private getTokenExpiry(token: string): number | null {
    const payload = this.decodeJwtPayload(token);
    const exp = payload?.exp;
    if (typeof exp !== 'number') {
      return null;
    }
    return exp * 1000;
  }

  private decodeJwtPayload(token: string): Record<string, any> | null {
    const parts = token.split('.');
    if (parts.length < 2) {
      return null;
    }
    const decoded = this.decodeBase64Url(parts[1]);
    if (!decoded) {
      return null;
    }
    try {
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }

  private decodeBase64Url(value: string): string | null {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
    try {
      if (typeof atob === 'function') {
        return atob(padded);
      }
      const buffer = (globalThis as any).Buffer;
      if (typeof buffer !== 'undefined') {
        return buffer.from(padded, 'base64').toString('utf8');
      }
    } catch {
      return null;
    }
    return null;
  }

  private applyAuthHeader(headers: Headers): void {
    if (this.accessToken && !headers.has('authorization')) {
      headers.set('Authorization', `Bearer ${this.accessToken}`);
    }
  }

  /**
   * Enhanced fetch with retry logic
   */
  private async fetchAbsolute(
    url: RequestInfo | URL,
    initialInit?: RequestInit,
    options?: { skipAuth?: boolean; retryOnAuth?: boolean; signal?: AbortSignal; retryAttempts?: number }
  ): Promise<Response> {
    const { skipAuth = false, retryOnAuth = true } = options ?? {};
    const retryAttempts = options?.retryAttempts ?? this.config.retryAttempts;
    const init = await this.config.interceptor(initialInit);
    // Construct the full URL using baseUrl
    let lastError: Error | undefined;

    // Merge headers (config first, then init) and always ensure a Content-Type for body requests
    const headers = new Headers();
    const applyHeaders = (src?: HeadersInit) => {
      if (!src) return;
      if (src instanceof Headers) {
        src.forEach((value, key) => headers.set(key, value));
      } else if (Array.isArray(src)) {
        src.forEach(([key, value]) => headers.set(key, value));
      } else if (typeof src === 'object') {
        Object.entries(src).forEach(([key, value]) => {
          if (typeof value === 'string') {
            headers.set(key, value);
          }
        });
      }
    };

    applyHeaders(this.config.headers);
    applyHeaders(init?.headers);

    const hasBody =
      init?.body !== undefined &&
      !(init.body instanceof FormData) &&
      !(init.body instanceof Blob);

    if (!headers.has('content-type') && hasBody) {
      headers.set('Content-Type', 'application/json');
    }

    if (!skipAuth) {
      await this.ensureAccessToken();
      this.applyAuthHeader(headers);
    }

    for (let attempt = 0; attempt <= retryAttempts; attempt++) {
      try {
        const controller = new AbortController();
        const signal = options?.signal ?? init?.signal ?? undefined;
        if (signal?.aborted) {
          controller.abort(signal.reason);
        } else {
          signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
        }
        const timeoutId = setTimeout(() => controller.abort(), this.config.timeout);

        let response: Response;
        // Whom the request leaves as (a 429 is charged to that identity, not to one that came since).
        const sentAs = this.rateLimit.currentIdentity;
        try {
          response = await this.config.fetchImpl(url, {
            ...init,
            signal: controller.signal,
            headers,
          });
        } catch (fetchError) {
          // The request itself failed (any fetch: the platform's TypeError,
          // expo/fetch's FetchError, a timeout's abort): a retry may work.
          markRequestFailure(fetchError);
          throw fetchError;
        } finally {
          clearTimeout(timeoutId);
        }
        if (response.status === 429) {
          // Every tab of this person shares the server's bucket: polls wait this out.
          // The wait is in the body (`retry_after`): a cross-origin page cannot read Retry-After.
          // Noted against whom the request was sent as: a switch meanwhile drops it.
          void peekJson(response).then((payload) =>
            this.rateLimit.note(retryAfterMs(response.headers, payload) ?? DEFAULT_RETRY_AFTER_MS, sentAs),
          );
        }
        if (!skipAuth && retryOnAuth && response.status === 401 && (this.refreshToken || this.onTokenRefresh)) {
          const refreshed = await this.refreshTokens().then(() => true).catch(() => false);
          if (refreshed) {
            return this.fetchAbsolute(url, initialInit, { skipAuth, retryOnAuth: false, signal, retryAttempts });
          }
        }
        return response;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        if ((options?.signal ?? init?.signal)?.aborted) throw lastError;

        if (attempt < retryAttempts) {
          this.debug(`Request failed (attempt ${attempt + 1}), retrying in ${this.config.retryDelay}ms...`);
          await this.delay(this.config.retryDelay);
        }
      }
    }
    throw lastError!;
  }

  /**
   * Resolve secret values by key names via the server's /secrets/resolve endpoint.
   */
  async resolveSecrets(keys: string[]): Promise<Record<string, string>> {
    const response = await this.fetch('/secrets/resolve', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.config.headers,
      },
      body: JSON.stringify({ keys }),
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to resolve secrets', response.status);
    }
    const data = await response.json();
    return data.resolved;
  }

  /**
   * Fetch an OAuth connection token by connection ID.
   */
  async getConnectionToken(connectionId: string): Promise<{ access_token: string; token_type?: string; expires_at?: string }> {
    const response = await this.fetch(`/connections/${encodeURIComponent(connectionId)}/token`, {
      method: 'POST',
      headers: {
        ...this.config.headers,
      },
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new ApiError(errorData.error || 'Failed to get connection token', response.status);
    }
    return response.json();
  }

  /** Call a registered tool via the server's /tools/call endpoint. */
  /**
   * Proxy an HTTP request through the Distri server.
   *
   * Sends the raw HttpRequestInput to `POST /request` so the server can
   * resolve secrets, inject connection tokens, and execute the request.
   */
  async proxyRequest(input: import('./http-request').HttpRequestInput): Promise<import('./http-request').HttpRequestResponse> {
    const response = await this.fetch('/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.config.headers },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      throw new ApiError(`Request proxy failed: ${response.statusText}`, response.status);
    }
    return response.json();
  }

  async callTool(toolName: string, input: Record<string, unknown>): Promise<unknown> {
    const resp = await this.fetch('/tools/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool_name: toolName, input }),
    })
    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      throw new Error(`Tool '${toolName}' failed (${resp.status}): ${text}`)
    }
    return resp.json()
  }

  /**
   * `fetch` against the base URL, with the client's auth. `retryAttempts`
   * overrides how often a request that failed on the way is sent again (a
   * caller with its own retries passes 0).
   */
  public async fetch(input: RequestInfo | URL, initialInit?: RequestInit, options?: { retryAttempts?: number }): Promise<Response> {
    // Construct the full URL using baseUrl
    const url = `${this.config.baseUrl}${input}`;
    return this.fetchAbsolute(url, initialInit, options?.retryAttempts !== undefined ? { retryAttempts: options.retryAttempts } : undefined);
  }

  /**
   * Delay utility
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Debug logging
   */
  private debug(...args: any[]): void {
    if (this.config.debug) {
      console.log('[DistriClient]', ...args);
    }
  }

  /**
   * Helper method to create A2A messages
   */
  static initMessage(

    parts: Part[] | string,
    role: 'agent' | 'user' = 'user',
    message: Omit<Partial<Message>, 'parts' | 'role' | 'kind'>
  ): Message {
    return {
      messageId: message.messageId || uuid(),
      taskId: message.taskId || uuid(),
      contextId: message.contextId,
      role,
      parts: Array.isArray(parts) ? parts : [{ kind: 'text', text: parts.trim() }],
      ...message,
      kind: 'message'
    };
  }

  /**
   * Create a DistriMessage instance
   */
  static initDistriMessage(
    role: DistriMessage['role'],
    parts: DistriPart[],
    id?: string,
    created_at?: number,
  ): DistriMessage {
    return {
      id: id || uuid(),
      role,
      parts,
      created_at: created_at || new Date().getTime(),
    };
  }

  /**
   * Helper method to create message send parameters.
   *
   * Pass `dynamicMetadata` to inject `dynamic_sections` and/or `dynamic_values`
   * into the metadata so the server can apply them to prompt templates.
   */
  static initMessageParams(
    message: Message,
    configuration?: MessageSendParams['configuration'],
    metadata?: any,
    dynamicMetadata?: DynamicMetadata,
  ): MessageSendParams {
    const mergedMetadata = {
      ...metadata,
      ...(dynamicMetadata?.dynamic_sections ? { dynamic_sections: dynamicMetadata.dynamic_sections } : {}),
      ...(dynamicMetadata?.dynamic_values ? { dynamic_values: dynamicMetadata.dynamic_values } : {}),
    };

    return {
      message,
      configuration: {
        acceptedOutputModes: ['text/plain'],
        blocking: false, // Default to non-blocking for streaming
        ...configuration
      },
      metadata: Object.keys(mergedMetadata).length > 0 ? mergedMetadata : metadata,
    };
  }

  /**
   * Create MessageSendParams from a DistriMessage using InvokeContext.
   *
   * Pass `dynamicMetadata` to inject `dynamic_sections` and/or `dynamic_values`
   * into the metadata so the server can apply them to prompt templates.
   */
  static initDistriMessageParams(
    message: DistriMessage,
    context: InvokeContext,
    dynamicMetadata?: DynamicMetadata,
  ): MessageSendParams {
    const a2aMessage = convertDistriMessageToA2A(message, context);
    const contextMetadata = context.getMetadata?.() || {};
    const mergedMetadata = {
      ...contextMetadata,
      ...(dynamicMetadata?.dynamic_sections ? { dynamic_sections: dynamicMetadata.dynamic_sections } : {}),
      ...(dynamicMetadata?.dynamic_values ? { dynamic_values: dynamicMetadata.dynamic_values } : {}),
    };
    return {
      message: a2aMessage,
      metadata: Object.keys(mergedMetadata).length > 0 ? mergedMetadata : contextMetadata,
    };
  }

  /**
   * Create a `DistriWikiClient` pre-configured with this client's `baseUrl`,
   * `accessToken`, `workspaceId`, `headers`, and `fetchImpl` for `/v1/wiki/*`,
   * `/v1/analytics/*`, `/v1/wiki/export`, `/v1/tasks/query`, and reflection signals.
   */
  createWikiClient(
    overrides: Partial<DistriWikiClientConfig> = {},
  ): DistriWikiClient {
    const version = this.config.apiVersion.replace(/^\/+|\/+$/g, '');
    const rawBase = this.config.baseUrl.replace(/\/+$/, '');
    const baseUrl =
      overrides.baseUrl ??
      (rawBase.endsWith(`/${version}`) ? rawBase : `${rawBase}/${version}`);
    return new DistriWikiClient({
      baseUrl,
      accessToken: overrides.accessToken ?? this.accessToken,
      workspaceId: overrides.workspaceId ?? this.config.workspaceId,
      endUserKey: overrides.endUserKey,
      headers: {
        ...this.config.headers,
        ...(overrides.headers ?? {}),
      },
      readScope: overrides.readScope,
      protocol: overrides.protocol,
      fetchImpl: overrides.fetchImpl ?? this.config.fetchImpl,
      onReflectionSignal: overrides.onReflectionSignal,
    });
  }
}

/** The `data:` payload of each SSE event in `text` (events end at a blank line). */
function sseDataBlocks(text: string): string[] {
  const out: string[] = [];
  for (const block of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const lines = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
    if (lines.length > 0) out.push(lines.join('\n'));
  }
  return out;
}
