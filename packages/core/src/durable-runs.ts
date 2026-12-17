/**
 * Durable runs: the client side of the server's pending-calls contract.
 *
 * A run that waits on something outside the worker (a client tool, an
 * approval, a process, a sub-agent) *parks*: the server saves its state, emits
 * `run_parked`, and keeps the SSE stream open. The waits are stored as
 * pending calls; a client that reloads lists them, claims the ones it can
 * answer, runs each tool once and posts the result to `complete-tool`.
 *
 * Every wire shape of that contract lives in this module so the client and
 * the server stay in one place to compare.
 * Spec: distri-cloud docs/specs/2026-11-20-durable-runs-and-nodes.md §2.7, S3–S6.
 */
import { ApiError } from './types';

/**
 * A2A extension URI advertising durable runs on the agent card
 * (`capabilities.extensions[].uri`) — the only place a client learns that the
 * server runs an agent durably. The client activates it (`A2A-Extensions`)
 * together with `client-tools`.
 */
export const DURABLE_RUNS_EXTENSION_URI = 'https://distri.dev/a2a/extensions/durable-runs/v1';

/**
 * `question` is a server-asked `ask_user` wait (phase 1); `approval` is also
 * what the server's built-in `approval` tool parks on.
 */
export type PendingCallKind = 'client_tool' | 'approval' | 'process' | 'sub_agent' | 'question';

export type PendingCallStatus = 'pending' | 'completed' | 'expired' | 'canceled' | 'interrupted';

/**
 * One wait of a parked run, as returned by
 * `GET /threads/{id}/pending-calls` and `GET /tasks/{id}/pending-calls`.
 */
export interface PendingCall {
  /** The tool call id for client tools; generated for other kinds. */
  id: string;
  task_id: string;
  thread_id: string;
  kind: PendingCallKind;
  tool_name?: string | null;
  request: {
    tool_call_id: string;
    tool_name: string;
    input: unknown;
  };
  status: PendingCallStatus;
  /** RFC 3339. Past it the server delivers a timed-out result. */
  deadline?: string | null;
  /** Instance id of the client holding the claim, if any. */
  claimed_by?: string | null;
  /** RFC 3339 end of the current claim lease. */
  claim_until?: string | null;
}

/** `POST /pending-calls/{id}/claim`: 200 `{claimed:true, until}` or 409 `{claimed_by, until}`. */
export type ClaimPendingCallResult =
  | { claimed: true; until?: string }
  | { claimed: false; claimed_by?: string; until?: string };

/** Successful outcome of `complete-tool`. A duplicate of the stored answer is a success. */
export interface CompleteToolOutcome {
  status: 'completed' | 'duplicate';
}

/**
 * `complete-tool` answered 409: the call expired (its deadline passed and the
 * agent already got a timed-out result) or a different answer won.
 */
export class ToolCallClosedError extends ApiError {
  constructor(
    public readonly toolCallId: string,
    public readonly reason: 'expired' | 'conflict',
    details?: unknown,
  ) {
    super(
      reason === 'expired'
        ? `Tool call ${toolCallId} expired: the agent stopped waiting for it`
        : `Tool call ${toolCallId} was already answered with a different result`,
      409,
      details,
    );
    this.name = 'ToolCallClosedError';
  }
}

/**
 * `POST /v1/tasks/{id}/retry` answered 409: the `clientRef` was already used
 * for another task, or the task cannot be retried (it did not fail, was not
 * canceled and did not end with no reply, or has no start to repeat). The
 * server's words are in `message` and `details`.
 */
export class TaskRetryConflictError extends ApiError {
  constructor(
    public readonly taskId: string,
    message: string,
    details?: unknown,
  ) {
    super(message, 409, details);
    this.name = 'TaskRetryConflictError';
  }
}

/**
 * Retry policy for `complete-tool`: a 429 (after its `Retry-After`), network
 * errors and 5xx are sent again, with backoff and jitter, for at most
 * `totalMs`; then the caller gets the error (never dropped quietly).
 */
export interface CompleteToolRetryOptions {
  /**
   * Tries in total after network errors and 5xx, including the first
   * (default 7). With the defaults the waits are up to 1, 2, 4, 8, 8 and 8 s
   * (jittered): about 31 s, longer than an API restart (20-30 s). 429s do not
   * count: they wait the server's `Retry-After` until `totalMs`.
   */
  attempts?: number;
  /** First backoff in ms; doubles each retry (default 1000). */
  baseDelayMs?: number;
  /** Backoff cap in ms (default 8000). */
  maxDelayMs?: number;
  /** The longest the tries go on, from the first (ms, default 300 000: 5 minutes). */
  totalMs?: number;
}

/**
 * `run_parked`: the run is waiting on `pending` calls. NOT terminal — the
 * stream stays open and later segments continue on it. `run_finished` /
 * `run_error` remain the only terminal events.
 */
export interface RunParkedEvent {
  type: 'run_parked';
  data: {
    taskId?: string;
    pending: string[];
    deadline?: string;
  };
}

/**
 * The server ended a stream at its idle limit or a pending call's deadline
 * (`metadata.type: 'stream_closed'`, `final: false`). The run goes on: a
 * client that still follows it resubscribes (`tasks/resubscribe`).
 */
export interface StreamClosedEvent {
  type: 'stream_closed';
  data: {
    taskId?: string;
    /** `'idle'` | `'deadline'` today; a newer server may send others. */
    reason: string;
  };
}

/**
 * Whether an agent card advertises durable runs: an entry in
 * `capabilities.extensions` with uri {@link DURABLE_RUNS_EXTENSION_URI}.
 */
export function cardHasDurableRuns(card: unknown): boolean {
  if (!card || typeof card !== 'object') return false;
  const caps = (card as Record<string, unknown>).capabilities as Record<string, unknown> | undefined;
  const extensions = caps && typeof caps === 'object' ? caps.extensions : undefined;
  if (!Array.isArray(extensions)) return false;
  return extensions.some(
    (e) => !!e && typeof e === 'object' && (e as Record<string, unknown>).uri === DURABLE_RUNS_EXTENSION_URI,
  );
}

// ============================================================
// Tasks, questions and live events (phase 1, lane C1)
// ============================================================
// The screen-facing shapes: what `useTasks()`, `useTask(id)` and
// `useQuestions()` carry. The server speaks snake_case (and, on
// `/v1/tasks`, the old status words); everything below the `*FromWire`
// mappers is camelCase. The mappers accept either spelling, so they keep
// working while the server lanes (A1, B1–B5) land field by field.
// Contract: distri-cloud docs/designs/2026-12-11-distri-phases/p1-backend.html,
// "For engineers: the shapes" (TaskRow item, Question, Zippy's four questions).

/**
 * A task's state as the screens show it.
 *
 * - `no_reply`: it ended with its question or approval unanswered. The server
 *   sends it only to a client that asks (`withNoReply`, a `no_reply` state
 *   filter, or `GET /v1/task-threads`); any other read gets `done` or `failed`.
 * - `unknown`: a state word this client does not know. Only the strict reads
 *   (the task page, threads, and every read that asks for `no_reply`) give it;
 *   the older reads keep reading an unknown word as `working`.
 */
export type TaskRowState =
  | 'queued'
  | 'working'
  | 'needs_input'
  | 'done'
  | 'failed'
  | 'canceled'
  | 'no_reply'
  | 'unknown';

/** A state a list can filter on: every state the server knows. Not `unknown` (the server answers 400). */
export type TaskStateFilter = Exclude<TaskRowState, 'unknown'>;

/** The states a list or count can filter on (every state the server sends; not `unknown`). */
export const TASK_ROW_STATES: readonly TaskStateFilter[] = [
  'queued',
  'working',
  'needs_input',
  'done',
  'failed',
  'canceled',
  'no_reply',
];

/** Whether a state is final (no further transitions). `unknown` is not. */
export function isTaskRowStateTerminal(state: TaskRowState): boolean {
  return state === 'done' || state === 'failed' || state === 'canceled' || state === 'no_reply';
}

/**
 * The order of `GET /v1/tasks`: `activity` (newest change first, `updated_at`
 * descending; the default), `created` (newest first) or `ended_at` (latest
 * ended first). Waiting-on-a-person-first is the threads' order, not this one.
 */
export type TaskOrder = 'activity' | 'created' | 'ended_at';

/** The order of `GET /v1/task-threads`: `activity` (threads waiting on the caller first, then newest change; the default) or `ended_at`. */
export type TaskThreadOrder = 'activity' | 'ended_at';

/** The two question kinds a server tool asks. */
export type QuestionKind = 'ask_user' | 'approval';

/**
 * An open question the server asked on a task: an `ask_user` (a question,
 * optional choices, free text unless `allowText` is false) or an
 * `approval` (a summary and optional details, answered yes or no).
 */
export interface Question {
  /** The pending call id; what `answer(callId, …)` takes. */
  callId: string;
  taskId: string;
  /** The thread the asking task runs on, when the server sends it. */
  threadId?: string;
  kind: QuestionKind;
  question?: string;
  choices?: string[];
  /** Free text allowed (ask_user). Defaults to true when absent. */
  allowText?: boolean;
  summary?: string;
  details?: string;
  /** RFC 3339. */
  askedAt: string;
  /**
   * Who may answer, as the server records it (`members`, `owner`,
   * `group:<name>`, `role:<r>`, `user:<id>`, `end_user:<id>`). Sent to
   * workspace members only; absent for an end user.
   */
  audience?: string[];
  /** When the question stops waiting (RFC 3339), when it has a deadline. */
  deadlineAt?: string;
  /** What asks: a workflow's person step or waiting client tool, when the server says. */
  source?: 'workflow_step' | 'client_tool';
  /** A waiting client tool's name (`source: 'client_tool'`). */
  tool?: string;
  /** A waiting client tool that needs a person at the app (`'approval'`, or `true`). */
  waitsOnPerson?: string | boolean;
  /** Who holds a waiting client tool's claim (the browser running it); members only. */
  claimedBy?: string;
  /** Until when that claim holds (RFC 3339). */
  claimedUntil?: string;
}

/** One answer: free text, one of the choices, or an approval verdict. */
export type QuestionAnswer = { text: string } | { choice: string } | { approved: boolean; text?: string };

/** A file an agent saved on a task; `url` is signed and lasts 15 minutes. */
export interface TaskFile {
  name: string;
  size: number;
  mime: string;
  url: string;
}

/** What an agent saved into the product (Zippy question (a)): a lesson, a course, an asset. */
export interface TaskOutput {
  kind: 'lesson' | 'course' | 'asset' | (string & NonNullable<unknown>);
  id: string;
  title: string;
  url: string;
}

/** Counts of a task's smaller tasks. */
export interface TaskChildCounts {
  total: number;
  done: number;
  failed: number;
  needsInput: number;
}

/** One task, as a list row and the head of a task page. */
export interface TaskRow {
  id: string;
  /** Short per-workspace number (`T44`'s 44); null until the server assigns one. */
  n: number | null;
  title: string;
  kind: string | null;
  agentId: string | null;
  /** `key:value` labels. */
  tags: string[];
  state: TaskRowState;
  /** This task or one under it waits on a person. */
  needsInput: boolean;
  threadId: string;
  parentTaskId: string | null;
  children: TaskChildCounts;
  /** RFC 3339. */
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  /** The current step in plain words; null shows "Working…". Never a tool name. */
  step: string | null;
  question: Question | null;
  /** The final message's text. */
  result: string | null;
  /** The failure reason. */
  error: string | null;
  files: TaskFile[];
  outputs: TaskOutput[];
  /** Who started it: a workspace member or a product's end user. Null on old rows. */
  startedBy: TaskStartedBy | null;
  /** The task this one retries (`retryTask`); null when it is not a retry. Absent on rows a mock made. */
  retryOf?: string | null;
  /** The server's state word when this client did not know it (`state` is then `unknown`). */
  rawState?: string;
}

/** Who started a task. `label` is a display name when the server knows one. */
export interface TaskStartedBy {
  kind: 'member' | 'end_user';
  id: string;
  label?: string;
}

/** One step of a task's page: the agent's own words (never a tool name), when it began, and whether the task is on it now. */
export interface TaskStep {
  text: string;
  /** RFC 3339. */
  at: string;
  state: 'done' | 'current';
}

/** A question or approval of a task's page, answered or not. */
export interface TaskQuestion extends Question {
  /** The pending call's status: `pending`, `completed`, `expired`, … */
  status: string;
  /** What the person answered (text, or a data part's value); null until answered. */
  answer: unknown;
  /** RFC 3339; null until answered. */
  answeredAt: string | null;
}

/** `useTask(id)`: the row plus its smaller tasks. */
export interface TaskDetail extends TaskRow {
  childTasks: TaskRow[];
  /** What it was started with (kind form values), for "Try again". */
  inputs?: Record<string, unknown>;
  /** Its steps, oldest first (at most 200). Absent from a server before the Tasks redesign. */
  steps?: TaskStep[];
  /** Its questions and approvals, kept after they are answered. Absent from a server before the Tasks redesign. */
  questions?: TaskQuestion[];
}

/** Options of `getTaskDetail`. */
export interface TaskDetailQuery {
  /** Read `no_reply` as its own state (sent as `with_no_reply=1`). */
  withNoReply?: boolean;
}

/** Options of `retryTask`. */
export interface TaskRetryOptions {
  /**
   * The caller's id for this retry: sending it again answers with the same new
   * task. A `clientRef` already used for another task is a 409.
   */
  clientRef?: string;
}

/** What `retryTask` started, or found already started for the same `clientRef`. */
export interface TaskRetryResult {
  task: TaskRow;
  /** True when `clientRef` named a retry made before (HTTP 200, not 201). */
  existing: boolean;
}

/** One kind a person may start (`GET /v1/task-kinds`; already filtered by access). */
export interface TaskKind {
  kind: string;
  title: string;
  description?: string;
  agentId: string;
  /** Groups that may start it (`teacher`, `student`, `member`, …). */
  access: string[];
  /** Labels every task of this kind gets (templated by the server). */
  tags?: string[];
  /** The form: a JSON schema (`type: object`, `properties`, `required`). Absent: one free-text `prompt`. */
  inputs?: TaskInputSchema;
}

/** The subset of JSON schema the start form renders. */
export interface TaskInputSchema {
  type?: 'object';
  properties?: Record<string, TaskInputProperty>;
  required?: string[];
}

export interface TaskInputProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean';
  title?: string;
  description?: string;
  enum?: Array<string | number>;
  default?: unknown;
  /** Render as a multi-line text area. */
  format?: 'textarea' | (string & NonNullable<unknown>);
}

/** One task to start: `kind` (preferred) or `agent`. */
export interface NewTask {
  kind?: string;
  agent?: string;
  title?: string;
  inputs: Record<string, unknown>;
  tags?: string[];
  /** The caller's own id for this line, echoed back; lets a retry stay idempotent. */
  clientRef?: string;
}

/** Counts of the caller's tasks by state (`GET /v1/runs/counts`). */
export interface TaskCounts {
  queued: number;
  working: number;
  needsInput: number;
  done: number;
  failed: number;
  canceled: number;
  /** Ended with no reply. 0 unless the counts were asked `withNoReply` (else they count as done or failed). */
  noReply?: number;
  /** All of them, when the server sends it. */
  total?: number;
}

/** Filters of `GET /v1/runs/counts` (the same rules as the list). */
export interface TaskCountsQuery {
  /** Only tasks someone started (a kind, or a starter). */
  startedOnly?: boolean;
  /** `'me'` (the caller, from the token) or a starter's id. */
  startedBy?: TaskListQuery['startedBy'];
  /** Only this kind. */
  kind?: string;
  /** `key:value` labels; a task must carry all of them. */
  tags?: string[];
  /** Count `no_reply` on its own (`with_no_reply=1`). */
  withNoReply?: boolean;
}

/** Filters of `GET /v1/tasks`. The server scopes to the caller from the token. */
export interface TaskListQuery {
  kind?: string;
  /** `key:value` labels; a row must carry all of them. */
  tags?: string[];
  agentId?: string;
  /** `'me'` (the caller in the token: Mine) or a starter's id ("For <end user>"). Absent: everyone the caller may see. */
  startedBy?: 'me' | (string & NonNullable<unknown>);
  /**
   * Only tasks someone started: those with a kind or a starter, not every
   * run an agent or a chat made. Filtered by the server.
   */
  startedOnly?: boolean;
  /** One state. `no_reply` makes the server send that state (as `withNoReply`). */
  state?: TaskStateFilter;
  /** Several states (any of them); sent with `state` as one comma-separated `state`. */
  states?: TaskStateFilter[];
  /** Only top-level tasks (default true in `useTasks`). */
  rootsOnly?: boolean;
  parentTaskId?: string;
  threadId?: string;
  /** `activity` (the default), `created` or `ended_at`. */
  order?: TaskOrder;
  /** In the title only; the server cuts it at 100 characters. */
  search?: string;
  /** Created at or after (RFC 3339, or a Date). */
  since?: string | Date;
  /** Created before (RFC 3339, or a Date). */
  until?: string | Date;
  /** Read `no_reply` as its own state (`with_no_reply=1`). `listTaskPage` always does. */
  withNoReply?: boolean;
  limit?: number;
  offset?: number;
}

/** One page of `GET /v1/tasks?with_total=1`. */
export interface TaskPage {
  rows: TaskRow[];
  /** How many match, on every page. */
  total: number;
  hasMore: boolean;
}

/** Filters of `GET /v1/task-threads`. Only the caller's own threads (phase 1: Mine). */
export interface TaskThreadQuery {
  /** `open`: a root task has not ended (waiting on a person included); `ended`: all have. Absent: both. */
  status?: 'open' | 'ended';
  /** `key:value` labels, all on one root task of the thread. */
  tags?: string[];
  kind?: string;
  /** Only this agent's (hidden helper agents are left out unless named). */
  agentId?: string;
  /** In a root task's title only; at most 100 characters. */
  search?: string;
  order?: TaskThreadOrder;
  /** Default 20, at most 100. */
  limit?: number;
  offset?: number;
}

/** A thread's third line: its newest root task's question, step, result or error. */
export interface TaskThreadLatest {
  kind: 'step' | 'question' | 'result' | 'error' | (string & NonNullable<unknown>);
  text: string;
  /** RFC 3339. */
  at: string;
}

/** One conversation of `GET /v1/task-threads`, its root tasks rolled up. */
export interface TaskThread {
  threadId: string;
  /** The first root task's title, else its first visible user message; null when neither says anything. */
  title: string | null;
  agentId: string | null;
  /** The union of all its root tasks' tags. */
  tags: string[];
  /** RFC 3339: the newest change of its root tasks. */
  updatedAt: string;
  /** RFC 3339: when the last root task ended; null while one is open. */
  endedAt: string | null;
  latest: TaskThreadLatest | null;
  /** Its root tasks by state (`noReply` included), and `total`. */
  rollup: TaskCounts & { noReply: number; total: number };
  /** The open question (answer with `answerQuestion(callId, …)`). */
  question: Question | null;
  /** Its root tasks (the newest 20, oldest first). */
  tasks: TaskRow[];
  /** How its last root task ended, once all have. */
  endedAs: TaskRowState | null;
  /** Credits, when the server sends them. */
  cost: unknown;
}

/** One page of `GET /v1/task-threads`. */
export interface TaskThreadPage {
  rows: TaskThread[];
  total: number;
  hasMore: boolean;
}

/** Live event types on `GET /v1/events`. */
export type TaskEventType = 'task.created' | 'task.changed' | 'question.opened' | 'question.answered';

export interface TaskEvent {
  /** The stream cursor (SSE `id:`); resumes the stream with `Last-Event-ID`. */
  id?: string;
  /** The changed task's parent, when the server sends it (a new smaller task). */
  parentTaskId?: string;
  /** The changed task's thread, when the server sends it (the Tasks redesign does). */
  threadId?: string;
  /** The task's state after the change, as the server sends it (`working`, `done`, …; never `no_reply`). */
  state?: string;
  type: TaskEventType | (string & NonNullable<unknown>);
  taskId?: string;
  callId?: string;
  /** The server's payload, untouched. */
  data?: unknown;
}

// ----- wire mappers -----

type Wire = Record<string, unknown>;

function pick(o: Wire, ...keys: string[]): unknown {
  for (const k of keys) {
    if (o[k] !== undefined && o[k] !== null) return o[k];
  }
  return undefined;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : null;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Epoch ms, epoch s or an RFC 3339 string → RFC 3339; null when absent. */
export function wireTimeToIso(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Below 1e11 it is seconds (1e11 s is year 5138).
    return new Date(v < 1e11 ? v * 1000 : v).toISOString();
  }
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? v : new Date(t).toISOString();
  }
  return null;
}

/**
 * Any of the server's state words → {@link TaskRowState}: the run words
 * (`working`, `needs_input`, `done`…), the `tasks.status` words
 * (`pending`, `running`, `input_required`, `completed`…) and the A2A ones
 * (`submitted`, `input-required`…).
 */
export function taskRowStateFromWire(v: unknown, options: { strict?: boolean } = {}): TaskRowState {
  const s = typeof v === 'string' ? v.toLowerCase().replace(/-/g, '_') : '';
  switch (s) {
    case 'working':
    case 'running':
      return 'working';
    case 'no_reply':
      return 'no_reply';
    case 'queued':
    case 'pending':
    case 'submitted':
      return 'queued';
    case 'needs_input':
    case 'input_required':
    case 'auth_required':
      return 'needs_input';
    case 'done':
    case 'completed':
      return 'done';
    case 'failed':
    case 'rejected':
      return 'failed';
    case 'canceled':
    case 'cancelled':
      return 'canceled';
    default:
      // The older reads keep 0.6.0-rc's reading; a strict read never calls an unknown word working.
      return options.strict ? 'unknown' : 'working';
  }
}

/** The wire spelling of a state filter. */
export function taskRowStateToWire(state: TaskRowState): string {
  return state;
}

function stringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

/** A question from `GET /v1/questions`, a row's `question`, or an `ask_user`/`approval` pending call. */
export function questionFromWire(raw: unknown, taskIdFallback?: string): Question | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Wire;
  // A pending call carries the tool's input under request.input.
  const request = (o.request && typeof o.request === 'object' ? (o.request as Wire) : undefined);
  const input = (request?.input && typeof request.input === 'object' ? (request.input as Wire) : undefined) ?? {};
  const src: Wire = { ...input, ...o };
  const callId = str(pick(src, 'call_id', 'callId', 'id'));
  const taskId = str(pick(src, 'task_id', 'taskId')) ?? taskIdFallback ?? null;
  if (!callId || !taskId) return null;
  const rawKind = str(pick(src, 'kind', 'tool_name')) ?? str(request?.tool_name) ?? '';
  const kind: QuestionKind = rawKind === 'approval' ? 'approval' : 'ask_user';
  const q: Question = {
    callId,
    taskId,
    kind,
    ...(str(pick(src, 'thread_id', 'threadId')) ? { threadId: str(pick(src, 'thread_id', 'threadId'))! } : {}),
    // A pending call carries no time; "now" (when it was read) beats 1970.
    askedAt: wireTimeToIso(pick(src, 'asked_at', 'askedAt', 'created_at', 'createdAt')) ?? new Date().toISOString(),
  };
  const question = str(pick(src, 'question'));
  if (question) q.question = question;
  // A workflow's person step sends its answer labels as `buttons` (strings, or button objects with a label).
  const choices = stringArray(pick(src, 'choices')) ?? buttonLabels(pick(src, 'buttons'));
  if (choices && choices.length) q.choices = choices;
  const allowText = pick(src, 'allow_text', 'allowText');
  if (typeof allowText === 'boolean') q.allowText = allowText;
  const summary = str(pick(src, 'summary'));
  if (summary) q.summary = summary;
  const details = str(pick(src, 'details'));
  if (details) q.details = details;
  const audience = stringArray(pick(src, 'audience'));
  if (audience && audience.length) q.audience = audience;
  const deadlineAt = wireTimeToIso(pick(src, 'deadline_at', 'deadlineAt'));
  if (deadlineAt) q.deadlineAt = deadlineAt;
  if (rawKind === 'workflow_step' || rawKind === 'client_tool') q.source = rawKind;
  if (rawKind === 'client_tool') {
    const tool = str(o.tool);
    if (tool) q.tool = tool;
    const waits = o.waits_on_person ?? o.waitsOnPerson;
    if (typeof waits === 'string' || typeof waits === 'boolean') q.waitsOnPerson = waits;
    const by = str(pick(o, 'claimed_by', 'claimedBy'));
    if (by) q.claimedBy = by;
    const until = wireTimeToIso(pick(o, 'claimed_until', 'claimedUntil'));
    if (until) q.claimedUntil = until;
  }
  return q;
}

/** A person step's `buttons` as labels: strings, rows of strings, or `{label|text|title}` objects. */
function buttonLabels(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  const add = (b: unknown) => {
    if (typeof b === 'string') {
      if (b.trim()) out.push(b);
    } else if (Array.isArray(b)) {
      b.forEach(add);
    } else if (b && typeof b === 'object') {
      const o = b as Wire;
      const label = str(pick(o, 'label', 'text', 'title'));
      if (label) out.push(label);
    }
  };
  v.forEach(add);
  return out.length ? out : undefined;
}

/** Whether a pending call is a server question (kind `question` or `approval`). */
export function isQuestionCall(call: Pick<PendingCall, 'kind'>): boolean {
  return call.kind === 'question' || call.kind === 'approval';
}

/**
 * A link the parts may put in an href: an absolute http(s) URL, or a path on the same site ("/v1/…", the
 * artifact route of a server without a bucket). Anything else (javascript:, data:, a protocol-relative "//")
 * comes from a tool's output or a stored file and is never made a link.
 */
export function safeLink(u: string | undefined | null): string | undefined {
  if (!u) return undefined;
  const s = u.trim();
  if (s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\')) return s;
  try {
    const p = new URL(s).protocol;
    return p === 'https:' || p === 'http:' ? s : undefined;
  } catch {
    return undefined;
  }
}

function filesFromWire(v: unknown): TaskFile[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((f) => {
    if (!f || typeof f !== 'object') return [];
    const o = f as Wire;
    const name = str(pick(o, 'name'));
    const url = safeLink(str(pick(o, 'url')));
    if (!name || !url) return [];
    return [{ name, url, size: num(pick(o, 'size')), mime: str(pick(o, 'mime', 'content_type')) ?? 'application/octet-stream' }];
  });
}

function outputsFromWire(v: unknown): TaskOutput[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    if (!x || typeof x !== 'object') return [];
    const o = x as Wire;
    const id = str(pick(o, 'id'));
    if (!id) return [];
    return [{ kind: str(pick(o, 'kind')) ?? 'asset', id, title: str(pick(o, 'title')) ?? id, url: safeLink(str(pick(o, 'url'))) ?? '' }];
  });
}

function childCountsFromWire(o: Wire): TaskChildCounts {
  const c = pick(o, 'children');
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    const w = c as Wire;
    return {
      total: num(w.total),
      done: num(w.done),
      failed: num(w.failed),
      needsInput: num(pick(w, 'needs_input', 'needsInput')),
    };
  }
  // A run node: children is the array of nodes under it.
  if (Array.isArray(c)) {
    const rows = c.map((x) => taskRowFromWire(x));
    return {
      total: num(pick(o, 'child_count'), rows.length) || rows.length,
      done: rows.filter((r) => r.state === 'done').length,
      failed: rows.filter((r) => r.state === 'failed').length,
      needsInput: rows.filter((r) => r.needsInput).length,
    };
  }
  return { total: num(pick(o, 'child_count', 'childCount')), done: 0, failed: 0, needsInput: 0 };
}

/**
 * A `/v1/tasks` row, a `/v1/runs` node, or an already-camelCase row →
 * {@link TaskRow}. Missing fields get their empty value.
 */
export function taskRowFromWire(raw: unknown, options: { strict?: boolean } = {}): TaskRow {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Wire;
  const id = str(pick(o, 'id', 'task_id', 'taskId')) ?? '';
  const stateWord = pick(o, 'state', 'status');
  const state = taskRowStateFromWire(stateWord, options);
  const question = questionFromWire(pick(o, 'question'), id);
  const children = childCountsFromWire(o);
  const needsInputRaw = pick(o, 'needs_input', 'needsInput');
  const needsInput =
    typeof needsInputRaw === 'boolean' ? needsInputRaw : state === 'needs_input' || !!question || children.needsInput > 0;
  const createdAt = wireTimeToIso(pick(o, 'created_at', 'createdAt')) ?? new Date(0).toISOString();
  const endedAt =
    wireTimeToIso(pick(o, 'ended_at', 'endedAt')) ??
    (isTaskRowStateTerminal(state) ? wireTimeToIso(pick(o, 'updated_at', 'updatedAt')) : null);
  const n = pick(o, 'n');
  return {
    id,
    n: typeof n === 'number' ? n : null,
    title: str(pick(o, 'title')) ?? str(pick(o, 'intent')) ?? '',
    kind: str(pick(o, 'kind')),
    agentId: str(pick(o, 'agent_id', 'agentId')),
    tags: stringArray(pick(o, 'tags')) ?? [],
    state,
    needsInput,
    threadId: str(pick(o, 'thread_id', 'threadId')) ?? '',
    parentTaskId: str(pick(o, 'parent_task_id', 'parentTaskId')),
    children,
    createdAt,
    updatedAt: wireTimeToIso(pick(o, 'updated_at', 'updatedAt')) ?? createdAt,
    endedAt,
    step: str(pick(o, 'step')),
    question,
    result: str(pick(o, 'result')),
    error: str(pick(o, 'error')),
    files: filesFromWire(pick(o, 'files')),
    outputs: outputsFromWire(pick(o, 'outputs')),
    startedBy: startedByFromWire(pick(o, 'started_by', 'startedBy')),
    retryOf: str(pick(o, 'retry_of', 'retryOf')),
    ...(state === 'unknown' ? { rawState: typeof stateWord === 'string' ? stateWord : String(stateWord ?? '') } : {}),
  };
}

/** A task page's `steps[]` → {@link TaskStep}s; entries with no text are dropped. */
export function taskStepsFromWire(v: unknown): TaskStep[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    if (!x || typeof x !== 'object') return [];
    const o = x as Wire;
    const text = str(pick(o, 'text'));
    if (!text) return [];
    return [{ text, at: wireTimeToIso(pick(o, 'at')) ?? new Date(0).toISOString(), state: pick(o, 'state') === 'current' ? 'current' : 'done' }];
  });
}

/** A task page's `questions[]` → {@link TaskQuestion}s. */
export function taskQuestionsFromWire(v: unknown, taskId: string): TaskQuestion[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x) => {
    const q = questionFromWire(x, taskId);
    if (!q) return [];
    const o = x as Wire;
    const answer = o.answer;
    return [{
      ...q,
      status: str(pick(o, 'status')) ?? 'pending',
      answer: answer === undefined ? null : answer,
      answeredAt: wireTimeToIso(pick(o, 'answered_at', 'answeredAt')),
    }];
  });
}

/** `{rows, total, has_more}` (or a bare array) of `GET /v1/tasks?with_total=1` → {@link TaskPage}, strictly. */
export function taskPageFromWire(raw: unknown, offset = 0): TaskPage {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Wire;
  const list = Array.isArray(raw) ? raw : Array.isArray(o.rows) ? o.rows : Array.isArray(o.tasks) ? o.tasks : [];
  const rows = list.map((r) => taskRowFromWire(r, { strict: true }));
  const total = num(o.total, offset + rows.length);
  const hasMore = typeof o.has_more === 'boolean' ? o.has_more : typeof o.hasMore === 'boolean' ? o.hasMore : offset + rows.length < total;
  return { rows, total, hasMore };
}

/** One `GET /v1/task-threads` row → {@link TaskThread}, strictly. */
export function taskThreadFromWire(raw: unknown): TaskThread {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Wire;
  const tasks = Array.isArray(o.tasks) ? o.tasks.map((t) => taskRowFromWire(t, { strict: true })) : [];
  const latestRaw = pick(o, 'latest');
  let latest: TaskThreadLatest | null = null;
  if (latestRaw && typeof latestRaw === 'object') {
    const l = latestRaw as Wire;
    const text = str(pick(l, 'text'));
    if (text !== null) latest = { kind: str(pick(l, 'kind')) ?? 'step', text, at: wireTimeToIso(pick(l, 'at')) ?? new Date(0).toISOString() };
  }
  const questionRaw = pick(o, 'question');
  const qTask = questionRaw && typeof questionRaw === 'object' ? str(pick(questionRaw as Wire, 'task_id', 'taskId')) : null;
  const rollup = taskCountsFromWire(pick(o, 'rollup'));
  const endedAsRaw = pick(o, 'ended_as', 'endedAs');
  const updatedAt = wireTimeToIso(pick(o, 'updated_at', 'updatedAt')) ?? new Date(0).toISOString();
  return {
    threadId: str(pick(o, 'thread_id', 'threadId')) ?? '',
    title: str(pick(o, 'title')),
    agentId: str(pick(o, 'agent_id', 'agentId')),
    tags: stringArray(pick(o, 'tags')) ?? [],
    updatedAt,
    endedAt: wireTimeToIso(pick(o, 'ended_at', 'endedAt')),
    latest,
    rollup: { ...rollup, noReply: rollup.noReply ?? 0, total: rollup.total ?? 0 },
    question: questionFromWire(questionRaw, qTask ?? tasks[tasks.length - 1]?.id),
    tasks,
    endedAs: endedAsRaw === undefined ? null : taskRowStateFromWire(endedAsRaw, { strict: true }),
    cost: o.cost ?? null,
  };
}

/** `{rows, total, has_more}` of `GET /v1/task-threads` → {@link TaskThreadPage}. */
export function taskThreadPageFromWire(raw: unknown, offset = 0): TaskThreadPage {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Wire;
  const rows = (Array.isArray(o.rows) ? o.rows : Array.isArray(raw) ? raw : []).map((r) => taskThreadFromWire(r));
  const total = num(o.total, offset + rows.length);
  const hasMore = typeof o.has_more === 'boolean' ? o.has_more : offset + rows.length < total;
  return { rows, total, hasMore };
}

/**
 * `started_by` as `{kind, id, label?}`, or a string `end_user:<id>` /
 * `member:<id>` (a bare id is taken as a member).
 */
export function startedByFromWire(v: unknown): TaskStartedBy | null {
  if (typeof v === 'string' && v) {
    const m = /^(member|end_user|end-user):(.+)$/.exec(v);
    return m ? { kind: m[1] === 'member' ? 'member' : 'end_user', id: m[2] } : { kind: 'member', id: v };
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Wire;
  const id = str(pick(o, 'id'));
  if (!id) return null;
  const kindRaw = str(pick(o, 'kind'));
  const out: TaskStartedBy = { kind: kindRaw === 'end_user' || kindRaw === 'end-user' ? 'end_user' : 'member', id };
  const label = str(pick(o, 'label', 'name'));
  if (label) out.label = label;
  return out;
}

/** A `/v1/runs/{id}` node's direct children → rows. */
export function childTasksFromRun(raw: unknown): TaskRow[] {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Wire;
  return Array.isArray(o.children) ? o.children.map((c) => taskRowFromWire(c)) : [];
}

export function taskKindFromWire(raw: unknown): TaskKind | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Wire;
  const kind = str(pick(o, 'kind'));
  if (!kind) return null;
  const inputs = pick(o, 'inputs', 'input_schema', 'inputSchema');
  const out: TaskKind = {
    kind,
    title: str(pick(o, 'title', 'name')) ?? kind,
    agentId: str(pick(o, 'agent_id', 'agentId', 'agent')) ?? '',
    access: stringArray(pick(o, 'access')) ?? [],
  };
  const description = str(pick(o, 'description'));
  if (description) out.description = description;
  const tags = stringArray(pick(o, 'tags'));
  if (tags) out.tags = tags;
  if (inputs && typeof inputs === 'object') out.inputs = inputs as TaskInputSchema;
  return out;
}

export function taskCountsFromWire(raw: unknown): TaskCounts {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Wire;
  const src = (o.counts && typeof o.counts === 'object' ? (o.counts as Wire) : o);
  return {
    queued: num(pick(src, 'queued', 'pending')),
    working: num(pick(src, 'working', 'running')),
    needsInput: num(pick(src, 'needs_input', 'needsInput', 'input_required')),
    done: num(pick(src, 'done', 'completed')),
    failed: num(pick(src, 'failed')),
    canceled: num(pick(src, 'canceled', 'cancelled')),
    noReply: num(pick(src, 'no_reply', 'noReply')),
    ...(typeof pick(src, 'total') === 'number' ? { total: num(pick(src, 'total')) } : {}),
  };
}

export function taskEventFromWire(raw: unknown, sseEvent?: string, sseId?: string): TaskEvent | null {
  if (!raw || typeof raw !== 'object') return sseEvent ? { type: sseEvent, ...(sseId ? { id: sseId } : {}) } : null;
  const o = raw as Wire;
  const type = str(pick(o, 'type', 'event')) ?? sseEvent;
  if (!type) return null;
  const inner = (o.data && typeof o.data === 'object' ? (o.data as Wire) : {}) as Wire;
  const ev: TaskEvent = { type, data: o.data ?? raw };
  const id = sseId ?? str(pick(o, 'id'));
  if (id) ev.id = id;
  const taskId = str(pick(o, 'task_id', 'taskId')) ?? str(pick(inner, 'task_id', 'taskId'));
  if (taskId) ev.taskId = taskId;
  const parentTaskId = str(pick(o, 'parent_task_id', 'parentTaskId')) ?? str(pick(inner, 'parent_task_id', 'parentTaskId'));
  if (parentTaskId) ev.parentTaskId = parentTaskId;
  const threadId = str(pick(o, 'thread_id', 'threadId')) ?? str(pick(inner, 'thread_id', 'threadId'));
  if (threadId) ev.threadId = threadId;
  const state = str(pick(o, 'state')) ?? str(pick(inner, 'state'));
  if (state) ev.state = state;
  const callId = str(pick(o, 'call_id', 'callId')) ?? str(pick(inner, 'call_id', 'callId'));
  if (callId) ev.callId = callId;
  return ev;
}

/** `NewTask` → the wire body of `POST /v1/tasks`. */
export function newTaskToWire(task: NewTask): Record<string, unknown> {
  const body: Record<string, unknown> = { inputs: task.inputs ?? {} };
  if (task.kind) body.kind = task.kind;
  if (task.agent) body.agent = task.agent;
  if (task.title) body.title = task.title;
  if (task.tags?.length) body.tags = task.tags;
  if (task.clientRef) body.client_ref = task.clientRef;
  return body;
}

/** `QuestionAnswer` → the wire body of `POST /v1/pending-calls/{id}/answer`. */
export function questionAnswerToWire(answer: QuestionAnswer): Record<string, unknown> {
  if ('approved' in answer) return answer.text ? { approved: answer.approved, text: answer.text } : { approved: answer.approved };
  if ('choice' in answer) return { choice: answer.choice };
  return { text: answer.text };
}
