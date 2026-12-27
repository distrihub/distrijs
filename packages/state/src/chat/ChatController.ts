import {
  Agent,
  DistriBaseTool,
  DistriClient,
  DistriMessage,
  DistriPart,
  InvokeContext,
  PartMetadata,
  CompactTaskResult,
  ExecutorContextMetadata,
  DistriChatMessage,
  DistriEvent,
  PendingCall,
  TurnCapabilities,
  TurnLifecycleEvent,
  TurnLifecycleHooks,
  TurnStopReason,
  convertDistriMessageToA2A,
  isDistriEvent,
  isTurnAbortEvent,
  uuid,
} from '@distri/core';
import {
  ChatStore,
  QueuedMessage,
  normalizeQueuedContent,
  queuedMessagePreview,
} from './chatStore';
import { ReplayDeduper } from './durable';

/**
 * Resubscribe attempts in a row that deliver nothing before giving up
 * (durable runs). A pass that shows new events, or that the server ended
 * cleanly (`stream_closed`) after a while, does not count.
 */
const MAX_RESUBSCRIBES = 3;

/**
 * A `stream_closed` pass that showed nothing and lasted less than this is a
 * miss, not the server's idle limit (a proxy or a misconfigured limit would
 * otherwise make a tight loop).
 */
const MIN_IDLE_CLOSE_MS = 10_000;

/** What one pass over a stream saw. */
interface PumpResult {
  /** The root task's own run_finished / run_error arrived. */
  terminal: boolean;
  /** The transport failed (in-band STREAM_ERROR) rather than the server closing. */
  dropped: boolean;
  /** The dropped transport's message, for onError. */
  dropMessage?: string;
  /** The server ended the stream cleanly (`stream_closed`): the run goes on. */
  closed: boolean;
  /** New events (not replays) were shown. */
  delivered: boolean;
  /** How long the pass lasted (ms). */
  durationMs: number;
}

/**
 * Counts resubscribe passes that got nowhere. Returns the miss count (0 for
 * a clean close that does not count), or `undefined` to give up.
 */
function nextResubscribe(result: PumpResult, state: { misses: number }): number | undefined {
  if (result.delivered) state.misses = 0;
  // The server's idle limit: not a miss when the pass showed something or
  // stayed open a while.
  if (result.closed && (result.delivered || result.durationMs >= MIN_IDLE_CLOSE_MS)) return 0;
  state.misses += 1;
  if (state.misses > MAX_RESUBSCRIBES) return undefined;
  return state.misses;
}

interface PumpOptions {
  /** Tool calls on this stream are live (may run). False for replays. */
  live: boolean;
  /** Durable: a dropped root stream is recovered by resubscribing, not processed as an error. */
  durable: boolean;
  /** Remember frames delivered (so a replay can skip them). */
  record?: ReplayDeduper;
  /** Skip frames a previous pass already delivered. */
  replay?: { isReplayed(message: DistriChatMessage): boolean };
  /** Skip frames until the run_parked naming one of these pending calls (reload follow). */
  skipUntilParked?: Set<string>;
}

/**
 * Optional knobs for sendMessage / sendMessageStream.
 *
 * `partsMetadata` mirrors the wire-format `Message.metadata.parts` map: keys
 * are part indices into the `content` array, values are PartMetadata. Used to
 * mark parts as `developer: true` (skipped by chat renderers) or `save: false`
 * (filtered out at DB persist) — see `distri/docs/design/parts-metadata.md`.
 */
export interface SendMessageOptions {
  partsMetadata?: Record<number, PartMetadata>;
  /**
   * Per-send execution metadata merged into the request's
   * `ExecutorContextMetadata` (on top of the chat-level `getMetadata`). Use
   * this to dictate behaviour for a single invocation — e.g. `load_skills` to
   * eagerly preload a skill for this task, or `fork` to dispatch it as an
   * isolated subtask — without making it global to the whole chat.
   */
  metadata?: Partial<ExecutorContextMetadata>;
  /** Client-supplied idempotency key for queue deduplication and redirect safety. */
  idempotencyKey?: string;
}

export interface InterruptOptions {
  /** Human/machine reason recorded on `onTurnAbort` (default `'user_cancelled'`). */
  reason?: string;
  /** Whether to drain the next queued message after interrupting. Default `true`. */
  flushQueue?: boolean;
}

export interface ChatControllerCallbacks extends TurnLifecycleHooks {
  onError?: (error: Error) => void;
  getMetadata?: () => Promise<Record<string, unknown>>;
  beforeSendMessage?: (msg: DistriMessage) => Promise<DistriMessage>;
}

/**
 * Send/stream/stop/compact orchestration for a chat session, extracted from
 * `@distri/react`'s `useChat` hook. Framework-agnostic: owns an
 * `AbortController` and drives `agent.invokeStream`, feeding every event back
 * into the store's `processMessage`. Framework packages own only the
 * mutable-context wiring (agent/threadId/tools/callbacks can change across
 * renders) and lifecycle (construct per chat instance, dispose on unmount).
 */
export class ChatController {
  private agent: Agent | null = null;
  private externalTools: DistriBaseTool[] | undefined;
  private threadId: string;
  /**
   * The server has this thread. Known by default (a thread being reopened);
   * a thread id the client just minted is marked new (`threadKnown: false`)
   * and becomes known with its first send. Nothing asks the server about a
   * new thread before then (no pending-calls probe).
   */
  private threadKnown: boolean;
  private callbacks: ChatControllerCallbacks = {};
  private abortController: AbortController | null = null;
  private compacting = false;
  /** Unmounted (`detach`): no follow starts until it is attached again. */
  private detached = false;
  /** Normalized content key of the currently active turn (for queue deduplication). */
  private activeContentKey: string | undefined;
  /** Local fallback turn id when the server has not yet stamped a `taskId`. */
  private activeLocalTurnId: string | undefined;
  /** Suppresses automatic queue drain during an explicit `interruptAndSend` handoff. */
  private suppressQueueFlush = false;
  /** Per-turn single-fire flags so hooks fire at most once even when turnId upgrades from localTurnId -> taskId. */
  private activeTurnHooksFired: { started: boolean; ended: boolean } = { started: false, ended: false };
  /** Tracks fired start/end/abort hook keys across replays. */
  private readonly firedTurnHooks = new Set<string>();
  /** Sleep used between resubscribe attempts (tests shorten it). */
  resubscribeDelay: (attempt: number) => Promise<void> = (attempt) =>
    new Promise((r) => setTimeout(r, 500 * attempt));
  /** Wait after a stream the server closed (`stream_closed`) before resubscribing (tests shorten it). */
  closedDelay: () => Promise<void> = () => new Promise((r) => setTimeout(r, 1000));
  /** Clock for pass durations (tests set it). */
  clock: () => number = () => Date.now();

  /**
   * @param options.threadKnown `false` for a thread id the client just minted
   *   (known after its first send). Default `true`.
   */
  constructor(private readonly store: ChatStore, threadId: string, options: { threadKnown?: boolean } = {}) {
    this.threadId = threadId;
    this.threadKnown = options.threadKnown !== false;
    this.attach();
  }

  /**
   * Durable runs: an answer reached the server and the run resumes there.
   * With no stream open (the turn's stream ended, e.g. at the server's idle
   * limit), follow the task so the resumed run shows up live.
   */
  private readonly onToolDelivered = (taskId: string | undefined, toolCallId: string): void => {
    const { agent } = this;
    if (this.detached || !agent || agent !== this.store.getState().agent) return;
    if (this.abortController || this.store.getState().isStreaming) return;
    const id = taskId ?? this.store.getState().currentTaskId;
    if (!id) return;
    // Skip the history up to the park that waited on this call.
    void this.followParked(agent, id, new Set([toolCallId]));
  };

  setAgent(agent: Agent | null): void {
    this.agent = agent;
    // Again here: a StrictMode remount detaches the controller, then sets the agent.
    this.attach();
  }

  /** The chat is mounted: a delivered answer may follow its task. */
  private attach(): void {
    this.detached = false;
    this.store.getState().setOnToolDelivered(this.onToolDelivered);
  }

  /**
   * The chat unmounted: abort any stream, and let no later answer start a
   * follow on this controller (nobody could stop it). `setThreadId` or
   * `setAgent` attach it again (a StrictMode remount).
   */
  detach(): void {
    this.detached = true;
    if (this.store.getState().onToolDelivered === this.onToolDelivered) {
      this.store.getState().setOnToolDelivered(undefined);
    }
    this.dispose();
  }

  setExternalTools(tools: DistriBaseTool[] | undefined): void {
    this.externalTools = tools;
  }

  /**
   * Switch thread. The new id is known to the server unless
   * `options.known` is `false` (a thread id the client just minted). For the
   * current id only `known: true` applies: a sent-on thread stays known.
   */
  setThreadId(threadId: string, options: { known?: boolean } = {}): void {
    this.attach();
    if (threadId !== this.threadId) {
      this.threadId = threadId;
      this.threadKnown = options.known !== false;
    } else if (options.known === true) {
      this.threadKnown = true;
    }
  }

  /** The server has the thread (e.g. a new thread was created elsewhere). */
  markThreadKnown(): void {
    this.threadKnown = true;
  }

  /** Whether the server has this thread (loaded from it, or sent on). */
  isThreadKnown(): boolean {
    return this.threadKnown;
  }

  setCallbacks(callbacks: ChatControllerCallbacks): void {
    this.callbacks = callbacks;
  }

  /** Mid-turn interrupt & send-immediately capability negotiation. */
  getCapabilities(): TurnCapabilities {
    if (!this.agent) {
      return {
        interrupt: false,
        sendNow: false,
        interruptReason: 'No agent connected',
      };
    }
    return {
      interrupt: true,
      sendNow: true,
      interruptReason: null,
    };
  }

  private emitTurnHook(kind: 'start' | 'end' | 'abort', payload: TurnLifecycleEvent): void {
    if (kind === 'start' && this.activeTurnHooksFired.started) return;
    if ((kind === 'end' || kind === 'abort') && this.activeTurnHooksFired.ended) return;
    const key = `${kind}:${payload.turnId}`;
    if (this.firedTurnHooks.has(key)) return;
    // Prevent emitting both `end` and `abort` for the same turn.
    if (kind === 'end' && this.firedTurnHooks.has(`abort:${payload.turnId}`)) return;
    if (kind === 'abort' && this.firedTurnHooks.has(`end:${payload.turnId}`)) return;
    if (kind === 'start') {
      this.activeTurnHooksFired.started = true;
    } else {
      this.activeTurnHooksFired.ended = true;
    }
    this.firedTurnHooks.add(key);
    if (this.firedTurnHooks.size > 200) {
      const oldest = this.firedTurnHooks.values().next().value;
      if (oldest) this.firedTurnHooks.delete(oldest);
    }
    this.store.getState().setLastTurnEvent(payload);
    if (kind === 'start') {
      this.callbacks.onTurnStart?.(payload);
    } else if (kind === 'end') {
      this.callbacks.onTurnEnd?.(payload);
    } else {
      this.callbacks.onTurnAbort?.(payload);
    }
  }

  private createInvokeContext(): InvokeContext {
    const state = this.store.getState();
    return {
      thread_id: this.threadId,
      run_id: state.currentRunId,
      task_id: state.currentTaskId,
      getMetadata: this.callbacks.getMetadata,
    };
  }

  /**
   * Enqueue a message while a turn is working, deduplicating against both the
   * currently active turn and already queued entries.
   */
  enqueueMessage(content: string | DistriPart[], options?: SendMessageOptions): boolean {
    const item: QueuedMessage = {
      id: uuid(),
      idempotencyKey: options?.idempotencyKey ?? uuid(),
      content,
      displayText: queuedMessagePreview(content),
      options,
      enqueuedAt: this.clock(),
    };
    return this.store.getState().enqueueMessage(item, this.activeContentKey);
  }

  removeQueuedMessage(id: string): void {
    this.store.getState().removeQueuedMessage(id);
  }

  clearQueue(): void {
    this.store.getState().clearQueue();
  }

  private async flushQueue(): Promise<void> {
    if (this.detached || this.suppressQueueFlush) return;
    if (this.abortController || this.store.getState().turnState !== 'idle') return;
    const next = this.store.getState().dequeueMessage();
    if (!next) return;
    await this.dispatchTurn(next.content, {
      ...next.options,
      idempotencyKey: next.idempotencyKey,
    });
  }

  async sendMessage(content: string | DistriPart[], options?: SendMessageOptions): Promise<void> {
    const { agent } = this;
    if (!agent) return;

    const state = this.store.getState();
    if (this.abortController || state.turnState !== 'idle' || state.isStreaming) {
      this.enqueueMessage(content, options);
      return;
    }

    await this.dispatchTurn(content, options);
  }

  /**
   * Atomic Interrupt-and-Redirect (`Send now`): cancels any active turn cleanly
   * (server-side `CancelTask` + local `AbortController`) and immediately dispatches
   * `content` with `delivery_mode: 'interrupt'` + queue deduplication.
   */
  async interruptAndSend(content: string | DistriPart[], options?: SendMessageOptions): Promise<void> {
    const { agent } = this;
    if (!agent) return;

    const idempotencyKey = options?.idempotencyKey ?? uuid();
    const redirectKey = normalizeQueuedContent(content);
    // Remove any duplicate copy already waiting in the queue so it never double-sends.
    const existing = this.store.getState().queuedMessages;
    for (const item of existing) {
      if (item.idempotencyKey === idempotencyKey || normalizeQueuedContent(item.content) === redirectKey) {
        this.store.getState().removeQueuedMessage(item.id);
      }
    }

    const state = this.store.getState();
    const wasBusy = Boolean(this.abortController) || state.turnState !== 'idle' || state.isStreaming;
    const previousTaskId = state.currentTaskId;

    if (wasBusy) {
      this.suppressQueueFlush = true;
      try {
        await this.interrupt({ reason: 'redirected', flushQueue: false });
      } finally {
        this.suppressQueueFlush = false;
      }
    }

    const redirectOptions: SendMessageOptions = {
      ...options,
      idempotencyKey,
      metadata: {
        ...(options?.metadata ?? {}),
        delivery_mode: 'interrupt',
        idempotency_key: idempotencyKey,
        ...(previousTaskId ? { interrupt_task_id: previousTaskId } : {}),
      },
    };
    await this.dispatchTurn(content, redirectOptions, true);
  }

  /** Alias for {@link interruptAndSend}. */
  async sendNow(content: string | DistriPart[], options?: SendMessageOptions): Promise<void> {
    return this.interruptAndSend(content, options);
  }

  private async dispatchTurn(
    content: string | DistriPart[],
    options?: SendMessageOptions,
    isRedirect = false,
  ): Promise<void> {
    const { agent } = this;
    if (!agent) return;

    const {
      setLoading,
      setStreaming,
      setTurnState,
      setError,
      setStreamingIndicator,
      processMessage,
      failAllPendingToolCalls,
    } = this.store.getState();

    const localTurnId = uuid();
    this.activeLocalTurnId = localTurnId;
    this.activeContentKey = normalizeQueuedContent(content);
    this.activeTurnHooksFired = { started: false, ended: false };

    setLoading(true);
    setStreaming(true);
    setTurnState('working', localTurnId);
    setError(null);
    setStreamingIndicator('typing');

    const ac = new AbortController();
    this.abortController = ac;

    try {
      // Ensure token is fresh before opening the stream
      await agent.client.ensureAccessToken();

      const parts: DistriPart[] = typeof content === 'string'
        ? [{ part_type: 'text', data: content }]
        : content;
      const partsMetadata = options?.partsMetadata;

      let distriMessage = DistriClient.initDistriMessage('user', parts);
      if (partsMetadata && Object.keys(partsMetadata).length > 0) {
        distriMessage.metadata = { ...(distriMessage.metadata ?? {}), parts: partsMetadata };
      }

      // Add user message immediately - not from stream, user initiated
      processMessage(distriMessage, false);

      if (this.callbacks.beforeSendMessage) {
        distriMessage = await this.callbacks.beforeSendMessage(distriMessage);
      }

      const context = this.createInvokeContext();
      const a2aMessage = convertDistriMessageToA2A(distriMessage, context);

      const contextMetadata = await this.callbacks.getMetadata?.() || {};
      // Forward parts_metadata to the request so the backend persists / filters
      // by it (save: false) and downstream consumers see developer flags.
      const requestMetadata: Record<string, unknown> = {
        ...contextMetadata,
        // Per-send metadata (load_skills / fork / delivery_mode / …) overrides
        // the chat-level getMetadata for this one invocation.
        ...(options?.metadata ?? {}),
        ...(options?.idempotencyKey ? { idempotency_key: options.idempotencyKey } : {}),
        ...(isRedirect
          ? {
              delivery_mode: 'interrupt',
              'https://distri.dev/a2a/extensions/delivery/v1': { mode: 'interrupt' },
            }
          : {}),
        task_id: isRedirect ? undefined : this.store.getState().currentTaskId,
      };
      if (partsMetadata && Object.keys(partsMetadata).length > 0) {
        requestMetadata.parts = { ...(contextMetadata.parts as object | undefined ?? {}), ...partsMetadata };
      }
      const durable = await this.refreshDurableRuns(agent);
      // Start streaming
      const stream = await agent.invokeStream({
        message: a2aMessage,
        metadata: requestMetadata,
      }, this.externalTools, undefined, { signal: ac.signal });
      // The server has the thread from its first send on.
      this.threadKnown = true;

      this.emitTurnHook('start', {
        turnId: this.store.getState().currentTaskId ?? localTurnId,
        threadId: this.threadId,
        taskId: this.store.getState().currentTaskId,
        timestamp: this.clock(),
      });

      await this.runStream(agent, stream, ac, durable);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        // Stream was cancelled, don't show error
        const turnId = this.store.getState().activeTurnId ?? localTurnId;
        this.emitTurnHook('abort', {
          turnId,
          threadId: this.threadId,
          taskId: this.store.getState().currentTaskId,
          success: false,
          stopReason: 'cancelled',
          reason: 'user_cancelled',
          timestamp: this.clock(),
        });
        setStreamingIndicator(undefined);
        setTurnState('idle');
        setStreaming(false);
        setLoading(false);
        return;
      }
      const error = err instanceof Error ? err : new Error('Failed to send message');
      setError(error);
      this.callbacks.onError?.(error);
      this.emitTurnHook('end', {
        turnId: this.store.getState().activeTurnId ?? localTurnId,
        threadId: this.threadId,
        taskId: this.store.getState().currentTaskId,
        success: false,
        stopReason: 'failed',
        timestamp: this.clock(),
      });

      // Fail all pending tool calls so input isn't blocked
      failAllPendingToolCalls(error.message);

      // Clear streaming indicators immediately on error
      setStreamingIndicator(undefined);
      setTurnState('idle');
      setStreaming(false);
      setLoading(false);
    } finally {
      if (this.abortController === ac) {
        this.abortController = null;
        this.activeContentKey = undefined;
        this.activeLocalTurnId = undefined;
        setStreamingIndicator(undefined);
        setTurnState('idle');
        setLoading(false);
        setStreaming(false);
        if (!this.suppressQueueFlush && !this.detached && this.store.getState().queuedMessages.length > 0) {
          void this.flushQueue();
        }
      }
    }
  }

  async sendMessageStream(content: string | DistriPart[], role: 'user' | 'tool' = 'user'): Promise<void> {
    const { agent } = this;
    if (!agent) return;

    const { setLoading, setStreaming, setError, setStreamingIndicator, processMessage, failAllPendingToolCalls } = this.store.getState();

    setLoading(true);
    setStreaming(true);
    setError(null);
    setStreamingIndicator('typing');

    // Cancel any existing stream. This send keeps its own controller: a dispose() or a later send while it awaits
    // replaces `this.abortController`, and must abort this stream rather than leave it reading a null.
    if (this.abortController) {
      this.abortController.abort();
    }
    const ac = new AbortController();
    this.abortController = ac;

    try {
      // Ensure token is fresh before opening the stream
      await agent.client.ensureAccessToken();

      const parts: DistriPart[] = typeof content === 'string'
        ? [{ part_type: 'text', data: content }]
        : content;

      const distriMessage = DistriClient.initDistriMessage(role, parts);

      // Add user/tool message immediately - not from stream, user initiated
      processMessage(distriMessage, false);

      const context = this.createInvokeContext();
      const a2aMessage = convertDistriMessageToA2A(distriMessage, context);

      const contextMetadata = await this.callbacks.getMetadata?.() || {};
      const durable = await this.refreshDurableRuns(agent);
      // Start streaming
      const stream = await agent.invokeStream({
        message: a2aMessage,
        metadata: {
          ...contextMetadata,
          task_id: this.store.getState().currentTaskId,
        },
      }, undefined, undefined, { signal: ac.signal });
      this.threadKnown = true;

      await this.runStream(agent, stream, ac, durable);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        // Stream was cancelled, don't show error
        setStreamingIndicator(undefined);
        setStreaming(false);
        setLoading(false);
        return;
      }
      const error = err instanceof Error ? err : new Error('Failed to send message');
      setError(error);
      this.callbacks.onError?.(error);

      // Fail all pending tool calls so input isn't blocked
      failAllPendingToolCalls(error.message);

      // Clear streaming indicators immediately on error
      setStreamingIndicator(undefined);
      setStreaming(false);
      setLoading(false);
    } finally {
      setStreamingIndicator(undefined);
      setLoading(false);
      setStreaming(false);
      if (this.abortController === ac) this.abortController = null;
    }
  }

  /**
   * Durable runs: after a reload (or a reconnect), find this thread's pending
   * client-tool calls and run the ones this chat has a tool for — each claimed
   * first and run at most once. When nothing else is streaming, follow the
   * parked task (`tasks/resubscribe`) so its next segment shows up live.
   * A server without durable runs, or a new thread not sent on yet
   * (`threadKnown: false`): does nothing and returns [].
   */
  async recoverPendingCalls(options: { follow?: boolean } = {}): Promise<PendingCall[]> {
    const { agent } = this;
    if (!this.threadKnown) return [];
    if (!agent || typeof agent.listPendingCalls !== 'function') return [];
    const durable = await this.refreshDurableRuns(agent);
    if (!durable) return [];
    // Answers that could not be sent before go again now.
    void this.store.getState().resendUndelivered();

    const calls = (await agent.listPendingCalls({ threadId: this.threadId }))
      .filter((c) => c.status === 'pending');
    if (calls.length === 0) return [];

    const taskId = calls[0].task_id;
    const pending = calls.filter((c) => c.task_id === taskId).map((c) => c.id);
    const state = this.store.getState();
    if (!state.isStreaming) {
      this.store.setState({
        parkedRun: state.parkedRun ?? { taskId, pending },
        currentTaskId: state.currentTaskId ?? taskId,
      });
    }

    const running = this.store.getState().runPendingCalls(calls);

    // The chat may have unmounted while the server answered: start nothing then.
    if (options.follow !== false && !this.detached && !this.abortController && !this.store.getState().isStreaming) {
      void this.followParked(agent, taskId, new Set(pending));
    }
    await running;
    return calls;
  }

  /**
   * Clean mid-turn interrupt: coordinates server-side task cancellation (`CancelTask`
   * or `interruptThread`) with local `AbortController.abort()` so server-side LLM/tool
   * runs never orphan after client abort. Never sets an error state; clears active turn
   * cleanly and optionally drains the next queued message.
   */
  async interrupt(options: InterruptOptions = {}): Promise<boolean> {
    const state = this.store.getState();
    const isBusy = Boolean(this.abortController) || state.turnState !== 'idle' || state.isStreaming;
    if (!isBusy) return false;

    const reason = options.reason ?? 'user_cancelled';
    const taskId = state.currentTaskId;
    const turnId = state.activeTurnId ?? taskId ?? this.activeLocalTurnId ?? uuid();
    const { agent } = this;

    state.setTurnState('interrupting', turnId);

    // Cancel server-side execution FIRST (best-effort) alongside local abort so the
    // backend immediately signals its CancellationToken and stops burning tokens.
    const cancelServer = async () => {
      if (!agent) return;
      try {
        if (taskId) {
          if (typeof agent.cancelTask === 'function') {
            await agent.cancelTask(taskId);
          } else if (typeof agent.client?.cancelTask === 'function') {
            await agent.client.cancelTask(agent.ref ?? agent.id, taskId);
          }
        } else if (this.threadKnown && typeof agent.client?.interruptThread === 'function') {
          await agent.client.interruptThread(this.threadId);
        }
      } catch {
        // Best-effort: task may have already completed or server may be older.
      }
    };

    const serverCancelPromise = cancelServer();

    if (this.abortController) {
      const ac = this.abortController;
      this.abortController = null;
      ac.abort();
    }

    await serverCancelPromise;

    const latest = this.store.getState();
    if (taskId) {
      latest.updateTask(taskId, { status: 'canceled', endTime: this.clock() });
    }
    latest.failAllPendingToolCalls('User cancelled the operation');
    this.activeContentKey = undefined;
    this.activeLocalTurnId = undefined;
    this.store.setState({
      isStreaming: false,
      isLoading: false,
      turnState: 'idle',
      activeTurnId: undefined,
      currentTaskId: undefined,
      currentRunId: undefined,
      currentPlanId: undefined,
      parkedRun: undefined,
      streamingIndicator: undefined,
      currentThought: undefined,
    });

    this.emitTurnHook('abort', {
      turnId,
      threadId: this.threadId,
      taskId,
      success: false,
      stopReason: 'cancelled',
      reason,
      timestamp: this.clock(),
    });

    if (options.flushQueue !== false && !this.suppressQueueFlush && !this.detached) {
      void this.flushQueue();
    }
    return true;
  }

  stopStreaming(): void {
    void this.interrupt({ reason: 'user_cancelled', flushQueue: true });
  }

  async compact(): Promise<CompactTaskResult | undefined> {
    const taskId = this.store.getState().currentTaskId;
    if (!this.agent || !taskId) {
      console.warn('[ChatController] compact() called with no active task — nothing to compact');
      return undefined;
    }
    // Reentrancy guard: a second click (or double-bound handler) would
    // otherwise fire a duplicate POST while the first is still in flight.
    if (this.compacting) return undefined;
    this.compacting = true;
    this.store.setState({ isCompacting: true });
    try {
      const result = await this.agent.compact(taskId);
      // Mirror the compaction event into the store so observers that
      // depend on `compactionEvents` see the result even before the
      // streaming `context_compaction` event arrives (or in case it
      // races past this call after `compacting` has cleared).
      if (result?.compacted && result.tier) {
        this.store.setState(s => ({
          isCompacting: false,
          compactionEvents: [
            ...s.compactionEvents,
            {
              ts: Date.now(),
              before: result.tokens_before ?? 0,
              after: result.tokens_after ?? 0,
              tier: result.tier!,
              source: 'manual' as const,
            },
          ].slice(-50),
        }));
      } else {
        this.store.setState({ isCompacting: false });
      }
      return result;
    } catch (err) {
      // Surface the error so onError handlers can render it, and clear
      // the in-flight flag — the matching context_compaction event will
      // not arrive on failure.
      this.store.setState({ isCompacting: false });
      this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      return undefined;
    } finally {
      this.compacting = false;
    }
  }

  /** Ask the agent's client whether the server parks runs; remember it in the store. */
  private async refreshDurableRuns(agent: Agent): Promise<boolean> {
    let durable = false;
    if (typeof agent.supportsDurableRuns === 'function') {
      try {
        durable = await agent.supportsDurableRuns();
      } catch {
        durable = false;
      }
    }
    if (durable !== this.store.getState().durableRuns) this.store.getState().setDurableRuns(durable);
    return durable || this.store.getState().isDurable();
  }

  /**
   * Drive the store from a turn's stream. On a durable server a stream that
   * drops (or closes) before the root task's own terminal event is not the
   * end of the run: resubscribe and continue, skipping what was delivered.
   */
  private async runStream(
    agent: Agent,
    stream: AsyncIterable<DistriChatMessage>,
    ac: AbortController,
    durable: boolean,
  ): Promise<void> {
    const deduper = durable ? new ReplayDeduper() : undefined;
    let result = await this.pump(stream, ac, { live: true, durable, record: deduper });
    if (!durable || result.terminal || ac.signal.aborted) return;

    const misses = { misses: 0 };
    for (;;) {
      const taskId = this.store.getState().currentTaskId;
      if (!taskId || ac.signal.aborted) return;
      const attempt = nextResubscribe(result, misses);
      if (attempt === undefined) break;
      if (result.closed) await this.closedDelay();
      // The first resubscribe after a plain close goes at once (as before).
      if (attempt > 1 || (attempt === 1 && result.dropped)) await this.resubscribeDelay(attempt);
      if (ac.signal.aborted) return;
      // An answer that could not be sent before is sent again on reconnect.
      void this.store.getState().resendUndelivered();
      result = await this.pump(agent.resubscribe(taskId, { signal: ac.signal }), ac, {
        live: false,
        durable,
        record: deduper,
        replay: deduper!.beginPass(),
      });
      if (result.terminal || ac.signal.aborted) return;
    }
    // Gave up following. The run lives on the server; keep its parked state
    // and pending calls (completeTool still reaches it) and say so.
    const error = new Error(result.dropMessage ?? 'Lost the connection to the run; it continues on the server');
    this.callbacks.onError?.(error);
  }

  /** Follow a parked task after a reload: skip its history, show what comes after the park. */
  private async followParked(agent: Agent, taskId: string, pending: Set<string>): Promise<void> {
    const { setStreaming, setLoading, setStreamingIndicator } = this.store.getState();
    const ac = new AbortController();
    this.abortController = ac;
    setStreaming(true);
    try {
      const deduper = new ReplayDeduper();
      let skipUntilParked: Set<string> | undefined = pending;
      const misses = { misses: 0 };
      let result: PumpResult | undefined;
      for (;;) {
        const attempt = result ? nextResubscribe(result, misses) : 0;
        if (attempt === undefined) return;
        if (result?.closed) await this.closedDelay();
        if (attempt > 0) await this.resubscribeDelay(attempt);
        if (ac.signal.aborted) return;
        if (result) void this.store.getState().resendUndelivered();
        result = await this.pump(agent.resubscribe(taskId, { signal: ac.signal }), ac, {
          live: false,
          durable: true,
          record: deduper,
          replay: deduper.beginPass(),
          skipUntilParked,
        });
        // After the first pass the park point was delivered (recorded): later
        // passes dedupe against it instead.
        skipUntilParked = undefined;
        if (result.terminal || ac.signal.aborted) return;
      }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) {
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      if (this.abortController === ac) {
        this.abortController = null;
        setStreamingIndicator(undefined);
        setStreaming(false);
        setLoading(false);
      }
    }
  }

  private async pump(
    stream: AsyncIterable<DistriChatMessage>,
    ac: AbortController,
    opts: PumpOptions,
  ): Promise<PumpResult> {
    const { processMessage } = this.store.getState();
    let terminal = false;
    let dropped = false;
    let dropMessage: string | undefined;
    let closed = false;
    let delivered = false;
    const startedAt = this.clock();
    let skipping = opts.skipUntilParked && opts.skipUntilParked.size > 0 ? opts.skipUntilParked : undefined;

    for await (const event of stream) {
      if (ac.signal.aborted) break;
      const evt = isDistriEvent(event) ? (event as DistriEvent) : undefined;
      const isRoot = !evt?.parentTaskId;

      // The server ended this stream; the run goes on (resubscribe follows).
      if (evt?.type === 'stream_closed') {
        if (isRoot) closed = true;
        continue;
      }

      // The transport failed: Agent turns it into an in-band run_error.
      if (evt?.type === 'run_error' && evt.data.code === 'STREAM_ERROR' && isRoot) {
        if (opts.durable && this.store.getState().currentTaskId) {
          dropped = true;
          dropMessage = evt.data.message;
          break;
        }
      }
      const isTerminal = !!evt && isRoot && (
        evt.type === 'run_finished' || evt.type === 'run_error' || evt.type === 'turn_aborted'
      );

      if (skipping) {
        const parkedHere = evt?.type === 'run_parked' && evt.data.pending.some((id) => skipping!.has(id));
        // History up to the park point is already on screen. A terminal frame
        // still ends the follow even if the park point never showed up.
        if (!parkedHere && !isTerminal) {
          opts.record?.record(event);
          continue;
        }
        skipping = undefined;
      }
      if (opts.replay?.isReplayed(event)) continue;

      opts.record?.record(event);
      delivered = true;
      processMessage(event, opts.live);

      // Fire deduplicated turn lifecycle callbacks for root events.
      if (evt && isRoot) {
        const turnId = evt.taskId ?? this.store.getState().activeTurnId ?? this.activeLocalTurnId ?? '';
        const ts = evt.timestamp ?? this.clock();
        if (evt.type === 'turn_started' || evt.type === 'run_started') {
          if (turnId) {
            this.emitTurnHook('start', {
              turnId: evt.type === 'turn_started' ? (evt.data.turnId || turnId) : turnId,
              threadId: this.threadId,
              taskId: evt.taskId,
              runId: evt.runId,
              timestamp: ts,
            });
          }
        } else if (evt.type === 'turn_aborted' || isTurnAbortEvent(evt)) {
          this.emitTurnHook('abort', {
            turnId: evt.type === 'turn_aborted' ? (evt.data.turnId || turnId) : turnId,
            threadId: this.threadId,
            taskId: evt.taskId,
            runId: evt.runId,
            success: false,
            stopReason: 'cancelled',
            reason: evt.type === 'turn_aborted' ? (evt.data.reason ?? 'user_cancelled') : 'user_cancelled',
            timestamp: ts,
          });
        } else if (evt.type === 'turn_ended') {
          this.emitTurnHook('end', {
            turnId: evt.data.turnId || turnId,
            threadId: this.threadId,
            taskId: evt.taskId,
            runId: evt.runId,
            success: evt.data.success,
            stopReason: evt.data.stopReason,
            timestamp: ts,
          });
        } else if (evt.type === 'run_finished') {
          this.emitTurnHook('end', {
            turnId,
            threadId: this.threadId,
            taskId: evt.taskId,
            runId: evt.runId,
            success: evt.data.success !== false,
            stopReason: (evt.data.stopReason ?? (evt.data.success === false ? 'failed' : 'completed')) as TurnStopReason,
            timestamp: ts,
          });
        } else if (evt.type === 'run_error' && evt.data.code !== 'STREAM_ERROR') {
          this.emitTurnHook('end', {
            turnId,
            threadId: this.threadId,
            taskId: evt.taskId,
            runId: evt.runId,
            success: false,
            stopReason: 'failed',
            timestamp: ts,
          });
        }
      }

      if (isTerminal && !(evt?.type === 'run_error' && evt.data.code === 'STREAM_ERROR')) {
        terminal = true;
      }
    }
    return { terminal, dropped, dropMessage, closed, delivered, durationMs: this.clock() - startedAt };
  }

  /** Abort any in-flight stream. Call on unmount/disposal. */
  dispose(): void {
    // The hook stays: useChat disposes on a thread switch and keeps using
    // this controller. A delivered answer only follows when the call is
    // still in the store, on the same agent (chatStore.completeTool).
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
  }
}
