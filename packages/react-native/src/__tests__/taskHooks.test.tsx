import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DistriNativeProvider } from '../DistriNativeProvider';
import { useQuestions, useTask, useTasks } from '../index';

vi.mock('react-native', async () => import('./react-native.mock'));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/**
 * The task hooks on React Native: DistriNativeProvider's client feeds them
 * (no TaskApiProvider), every call goes through config.fetchImpl (expo/fetch
 * on a phone), and a stream that cannot open falls back to polling.
 */
describe('task hooks under DistriNativeProvider', () => {
  afterEach(cleanup);

  function setup(events: (init?: RequestInit) => Response | Promise<Response>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let answered = false;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const path = new URL(url).pathname.replace(/^\/v1/, '');
      if (path === '/events') return events(init);
      if (path === '/tasks') return json([{ id: 't1', title: 'Counter-arguments', state: answered ? 'working' : 'needs_input', created_at: 1_700_000_000_000, updated_at: 1_700_000_000_000 }]);
      if (path === '/tasks/t1') return json({ id: 't1', title: 'Counter-arguments', state: 'working', inputs: { topic: 'x' } });
      if (path === '/runs/t1') return json({ task_id: 't1', state: 'working', children: [{ task_id: 'c1', parent_task_id: 't1', state: 'done', children: [] }] });
      if (path === '/tasks/t1/files') return json([]);
      if (path === '/tasks/t1/cancel') return json({ id: 't1', state: 'canceled' });
      if (path === '/questions') return json(answered ? [] : [{ call_id: 'q1', task_id: 't1', kind: 'ask_user', question: 'Which game?', choices: ['A', 'B'], asked_at: '2026-12-13T10:00:00Z' }]);
      if (path === '/pending-calls/q1/answer') {
        answered = true;
        return json({ id: 'q1', status: 'completed' });
      }
      return json({ error: 'not found' }, 404);
    });
    const config = { baseUrl: 'http://localhost:1341/v1', accessToken: 'tok', retryAttempts: 0, fetchImpl: fetchImpl as unknown as typeof fetch };
    const wrapper = ({ children }: { children: ReactNode }) => <DistriNativeProvider config={config}>{children}</DistriNativeProvider>;
    return { calls, wrapper };
  }

  it('lists, answers and cancels through the native client', async () => {
    // A phone fetch with no streaming body: the hooks poll.
    const { calls, wrapper } = setup(() => new Response(null, { status: 200 }));
    const { result } = renderHook(() => ({ list: useTasks(), qs: useQuestions(), one: useTask('t1') }), { wrapper });

    await waitFor(() => expect(result.current.list.tasks.map((t) => t.state)).toEqual(['needs_input']));
    await waitFor(() => expect(result.current.qs.questions[0]?.question).toBe('Which game?'));
    expect(result.current.list.tasks[0].createdAt).toBe(new Date(1_700_000_000_000).toISOString());
    await waitFor(() => expect(result.current.list.live).toBe('polling'));

    await act(() => result.current.qs.answer('q1', { choice: 'B' }));
    expect(result.current.qs.questions).toHaveLength(0);
    const answer = calls.find((c) => c.url.endsWith('/pending-calls/q1/answer'));
    expect(JSON.parse(String(answer?.init?.body))).toEqual({ choice: 'B' });

    await waitFor(() => expect(result.current.one.task?.childTasks.map((c) => c.id)).toEqual(['c1']));
    expect(result.current.one.task?.inputs).toEqual({ topic: 'x' });
    await act(() => result.current.one.cancel());
    expect(calls.some((c) => c.url.endsWith('/tasks/t1/cancel') && c.init?.method === 'POST')).toBe(true);

    // The bearer goes in a header, never the URL.
    const auth = new Headers(calls[0].init?.headers).get('Authorization');
    expect(auth).toBe('Bearer tok');
    expect(calls.every((c) => !c.url.includes('tok'))).toBe(true);
  });

  it('goes live when fetchImpl streams /v1/events', async () => {
    const { wrapper } = setup(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(': hello\n\n'));
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        ),
    );
    const { result } = renderHook(() => useTasks(), { wrapper });
    await waitFor(() => expect(result.current.live).toBe('live'));
  });
});
