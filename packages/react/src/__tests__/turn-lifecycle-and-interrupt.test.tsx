import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { Agent, DistriChatMessage } from '@distri/core';
import { useChat } from '../useChat';
import { useTurnLifecycle } from '../hooks/useTurnLifecycle';
import { RunBar } from '../components/RunBar';

function makeStreamingAgent() {
  const cancelTask = vi.fn(async () => {});
  let releaseFirst: (() => void) | undefined;
  let calls = 0;

  const agent = {
    id: 'assistant',
    name: 'assistant',
    ref: 'assistant',
    client: { ensureAccessToken: vi.fn(async () => {}) },
    cancelTask,
    invokeStream: vi.fn(async (_params, _tools, _hooks, options) => {
      calls += 1;
      const idx = calls;
      return (async function* (): AsyncGenerator<DistriChatMessage> {
        yield {
          type: 'turn_started',
          taskId: `task-${idx}`,
          threadId: 'th-react',
          data: { turnId: `task-${idx}`, threadId: 'th-react' },
        };
        yield { type: 'run_started', taskId: `task-${idx}`, data: { taskId: `task-${idx}` } };
        if (idx === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        if (!options?.signal?.aborted) {
          yield {
            type: 'turn_ended',
            taskId: `task-${idx}`,
            threadId: 'th-react',
            data: { turnId: `task-${idx}`, success: true, stopReason: 'completed' },
          };
          yield {
            type: 'run_finished',
            taskId: `task-${idx}`,
            final: true,
            data: { taskId: `task-${idx}`, success: true },
          };
        }
      })();
    }),
  } as unknown as Agent;

  return { agent, cancelTask, releaseFirst: () => releaseFirst?.() };
}

describe('@distri/react turn lifecycle, interrupt & RunBar', () => {
  it('exposes turnState, capabilities, queuedMessages, interrupt and sendNow via useChat + useTurnLifecycle', async () => {
    const { agent, cancelTask } = makeStreamingAgent();
    const onTurnStart = vi.fn();
    const onTurnAbort = vi.fn();

    const { result } = renderHook(() => {
      const chat = useChat({
        threadId: 'th-react',
        agent,
        onTurnStart,
        onTurnAbort,
      });
      const lifecycle = useTurnLifecycle(chat.store);
      return { chat, lifecycle };
    });

    expect(result.current.chat.capabilities).toEqual({
      interrupt: true,
      sendNow: true,
      interruptReason: null,
    });
    expect(result.current.lifecycle.turnState).toBe('idle');

    let sendPromise!: Promise<void>;
    act(() => {
      sendPromise = result.current.chat.sendMessage('first turn');
    });

    await vi.waitFor(() => expect(result.current.chat.isWorking).toBe(true));
    expect(result.current.lifecycle.isWorking).toBe(true);
    await vi.waitFor(() => expect(onTurnStart).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.chat.sendMessage('queued turn');
    });
    expect(result.current.chat.queuedMessages).toHaveLength(1);
    expect(result.current.chat.queuedMessages[0].displayText).toBe('queued turn');

    await act(async () => {
      await result.current.chat.interrupt({ flushQueue: false });
      await sendPromise;
    });

    expect(cancelTask).toHaveBeenCalledWith('task-1');
    expect(onTurnAbort).toHaveBeenCalledTimes(1);
    expect(result.current.chat.turnState).toBe('idle');
    expect(result.current.chat.error).toBeNull();
  });

  it('RunBar renders working state, Interrupt button, and queued Send now / Remove actions', () => {
    const onInterrupt = vi.fn();
    const onSendQueuedNow = vi.fn();
    const onRemoveQueued = vi.fn();
    const queued = [
      {
        id: 'q1',
        idempotencyKey: 'k1',
        content: 'switch to plan B',
        displayText: 'switch to plan B',
        enqueuedAt: 1000,
      },
    ];

    render(
      <RunBar
        turnState="working"
        queuedMessages={queued}
        capabilities={{ interrupt: true, sendNow: true, interruptReason: null }}
        onInterrupt={onInterrupt}
        onSendQueuedNow={onSendQueuedNow}
        onRemoveQueued={onRemoveQueued}
      />,
    );

    expect(screen.getByTestId('distri-run-bar')).toBeTruthy();
    fireEvent.click(screen.getByTestId('distri-interrupt-button'));
    expect(onInterrupt).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('distri-send-queued-now-q1'));
    expect(onSendQueuedNow).toHaveBeenCalledWith(queued[0]);

    fireEvent.click(screen.getByLabelText('Remove queued message'));
    expect(onRemoveQueued).toHaveBeenCalledWith('q1');
  });
});
