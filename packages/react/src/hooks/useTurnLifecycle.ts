import { useEffect, useRef } from 'react';
import { useStore } from 'zustand';
import type { TurnLifecycleEvent, TurnLifecycleHooks, TurnState } from '@distri/core';
import type { ChatStore, QueuedMessage } from '@distri/state';

export interface UseTurnLifecycleResult {
  turnState: TurnState;
  activeTurnId: string | undefined;
  isWorking: boolean;
  isInterrupting: boolean;
  queuedMessages: QueuedMessage[];
  lastTurnEvent: TurnLifecycleEvent | undefined;
}

/**
 * Reactive subscription to a chat store's turn lifecycle state (`idle` / `working` /
 * `interrupting`), deduplicated `queuedMessages`, and optional `onTurnStart` /
 * `onTurnEnd` / `onTurnAbort` hooks.
 */
export function useTurnLifecycle(
  store: ChatStore,
  hooks?: TurnLifecycleHooks,
): UseTurnLifecycleResult {
  const turnState = useStore(store, (s) => s.turnState);
  const activeTurnId = useStore(store, (s) => s.activeTurnId);
  const queuedMessages = useStore(store, (s) => s.queuedMessages);
  const lastTurnEvent = useStore(store, (s) => s.lastTurnEvent);

  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;
  const seenRef = useRef<TurnLifecycleEvent | undefined>(undefined);

  useEffect(() => {
    if (!lastTurnEvent || lastTurnEvent === seenRef.current) return;
    seenRef.current = lastTurnEvent;
    if (lastTurnEvent.stopReason === 'cancelled') {
      hooksRef.current?.onTurnAbort?.(lastTurnEvent);
    } else if (lastTurnEvent.stopReason !== undefined) {
      hooksRef.current?.onTurnEnd?.(lastTurnEvent);
    } else {
      hooksRef.current?.onTurnStart?.(lastTurnEvent);
    }
  }, [lastTurnEvent]);

  return {
    turnState,
    activeTurnId,
    isWorking: turnState === 'working',
    isInterrupting: turnState === 'interrupting',
    queuedMessages,
    lastTurnEvent,
  };
}
