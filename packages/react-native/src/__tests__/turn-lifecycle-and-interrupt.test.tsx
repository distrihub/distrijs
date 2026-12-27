import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, fireEvent, waitFor } from '@testing-library/react';
import type { Agent, DistriChatMessage } from '@distri/core';
import { DistriThemeProvider } from '../theme';
import { ChatInput } from '../ChatInput';
import { useChat } from '../useChat';
import { useTurnLifecycle } from '../useTurnLifecycle';

vi.mock('react-native', async () => import('./react-native.mock'));
afterEach(cleanup);

function Harness({
  agent,
  onReady,
  onTurnStart,
  onTurnAbort,
}: {
  agent: Agent;
  onReady: (api: ReturnType<typeof useChat>) => void;
  onTurnStart?: () => void;
  onTurnAbort?: () => void;
}) {
  const chat = useChat({ threadId: 'th-rn', agent, onTurnStart, onTurnAbort });
  useTurnLifecycle(chat.store);
  onReady(chat);
  return null;
}

describe('@distri/react-native turn lifecycle & interrupt controls', () => {
  it('exposes capabilities, interrupt, sendNow and queuedMessages in useChat', async () => {
    const cancelTask = vi.fn(async () => {});
    const onTurnStart = vi.fn();
    const onTurnAbort = vi.fn();

    const agent = {
      id: 'assistant',
      name: 'assistant',
      ref: 'assistant',
      client: { ensureAccessToken: vi.fn(async () => {}) },
      cancelTask,
      invokeStream: vi.fn(async (_params, _tools, _hooks, options) => {
        return (async function* (): AsyncGenerator<DistriChatMessage> {
          yield { type: 'turn_started', taskId: 'rn-task-1', data: { turnId: 'rn-task-1' } };
          yield { type: 'run_started', taskId: 'rn-task-1', data: { taskId: 'rn-task-1' } };
          await new Promise<void>((resolve) => {
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        })();
      }),
    } as unknown as Agent;

    let latest!: ReturnType<typeof useChat>;
    render(
      <Harness
        agent={agent}
        onReady={(api) => { latest = api; }}
        onTurnStart={onTurnStart}
        onTurnAbort={onTurnAbort}
      />,
    );

    expect(latest.capabilities).toEqual({ interrupt: true, sendNow: true, interruptReason: null });

    const sending = latest.sendMessage('hello native');
    await waitFor(() => expect(latest.isWorking).toBe(true));
    expect(onTurnStart).toHaveBeenCalledTimes(1);

    await latest.sendMessage('queued native');
    await waitFor(() => expect(latest.queuedMessages).toHaveLength(1));

    await latest.interrupt({ flushQueue: false });
    await sending;

    expect(cancelTask).toHaveBeenCalledWith('rn-task-1');
    expect(onTurnAbort).toHaveBeenCalledTimes(1);
    expect(latest.turnState).toBe('idle');
  });

  it('ChatInput shows Send immediately (⚡) and Interrupt controls while working with draft text', () => {
    const onSend = vi.fn();
    const onSendNow = vi.fn();
    const onInterrupt = vi.fn();

    const { getByLabelText } = render(
      <DistriThemeProvider>
        <ChatInput
          onSend={onSend}
          onSendNow={onSendNow}
          onInterrupt={onInterrupt}
          isWorking
          capabilities={{ interrupt: true, sendNow: true, interruptReason: null }}
        />
      </DistriThemeProvider>,
    );

    fireEvent.change(getByLabelText('Chat message'), { target: { value: 'redirect now' } });
    fireEvent.click(getByLabelText('Send immediately'));
    expect(onSendNow).toHaveBeenCalledWith('redirect now');

    fireEvent.click(getByLabelText('Stop generation'));
    expect(onInterrupt).toHaveBeenCalledTimes(1);
  });
});
