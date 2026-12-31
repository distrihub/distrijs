/**
 * Canonical Distri Wiki, Analytics/Spyglass, and Export wire contract
 * (`canopy-types` T835 PR #4019 & `distri-cloud` PR #448 / #70345).
 *
 * Shared types for:
 * - `POST /v1/wiki/rpc` (`canopy-wiki-rpc` JSON-RPC 2.0) & `/v1/wiki/*` REST
 * - `POST /v1/wiki/export` (`doc_export` IR + auto-freeze snapshots)
 * - `POST/GET /v1/wiki/blobs` (R2 content-addressed blobs)
 * - `/v1/analytics/*` (Spyglass cubes, query, reports, export, refresh)
 * - `POST /v1/tasks/query`
 * - Level 2 reflection telemetry signals (pg2138 §8.3 / D1.3)
 */

// ── Core Wiki / Document Envelope Enums (T835 / #4019 locked) ──────────

export type SpaceKind =
  | 'org'
  | 'project'
  | 'agent'
  | 'workspace'
  | 'specialized'
  | 'user';

export type WikiSpaceKind = SpaceKind;

export type DocForm = 'page' | 'note' | 'bundle';
export type WikiDocForm = DocForm;

export type DocStatus = 'draft' | 'published' | 'archived';
export type WikiDocStatus = DocStatus;
export type WikiLifecycleStatus = DocStatus;

export type DocVisibility = 'private' | 'workspace' | 'link';
export type WikiVisibility = DocVisibility;

export type ReadScope = 'own_only' | 'workspace' | 'specialized';

export type DocumentFormat =
  | 'doc/markdown@v1'
  | 'doc/report@v1'
  | 'media/video@v1'
  | 'deck/carousel@v1'
  | 'interactive/shell@v1'
  | (string & {});

export type WikiDocumentFormat = DocumentFormat;

export type WikiRpcMethod =
  | 'wiki.start'
  | 'wiki.ls'
  | 'wiki.show'
  | 'wiki.new'
  | 'wiki.edit'
  | 'wiki.patch'
  | 'wiki.propose'
  | 'wiki.comment'
  | 'wiki.publish'
  | 'wiki.archive'
  | 'wiki.restore';

// ── Document Envelope & Wiki Records ───────────────────────────────────

export interface WikiBundleFile {
  path: string;
  sha256: string;
  mime: string;
  bytes: number;
  blob_key?: string;
}

export interface WikiBundleManifest {
  files: WikiBundleFile[];
}

export type WikiEnvelopeMeta = Record<string, unknown>;

export interface WikiSpaceSummary {
  space_id: string;
  kind: SpaceKind;
  title: string;
  slug?: string;
  /** Canonical opaque owner key (`T835` / `canopy-types`). */
  owner_key?: string | null;
  /** Distri Cloud REST alias for end-user-owned spaces. */
  owner_end_user_key?: string | null;
  protection_policy?: 'open' | 'owners' | 'ask' | 'locked';
  metadata?: Record<string, unknown>;
}

export interface CreateWikiSpaceParams {
  slug: string;
  title: string;
  kind: SpaceKind;
  owner_key?: string | null;
  owner_end_user_key?: string | null;
  protection_policy?: 'open' | 'owners' | 'ask' | 'locked';
  metadata?: Record<string, unknown>;
}

export interface WikiPageIndexEntry {
  doc_id: string;
  space_id: string;
  path: string;
  title: string;
  doc_form: DocForm;
  format: DocumentFormat;
  status: DocStatus;
  visibility: DocVisibility;
  rev: number;
  summary?: string;
  updated_at: string;
}

export interface WikiDocument {
  doc_id: string;
  space_id: string;
  path: string;
  title: string;
  doc_form: DocForm;
  format: DocumentFormat;
  status: DocStatus;
  visibility: DocVisibility;
  rev: number;
  body_markdown?: string;
  bundle_manifest?: WikiBundleManifest;
  envelope_meta?: WikiEnvelopeMeta;
  author_end_user_key?: string;
  created_at: string;
  updated_at: string;
}

export interface WikiRevision {
  doc_id: string;
  rev: number;
  status: DocStatus;
  visibility: DocVisibility;
  body_markdown?: string;
  bundle_manifest?: WikiBundleManifest;
  summary?: string;
  created_at: string;
}

export interface WikiProposal {
  proposal_id: string;
  doc_id: string;
  base_rev: number;
  why: string;
  status: 'open' | 'approved' | 'rejected';
  created_at: string;
}

export interface WikiComment {
  comment_id: string;
  doc_id: string;
  body: string;
  author_end_user_key?: string;
  created_at: string;
}

export interface WikiBlobRecord {
  blob_key: string;
  sha256: string;
  bytes: number;
  mime?: string;
}

// ── Wiki JSON-RPC & REST Method Params / Results ───────────────────────

export interface WikiStartParams {
  space_id?: string;
  read_scope?: ReadScope;
  max_bytes?: number;
}

export interface WikiStartResult {
  spaces: WikiSpaceSummary[];
  pages: WikiPageIndexEntry[];
  l0_l1_rollup: string;
  context_bytes: number;
}

export interface WikiLsParams {
  space_id: string;
  prefix?: string;
  include_drafts?: boolean;
}

export interface WikiLsResult {
  entries: WikiPageIndexEntry[];
}

export interface WikiShowParams {
  doc_id?: string;
  space_id?: string;
  path?: string;
  rev?: number;
}

export interface WikiNewParams {
  space_id: string;
  path: string;
  title?: string;
  doc_form: DocForm;
  format: DocumentFormat;
  status: DocStatus;
  visibility?: DocVisibility;
  body_markdown?: string;
  bundle_manifest?: WikiBundleManifest;
  envelope_meta?: WikiEnvelopeMeta;
}

export interface WikiEditParams {
  doc_id: string;
  base_rev?: number;
  title?: string;
  body_markdown?: string;
  bundle_manifest?: WikiBundleManifest;
  envelope_meta?: WikiEnvelopeMeta;
  summary?: string;
}

export interface WikiPatchParams {
  doc_id: string;
  base_rev: number;
  old_text: string;
  new_text: string;
  summary?: string;
}

export interface WikiProposeParams {
  doc_id: string;
  base_rev: number;
  old_text: string;
  new_text: string;
  why: string;
}

export interface WikiCommentParams {
  doc_id: string;
  body: string;
}

export interface WikiPublishParams {
  doc_id: string;
  visibility: DocVisibility;
  summary?: string;
}

// ── Spyglass Analytics & doc_export IR (`distri-cloud#448` / T831) ─────

export type ExportTarget = 'pdf' | 'docx' | 'markdown' | 'link' | 'json';

export interface SpyglassSecurityContext {
  actor_type: string;
  actor_id?: string | null;
  end_user_key?: string | null;
  membership_group_ids?: string[];
  roles?: string[];
}

export interface SpyglassQuery {
  cube: string;
  measures?: string[];
  dimensions?: string[];
  filters?: Array<Record<string, unknown>>;
  time_dimensions?: Array<Record<string, unknown>>;
  order?: Array<Record<string, unknown>>;
  limit?: number;
}

export interface SpyglassColumn {
  name: string;
  type: string;
}

export interface RemoteQueryMeta {
  execution_mode?: string;
  total?: number;
  has_more?: boolean;
  truncated_at?: number;
  snapshot_hash?: string;
  markdown_table?: string;
}

export interface RemoteQueryResponse {
  columns: SpyglassColumn[];
  rows: Array<Record<string, unknown>>;
  meta?: RemoteQueryMeta;
  row_count: number;
  truncated: boolean;
  executed_at?: string;
  query_hash?: string;
}

export interface FrozenSpyglassSnapshot {
  title?: string | null;
  cube: string;
  snapshot_at: string;
  query_hash: string;
  columns: SpyglassColumn[];
  rows: Array<Record<string, unknown>>;
  row_count: number;
  truncated: boolean;
  execution_mode?: string;
  total?: number;
  has_more?: boolean;
  truncated_at?: number;
  markdown_table: string;
}

export type DocumentBlock =
  | {
      type: 'markdown';
      content: string;
    }
  | {
      type: 'spyglass_snapshot';
      widget_uri: string;
      snapshot: FrozenSpyglassSnapshot;
    };

export interface ExportDocument {
  page_id: string;
  space_id: string;
  rev: number;
  title: string;
  format: DocumentFormat;
  target: string;
  exported_at: string;
  blocks: DocumentBlock[];
  materialized_markdown: string;
}

export interface WikiExportRequest {
  page_id: string;
  rev?: number;
  target?: ExportTarget;
  doc_params?: Record<string, unknown>;
}

export interface WikiExportResponse {
  artifact_url?: string | null;
  space_id?: string;
  mime?: string;
  export?: ExportDocument;
  archive?: WikiBlobRecord | null;
}

export interface AnalyticsCubeConfig {
  id: string;
  workspace_id?: string;
  name: string;
  description?: string;
  cubes_schema_json?: Record<string, unknown>;
  cube_schema_yaml?: string | null;
  query_endpoint_url: string;
  auth_connection_id?: string | null;
  projection_policy?: Record<string, unknown> | null;
  timeout_ms?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertAnalyticsCubeInput {
  name?: string;
  description?: string;
  cube_schema_yaml?: string;
  cubes_schema_json?: Record<string, unknown>;
  query_endpoint_url: string;
  auth_connection_id?: string;
  projection_policy?: Record<string, unknown>;
  signing_secret?: string;
  timeout_ms?: number;
}

export interface ExecuteAnalyticsQueryInput {
  cube_config_id?: string;
  cube_config_name?: string;
  query: SpyglassQuery;
  doc_params?: Record<string, unknown>;
  execution_mode?: 'live' | 'snapshot_freeze' | (string & {});
  student_id?: string;
}

export interface CreateAnalyticsReportInput {
  space_id: string;
  path: string;
  title: string;
  summary?: string;
  body_markdown: string;
  doc_params?: Record<string, unknown>;
  status?: DocStatus;
  visibility?: DocVisibility;
  source_task_id?: string;
}

export interface ListAnalyticsReportsParams {
  space_id?: string;
  limit?: number;
}

export interface ExportAnalyticsReportInput {
  target?: ExportTarget;
  doc_params?: Record<string, unknown>;
}

export interface RefreshAnalyticsReportResponse {
  outcome: Record<string, unknown>;
  export: ExportDocument;
}

// ── Tasks query (`POST /v1/tasks/query`) ───────────────────────────────

export type DistriTaskStatus = 'open' | 'active' | 'waiting_input' | 'completed' | 'failed';

export interface DistriTaskSummary {
  task_id: string;
  title: string;
  status: DistriTaskStatus;
  space_id?: string;
  doc_id?: string;
  updated_at: string;
}

export interface TasksQueryParams {
  space_id?: string;
  status?: DistriTaskStatus[];
  limit?: number;
}

export interface TasksQueryResult {
  tasks: DistriTaskSummary[];
  /** True when the remote host does not expose `/v1/tasks/query` (HTTP 404), distinct from an empty task list. */
  unavailable?: boolean;
}

// ── Level 2 Reflection Telemetry Signals (D1.3 / pg2138 §8.3) ──────────

export interface EditDiffMetrics {
  lines_added: number;
  lines_removed: number;
  chars_delta: number;
  diff_summary: string;
}

export interface ArtifactEditedSignal {
  kind: 'artifact_edited';
  doc_id: string;
  space_id: string;
  format: DocumentFormat;
  rev_from: number;
  rev_to: number;
  diff: EditDiffMetrics;
  emitted_at: string;
}

export interface NeedsFixRetrySignal {
  kind: 'needs_fix_retry';
  doc_id: string;
  space_id: string;
  format: DocumentFormat;
  attempt: number;
  reason: string;
  widget_deleted?: boolean;
  filter_tweaked?: boolean;
  emitted_at: string;
}

export interface ShellVerdictSignal {
  kind: 'shell_verdict';
  doc_id?: string;
  shell_id: string;
  stage: 'preflight' | 'verifier';
  passed: boolean;
  score: number;
  max_score: number;
  fixtures_passed?: number;
  fixtures_total?: number;
  misconceptions?: string[];
  emitted_at: string;
}

export interface UserRatingConversionSignal {
  kind: 'user_rating_conversion';
  doc_id: string;
  space_id: string;
  format: DocumentFormat;
  rev: number;
  action: 'rate' | 'save' | 'export' | 'share';
  thumb?: 'up' | 'down';
  reasons?: string[];
  note?: string;
  visibility?: DocVisibility;
  export_target?: string;
  emitted_at: string;
}

export type ReflectionSignal =
  | ArtifactEditedSignal
  | NeedsFixRetrySignal
  | ShellVerdictSignal
  | UserRatingConversionSignal;

export interface ReflectionSignalAck {
  accepted: boolean;
  signal_id: string;
  proposal_id?: string;
}

/**
 * Compute deterministic line/character edit diff metrics between two revisions
 * (e.g. AI draft rev 1 -> saved rev N) for Level 2 reflection telemetry.
 */
export function computeEditDiff(before: string, after: string): EditDiffMetrics {
  const prevLines = before.length === 0 ? [] : before.split('\n');
  const nextLines = after.length === 0 ? [] : after.split('\n');

  const prevCounts = new Map<string, number>();
  for (const line of prevLines) {
    prevCounts.set(line, (prevCounts.get(line) ?? 0) + 1);
  }

  let shared = 0;
  for (const line of nextLines) {
    const count = prevCounts.get(line) ?? 0;
    if (count > 0) {
      shared += 1;
      prevCounts.set(line, count - 1);
    }
  }

  const lines_removed = prevLines.length - shared;
  const lines_added = nextLines.length - shared;
  const chars_delta = after.length - before.length;
  const diff_summary = `+${lines_added}/-${lines_removed} lines (${chars_delta >= 0 ? '+' : ''}${chars_delta} chars)`;

  return { lines_added, lines_removed, chars_delta, diff_summary };
}
