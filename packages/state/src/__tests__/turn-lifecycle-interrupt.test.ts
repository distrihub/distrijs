import { describe, expect, it, vi } from 'vitest';
import { Agent, DistriChatMessage, TurnLifecycleEvent } from '@distri/core';
import { ChatController } from '../chat/ChatController';
import {
  createChatStore,
  enqueueUniqueMessage,
  promoteRedirectMessage,
  QueuedMessage,
} from '../chat/chatStore';

function makeQueued(text: string, idempotencyKey = `key-${text}`, id = `id-${text}`): QueuedMessage {
  return {
    id,
    idempotencyKey,
    content: text,
    displayText: text,
    enqueuedAt: 1000,
  };
}

describe('Queue deduplication helpers', () => {
  it('enqueueUniqueMessage skips duplicates of active turn or queued entries', () => {
    const q1 = enqueueUniqueMessage([], makeQueued('hello'), 'hello');
    expect(q1.added).toBe(false);
    expect(q1.queue).toHaveLength(0);

    const q2 = enqueueUniqueMessage([], makeQueued('first', 'k1'), 'active');
    expect(q2.added).toBe(true);

    const q3 = enqueueUniqueMessage(q2.queue, makeQueued('  first  ', 'k2'), 'active');
    expect(q3.added).toBe(false);

    const q4 = enqueueUniqueMessage(q2.queue, makeQueued('different', 'k1'), 'active');
    expect(q4.added).toBe(false);

    const q5 = enqueueUniqueMessage(q2.queue, makeQueued('second', 'k2'), 'active');
    expect(q5.added).toBe(true);
    expect(q5.queue.map((m) => m.displayText)).toEqual(['first', 'second']);
  });

  it('promoteRedirectMessage moves redirect to front without leaving duplicates', () => {
    const base = [makeQueued('first', 'k1', 'id1'), makeQueued('second', 'k2', 'id2')];
    const promoted = promoteRedirectMessage(base, makeQueued('second', 'k3', 'id3'));
    expect(promoted.map((m) => m.displayText)).toEqual(['second', 'first']);
  });
});

describe('ChatController turn lifecycle, coordinated interrupt & sendNow', () => {
  it('fires onTurnStart and onTurnEnd exactly once when both turn_* and run_* arrive', async () => {
    const onTurnStart = vi.fn<(e: TurnLifecycleEvent) => void>();
    const onTurnEnd = vi.fn<(e: TurnLifecycleEvent) => void>();
    const onTurnAbort = vi.fn<(e: TurnLifecycleEvent) => void>();

    const agent = {
      id: 'assistant',
      ref: 'assistant',
      client: { ensureAccessToken: vi.fn(async () => {}) },
      cancelTask: vi.fn(async () => {}),
      invokeStream: vi.fn(async () => {
        return (async function* (): AsyncGenerator<DistriChatMessage> {
          yield { type: 'turn_started', taskId: 'task-1', threadId: 'th-1', data: { turnId: 'task-1', threadId: 'th-1' } };
          yield { type: 'run_started', taskId: 'task-1', threadId: 'th-1', data: { taskId: 'task-1' } };
          yield { type: 'turn_ended', taskId: 'task-1', threadId: 'th-1', data: { turnId: 'task-1', threadId: 'th-1', success: true, stopReason: 'completed' } };
          yield { type: 'run_finished', taskId: 'task-1', threadId: 'th-1', final: true, data: { taskId: 'task-1', success: true } };
        })();
      }),
    } as unknown as Agent;

    const store = createChatStore();
    const controller = new ChatController(store, 'th-1');
    controller.setAgent(agent);
    controller.setCallbacks({ onTurnStart, onTurnEnd, onTurnAbort });

    await controller.sendMessage('hello');

    expect(onTurnStart).toHaveBeenCalledTimes(1);
    expect(onTurnEnd).toHaveBeenCalledTimes(1);
    expect(onTurnEnd.mock.calls[0][0]).toMatchObject({ success: true, stopReason: 'completed' });
    expect(onTurnAbort).not.toHaveBeenCalled();
    expect(store.getState().turnState).toBe('idle');
    expect(store.getState().error).toBeNull();
  });

  it('interrupt() coordinates server cancelTask + AbortController, sets no error, and drains queued message', async () => {
    const onTurnAbort = vi.fn<(e: TurnLifecycleEvent) => void>();
    const onError = vi.fn();
    const cancelTask = vi.fn(async () => {});
    const dispatchedPrompts: string[] = [];
    let firstSignal: AbortSignal | undefined;

    const agent = {
      id: 'assistant',
      ref: 'assistant',
      client: { ensureAccessToken: vi.fn(async () => {}) },
      cancelTask,
      invokeStream: vi.fn(async (params, _tools, _hooks, options) => {
        const text = (params.message.parts?.[0] as { text?: string })?.text ?? '';
        dispatchedPrompts.push(text);
        if (dispatchedPrompts.length === 1) {
          firstSignal = options?.signal;
          return (async function* (): AsyncGenerator<DistriChatMessage> {
            yield { type: 'turn_started', taskId: 'task-1', threadId: 'th-1', data: { turnId: 'task-1', threadId: 'th-1' } };
            yield { type: 'run_started', taskId: 'task-1', threadId: 'th-1', data: { taskId: 'task-1' } };
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
          })();
        }
        return (async function* (): AsyncGenerator<DistriChatMessage> {
          yield { type: 'turn_started', taskId: 'task-2', threadId: 'th-1', data: { turnId: 'task-2', threadId: 'th-1' } };
          yield { type: 'run_finished', taskId: 'task-2', threadId: 'th-1', final: true, data: { taskId: 'task-2', success: true } };
        })();
      }),
    } as unknown as Agent;

    const store = createChatStore();
    const controller = new ChatController(store, 'th-1');
    controller.setAgent(agent);
    controller.setCallbacks({ onTurnAbort, onError });

    const firstTurn = controller.sendMessage('slow task');
    await vi.waitFor(() => expect(store.getState().currentTaskId).toBe('task-1'));
    expect(store.getState().turnState).toBe('working');

    // Queue while working (duplicate is ignored)
    await controller.sendMessage('follow up');
    await controller.sendMessage('follow up');
    expect(store.getState().queuedMessages).toHaveLength(1);

    const interrupted = await controller.interrupt();
    await firstTurn;

    expect(interrupted).toBe(true);
    expect(cancelTask).toHaveBeenCalledWith('task-1');
    expect(firstSignal?.aborted).toBe(true);
    expect(onTurnAbort).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(store.getState().error).toBeNull();
    expect(store.getState().tasks.get('task-1')?.status).toBe('canceled');

    // Queued follow-up drains automatically right after interrupt
    await vi.waitFor(() => expect(dispatchedPrompts).toEqual(['slow task', 'follow up']));
    expect(store.getState().queuedMessages).toHaveLength(0);
    await vi.waitFor(() => expect(store.getState().turnState).toBe('idle'));
  });

  it('interruptAndSend() cancels active task, removes queued duplicate, and sends delivery_mode=interrupt', async () => {
    const cancelTask = vi.fn(async () => {});
    const receivedMeta: Array<Record<string, unknown>> = [];

    const agent = {
      id: 'assistant',
      ref: 'assistant',
      client: { ensureAccessToken: vi.fn(async () => {}) },
      cancelTask,
      invokeStream: vi.fn(async (params, _tools, _hooks, options) => {
        receivedMeta.push((params.metadata ?? {}) as Record<string, unknown>);
        if (receivedMeta.length === 1) {
          return (async function* (): AsyncGenerator<DistriChatMessage> {
            yield { type: 'run_started', taskId: 'task-old', threadId: 'th-1', data: { taskId: 'task-old' } };
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
          })();
        }
        return (async function* (): AsyncGenerator<DistriChatMessage> {
          yield { type: 'turn_started', taskId: 'task-new', threadId: 'th-1', data: { turnId: 'task-new', threadId: 'th-1' } };
          yield { type: 'turn_ended', taskId: 'task-new', threadId: 'th-1', data: { turnId: 'task-new', success: true, stopReason: 'completed' } };
          yield { type: 'run_finished', taskId: 'task-new', threadId: 'th-1', final: true, data: { taskId: 'task-new', success: true } };
        })();
      }),
    } as unknown as Agent;

    const store = createChatStore();
    const controller = new ChatController(store, 'th-1');
    controller.setAgent(agent);

    const firstTurn = controller.sendMessage('initial');
    await vi.waitFor(() => expect(store.getState().currentTaskId).toBe('task-old'));

    // Queue same message, then redirect with it via sendNow
    await controller.sendMessage('urgent pivot');
    expect(store.getState().queuedMessages).toHaveLength(1);

    await controller.sendNow('urgent pivot');
    await firstTurn;

    expect(cancelTask).toHaveBeenCalledWith('task-old');
    expect(receivedMeta).toHaveLength(2);
    expect(receivedMeta[1]).toMatchObject({
      delivery_mode: 'interrupt',
      interrupt_task_id: 'task-old',
      'https://distri.dev/a2a/extensions/delivery/v1': { mode: 'interrupt' },
    });
    expect(store.getState().queuedMessages).toHaveLength(0);
    expect(store.getState().turnState).toBe('idle');
  });

  it('handles root run_error with code (and legacy CANCELLED) cleanly without stranding streaming state', () => {
    const store = createChatStore();
    store.getState().processMessage({ type: 'run_started', taskId: 'root-1', data: { taskId: 'root-1' } }, true);
    expect(store.getState().isStreaming).toBe(true);
    expect(store.getState().turnState).toBe('working');

    // Legacy server sending run_error { code: 'CANCELLED' } on root task
    store.getState().processMessage(
      { type: 'run_error', taskId: 'root-1', data: { message: 'Task cancelled', code: 'CANCELLED' } },
      true,
    );
    expect(store.getState().isStreaming).toBe(false);
    expect(store.getState().turnState).toBe('idle');
    expect(store.getState().currentTaskId).toBeUndefined();
    expect(store.getState().tasks.get('root-1')?.status).toBe('canceled');
  });
});
