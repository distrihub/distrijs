/**
 * InMemoryDistriWikiStub — spec-compliant local mock/stub for the Distri Wiki,
 * Spyglass Analytics, Export, Blobs, Tasks Query, and Reflection wire contract
 * (`#70345` / `T830` / `T831` / `T835`).
 *
 * Implements:
 * - `POST /v1/wiki/rpc` (all 11 methods: wiki.start, wiki.ls, wiki.show,
 *   wiki.new, wiki.edit, wiki.patch, wiki.propose, wiki.comment, wiki.publish,
 *   wiki.archive, wiki.restore)
 * - `POST /v1/wiki/export`
 * - `POST /v1/wiki/blobs` & `GET /v1/wiki/blobs/{space}/{sha256}`
 * - `/v1/analytics/cubes`, `/v1/analytics/query`, `/v1/analytics/reports`
 *   (+ `/export` and `/refresh`)
 * - `POST /v1/tasks/query`
 * - `POST /v1/reflection/signals`
 */

import type {
  AnalyticsCubeConfig,
  CreateAnalyticsReportInput,
  DistriTaskSummary,
  DocStatus,
  ExecuteAnalyticsQueryInput,
  ExportDocument,
  ReflectionSignal,
  RemoteQueryResponse,
  TasksQueryParams,
  UpsertAnalyticsCubeInput,
  WikiComment,
  WikiCommentParams,
  WikiDocument,
  WikiEditParams,
  WikiLsParams,
  WikiNewParams,
  WikiPageIndexEntry,
  WikiPatchParams,
  WikiProposal,
  WikiProposeParams,
  WikiPublishParams,
  WikiRevision,
  WikiRpcMethod,
  WikiShowParams,
  WikiSpaceSummary,
  WikiStartParams,
} from './types';

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  rpcMethod?: WikiRpcMethod;
}

export interface InMemoryDistriWikiStub {
  fetch: typeof fetch;
  requests: RecordedRequest[];
  signals: ReflectionSignal[];
  documents: Map<string, WikiDocument>;
  revisions: Map<string, WikiRevision[]>;
  proposals: Map<string, WikiProposal>;
  comments: Map<string, WikiComment[]>;
  cubes: Map<string, AnalyticsCubeConfig>;
  tasks: DistriTaskSummary[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function extractHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = init?.headers;
  if (!raw) return out;
  if (raw instanceof Headers) {
    raw.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  } else if (Array.isArray(raw)) {
    for (const [k, v] of raw) out[k.toLowerCase()] = v;
  } else {
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
  }
  return out;
}

export function createInMemoryDistriWikiStub(options?: {
  initialSpaces?: WikiSpaceSummary[];
  initialTasks?: DistriTaskSummary[];
  initialCubes?: AnalyticsCubeConfig[];
  queryHandler?: (input: ExecuteAnalyticsQueryInput) => RemoteQueryResponse;
  l0L1Rollup?: string;
}): InMemoryDistriWikiStub {
  const requests: RecordedRequest[] = [];
  const signals: ReflectionSignal[] = [];
  const documents = new Map<string, WikiDocument>();
  const revisions = new Map<string, WikiRevision[]>();
  const proposals = new Map<string, WikiProposal>();
  const comments = new Map<string, WikiComment[]>();
  const blobs = new Map<string, Uint8Array>();
  const cubes = new Map<string, AnalyticsCubeConfig>();
  for (const cube of options?.initialCubes ?? []) {
    cubes.set(cube.id, cube);
  }
  const tasks: DistriTaskSummary[] = options?.initialTasks ? [...options.initialTasks] : [];
  const spaces: WikiSpaceSummary[] = options?.initialSpaces ?? [
    {
      space_id: 'teacher-drafts',
      kind: 'user',
      title: 'My Drafts',
      protection_policy: 'open',
    },
    {
      space_id: 'classroom-shared',
      kind: 'specialized',
      title: 'Classroom Space',
      protection_policy: 'ask',
    },
  ];
  const l0L1Rollup =
    options?.l0L1Rollup ??
    'L0/L1 rollup: prefers concise worked examples, visual bar models, and 3-5 formative checks per lesson.';

  let docSeq = 1;
  let proposalSeq = 1;
  let commentSeq = 1;
  let signalSeq = 1;
  let cubeSeq = 1;

  const toIndex = (d: WikiDocument): WikiPageIndexEntry => ({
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
  });

  const buildExportDoc = (doc: WikiDocument, target: string): ExportDocument => {
    const markdown = doc.body_markdown ?? '';
    return {
      page_id: doc.doc_id,
      space_id: doc.space_id,
      rev: doc.rev,
      title: doc.title,
      format: doc.format,
      target,
      exported_at: new Date().toISOString(),
      blocks: [{ type: 'markdown', content: markdown }],
      materialized_markdown: markdown,
    };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = extractHeaders(init);
    const workspaceId = headers['x-workspace-id'] ?? '';
    const endUserKey = headers['x-end-user-key'] ?? '';

    const record: RecordedRequest = { method, url, headers };
    requests.push(record);

    if (!workspaceId || !endUserKey) {
      return jsonResponse({ error: 'Missing X-Workspace-Id or X-End-User-Key header' }, 400);
    }

    const parsedUrl = new URL(url, 'http://localhost');
    const now = new Date().toISOString();

    // 1. Blob store: POST /v1/wiki/blobs?space_id=<space>&mime=<mime> & GET /v1/wiki/blobs/{space}/{sha256}
    if (parsedUrl.pathname.endsWith('/wiki/blobs') && method === 'POST') {
      const spaceId = parsedUrl.searchParams.get('space_id') ?? '';
      if (!spaceId) return jsonResponse({ error: 'Missing space_id query parameter' }, 400);
      const raw = init?.body;
      const bytes =
        raw instanceof Uint8Array
          ? raw
          : typeof raw === 'string'
            ? new TextEncoder().encode(raw)
            : new Uint8Array();
      let h = 2166136261;
      for (let i = 0; i < bytes.length; i++) {
        h ^= bytes[i];
        h = Math.imul(h, 16777619);
      }
      const sha256 = (h >>> 0).toString(16).padStart(8, '0').repeat(8);
      const key = `${workspaceId}/${spaceId}/${sha256}`;
      blobs.set(key, bytes);
      return jsonResponse({
        blob_key: `workspaces/${workspaceId}/wiki/${spaceId}/${sha256}`,
        sha256,
        bytes: bytes.byteLength,
      });
    }

    const blobMatch = parsedUrl.pathname.match(/\/wiki\/blobs\/([^/]+)\/([^/?#]+)/);
    if (blobMatch && method === 'GET') {
      const key = `${workspaceId}/${decodeURIComponent(blobMatch[1])}/${decodeURIComponent(blobMatch[2])}`;
      const existing = blobs.get(key);
      if (!existing) return jsonResponse({ error: 'Blob not found' }, 404);
      return new Response(existing as unknown as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    }

    // 2. Wiki Export: POST /v1/wiki/export
    if (parsedUrl.pathname.endsWith('/wiki/export') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        page_id: string;
        target?: string;
      };
      const doc = documents.get(body.page_id);
      if (!doc) return jsonResponse({ error: 'Document not found' }, 404);
      const target = body.target ?? 'markdown';
      const exported = buildExportDoc(doc, target);
      const mime =
        target === 'pdf'
          ? 'application/pdf'
          : target === 'docx'
            ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
            : 'text/markdown';
      const sha256 = '0'.repeat(64);
      return jsonResponse({
        artifact_url: `/v1/wiki/blobs/${doc.space_id}/${sha256}`,
        space_id: doc.space_id,
        mime,
        export: exported,
        archive: {
          blob_key: `workspaces/${workspaceId}/wiki/${doc.space_id}/${sha256}`,
          sha256,
          bytes: exported.materialized_markdown.length,
          mime,
        },
      });
    }

    // 3. Spyglass Analytics: /v1/analytics/*
    if (parsedUrl.pathname.endsWith('/analytics/cubes') && method === 'GET') {
      return jsonResponse({ cubes: Array.from(cubes.values()) });
    }
    if (parsedUrl.pathname.endsWith('/analytics/cubes') && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}')) as UpsertAnalyticsCubeInput;
      const id = `cube_${cubeSeq++}`;
      const cfg: AnalyticsCubeConfig = {
        id,
        workspace_id: workspaceId,
        name: body.name ?? id,
        description: body.description ?? '',
        cubes_schema_json: body.cubes_schema_json,
        cube_schema_yaml: body.cube_schema_yaml ?? null,
        query_endpoint_url: body.query_endpoint_url,
        auth_connection_id: body.auth_connection_id ?? null,
        projection_policy: body.projection_policy ?? null,
        timeout_ms: body.timeout_ms ?? null,
        created_at: now,
        updated_at: now,
      };
      cubes.set(id, cfg);
      return jsonResponse(cfg);
    }
    const cubeSlugMatch = parsedUrl.pathname.match(/\/analytics\/cubes\/([^/?#]+)$/);
    if (cubeSlugMatch && method === 'PUT') {
      const slug = decodeURIComponent(cubeSlugMatch[1]);
      const body = JSON.parse(String(init?.body ?? '{}')) as UpsertAnalyticsCubeInput;
      const existing = Array.from(cubes.values()).find((c) => c.name === slug);
      const id = existing?.id ?? `cube_${cubeSeq++}`;
      const cfg: AnalyticsCubeConfig = {
        id,
        workspace_id: workspaceId,
        name: slug,
        description: body.description ?? '',
        cubes_schema_json: body.cubes_schema_json,
        cube_schema_yaml: body.cube_schema_yaml ?? null,
        query_endpoint_url: body.query_endpoint_url,
        auth_connection_id: body.auth_connection_id ?? null,
        projection_policy: body.projection_policy ?? null,
        timeout_ms: body.timeout_ms ?? null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };
      cubes.set(id, cfg);
      return jsonResponse(cfg);
    }
    if (cubeSlugMatch && method === 'DELETE') {
      const id = decodeURIComponent(cubeSlugMatch[1]);
      const deleted = cubes.delete(id);
      if (!deleted) return jsonResponse({ error: 'cube config not found' }, 404);
      return jsonResponse({ deleted: true });
    }
    if (parsedUrl.pathname.endsWith('/analytics/query') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as ExecuteAnalyticsQueryInput;
      if (options?.queryHandler) {
        return jsonResponse(options.queryHandler(body));
      }
      const resp: RemoteQueryResponse = {
        columns: [
          { name: 'dimension', type: 'string' },
          { name: 'value', type: 'number' },
        ],
        rows: [{ dimension: body.query.cube, value: 42 }],
        row_count: 1,
        truncated: false,
        executed_at: now,
        query_hash: 'stub_query_hash',
      };
      return jsonResponse(resp);
    }
    if (parsedUrl.pathname.endsWith('/analytics/reports') && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as CreateAnalyticsReportInput;
      const doc_id = `rpt${docSeq++}`;
      const doc: WikiDocument = {
        doc_id,
        space_id: body.space_id,
        path: body.path,
        title: body.title,
        doc_form: 'page',
        format: 'doc/report@v1',
        status: body.status ?? 'draft',
        visibility: body.visibility ?? 'private',
        rev: 1,
        body_markdown: body.body_markdown,
        envelope_meta: { doc_params: body.doc_params ?? {}, source_task_id: body.source_task_id },
        author_end_user_key: endUserKey,
        created_at: now,
        updated_at: now,
      };
      documents.set(doc_id, doc);
      return jsonResponse(doc);
    }
    if (parsedUrl.pathname.endsWith('/analytics/reports') && method === 'GET') {
      const spaceId = parsedUrl.searchParams.get('space_id');
      const reports = Array.from(documents.values()).filter(
        (d) => d.format === 'doc/report@v1' && (!spaceId || d.space_id === spaceId),
      );
      return jsonResponse({ reports });
    }
    const reportExportMatch = parsedUrl.pathname.match(/\/analytics\/reports\/([^/]+)\/export$/);
    if (reportExportMatch && method === 'POST') {
      const id = decodeURIComponent(reportExportMatch[1]);
      const doc = documents.get(id);
      if (!doc) return jsonResponse({ error: 'report not found' }, 404);
      const body = JSON.parse(String(init?.body ?? '{}')) as { target?: string };
      return jsonResponse(buildExportDoc(doc, body.target ?? 'markdown'));
    }
    const reportRefreshMatch = parsedUrl.pathname.match(/\/analytics\/reports\/([^/]+)\/refresh$/);
    if (reportRefreshMatch && method === 'POST') {
      const id = decodeURIComponent(reportRefreshMatch[1]);
      const doc = documents.get(id);
      if (!doc) return jsonResponse({ error: 'report not found' }, 404);
      const updated: WikiDocument = { ...doc, rev: doc.rev + 1, updated_at: now };
      documents.set(id, updated);
      return jsonResponse({
        outcome: { doc_id: id, rev: updated.rev },
        export: buildExportDoc(updated, 'markdown'),
      });
    }
    const reportGetMatch = parsedUrl.pathname.match(/\/analytics\/reports\/([^/?#]+)$/);
    if (reportGetMatch && method === 'GET') {
      const id = decodeURIComponent(reportGetMatch[1]);
      const doc = documents.get(id);
      if (!doc) return jsonResponse({ error: 'report not found' }, 404);
      return jsonResponse(doc);
    }

    // 4. Tasks query: POST /v1/tasks/query
    if (url.endsWith('/tasks/query') && method === 'POST') {
      const params = JSON.parse(String(init?.body ?? '{}')) as TasksQueryParams;
      const filtered = tasks.filter((t) => {
        if (params.space_id && t.space_id && t.space_id !== params.space_id) return false;
        if (params.status && params.status.length > 0 && !params.status.includes(t.status)) return false;
        return true;
      });
      return jsonResponse({ tasks: filtered.slice(0, params.limit ?? 20) });
    }

    // 5. Reflection signals: POST /v1/reflection/signals
    if (url.endsWith('/reflection/signals') && method === 'POST') {
      const signal = JSON.parse(String(init?.body ?? '{}')) as ReflectionSignal;
      signals.push(signal);
      return jsonResponse({
        accepted: true,
        signal_id: `sig_${signalSeq++}`,
      });
    }

    // 6. Wiki JSON-RPC: POST /v1/wiki/rpc
    if (url.endsWith('/wiki/rpc') && method === 'POST') {
      const req = JSON.parse(String(init?.body ?? '{}')) as {
        jsonrpc: '2.0';
        id: string | number;
        method: WikiRpcMethod;
        params: Record<string, unknown>;
      };
      record.rpcMethod = req.method;
      const ok = (result: unknown) => jsonResponse({ jsonrpc: '2.0', id: req.id, result });
      const err = (code: number, message: string) =>
        jsonResponse({ jsonrpc: '2.0', id: req.id, error: { code, message } });

      switch (req.method) {
        case 'wiki.start': {
          const p = req.params as unknown as WikiStartParams;
          const maxBytes = Math.min(p.max_bytes ?? 3072, 3072);
          const visiblePages = Array.from(documents.values())
            .filter((d) => !p.space_id || d.space_id === p.space_id)
            .filter((d) => d.status === 'published' || d.author_end_user_key === endUserKey)
            .map(toIndex);
          const rollup = l0L1Rollup.slice(0, Math.max(0, maxBytes - 512));
          return ok({
            spaces,
            pages: visiblePages,
            l0_l1_rollup: rollup,
            context_bytes: new TextEncoder().encode(rollup).byteLength,
          });
        }

        case 'wiki.ls': {
          const p = req.params as unknown as WikiLsParams;
          const entries = Array.from(documents.values())
            .filter((d) => d.space_id === p.space_id)
            .filter((d) => !p.prefix || d.path.startsWith(p.prefix))
            .filter((d) =>
              p.include_drafts
                ? d.status === 'published' || d.author_end_user_key === endUserKey
                : d.status === 'published',
            )
            .map(toIndex);
          return ok({ entries });
        }

        case 'wiki.show': {
          const p = req.params as unknown as WikiShowParams;
          const doc = p.doc_id
            ? documents.get(p.doc_id)
            : Array.from(documents.values()).find((d) => d.space_id === p.space_id && d.path === p.path);
          if (!doc) return err(-32004, 'Document not found');
          if (doc.status === 'draft' && doc.author_end_user_key !== endUserKey) {
            return err(-32003, 'Draft is visible only to its author');
          }
          return ok(doc);
        }

        case 'wiki.new': {
          const p = req.params as unknown as WikiNewParams;
          const doc_id = `pg${docSeq++}`;
          const doc: WikiDocument = {
            doc_id,
            space_id: p.space_id,
            path: p.path,
            title: p.title ?? p.path.split('/').pop() ?? 'Untitled',
            doc_form: p.doc_form,
            format: p.format,
            status: p.status,
            visibility: p.visibility ?? 'private',
            rev: 1,
            body_markdown: p.body_markdown,
            bundle_manifest: p.bundle_manifest,
            envelope_meta: p.envelope_meta,
            author_end_user_key: endUserKey,
            created_at: now,
            updated_at: now,
          };
          documents.set(doc_id, doc);
          revisions.set(doc_id, [
            {
              doc_id,
              rev: 1,
              status: doc.status,
              visibility: doc.visibility,
              body_markdown: doc.body_markdown,
              bundle_manifest: doc.bundle_manifest,
              created_at: now,
            },
          ]);
          return ok(doc);
        }

        case 'wiki.edit': {
          const p = req.params as unknown as WikiEditParams;
          const existing = documents.get(p.doc_id);
          if (!existing) return err(-32004, 'Document not found');
          if (p.base_rev !== undefined && existing.rev !== p.base_rev) {
            return err(-32009, `Revision conflict: expected r${p.base_rev}, found r${existing.rev}`);
          }
          const updated: WikiDocument = {
            ...existing,
            title: p.title ?? existing.title,
            body_markdown: p.body_markdown ?? existing.body_markdown,
            bundle_manifest: p.bundle_manifest ?? existing.bundle_manifest,
            envelope_meta: p.envelope_meta ?? existing.envelope_meta,
            rev: existing.rev + 1,
            updated_at: now,
          };
          documents.set(existing.doc_id, updated);
          revisions.get(existing.doc_id)?.push({
            doc_id: updated.doc_id,
            rev: updated.rev,
            status: updated.status,
            visibility: updated.visibility,
            body_markdown: updated.body_markdown,
            bundle_manifest: updated.bundle_manifest,
            summary: p.summary,
            created_at: now,
          });
          return ok(updated);
        }

        case 'wiki.patch': {
          const p = req.params as unknown as WikiPatchParams;
          const existing = documents.get(p.doc_id);
          if (!existing) return err(-32004, 'Document not found');
          const currentBody = existing.body_markdown ?? '';
          if (!currentBody.includes(p.old_text)) {
            return err(-32009, 'Patch hunk did not match document body');
          }
          const nextBody = currentBody.replace(p.old_text, p.new_text);
          const updated: WikiDocument = {
            ...existing,
            body_markdown: nextBody,
            rev: existing.rev + 1,
            updated_at: now,
          };
          documents.set(existing.doc_id, updated);
          revisions.get(existing.doc_id)?.push({
            doc_id: updated.doc_id,
            rev: updated.rev,
            status: updated.status,
            visibility: updated.visibility,
            body_markdown: updated.body_markdown,
            summary: p.summary,
            created_at: now,
          });
          return ok(updated);
        }

        case 'wiki.propose': {
          const p = req.params as unknown as WikiProposeParams;
          const existing = documents.get(p.doc_id);
          if (!existing) return err(-32004, 'Document not found');
          const proposal: WikiProposal = {
            proposal_id: `wp${proposalSeq++}`,
            doc_id: p.doc_id,
            base_rev: p.base_rev,
            why: p.why,
            status: 'open',
            created_at: now,
          };
          proposals.set(proposal.proposal_id, proposal);
          return ok(proposal);
        }

        case 'wiki.comment': {
          const p = req.params as unknown as WikiCommentParams;
          if (!documents.has(p.doc_id)) return err(-32004, 'Document not found');
          const comment: WikiComment = {
            comment_id: `wc${commentSeq++}`,
            doc_id: p.doc_id,
            body: p.body,
            author_end_user_key: endUserKey,
            created_at: now,
          };
          const list = comments.get(p.doc_id) ?? [];
          list.push(comment);
          comments.set(p.doc_id, list);
          return ok(comment);
        }

        case 'wiki.publish': {
          const p = req.params as unknown as WikiPublishParams;
          const existing = documents.get(p.doc_id);
          if (!existing) return err(-32004, 'Document not found');
          const published: WikiDocument = {
            ...existing,
            status: 'published',
            visibility: p.visibility,
            rev: existing.rev + 1,
            updated_at: now,
          };
          documents.set(existing.doc_id, published);
          revisions.get(existing.doc_id)?.push({
            doc_id: published.doc_id,
            rev: published.rev,
            status: 'published',
            visibility: published.visibility,
            body_markdown: published.body_markdown,
            bundle_manifest: published.bundle_manifest,
            summary: p.summary ?? 'Published artifact',
            created_at: now,
          });
          return ok(published);
        }

        case 'wiki.archive': {
          const docId = String(req.params.doc_id ?? '');
          const existing = documents.get(docId);
          if (!existing) return err(-32004, 'Document not found');
          const archived: WikiDocument = {
            ...existing,
            status: 'archived',
            rev: existing.rev + 1,
            updated_at: now,
          };
          documents.set(existing.doc_id, archived);
          revisions.get(existing.doc_id)?.push({
            doc_id: archived.doc_id,
            rev: archived.rev,
            status: 'archived',
            visibility: archived.visibility,
            body_markdown: archived.body_markdown,
            bundle_manifest: archived.bundle_manifest,
            summary: String(req.params.why ?? 'Archived artifact'),
            created_at: now,
          });
          return ok(archived);
        }

        case 'wiki.restore': {
          const docId = String(req.params.doc_id ?? '');
          const status = (req.params.status as DocStatus | undefined) ?? 'draft';
          const existing = documents.get(docId);
          if (!existing) return err(-32004, 'Document not found');
          const restored: WikiDocument = {
            ...existing,
            status,
            rev: existing.rev + 1,
            updated_at: now,
          };
          documents.set(existing.doc_id, restored);
          revisions.get(existing.doc_id)?.push({
            doc_id: restored.doc_id,
            rev: restored.rev,
            status,
            visibility: restored.visibility,
            body_markdown: restored.body_markdown,
            bundle_manifest: restored.bundle_manifest,
            summary: String(req.params.why ?? 'Restored artifact'),
            created_at: now,
          });
          return ok(restored);
        }

        default:
          return err(-32601, `Unknown method: ${String(req.method)}`);
      }
    }

    return jsonResponse({ error: `Unhandled route: ${method} ${url}` }, 404);
  };

  return {
    fetch: fetchImpl,
    requests,
    signals,
    documents,
    revisions,
    proposals,
    comments,
    cubes,
    tasks,
  };
}
