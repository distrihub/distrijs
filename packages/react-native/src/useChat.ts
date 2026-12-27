import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  Agent,
  CompactTaskResult,
  DistriBaseTool,
  DistriChatMessage,
  DistriMessage,
  DistriPart,
  ToolExecutionOptions,
  TurnCapabilities,
  TurnLifecycleHooks,
  TurnState,
} from '@distri/core';
import { ChatController, InterruptOptions, QueuedMessage, SendMessageOptions, createChatStore } from '@distri/state';
import type { ChatStore, DistriAnyTool } from '@distri/state';

export type { SendMessageOptions, InterruptOptions, QueuedMessage } from '@distri/state';

export interface UseChatOptions extends TurnLifecycleHooks {
  threadId: string;
  agent: Agent | null;
  onMessage?: (message: DistriChatMessage) => void;
  onError?: (error: Error) => void;
  getMetadata?: () => Promise<Record<string, unknown>>;
  externalTools?: DistriBaseTool[];
  executionOptions?: ToolExecutionOptions;
  initialMessages?: DistriChatMessage[];
  beforeSendMessage?: (message: DistriMessage) => Promise<DistriMessage>;
  store?: ChatStore;
  /**
   * Whether the server has this thread. Default `true`. Pass `false` for a
   * thread id you just minted: nothing asks the server about it (no
   * pending-calls probe) until its first send makes it known.
   */
  threadKnown?: boolean;
}

export interface UseChatReturn {
  store: ChatStore;
  messages: DistriChatMessage[];
  isStreaming: boolean;
  turnState: TurnState;
  activeTurnId: string | undefined;
  isWorking: boolean;
  isInterrupting: boolean;
  queuedMessages: QueuedMessage[];
  capabilities: TurnCapabilities;
  sendMessage: (content: string | DistriPart[], options?: SendMessageOptions) => Promise<void>;
  sendMessageStream: (content: string | DistriPart[], role?: 'user' | 'tool') => Promise<void>;
  interrupt: (options?: InterruptOptions) => Promise<boolean>;
  interruptAndSend: (content: string | DistriPart[], options?: SendMessageOptions) => Promise<void>;
  sendNow: (content: string | DistriPart[], options?: SendMessageOptions) => Promise<void>;
  removeQueuedMessage: (id: string) => void;
  clearQueue: () => void;
  isLoading: boolean;
  error: Error | null;
  hasPendingToolCalls: () => boolean;
  stopStreaming: () => void;
  addMessage: (message: DistriChatMessage) => void;
  compact: () => Promise<CompactTaskResult | undefined>;
}

/** React Native adapter around the same ChatController used by @distri/react. */
export function useChat({
  threadId,
  agent,
  onMessage,
  onError,
  onTurnStart,
  onTurnEnd,
  onTurnAbort,
  getMetadata,
  externalTools,
  beforeSendMessage,
  initialMessages,
  store: providedStore,
  threadKnown,
}: UseChatOptions): UseChatReturn {
  const [ownedStore] = useState<ChatStore>(() => createChatStore());
  const store = providedStore ?? ownedStore;
  const loadedFromServer = threadKnown !== false;
  const [controller] = useState(() => new ChatController(store, threadId, { threadKnown: loadedFromServer }));

  useEffect(() => controller.setThreadId(threadId, { known: loadedFromServer }), [controller, threadId, loadedFromServer]);
  useEffect(() => controller.setAgent(agent), [controller, agent]);
  useEffect(() => controller.setExternalTools(externalTools), [controller, externalTools]);
  useEffect(() => controller.setCallbacks({ onError, onTurnStart, onTurnEnd, onTurnAbort, getMetadata, beforeSendMessage }), [
    controller,
    onError,
    onTurnStart,
    onTurnEnd,
    onTurnAbort,
    getMetadata,
    beforeSendMessage,
  ]);

  const processMessage = useStore(store, state => state.processMessage);
  const clearAllStates = useStore(store, state => state.clearAllStates);
  const setError = useStore(store, state => state.setError);
  const setLoading = useStore(store, state => state.setLoading);
  const setStreaming = useStore(store, state => state.setStreaming);
  const setAgent = useStore(store, state => state.setAgent);
  const setExternalTools = useStore(store, state => state.setExternalTools);
  const setResumeWithToolResult = useStore(store, state => state.setResumeWithToolResult);
  const hasPendingToolCalls = useStore(store, state => state.hasPendingToolCalls);
  const messages = useStore(store, state => state.messages);
  const error = useStore(store, state => state.error);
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

  // The shared controller sends external tool definitions to the server, but
  // the shared store also needs their handlers to execute streamed client tools.
  useEffect(() => setExternalTools((externalTools ?? []) as DistriAnyTool[]), [externalTools, setExternalTools]);

  useEffect(() => {
    if (agent) setAgent(agent);
  }, [agent, setAgent]);

  // Durable runs: after a load (and whenever the agent, thread or tools
  // change), find the thread's pending client-tool calls and answer the ones
  // this chat has a tool for (claimed first, run once), then follow the
  // parked run. The same effect as @distri/react's useChat. A server without
  // durable runs, or a new thread not sent on yet, answers nothing.
  // Keyed on tool names, not the array: callers often pass a fresh array per render.
  const externalToolNames = (externalTools ?? []).map((t) => t.name).join(',');
  useEffect(() => {
    if (!agent) return;
    controller.recoverPendingCalls().catch((err) => {
      console.warn('[useChat] could not recover pending tool calls', err);
    });
  }, [controller, agent, threadId, externalToolNames, loadedFromServer]);

  useEffect(() => {
    if (!initialMessages?.length) return;
    const links = initialMessages
      .map(message => ({
        taskId: (message as { taskId?: string }).taskId,
        parentTaskId: (message as { parentTaskId?: string }).parentTaskId,
      }))
      .filter(link => Boolean(link.taskId)) as { taskId: string; parentTaskId?: string }[];
    if (links.length) store.getState().hydrateTaskTree(links);
    store.getState().hydrateToolCalls(initialMessages);
  }, [initialMessages, store]);

  useEffect(() => () => {
    controller.detach();
    setTimeout(() => {
      store.getState().setStreamingIndicator(undefined);
      setStreaming(false);
      setLoading(false);
    }, 0);
  }, [controller, setLoading, setStreaming, store]);

  const previousAgentName = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = previousAgentName.current;
    const current = agent?.name;
    if (previous !== undefined && current !== undefined && previous !== current) {
      clearAllStates();
      setError(null);
    }
    previousAgentName.current = current;
  }, [agent?.name, clearAllStates, setError]);

  const previousThreadId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousThreadId.current !== undefined && previousThreadId.current !== threadId) {
      clearAllStates();
      setError(null);
      controller.dispose();
    }
    previousThreadId.current = threadId;
  }, [threadId, clearAllStates, setError, controller]);

  const addMessage = useCallback((message: DistriChatMessage) => processMessage(message, false), [processMessage]);
  const sendMessage = useCallback((content: string | DistriPart[], options?: SendMessageOptions) => (
    controller.sendMessage(content, options)
  ), [controller]);
  const sendMessageStream = useCallback((content: string | DistriPart[], role: 'user' | 'tool' = 'user') => (
    controller.sendMessageStream(content, role)
  ), [controller]);

  useEffect(() => {
    setResumeWithToolResult(parts => sendMessageStream(parts, 'tool'));
    return () => setResumeWithToolResult(undefined);
  }, [sendMessageStream, setResumeWithToolResult]);

  const stopStreaming = useCallback(() => controller.stopStreaming(), [controller]);
  const interrupt = useCallback((options?: InterruptOptions) => controller.interrupt(options), [controller]);
  const interruptAndSend = useCallback((content: string | DistriPart[], options?: SendMessageOptions) => (
    controller.interruptAndSend(content, options)
  ), [controller]);
  const sendNow = useCallback((content: string | DistriPart[], options?: SendMessageOptions) => (
    controller.sendNow(content, options)
  ), [controller]);
  const removeQueuedMessage = useCallback((id: string) => controller.removeQueuedMessage(id), [controller]);
  const clearQueue = useCallback(() => controller.clearQueue(), [controller]);
  const compact = useCallback(() => controller.compact(), [controller]);
  const visibleMessages = initialMessages?.length ? [...initialMessages, ...messages] : messages;

  useEffect(() => {
    if (!onMessage) return;
    let count = store.getState().messages.length;
    return store.subscribe(state => {
      if (state.messages.length > count) {
        count = state.messages.length;
      onMessage(state.messages[state.messages.length - 1]);
      }
    });
  }, [onMessage, store]);

  return {
    store,
    messages: visibleMessages,
    isStreaming,
    turnState,
    activeTurnId,
    isWorking,
    isInterrupting,
    queuedMessages,
    capabilities,
    sendMessage,
    sendMessageStream,
    interrupt,
    interruptAndSend,
    sendNow,
    removeQueuedMessage,
    clearQueue,
    isLoading,
    error,
    hasPendingToolCalls,
    stopStreaming,
    addMessage,
    compact,
  };
}
