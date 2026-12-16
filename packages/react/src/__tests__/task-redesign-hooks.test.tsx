import { describe, it, expect, afterEach, vi } from 'vitest'
import React from 'react'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { DistriClient, TaskRetryConflictError } from '@distri/core'
import {
  TaskApiProvider,
  createMockTaskApi,
  mockTaskRow,
  useRetryTask,
  useTask,
  useTaskCounts,
  useTaskPage,
  useTaskThreads,
  useTasks,
  type TaskApi,
} from '@distri/state/react'
import { TASK_STATE_WORDS } from '../components/tasks/parts'

/**
 * The Tasks redesign A hooks against a real DistriClient on a mocked fetch
 * (contract v1, server PR #392): each hook's request, no_reply asked for
 * explicitly, unknown states never read as working, and retry's client_ref.
 */

afterEach(() => cleanup())

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

type Handler = (path: string, params: URLSearchParams, init?: RequestInit) => Response | Promise<Response>

function setup(handler: Handler) {
  const calls: Array<{ path: string; params: URLSearchParams; init?: RequestInit }> = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname.replace(/^\/v1/, '')
    calls.push({ path, params: url.searchParams, init })
    // No live stream here: the hooks poll.
    if (path === '/events') return new Response(null, { status: 503 })
    return handler(path, url.searchParams, init)
  })
  const client = new DistriClient({
    baseUrl: 'http://localhost:9999/v1',
    headers: { Authorization: 'Bearer test-token' },
    retryAttempts: 0,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  })
  const wrapper = ({ children }: { children: React.ReactNode }) => <TaskApiProvider api={client}>{children}</TaskApiProvider>
  const of = (path: string) => calls.filter((c) => c.path === path)
  return { calls, of, wrapper, client }
}

const row = (o: Record<string, unknown> = {}) => ({
  id: 't1', title: 'Essay feedback', kind: 'feedback', state: 'done', thread_id: 'th1',
  created_at: 1_765_000_000_000, updated_at: 1_765_000_100_000, ...o,
})

const thread = (o: Record<string, unknown> = {}) => ({
  thread_id: 'th1', title: 'Essay feedback', agent_id: 'tutor', tags: ['class:7b'],
  updated_at: 1_765_000_100_000, ended_at: 1_765_000_100_000,
  latest: { kind: 'result', text: 'Ended with no reply', at: 1_765_000_100_000 },
  rollup: { queued: 0, working: 0, needs_input: 0, done: 1, failed: 0, canceled: 0, no_reply: 1, total: 2 },
  question: null, tasks: [row(), row({ id: 't2', state: 'no_reply' })], ended_as: 'no_reply', cost: null, ...o,
})

describe('useTaskThreads', () => {
  it('sends its filters, pages by thread, and refetches when they change', async () => {
    const { of, wrapper } = setup((path, p) =>
      path === '/task-threads' ? json({ rows: [thread()], total: 45, has_more: p.get('offset') !== '40' }) : json({}, 404),
    )
    const { result, rerender } = renderHook((q: Parameters<typeof useTaskThreads>[0]) => useTaskThreads(q), {
      wrapper,
      initialProps: { status: 'ended', tags: ['class:7b'], kind: 'feedback', agentId: 'tutor', search: 'essay', order: 'ended_at', limit: 20, offset: 0 },
    })
    await waitFor(() => expect(result.current.threads).toHaveLength(1))
    expect(Object.fromEntries(of('/task-threads')[0].params)).toEqual({
      ended: '1', tags: 'class:7b', kind: 'feedback', agent_id: 'tutor', search: 'essay', order: 'ended_at', limit: '20', offset: '0',
    })
    expect(result.current.total).toBe(45)
    expect(result.current.hasMore).toBe(true)
    const t = result.current.threads[0]
    expect(t.endedAs).toBe('no_reply')
    expect(t.rollup.noReply).toBe(1)
    expect(t.tasks.map((x) => x.state)).toEqual(['done', 'no_reply'])

    rerender({ status: 'open', limit: 20, offset: 40 } as Parameters<typeof useTaskThreads>[0])
    await waitFor(() => expect(result.current.hasMore).toBe(false))
    expect(Object.fromEntries(of('/task-threads').at(-1)!.params)).toEqual({ open: '1', limit: '20', offset: '40' })
  })

  it('an unknown state word is unknown, never working', async () => {
    const { wrapper } = setup((path) =>
      path === '/task-threads' ? json({ rows: [thread({ ended_as: 'archived', tasks: [row({ state: 'archived' })] })], total: 1, has_more: false }) : json({}, 404),
    )
    const { result } = renderHook(() => useTaskThreads(), { wrapper })
    await waitFor(() => expect(result.current.threads).toHaveLength(1))
    expect(result.current.threads[0].endedAs).toBe('unknown')
    expect(result.current.threads[0].tasks[0].state).toBe('unknown')
    expect(TASK_STATE_WORDS.unknown).toBe('Unknown state')
    expect(TASK_STATE_WORDS.no_reply).toBe('No reply')
  })

  it('a TaskApi without listTaskThreads (written for 0.6.0-rc) reports an error', async () => {
    const old = createMockTaskApi({ simulate: false })
    const api: TaskApi = { ...old, listTaskThreads: undefined }
    const wrapper = ({ children }: { children: React.ReactNode }) => <TaskApiProvider api={api}>{children}</TaskApiProvider>
    const { result } = renderHook(() => useTaskThreads(), { wrapper })
    await waitFor(() => expect(result.current.error?.message).toMatch(/listTaskThreads/))
    old.mock.dispose()
  })
})

describe('useTaskPage', () => {
  it('asks for the total and no_reply with every filter, roots only', async () => {
    const { of, wrapper } = setup((path) =>
      path === '/tasks' ? json({ rows: [row({ state: 'no_reply' }), row({ id: 't2', state: 'brand_new' })], total: 2, has_more: false }) : json({}, 404),
    )
    const { result } = renderHook(
      () => useTaskPage({ order: 'created', search: 'essay', since: '2026-12-01T00:00:00Z', until: '2026-12-16T00:00:00Z', states: ['no_reply', 'failed'], tags: ['class:7b'], startedBy: 'me', limit: 20 }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.tasks).toHaveLength(2))
    expect(Object.fromEntries(of('/tasks')[0].params)).toEqual({
      tag: 'class:7b', started_by: 'me', state: 'no_reply,failed', roots_only: 'true', order: 'created', search: 'essay',
      since: '2026-12-01T00:00:00Z', until: '2026-12-16T00:00:00Z', with_no_reply: '1', with_total: '1', limit: '20',
    })
    expect(result.current.tasks.map((t) => t.state)).toEqual(['no_reply', 'unknown'])
    expect(result.current.total).toBe(2)
  })
})

describe('useTasks stays as it was', () => {
  it('sends no with_no_reply or with_total unless asked, and reads the bare array', async () => {
    const { of, wrapper } = setup((path) => (path === '/tasks' ? json([row()]) : json({}, 404)))
    const { result } = renderHook(() => useTasks(), { wrapper })
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    expect(Object.fromEntries(of('/tasks')[0].params)).toEqual({ roots_only: 'true' })
  })

  it('state no_reply asks the server for it', async () => {
    const { of, wrapper } = setup((path) => (path === '/tasks' ? json([row({ state: 'no_reply' })]) : json({}, 404)))
    const { result } = renderHook(() => useTasks({ state: 'no_reply' }), { wrapper })
    await waitFor(() => expect(result.current.tasks.map((t) => t.state)).toEqual(['no_reply']))
    expect(of('/tasks')[0].params.get('state')).toBe('no_reply')
  })
})

describe('useTaskCounts', () => {
  it('kind, tags and withNoReply go to /runs/counts; noReply is counted on its own', async () => {
    const { of, wrapper } = setup((path) =>
      path === '/runs/counts' ? json({ queued: 0, working: 1, needs_input: 0, done: 2, failed: 0, canceled: 0, no_reply: 3, total: 6 }) : json({}, 404),
    )
    const { result } = renderHook(() => useTaskCounts({ startedBy: 'me', kind: 'feedback', tags: ['class:7b'], withNoReply: true }), { wrapper })
    await waitFor(() => expect(result.current.counts.noReply).toBe(3))
    expect(Object.fromEntries(of('/runs/counts')[0].params)).toEqual({ started_by: 'me', kind: 'feedback', tags: 'class:7b', with_no_reply: '1' })
    expect(result.current.open).toBe(1)
  })

  it('without withNoReply, as before', async () => {
    const { of, wrapper } = setup((path) => (path === '/runs/counts' ? json({ done: 2 }) : json({}, 404)))
    const { result } = renderHook(() => useTaskCounts({ startedOnly: true }), { wrapper })
    await waitFor(() => expect(result.current.counts.done).toBe(2))
    expect(Object.fromEntries(of('/runs/counts')[0].params)).toEqual({ started_only: 'true' })
  })
})

describe('useTask: steps, questions, no_reply and retry', () => {
  function detail(retry: Handler) {
    return setup((path, p, init) => {
      if (path === '/tasks/t1') {
        return json(row({
          state: p.get('with_no_reply') === '1' ? 'no_reply' : 'done',
          steps: [{ text: 'Reading the essay', at: 1_765_000_010_000, state: 'done' }],
          questions: [{ call_id: 'q1', task_id: 't1', kind: 'ask_user', question: 'Which rubric?', asked_at: '2026-12-15T10:00:00Z', status: 'expired', answer: null, answered_at: null }],
        }))
      }
      if (path === '/runs/t1') return json({ task_id: 't1', children: [] })
      if (path === '/tasks/t1/files') return json([])
      if (path === '/tasks/t1/retry') return retry(path, p, init)
      return json({ error: 'not found' }, 404)
    })
  }

  it('withNoReply asks for it; steps and questions come with the task', async () => {
    const { of, wrapper } = detail(() => json({}, 500))
    const { result } = renderHook(() => useTask('t1', { withNoReply: true }), { wrapper })
    await waitFor(() => expect(result.current.task?.state).toBe('no_reply'))
    expect(of('/tasks/t1')[0].params.get('with_no_reply')).toBe('1')
    expect(result.current.task?.steps?.map((s) => s.text)).toEqual(['Reading the essay'])
    expect(result.current.task?.questions?.[0]).toMatchObject({ callId: 'q1', status: 'expired', answer: null })
  })

  it('without it, the server hides no_reply as before', async () => {
    const { of, wrapper } = detail(() => json({}, 500))
    const { result } = renderHook(() => useTask('t1'), { wrapper })
    await waitFor(() => expect(result.current.task?.state).toBe('done'))
    expect(of('/tasks/t1')[0].params.has('with_no_reply')).toBe(false)
  })

  it('retry: a double tap sends one POST; a later tap reuses the client_ref', async () => {
    let n = 0
    const { of, wrapper } = detail(() => {
      n++
      return json(row({ id: 't9', state: 'queued', retry_of: 't1' }), n === 1 ? 201 : 200)
    })
    const { result } = renderHook(() => useTask('t1'), { wrapper })
    await waitFor(() => expect(result.current.task).not.toBeNull())
    let a: Awaited<ReturnType<typeof result.current.retry>> | undefined
    let b: typeof a
    await act(async () => {
      ;[a, b] = await Promise.all([result.current.retry(), result.current.retry()])
    })
    expect(of('/tasks/t1/retry')).toHaveLength(1)
    expect(a).toBe(b)
    expect(a).toMatchObject({ existing: false, task: { id: 't9', retryOf: 't1' } })
    const ref = JSON.parse(String(of('/tasks/t1/retry')[0].init?.body)).client_ref
    expect(typeof ref).toBe('string')
    expect(ref.length).toBeGreaterThan(8)

    let c: typeof a
    await act(async () => {
      c = await result.current.retry()
    })
    expect(of('/tasks/t1/retry')).toHaveLength(2)
    expect(JSON.parse(String(of('/tasks/t1/retry')[1].init?.body)).client_ref).toBe(ref)
    expect(c).toMatchObject({ existing: true, task: { id: 't9' } })
  })

  it('retry: a 409 after a first answer keeps the first answer (contract v1 known edge)', async () => {
    let n = 0
    const { wrapper } = detail(() => {
      n++
      return n === 1 ? json(row({ id: 't9', state: 'queued', retry_of: 't1' }), 201) : json({ error: 'client_ref names another task' }, 409)
    })
    const { result } = renderHook(() => useTask('t1'), { wrapper })
    await waitFor(() => expect(result.current.task).not.toBeNull())
    await act(async () => {
      await result.current.retry()
    })
    let again: Awaited<ReturnType<typeof result.current.retry>> | undefined
    await act(async () => {
      again = await result.current.retry()
    })
    expect(again).toMatchObject({ existing: true, task: { id: 't9' } })
  })
})

describe('useRetryTask', () => {
  it('a 409 with no earlier answer is a TaskRetryConflictError, shown in error', async () => {
    const { wrapper } = setup((path) => (path === '/tasks/t1/retry' ? json({ error: 'client_ref names another task' }, 409) : json({}, 404)))
    const { result } = renderHook(() => useRetryTask(), { wrapper })
    let err: unknown
    await act(async () => {
      err = await result.current.retry('t1', { clientRef: 'ref-of-t2' }).catch((e) => e)
    })
    expect(err).toBeInstanceOf(TaskRetryConflictError)
    expect(result.current.error).toBe(err)
    expect(result.current.retrying).toBe(false)
  })
})

describe('the mock task server', () => {
  it('threads, pages, counts and retries as the server does', async () => {
    const me = { kind: 'member' as const, id: 'me-1' }
    const api = createMockTaskApi({
      simulate: false,
      me,
      tasks: [
        mockTaskRow({ id: 'a', title: 'Essay A', threadId: 'th1', state: 'no_reply', startedBy: me, tags: ['class:7b'], createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T01:00:00.000Z' }),
        mockTaskRow({ id: 'b', title: 'Essay B', threadId: 'th2', state: 'working', startedBy: me, createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T01:00:00.000Z' }),
        mockTaskRow({ id: 'c', title: 'Not mine', threadId: 'th3', state: 'done', startedBy: { kind: 'member', id: 'other' } }),
      ],
    })
    const threads = await api.listTaskThreads!({ status: 'ended' })
    expect(threads.rows.map((t) => [t.threadId, t.endedAs])).toEqual([['th1', 'no_reply']])
    expect((await api.listTaskThreads!({ status: 'open' })).rows.map((t) => t.threadId)).toEqual(['th2'])
    expect((await api.listTaskThreads!({ search: 'essay b' })).rows.map((t) => t.threadId)).toEqual(['th2'])

    expect((await api.listTaskRows({})).find((t) => t.id === 'a')?.state).toBe('done')
    expect((await api.listTaskPage!({ state: 'no_reply' })).rows.map((t) => t.id)).toEqual(['a'])
    expect((await api.getTaskCounts({})).noReply).toBe(0)
    expect((await api.getTaskCounts({ withNoReply: true })).noReply).toBe(1)

    const first = await api.retryTask!('a', { clientRef: 'r1' })
    expect(first).toMatchObject({ existing: false, task: { retryOf: 'a', threadId: 'th1' } })
    expect((await api.retryTask!('a', { clientRef: 'r1' })).task.id).toBe(first.task.id)
    await expect(api.retryTask!('b', { clientRef: 'r1' })).rejects.toBeInstanceOf(TaskRetryConflictError)
    await expect(api.retryTask!('b')).rejects.toBeInstanceOf(TaskRetryConflictError)
    api.mock.dispose()
  })
})
