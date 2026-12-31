import { expect, it, vi } from 'vitest';
import { applyRuntimeRecord, confirmsSubmission, type RuntimeRecord } from '../runtime-record';

it('resumes a session with one delta and preserves child, call and MCP result identity', () => {
  const event = vi.fn();
  const record = (seq: number, data: Record<string, unknown>): RuntimeRecord => ({
    seq, task_id: 'child', payload: { kind: 'execution', data: {
      ...data, parent_task_id: 'root', parent_tool_call_id: 'spawn',
    } },
  });
  const link = { part_type: 'resource_link', data: { uri: 'ui://map', mime_type: 'text/html;profile=mcp-app' } };
  const delta = record(1, { type: 'text_message_content', message_id: 'm', step_id: 's', delta: 'Hi' });
  const records = [delta, delta, record(2, { type: 'future_event' }), record(3, {
    type: 'tool_results', results: [{ tool_call_id: 'lookup', parts: [link] }],
  })];
  expect(records.reduce((after, next) => applyRuntimeRecord(after, next, { event }), 0)).toBe(3);
  expect(event).toHaveBeenCalledTimes(2);
  expect(event.mock.calls[0][0]).toMatchObject({ taskId: 'child', parentTaskId: 'root', parentToolCallId: 'spawn', data: { delta: 'Hi' } });
  expect(event.mock.calls[1][0].data.results[0].parts).toEqual([link]);
});

it('confirms only an accepted input for the current binding', () => {
  const submission = { session_id: 's', generation: 'g', submission_id: 'm' };
  expect(confirmsSubmission({ submission, state: 'accepted' }, submission)).toBe(true);
  expect(confirmsSubmission({ submission, state: 'uncertain' }, submission)).toBe(false);
  expect(confirmsSubmission({ submission, state: 'accepted' }, { ...submission, generation: 'next' })).toBe(false);
});

it('keeps runtime identity, execution scope and the original metadata through the A2A decoder', () => {
  const event = vi.fn();
  const envelope = {
    run_id: 'run-7', thread_id: 'thread-1', agent_id: 'assistant', timestamp: '2026-12-22T08:30:00Z',
    parent_task_id: 'parent', parent_tool_call_id: 'spawn', extra: { nested: 1 },
  };
  const tool = { tool_call_id: 'exec-1', execution_scope: 'envelope' };
  const records = [
    { type: 'run_started' },
    { type: 'tool_execution_start', ...tool, parent_message_id: 'message', input: { command: 'pwd' } },
    { type: 'tool_execution_end', ...tool, success: false },
    { type: 'inline_hook_requested' },
    { type: 'run_finished', success: false },
  ].map(item => ({ ...envelope, ...item }));
  records.forEach((data, i) => {
    applyRuntimeRecord(i, { seq: i + 1, task_id: 'child', payload: { kind: 'execution', data } }, { event });
    const [decoded, raw] = event.mock.calls[i];
    expect(raw).toBe(data);
    expect(decoded).toMatchObject({
      type: data.type, taskId: 'child', runId: 'run-7', threadId: 'thread-1', agentId: 'assistant',
      parentTaskId: 'parent', parentToolCallId: 'spawn', timestamp: Date.parse(envelope.timestamp),
    });
  });
  expect(event.mock.calls.map(([decoded]) => decoded.data)).toMatchObject([
    { taskId: 'child', runId: 'run-7' },
    { ...tool, parent_message_id: 'message', input: { command: 'pwd' } },
    { ...tool, success: false },
    { context: { task_id: 'child', run_id: 'run-7', agent_id: 'assistant', thread_id: 'thread-1' } },
    { taskId: 'child', runId: 'run-7', success: false },
  ]);
});
