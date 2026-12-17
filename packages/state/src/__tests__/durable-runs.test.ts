import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  DistriChatMessage,
  DistriEvent,
  DistriMessage,
  PendingCall,
  ToolCallClosedError,
} from '@distri/core';
import { ChatController } from '../chat/ChatController';
import { createChatStore, ChatStore, resetStartedInThisPage } from '../chat/chatStore';
import { TaskStreamingController } from '../chat/taskStreamingController';
import { windowInstanceId } from '../chat/durable';

/**
 * Durable runs in the chat state layer (spec 2026-11-20-durable-runs-and-nodes
 * §2.7, S4, S5, S6, S28): replays never run tools, the pending-calls list does
 * (claimed, once), a parked run keeps the chat waiting, a dropped stream is
 * resubscribed, and an old server keeps today's resume path.
 */

const ev = (e: unknown) => e as DistriEvent;

function bookTable(handler = vi.fn(async (_input: unknown) => ({ booked: true }))) {
  return {
    tool: {
      type: 'function' as const,
      name: 'book_table',
      description: 'Book a table',
      parameters: {},
      handler,
      autoExecute: true,
      isExternal: true,
    },
    handler,
  };
}

function pendingCall(id: string, overrides: Partial<PendingCall> = {}): PendingCall {
  return {
    id,
    task_id: 'task-1',
    thread_id: 'th-1',
    kind: 'client_tool',
    tool_name: 'book_table',
    request: { tool_call_id: id, tool_name: 'book_table', input: { party: 2 } },
    status: 'pending',
    ...overrides,
  };
}

/** One in-memory "server": pending calls, first claim wins, completions. */
function fakeServer(calls: PendingCall[] = []) {
  const claims = new Map<string, string>();
  const completed: Array<{ tool_call_id: string }> = [];
  return {
    calls,
    claims,
    completed,
    agentFor(extra: Partial<Record<string, unknown>> = {}): Agent {
      return {
        name: 'agent',
        client: { ensureAccessToken: vi.fn(async () => {}), hasCapability: () => false },
        supportsDurableRuns: vi.fn(async () => true),
        listPendingCalls: vi.fn(async () => calls.filter((c) => c.status === 'pending')),
        claimPendingCall: vi.fn(async (id: string, instanceId: string) => {
          const holder = claims.get(id);
          if (holder && holder !== instanceId) return { claimed: false, claimed_by: holder };
          claims.set(id, instanceId);
          return { claimed: true, until: 'later' };
        }),
        completeTool: vi.fn(async (result: { tool_call_id: string }) => {
          completed.push(result);
          return { status: 'completed' };
        }),
        ...extra,
      } as unknown as Agent;
    },
  };
}

function setup(agent: Agent, tools: unknown[], threadId = 'th-1') {
  const store = createChatStore();
  store.getState().setAgent(agent);
  store.getState().setExternalTools(tools as never);
  const controller = new ChatController(store, threadId);
  controller.setAgent(agent);
  controller.setExternalTools(tools as never);
  controller.resubscribeDelay = async () => {};
  controller.closedDelay = async () => {};
  return { store, controller };
}

async function* streamOf(events: unknown[], gate?: Promise<void>, gateAfter = Infinity) {
  let i = 0;
  for (const e of events) {
    if (i++ === gateAfter && gate) await gate;
    yield e as DistriChatMessage;
  }
}

function text(store: ChatStore): string[] {
  return store.getState().messages
    .filter((m) => (m as DistriMessage).role === 'assistant')
    .map((m) => ((m as DistriMessage).parts[0] as { data: string }).data);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetStartedInThisPage();
});

describe('replayed tool calls never run (S5)', () => {
  it('a history/replay tool_calls event shows the call without running it', () => {
    const { tool, handler } = bookTable();
    const store = createChatStore();
    store.getState().setExternalTools([tool] as never);
    store.getState().processMessage(ev({
      type: 'tool_calls', taskId: 'task-1',
      data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: {} }] },
    }), false);
    expect(store.getState().toolCalls.get('c1')).toMatchObject({ isExternal: true, isLiveStream: false });
    expect(handler).not.toHaveBeenCalled();
  });

  it('a resubscribe follow (TaskStreamingController) never runs tools', async () => {
    const { tool, handler } = bookTable();
    const store = createChatStore();
    store.getState().setExternalTools([tool] as never);
    const agent = {
      resubscribe: () => streamOf([
        { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
        { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: {} }] } },
        { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } },
      ]),
    } as unknown as Agent;
    const done = new Promise<boolean>((resolve) => {
      new TaskStreamingController(store).start({ agent, taskId: 'task-1', onTerminalChange: (t) => t && resolve(t) });
    });
    await done;
    expect(store.getState().toolCalls.has('c1')).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('pending calls after a reload (S4, S28)', () => {
  it('fetches the thread\'s pending calls, claims, runs the tool once and completes it', async () => {
    const server = fakeServer([pendingCall('c1')]);
    const agent = server.agentFor();
    const { tool, handler } = bookTable();
    const { store, controller } = setup(agent, [tool]);

    // History already showed the call (replay: not run).
    store.getState().processMessage(ev({
      type: 'tool_calls', taskId: 'task-1',
      data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: { party: 2 } }] },
    }), false);
    expect(handler).not.toHaveBeenCalled();

    await controller.recoverPendingCalls({ follow: false });
    await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    expect(agent.listPendingCalls).toHaveBeenCalledWith({ threadId: 'th-1' });
    expect(agent.claimPendingCall).toHaveBeenCalledWith('c1', store.getState().instanceId, { signal: expect.any(AbortSignal) });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ party: 2 });
    expect(server.completed[0]).toMatchObject({ tool_call_id: 'c1', tool_name: 'book_table' });
    expect(store.getState().parkedRun).toMatchObject({ taskId: 'task-1', pending: ['c1'] });

    // A second sync, a replayed run_parked, and a live duplicate: still once.
    await controller.recoverPendingCalls({ follow: false });
    store.getState().processMessage(ev({ type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'] } }), false);
    store.getState().processMessage(ev({
      type: 'tool_calls', taskId: 'task-1',
      data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: { party: 2 } }] },
    }), true);
    await new Promise((r) => setTimeout(r, 10));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(server.completed).toHaveLength(1);
  });

  it('skips calls for tools this chat does not have, and non-client-tool waits', async () => {
    const server = fakeServer([
      pendingCall('other', { tool_name: 'other_tool', request: { tool_call_id: 'other', tool_name: 'other_tool', input: {} } }),
      pendingCall('appr', { kind: 'approval' }),
    ]);
    const agent = server.agentFor();
    const { tool, handler } = bookTable();
    const { controller } = setup(agent, [tool]);
    await controller.recoverPendingCalls({ follow: false });
    expect(agent.claimPendingCall).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('follows the parked task, showing only what comes after the park point', async () => {
    const server = fakeServer([pendingCall('c1')]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const agent = server.agentFor({
      resubscribe: vi.fn(() => streamOf([
        { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
        { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm-old', step_id: 's1', role: 'assistant' } },
        { type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm-old', step_id: 's1', delta: 'Already in history' } },
        { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: { party: 2 } }] } },
        { type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'] } },
        { type: 'tool_results', taskId: 'task-1', data: { results: [{ tool_call_id: 'c1', tool_name: 'book_table', parts: [] }] } },
        { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm-new', step_id: 's2', role: 'assistant' } },
        { type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm-new', step_id: 's2', delta: 'Booked.' } },
        { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } },
      ], gate, 6)),
    });
    const { tool, handler } = bookTable();
    const { store, controller } = setup(agent, [tool]);

    await controller.recoverPendingCalls();
    await vi.waitFor(() => expect(store.getState().parkedRun).toBeDefined());
    expect(store.getState().isStreaming).toBe(true);
    release();
    await vi.waitFor(() => expect(store.getState().isStreaming).toBe(false));
    expect(text(store)).toEqual(['Booked.']);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(store.getState().parkedRun).toBeUndefined();
  });
});

describe('a live call on a durable server', () => {
  it('runs once claimed even if tool_execution_start arrived while the claim was in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const server = fakeServer([pendingCall('c1')]);
    const claim = server.agentFor().claimPendingCall as unknown as (id: string, i: string) => Promise<unknown>;
    const agent = server.agentFor({
      claimPendingCall: vi.fn(async (id: string, instanceId: string) => {
        await gate;
        return claim(id, instanceId);
      }),
    });
    const { tool, handler } = bookTable();
    const { store } = setup(agent, [tool]);
    store.getState().setDurableRuns(true);
    store.getState().processMessage(ev({
      type: 'tool_calls', taskId: 'task-1',
      data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: { party: 2 } }] },
    }), true);
    // The server announces the external call it is now waiting on.
    store.getState().processMessage(ev({
      type: 'tool_execution_start', taskId: 'task-1',
      data: { tool_call_id: 'c1', tool_call_name: 'book_table', input: { party: 2 }, step_id: 's1' },
    }), true);
    release();
    await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('a live call with input that is not valid JSON (Zippy, 0.5.0 hang)', () => {
  it('is answered on the server with a failed result, so the run goes on', async () => {
    const server = fakeServer();
    const agent = server.agentFor();
    const { tool, handler } = bookTable();
    const { store } = setup(agent, [tool]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.getState().setDurableRuns(true);
    store.getState().processMessage(ev({ type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } }), true);
    store.getState().processMessage(ev({
      type: 'tool_calls', taskId: 'task-1',
      data: { tool_calls: [{ tool_call_id: 'bad-1', tool_name: 'book_table', input: '{"party": 2, ' }] },
    }), true);
    await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    expect(agent.claimPendingCall).toHaveBeenCalledWith('bad-1', store.getState().instanceId, { signal: expect.any(AbortSignal) });
    expect(handler).not.toHaveBeenCalled();
    const result = server.completed[0] as unknown as { tool_call_id: string; parts: Array<{ data: { success: boolean; error: string } }> };
    expect(result.tool_call_id).toBe('bad-1');
    expect(result.parts[0].data.success).toBe(false);
    expect(result.parts[0].data.error).toMatch(/not a valid JSON/);
    expect(store.getState().toolCalls.get('bad-1')?.status).toBe('error');
  });
});

describe('a call the server expired (S5)', () => {
  it('marks the call expired when its timed-out result arrives', () => {
    const { tool } = bookTable();
    const store = createChatStore();
    store.getState().setExternalTools([tool] as never);
    store.getState().processMessage(ev({
      type: 'tool_calls', taskId: 'task-1',
      data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: {} }] },
    }), false);
    store.getState().processMessage(ev({
      type: 'tool_results', taskId: 'task-1',
      data: { results: [{ tool_call_id: 'c1', tool_name: 'book_table', parts: [{ part_type: 'data', data: { error: 'timed out', status: 'expired' } }] }] },
    }), true);
    expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'error', remoteStatus: 'expired' });
  });
});

describe('a reload is the same window (S4)', () => {
  it('keeps the instance id in sessionStorage, so the reloaded tab takes back its own claim', async () => {
    const kv = new Map<string, string>();
    const storage = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => void kv.set(k, v) };
    let n = 0;
    const make = () => `id-${++n}`;
    expect(windowInstanceId(make, storage)).toBe('id-1');
    expect(windowInstanceId(make, storage)).toBe('id-1');
    expect(windowInstanceId(make, null)).toBe('id-2');

    // Before the reload this window claimed c1 and showed the tool; after it, the same id claims again.
    const server = fakeServer([pendingCall('c1')]);
    server.claims.set('c1', 'tab-1');
    const { tool, handler } = bookTable();
    const { store, controller } = setup(server.agentFor(), [tool]);
    store.setState({ instanceId: 'tab-1' });
    await controller.recoverPendingCalls({ follow: false });
    await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('two windows (S5)', () => {
  it('takes the call over when the other window\'s claim lease ends without an answer', async () => {
    vi.useFakeTimers();
    try {
      const server = fakeServer([pendingCall('c1')]);
      server.claims.set('c1', 'gone-window');
      const until = new Date(Date.now() + 60_000).toISOString();
      const claim = vi.fn(async (id: string, instanceId: string) => {
        const holder = server.claims.get(id);
        if (holder && holder !== instanceId) return { claimed: false, claimed_by: holder, until };
        server.claims.set(id, instanceId);
        return { claimed: true, until: 'later' };
      });
      const { tool, handler } = bookTable();
      const { store, controller } = setup(server.agentFor({ claimPendingCall: claim }), [tool]);
      await controller.recoverPendingCalls({ follow: false });
      expect(store.getState().toolCalls.get('c1')).toMatchObject({ remoteStatus: 'running_elsewhere' });
      expect(handler).not.toHaveBeenCalled();

      // The other window closed: its lease runs out.
      server.claims.delete('c1');
      await vi.advanceTimersByTimeAsync(61_500);
      expect(handler).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    } finally {
      vi.useRealTimers();
    }
  });

  it('one claim wins; the other shows "running in another window"', async () => {
    const server = fakeServer([pendingCall('c1')]);
    const a = bookTable();
    const b = bookTable();
    const tabA = setup(server.agentFor(), [a.tool]);
    const tabB = setup(server.agentFor(), [b.tool]);

    await Promise.all([
      tabA.controller.recoverPendingCalls({ follow: false }),
      tabB.controller.recoverPendingCalls({ follow: false }),
    ]);
    await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    expect(a.handler.mock.calls.length + b.handler.mock.calls.length).toBe(1);
    const loser = a.handler.mock.calls.length === 1 ? tabB : tabA;
    expect(loser.store.getState().toolCalls.get('c1')).toMatchObject({ remoteStatus: 'running_elsewhere', status: 'running' });
  });
});

describe('completing a tool on a durable server', () => {
  it('uses complete-tool even when not streaming (capability, not isStreaming)', async () => {
    const server = fakeServer();
    const agent = server.agentFor();
    const store = createChatStore();
    store.getState().setAgent(agent);
    store.getState().setDurableRuns(true);
    const resume = vi.fn(async () => {});
    store.getState().setResumeWithToolResult(resume);
    expect(store.getState().isStreaming).toBe(false);
    await store.getState().completeTool(
      { tool_call_id: 'c1', tool_name: 'book_table', input: {} },
      { tool_call_id: 'c1', tool_name: 'book_table', parts: [] },
    );
    expect(agent.completeTool).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it('an old server keeps the resumeWithToolResult fallback when not streaming', async () => {
    const server = fakeServer();
    const agent = server.agentFor({ supportsDurableRuns: vi.fn(async () => false) });
    const store = createChatStore();
    store.getState().setAgent(agent);
    const resume = vi.fn(async () => {});
    store.getState().setResumeWithToolResult(resume);
    await store.getState().completeTool(
      { tool_call_id: 'c1', tool_name: 'book_table', input: {} },
      { tool_call_id: 'c1', tool_name: 'book_table', parts: [{ part_type: 'text', data: 'ok' }] },
    );
    expect(resume).toHaveBeenCalledWith([{ part_type: 'text', data: 'ok' }]);
    expect(agent.completeTool).not.toHaveBeenCalled();
    // ...and while streaming it completes in place, as before.
    store.getState().setStreaming(true);
    await store.getState().completeTool(
      { tool_call_id: 'c2', tool_name: 'book_table', input: {} },
      { tool_call_id: 'c2', tool_name: 'book_table', parts: [] },
    );
    expect(agent.completeTool).toHaveBeenCalledTimes(1);
  });

  it('an expired call is marked expired; the run and other calls are untouched', async () => {
    const agent = fakeServer().agentFor({
      completeTool: vi.fn(async () => { throw new ToolCallClosedError('c1', 'expired'); }),
    });
    const store = createChatStore();
    store.getState().setAgent(agent);
    store.getState().setDurableRuns(true);
    store.getState().setStreaming(true);
    store.getState().initToolCall({ tool_call_id: 'c1', tool_name: 'x', input: {} }, undefined, false, 'task-1');
    store.getState().initToolCall({ tool_call_id: 'c2', tool_name: 'y', input: {} }, undefined, false, 'task-1');
    await store.getState().completeTool(
      { tool_call_id: 'c1', tool_name: 'x', input: {} },
      { tool_call_id: 'c1', tool_name: 'x', parts: [] },
    );
    expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'error', remoteStatus: 'expired' });
    expect(store.getState().toolCalls.get('c2')?.status).toBe('running');
    expect(store.getState().isStreaming).toBe(true);
  });
});

describe('a parked run (B5)', () => {
  it('keeps the stream and the controller waiting; nothing pending is failed', async () => {
    const server = fakeServer([pendingCall('c1')]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const agent = server.agentFor({
      invokeStream: vi.fn(async () => streamOf([
        { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
        { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [
          { tool_call_id: 'c1', tool_name: 'book_table', input: { party: 2 } },
          { tool_call_id: 'srv', tool_name: 'Bash', input: {} },
        ] } },
        { type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'], deadline: '2026-11-20T10:15:00Z' } },
        { type: 'tool_results', taskId: 'task-1', data: { results: [{ tool_call_id: 'srv', tool_name: 'Bash', parts: [] }] } },
        { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } },
      ], gate, 3)),
    });
    const { tool, handler } = bookTable();
    const { store, controller } = setup(agent, [tool]);

    const sending = controller.sendMessage('book a table');
    await vi.waitFor(() => expect(store.getState().parkedRun).toBeDefined());
    await vi.waitFor(() => expect(server.completed).toHaveLength(1));
    const s = store.getState();
    expect(s.isStreaming).toBe(true);
    expect(s.parkedRun).toMatchObject({ taskId: 'task-1', pending: ['c1'], deadline: '2026-11-20T10:15:00Z' });
    expect(s.tasks.get('task-1')?.parked?.pending).toEqual(['c1']);
    expect(s.toolCalls.get('srv')?.status).toBe('running'); // not failed
    expect(s.toolCalls.get('c1')?.status).toBe('completed');
    expect(handler).toHaveBeenCalledTimes(1); // live call + run_parked sync: once

    release();
    await sending;
    expect(store.getState().isStreaming).toBe(false);
    expect(store.getState().parkedRun).toBeUndefined();
    expect(store.getState().error).toBeNull();
  });
});

describe('a dropped stream (R6)', () => {
  it('resubscribes and continues without doubling what was shown', async () => {
    const server = fakeServer();
    const live = [
      { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
      { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm1', step_id: 's1', role: 'assistant' } },
      { type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm1', step_id: 's1', delta: 'Hel' } },
    ];
    const agent = server.agentFor({
      invokeStream: vi.fn(async () => streamOf([
        ...live,
        { type: 'run_error', data: { message: 'network error', code: 'STREAM_ERROR' } },
      ])),
      resubscribe: vi.fn(() => streamOf([
        ...live,
        { type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm1', step_id: 's1', delta: 'lo' } },
        { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } },
      ])),
    });
    const onError = vi.fn();
    const { store, controller } = setup(agent, []);
    controller.setCallbacks({ onError });

    await controller.sendMessage('hi');
    expect(agent.resubscribe).toHaveBeenCalledWith('task-1', expect.objectContaining({ signal: expect.anything() }));
    expect(text(store)).toEqual(['Hello']);
    expect(store.getState().tasks.get('task-1')?.status).toBe('completed');
    expect(store.getState().error).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('an old server: a drop ends the turn as before (no resubscribe)', async () => {
    const agent = fakeServer().agentFor({
      supportsDurableRuns: vi.fn(async () => false),
      invokeStream: vi.fn(async () => streamOf([
        { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
        { type: 'run_error', data: { message: 'network error', code: 'STREAM_ERROR' } },
      ])),
      resubscribe: vi.fn(),
    });
    const { store, controller } = setup(agent, []);
    await controller.sendMessage('hi');
    expect(agent.resubscribe).not.toHaveBeenCalled();
    expect(store.getState().isStreaming).toBe(false);
  });
});

describe('segment attempts (S6)', () => {
  it('drops events of a superseded attempt and what it drew', () => {
    const store = createChatStore();
    const p = (e: unknown) => store.getState().processMessage(ev(e), true);
    p({ type: 'step_started', taskId: 't', attempt: 1, stepId: 's1', data: { step_id: 's1', step_title: 'x', step_index: 0 } });
    p({ type: 'text_message_start', taskId: 't', attempt: 1, stepId: 's1', data: { message_id: 'm1', step_id: 's1', role: 'assistant' } });
    p({ type: 'text_message_content', taskId: 't', attempt: 1, stepId: 's1', data: { message_id: 'm1', step_id: 's1', delta: 'partial' } });
    // The worker crashed; another re-runs the step.
    p({ type: 'step_started', taskId: 't', attempt: 2, stepId: 's1', data: { step_id: 's1', step_title: 'x', step_index: 0 } });
    expect(text(store)).toEqual([]);
    p({ type: 'text_message_start', taskId: 't', attempt: 2, stepId: 's1', data: { message_id: 'm2', step_id: 's1', role: 'assistant' } });
    p({ type: 'text_message_content', taskId: 't', attempt: 1, stepId: 's1', data: { message_id: 'm1', step_id: 's1', delta: ' late' } });
    p({ type: 'text_message_content', taskId: 't', attempt: 2, stepId: 's1', data: { message_id: 'm2', step_id: 's1', delta: 'full answer' } });
    expect(text(store)).toEqual(['full answer']);
  });
});

describe('a stream the server closed at its idle limit (stream_closed)', () => {
  const started = { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } };
  const closed = { type: 'stream_closed', taskId: 'task-1', data: { taskId: 'task-1', reason: 'idle' } };
  const finished = { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } };
  const delta = (i: number) => ({ type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm1', step_id: 's1', delta: String(i) } });
  const textStart = { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm1', step_id: 's1', role: 'assistant' } };

  it('resubscribes after each idle close (open 10 s or more) without counting it, however many there are', async () => {
    let pass = 0;
    const agent = fakeServer().agentFor({
      invokeStream: vi.fn(async () => streamOf([started, closed])),
      // Five quiet closes, then the run ends.
      resubscribe: vi.fn(() => streamOf(++pass <= 5 ? [started, closed] : [started, finished])),
    });
    const onError = vi.fn();
    const delay = vi.fn(async () => {});
    const closedDelay = vi.fn(async () => {});
    const { store, controller } = setup(agent, []);
    controller.resubscribeDelay = delay;
    controller.closedDelay = closedDelay;
    // Each pass lasts 10 s (the clock is read at a pass's start and end).
    let now = 0;
    controller.clock = () => (now += 10_000);
    controller.setCallbacks({ onError });

    await controller.sendMessage('hi');
    expect(agent.resubscribe).toHaveBeenCalledTimes(6);
    expect(delay).not.toHaveBeenCalled();
    expect(closedDelay).toHaveBeenCalledTimes(6); // ~1 s before each resubscribe
    expect(onError).not.toHaveBeenCalled();
    expect(store.getState().tasks.get('task-1')?.status).toBe('completed');
    expect(store.getState().messages.some((m) => (m as { type?: string }).type === 'stream_closed')).toBe(false);
  });

  it('resets the count when a pass shows new events', async () => {
    // Each pass replays the log so far plus one new delta, then ends with no
    // stream_closed: six passes would exceed the cap of 3 without the reset.
    const log: unknown[] = [started, textStart, delta(0)];
    const agent = fakeServer().agentFor({
      invokeStream: vi.fn(async () => streamOf([...log])),
      resubscribe: vi.fn(() => {
        log.push(log.length < 9 ? delta(log.length - 2) : finished);
        return streamOf([...log]);
      }),
    });
    const onError = vi.fn();
    const { store, controller } = setup(agent, []);
    controller.setCallbacks({ onError });

    await controller.sendMessage('hi');
    expect(agent.resubscribe).toHaveBeenCalledTimes(7);
    expect(onError).not.toHaveBeenCalled();
    expect(text(store)).toEqual(['0123456']);
    expect(store.getState().tasks.get('task-1')?.status).toBe('completed');
  });

  it('still gives up after 3 passes that end with no stream_closed and no events', async () => {
    const agent = fakeServer().agentFor({
      invokeStream: vi.fn(async () => streamOf([started])),
      resubscribe: vi.fn(() => streamOf([started])),
    });
    const onError = vi.fn();
    const { controller } = setup(agent, []);
    controller.setCallbacks({ onError });

    await controller.sendMessage('hi');
    expect(agent.resubscribe).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('continues on the server') }));
  });

  it('a follow (TaskStreamingController) reconnects after a clean close instead of ending', async () => {
    const store = createChatStore();
    let pass = 0;
    const agent = {
      resubscribe: vi.fn(() => streamOf(++pass === 1 ? [started, closed] : [started, finished])),
    } as unknown as Agent;
    const terminal: boolean[] = [];
    await new Promise<void>((resolve) => {
      new TaskStreamingController(store).start({
        agent,
        taskId: 'task-1',
        onTerminalChange: (t) => { terminal.push(t); if (t) resolve(); },
      });
    });
    expect(agent.resubscribe).toHaveBeenCalledTimes(2);
    expect(terminal).toEqual([false, true]);
    expect(store.getState().tasks.get('task-1')?.status).toBe('completed');
  });
});

describe('an answer after the turn\'s stream ended (0.6.0 fixes)', () => {
  const history = [
    { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
    { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} }] } },
    { type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'] } },
  ];
  const resumed = [
    { type: 'tool_results', taskId: 'task-1', data: { results: [{ tool_call_id: 'c1', tool_name: 'confirm_plan', parts: [] }] } },
    { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm2', step_id: 's2', role: 'assistant' } },
    { type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm2', step_id: 's2', delta: 'Plan saved.' } },
    { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } },
  ];
  const answer = { tool_call_id: 'c1', tool_name: 'confirm_plan', parts: [{ part_type: 'data' as const, data: { approved: true } }] };
  const call = { tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} };

  it('follows the task again after complete-tool when no stream is open, so the resumed run shows', async () => {
    let answered = false;
    const server = fakeServer();
    const agent = server.agentFor({
      // The turn's stream ends while parked (the server's idle close) and the
      // follow gives up; then the person answers.
      invokeStream: vi.fn(async () => streamOf(history)),
      resubscribe: vi.fn(() => streamOf(answered ? [...history, ...resumed] : history)),
      completeTool: vi.fn(async () => { answered = true; return { status: 'completed' }; }),
    });
    const { store, controller } = setup(agent, []);
    await controller.sendMessage('plan it');
    expect(store.getState().isStreaming).toBe(false);
    const before = (agent.resubscribe as ReturnType<typeof vi.fn>).mock.calls.length;

    await store.getState().completeTool(call, answer);
    await vi.waitFor(() => expect(text(store)).toEqual(['Plan saved.']));
    expect((agent.resubscribe as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before + 1);
    expect(agent.resubscribe).toHaveBeenLastCalledWith('task-1', expect.anything());
    await vi.waitFor(() => expect(store.getState().isStreaming).toBe(false));
    expect(store.getState().tasks.get('task-1')?.status).toBe('completed');
  });

  it('keeps an answer it could not send (not failed) and sends it again on recover', async () => {
    const server = fakeServer([pendingCall('c1', { tool_name: 'confirm_plan', request: { tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} } })]);
    const completeTool = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Failed to complete tool: Bad Gateway'), { statusCode: 502 }))
      .mockResolvedValue({ status: 'completed' });
    const agent = server.agentFor({ completeTool, resubscribe: vi.fn(() => streamOf([])) });
    const { store, controller } = setup(agent, []);
    store.getState().setDurableRuns(true);
    store.getState().processMessage(history[1] as DistriChatMessage, false);

    await store.getState().completeTool(call, answer);
    const kept = store.getState().toolCalls.get('c1');
    expect(kept?.status).toBe('completed');
    expect(kept?.undelivered).toBe(true);
    expect(kept?.error).toBeUndefined();

    await controller.recoverPendingCalls({ follow: false });
    await vi.waitFor(() => expect(completeTool).toHaveBeenCalledTimes(2));
    expect(completeTool.mock.calls[1][0]).toMatchObject({ tool_call_id: 'c1', parts: answer.parts });
    await vi.waitFor(() => expect(store.getState().toolCalls.get('c1')?.undelivered).toBeUndefined());
  });
});


describe('#112 review: regressions', () => {
  const started = { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } };
  const closed = { type: 'stream_closed', taskId: 'task-1', data: { taskId: 'task-1', reason: 'idle' } };
  const history = [
    started,
    { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} }] } },
    { type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'] } },
  ];
  const resumed = [
    { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm2', step_id: 's2', role: 'assistant' } },
    { type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm2', step_id: 's2', delta: 'Plan saved.' } },
    { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } },
  ];
  const answer = { tool_call_id: 'c1', tool_name: 'confirm_plan', parts: [{ part_type: 'data' as const, data: { approved: true } }] };
  const call = { tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} };
  const netError = () => Object.assign(new Error('Failed to complete tool'), { code: 'COMPLETE_TOOL_ERROR' });

  /** A chat whose turn ended while parked on c1 (durable server). */
  async function parkedChat(extra: Partial<Record<string, unknown>> = {}) {
    let answered = false;
    const server = fakeServer();
    const agent = server.agentFor({
      invokeStream: vi.fn(async () => streamOf(history)),
      resubscribe: vi.fn(() => streamOf(answered ? [...history, ...resumed] : history)),
      completeTool: vi.fn(async () => { answered = true; return { status: 'completed' }; }),
      ...extra,
    });
    const chat = setup(agent, []);
    await chat.controller.sendMessage('plan it');
    const resubscribes = () => (agent.resubscribe as ReturnType<typeof vi.fn>).mock.calls.length;
    return { agent, ...chat, resubscribes, markAnswered: () => { answered = true; } };
  }

  it('(1) a thread switch (dispose) keeps the follow after a late answer', async () => {
    const { store, controller, resubscribes } = await parkedChat();
    // useChat on a thread switch: setThreadId, then dispose; the controller is kept.
    controller.setThreadId('th-2');
    controller.dispose();
    const before = resubscribes();
    await store.getState().completeTool(call, answer);
    await vi.waitFor(() => expect(resubscribes()).toBe(before + 1));
  });

  it('(6) setAgent registers the hook again (a StrictMode remount)', async () => {
    const { agent, store, controller, resubscribes } = await parkedChat();
    store.getState().setOnToolDelivered(undefined);
    controller.setAgent(agent);
    expect(store.getState().onToolDelivered).toBeTypeOf('function');
    const before = resubscribes();
    await store.getState().completeTool(call, answer);
    await vi.waitFor(() => expect(resubscribes()).toBe(before + 1));
  });

  it('(2) an answer that lands after the chat was cleared does not follow the old task', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { store, resubscribes } = await parkedChat({
      completeTool: vi.fn(async () => { await gate; return { status: 'completed' }; }),
    });
    const before = resubscribes();
    const sending = store.getState().completeTool(call, answer);
    store.getState().clearAllStates();
    release();
    await sending;
    await new Promise((r) => setTimeout(r, 20));
    expect(resubscribes()).toBe(before);
  });

  it('(2) nor after the agent changed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { store, resubscribes } = await parkedChat({
      completeTool: vi.fn(async () => { await gate; return { status: 'completed' }; }),
    });
    const before = resubscribes();
    const sending = store.getState().completeTool(call, answer);
    store.getState().setAgent(fakeServer().agentFor({ name: 'other' }));
    release();
    await sending;
    await new Promise((r) => setTimeout(r, 20));
    expect(resubscribes()).toBe(before);
  });

  it('(3) a 4xx is not kept: the call shows the error and is not resent', async () => {
    const completeTool = vi.fn(async () => { throw Object.assign(new Error('Failed to complete tool: Not Found'), { statusCode: 404 }); });
    const { store } = await parkedChat({ completeTool });
    await store.getState().completeTool(call, answer);
    const c = store.getState().toolCalls.get('c1');
    expect(c?.status).toBe('error');
    expect(c?.undelivered).toBeUndefined();
    await store.getState().resendUndelivered();
    expect(completeTool).toHaveBeenCalledTimes(1);
  });

  it('(3) a network error is kept, not failed', async () => {
    const { store } = await parkedChat({ completeTool: vi.fn(async () => { throw netError(); }) });
    await store.getState().completeTool(call, answer);
    expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'completed', undelivered: true });
  });

  it('(4) a 409 on a resend clears undelivered, so it is not posted again', async () => {
    const completeTool = vi.fn()
      .mockRejectedValueOnce(netError())
      .mockRejectedValueOnce(new ToolCallClosedError('c1', 'expired'));
    const { store } = await parkedChat({ completeTool });
    await store.getState().completeTool(call, answer);
    expect(store.getState().toolCalls.get('c1')?.undelivered).toBe(true);
    await store.getState().resendUndelivered();
    const c = store.getState().toolCalls.get('c1');
    expect(c?.undelivered).toBeUndefined();
    expect(c?.remoteStatus).toBe('expired');
    await store.getState().resendUndelivered();
    expect(completeTool).toHaveBeenCalledTimes(2);
  });

  it('(6) a kept answer is resent on each resubscribe', async () => {
    const completeTool = vi.fn(async () => { throw netError(); });
    const server = fakeServer();
    const agent = server.agentFor({
      invokeStream: vi.fn(async () => streamOf(history)),
      resubscribe: vi.fn(() => streamOf(history)),
      completeTool,
    });
    const { store, controller } = setup(agent, []);
    controller.resubscribeDelay = () => new Promise((r) => setTimeout(r, 5));
    store.getState().setDurableRuns(true);
    store.getState().processMessage(history[1] as DistriChatMessage, false);
    await store.getState().completeTool(call, answer);
    expect(completeTool).toHaveBeenCalledTimes(1);

    await controller.sendMessage('still there?');
    await new Promise((r) => setTimeout(r, 20));
    // The live stream ends parked; 3 resubscribes, each sends the kept answer again.
    expect(agent.resubscribe).toHaveBeenCalledTimes(3);
    expect(completeTool).toHaveBeenCalledTimes(4);
  });

  it('(5) closes that come at once and show nothing count as misses: waits, then gives up', async () => {
    const agent = fakeServer().agentFor({
      invokeStream: vi.fn(async () => streamOf([started, closed])),
      resubscribe: vi.fn(() => streamOf([started, closed])),
    });
    const onError = vi.fn();
    const closedDelay = vi.fn(async () => {});
    const { controller } = setup(agent, []);
    controller.closedDelay = closedDelay;
    controller.setCallbacks({ onError });
    await controller.sendMessage('hi');
    // The live stream showed events, so its close is not a miss (one
    // resubscribe). Each quick empty close after it is: 3 retries, then it
    // gives up.
    expect(agent.resubscribe).toHaveBeenCalledTimes(4);
    expect(closedDelay).toHaveBeenCalledTimes(4);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('continues on the server') }));
  });

  it('(5) a follow (TaskStreamingController) whose stream closes at once waits and gives up', async () => {
    vi.useFakeTimers();
    try {
      const store = createChatStore();
      const agent = { resubscribe: vi.fn(() => streamOf([started, closed])) } as unknown as Agent;
      const terminal: boolean[] = [];
      new TaskStreamingController(store).start({ agent, taskId: 'task-1', onTerminalChange: (t) => terminal.push(t) });
      await vi.advanceTimersByTimeAsync(0);
      expect(agent.resubscribe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(agent.resubscribe).toHaveBeenCalledTimes(1); // waits ~1 s
      await vi.advanceTimersByTimeAsync(10_000);
      // The first pass showed the log (progress); the next four show nothing new.
      expect(agent.resubscribe).toHaveBeenCalledTimes(5);
      expect(terminal).toEqual([false, true]);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('#112 second review: regressions', () => {
  const started = { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } };
  const closed = { type: 'stream_closed', taskId: 'task-1', data: { taskId: 'task-1', reason: 'idle' } };
  const history = [
    started,
    { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} }] } },
    { type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'] } },
  ];
  const answer = { tool_call_id: 'c1', tool_name: 'confirm_plan', parts: [{ part_type: 'data' as const, data: { approved: true } }] };
  const call = { tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} };
  const netError = () => Object.assign(new Error('Failed to complete tool'), { code: 'COMPLETE_TOOL_ERROR' });

  it('(A) an answer that lands after the chat unmounted (detach) starts no follow', async () => {
    const agent = fakeServer().agentFor({
      invokeStream: vi.fn(async () => streamOf(history)),
      resubscribe: vi.fn(() => streamOf(history)),
      completeTool: vi.fn(async () => ({ status: 'completed' })),
    });
    const { store, controller } = setup(agent, []);
    await controller.sendMessage('plan it');
    const before = (agent.resubscribe as ReturnType<typeof vi.fn>).mock.calls.length;
    controller.detach();
    expect(store.getState().onToolDelivered).toBeUndefined();
    await store.getState().completeTool(call, answer);
    await new Promise((r) => setTimeout(r, 20));
    expect((agent.resubscribe as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before);
    expect(store.getState().isStreaming).toBe(false);
    // A remount (StrictMode) attaches it again.
    controller.setThreadId('th-1');
    expect(store.getState().onToolDelivered).toBeTypeOf('function');
  });

  it('(B2) an answer with no token to send it with (NO_TOKEN) is kept and resent after sign-in, not dropped', async () => {
    vi.useFakeTimers();
    try {
      let signedIn = false;
      const noToken = () => Object.assign(new Error('No token to send this write with'), { code: 'NO_TOKEN' });
      const agent = fakeServer().agentFor({
        resubscribe: vi.fn(() => streamOf([])),
        completeTool: vi.fn(async () => { if (!signedIn) throw noToken(); return { status: 'completed' }; }),
      });
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      expect(store.getState().toolCalls.get('c1')).toMatchObject({ undelivered: true, status: 'completed' });
      signedIn = true;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(2);
      expect(store.getState().toolCalls.get('c1')?.undelivered).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * A kept answer belongs to whom it was first sent as (security review of #136).
   * The fake agent's completeTool acts as the client does: no token → NO_TOKEN;
   * an `asIdentity` that is not whom the client sends as now → CREDENTIALS_CHANGED,
   * nothing sent. `sentAs` lists whom each request that went out carried.
   */
  function owned(first: 'sign-out' | 'server-error') {
    let who = 'w1#sub:x';
    let calls = 0;
    const sentAs: string[] = [];
    const agent = fakeServer().agentFor({
      resubscribe: vi.fn(() => streamOf([])),
      completeTool: vi.fn(async (_r: unknown, opts?: { asIdentity?: string }) => {
        calls += 1;
        if (calls === 1) {
          if (first === 'sign-out') {
            who = 'w1#'; // X signs out while the answer is on its way
            throw Object.assign(new Error('No token'), { code: 'NO_TOKEN' });
          }
          sentAs.push(who);
          throw Object.assign(new Error('Service unavailable'), { statusCode: 503 });
        }
        if (who.endsWith('#')) throw Object.assign(new Error('No token'), { code: 'NO_TOKEN' });
        if (opts?.asIdentity && opts.asIdentity !== who) throw Object.assign(new Error('changed'), { code: 'CREDENTIALS_CHANGED' });
        sentAs.push(who);
        return { status: 'completed' };
      }),
    });
    (agent as unknown as { client: unknown }).client = { credentialKey: () => who, managesTokens: () => true };
    return { agent, sentAs, signIn: (k: string) => (who = k) };
  }

  for (const first of ['sign-out', 'server-error'] as const) {
    it(`(K-${first}) a kept answer of X is never sent as Y: timer and resendUndelivered send nothing, the call says not delivered`, async () => {
      vi.useFakeTimers();
      try {
        const { agent, sentAs, signIn } = owned(first);
        const { store } = setup(agent, []);
        store.getState().setDurableRuns(true);
        store.getState().processMessage(history[1] as DistriChatMessage, false);
        await store.getState().completeTool(call, answer);
        expect(store.getState().toolCalls.get('c1')?.undelivered).toBe(true);
        signIn('w1#sub:y');
        await vi.advanceTimersByTimeAsync(15_000); // the timed resend
        await store.getState().resendUndelivered();
        expect(sentAs).not.toContain('w1#sub:y');
        expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'error', undelivered: undefined });
        expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
        const tries = (agent.completeTool as ReturnType<typeof vi.fn>).mock.calls.length;
        await vi.advanceTimersByTimeAsync(600_000);
        expect((agent.completeTool as ReturnType<typeof vi.fn>).mock.calls.length).toBe(tries);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it('(K-back) X signs out, the answer is kept, X signs back in: it goes through', async () => {
    vi.useFakeTimers();
    try {
      const { agent, sentAs, signIn } = owned('sign-out');
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      expect(store.getState().toolCalls.get('c1')?.undelivered).toBe(true);
      signIn('w1#sub:x');
      store.getState().dropResendsOfOthers('w1#sub:x'); // what useChat does on the change: X's own are kept
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sentAs).toEqual(['w1#sub:x']);
      expect(store.getState().toolCalls.get('c1')?.undelivered).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('(K-drop) on a change to Y, the resend timers of X are stopped and the call says not delivered', async () => {
    vi.useFakeTimers();
    try {
      const { agent, signIn } = owned('server-error');
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      signIn('w1#sub:y');
      store.getState().dropResendsOfOthers('w1#sub:y');
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The owner is taken when the chat STARTS the call (security review of
   * 6d6462a2). `as(start)` is a fake client: whom it sends as is `who`; no one
   * → NO_TOKEN; an `asIdentity` other than `who` → CREDENTIALS_CHANGED; with no
   * `asIdentity` it sends as whoever is signed in (what an adopting write does).
   */
  function as(start: string, opts: { onClaim?: () => void } = {}) {
    let who = start;
    const sentAs: string[] = [];
    const server = fakeServer([pendingCall('c1')]);
    const claim = server.agentFor().claimPendingCall as unknown as (id: string, i: string) => Promise<unknown>;
    const agent = server.agentFor({
      resubscribe: vi.fn(() => streamOf([])),
      // A token-managing client: signed out, the claim sends nothing (NO_TOKEN).
      claimPendingCall: vi.fn(async (id: string, instanceId: string) => {
        opts.onClaim?.();
        if (who.endsWith('#')) throw Object.assign(new Error('No token'), { code: 'NO_TOKEN' });
        return claim(id, instanceId);
      }),
      completeTool: vi.fn(async (_r: unknown, opts?: { asIdentity?: string }) => {
        if (who.endsWith('#')) throw Object.assign(new Error('No token'), { code: 'NO_TOKEN' });
        if (opts?.asIdentity && opts.asIdentity !== who) throw Object.assign(new Error('changed'), { code: 'CREDENTIALS_CHANGED' });
        sentAs.push(who);
        return { status: 'completed' };
      }),
    });
    (agent as unknown as { client: unknown }).client = { credentialKey: () => who, managesTokens: () => true };
    return { agent, sentAs, set: (k: string) => (who = k) };
  }

  /** Starts c1 from the live stream with a tool that returns when `finish()` is called. */
  function startSlowTool(agent: Agent, from: 'stream' | 'none' = 'stream') {
    let finish!: () => void;
    const done = new Promise<void>((r) => { finish = r; });
    const { tool, handler } = bookTable(vi.fn(async () => { await done; return { booked: true }; }));
    const { store, controller } = setup(agent, [tool]);
    store.getState().setDurableRuns(true);
    if (from === 'stream') {
      store.getState().processMessage(ev({
        type: 'tool_calls', taskId: 'task-1',
        data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'book_table', input: { party: 2 } }] },
      }), true);
    }
    return { store, controller, finish, handler };
  }

  it('(K-start) X starts a tool, signs out before it returns, Y signs in: timer and resendUndelivered send nothing as Y, the call says not delivered', async () => {
    vi.useFakeTimers();
    try {
      const { agent, sentAs, set } = as('w1#sub:x');
      const { store, finish } = startSlowTool(agent);
      await vi.advanceTimersByTimeAsync(0);
      expect(agent.claimPendingCall).toHaveBeenCalled();
      set('w1#'); // X signs out while the tool runs
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(agent.completeTool).toHaveBeenCalledTimes(1); // NO_TOKEN: kept
      expect(store.getState().toolCalls.get('c1')?.undelivered).toBe(true);
      set('w1#sub:y');
      await vi.advanceTimersByTimeAsync(15_000); // the timed resend, before any listener
      await store.getState().resendUndelivered();
      expect(sentAs).toEqual([]);
      expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'error', undelivered: undefined });
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sentAs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(K-start-drop) the same, with useChat\'s drop on the change to Y: the call is dropped, nothing is sent', async () => {
    vi.useFakeTimers();
    try {
      const { agent, sentAs, set } = as('w1#sub:x');
      const { store, finish } = startSlowTool(agent);
      await vi.advanceTimersByTimeAsync(0);
      set('w1#');
      finish();
      await vi.advanceTimersByTimeAsync(0);
      set('w1#sub:y');
      store.getState().dropResendsOfOthers('w1#sub:y');
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
      await vi.advanceTimersByTimeAsync(600_000);
      await store.getState().resendUndelivered();
      expect(sentAs).toEqual([]);
      expect(agent.completeTool).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(K-embed) an embed cannot claim before its first token; it runs, and binds, once the token arrives: the answer goes through', async () => {
    vi.useFakeTimers();
    try {
      const { agent, sentAs, set } = as('w1#');
      const { store, controller, finish, handler } = startSlowTool(agent, 'none');
      await controller.recoverPendingCalls({ follow: false }); // no token yet: the claim sends nothing
      expect(handler).not.toHaveBeenCalled();
      set('w1#eu:alice'); // the embed's first token
      store.getState().dropResendsOfOthers('w1#eu:alice');
      await controller.recoverPendingCalls({ follow: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledTimes(1);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(sentAs).toEqual(['w1#eu:alice']);
      expect((agent.completeTool as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual({ asIdentity: 'w1#eu:alice' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('(K-recover) recovered signed out (the claim fails), then as X (it runs as X), then Y signs in: nothing is sent as Y', async () => {
    vi.useFakeTimers();
    try {
      // The fresh review's probe at ee704b54.
      const { agent, sentAs, set } = as('w1#');
      const { store, controller, finish, handler } = startSlowTool(agent, 'none');
      await controller.recoverPendingCalls({ follow: false });
      expect(handler).not.toHaveBeenCalled();
      set('w1#sub:x');
      await controller.recoverPendingCalls({ follow: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledTimes(1);
      set('w1#sub:y');
      store.getState().dropResendsOfOthers('w1#sub:y');
      finish();
      await vi.advanceTimersByTimeAsync(15_000);
      await store.getState().resendUndelivered();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sentAs).toEqual([]);
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(K-refresh) started signed out, a refresh names Z at the claim, Z signs out and W signs in: nothing is sent as W', async () => {
    vi.useFakeTimers();
    try {
      // The security read's low path at ee704b54: the claim's refresh hands over Z's token.
      let setWho!: (k: string) => void;
      const { agent, sentAs, set } = as('w1#', { onClaim: () => setWho('w1#sub:z') });
      setWho = set;
      const { store, finish, handler } = startSlowTool(agent);
      await vi.advanceTimersByTimeAsync(0);
      expect(handler).toHaveBeenCalledTimes(1); // claimed and run as Z
      set('w1#');
      set('w1#sub:w');
      finish();
      await vi.advanceTimersByTimeAsync(15_000);
      await store.getState().resendUndelivered();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(sentAs).toEqual([]);
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(K-none) a client with no auth (it manages no tokens) sends as nobody, which never changes', async () => {
    const agent = fakeServer().agentFor({ resubscribe: vi.fn(() => streamOf([])) });
    (agent as unknown as { client: unknown }).client = { credentialKey: () => 'w1#', managesTokens: () => false };
    const { store } = setup(agent, []);
    store.getState().setDurableRuns(true);
    store.getState().processMessage(history[1] as DistriChatMessage, false);
    await store.getState().completeTool(call, answer);
    expect((agent.completeTool as ReturnType<typeof vi.fn>).mock.calls[0][1]).toEqual({ asIdentity: 'w1#' });
    expect(store.getState().toolCalls.get('c1')?.undelivered).toBeUndefined();
  });

  it('(K-probe) an answer the chat never ran, first sent with nobody signed in, is not delivered and never sent as whoever signs in next', async () => {
    vi.useFakeTimers();
    try {
      // The fresh review's probe: the owned fake, starting signed out, sent it as w1#sub:y.
      const { agent, sentAs, signIn } = owned('sign-out');
      signIn('w1#');
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      // No owner to send it as (a token-managing client): not delivered, not kept.
      expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'error', undelivered: undefined });
      expect(agent.completeTool).not.toHaveBeenCalled();
      signIn('w1#sub:y');
      await vi.advanceTimersByTimeAsync(15_000);
      await store.getState().resendUndelivered();
      expect(sentAs).toEqual([]);
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not delivered/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(B) a kept answer is resent on a timer when no stream reconnects, then follows', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const agent = fakeServer().agentFor({
        resubscribe: vi.fn(() => streamOf([])),
        completeTool: vi.fn(async () => { if (fail) throw netError(); return { status: 'completed' }; }),
      });
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      expect(store.getState().toolCalls.get('c1')?.undelivered).toBe(true);
      expect(agent.completeTool).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(2); // first timed resend, still failing
      fail = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(3);
      expect(store.getState().toolCalls.get('c1')?.undelivered).toBeUndefined();
      expect(agent.resubscribe).toHaveBeenCalledWith('task-1', expect.anything()); // follows the resumed run
      await vi.advanceTimersByTimeAsync(600_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(3); // no more resends
    } finally {
      vi.useRealTimers();
    }
  });

  it('(B) after the last timed resend the call shows an error, and the answer is kept', async () => {
    vi.useFakeTimers();
    try {
      const agent = fakeServer().agentFor({ completeTool: vi.fn(async () => { throw netError(); }) });
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(8); // the send, then 7 timed resends
      const c = store.getState().toolCalls.get('c1');
      expect(c?.status).toBe('error');
      expect(c?.error).toMatch(/Not sent yet/);
      expect(c?.undelivered).toBe(true);
      expect(c?.result).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('(B) clearing the chat stops the timed resends', async () => {
    vi.useFakeTimers();
    try {
      const agent = fakeServer().agentFor({ completeTool: vi.fn(async () => { throw netError(); }) });
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      store.getState().clearAllStates();
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(agent.completeTool).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(C) an error before the request (not the network) is shown, not kept', async () => {
    const agent = fakeServer().agentFor({ completeTool: vi.fn(async () => { throw new Error('token expired'); }) });
    const { store } = setup(agent, []);
    store.getState().setDurableRuns(true);
    store.getState().processMessage(history[1] as DistriChatMessage, false);
    await store.getState().completeTool(call, answer);
    const c = store.getState().toolCalls.get('c1');
    expect(c?.status).toBe('error');
    expect(c?.undelivered).toBeUndefined();
  });

  it('(E) a follow whose quick closes each show something new keeps following', async () => {
    vi.useFakeTimers();
    try {
      const store = createChatStore();
      let pass = 0;
      const delta = (i: number) => ({ type: 'text_message_content', taskId: 'task-1', data: { message_id: 'm', step_id: 's', delta: String(i) } });
      const start = { type: 'text_message_start', taskId: 'task-1', data: { message_id: 'm', step_id: 's', role: 'assistant' } };
      const finished = { type: 'run_finished', taskId: 'task-1', data: { taskId: 'task-1' } };
      const agent = {
        resubscribe: vi.fn(() => {
          pass += 1;
          const log = [started, start, ...Array.from({ length: pass }, (_, i) => delta(i))];
          return streamOf(pass <= 6 ? [...log, closed] : [...log, finished]);
        }),
      } as unknown as Agent;
      const terminal: boolean[] = [];
      new TaskStreamingController(store).start({ agent, taskId: 'task-1', onTerminalChange: (t) => terminal.push(t) });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(agent.resubscribe).toHaveBeenCalledTimes(7);
      expect(terminal).toEqual([false, true]);
      expect(store.getState().tasks.get('task-1')?.status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('#112 delta review: regressions', () => {
  const history = [
    { type: 'run_started', taskId: 'task-1', data: { taskId: 'task-1' } },
    { type: 'tool_calls', taskId: 'task-1', data: { tool_calls: [{ tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} }] } },
    { type: 'run_parked', taskId: 'task-1', data: { taskId: 'task-1', pending: ['c1'] } },
  ];
  const answer = { tool_call_id: 'c1', tool_name: 'confirm_plan', parts: [{ part_type: 'data' as const, data: { approved: true } }] };
  const call = { tool_call_id: 'c1', tool_name: 'confirm_plan', input: {} };
  const netError = () => Object.assign(new Error('Failed to complete tool'), { code: 'COMPLETE_TOOL_ERROR' });

  function keptChat() {
    const completeTool = vi.fn(async () => { throw netError(); });
    const agent = fakeServer().agentFor({ completeTool });
    const { store } = setup(agent, []);
    store.getState().setDurableRuns(true);
    store.getState().processMessage(history[1] as DistriChatMessage, false);
    return { store, completeTool };
  }

  it('unmounting while recover waits on the server starts no follow', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const server = fakeServer([pendingCall('c1', { tool_name: 'other_tool' })]);
    const agent = server.agentFor({
      listPendingCalls: vi.fn(async () => { await gate; return server.calls; }),
      resubscribe: vi.fn(() => streamOf(history)),
    });
    const { controller } = setup(agent, []);
    const recovering = controller.recoverPendingCalls();
    controller.detach();
    release();
    await recovering;
    await new Promise((r) => setTimeout(r, 20));
    expect(agent.resubscribe).not.toHaveBeenCalled();
  });

  it('a failed reconnect resend replaces the pending timer (no orphaned resends)', async () => {
    vi.useFakeTimers();
    try {
      const { store, completeTool } = keptChat();
      await store.getState().completeTool(call, answer);
      await store.getState().resendUndelivered(); // a reconnect resend, failing, while the 15 s timer waits
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      // The send, the reconnect resend, then the 6 timed rounds left: 8 in all.
      expect(completeTool).toHaveBeenCalledTimes(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('after "Not sent yet", a failing resend keeps the error and starts no new cycle', async () => {
    vi.useFakeTimers();
    try {
      const { store, completeTool } = keptChat();
      await store.getState().completeTool(call, answer);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(completeTool).toHaveBeenCalledTimes(8);
      const resend = store.getState().resendUndelivered();
      // While the resend is in flight the call still says "Not sent yet".
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not sent yet/);
      await resend;
      expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'error', undelivered: true });
      expect(store.getState().toolCalls.get('c1')?.error).toMatch(/Not sent yet/);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(completeTool).toHaveBeenCalledTimes(9);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a kept answer that finally goes shows as answered again', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const completeTool = vi.fn(async () => { if (fail) throw netError(); return { status: 'completed' }; });
      const agent = fakeServer().agentFor({ completeTool, resubscribe: vi.fn(() => streamOf([])) });
      const { store } = setup(agent, []);
      store.getState().setDurableRuns(true);
      store.getState().processMessage(history[1] as DistriChatMessage, false);
      await store.getState().completeTool(call, answer);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(store.getState().toolCalls.get('c1')?.status).toBe('error');
      fail = false;
      await store.getState().resendUndelivered();
      expect(store.getState().toolCalls.get('c1')).toMatchObject({ status: 'completed', undelivered: undefined, error: undefined });
    } finally {
      vi.useRealTimers();
    }
  });
});
