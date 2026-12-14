import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent, DistriClient } from '@distri/core';
import { useChat } from '../useChat';

async function* emptyStream(): AsyncGenerator<never> {}

function makeAgent(invokeStream = vi.fn(async () => emptyStream())): Agent {
  return {
    name: 'native-agent',
    client: { ensureAccessToken: vi.fn(async () => {}) },
    invokeStream,
  } as unknown as Agent;
}

describe('useChat parity with @distri/react', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('adds the optimistic user message and forwards per-send metadata', async () => {
    const invokeStream = vi.fn(async () => emptyStream());
    const agent = makeAgent(invokeStream);
    const { result } = renderHook(() => useChat({ threadId: 'thread-1', agent }));

    await act(async () => {
      await result.current.sendMessage('hello from native', {
        metadata: { load_skills: ['mobile_chat'] },
      });
    });

    expect(invokeStream).toHaveBeenCalledOnce();
    expect(invokeStream.mock.calls[0][0]).toMatchObject({
      metadata: { load_skills: ['mobile_chat'] },
    });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({ role: 'user' });
  });

  it('keeps persisted initial messages separate from the live store', () => {
    const initialMessage = DistriClient.initDistriMessage('assistant', [{ part_type: 'text', data: 'history' }]);
    const { result } = renderHook(() => useChat({
      threadId: 'thread-2',
      agent: null,
      initialMessages: [initialMessage],
    }));

    expect(result.current.messages).toEqual([initialMessage]);
    expect(result.current.store.getState().messages).toEqual([]);
  });

  it('recovers pending tool calls on load, as @distri/react does (durable runs)', async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const call = {
      id: 'call-1', task_id: 'task-1', thread_id: 'thread-3', kind: 'client_tool', tool_name: 'confirm_plan',
      request: { tool_call_id: 'call-1', tool_name: 'confirm_plan', input: {} }, status: 'pending',
    };
    const agent = {
      ...makeAgent(),
      supportsDurableRuns: vi.fn(async () => true),
      listPendingCalls: vi.fn(async () => [call]),
      claimPendingCall: vi.fn(async () => ({ claimed: true, until: 'later' })),
      completeTool: vi.fn(async () => ({ status: 'completed' })),
      resubscribe: vi.fn(() => emptyStream()),
    } as unknown as Agent;
    const tool = { type: 'function' as const, name: 'confirm_plan', description: '', parameters: {}, handler, autoExecute: true, isExternal: true };
    const externalTools = [tool];
    renderHook(() => useChat({ threadId: 'thread-3', agent, externalTools }));

    await vi.waitFor(() => expect(agent.listPendingCalls).toHaveBeenCalledWith({ threadId: 'thread-3' }));
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
  });

  it('does not probe a thread it was told is new (threadKnown: false)', async () => {
    const agent = { ...makeAgent(), supportsDurableRuns: vi.fn(async () => true), listPendingCalls: vi.fn(async () => []) } as unknown as Agent;
    renderHook(() => useChat({ threadId: 'thread-4', agent, threadKnown: false }));
    await new Promise((r) => setTimeout(r, 20));
    expect(agent.listPendingCalls).not.toHaveBeenCalled();
  });
});
