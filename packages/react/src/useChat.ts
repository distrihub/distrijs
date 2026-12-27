import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  Agent,
  DistriBaseTool,
  DistriChatMessage,
  ToolExecutionOptions,
  DistriMessage,
  CompactTaskResult,
  TurnCapabilities,
  TurnLifecycleHooks,
  TurnState,
} from '@distri/core';
import { DistriPart } from '@distri/core';
import { ChatController, InterruptOptions, QueuedMessage, SendMessageOptions } from '@distri/state';
import { ChatStore, createChatStore } from './stores/chatStateStore';
import { DistriAnyTool } from './types';

export type { SendMessageOptions, InterruptOptions, QueuedMessage } from '@distri/state';

export interface UseChatOptions extends TurnLifecycleHooks {
  threadId: string;
  agent: Agent | null;
  onMessage?: (message: DistriChatMessage) => void;
  onError?: (error: Error) => void;
  // Ability to override metadata for the stream
  getMetadata?: () => Promise<Record<string, unknown>>;
  externalTools?: DistriBaseTool[];
  executionOptions?: ToolExecutionOptions;
  initialMessages?: (DistriChatMessage)[];
  /**
   * Whether the server has this thread. Default `true`. Pass `false` for a
   * thread id you just minted: nothing asks the server about it (no
   * pending-calls probe) until its first send makes it known.
   */
  threadKnown?: boolean;
  beforeSendMessage?: (msg: DistriMessage) => Promise<DistriMessage>;
  /**
   * Optional externally-owned store. `<Chat>` creates the store itself (it
   * needs `browser_session_id` from store state to build request metadata
   * before this hook runs) and passes it in. When omitted, `useChat` creates
   * and owns its own per-instance store.
   */
  store?: ChatStore;
}

export interface UseChatReturn {
  /**
   * The per-instance chat-state store backing this hook. `<Chat>` publishes it
   * through `ChatStoreContext` so renderer descendants can read reactive
   * slices. Standalone consumers can wrap their own UI with
   * `<ChatStoreContext.Provider value={store}>` if they use Distri renderers.
   */
  store: ChatStore;
  messages: (DistriChatMessage)[];
  isStreaming: boolean;
  /** First-class turn lifecycle state (`'idle' | 'working' | 'interrupting'`). */
  turnState: TurnState;
  activeTurnId: string | undefined;
  isWorking: boolean;
  isInterrupting: boolean;
  /** Deduplicated FIFO queue of follow-up messages waiting for the active turn to settle. */
  queuedMessages: QueuedMessage[];
  /** Explicit interrupt / send-now capability negotiation for the attached agent. */
  capabilities: TurnCapabilities;
  sendMessage: (content: string | DistriPart[], options?: SendMessageOptions) => Promise<void>;
  sendMessageStream: (content: string | DistriPart[], role?: 'user' | 'tool') => Promise<void>;
  /** Coordinated server + client mid-turn interrupt (`CancelTask` + `AbortController`). */
  interrupt: (options?: InterruptOptions) => Promise<boolean>;
  /** Atomic interrupt-and-redirect: cancels the active turn and dispatches immediately. */
  interruptAndSend: (content: string | DistriPart[], options?: SendMessageOptions) => Promise<void>;
  /** Alias for `interruptAndSend`. */
  sendNow: (content: string | DistriPart[], options?: SendMessageOptions) => Promise<void>;
  removeQueuedMessage: (id: string) => void;
  clearQueue: () => void;
  isLoading: boolean;
  error: Error | null;
  hasPendingToolCalls: () => boolean;
  stopStreaming: () => void;
  addMessage: (message: DistriChatMessage) => void;
  /**
   * Manually run compaction on the current task. Resolves with the typed
   * `CompactTaskResult` body the server returned — token counts are
   * available synchronously here, while the streaming
   * `context_compaction` event still arrives over the stream and updates
   * `useChatStateStore.compactionEvents` for observers that prefer the
   * event-driven path. Resolves with `undefined` when there is no
   * active task to compact.
   */
  compact: () => Promise<CompactTaskResult | undefined>;
}

export function useChat({
  threadId,
  onError,
  onTurnStart,
  onTurnEnd,
  onTurnAbort,
  getMetadata,
  agent,
  externalTools,
  beforeSendMessage,
  initialMessages,
  threadKnown,
  store: providedStore,
}: UseChatOptions): UseChatReturn {
  // Per-instance store: created once and owned by this hook (unless the caller
  // supplies one). Conversation state lives exactly as long as this hook
  // instance, so a `<Chat>` remount (e.g. `key={threadId}`) starts from an
  // empty store — no leaked messages or stuck `isStreaming` flags across threads.
  const [fallbackStore] = useState<ChatStore>(() => createChatStore());
  const store = providedStore ?? fallbackStore;

  // Send/stream/stop/compact orchestration lives in @distri/state's
  // ChatController (framework-agnostic). This hook owns only the
  // mutable-context sync (agent/threadId/tools/callbacks can change across
  // renders) and React lifecycle.
  const loadedFromServer = threadKnown !== false;
  const [controller] = useState(() => new ChatController(store, threadId, { threadKnown: loadedFromServer }));

  useEffect(() => {
    controller.setThreadId(threadId, { known: loadedFromServer });
  }, [controller, threadId, loadedFromServer]);

  useEffect(() => {
    controller.setAgent(agent);
  }, [controller, agent]);

  useEffect(() => {
    controller.setExternalTools(externalTools);
  }, [controller, externalTools]);

  useEffect(() => {
    controller.setCallbacks({ onError, onTurnStart, onTurnEnd, onTurnAbort, getMetadata, beforeSendMessage });
  }, [controller, onError, onTurnStart, onTurnEnd, onTurnAbort, getMetadata, beforeSendMessage]);

  const processMessage = useStore(store, state => state.processMessage);
  const clearAllStates = useStore(store, state => state.clearAllStates);
  const setError = useStore(store, state => state.setError);
  const setLoading = useStore(store, state => state.setLoading);
  const setStreaming = useStore(store, state => state.setStreaming);
  const setAgent = useStore(store, state => state.setAgent);
  const setResumeWithToolResult = useStore(store, state => state.setResumeWithToolResult);
  const hasPendingToolCalls = useStore(store, state => state.hasPendingToolCalls);
  const setStreamingIndicator = useStore(store, state => state.setStreamingIndicator);
  const setExternalTools = useStore(store, state => state.setExternalTools);
  const errorState = useStore(store, state => state.error);
  const messages = useStore(store, state => state.messages);

  useEffect(() => {
    if (externalTools && externalTools.length > 0) {
      setExternalTools(externalTools as DistriAnyTool[]);
    }
  }, [externalTools, setExternalTools]);

  const isLoading = useStore(store, state => state.isLoading);
  const isStreaming = useStore(store, state => state.isStreaming);
  const turnState = useStore(store, state => state.turnState);
  const activeTurnId = useStore(store, state => state.activeTurnId);
  const queuedMessages = useStore(store, state => state.queuedMessages);
  const isWorking = turnState === 'working';
  const isInterrupting = turnState === 'interrupting';
  const capabilities = useMemo<TurnCapabilities>(() => {
    if (!agent) {
      return { interrupt: false, sendNow: false, interruptReason: 'No agent connected' };
    }
    return { interrupt: true, sendNow: true, interruptReason: null };
  }, [agent]);

  // `initialMessages` is the thread's persisted history (fetched by the
  // parent via `useChatMessages`). It is **render-only** — we never pump
  // it into the live zustand store, because:
  //   * the server already loads thread history from its own DB when
  //     building the planner's context (so we don't need to ship it
  //     anywhere), and
  //   * a returning history fetch arriving mid-turn must not be allowed
  //     to clobber an in-flight optimistic user message or streaming
  //     response.
  // The display array is composed at return time as
  // `[...initialMessages, ...store.messages]`.

  // Rebuild the task tree from persisted history so reloaded threads still
  // group fork activity into SubTaskCards (messages carry taskId/parentTaskId).
  useEffect(() => {
    if (!initialMessages || initialMessages.length === 0) return;
    const links = initialMessages
      .map((m) => ({
        taskId: (m as { taskId?: string }).taskId as string,
        parentTaskId: (m as { parentTaskId?: string }).parentTaskId,
      }))
      .filter((l) => Boolean(l.taskId));
    if (links.length > 0) store.getState().hydrateTaskTree(links);
    store.getState().hydrateToolCalls(initialMessages);
  }, [initialMessages, store]);

  // Direct message processing
  const addMessage = useCallback((message: DistriChatMessage) => {
    // When manually adding messages, treat as non-stream by default
    processMessage(message, false);
  }, [processMessage]);

  // Set up the agent and tools in the store
  useEffect(() => {
    if (agent) {
      setAgent(agent);
    }
  }, [agent, setAgent]);

  // Durable runs: after a load (and whenever the agent, thread or tools
  // change), find the thread's pending client-tool calls and answer the ones
  // this chat has a tool for — claimed first, run once. A server without
  // durable runs, or a new thread not sent on yet, answers nothing and this
  // is a no-op.
  // Keyed on tool names, not the array: callers often pass a fresh array per render.
  const externalToolNames = (externalTools ?? []).map((t) => t.name).join(',');
  useEffect(() => {
    if (!agent) return;
    controller.recoverPendingCalls().catch((err) => {
      console.warn('[useChat] could not recover pending tool calls', err);
    });
  }, [controller, agent, threadId, externalToolNames, loadedFromServer]);

  // Store cleanup functions in refs to avoid dependency changes
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  cleanupRef.current = () => {
    setStreamingIndicator(undefined);
    setStreaming(false);
    setLoading(false);
  };

  // Abort the stream on unmount. React StrictMode runs this cleanup once right after mount and then the effect
  // again; disposing then would abort a message the first mount already sent (a chat that sends from
  // onChatInstanceReady, distri-cloud#203). So the dispose waits a tick, and an effect that comes back cancels it.
  const pendingDisposeRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (pendingDisposeRef.current !== undefined) {
      clearTimeout(pendingDisposeRef.current);
      pendingDisposeRef.current = undefined;
    }
    return () => {
      pendingDisposeRef.current = setTimeout(() => {
        pendingDisposeRef.current = undefined;
        controller.detach();
        // Claims still retrying (a 429) stop with the chat.
        store.getState().abortPendingClaims?.();
        // Clear any lingering streaming states on unmount
        cleanupRef.current?.();
      }, 0);
    };
  }, [controller]); // controller is stable for the lifetime of this hook instance

  // Signed in as someone else, switched workspace or signed out: claims still retrying
  // stop (they were the previous person's).
  useEffect(() => {
    const c = (agent as { client?: { onCredentialsChange?: (l: () => void) => () => void; credentialKey?: () => string } } | null)?.client;
    return c?.onCredentialsChange?.(() => {
      store.getState().abortPendingClaims?.();
      // Kept answers of someone else are never sent as the new person.
      const key = c.credentialKey?.();
      if (key !== undefined) store.getState().dropResendsOfOthers?.(key);
    });
  }, [agent, store]);

  // Reset state when agent changes
  const agentNameRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const prev = agentNameRef.current;
    const curr = agent?.name;
    if (prev === curr) return;

    // Only wipe on a true agent-to-agent transition. The first non-null
    // assignment (undefined → "agent_a") and any null reset are NOT
    // user-initiated agent switches; they're just async resolution from
    // `useAgent` arriving after the store has already been populated.
    // Wiping there clobbers in-flight optimistic / streaming state.
    if (prev !== undefined && curr !== undefined) {
      clearAllStates();
      setError(null);
    }
    agentNameRef.current = curr;
  }, [agent?.name, clearAllStates, setError]);

  // Reset state when threadId changes IN PLACE (consumer swaps threadId on a
  // persistent <Chat> without a remount). The first-mount case needs no reset:
  // this hook's store was just created empty by `createChatStore()`. The remount
  // case (`<Chat key={threadId}>`) is handled for free — a new key builds a new
  // hook instance with a fresh store, so the prior thread's state is already gone.
  const threadIdRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (threadIdRef.current !== undefined && threadIdRef.current !== threadId) {
      clearAllStates();
      setError(null);
      controller.dispose();
    }
    threadIdRef.current = threadId;
  }, [threadId, clearAllStates, setError, controller]);

  const sendMessage = useCallback((content: string | DistriPart[], options?: SendMessageOptions) => {
    return controller.sendMessage(content, options);
  }, [controller]);

  const sendMessageStream = useCallback((content: string | DistriPart[], role: 'user' | 'tool' = 'user') => {
    return controller.sendMessageStream(content, role);
  }, [controller]);

  // Register the tool-result resume path with the store: when a human-in-the-loop
  // checkpoint tool is answered AFTER its pending call timed out (agent turn
  // ended), the store delivers the answer as a fresh `role:'tool'` message via
  // this instead of failing on `/complete-tool`.
  useEffect(() => {
    setResumeWithToolResult((parts) => sendMessageStream(parts, 'tool'));
    return () => setResumeWithToolResult(undefined);
  }, [setResumeWithToolResult, sendMessageStream]);

  const stopStreaming = useCallback(() => {
    controller.stopStreaming();
  }, [controller]);

  const interrupt = useCallback((options?: InterruptOptions) => {
    return controller.interrupt(options);
  }, [controller]);

  const interruptAndSend = useCallback((content: string | DistriPart[], options?: SendMessageOptions) => {
    return controller.interruptAndSend(content, options);
  }, [controller]);

  const sendNow = useCallback((content: string | DistriPart[], options?: SendMessageOptions) => {
    return controller.sendNow(content, options);
  }, [controller]);

  const removeQueuedMessage = useCallback((id: string) => {
    controller.removeQueuedMessage(id);
  }, [controller]);

  const clearQueue = useCallback(() => {
    controller.clearQueue();
  }, [controller]);

  const compact = useCallback((): Promise<CompactTaskResult | undefined> => {
    return controller.compact();
  }, [controller]);

  // Combined display array: persisted history (from parent) first, live
  // optimistic + streamed messages from the store after. Memoised so
  // downstream effects keyed on `messages` don't fire on every render.
  const displayedMessages = useMemo(
    () => (initialMessages && initialMessages.length > 0
      ? [...initialMessages, ...messages]
      : messages),
    [initialMessages, messages],
  );

  return {
    store,
    isStreaming,
    turnState,
    activeTurnId,
    isWorking,
    isInterrupting,
    queuedMessages,
    capabilities,
    messages: displayedMessages,
    sendMessage,
    sendMessageStream,
    interrupt,
    interruptAndSend,
    sendNow,
    removeQueuedMessage,
    clearQueue,
    isLoading,
    error: errorState,
    hasPendingToolCalls,
    stopStreaming,
    addMessage,
    compact,
  };
}
