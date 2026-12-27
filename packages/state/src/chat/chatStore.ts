import { createStore, StoreApi } from 'zustand/vanilla';
import {
  DistriEvent,
  DistriMessage,
  isDistriEvent,
  isTurnAbortEvent,
  Agent,
  ToolCall,
  ToolResult,
  extractToolResultData,
  DistriFnTool,
  isDistriMessage,
  DistriChatMessage,
  PlanStep,
  TurnStartedEvent,
  TurnEndedEvent,
  TurnAbortedEvent,
  TurnState,
  TurnLifecycleEvent,
  RunStartedEvent,
  RunFinishedEvent,
  RunErrorEvent,
  ToolExecutionStartEvent,
  ToolExecutionEndEvent,
  DistriPart,
  PartMetadata,
  ExecutorContextMetadata,
  TextPart,
  TodoChange,
  TodoItem,
  TodosUpdatedEvent,
  createSuccessfulToolResult,
  createFailedToolResult,
  ContextBudget,
  ContextCompactionEvent,
  AgentHandoverEvent,
  RunParkedEvent,
  PendingCall,
  ToolCallClosedError,
  ApiError,
  uuid,
} from '@distri/core';
import { compareCredentialKeys } from '@distri/core';
import { DistriAnyTool, DistriUiToolLike, ToolCallStatus, RenderingMode, ChatSessionSettings, StreamingIndicator } from './types';
import { AttemptFilter, windowInstanceId } from './durable';

// State types
export interface TaskState {
  id: string;          // This is the taskId from AgentEvent
  runId?: string;      // This is the runId from AgentEvent
  planId?: string;     // Associated plan ID (generated locally)
  /**
   * Parent task in the dispatch tree. Set when this task was created via
   * a sub-agent dispatch (run_skill / call_agent fork|in_process|offload).
   * `undefined` for the root task. Populated from `event.parentTaskId` on
   * the first event that mentions this task.
   */
  parentTaskId?: string;
  /**
   * The tool call in the parent task that started this task, when the server
   * says so (`event.parentToolCallId`). UIs nest the task under that call.
   */
  parentToolCallId?: string;
  /** The agent running this task, from the first frame that names it. */
  agentId?: string;
  /**
   * Direct children in the dispatch tree, keyed by taskId. Maintained
   * idempotently: each new child task pushes itself in the first time it
   * appears. Used by selectors that need to walk the tree (collapsed
   * sub-agent cards, scoped cleanup, etc.).
   */
  childTaskIds: string[];
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'canceled';
  startTime?: number;
  endTime?: number;
  toolCalls?: ToolCall[];
  results?: ToolResult[];
  error?: string;
  metadata?: Record<string, unknown>;
  /**
   * Durable runs: set while the task is parked (`run_parked`) waiting on
   * these pending calls. Cleared when the next segment starts.
   */
  parked?: ParkedRun;
}

/** A parked run: what it waits on (pending call ids) and until when. */
export interface ParkedRun {
  taskId: string;
  pending: string[];
  /** RFC 3339 deadline of the wait, when the server gave one. */
  deadline?: string;
}

export interface PlanState {
  id: string;          // Generated locally (plan_${timestamp})
  runId?: string;      // This is the runId from AgentEvent
  taskId?: string;     // This is the taskId from AgentEvent
  steps: PlanStep[];
  status: 'pending' | 'running' | 'completed' | 'failed';
  startTime?: number;
  endTime?: number;
  reasoning?: string;
  thinkingDuration?: number; // Duration in milliseconds for "Thought for X seconds"
}

export interface StepState {
  id: string;
  title: string;
  index: number;
  status: 'running' | 'completed' | 'failed';
  startTime?: number;
  endTime?: number;
}

/**
 * Context handed to a `renderTool` callback so the framework layer can build
 * whatever "component" payload makes sense for it (a React element, an
 * Angular template descriptor, or nothing at all). @distri/state never
 * constructs UI itself — this is the one seam where framework code plugs in.
 */
export interface ToolRenderContext {
  kind: 'ui' | 'confirm' | 'error';
  tool?: DistriAnyTool;
  toolCall?: ToolCall;
  toolCallState?: ToolCallState;
  completeTool?: (result: ToolResult) => void;
  message?: string; // set when kind === 'error'
}

export type RenderToolFn = (ctx: ToolRenderContext) => unknown;

/** Waits between the timed resends of a kept answer (about 8 minutes in all). */
const RESEND_DELAYS_MS = [15_000, 30_000, 60_000, 60_000, 60_000, 120_000, 120_000];

export interface ToolCallState {
  tool_call_id: string;
  /**
   * Task that emitted this tool call. Set from `event.taskId` at insert
   * time. Lets per-task cleanup (run_finished handler) scope itself to
   * the right tool calls instead of wiping every pending entry — which
   * is what was masking sub-agent stuck states (fork-2 db_get pending,
   * fork-1 RunFinished arrives, browser store flips it to completed).
   */
  taskId?: string;
  tool_name: string;
  input: Record<string, unknown>;
  status: ToolCallStatus;
  result?: ToolResult;
  error?: string;
  startTime?: number;
  endTime?: number;
  /**
   * Framework-owned render payload produced by the `renderTool` callback
   * passed to `createChatStore`. Opaque here by design — e.g. a React
   * element in @distri/react, or left `undefined` when no callback is
   * supplied (function tools still auto-execute/confirm via data either
   * way; only UI-type tool calls lose their visual, not their behavior).
   */
  component?: unknown;
  isExternal?: boolean; // Flag to distinguish external tool calls
  isLiveStream?: boolean; // Flag to distinguish live streaming vs historical tool calls
  resultSent?: boolean; // Flag to track if result was already sent to agent
  /**
   * Durable runs: why this client is not (or no longer) the one answering.
   * `expired` — the call's deadline passed; the agent got a timed-out result
   * and refused this one (409). `running_elsewhere` — another window holds
   * the claim and runs the tool.
   */
  remoteStatus?: 'expired' | 'running_elsewhere';
  /**
   * Durable runs: answered here, but sending the answer failed after every
   * retry (e.g. the API was restarting). The answer is kept and sent again
   * on the next reconnect or recover; the call is not marked failed.
   */
  undelivered?: boolean;
}

/** A user message queued while an agent turn is actively working. */
export interface QueuedMessage {
  id: string;
  idempotencyKey: string;
  content: string | DistriPart[];
  /** Human-readable preview text for UI chips/trays. */
  displayText: string;
  options?: {
    partsMetadata?: Record<number, PartMetadata>;
    metadata?: Partial<ExecutorContextMetadata>;
    idempotencyKey?: string;
  };
  enqueuedAt: number;
}

/** Deterministic content key used to deduplicate identical active/queued messages. */
export function normalizeQueuedContent(content: string | DistriPart[]): string {
  if (typeof content === 'string') return content.trim();
  return JSON.stringify(
    content.map((p) =>
      p.part_type === 'text' ? { part_type: 'text', data: p.data.trim() } : p,
    ),
  );
}

/** Short preview string for a queued message payload. */
export function queuedMessagePreview(content: string | DistriPart[]): string {
  if (typeof content === 'string') return content.trim();
  const texts = content
    .filter((p): p is TextPart => p.part_type === 'text')
    .map((p) => p.data.trim())
    .filter(Boolean);
  if (texts.length > 0) return texts.join(' ');
  const nonText = content.map((p) => `[${p.part_type}]`).join(' ');
  return nonText || 'Queued message';
}

/**
 * Append a message in FIFO order unless an identical active or queued message
 * already exists (by `idempotencyKey` or normalized content).
 */
export function enqueueUniqueMessage(
  queue: QueuedMessage[],
  incoming: QueuedMessage,
  activeContentKey?: string,
): { queue: QueuedMessage[]; added: boolean } {
  const incomingKey = normalizeQueuedContent(incoming.content);
  if (activeContentKey && activeContentKey === incomingKey) {
    return { queue, added: false };
  }
  const duplicate = queue.some(
    (item) =>
      item.idempotencyKey === incoming.idempotencyKey ||
      normalizeQueuedContent(item.content) === incomingKey,
  );
  if (duplicate) {
    return { queue, added: false };
  }
  return { queue: [...queue, incoming], added: true };
}

/**
 * Promote a redirect message to the head of the queue, removing any existing
 * duplicate copy first.
 */
export function promoteRedirectMessage(
  queue: QueuedMessage[],
  redirect: QueuedMessage,
): QueuedMessage[] {
  const redirectKey = normalizeQueuedContent(redirect.content);
  const filtered = queue.filter(
    (item) =>
      item.id !== redirect.id &&
      item.idempotencyKey !== redirect.idempotencyKey &&
      normalizeQueuedContent(item.content) !== redirectKey,
  );
  return [redirect, ...filtered];
}

export interface ChatState {
  // Processing state
  isStreaming: boolean;
  isLoading: boolean;
  /** First-class turn lifecycle state: `'idle' | 'working' | 'interrupting'`. */
  turnState: TurnState;
  /** Active turn identifier (matches `turn_id` / root `taskId` when working). */
  activeTurnId?: string;
  /** Most recent turn lifecycle transition for reactive hook subscribers. */
  lastTurnEvent?: TurnLifecycleEvent;
  /** FIFO queue of deduplicated messages waiting for the current turn to settle. */
  queuedMessages: QueuedMessage[];
  error: Error | null;
  debug: boolean; // Debug flag for enhanced logging

  // Verbosity mode for tool display
  verbose: boolean;
  audioEnabled: boolean;
  rendering: RenderingMode;

  // Task/Plan/Step state
  tasks: Map<string, TaskState>;
  plans: Map<string, PlanState>;
  steps: Map<string, StepState>;
  toolCalls: Map<string, ToolCallState>;
  currentRunId?: string;    // From AgentEvent runId
  currentTaskId?: string;   // From A2A status-update taskId - this is what we send back
  currentPlanId?: string;   // Generated locally
  currentAgentId?: string;  // Current executing agent (changes on handover)
  /**
   * **Live** messages only — optimistic user messages from `sendMessage`
   * and assistant messages/events arriving on the current stream. The
   * thread's *persisted* history is NOT loaded here; the server already
   * loads it from its own DB when building the planner's context (see
   * `distri/server/distri-core/src/agent/context.rs::collect_top_level_message_history`),
   * and the client just renders it alongside this live buffer
   * (`useChat` returns `[...initialMessages, ...messages]`). Keeping the
   * two streams separate is what prevents a returning history fetch from
   * clobbering an in-flight optimistic user message.
   */
  messages: DistriChatMessage[];

  // Streaming indicator state
  streamingIndicator: StreamingIndicator | undefined;
  currentThought?: string;  // Current thought content from agent_response blocks

  // Tool execution state
  agent?: Agent;

  externalTools?: DistriAnyTool[];
  wrapOptions?: { autoExecute?: boolean };

  // Browser session state (the live view's iframe URL)
  browserSessionId?: string;
  browserViewerUrl?: string;
  browserStreamUrl?: string;

  // Todos state
  todos: TodoItem[];
  /**
   * Per-call diff from the latest `write_todos` invocation. Lets the
   * UI surface "Just changed: X" without re-rendering the whole list.
   * Reset to `[]` whenever todos are cleared.
   */
  lastTodoChanges: TodoChange[];

  /** Latest ROOT-task `ContextBudget` from a `context_budget_update` event. */
  contextBudget?: ContextBudget;
  /** Latest budget PER TASK (root + forked children), keyed by taskId. Lets
   *  SubTaskCards show each child's context dial; child updates must not
   *  clobber the root's composer chip. */
  contextBudgets: Map<string, ContextBudget>;
  /** Whether the latest budget update crossed the warning threshold (≥80%). */
  contextWarning?: boolean;
  /** Whether the latest budget update crossed the critical threshold (≥90%). */
  contextCritical?: boolean;
  /**
   * Compaction events received this session, in arrival order. Capped at
   * 50 entries to bound memory on long-lived chats. Used by
   * `<ContextIndicator />` to show "Compacted N times" and surface a recent
   * before/after slot in the breakdown popover.
   */
  compactionEvents: CompactionLogEntry[];
  /**
   * Set while a `compaction_requested` event is in flight; cleared by the
   * matching `context_compaction` arrival or by `useChat().compact()`'s
   * failure handler. Drives the 'Compacting…' UI in `<ContextUsagePanel />`.
   */
  isCompacting?: boolean;

  /**
   * Durable runs: the server parks waiting runs and keeps them (capability
   * `durable_runs`). Set by the controller from the agent card / response
   * header; decides how tool results are delivered and whether pending
   * calls are fetched.
   */
  durableRuns: boolean;
  /** This chat instance's id, sent when claiming a pending call. */
  instanceId: string;
  /** The root run currently parked waiting on the person/client, if any. */
  parkedRun?: ParkedRun;
}

export interface CompactionLogEntry {
  ts: number;
  before: number;
  after: number;
  tier: ContextCompactionEvent['tier'];
  source: 'auto' | 'manual';
}

type ChatStateTool = DistriAnyTool & {
  executionType: 'backend' | 'external';
}

export interface ChatStateStore extends ChatState {
  // State actions
  setStreaming: (isStreaming: boolean) => void;
  setLoading: (isLoading: boolean) => void;
  setTurnState: (turnState: TurnState, activeTurnId?: string) => void;
  setLastTurnEvent: (event: TurnLifecycleEvent | undefined) => void;
  enqueueMessage: (item: QueuedMessage, activeContentKey?: string) => boolean;
  promoteQueuedMessage: (item: QueuedMessage) => void;
  dequeueMessage: () => QueuedMessage | undefined;
  removeQueuedMessage: (id: string) => void;
  clearQueue: () => void;
  setError: (error: Error | null) => void;
  setDebug: (debug: boolean) => void;
  setVerbose: (verbose: boolean) => void;
  setSessionSettings: (settings: Partial<ChatSessionSettings>) => void;

  // Streaming indicator actions
  setStreamingIndicator: (indicator: StreamingIndicator | undefined) => void;
  setCurrentThought: (thought: string | undefined) => void;
  setBrowserSession: (sessionId: string, viewerUrl?: string, streamUrl?: string) => void;
  clearBrowserSession: () => void;

  // Todos actions
  setTodos: (todos: TodoItem[]) => void;
  /** Replace `lastTodoChanges` with the diff from the latest call. */
  setLastTodoChanges: (changes: TodoChange[]) => void;

  // State actions
  addMessage: (message: DistriChatMessage) => void;
  processMessage: (message: DistriChatMessage, isFromStream?: boolean) => void;
  clearAllStates: () => void;
  /** Stop the claims still retrying (a 429, the network): the chat unmounts or starts afresh. */
  abortPendingClaims: () => void;
  clearTask: (taskId: string) => void;
  getToolByName: (toolName: string) => ChatStateTool | undefined;
  completeRunningSteps: () => void;
  resetStreamingStates: () => void;

  // Tool call management
  initToolCall: (toolCall: ToolCall, timestamp?: number, isFromStream?: boolean, taskId?: string) => void;
  updateToolCallStatus: (toolCallId: string, status: Partial<ToolCallState>) => void;
  getToolCallById: (toolCallId: string) => ToolCallState | null;
  /**
   * Seed tool call states from persisted history (`tool_call` parts and the
   * `tool_result` parts that answer them), so a reloaded thread draws its
   * steps with their outcome. Never touches a call the store already knows.
   */
  hydrateToolCalls: (messages: DistriChatMessage[]) => void;
  getPendingToolCalls: () => ToolCallState[];
  getCompletedToolCalls: () => ToolCallState[];
  completeTool: (toolCall: ToolCall, result: ToolResult) => Promise<void>;
  /** Registered by useChat: deliver a tool result as a NEW `role:'tool'`
   *  message (resuming the run). Used when a human-in-the-loop checkpoint tool
   *  is answered AFTER its pending call timed out (the agent's turn already
   *  ended, `isStreaming` false) — `/complete-tool` would fail, so instead we
   *  send the answer as a fresh tool message and the backend resumes. When the
   *  call is still pending (`isStreaming` true) we complete it in place so the
   *  answer lands in the SAME turn. */
  resumeWithToolResult?: (parts: DistriPart[]) => Promise<void>;
  setResumeWithToolResult: (fn: ((parts: DistriPart[]) => Promise<void>) | undefined) => void;
  /**
   * Durable runs: called after an answer reached the server (`complete-tool`).
   * The ChatController sets it to follow the resumed run when no stream is open.
   */
  onToolDelivered?: (taskId: string | undefined, toolCallId: string) => void;
  setOnToolDelivered: (fn: ((taskId: string | undefined, toolCallId: string) => void) | undefined) => void;
  /** Durable runs: send again every answer kept as `undelivered`. */
  resendUndelivered: () => Promise<void>;
  /**
   * The client now sends as `identity` (`credentialKey()`): kept answers of
   * anyone else stop being resent and show as not delivered. A sign-out (no
   * identity) keeps them; the same person signing back in sends them.
   */
  dropResendsOfOthers: (identity: string) => void;
  /** Durable runs: set whether the server parks runs (see `durableRuns`). */
  setDurableRuns: (durable: boolean) => void;
  /** `durableRuns`: the agent card declares the durable-runs extension. */
  isDurable: () => boolean;
  /**
   * Durable runs: run pending client-tool calls this client has a tool for.
   * Each call is claimed first and runs at most once per store (deduped by
   * tool_call_id across history replay, the pending list and the live stream).
   */
  runPendingCalls: (calls: PendingCall[]) => Promise<void>;
  /** Durable runs: list a thread's or task's pending calls and run them. */
  syncPendingCalls: (target: { threadId: string } | { taskId: string }) => Promise<PendingCall[]>;
  executeTool: (toolCall: ToolCall, distriTool: DistriAnyTool) => void;
  hasPendingToolCalls: () => boolean;
  failAllPendingToolCalls: (errorMessage: string) => void;
  clearToolResults: () => void;
  getExternalToolResponses: () => ToolResult[];

  // Getters
  getCurrentTask: () => TaskState | null;
  getCurrentPlan: () => PlanState | null;
  getCurrentTasks: () => TaskState[];
  getTaskById: (taskId: string) => TaskState | null;
  /**
   * Walk the dispatch tree rooted at `rootId` (depth-first, parent before
   * children). Returns the root + all descendants in encounter order.
   * Used by sub-agent renderers and any state-snapshot view.
   */
  getTaskTree: (rootId: string) => TaskState[];
  getToolCallsByTaskId: (taskId: string) => ToolCallState[];
  getPlanById: (planId: string) => PlanState | null;

  // Updates
  updateTask: (taskId: string, updates: Partial<TaskState>) => void;
  /**
   * Rebuild the parent↔child task tree from persisted history (messages carry
   * taskId/parentTaskId). History is render-only — without this, a reloaded
   * thread has an empty tasks map: no SubTaskCards, and every fork's messages
   * flatten inline. Never overwrites live task entries.
   */
  hydrateTaskTree: (links: Array<{ taskId: string; parentTaskId?: string }>) => void;
  updatePlan: (planId: string, updates: Partial<PlanState>) => void;
  updateStep: (stepId: string, updates: Partial<StepState>) => void;
  // Setup
  setAgent: (agent: Agent) => void;
  setExternalTools: (tools: DistriAnyTool[]) => void;
  setWrapOptions: (options: { autoExecute?: boolean }) => void;

  // Main task management
}

/**
 * The vanilla store instance type. Each `<Chat>` / `useChat` owns its own
 * instance (see `createChatStore`), so conversation state never leaks across
 * threads, remounts, or sibling chats.
 */
export type ChatStore = StoreApi<ChatStateStore>;

export interface CreateChatStoreOptions {
  /**
   * Builds the framework-specific `component` payload for a tool call.
   * Called for UI-type tools, confirm-required function tools, and error
   * fallbacks. Omit it (e.g. in a headless/no-UI consumer) and tool calls
   * simply have no `component` — auto-executing function tools are
   * unaffected either way, since they never render one.
   */
  renderTool?: RenderToolFn;
}

/**
 * Factory for a fresh, isolated chat-state store. State (messages, streaming
 * flags, tasks, todos, browser session, …) lives for exactly as long as the
 * owning chat instance — construct a new store per conversation instead of
 * reusing/clearing a shared one.
 */
/**
 * Durable runs: client tool calls started by any chat store in this page (JS
 * realm). A reload starts empty; see `claimAndRun`.
 */
const startedInThisPage = new Set<string>();

/** Tests: forget the calls started in this page (a fresh page load). */
export function resetStartedInThisPage(): void {
  startedInThisPage.clear();
}

/**
 * Adds a `tool_calls` event to the transcript, deduped by call id: the same
 * call arriving again (a resubscribe replay, a poll, another tab's run) is one
 * step, kept as its newest copy. An event that repeats an earlier one replaces
 * it where it stands; calls an earlier event also carried are taken out of it
 * (an event left with none goes) and the new event is appended.
 */
export function mergeToolCallsEvent(messages: DistriChatMessage[], event: DistriEvent): DistriChatMessage[] {
  const incoming = (event as Extract<DistriEvent, { type: 'tool_calls' }>).data?.tool_calls ?? [];
  const ids = new Set(incoming.map((c) => c.tool_call_id).filter(Boolean));
  if (ids.size === 0) return [...messages, event];
  const isToolCalls = (m: DistriChatMessage): m is Extract<DistriEvent, { type: 'tool_calls' }> =>
    isDistriEvent(m) && (m as DistriEvent).type === 'tool_calls';
  const sameSet = (calls: ToolCall[]) => calls.length === ids.size && calls.every((c) => ids.has(c.tool_call_id));
  const at = messages.findIndex((m) => isToolCalls(m) && sameSet(m.data?.tool_calls ?? []));
  let replaced = false;
  const out: DistriChatMessage[] = [];
  messages.forEach((m, i) => {
    if (!isToolCalls(m)) {
      out.push(m);
      return;
    }
    if (i === at) {
      out.push(event);
      replaced = true;
      return;
    }
    const calls = m.data?.tool_calls ?? [];
    const kept = calls.filter((c) => !ids.has(c.tool_call_id));
    if (kept.length === calls.length) out.push(m);
    else if (kept.length > 0) out.push({ ...m, data: { ...m.data, tool_calls: kept } } as DistriChatMessage);
  });
  if (!replaced) out.push(event);
  return out;
}

export function createChatStore(options: CreateChatStoreOptions = {}): ChatStore {
  const { renderTool } = options;

  // Per-instance dedup guard: prevents duplicate completion posts when a
  // framework's dev-mode double-invokes handlers (e.g. React StrictMode).
  // Scoped to this store so two chats can't suppress each other's tool
  // completions.
  const completingToolCallIds = new Set<string>();
  /**
   * Durable runs: kept answers are also resent on a timer, so one is sent
   * even when no stream reconnects (the follow gave up during a long API
   * outage). Bounded: after the last wait the call shows an error, and the
   * answer is still sent on the next reconnect or recover.
   */
  const resends = new Map<string, { round: number; timer?: ReturnType<typeof setTimeout> }>();
  const stopResend = (id: string) => {
    const r = resends.get(id);
    if (r?.timer) clearTimeout(r.timer);
    resends.delete(id);
    forgetOwner(id);
  };
  /**
   * Whom each answer belongs to: the client's `credentialKey()` when its tool
   * started RUNNING (after a successful claim, or just before running where
   * there is no claim). Set again on every run; forgotten when a start is
   * undone. Every send passes it as `asIdentity`, so an answer goes only as
   * that person and workspace, never as someone who signed in since. No
   * identity is ever adopted.
   */
  const answerAs = new Map<string, string>();
  const NOT_DELIVERED_OTHER = 'Not delivered: someone else signed in before this answer could be sent';
  type IdentityClient = { credentialKey?: () => string; managesTokens?: () => boolean };
  const clientOf = (agent: unknown) => (agent as { client?: IdentityClient } | undefined)?.client;
  const namesSomeone = (key: string) => key.slice(key.indexOf('#') + 1) !== '';
  /** A client that may get a token later (a missing `managesTokens` counts as one: the safe side). */
  const mayChangeIdentity = (client: IdentityClient | undefined) => client?.managesTokens?.() ?? true;
  function forgetOwner(id: string) {
    answerAs.delete(id);
  }
  /** Binds a call's answer to whom the client sends as now: called as its tool starts running. */
  const recordOwner = (agent: unknown, id: string) => {
    const key = clientOf(agent)?.credentialKey?.();
    if (key === undefined) answerAs.delete(id); // a client that announces no identity: nothing to bind
    else answerAs.set(id, key);
  };
  /**
   * Whom to send an answer as now: `{asIdentity}` (its owner), `{}` (a client
   * with no notion of identity), or `null`: it has no one it may be sent as.
   *
   * - Owner names someone: sent only as them.
   * - Owner is nobody (`ws#`): a client with no tokens to manage (no auth) sends
   *   as nobody, which never changes; a token-managing client could not have
   *   claimed it signed out, so it is not sent.
   * - No owner (a direct `completeTool` this chat never ran): bound at this
   *   first send if it names someone, under the same rules otherwise.
   */
  const ownerForSend = (agent: unknown, id: string): { asIdentity?: string } | null => {
    const client = clientOf(agent);
    let owner = answerAs.get(id);
    if (owner === undefined) {
      const key = client?.credentialKey?.();
      if (key === undefined) return {};
      answerAs.set(id, key);
      owner = key;
    }
    if (namesSomeone(owner)) return { asIdentity: owner };
    return mayChangeIdentity(client) ? null : { asIdentity: owner };
  };

  // Durable runs: tool calls this store has started (claimed and run). A
  // client tool runs at most once here, whichever path brought it — the live
  // stream, a resubscribe replay, or the pending-calls list.
  const startedToolCallIds = new Set<string>();
  // Drops events of a superseded segment attempt (crash re-run).
  const attemptFilter = new AttemptFilter();

  /** Aborted when the chat unmounts or clears: claims still retrying stop. */
  let claimsAbort = new AbortController();

  // Claim a client tool call, then run it once.
  const claimAndRun = async (get: () => ChatStateStore, toolCall: ToolCall, tool: DistriAnyTool): Promise<void> => {
    const id = toolCall.tool_call_id;
    if (startedToolCallIds.has(id)) return;
    const agent = get().agent;
    const durable = get().isDurable() && !!agent && typeof agent.claimPendingCall === 'function';
    // The claim's instance id is the tab's (a reload takes its own claim
    // back), so two chats in one tab would both win it: the first to start
    // the call in this page runs it, the other shows it running elsewhere.
    if (durable && startedInThisPage.has(id)) {
      get().updateToolCallStatus(id, { status: 'running', remoteStatus: 'running_elsewhere' });
      return;
    }
    startedToolCallIds.add(id);
    if (durable) startedInThisPage.add(id);
    if (durable && agent) {
      const signal = claimsAbort.signal;
      try {
        const claim = await agent.claimPendingCall(id, get().instanceId, { signal });
        if (signal.aborted) return;
        if (!claim.claimed) {
          // Another window runs it. Forget it here so a later sync can take
          // over if that window goes away (its claim lease runs out).
          forgetOwner(id);
          startedToolCallIds.delete(id);
          startedInThisPage.delete(id);
          get().updateToolCallStatus(id, { status: 'running', remoteStatus: 'running_elsewhere' });
          scheduleTakeOver(get, toolCall, tool, claim.until);
          return;
        }
      } catch (err) {
        // The chat unmounted or cleared while the claim was retrying: nothing more here.
        if (signal.aborted) {
          forgetOwner(id);
          startedToolCallIds.delete(id);
          startedInThisPage.delete(id);
          return;
        }
        // A server with durable runs but no claim route (404) cannot
        // arbitrate; run it. Anything else: do not risk a double run.
        if (!(err instanceof ApiError && err.statusCode === 404)) {
          forgetOwner(id);
          startedToolCallIds.delete(id);
          startedInThisPage.delete(id);
          get().updateToolCallStatus(id, {
            status: 'error',
            error: `Could not claim tool call: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
      }
    }
    // While the claim was in flight the server's `tool_execution_start` for
    // this call may have marked it `running`, which executeTool reads as "the
    // handler already started" and skips. The claim says this client runs
    // it: put it back to pending. A call that settled meanwhile is left alone.
    const status = get().toolCalls.get(id)?.status;
    if (status === 'completed' || status === 'error') return;
    get().updateToolCallStatus(id, { isLiveStream: true, remoteStatus: undefined, status: 'pending' });
    get().executeTool(toolCall, tool);
  };

  // When another window's claim lease ends, claim again: if that window went
  // away (closed, crashed) the call is still pending and this one takes it
  // over; otherwise the claim is refused again (held, or the call is closed)
  // and nothing runs here.
  const takeOverTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const scheduleTakeOver = (get: () => ChatStateStore, toolCall: ToolCall, tool: DistriAnyTool, until?: string) => {
    const id = toolCall.tool_call_id;
    const at = until ? Date.parse(until) : NaN;
    if (!Number.isFinite(at) || takeOverTimers.has(id)) return;
    const delay = Math.min(Math.max(at - Date.now(), 0) + 1000, 10 * 60_000);
    takeOverTimers.set(id, setTimeout(() => {
      takeOverTimers.delete(id);
      const current = get().toolCalls.get(id);
      if (current?.remoteStatus !== 'running_elsewhere' || current.status !== 'running') return;
      void claimAndRun(get, toolCall, tool);
    }, delay));
  };

  const isClosedCallError = (err: unknown): err is ToolCallClosedError =>
    err instanceof ToolCallClosedError || (err as { name?: string } | null)?.name === 'ToolCallClosedError';

  /**
   * A send that may succeed later: the network failed (`COMPLETE_TOOL_ERROR`),
   * the server answered 5xx, or it still rate limited us (429) after the
   * client's own retries (about 5 minutes). Any other error (a 4xx) will not.
   */
  const isTransientSendError = (err: unknown): boolean => {
    const e = err as { code?: string; statusCode?: number } | null;
    // NO_TOKEN: signed out or the refresh failed; nothing was sent, and it goes after sign-in.
    return e?.code === 'COMPLETE_TOOL_ERROR' || e?.code === 'NO_TOKEN' || (typeof e?.statusCode === 'number' && (e.statusCode >= 500 || e.statusCode === 429));
  };

  return createStore<ChatStateStore>((set, get) => ({
  isStreaming: false,
  isLoading: false,
  turnState: 'idle' as TurnState,
  activeTurnId: undefined,
  lastTurnEvent: undefined,
  queuedMessages: [],
  error: null,
  debug: false,
  verbose: false,
  audioEnabled: false,
  rendering: 'minimal' as RenderingMode,
  tasks: new Map(),
  plans: new Map(),
  steps: new Map(),
  toolCalls: new Map(),
  currentRunId: undefined,
  currentTaskId: undefined,
  currentPlanId: undefined,
  streamingIndicator: undefined,
  currentThought: undefined,
  messages: [],
  contextBudgets: new Map(),
  browserSessionId: undefined,
  browserViewerUrl: undefined,
  browserStreamUrl: undefined,
  todos: [],
  lastTodoChanges: [],
  contextBudget: undefined,
  contextWarning: false,
  contextCritical: false,
  compactionEvents: [],
  isCompacting: false,
  durableRuns: false,
  instanceId: windowInstanceId(uuid),
  parkedRun: undefined,
  tools: {
    tools: [],
    agent_tools: new Map(),
  },

  // State actions
  setStreaming: (isStreaming: boolean) => {
    set({ isStreaming });
  },
  setLoading: (isLoading: boolean) => {
    set({ isLoading });
  },
  setTurnState: (turnState: TurnState, activeTurnId?: string) => {
    set((state) => ({
      turnState,
      activeTurnId: turnState === 'idle' ? undefined : (activeTurnId ?? state.activeTurnId),
    }));
  },
  setLastTurnEvent: (lastTurnEvent: TurnLifecycleEvent | undefined) => {
    set({ lastTurnEvent });
  },
  enqueueMessage: (item: QueuedMessage, activeContentKey?: string) => {
    const result = enqueueUniqueMessage(get().queuedMessages, item, activeContentKey);
    if (result.added) {
      set({ queuedMessages: result.queue });
    }
    return result.added;
  },
  promoteQueuedMessage: (item: QueuedMessage) => {
    set((state) => ({
      queuedMessages: promoteRedirectMessage(state.queuedMessages, item),
    }));
  },
  dequeueMessage: () => {
    const current = get().queuedMessages;
    if (current.length === 0) return undefined;
    const [head, ...rest] = current;
    set({ queuedMessages: rest });
    return head;
  },
  removeQueuedMessage: (id: string) => {
    set((state) => ({
      queuedMessages: state.queuedMessages.filter((item) => item.id !== id),
    }));
  },
  clearQueue: () => {
    set({ queuedMessages: [] });
  },
  setError: (error: Error | null) => {
    set({ error });
  },
  setDebug: (debug: boolean) => {
    set({ debug });
  },
  setVerbose: (verbose: boolean) => {
    set({ verbose });
  },

  setSessionSettings: (settings) =>
    set((state) => {
      const updates: Partial<typeof state> = {};
      if (settings.verbose !== undefined) {
        updates.verbose = settings.verbose;
        updates.rendering = settings.verbose ? 'rich' : 'minimal';
      }
      if (settings.rendering !== undefined) {
        updates.rendering = settings.rendering;
      }
      if (settings.audioEnabled !== undefined) {
        updates.audioEnabled = settings.audioEnabled;
      }
      return updates;
    }),

  setStreamingIndicator: (indicator: StreamingIndicator | undefined) => {
    set({ streamingIndicator: indicator });
  },

  setCurrentThought: (thought: string | undefined) => {
    set({ currentThought: thought });
  },

  setBrowserSession: (sessionId: string, viewerUrl?: string, streamUrl?: string) => {
    set({
      browserSessionId: sessionId,
      browserViewerUrl: viewerUrl,
      browserStreamUrl: streamUrl,
    });
  },

  clearBrowserSession: () => {
    set({
      browserSessionId: undefined,
      browserViewerUrl: undefined,
      browserStreamUrl: undefined,
    });
  },

  setTodos: (todos: TodoItem[]) => {
    set({ todos });
  },

  setLastTodoChanges: (changes: TodoChange[]) => {
    set({ lastTodoChanges: changes });
  },

  getToolByName: (toolName: string): ChatStateTool | undefined => {
    const state = get();
    const externalTool = state.externalTools?.find(t => t.name === toolName);
    if (externalTool) {
      return { ...externalTool, executionType: 'external' };
    }

    return undefined;
  },

  addMessage: (message: DistriChatMessage) => {
    set((state: ChatState) => {
      if (isDistriEvent(message)) {
        const event = message as DistriEvent;

        if (event.type === 'browser_session_started') {
          return {
            ...state,
            browserSessionId: event.data.session_id,
            browserViewerUrl: event.data.viewer_url,
            browserStreamUrl: event.data.stream_url,
          };
        }

        if (event.type === 'text_message_start') {
          // Create a new message with the specified ID and role
          const messageId = event.data.message_id;
          const stepId = event.data.step_id;
          const role = event.data.role;

          const newDistriMessage: DistriMessage = {
            id: messageId,
            role,
            parts: [{ part_type: 'text', data: '' }],
            created_at: new Date().getTime(),
            step_id: stepId,
            metadata: (event.data as { metadata?: Record<string, unknown> }).metadata,
            // Route by the envelope's task: without this, a sub-task's streamed
            // text was unstamped — SubTaskCard (filters m.taskId === task.id)
            // showed an empty card and the text leaked into the flat column.
            taskId: (event as { taskId?: string }).taskId,
            parentTaskId: (event as { parentTaskId?: string }).parentTaskId,
          };

          // Create new messages array with the new message
          const messages = [...state.messages, newDistriMessage];

          // Update existing step to show it's now generating text (if step exists)
          if (stepId) {
            const existingStep = get().steps.get(stepId);
            if (existingStep) {
              get().updateStep(stepId, {
                // Keep the original title from step_started, just ensure it's running
                status: 'running',
              });
            }
          }

          return { ...state, messages };

        } else if (event.type === 'text_message_content') {
          // Find existing message and append delta to text part
          const messageId = event.data.message_id;
          const delta = event.data.delta;

          // Silent processing - no logs for content streaming

          const existingIndex = state.messages.findIndex(
            m => isDistriMessage(m) && (m as DistriMessage).id === messageId
          );

          if (existingIndex >= 0) {
            const existingMessage = state.messages[existingIndex] as DistriMessage;
            const textPartIndex = existingMessage.parts.findIndex(p => p.part_type === 'text');

            let updatedParts: DistriPart[];
            if (textPartIndex >= 0) {
              // Append delta to existing text part
              const existingTextPart = existingMessage.parts[textPartIndex] as TextPart;
              updatedParts = existingMessage.parts.map((part, idx) =>
                idx === textPartIndex
                  ? { part_type: 'text' as const, data: existingTextPart.data + delta }
                  : part
              );
            } else {
              // No existing text part, create one
              updatedParts = [...existingMessage.parts, { part_type: 'text' as const, data: delta }];
            }

            const updatedMessage = {
              ...existingMessage,
              parts: updatedParts
            };
            // Create new messages array with only the updated message replaced
            const messages = state.messages.map((msg, idx) =>
              idx === existingIndex ? updatedMessage : msg
            );

            return { ...state, messages };

          } else {
            // Only log errors for streaming issues
            // For DistriMessage or DistriArtifact, just add directly
            console.log('🔧 text message content sent without existing message. This should not happen.', message);
            return state;
          }

        } else if (event.type === 'text_message_end') {
          // Message is complete, mark step as completed if stepId provided and step exists
          const stepId = event.data.step_id;

          if (stepId) {
            const existingStep = get().steps.get(stepId);
            if (existingStep) {
              get().updateStep(stepId, {
                status: 'completed',
                endTime: Date.now(),
              });
            }
          }

          // Clear current thought when message is complete
          get().setCurrentThought(undefined);

          return state; // No message array change needed

        } else {
          // Don't add state-only events to messages (they only update store state)
          const stateOnlyEvents = [
            'run_started', 'run_finished',
            'plan_started', 'plan_finished',
            'step_started', 'step_completed',
            'tool_results'
          ];

          if (event.type === 'tool_calls') {
            return { ...state, messages: mergeToolCallsEvent(state.messages, event) };
          }
          if (!stateOnlyEvents.includes(event.type)) {
            // For other event types, just append
            const messages = [...state.messages, message];
            return { ...state, messages };
          }
          return state; // No change needed for state-only events
        }
      } else {
        // A message whose id is already in the transcript is the same message
        // arriving again — e.g. the final answer (`metadata.is_final`, an id
        // derived from the task) delivered by the live trailing frame and again
        // by history. Merge it in place so live and reload converge by id
        // instead of rendering the answer twice.
        if (isDistriMessage(message) && message.id) {
          const incoming = message as DistriMessage;
          const existingIndex = state.messages.findIndex(
            m => isDistriMessage(m) && (m as DistriMessage).id === incoming.id
          );
          if (existingIndex >= 0) {
            const existing = state.messages[existingIndex] as DistriMessage;
            const merged: DistriMessage = {
              ...existing,
              ...incoming,
              parts: incoming.parts.length > 0 ? incoming.parts : existing.parts,
              created_at: incoming.created_at ?? existing.created_at,
              step_id: incoming.step_id ?? existing.step_id,
              is_final: incoming.is_final ?? existing.is_final,
              metadata: existing.metadata || incoming.metadata
                ? { ...existing.metadata, ...incoming.metadata }
                : undefined,
              taskId: incoming.taskId ?? existing.taskId,
              parentTaskId: incoming.parentTaskId ?? existing.parentTaskId,
            };
            const messages = state.messages.map((msg, idx) => (idx === existingIndex ? merged : msg));
            return { ...state, messages };
          }
        }
        const messages = [...state.messages, message];
        return { ...state, messages };
      }
    });
  },

  // State actions
  processMessage: (message: DistriChatMessage, isFromStream: boolean = false) => {
    const arrivedAt = Date.now(); // Fallback for frames without a server time
    // The server ended a stream (idle limit): about the transport, not the run.
    if (isDistriEvent(message) && (message as DistriEvent).type === 'stream_closed') return;
    const isDebugEnabled = get().debug;

    if (isDebugEnabled) {
      console.log("🔧 Processing message:");
      console.log(message);
    }

    // Durable runs: a crashed segment is re-run with a higher `attempt`.
    // Drop events of the superseded attempt, and discard what it drew.
    if (isDistriEvent(message)) {
      const verdict = attemptFilter.check(message as DistriEvent);
      if (verdict.drop) return;
      if (verdict.superseded) {
        const { taskId: staleTask, stepId: staleStep } = verdict.superseded;
        set((state) => ({
          messages: state.messages.filter((m) => !(
            isDistriMessage(m) &&
            (m as DistriMessage).step_id === staleStep &&
            (!staleTask || !(m as DistriMessage).taskId || (m as DistriMessage).taskId === staleTask)
          )),
        }));
      }
    }

    get().addMessage(message);

    if (isDistriEvent(message)) {
      const event = message as DistriEvent;
      // The server's time for the frame, else arrival. A burst of frames that
      // arrive together would otherwise make a 6 s helper read 0.1 s.
      const timestamp = event.timestamp ?? arrivedAt;
      if (isDebugEnabled && message.type !== 'text_message_content') {
        console.log('🏪 EVENT:', message);
      }

      // Maintain the parent ↔ child task tree on EVERY event that names a
      // task. Each AgentEvent envelope carries `taskId` and `parentTaskId`
      // (sub-agents include a parent; root tasks don't). The reducer is
      // idempotent — replays and live deliveries both converge to the
      // same shape.
      const eventTaskId = event.taskId;
      const eventParentTaskId = event.parentTaskId;
      const eventParentToolCallId = event.parentToolCallId;
      const eventAgentId = event.agentId;
      const eventTitle = event.title;
      if (eventTaskId) {
        const existingTask = get().tasks.get(eventTaskId);
        if (!existingTask) {
          get().updateTask(eventTaskId, {
            id: eventTaskId,
            parentTaskId: eventParentTaskId,
            parentToolCallId: eventParentToolCallId,
            agentId: eventAgentId,
            childTaskIds: [],
            title: eventTitle ?? 'Agent Run',
            status: 'running',
            startTime: timestamp,
          });
        } else if (
          (eventParentTaskId && !existingTask.parentTaskId) ||
          (eventParentToolCallId && !existingTask.parentToolCallId) ||
          (eventAgentId && !existingTask.agentId) ||
          (eventTitle && existingTask.title === 'Agent Run')
        ) {
          // Backfill linkage and naming if the first event seen lacked them.
          get().updateTask(eventTaskId, {
            parentTaskId: existingTask.parentTaskId ?? eventParentTaskId,
            parentToolCallId: existingTask.parentToolCallId ?? eventParentToolCallId,
            agentId: existingTask.agentId ?? eventAgentId,
            title: existingTask.title === 'Agent Run' && eventTitle ? eventTitle : existingTask.title,
          });
        }
        if (eventParentTaskId) {
          const parent = get().tasks.get(eventParentTaskId);
          if (parent && !parent.childTaskIds.includes(eventTaskId)) {
            get().updateTask(eventParentTaskId, {
              childTaskIds: [...parent.childTaskIds, eventTaskId],
            });
          }
        }
      }

      // A parked task that shows progress again has been woken.
      if (eventTaskId && event.type !== 'run_parked' && PROGRESS_EVENTS.has(event.type)) {
        if (get().tasks.get(eventTaskId)?.parked) get().updateTask(eventTaskId, { parked: undefined });
        if (get().parkedRun?.taskId === eventTaskId) set({ parkedRun: undefined });
      }

      switch (message.type) {
        case 'run_parked': {
          // NOT terminal: the run waits on pending calls and the stream stays
          // open for the next segment. Nothing pending is failed here.
          const parkedEvent = event as RunParkedEvent;
          const parkedTaskId = parkedEvent.data.taskId ?? eventTaskId;
          if (!parkedTaskId) break;
          const parked: ParkedRun = {
            taskId: parkedTaskId,
            pending: parkedEvent.data.pending ?? [],
            ...(parkedEvent.data.deadline ? { deadline: parkedEvent.data.deadline } : {}),
          };
          get().updateTask(parkedTaskId, { parked });
          if (!eventParentTaskId) {
            set({ parkedRun: parked });
            get().setStreamingIndicator(undefined);
            get().setCurrentThought(undefined);
          }
          // The pending list is the one trigger for running replayed calls.
          if (get().isDurable() && get().agent) {
            void get().syncPendingCalls({ taskId: parkedTaskId }).catch((err) => {
              console.warn('[chatStore] could not fetch pending calls', err);
            });
          }
          break;
        }

        case 'turn_started': {
          const turnStarted = event as TurnStartedEvent;
          const isRootTurn = !eventParentTaskId;
          const turnId = turnStarted.data.turnId || eventTaskId || get().currentTaskId || '';
          if (isRootTurn) {
            set({
              turnState: 'working',
              activeTurnId: turnId || get().activeTurnId,
              currentTaskId: get().currentTaskId ?? eventTaskId ?? (turnId || undefined),
              isStreaming: true,
              lastTurnEvent: {
                turnId,
                threadId: turnStarted.data.threadId ?? event.threadId,
                taskId: turnStarted.data.taskId ?? eventTaskId,
                runId: turnStarted.data.runId ?? event.runId,
                timestamp,
              },
            });
            get().setStreamingIndicator('typing');
          }
          break;
        }

        case 'turn_ended': {
          const turnEnded = event as TurnEndedEvent;
          const isRootTurn = !eventParentTaskId;
          if (isRootTurn) {
            const turnId = turnEnded.data.turnId || eventTaskId || get().activeTurnId || '';
            set({
              turnState: 'idle',
              activeTurnId: undefined,
              lastTurnEvent: {
                turnId,
                threadId: turnEnded.data.threadId ?? event.threadId,
                taskId: turnEnded.data.taskId ?? eventTaskId,
                runId: turnEnded.data.runId ?? event.runId,
                success: turnEnded.data.success,
                stopReason: turnEnded.data.stopReason,
                timestamp,
              },
            });
          }
          break;
        }

        case 'turn_aborted': {
          const turnAborted = event as TurnAbortedEvent;
          const abortedTaskId = turnAborted.data.taskId ?? eventTaskId ?? get().currentTaskId;
          const abortedIsRoot = !eventParentTaskId;
          if (abortedTaskId) {
            get().updateTask(abortedTaskId, {
              status: 'canceled',
              endTime: timestamp,
            });
            const currentToolCalls = get().toolCalls;
            let toolCallsChanged = false;
            currentToolCalls.forEach((tc) => {
              if (
                (tc.taskId === abortedTaskId || (abortedIsRoot && !tc.taskId)) &&
                (tc.status === 'pending' || tc.status === 'running')
              ) {
                tc.status = 'completed';
                tc.endTime = Date.now();
                toolCallsChanged = true;
              }
            });
            if (toolCallsChanged) {
              set({ toolCalls: new Map(currentToolCalls) });
            }
          }
          if (abortedIsRoot) {
            const turnId = turnAborted.data.turnId || abortedTaskId || get().activeTurnId || '';
            set({
              isStreaming: false,
              isLoading: false,
              turnState: 'idle',
              activeTurnId: undefined,
              currentTaskId: undefined,
              currentRunId: undefined,
              currentPlanId: undefined,
              parkedRun: undefined,
              lastTurnEvent: {
                turnId,
                threadId: turnAborted.data.threadId ?? event.threadId,
                taskId: abortedTaskId,
                runId: turnAborted.data.runId ?? event.runId,
                success: false,
                stopReason: 'cancelled',
                reason: turnAborted.data.reason ?? 'user_cancelled',
                timestamp,
              },
            });
            get().setStreamingIndicator(undefined);
            get().setCurrentThought(undefined);
          }
          break;
        }

        case 'run_started':
          const runStartedEvent = event as RunStartedEvent;
          const runId = runStartedEvent.data.runId;
          const taskId = runStartedEvent.data.taskId ?? eventTaskId;

          if (isDebugEnabled) {
            console.log('🏪 run_started with IDs:', { runId, taskId, parent: eventParentTaskId });
          }

          if (taskId) {
            get().updateTask(taskId, {
              id: taskId,
              runId: runId,
              parentTaskId: eventParentTaskId ?? get().tasks.get(taskId)?.parentTaskId,
              title: eventTitle ?? get().tasks.get(taskId)?.title ?? 'Agent Run',
              status: 'running',
              startTime: timestamp,
              metadata: event.data,
            });
          }

          // currentTaskId is the ROOT task only. Sub-agent run_starts (with
          // parentTaskId set) MUST NOT overwrite it — otherwise the chat
          // input "send" routes to a fork's task and the fork's
          // run_finished closes streaming on the wrong task.
          const isRootRunStart = !eventParentTaskId;
          const shouldUpdateTaskId = isRootRunStart && !get().currentTaskId;

          set({
            currentRunId: isRootRunStart ? runId : get().currentRunId,
            currentTaskId: shouldUpdateTaskId ? taskId : get().currentTaskId,
            // A sub-agent's start names the sub-agent, not the agent the chat talks to.
            currentAgentId: (isRootRunStart && runStartedEvent.data.agentId) || get().currentAgentId,
            ...(isRootRunStart
              ? {
                  turnState: 'working' as TurnState,
                  activeTurnId: get().activeTurnId ?? taskId ?? runId,
                }
              : {}),
          });
          get().setStreamingIndicator('typing');
          set({ isStreaming: true });
          break;

        case 'run_finished':
          const runFinishedEvent = event as RunFinishedEvent;
          const finishedTaskId = runFinishedEvent.data.taskId ?? eventTaskId;
          const finishedIsRoot = !eventParentTaskId;
          const wasAborted = isTurnAbortEvent(event);

          // Update the specific task that finished
          if (finishedTaskId) {
            get().updateTask(finishedTaskId, {
              status: wasAborted
                ? 'canceled'
                : runFinishedEvent.data.success === false
                  ? 'failed'
                  : 'completed',
              endTime: timestamp,
            });
          }

          // Scope cleanup to THIS task's pending/running tool calls. Without
          // scoping, a sub-agent's run_finished would mark unrelated calls
          // (sibling forks, root-task pending external tools) as completed
          // — masking real waits and racing with the late ToolResult that
          // eventually arrives.
          if (finishedTaskId) {
            const currentToolCalls = get().toolCalls;
            let toolCallsChanged = false;
            currentToolCalls.forEach((tc) => {
              if (
                tc.taskId === finishedTaskId &&
                (tc.status === 'pending' || tc.status === 'running')
              ) {
                tc.status = 'completed';
                tc.endTime = Date.now();
                toolCallsChanged = true;
              }
            });
            if (toolCallsChanged) {
              set({ toolCalls: new Map(currentToolCalls) });
            }
          }

          // Only the ROOT run finishing means the wire stream is done and
          // the chat input should unlock. Sub-agent finishes are
          // intermediate — the parent is still running.
          if (finishedIsRoot) {
            // Flip any leftover `in_progress` todos to `done`. The run
            // is over, so no work is in flight — but agents don't always
            // emit a final write_todos closing the loop, so the
            // TodosCompact spinner would otherwise keep spinning forever
            // above the chat input.
            const finalTodos = get().todos.map(todo =>
              todo.status === 'in_progress' ? { ...todo, status: 'done' as const } : todo
            );

            // Clear the current run/task/plan IDs so the NEXT user message
            // is sent without a stale `task_id`. With a stale id the server
            // resumes the prior task — re-loading its scratchpad (full of
            // old `Action: …` lines) and re-driving any timed-out external
            // tool calls. distri-cli avoids this by always sending
            // task_id=None per turn (see distri-cli/src/chat.rs); useChat
            // now matches that contract by clearing here so the next
            // sendMessage hits the server with no task_id.
            set({
              isStreaming: false,
              isLoading: false,
              turnState: 'idle',
              activeTurnId: undefined,
              currentTaskId: undefined,
              currentRunId: undefined,
              currentPlanId: undefined,
              todos: finalTodos,
              parkedRun: undefined,
            });
            get().setStreamingIndicator(undefined);
            get().setCurrentThought(undefined);
          }
          break;

        case 'run_error': {
          const runErrorEvent = event as RunErrorEvent;
          const isRootError = !eventParentTaskId;
          const errorTaskId = eventTaskId ?? (isRootError ? get().currentTaskId : undefined);
          const isCancelledError = isTurnAbortEvent(event);

          if (errorTaskId) {
            get().updateTask(errorTaskId, {
              status: isCancelledError ? 'canceled' : 'failed',
              endTime: timestamp,
              ...(isCancelledError ? {} : { error: runErrorEvent.data.message || 'Unknown error' }),
            });
          }

          // Only clear indicators and stop streaming if this is the root task
          if (isRootError) {
            // Clean up orphaned tool calls so the input unlocks
            const errorToolCalls = get().toolCalls;
            let errorToolCallsChanged = false;
            errorToolCalls.forEach((tc) => {
              if (
                (!errorTaskId || !tc.taskId || tc.taskId === errorTaskId) &&
                (tc.status === 'pending' || tc.status === 'running')
              ) {
                tc.status = isCancelledError ? 'completed' : 'error';
                tc.endTime = Date.now();
                errorToolCallsChanged = true;
              }
            });
            if (errorToolCallsChanged) {
              set({ toolCalls: new Map(errorToolCalls) });
            }

            get().setStreamingIndicator(undefined);
            get().setCurrentThought(undefined);
            set({
              isStreaming: false,
              isLoading: false,
              turnState: 'idle',
              activeTurnId: undefined,
              currentTaskId: undefined,
              currentRunId: undefined,
              currentPlanId: undefined,
              parkedRun: undefined,
            });
          } else {
            console.log('📝 Sub-task errored, continuing stream');
          }
          break;
        }

        case 'plan_started':
          const planId = `plan_${Date.now()}`;
          const currentRunId = get().currentRunId;
          const currentTaskId = get().currentTaskId;

          get().updatePlan(planId, {
            id: planId,
            runId: currentRunId,     // Link to the current run
            taskId: currentTaskId,   // Link to the current task
            steps: [],
            status: 'running',
            startTime: timestamp,
          });
          set({ currentPlanId: planId });
          break;

        case 'plan_finished':
          const currentPlanId = get().currentPlanId;
          if (currentPlanId) {
            const plan = get().getPlanById(currentPlanId);
            const thinkingDuration = plan?.startTime ? timestamp - plan.startTime : 0;
            get().updatePlan(currentPlanId, {
              status: 'completed',
              endTime: timestamp,
              thinkingDuration,
            });
          }
          break;

        case 'tool_execution_start':
          const toolExecutionStartEvent = event as ToolExecutionStartEvent;
          if (get().getToolCallById(toolExecutionStartEvent.data.tool_call_id)) {
            get().updateToolCallStatus(toolExecutionStartEvent.data.tool_call_id, {
              status: 'running',
              startTime: timestamp,
            });
          } else {
            // Copy-on-write: an in-place Map.set never re-renders selectors.
            set((state) => {
              const toolCalls = new Map(state.toolCalls);
              toolCalls.set(toolExecutionStartEvent.data.tool_call_id, {
                tool_call_id: toolExecutionStartEvent.data.tool_call_id,
                taskId: eventTaskId,
                tool_name: toolExecutionStartEvent.data.tool_call_name,
                input: toolExecutionStartEvent.data.input,
                status: 'running',
                startTime: timestamp,
                isExternal: false,
                isLiveStream: isFromStream,
              });
              return { ...state, toolCalls };
            });
          }
          break;

        case 'tool_execution_end':
          const toolExecutionEndEvent = event as ToolExecutionEndEvent;
          const finishedToolCallId = toolExecutionEndEvent.data.tool_call_id;
          if (finishedToolCallId) {
            get().updateToolCallStatus(finishedToolCallId, {
              status: 'completed',
              endTime: timestamp,
            });

          }
          break;

        case 'text_message_start':
          break;

        case 'text_message_content':
          // Don't clear typing indicator here - let it remain visible while content is streaming
          break;

        case 'text_message_end':
          break;

        case 'step_started':
          const stepId = message.data.step_id;
          get().updateStep(stepId, {
            id: stepId,
            title: message.data.step_title,
            index: message.data.step_index,
            status: 'running',
            startTime: timestamp,
          });
          break;

        case 'step_completed':
          const completedStepId = message.data.step_id;
          get().updateStep(completedStepId, {
            status: 'completed',
            endTime: timestamp,
          });
          break;

        case 'tool_calls':
          // Handle direct tool calls event
          if (message.data.tool_calls && Array.isArray(message.data.tool_calls)) {
            // Every tool_call belongs to the task that emitted the
            // event. Stamp `taskId` on the tool-call state at insert
            // time so per-task scoped operations (run_finished cleanup,
            // pending-call counts, sub-agent UIs) don't have to guess.
            const callsTaskId = eventTaskId;
            message.data.tool_calls.forEach(async (toolCall: ToolCall) => {
              if (get().toolCalls.has(toolCall.tool_call_id)) {
                if (isDebugEnabled) console.log('🔁 Ignoring duplicate tool_call event', toolCall.tool_call_id);
                return;
              }
              get().initToolCall({
                tool_call_id: toolCall.tool_call_id,
                tool_name: toolCall.tool_name,
                input: toolCall.input,
              }, timestamp, isFromStream, callsTaskId);
            });
          }
          break;

        case 'tool_results':
          // A result that says the tool failed (`success: false` or an
          // `error`) marks the call failed; it used to be `completed` either way.
          if (message.data.results && Array.isArray(message.data.results)) {
            message.data.results.forEach((result: ToolResult) => {
              const data = extractToolResultData(result);
              // Durable runs: the server answered a client call nobody
              // answered in time with `{error:"timed out", status:"expired"}`.
              const expired = isExpiredCallResult(result);
              const failed = expired || data?.success === false || Boolean(data?.error);
              get().updateToolCallStatus(result.tool_call_id, {
                status: failed ? 'error' : 'completed',
                result,
                error: failed
                  ? expired
                    ? 'Expired: the agent stopped waiting for this result'
                    : String(data?.error ?? 'Tool execution failed')
                  : undefined,
                endTime: timestamp,
                ...(expired ? { remoteStatus: 'expired' as const } : {}),
              });
            });
          }
          break;

        case 'agent_handover': {
          const handoverEvent = event as AgentHandoverEvent;
          set({ currentAgentId: handoverEvent.data.to_agent });
          // Add a system-style message showing the handover
          const handoverMsg: DistriMessage = {
            id: `handover-${Date.now()}`,
            role: 'system',
            parts: [{
              part_type: 'text',
              data: `Transferring to **${handoverEvent.data.to_agent}**${handoverEvent.data.reason ? ` — ${handoverEvent.data.reason}` : ''}`,
            }],
            created_at: timestamp,
          };
          set((state) => ({ messages: [...state.messages, handoverMsg] }));
          break;
        }

        case 'todos_updated': {
          const todosEvent = event as TodosUpdatedEvent;
          if (todosEvent.data.todos) {
            get().setTodos(todosEvent.data.todos);
          }
          // `changes` is what UIs surface as "just changed". Empty
          // on the very first write_todos call (no prior list to
          // diff against). Always write — even an empty array is
          // meaningful, since it clears stale change indicators
          // from a previous turn.
          get().setLastTodoChanges(todosEvent.data.changes ?? []);
          break;
        }

        case 'context_budget_update': {
          const data: any = (event as any).data || {};
          const budget = data.budget as ContextBudget | undefined;
          const budgetTaskId = (event as { taskId?: string }).taskId;
          const isChild = Boolean((event as { parentTaskId?: string }).parentTaskId);
          set((state) => {
            const contextBudgets = new Map(state.contextBudgets);
            if (budget && budgetTaskId) contextBudgets.set(budgetTaskId, budget);
            // Child budgets must not clobber the root's composer chip.
            if (isChild) return { ...state, contextBudgets };
            return {
              ...state,
              contextBudgets,
              contextBudget: budget,
              contextWarning: !!data.is_warning,
              contextCritical: !!data.is_critical,
            };
          });
          break;
        }

        case 'context_compaction': {
          const data: any = (event as any).data || {};
          // Prefer the wire-level timestamp so the badge reflects when
          // compaction ran on the server, not when the SSE event was
          // decoded on the client. Falls back to Date.now() for offline
          // / replay scenarios where the envelope is missing.
          const wireTs = Number((event as any).timestamp);
          const entry: CompactionLogEntry = {
            ts: Number.isFinite(wireTs) && wireTs > 0 ? wireTs : Date.now(),
            before: Number(data.tokens_before ?? 0),
            after: Number(data.tokens_after ?? 0),
            tier: (data.tier as ContextCompactionEvent['tier']) ?? 'trim',
            source: (data.source as 'auto' | 'manual') ?? 'auto',
          };
          set(state => ({
            // Cap the log to the last 50 entries — long-lived sessions
            // would otherwise grow it unboundedly and fan re-renders out
            // to every subscriber on each compaction.
            compactionEvents: [...state.compactionEvents, entry].slice(-50),
            // The compaction event also carries the post-compact budget snapshot.
            contextBudget: (data.context_budget as ContextBudget | undefined) ?? state.contextBudget,
            // A new compaction event resolves any in-flight 'compacting…' state.
            isCompacting: false,
          }));
          break;
        }

        case 'compaction_requested' as any: {
          // Pre-compaction signal — flip the in-flight flag so UIs can
          // render a 'compacting…' indicator until the matching
          // context_compaction event arrives.
          set({ isCompacting: true });
          break;
        }

        default:
          // Handle any other events
          break;
      }
    }
  },

  initToolCall: (toolCall: ToolCall, timestamp?: number, isFromStream: boolean = false, taskId?: string) => {
    // Find tool in configured tools (both external and backend)
    const externalTools = get().externalTools || [];
    const externalTool = externalTools.find(t => t.name === toolCall.tool_name);
    const existingToolCall = get().toolCalls.get(toolCall.tool_call_id);
    const debug = get().debug;
    if (existingToolCall) {
      if (debug) console.log('🔁 initToolCall skipped duplicate', toolCall.tool_call_id);
      return;
    }

    set((state: ChatState) => {
      // Copy-on-write (same reactivity bug as tasks): in-place Map mutation
      // never re-renders zustand selectors (SubTaskCard tool rows).
      const toolCalls = new Map(state.toolCalls);
      toolCalls.set(toolCall.tool_call_id, {
        tool_call_id: toolCall.tool_call_id,
        taskId,
        tool_name: toolCall.tool_name || 'Unknown Tool',
        input: toolCall.input || {},
        // An external tool waits for this client to run it. Any other tool is
        // *reported*: it runs on the server (or wherever the agent runs) and
        // this client only shows it, so it is running until its result comes.
        status: externalTool ? 'pending' : 'running',
        startTime: timestamp || Date.now(),
        isExternal: !!externalTool,
        isLiveStream: isFromStream,
      });
      return { ...state, toolCalls };
    });
    if (externalTool) {
      if (debug) console.log('🔧 Tool found:', { externalTool, toolName: toolCall.tool_name });
      if (!isFromStream) {
        // A replayed call (history, or a resubscribe replay) never runs here:
        // it ran when it was live, or — on a durable server — the pending-calls
        // list says whether it still waits, and that path runs it.
        if (debug) console.log('🔁 Replayed external tool call, not running', toolCall.tool_call_id);
      } else if (get().isDurable()) {
        void claimAndRun(get, toolCall, externalTool);
      } else {
        startedToolCallIds.add(toolCall.tool_call_id);
        get().executeTool(toolCall, externalTool);
      }
    } else if (debug) {
      console.log('🔧 Reported tool (not external):', { toolName: toolCall.tool_name });
    }
  },

  updateToolCallStatus: (toolCallId: string, status: Partial<ToolCallState>) => {
    set((state: ChatState) => {
      const newState = { ...state, toolCalls: new Map(state.toolCalls) };
      const existingToolCall = newState.toolCalls.get(toolCallId);
      if (existingToolCall) {
        newState.toolCalls.set(toolCallId, {
          ...existingToolCall,
          ...status,
          endTime: status.status === 'completed' || status.status === 'error' ? Date.now() : existingToolCall.endTime,
        });
      }
      return newState;
    });
  },

  resumeWithToolResult: undefined,
  setResumeWithToolResult: (fn) => set({ resumeWithToolResult: fn }),
  onToolDelivered: undefined,
  setOnToolDelivered: (fn) => set({ onToolDelivered: fn }),

  dropResendsOfOthers: (identity: string) => {
    for (const call of [...get().toolCalls.values()]) {
      const id = call.tool_call_id;
      const owner = answerAs.get(id);
      if (!call.undelivered || owner === undefined) continue;
      if (compareCredentialKeys(owner, identity) !== 'different') continue;
      stopResend(id);
      get().updateToolCallStatus(id, { status: 'error', undelivered: undefined, error: NOT_DELIVERED_OTHER });
    }
  },

  resendUndelivered: async () => {
    const sends: Promise<void>[] = [];
    for (const call of get().toolCalls.values()) {
      if (!call.undelivered || !call.result || completingToolCallIds.has(call.tool_call_id)) continue;
      const toolCall: ToolCall = { tool_call_id: call.tool_call_id, tool_name: call.tool_name, input: call.input ?? {} };
      sends.push(get().completeTool(toolCall, call.result));
    }
    await Promise.all(sends);
  },

  setDurableRuns: (durable: boolean) => set({ durableRuns: durable }),

  // Set from the agent card's durable-runs extension (ChatController).
  isDurable: () => get().durableRuns,

  runPendingCalls: async (calls: PendingCall[]) => {
    const externalTools = get().externalTools || [];
    const runs: Promise<void>[] = [];
    for (const call of calls) {
      if (call.kind !== 'client_tool' || call.status !== 'pending') continue;
      const toolCallId = call.request?.tool_call_id ?? call.id;
      const toolName = call.request?.tool_name ?? call.tool_name ?? '';
      const tool = externalTools.find((t) => t.name === toolName);
      // Another client's tool (or one this chat does not register): not ours.
      if (!tool || startedToolCallIds.has(toolCallId)) continue;

      const toolCall: ToolCall = { tool_call_id: toolCallId, tool_name: toolName, input: call.request?.input ?? {} };
      const existing = get().toolCalls.get(toolCallId);
      if (existing?.result && (existing.status === 'completed' || existing.status === 'error') && !existing.remoteStatus) {
        // Answered here already but the server never got it: send it again
        // instead of running the tool a second time.
        startedToolCallIds.add(toolCallId);
        runs.push(get().completeTool(toolCall, existing.result));
        continue;
      }
      set((state: ChatState) => {
        const toolCalls = new Map(state.toolCalls);
        const prev = toolCalls.get(toolCallId);
        toolCalls.set(toolCallId, {
          ...(prev ?? { startTime: Date.now() }),
          tool_call_id: toolCallId,
          taskId: prev?.taskId ?? call.task_id,
          tool_name: toolName,
          input: (prev?.input ?? toolCall.input ?? {}) as Record<string, unknown>,
          status: 'pending',
          isExternal: true,
          isLiveStream: true,
        });
        return { ...state, toolCalls };
      });
      runs.push(claimAndRun(get, toolCall, tool));
    }
    await Promise.all(runs);
  },

  syncPendingCalls: async (target) => {
    const agent = get().agent;
    if (!agent || typeof agent.listPendingCalls !== 'function') return [];
    const calls = await agent.listPendingCalls(target);
    await get().runPendingCalls(calls);
    return calls;
  },

  completeTool: async (toolCall: ToolCall, result: ToolResult) => {
    const ownerTaskId = get().toolCalls.get(toolCall.tool_call_id)?.taskId;
    console.log('completeTool', toolCall.tool_call_id, { ownerTaskId, tool: toolCall.tool_name });

    if (completingToolCallIds.has(toolCall.tool_call_id)) {
      console.warn(`Skipping duplicate completeTool for ${toolCall.tool_call_id}`);
      return;
    }
    completingToolCallIds.add(toolCall.tool_call_id);

    const toolResultData = extractToolResultData(result);
    const resultIndicatesError = toolResultData?.success === false || Boolean(toolResultData?.error);
    const resultErrorMessage = toolResultData?.error ?? (toolResultData?.success === false ? 'Tool execution failed' : undefined);

    // A resend of a kept answer leaves the call as it shows (it may say
    // "Not sent yet") until the send succeeds.
    const resending = get().toolCalls.get(toolCall.tool_call_id)?.undelivered === true;
    if (!resending) {
      get().updateToolCallStatus(toolCall.tool_call_id, {
        status: resultIndicatesError ? 'error' : 'completed',
        result,
        error: resultIndicatesError ? resultErrorMessage : undefined,
        endTime: Date.now(),
      });
    }

    const state = get();
    const agent = state.agent;
    if (!agent) {
      console.error('❌ Agent not found');
      get().updateToolCallStatus(toolCall.tool_call_id, {
        status: 'error',
        error: resultErrorMessage ?? 'Agent not available to complete tool',
        endTime: Date.now(),
      });
      completingToolCallIds.delete(toolCall.tool_call_id);
      return;
    }
    console.log('state.toolCalls', state.toolCalls);
    try {
      console.log(`🔧 Executing external function tool: ${toolCall.tool_name}`);
      console.log(`✅ Tool ${toolCall.tool_name} executed successfully:`, result);

      // Two delivery paths (the backend accepts both):
      //  • still streaming → the tool's pending call is alive on the server;
      //    complete it in place so the answer lands in the SAME turn.
      //  • not streaming → the pending call already timed out and the agent's
      //    turn ended; `/complete-tool` would fail, so resume the run by
      //    delivering the answer as a fresh `role:'tool'` message instead.
      //  • durable server (`durable_runs`) → the pending call lives in the
      //    server's store for as long as the run waits, streaming or not:
      //    always `/complete-tool` (with retry). Picked by capability, not
      //    by `isStreaming`.
      const resume = get().resumeWithToolResult;
      if (get().isDurable()) {
        // Whom this answer belongs to: taken when its tool started running, kept for every resend.
        const as = ownerForSend(agent, toolCall.tool_call_id);
        if (as === null) throw Object.assign(new Error(NOT_DELIVERED_OTHER), { code: 'CREDENTIALS_CHANGED' });
        await (as.asIdentity ? agent.completeTool(result, { asIdentity: as.asIdentity }) : agent.completeTool(result));
        // The send can take up to ~31 s: the chat may have been cleared or
        // switched agent meanwhile. Only a call still shown here, on the same
        // agent, updates the chat or follows its task.
        stopResend(toolCall.tool_call_id);
        const stillHere = get().agent === agent && get().toolCalls.has(toolCall.tool_call_id);
        if (stillHere) {
          if (get().toolCalls.get(toolCall.tool_call_id)?.undelivered) {
            get().updateToolCallStatus(toolCall.tool_call_id, {
              undelivered: undefined,
              status: resultIndicatesError ? 'error' : 'completed',
              error: resultIndicatesError ? resultErrorMessage : undefined,
            });
          }
          // The run resumes on the server: follow it if no stream is open.
          get().onToolDelivered?.(ownerTaskId, toolCall.tool_call_id);
        }
      } else if (!get().isStreaming && resume) {
        console.log(`↻ Tool ${toolCall.tool_name} answered after timeout — resuming via new tool message`);
        await resume([...result.parts]);
      } else {
        await agent.completeTool(result);
      }
      console.log(`✅ Tool completion sent to agent`);

    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'CREDENTIALS_CHANGED') {
        // Someone else signed in (or another workspace) before it could go: it is
        // never sent as them. Shown as not delivered; no more resends.
        stopResend(toolCall.tool_call_id);
        startedToolCallIds.delete(toolCall.tool_call_id);
        get().updateToolCallStatus(toolCall.tool_call_id, {
          status: 'error',
          undelivered: undefined,
          error: NOT_DELIVERED_OTHER,
          endTime: Date.now(),
        });
        return;
      }
      if (isClosedCallError(error)) {
        stopResend(toolCall.tool_call_id);
        // 409: the call is closed. Expired → the agent got a timed-out
        // result and moved on; conflict → another answer won. Either way
        // this call is over; the run is not.
        get().updateToolCallStatus(toolCall.tool_call_id, {
          status: 'error',
          undelivered: undefined,
          remoteStatus: error.reason === 'expired' ? 'expired' : undefined,
          error: error.reason === 'expired'
            ? 'Expired: the agent stopped waiting for this result'
            : 'Already answered elsewhere',
          endTime: Date.now(),
        });
        return;
      }
      if (get().isDurable() && isTransientSendError(error)) {
        // The server still holds the call; the send failed on the network or
        // a 5xx after every retry (e.g. the API was restarting): keep the
        // answer (in memory) and send it again on the next reconnect or
        // recover. The call is not failed.
        console.warn(`Could not send the answer to ${toolCall.tool_name} yet; it is kept and sent again on reconnect:`, error);
        startedToolCallIds.delete(toolCall.tool_call_id);
        if (!get().toolCalls.has(toolCall.tool_call_id)) return;
        const id = toolCall.tool_call_id;
        const prev = resends.get(id);
        // One timer per call: a reconnect resend that failed replaces it.
        if (prev?.timer) clearTimeout(prev.timer);
        const round = (prev?.round ?? 0) + 1;
        if (round > RESEND_DELAYS_MS.length) {
          // Out of timed resends: say so on the call. The answer is kept and
          // goes on the next reconnect or recover; a resend that fails again
          // comes straight back here (the round stays past the last), so
          // the error shows again and no new cycle starts.
          resends.set(id, { round: RESEND_DELAYS_MS.length });
          get().updateToolCallStatus(id, {
            undelivered: true,
            status: 'error',
            error: 'Not sent yet: the server could not be reached. It is sent again when the chat reconnects.',
          });
          return;
        }
        get().updateToolCallStatus(id, { undelivered: true });
        const timer = setTimeout(() => {
          const kept = get().toolCalls.get(id);
          if (!kept?.undelivered || !kept.result || completingToolCallIds.has(id)) return;
          void get().completeTool({ tool_call_id: id, tool_name: kept.tool_name, input: kept.input ?? {} }, kept.result);
        }, RESEND_DELAYS_MS[round - 1]);
        resends.set(id, { round, timer });
        return;
      }
      if (get().isDurable()) {
        // Any other refusal (a 4xx such as no such pending call): show the
        // failure on this call only; the next sync may send the stored
        // result again.
        stopResend(toolCall.tool_call_id);
        console.error(`❌ Error completing tool ${toolCall.tool_name}:`, error);
        startedToolCallIds.delete(toolCall.tool_call_id);
        get().updateToolCallStatus(toolCall.tool_call_id, {
          status: 'error',
          undelivered: undefined,
          error: error instanceof Error ? error.message : 'Tool completion failed',
          endTime: Date.now(),
        });
        return;
      }
      console.error(`❌ Error completing tool ${toolCall.tool_name}:`, error);
      const errorMessage = error instanceof Error ? error.message : 'Tool completion failed';


      // Both attempts failed - mark as error and stop streaming
      get().updateToolCallStatus(toolCall.tool_call_id, {
        status: 'error',
        error: errorMessage,
        endTime: Date.now(),
      });

      // Fail all pending tool calls and stop the run
      get().failAllPendingToolCalls(`Tool completion failed: ${errorMessage}`);
      set({ isStreaming: false, isLoading: false, streamingIndicator: undefined });
    } finally {
      completingToolCallIds.delete(toolCall.tool_call_id);
    }
  },

  executeTool: (toolCall: ToolCall, distriTool: DistriAnyTool) => {
    // The tool starts running here (after its claim, where there is one): its
    // answer belongs to whom the client sends as now.
    recordOwner(get().agent, toolCall.tool_call_id);
    const completeToolFn = (result: ToolResult) => {
      try {
        get().completeTool(toolCall, result);
      } catch (error) {
        console.error(`❌ Error completing tool ${toolCall.tool_name}:`, error);
        // Update tool call with error status
        get().updateToolCallStatus(toolCall.tool_call_id, {
          status: 'error',
          error: error instanceof Error ? error.message : 'Tool completion failed',
          endTime: Date.now(),
        });
      }
    };
    // Every path that cannot run the tool still answers the call with a
    // failed result. A live call this client owns (initToolCall's
    // isFromStream, or a durable claim: live and still pending here) is
    // answered by nobody else, so leaving it unanswered makes the agent wait
    // forever (a durable run shows "Waiting for you"). A failed result lets
    // the agent see the error and repair its input. A call this client does
    // not own (a replay, a manual trigger with no store entry, one already
    // settled or running) is never answered from here.
    const startState = get().toolCalls.get(toolCall.tool_call_id);
    const owned = startState?.isLiveStream === true && startState.status === 'pending';
    // Once the handler started, its own completion answers the call.
    let handlerStarted = false;
    const answerFailed = (message: string) => {
      if (!owned || handlerStarted) return;
      completeToolFn(
        createFailedToolResult(toolCall.tool_call_id, toolCall.tool_name, message, 'Tool execution failed'),
      );
    };
    try {
      const commonProps = {
        tool_name: toolCall.tool_name,
        input: toolCall.input,
        startTime: Date.now(),
        isExternal: !!distriTool, // Only mark as external if it's actually an external tool
        status: 'running' as ToolCallStatus,
      };
      const toolCallState = get().toolCalls.get(toolCall.tool_call_id);

      console.log('distriTool', distriTool);
      let component: unknown;

      try {
        if (distriTool?.type === 'ui') {
          const uiTool = distriTool as DistriUiToolLike;
          component = renderTool?.({
            kind: 'ui',
            tool: uiTool,
            toolCall,
            toolCallState,
            completeTool: completeToolFn,
          });
        } else if (distriTool?.type === 'function') {
          const fnTool = distriTool as DistriFnTool;
          // `autoExecute` flag is per-tool, not from global wrapOptions.
          fnTool.autoExecute = fnTool.autoExecute === true;

          const error = validateToolCallInput(toolCall);
          if (error) {
            throw new Error(error);
          }

          if (fnTool.autoExecute) {
            // Auto-executing fn tools (e.g. `db_put`, `init_content`,
            // `save_content`) should NOT attach a component — they
            // have nothing interactive to show, and pinning them to
            // `state.component` makes `ToolExecutionRenderer` defer
            // to `renderExternalToolCalls`, which then drops the row
            // once the call completes (status filter). The user
            // ends up seeing nothing in the chat even though the
            // trace recorded the call.
            //
            // Run the handler directly and feed the result back
            // through `completeTool` — this mirrors the logic that
            // used to live inside `DefaultToolActions`. With no
            // component attached, `ToolExecutionRenderer` falls
            // through to `MinimalToolRow` which renders the call
            // inline (and keeps rendering it after completion via
            // the persistent message in the messages array).
            //
            // GUARDS (these used to live in DefaultToolActions's
            // useEffects — preserving them here is the whole point of
            // not letting handlers fire on history replay or remount):
            //   1. `isLiveStream` — set on the state by `initToolCall`
            //      from the caller's `isFromStream` flag. Historical
            //      `tool_calls` events (page reload, navigating into
            //      an old thread) have `isLiveStream=false`. The handler
            //      already ran when the tool was originally streamed;
            //      re-firing it now POSTs a duplicate complete-tool the
            //      server rejects with 400 (the slot is already filled).
            //   2. status already settled — defends against any other
            //      path that calls `executeTool` after the store has
            //      a result. If the call is `running`/`completed`/`error`,
            //      the handler has either run or is in flight.
            const justInitedState = get().toolCalls.get(toolCall.tool_call_id);
            const isLive = !!justInitedState?.isLiveStream;
            const settled =
              justInitedState?.status === 'running' ||
              justInitedState?.status === 'completed' ||
              justInitedState?.status === 'error';
            if (!isLive || settled) {
              // Skip handler. Do NOT attach a component — the call
              // still renders via MinimalToolRow because the
              // `tool_calls` event lives in `messages` regardless.
            } else {
              handlerStarted = true;
              (async () => {
                try {
                  const handlerResult = await fnTool.handler(toolCall.input);
                  if (!fnTool.is_final) {
                    completeToolFn(
                      createSuccessfulToolResult(
                        toolCall.tool_call_id,
                        toolCall.tool_name,
                        handlerResult,
                        undefined,
                        { stopAfterTurn: fnTool.stopAfterTurn },
                      ),
                    );
                  }
                } catch (handlerError) {
                  const errMsg = handlerError instanceof Error
                    ? handlerError.message
                    : String(handlerError);
                  completeToolFn(
                    createFailedToolResult(
                      toolCall.tool_call_id,
                      toolCall.tool_name,
                      errMsg,
                      'Tool execution failed',
                    ),
                  );
                }
              })();
            }
          } else {
            // Confirm-required fn tool — show the actions UI.
            // The framework's `renderTool` handles its own pending → running
            // → completed lifecycle and remount semantics.
            component = renderTool?.({
              kind: 'confirm',
              tool: fnTool,
              toolCall,
              toolCallState: get().toolCalls.get(toolCall.tool_call_id),
              completeTool: completeToolFn,
            });
          }
        } else {
          // Neither a ui nor a function tool: nothing here can run it.
          throw new Error(`Unsupported tool type: ${String((distriTool as { type?: unknown } | undefined)?.type)}`);
        }
      } catch (componentError) {
        console.error(`❌ Error creating component for tool ${toolCall.tool_name}:`, componentError);
        const message = `Error loading tool: ${componentError instanceof Error ? componentError.message : 'Unknown component error'}`;
        component = renderTool?.({ kind: 'error', message });

        // Mark tool as errored
        get().updateToolCallStatus(toolCall.tool_call_id, {
          ...commonProps,
          status: 'error',
          error: `Component creation failed: ${componentError instanceof Error ? componentError.message : 'Unknown error'}`,
          component,
          endTime: Date.now(),
        });
        // Answer the call: the error (e.g. input that is not valid JSON)
        // goes back to the agent, which can repair it, instead of the run
        // waiting forever on a call nobody answers.
        answerFailed(componentError instanceof Error ? componentError.message : 'Unknown component error');
        return;
      }

      get().updateToolCallStatus(toolCall.tool_call_id, {
        ...commonProps,
        component,
      });
    } catch (error) {
      console.error(`❌ Critical error in executeTool for ${toolCall.tool_name}:`, error);
      // Fallback: create minimal error state. The error renderer may be what
      // threw, so a failure here must not skip answering the call below.
      try {
        get().updateToolCallStatus(toolCall.tool_call_id, {
          tool_name: toolCall.tool_name,
          input: toolCall.input,
          status: 'error',
          error: `Tool execution failed: ${error instanceof Error ? error.message : 'Critical error'}`,
          startTime: Date.now(),
          endTime: Date.now(),
          isExternal: true,
          component: renderTool?.({
            kind: 'error',
            message: `Critical tool error: ${error instanceof Error ? error.message : 'Unknown error'}`,
          }),
        });
      } catch (statusError) {
        console.error(`❌ Could not record the error of ${toolCall.tool_name}:`, statusError);
      }
      answerFailed(error instanceof Error ? error.message : 'Critical error');
    }
  },

  hasPendingToolCalls: () => {
    const state = get();
    return Array.from(state.toolCalls.values()).some(toolCall =>
      toolCall.status === 'pending' || toolCall.status === 'running'
    );
  },

  failAllPendingToolCalls: (errorMessage: string) => {
    set((state: ChatState) => {
      const newToolCalls = new Map(state.toolCalls);
      newToolCalls.forEach((toolCall, id) => {
        if (toolCall.status === 'pending' || toolCall.status === 'running') {
          newToolCalls.set(id, {
            ...toolCall,
            status: 'error',
            error: errorMessage,
            resultSent: true, // Mark as processed so it doesn't block
          });
        }
      });
      return { ...state, toolCalls: newToolCalls };
    });
  },

  clearToolResults: () => {
    set((state: ChatState) => {
      const newState = { ...state };
      // **FIX**: Don't delete tool calls - they should remain visible in chat history
      // Just mark them as processed so they don't get sent again
      newState.toolCalls.forEach(toolCall => {
        if (toolCall.status === 'completed' || toolCall.status === 'error') {
          // Mark as processed but keep in the UI
          toolCall.resultSent = true;
        }
      });
      return newState;
    });
  },

  getExternalToolResponses: () => {
    const state = get();
    const completedToolCalls = Array.from(state.toolCalls.values()).filter(toolCall =>
      (toolCall.status === 'completed' || toolCall.status === 'error') &&
      toolCall.isExternal &&
      toolCall.result !== undefined && // Only return if there's actually a result
      !toolCall.resultSent // **FIX**: Don't return results that were already sent
    );

    return completedToolCalls.map((toolCallState): ToolResult => {
      const fallbackPart: DistriPart = {
        part_type: 'data',
        data: { result: null, error: 'No result', success: false },
      };

      return {
        tool_call_id: toolCallState.tool_call_id,
        tool_name: toolCallState.tool_name,
        parts: toolCallState.result?.parts ?? [fallbackPart],
      };
    });
  },

  getToolCallById: (toolCallId: string) => {
    const state = get();
    return state.toolCalls.get(toolCallId) || null;
  },

  getPendingToolCalls: () => {
    const state = get();
    return Array.from(state.toolCalls.values()).filter(toolCall =>
      toolCall.status === 'pending'
    );
  },

  getCompletedToolCalls: () => {
    const state = get();
    return Array.from(state.toolCalls.values()).filter(toolCall =>
      toolCall.status === 'completed' || toolCall.status === 'error'
    );
  },

  abortPendingClaims: () => {
    claimsAbort.abort();
    claimsAbort = new AbortController();
  },

  clearAllStates: () => {
    for (const id of [...resends.keys()]) stopResend(id);
    answerAs.clear();
    get().abortPendingClaims();
    set({
      contextBudgets: new Map(),
      tasks: new Map(),
      plans: new Map(),
      steps: new Map(),
      toolCalls: new Map(),
      currentRunId: undefined,
      currentTaskId: undefined,
      currentPlanId: undefined,
      streamingIndicator: undefined,
      messages: [],
      isStreaming: false,
      isLoading: false,
      turnState: 'idle' as TurnState,
      activeTurnId: undefined,
      lastTurnEvent: undefined,
      queuedMessages: [],
      error: null,
      browserSessionId: undefined,
      browserViewerUrl: undefined,
      browserStreamUrl: undefined,
      todos: [],
      lastTodoChanges: [],
      contextBudget: undefined,
      contextWarning: false,
      contextCritical: false,
      compactionEvents: [],
      isCompacting: false,
      parkedRun: undefined,
    });
    attemptFilter.reset();
  },

  // Helper to complete any running steps (for cleanup)
  completeRunningSteps: () => {
    const state = get();
    const now = Date.now();
    state.steps.forEach((step, stepId) => {
      if (step.status === 'running') {
        get().updateStep(stepId, {
          status: 'completed',
          endTime: now,
        });
      }
    });
  },

  // Reset streaming and thinking states when streaming is stopped
  resetStreamingStates: () => {
    console.log('🔄 Resetting streaming states');
    set({
      isStreaming: false,
      turnState: 'idle' as TurnState,
      activeTurnId: undefined,
      streamingIndicator: undefined,
      currentThought: undefined,
    });
  },

  clearTask: (taskId: string) => {
    set((state: ChatState) => {
      const newState = { ...state };
      newState.tasks.delete(taskId);

      // Clear related plans
      for (const [planId, plan] of newState.plans) {
        if (plan.runId === taskId) {
          newState.plans.delete(planId);
        }
      }

      // If we're clearing the currently-tracked task, also drop its
      // context-budget snapshot and compaction log — leaving them would
      // render stale numbers for the next task on the same thread.
      if (state.currentTaskId === taskId) {
        newState.contextBudget = undefined;
        newState.contextWarning = false;
        newState.contextCritical = false;
        newState.compactionEvents = [];
        newState.isCompacting = false;
      }

      return newState;
    });
  },

  getCurrentTask: () => {
    const state = get();
    if (!state.currentTaskId) return null;
    const task = state.tasks.get(state.currentTaskId);
    return task || null;
  },

  getCurrentPlan: () => {
    const state = get();
    if (!state.currentPlanId) return null;
    return state.plans.get(state.currentPlanId) || null;
  },

  getCurrentTasks: () => {
    const state = get();
    return Array.from(state.tasks.values());
  },

  getTaskById: (taskId: string) => {
    const state = get();
    return state.tasks.get(taskId) || null;
  },

  getTaskTree: (rootId: string) => {
    const state = get();
    const out: TaskState[] = [];
    const seen = new Set<string>();
    const walk = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const t = state.tasks.get(id);
      if (!t) return;
      out.push(t);
      for (const childId of t.childTaskIds) walk(childId);
    };
    walk(rootId);
    return out;
  },

  getToolCallsByTaskId: (taskId: string) => {
    const state = get();
    const out: ToolCallState[] = [];
    state.toolCalls.forEach((tc) => {
      if (tc.taskId === taskId) out.push(tc);
    });
    return out;
  },

  getPlanById: (planId: string) => {
    const state = get();
    return state.plans.get(planId) || null;
  },

  hydrateTaskTree: (links: Array<{ taskId: string; parentTaskId?: string }>) => {
    set((state: ChatState) => {
      const tasks = new Map(state.tasks);
      let changed = false;
      const ensure = (id: string): TaskState => {
        let t = tasks.get(id);
        if (!t) {
          t = { id, title: 'Task', status: 'completed', childTaskIds: [], toolCalls: [], results: [] } as TaskState;
          tasks.set(id, t);
          changed = true;
        }
        return t;
      };
      for (const { taskId, parentTaskId } of links) {
        if (!taskId) continue;
        const existing = tasks.get(taskId);
        const node = existing ? { ...existing } : ensure(taskId);
        if (parentTaskId && node.parentTaskId !== parentTaskId) {
          node.parentTaskId = parentTaskId;
          changed = true;
        }
        tasks.set(taskId, node);
        if (parentTaskId) {
          const parent = { ...ensure(parentTaskId) };
          if (!parent.childTaskIds.includes(taskId)) {
            parent.childTaskIds = [...parent.childTaskIds, taskId];
            tasks.set(parentTaskId, parent);
            changed = true;
          }
        }
      }
      return changed ? { ...state, tasks } : state;
    });
  },

  hydrateToolCalls: (messages: DistriChatMessage[]) => {
    const results = new Map<string, ToolResult>();
    for (const m of messages) {
      if (!isDistriMessage(m)) continue;
      for (const part of (m as DistriMessage).parts) {
        if (part.part_type === 'tool_result' && part.data?.tool_call_id) results.set(part.data.tool_call_id, part.data);
      }
    }
    set((state: ChatState) => {
      let toolCalls: Map<string, ToolCallState> | undefined;
      for (const m of messages) {
        if (!isDistriMessage(m)) continue;
        const msg = m as DistriMessage;
        for (const part of msg.parts) {
          if (part.part_type !== 'tool_call' || !part.data?.tool_call_id) continue;
          const call = part.data;
          if (state.toolCalls.has(call.tool_call_id) || toolCalls?.has(call.tool_call_id)) continue;
          const result = results.get(call.tool_call_id);
          const data = result ? extractToolResultData(result) : undefined;
          const failed = data?.success === false || Boolean(data?.error);
          toolCalls ??= new Map(state.toolCalls);
          toolCalls.set(call.tool_call_id, {
            tool_call_id: call.tool_call_id,
            tool_name: call.tool_name,
            input: (call.input ?? {}) as Record<string, unknown>,
            taskId: msg.taskId,
            // History is settled: a call with no stored result ran to its end.
            status: failed ? 'error' : 'completed',
            ...(result ? { result } : {}),
            ...(failed ? { error: String(data?.error ?? 'Tool execution failed') } : {}),
            isExternal: false,
          } as ToolCallState);
        }
      }
      return toolCalls ? { ...state, toolCalls } : state;
    });
  },

  updateTask: (taskId: string, updates: Partial<TaskState>) => {
    set((state: ChatState) => {
      const existingTask = state.tasks.get(taskId);
      const taskToUpdate: TaskState = existingTask || {
        id: taskId,
        title: updates.title ?? 'Task',
        status: updates.status ?? 'pending',
        childTaskIds: [],
        toolCalls: [],
        results: [],
      };
      // Copy-on-write: mutating the Map in place kept the same reference, so
      // zustand selectors (SubTaskTree, task monitors) never re-rendered on
      // live task updates — sub-task cards stayed frozen at mount.
      const tasks = new Map(state.tasks);
      tasks.set(taskId, { ...taskToUpdate, ...updates });
      return { ...state, tasks };
    });
  },

  updatePlan: (planId: string, updates: Partial<PlanState>) => {
    set((state: ChatState) => {
      const newState = { ...state };
      const existingPlan = newState.plans.get(planId);
      const planToUpdate: PlanState = existingPlan || {
        id: planId,
        steps: [],
        status: updates.status ?? 'pending',
      };
      newState.plans.set(planId, { ...planToUpdate, ...updates });
      return newState;
    });
  },

  updateStep: (stepId: string, updates: Partial<StepState>) => {
    set((state: ChatState) => {
      const newState = { ...state };
      const existingStep = newState.steps.get(stepId);
      if (existingStep) {
        newState.steps.set(stepId, { ...existingStep, ...updates });
      }
      return newState;
    });
  },

  getAllExternalTools: (): DistriAnyTool[] => {
    const state = get();
    return state.externalTools || [];
  },

  // Setup
  setAgent: (agent: Agent) => {
    set({ agent });
  },
  setExternalTools: (tools: DistriAnyTool[]) => {
    set({ externalTools: tools });
  },
  setWrapOptions: (wrapOptions: { autoExecute?: boolean }) => {
    set({ wrapOptions });
  },
  }));
}

/** The server's result for a pending call whose deadline passed: `{error:"timed out", status:"expired"}`. */
function isExpiredCallResult(result: ToolResult): boolean {
  for (const part of result.parts ?? []) {
    let data: unknown = (part as { data?: unknown }).data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        continue;
      }
    }
    if (data && typeof data === 'object' && (data as { status?: unknown }).status === 'expired') return true;
  }
  return false;
}

/** Events that show a task running again (its parked wait is over). */
const PROGRESS_EVENTS = new Set<string>([
  'turn_started', 'turn_ended', 'turn_aborted',
  'run_started', 'plan_started', 'step_started', 'text_message_start',
  'tool_execution_start', 'tool_results', 'run_finished', 'run_error',
]);

function validateToolCallInput(toolCall: ToolCall): string | null {
  const notValidJson = 'Input is not a valid JSON string or object';
  if (toolCall.input === undefined || toolCall.input === null) {
    toolCall.input = {};
    return null;
  }
  if (typeof toolCall.input === 'string') {
    if (toolCall.input.trim() === '') {
      toolCall.input = {};
      return null;
    }
    try {
      JSON.parse(toolCall.input);
      return null;
    } catch (parseError) {
      // The agent reads this and retries: say what was wrong and what to send.
      const why = parseError instanceof Error ? ` (${parseError.message})` : '';
      return `${notValidJson}${why}. Send the tool's arguments as one complete JSON object.`;
    }
  }
  return typeof toolCall.input === 'object'
    ? null
    : `${notValidJson} (got a ${typeof toolCall.input}). Send the tool's arguments as one JSON object.`;
}
