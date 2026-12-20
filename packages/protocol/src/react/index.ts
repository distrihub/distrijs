/**
 * `@distri/protocol/react`: the store as hooks. No DOM and no UI, so the same
 * hooks serve React on the web and React Native.
 */
import { createContext, createElement, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ProtocolSession } from '../session';
import {
  askTakesAnswer, openAsksNow, selectDeliveryTrail, selectMessages, selectOpenAsks, selectStream, selectThread,
  type AskView, type DeliveryTrail, type MessageView, type ProtocolState, type ProtocolStore, type StreamState, type ThreadView,
} from '../store';
import { defaultTimers } from '../transport';

const SessionContext = createContext<ProtocolSession | null>(null);

export interface ProtocolProviderProps {
  session: ProtocolSession;
  children?: ReactNode;
}

/** Gives a session to the hooks below. Starting and stopping it is the app's: `session.start()`, `session.stop()`. */
export function ProtocolProvider({ session, children }: ProtocolProviderProps) {
  return createElement(SessionContext.Provider, { value: session }, children);
}

export function useProtocolSession(): ProtocolSession {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useProtocolSession: no <ProtocolProvider> above this component');
  return session;
}

function useStoreOrContext(store?: ProtocolStore): ProtocolStore {
  const session = useContext(SessionContext);
  const found = store ?? session?.store;
  if (!found) throw new Error('@distri/protocol/react: pass a store, or render inside <ProtocolProvider>');
  return found;
}

/**
 * A part of the state. The selector must return a part of the state as it is
 * (not a new object each time), as the `select*` functions do.
 */
export function useProtocolState<T>(selector: (state: ProtocolState) => T, store?: ProtocolStore): T {
  const s = useStoreOrContext(store);
  const get = () => selector(s.getState());
  return useSyncExternalStore(s.subscribe, get, get);
}

export interface ThreadListEntry extends ThreadView {
  id: string;
}

/** My threads, in order, each with its unread count. */
export function useThreads(store?: ProtocolStore): ThreadListEntry[] {
  const threads = useProtocolState((state) => state.threads, store);
  const order = useProtocolState((state) => state.threadOrder, store);
  return useMemo(() => order.filter((id) => id in threads).map((id) => ({ id, ...threads[id] })), [threads, order]);
}

export function useThread(contextId: string, store?: ProtocolStore): ThreadView | undefined {
  const selector = useMemo(() => selectThread(contextId), [contextId]);
  return useProtocolState(selector, store);
}

/** A thread's messages in order, with edits, deletes and reactions applied. */
export function useMessages(contextId: string, store?: ProtocolStore): MessageView[] {
  const selector = useMemo(() => selectMessages(contextId), [contextId]);
  return useProtocolState(selector, store);
}

/** How far a message I sent has got, in delivery/v1's states (`deliveryStep` gives a screen's word for one). */
export function useDeliveryTrail(messageId: string, store?: ProtocolStore): DeliveryTrail | undefined {
  const selector = useMemo(() => selectDeliveryTrail(messageId), [messageId]);
  return useProtocolState(selector, store);
}

/** The longest a timer waits (a larger number fires at once). */
const LONGEST_WAIT_MS = 2 ** 31 - 1;

/**
 * The asks the hub says I may answer, that nobody has answered yet and whose
 * time is not over: one leaves the list as its `expiresAt` comes, whether or
 * not the hub has marked it closed.
 */
export function useOpenAsks(store?: ProtocolStore): AskView[] {
  const all = useProtocolState(selectOpenAsks, store);
  // Counts the times one ran out, so that the list is made again.
  const [ended, setEnded] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const ends = all.filter((ask) => ask.expiresAt !== undefined && askTakesAnswer(ask, now)).map((ask) => Date.parse(ask.expiresAt ?? '')).filter((at) => !Number.isNaN(at));
    if (ends.length === 0) return undefined;
    const timer = defaultTimers.setTimeout(() => setEnded((n) => n + 1), Math.min(Math.min(...ends) - now, LONGEST_WAIT_MS));
    return () => defaultTimers.clearTimeout(timer);
  }, [all, ended]);
  return useMemo(() => openAsksNow({ openAsks: all }, Date.now()), [all, ended]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** The thread stream: its status, and whether the hub said this reader lagged. */
export function useStreamState(store?: ProtocolStore): StreamState {
  return useProtocolState(selectStream, store);
}
