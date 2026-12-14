import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '@distri/core';
import { createChatStore } from '../chat/chatStore';

/**
 * executeTool runs only a live call this client owns, so nobody else will
 * answer it. Every path that cannot run the tool must still answer the call
 * with a failed result; a call left unanswered makes the agent wait forever
 * (a durable run shows "Waiting for you"). Zippy hung on 0.5.0 when a tool's
 * input was not valid JSON.
 */
describe('executeTool answers a call it cannot run', () => {
  afterEach(() => vi.restoreAllMocks());

  const quiet = () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  };

  const setup = (renderTool?: Parameters<typeof createChatStore>[0] extends infer O ? O extends { renderTool?: infer R } ? R : never : never) => {
    quiet();
    const store = createChatStore({ renderTool });
    const completeTool = vi.fn(async (_call: unknown, _result: ToolResult) => {});
    store.setState({ completeTool } as never);
    return { store, completeTool };
  };

  const failedWith = (completeTool: ReturnType<typeof vi.fn>, id: string, pattern: RegExp) => {
    expect(completeTool).toHaveBeenCalledTimes(1);
    const [call, result] = completeTool.mock.calls[0] as [{ tool_call_id: string }, ToolResult];
    expect(call.tool_call_id).toBe(id);
    expect(result.tool_call_id).toBe(id);
    const data = (result.parts[0] as { data: { success: boolean; error: string } }).data;
    expect(data.success).toBe(false);
    expect(data.error).toMatch(pattern);
  };

  /** A call as it arrives live: shown pending, owned by this client. */
  const live = (store: ReturnType<typeof createChatStore>, call: { tool_call_id: string; tool_name: string; input: unknown }) => {
    store.getState().initToolCall(call as never, undefined, false);
    store.getState().updateToolCallStatus(call.tool_call_id, { isLiveStream: true, status: 'pending' });
    return call as never;
  };

  const fnTool = (over: Record<string, unknown> = {}) => ({
    type: 'function', name: 'db_put', description: '', parameters: {},
    handler: vi.fn(async () => ({ ok: true })), autoExecute: true, ...over,
  }) as never;

  it('input that is not valid JSON: a failed result goes back to the agent', () => {
    const { store, completeTool } = setup();
    const tool = fnTool();
    const call = live(store, { tool_call_id: 'bad', tool_name: 'db_put', input: '{"key": "a", ' });
    store.getState().executeTool(call, tool);
    // The agent is told what was wrong and what to send.
    failedWith(completeTool, 'bad', /not a valid JSON string or object \(.+\)\. Send the tool's arguments as one complete JSON object/);
    expect((tool as { handler: ReturnType<typeof vi.fn> }).handler).not.toHaveBeenCalled();
    expect(store.getState().toolCalls.get('bad')?.status).toBe('error');
  });

  it('a confirm tool with bad input is answered too (no UI is shown for it)', () => {
    const { store, completeTool } = setup();
    store.getState().executeTool(live(store, { tool_call_id: 'c', tool_name: 'send', input: 42 }), fnTool({ autoExecute: false }));
    failedWith(completeTool, 'c', /not a valid JSON string or object \(got a number\)/);
  });

  it('a renderer that throws for the tool is answered', () => {
    const renderTool = vi.fn((ctx: { kind: string }) => {
      if (ctx.kind === 'ui') throw new Error('render boom');
      return 'error-component';
    });
    const { store, completeTool } = setup(renderTool as never);
    const ui = { type: 'ui', name: 'pick', description: '', parameters: {}, component: () => null } as never;
    store.getState().executeTool(live(store, { tool_call_id: 'u', tool_name: 'pick', input: {} }), ui);
    failedWith(completeTool, 'u', /render boom/);
  });

  it('a renderer that throws for the error view too (the outer catch) is answered', () => {
    const renderTool = vi.fn(() => { throw new Error('renderer down'); });
    const { store, completeTool } = setup(renderTool as never);
    const ui = { type: 'ui', name: 'pick', description: '', parameters: {}, component: () => null } as never;
    store.getState().executeTool(live(store, { tool_call_id: 'o', tool_name: 'pick', input: {} }), ui);
    failedWith(completeTool, 'o', /renderer down/);
  });

  it('a tool of an unknown type is answered', () => {
    const { store, completeTool } = setup();
    store.getState().executeTool(live(store, { tool_call_id: 'x', tool_name: 'odd', input: {} }), { type: 'mystery', name: 'odd' } as never);
    failedWith(completeTool, 'x', /Unsupported tool type: mystery/);
  });

  it('valid input still runs the handler and answers with its result', async () => {
    const { store, completeTool } = setup();
    const tool = fnTool();
    store.getState().executeTool(live(store, { tool_call_id: 'ok', tool_name: 'db_put', input: '{"key":"a"}' }), tool);
    await vi.waitFor(() => expect(completeTool).toHaveBeenCalledTimes(1));
    const data = ((completeTool.mock.calls[0][1] as ToolResult).parts[0] as { data: { success: boolean } }).data;
    expect(data.success).toBe(true);
  });

  it('a call this client does not own is never answered from here', () => {
    const { store, completeTool } = setup();
    const bad = '{"key": ';
    // A replayed call (history): shown, not live.
    store.getState().initToolCall({ tool_call_id: 'r', tool_name: 'db_put', input: bad } as never, undefined, false);
    store.getState().executeTool({ tool_call_id: 'r', tool_name: 'db_put', input: bad } as never, fnTool());
    // A manual trigger: no store entry, no call the agent issued.
    store.getState().executeTool({ tool_call_id: 'manual_1', tool_name: 'db_put', input: bad } as never, fnTool());
    // A live call already settled.
    live(store, { tool_call_id: 's', tool_name: 'db_put', input: bad });
    store.getState().updateToolCallStatus('s', { status: 'completed' });
    store.getState().executeTool({ tool_call_id: 's', tool_name: 'db_put', input: bad } as never, fnTool());
    expect(completeTool).not.toHaveBeenCalled();
  });
});
