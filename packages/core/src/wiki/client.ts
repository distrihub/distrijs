/**
 * DistriWikiClient — canonical HTTP/JSON-RPC + REST client for Distri Wiki,
 * Spyglass Analytics, Document Export, Blobs, Tasks Query, and Reflection Signals
 * (`T830` / `T831` / `T835` / `distri-cloud#448` / `#70345`).
 *
 * Endpoints:
 * - Wiki JSON-RPC: `POST {baseUrl}/wiki/rpc` (`canopy-wiki-rpc` JSON-RPC 2.0)
 * - Wiki REST: `/wiki/spaces`, `/wiki/pages`, `/wiki/pages/{id}/patch`,
 *   `/wiki/pages/{id}/publish`, `/wiki/pages/{id}/archive`, `/wiki/pages/{id}/restore`,
 *   `/wiki/pages/{id}/comments`, `/wiki/pages/{id}/proposals`, `/wiki/context`, `/wiki/export`
 * - Blobs: `POST {baseUrl}/wiki/blobs?space_id=<space>&mime=<mime>` &
 *   `GET {baseUrl}/wiki/blobs/{space}/{sha256}`
 * - Analytics (Spyglass): `/analytics/cubes`, `/analytics/cubes/{slug}`,
 *   `/analytics/query`, `/analytics/reports`, `/analytics/reports/{id}`,
 *   `/analytics/reports/{id}/export`, `/analytics/reports/{id}/refresh`
 * - Tasks: `POST {baseUrl}/tasks/query`
 * - Reflection: `POST {baseUrl}/reflection/signals`
 *
 * Tenancy headers on every request (when provided):
 * - `Authorization: Bearer <token>`
 * - `X-Workspace-Id: <workspaceId>`
 * - `X-End-User-Key: <endUserKey>`
 */

import type {
  AnalyticsCubeConfig,
  CreateAnalyticsReportInput,
  CreateWikiSpaceParams,
  DocStatus,
  ExecuteAnalyticsQueryInput,
  ExportAnalyticsReportInput,
  ExportDocument,
  ExportTarget,
  ListAnalyticsReportsParams,
  ReadScope,
  ReflectionSignal,
  ReflectionSignalAck,
  RefreshAnalyticsReportResponse,
  RemoteQueryResponse,
  TasksQueryParams,
  TasksQueryResult,
  UpsertAnalyticsCubeInput,
  WikiBlobRecord,
  WikiComment,
  WikiCommentParams,
  WikiDocument,
  WikiEditParams,
  WikiExportResponse,
  WikiLsParams,
  WikiLsResult,
  WikiNewParams,
  WikiPatchParams,
  WikiProposal,
  WikiProposeParams,
  WikiPublishParams,
  WikiRpcMethod,
  WikiShowParams,
  WikiSpaceSummary,
  WikiStartParams,
  WikiStartResult,
} from './types';

export interface DistriWikiClientConfig {
  /** Base URL including `/v1` (e.g. `https://api.distri.dev/v1` or `http://127.0.0.1:1341/v1`). */
  baseUrl: string;
  /** End-user or member Distri access token (`Authorization: Bearer <token>`). */
  accessToken?: string;
  /** Workspace id sent via `X-Workspace-Id`. */
  workspaceId?: string;
  /** Caller end-user key sent via `X-End-User-Key`. */
  endUserKey?: string;
  /** Extra headers merged into every request. */
  headers?: Record<string, string>;
  /** Default read scope for `wiki.start` (`own_only` for user spaces). */
  readScope?: ReadScope;
  /** Wire protocol: `'rpc'` (JSON-RPC), `'rest'` (distri-cloud #448 REST), or `'auto'` (tries RPC, falls back to REST on 404). */
  protocol?: 'rpc' | 'rest' | 'auto';
  /** Optional custom fetch implementation (e.g. retryOn429 or local stub transport). */
  fetchImpl?: typeof fetch;
  /** Optional observer invoked whenever a Level 2 reflection signal is emitted. */
  onReflectionSignal?: (signal: ReflectionSignal) => void;
}

interface JsonRpcResponse<T> {
  jsonrpc: '2.0';
  id: string | number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export class DistriWikiRpcError extends Error {
  readonly code: number;
  readonly method: string;
  readonly data?: unknown;

  constructor(method: string, code: number, message: string, data?: unknown) {
    super(`Distri wiki RPC ${method} failed (${code}): ${message}`);
    this.name = 'DistriWikiRpcError';
    this.code = code;
    this.method = method;
    this.data = data;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeRestSpace(raw: Record<string, unknown>): WikiSpaceSummary {
  const ownerKey =
    (raw.owner_key as string | null | undefined) ??
    (raw.owner_end_user_key as string | null | undefined) ??
    null;
  return {
    space_id: String(raw.id ?? raw.space_id ?? raw.slug ?? ''),
    kind: (raw.kind as WikiSpaceSummary['kind']) ?? 'workspace',
    title: String(raw.title ?? raw.slug ?? 'Space'),
    slug: typeof raw.slug === 'string' ? raw.slug : undefined,
    owner_key: ownerKey,
    owner_end_user_key: (raw.owner_end_user_key as string | null | undefined) ?? ownerKey,
    protection_policy: raw.protection_policy as WikiSpaceSummary['protection_policy'] | undefined,
    metadata: (raw.metadata as Record<string, unknown> | undefined) ?? undefined,
  };
}

function normalizeRestDoc(raw: Record<string, unknown>, fallbackBody?: string): WikiDocument {
  const page = (raw.page ?? raw) as Record<string, unknown>;
  const rev = raw.revision as Record<string, unknown> | undefined;
  return {
    doc_id: String(page.id ?? page.doc_id ?? ''),
    space_id: String(page.space_id ?? ''),
    path: String(page.path ?? ''),
    title: String(page.title ?? ''),
    doc_form: (page.doc_form as WikiDocument['doc_form']) ?? 'page',
    format: String(page.format ?? 'doc/markdown@v1'),
    status: (page.status ?? page.lifecycle_status ?? 'draft') as DocStatus,
    visibility: (page.visibility as WikiDocument['visibility']) ?? 'private',
    rev: Number(page.head_rev ?? page.rev ?? rev?.rev ?? 1),
    body_markdown:
      typeof rev?.body_markdown === 'string'
        ? rev.body_markdown
        : typeof page.body_markdown === 'string'
          ? page.body_markdown
          : fallbackBody,
    bundle_manifest:
      (rev?.bundle_manifest as WikiDocument['bundle_manifest']) ??
      (page.bundle_manifest as WikiDocument['bundle_manifest']) ??
      undefined,
    envelope_meta: (page.envelope_meta as Record<string, unknown> | undefined) ?? undefined,
    author_end_user_key:
      typeof page.author_end_user_key === 'string' ? page.author_end_user_key : undefined,
    created_at: String(page.created_at ?? new Date().toISOString()),
    updated_at: String(page.updated_at ?? new Date().toISOString()),
  };
}

export class DistriWikiClient {
  private readonly baseUrl: string;
  private readonly accessToken?: string;
  private readonly workspaceId?: string;
  private readonly endUserKey?: string;
  private readonly extraHeaders?: Record<string, string>;
  private readonly defaultReadScope: ReadScope;
  private protocol: 'rpc' | 'rest' | 'auto';
  private readonly fetchImpl: typeof fetch;
  private readonly onReflectionSignal?: (signal: ReflectionSignal) => void;
  private readonly spaceUuidCache = new Map<string, string>();
  private resolvedEndUserKey?: string;
  private nextRpcId = 1;

  constructor(config: DistriWikiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.accessToken = config.accessToken;
    this.workspaceId = config.workspaceId;
    this.endUserKey = config.endUserKey;
    this.extraHeaders = config.headers;
    this.defaultReadScope = config.readScope ?? 'own_only';
    this.protocol = config.protocol ?? 'auto';
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.onReflectionSignal = config.onReflectionSignal;
  }

  private headers(contentType?: string): Record<string, string> {
    const h: Record<string, string> = {
      ...(this.extraHeaders ?? {}),
    };
    if (this.workspaceId) {
      h['X-Workspace-Id'] = this.workspaceId;
    }
    if (this.endUserKey) {
      h['X-End-User-Key'] = this.endUserKey;
    }
    if (this.accessToken) {
      h['Authorization'] = `Bearer ${this.accessToken}`;
    }
    if (contentType) {
      h['Content-Type'] = contentType;
    }
    return h;
  }

  private async restJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(body !== undefined ? 'application/json' : undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new DistriWikiRpcError(`${method} ${path}`, resp.status, text || resp.statusText);
    }
    return (await resp.json()) as T;
  }

  private async resolveRestSpaceId(spaceIdOrSlug: string): Promise<string> {
    if (UUID_RE.test(spaceIdOrSlug)) return spaceIdOrSlug;
    const cached = this.spaceUuidCache.get(spaceIdOrSlug);
    if (cached) return cached;
    const list = await this.restJson<{ spaces: Array<Record<string, unknown>> }>('GET', '/wiki/spaces');
    const found = list.spaces.find((s) => s.slug === spaceIdOrSlug || s.id === spaceIdOrSlug);
    if (found && typeof found.id === 'string') {
      this.spaceUuidCache.set(spaceIdOrSlug, found.id);
      return found.id;
    }
    const isClassroom = spaceIdOrSlug.includes('classroom');
    if (!isClassroom && !this.resolvedEndUserKey) {
      const ctx = await this.restJson<Record<string, unknown>>('GET', '/wiki/context');
      if (typeof ctx.end_user_key === 'string' && ctx.end_user_key) {
        this.resolvedEndUserKey = ctx.end_user_key;
      }
    }
    const owner = isClassroom ? null : (this.resolvedEndUserKey ?? this.endUserKey ?? null);
    const created = await this.restJson<Record<string, unknown>>('POST', '/wiki/spaces', {
      slug: spaceIdOrSlug,
      title: spaceIdOrSlug === 'teacher-drafts' ? 'Teacher Drafts' : spaceIdOrSlug,
      kind: isClassroom ? 'specialized' : 'user',
      owner_key: owner,
      owner_end_user_key: owner,
      metadata: isClassroom ? { classroom: true } : {},
    });
    const id = String(created.id ?? created.space_id);
    this.spaceUuidCache.set(spaceIdOrSlug, id);
    return id;
  }

  async rpc<TResult>(method: WikiRpcMethod, params: object): Promise<TResult> {
    const id = this.nextRpcId++;
    const resp = await this.fetchImpl(`${this.baseUrl}/wiki/rpc`, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params,
      }),
    });

    if (resp.status === 404 && this.protocol !== 'rpc') {
      this.protocol = 'rest';
      throw new DistriWikiRpcError(method, 404, 'FALLBACK_REST');
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new DistriWikiRpcError(method, resp.status, text || resp.statusText);
    }

    const payload = (await resp.json()) as JsonRpcResponse<TResult>;
    if (payload.error) {
      throw new DistriWikiRpcError(method, payload.error.code, payload.error.message, payload.error.data);
    }
    return payload.result as TResult;
  }

  private async runWithFallback<T>(
    rpcFn: () => Promise<T>,
    restFn: () => Promise<T>,
  ): Promise<T> {
    if (this.protocol === 'rest') return restFn();
    try {
      return await rpcFn();
    } catch (err) {
      if (err instanceof DistriWikiRpcError && err.code === 404 && err.message.includes('FALLBACK_REST')) {
        return restFn();
      }
      throw err;
    }
  }

  // ── Wiki Spaces & Pages (`/v1/wiki/*`) ───────────────────────────────

  async listSpaces(): Promise<WikiSpaceSummary[]> {
    const res = await this.restJson<{ spaces: Array<Record<string, unknown>> }>('GET', '/wiki/spaces');
    return (res.spaces ?? []).map(normalizeRestSpace);
  }

  async createSpace(params: CreateWikiSpaceParams): Promise<WikiSpaceSummary> {
    const owner = params.owner_key ?? params.owner_end_user_key ?? null;
    const raw = await this.restJson<Record<string, unknown>>('POST', '/wiki/spaces', {
      slug: params.slug,
      title: params.title,
      kind: params.kind,
      owner_key: owner,
      owner_end_user_key: owner,
      ...(params.protection_policy ? { protection_policy: params.protection_policy } : {}),
      metadata: params.metadata ?? {},
    });
    const space = normalizeRestSpace(raw);
    if (params.slug && space.space_id) {
      this.spaceUuidCache.set(params.slug, space.space_id);
    }
    return space;
  }

  start(params: WikiStartParams = {}): Promise<WikiStartResult> {
    return this.runWithFallback(
      () =>
        this.rpc<WikiStartResult>('wiki.start', {
          read_scope: params.read_scope ?? this.defaultReadScope,
          max_bytes: params.max_bytes ?? 3072,
          ...(params.space_id ? { space_id: params.space_id } : {}),
        }),
      async () => {
        const [spacesRes, ctxRes] = await Promise.all([
          this.restJson<{ spaces: Array<Record<string, unknown>> }>('GET', '/wiki/spaces'),
          this.restJson<Record<string, unknown>>('GET', '/wiki/context'),
        ]);
        if (typeof ctxRes.end_user_key === 'string' && ctxRes.end_user_key) {
          this.resolvedEndUserKey = ctxRes.end_user_key;
        }
        const spaces: WikiSpaceSummary[] = (spacesRes.spaces ?? []).map(normalizeRestSpace);
        const memLines = Array.isArray(ctxRes.memory_summary)
          ? ctxRes.memory_summary.map((m) => String(m)).join(' · ')
          : '';
        return {
          spaces,
          pages: [],
          l0_l1_rollup: memLines || `Connected to Distri Wiki (${spaces.length} space(s))`,
          context_bytes: Number(ctxRes.byte_len ?? 0),
        };
      },
    );
  }

  ls(params: WikiLsParams): Promise<WikiLsResult> {
    return this.runWithFallback(
      () => this.rpc<WikiLsResult>('wiki.ls', params),
      async () => {
        const spaceUuid = await this.resolveRestSpaceId(params.space_id);
        const qs = new URLSearchParams({ space_id: spaceUuid });
        if (params.prefix) qs.set('prefix', params.prefix);
        if (params.include_drafts !== undefined) qs.set('include_drafts', String(params.include_drafts));
        const res = await this.restJson<{ pages: Array<Record<string, unknown>> }>(
          'GET',
          `/wiki/pages?${qs.toString()}`,
        );
        return {
          entries: (res.pages ?? []).map((p) => {
            const d = normalizeRestDoc(p);
            return {
              doc_id: d.doc_id,
              space_id: d.space_id,
              path: d.path,
              title: d.title,
              doc_form: d.doc_form,
              format: d.format,
              status: d.status,
              visibility: d.visibility,
              rev: d.rev,
              updated_at: d.updated_at,
            };
          }),
        };
      },
    );
  }

  show(params: WikiShowParams): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.show', params),
      async () => {
        if (!params.doc_id) throw new Error('doc_id required for REST show');
        const raw = await this.restJson<Record<string, unknown>>(
          'GET',
          `/wiki/pages/${encodeURIComponent(params.doc_id)}`,
        );
        return normalizeRestDoc(raw);
      },
    );
  }

  create(params: WikiNewParams): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.new', params),
      async () => {
        const spaceUuid = await this.resolveRestSpaceId(params.space_id);
        const raw = await this.restJson<Record<string, unknown>>('POST', '/wiki/pages', {
          space_id: spaceUuid,
          path: params.path,
          title: params.title ?? params.path,
          doc_form: params.doc_form,
          format: params.format,
          status: params.status,
          visibility: params.visibility ?? 'private',
          body_markdown: params.body_markdown ?? '',
          ...(params.bundle_manifest ? { bundle_manifest: params.bundle_manifest } : {}),
          envelope_meta: params.envelope_meta ?? {},
        });
        return normalizeRestDoc(raw, params.body_markdown);
      },
    );
  }

  edit(params: WikiEditParams): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.edit', params),
      async () => {
        const raw = await this.restJson<Record<string, unknown>>(
          'PATCH',
          `/wiki/pages/${encodeURIComponent(params.doc_id)}`,
          {
            base_rev: params.base_rev,
            title: params.title,
            body_markdown: params.body_markdown,
            ...(params.bundle_manifest ? { bundle_manifest: params.bundle_manifest } : {}),
            envelope_meta: params.envelope_meta,
            why: params.summary ?? '',
          },
        );
        return normalizeRestDoc(raw, params.body_markdown);
      },
    );
  }

  patch(params: WikiPatchParams): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.patch', params),
      async () => {
        const raw = await this.restJson<Record<string, unknown>>(
          'POST',
          `/wiki/pages/${encodeURIComponent(params.doc_id)}/patch`,
          {
            base_rev: params.base_rev,
            target: params.old_text,
            replacement: params.new_text,
            why: params.summary ?? '',
          },
        );
        return normalizeRestDoc(raw);
      },
    );
  }

  propose(params: WikiProposeParams): Promise<WikiProposal> {
    return this.runWithFallback(
      () => this.rpc<WikiProposal>('wiki.propose', params),
      async () => {
        // Fetch current page to validate base_rev and preserve surrounding paragraphs.
        const current = await this.show({ doc_id: params.doc_id });
        if (current.rev !== params.base_rev) {
          throw new DistriWikiRpcError(
            'wiki.propose',
            409,
            `Stale base revision: expected r${params.base_rev}, found r${current.rev}`,
          );
        }
        const existingBody = current.body_markdown ?? '';
        if (!existingBody.includes(params.old_text)) {
          throw new DistriWikiRpcError(
            'wiki.propose',
            400,
            'Proposal target text not found in current document revision',
          );
        }
        const proposedBody = existingBody.replace(params.old_text, params.new_text);
        const raw = await this.restJson<Record<string, unknown>>(
          'POST',
          `/wiki/pages/${encodeURIComponent(params.doc_id)}/proposals`,
          {
            proposed_body: proposedBody,
            why: params.why,
          },
        );
        return {
          proposal_id: String(raw.id ?? raw.proposal_id ?? ''),
          doc_id: String(raw.page_id ?? params.doc_id),
          base_rev: Number(raw.base_rev ?? params.base_rev),
          why: String(raw.why ?? params.why),
          status: (raw.status as WikiProposal['status']) ?? 'open',
          created_at: String(raw.created_at ?? new Date().toISOString()),
        };
      },
    );
  }

  comment(params: WikiCommentParams): Promise<WikiComment> {
    return this.runWithFallback(
      () => this.rpc<WikiComment>('wiki.comment', params),
      async () => {
        const raw = await this.restJson<Record<string, unknown>>(
          'POST',
          `/wiki/pages/${encodeURIComponent(params.doc_id)}/comments`,
          { body: params.body },
        );
        return {
          comment_id: String(raw.id ?? ''),
          doc_id: params.doc_id,
          body: String(raw.body ?? params.body),
          created_at: String(raw.created_at ?? new Date().toISOString()),
        };
      },
    );
  }

  publish(params: WikiPublishParams): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.publish', params),
      async () => {
        const raw = await this.restJson<Record<string, unknown>>(
          'POST',
          `/wiki/pages/${encodeURIComponent(params.doc_id)}/publish`,
          {
            visibility: params.visibility,
            why: params.summary ?? 'Published artifact',
          },
        );
        return normalizeRestDoc(raw);
      },
    );
  }

  archive(docId: string, why = 'Archived artifact'): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.archive', { doc_id: docId, why }),
      async () => {
        const raw = await this.restJson<Record<string, unknown>>(
          'POST',
          `/wiki/pages/${encodeURIComponent(docId)}/archive`,
          { why },
        );
        return normalizeRestDoc(raw);
      },
    );
  }

  restore(docId: string, status: DocStatus = 'draft', why = 'Restored artifact'): Promise<WikiDocument> {
    return this.runWithFallback(
      () => this.rpc<WikiDocument>('wiki.restore', { doc_id: docId, status, why }),
      async () => {
        const raw = await this.restJson<Record<string, unknown>>(
          'POST',
          `/wiki/pages/${encodeURIComponent(docId)}/restore`,
          { status, why },
        );
        return normalizeRestDoc(raw);
      },
    );
  }

  // ── Document Export (`POST /v1/wiki/export`) ─────────────────────────

  async exportDocument(
    docId: string,
    target: ExportTarget = 'markdown',
    rev?: number,
    docParams?: Record<string, unknown>,
  ): Promise<WikiExportResponse> {
    return this.restJson<WikiExportResponse>('POST', '/wiki/export', {
      page_id: docId,
      target,
      ...(rev !== undefined ? { rev } : {}),
      ...(docParams !== undefined ? { doc_params: docParams } : {}),
    });
  }

  // ── Content-Addressed Blobs (`/v1/wiki/blobs`) ───────────────────────

  async putBlob(
    space: string,
    body: Uint8Array | string,
    contentType = 'application/octet-stream',
  ): Promise<WikiBlobRecord> {
    const spaceParam = this.protocol === 'rest' ? await this.resolveRestSpaceId(space) : space;
    const qs = new URLSearchParams({ space_id: spaceParam, mime: contentType });
    const resp = await this.fetchImpl(`${this.baseUrl}/wiki/blobs?${qs.toString()}`, {
      method: 'POST',
      headers: this.headers(contentType),
      body: body as BodyInit,
    });
    if (!resp.ok) {
      throw new Error(`Distri wiki blob POST failed (${resp.status})`);
    }
    const json = (await resp.json()) as WikiBlobRecord | { data: WikiBlobRecord };
    return 'data' in json ? json.data : json;
  }

  async getBlob(space: string, sha256: string): Promise<Uint8Array> {
    const spaceParam = this.protocol === 'rest' ? await this.resolveRestSpaceId(space) : space;
    const resp = await this.fetchImpl(
      `${this.baseUrl}/wiki/blobs/${encodeURIComponent(spaceParam)}/${encodeURIComponent(sha256)}`,
      {
        method: 'GET',
        headers: this.headers(),
      },
    );
    if (!resp.ok) {
      throw new Error(`Distri wiki blob GET failed (${resp.status})`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  // ── Spyglass Analytics (`/v1/analytics/*`) ───────────────────────────

  async listAnalyticsCubes(): Promise<AnalyticsCubeConfig[]> {
    const res = await this.restJson<{ cubes: AnalyticsCubeConfig[] }>('GET', '/analytics/cubes');
    return res.cubes ?? [];
  }

  async upsertAnalyticsCube(input: UpsertAnalyticsCubeInput): Promise<AnalyticsCubeConfig> {
    return this.restJson<AnalyticsCubeConfig>('PUT', '/analytics/cubes', input);
  }

  async upsertAnalyticsCubeBySlug(
    slug: string,
    input: UpsertAnalyticsCubeInput,
  ): Promise<AnalyticsCubeConfig> {
    return this.restJson<AnalyticsCubeConfig>(
      'PUT',
      `/analytics/cubes/${encodeURIComponent(slug)}`,
      input,
    );
  }

  async deleteAnalyticsCube(cubeConfigId: string): Promise<{ deleted: boolean }> {
    return this.restJson<{ deleted: boolean }>(
      'DELETE',
      `/analytics/cubes/${encodeURIComponent(cubeConfigId)}`,
    );
  }

  async queryAnalytics(input: ExecuteAnalyticsQueryInput): Promise<RemoteQueryResponse> {
    return this.restJson<RemoteQueryResponse>('POST', '/analytics/query', input);
  }

  async createAnalyticsReport(input: CreateAnalyticsReportInput): Promise<WikiDocument> {
    const raw = await this.restJson<Record<string, unknown>>('POST', '/analytics/reports', input);
    return normalizeRestDoc(raw, input.body_markdown);
  }

  async listAnalyticsReports(params: ListAnalyticsReportsParams = {}): Promise<WikiDocument[]> {
    const qs = new URLSearchParams();
    if (params.space_id) qs.set('space_id', params.space_id);
    if (params.limit !== undefined) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await this.restJson<{ reports: Array<Record<string, unknown>> }>(
      'GET',
      `/analytics/reports${suffix}`,
    );
    return (res.reports ?? []).map((r) => normalizeRestDoc(r));
  }

  async getAnalyticsReport(reportId: string): Promise<WikiDocument> {
    const raw = await this.restJson<Record<string, unknown>>(
      'GET',
      `/analytics/reports/${encodeURIComponent(reportId)}`,
    );
    return normalizeRestDoc(raw);
  }

  async exportAnalyticsReport(
    reportId: string,
    input: ExportAnalyticsReportInput = {},
  ): Promise<ExportDocument> {
    return this.restJson<ExportDocument>(
      'POST',
      `/analytics/reports/${encodeURIComponent(reportId)}/export`,
      {
        target: input.target ?? 'markdown',
        ...(input.doc_params !== undefined ? { doc_params: input.doc_params } : {}),
      },
    );
  }

  async refreshAnalyticsReport(
    reportId: string,
    docParams?: Record<string, unknown>,
  ): Promise<RefreshAnalyticsReportResponse> {
    return this.restJson<RefreshAnalyticsReportResponse>(
      'POST',
      `/analytics/reports/${encodeURIComponent(reportId)}/refresh`,
      docParams !== undefined ? { doc_params: docParams } : {},
    );
  }

  // ── Tasks Query (`POST /v1/tasks/query`) ─────────────────────────────

  async queryTasks(params: TasksQueryParams = {}): Promise<TasksQueryResult> {
    const resp = await this.fetchImpl(`${this.baseUrl}/tasks/query`, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(params),
    });
    if ((resp.status === 404 || resp.status === 405) && this.protocol !== 'rpc') {
      return { tasks: [], unavailable: true };
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Distri tasks.query failed (${resp.status}): ${text || resp.statusText}`);
    }
    const payload = (await resp.json()) as TasksQueryResult;
    return { tasks: payload.tasks ?? [], unavailable: false };
  }

  // ── Level 2 Reflection Telemetry (`POST /v1/reflection/signals`) ─────

  async emitReflectionSignal(signal: ReflectionSignal): Promise<ReflectionSignalAck> {
    this.onReflectionSignal?.(signal);
    const resp = await this.fetchImpl(`${this.baseUrl}/reflection/signals`, {
      method: 'POST',
      headers: this.headers('application/json'),
      body: JSON.stringify(signal),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Distri reflection signal failed (${resp.status}): ${text || resp.statusText}`);
    }
    return (await resp.json()) as ReflectionSignalAck;
  }
}
