import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DistriClient } from '../distri-client'
import { ApiError } from '../types'
import { TaskRetryConflictError, isTaskRowStateTerminal, TASK_ROW_STATES } from '../durable-runs'

/**
 * The Tasks redesign A client (distri-cloud contract v1, server PR #392):
 *   GET  /v1/tasks          order, search, since/until, state (incl. no_reply), tags, with_total=1, with_no_reply=1
 *   GET  /v1/task-threads   open/ended, tags, kind, agent_id, search, order, limit/offset
 *   GET  /v1/runs/counts    kind, tags, with_no_reply=1
 *   GET  /v1/tasks/{id}     steps[], questions[] (answer, answered_at), with_no_reply=1
 *   POST /v1/tasks/{id}/retry {client_ref}: 201 new, 200 same client_ref, 409 another task's
 * fetch is mocked; every request's URL and body is checked.
 */

const BASE_URL = 'http://localhost:9999/v1'
let fetchMock: ReturnType<typeof vi.fn>
const originalFetch = globalThis.fetch

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })

function makeClient(): DistriClient {
  return new DistriClient({ baseUrl: BASE_URL, headers: { Authorization: 'Bearer test-token' }, retryAttempts: 0 })
}

/** The query of the n-th call, as a plain object (repeated keys as arrays). */
function query(n = 0): { path: string; params: Record<string, string | string[]> } {
  const url = new URL(String(fetchMock.mock.calls[n][0]))
  const params: Record<string, string | string[]> = {}
  for (const k of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(k)
    params[k] = all.length > 1 ? all : all[0]
  }
  return { path: url.pathname.replace(/^\/v1/, ''), params }
}

const row = (o: Record<string, unknown> = {}) => ({
  id: 't1', n: 7, title: 'Essay feedback', kind: 'feedback', agent_id: 'tutor', tags: ['class:7b'],
  state: 'done', status: 'completed', thread_id: 'th1', parent_task_id: null,
  created_at: 1_765_000_000_000, updated_at: 1_765_000_100_000, ended_at: 1_765_000_100_000, ...o,
})

beforeEach(() => {
  fetchMock = vi.fn()
  globalThis.fetch = fetchMock as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('states', () => {
  it('no_reply is a filterable, ended state', () => {
    expect(TASK_ROW_STATES).toContain('no_reply')
    expect(TASK_ROW_STATES).not.toContain('unknown')
    expect(isTaskRowStateTerminal('no_reply')).toBe(true)
    expect(isTaskRowStateTerminal('unknown')).toBe(false)
  })
})

describe('listTaskRows (bare array, as before)', () => {
  it('sends each new filter on its own', async () => {
    const cases: Array<[Parameters<DistriClient['listTaskRows']>[0], Record<string, string | string[]>]> = [
      [{ order: 'activity' }, { order: 'activity' }],
      [{ order: 'created' }, { order: 'created' }],
      [{ order: 'ended_at' }, { order: 'ended_at' }],
      [{ search: '  essay  ' }, { search: 'essay' }],
      [{ since: '2026-12-01T00:00:00Z' }, { since: '2026-12-01T00:00:00Z' }],
      [{ until: new Date('2026-12-15T00:00:00Z') }, { until: '2026-12-15T00:00:00.000Z' }],
      [{ state: 'failed' }, { state: 'failed' }],
      [{ states: ['done', 'failed'] }, { state: 'done,failed' }],
      [{ state: 'no_reply' }, { state: 'no_reply' }],
      [{ tags: ['class:7b', 'term:2'] }, { tag: ['class:7b', 'term:2'] }],
      [{ withNoReply: true }, { with_no_reply: '1' }],
    ]
    const client = makeClient()
    for (const [i, [q, want]] of cases.entries()) {
      fetchMock.mockResolvedValueOnce(json([]))
      await client.listTaskRows(q)
      expect(query(i), JSON.stringify(q)).toEqual({ path: '/tasks', params: want })
    }
  })

  it('unknown is not a filter: dropped, never sent as state=unknown (the server answers 400)', async () => {
    fetchMock.mockResolvedValueOnce(json([]))
    // @ts-expect-error unknown is not a TaskStateFilter
    await makeClient().listTaskRows({ states: ['unknown', 'failed'] })
    expect(query().params).toEqual({ state: 'failed' })
  })

  it('a blank search is not sent', async () => {
    fetchMock.mockResolvedValueOnce(json([]))
    await makeClient().listTaskRows({ search: '   ' })
    expect(query().params).toEqual({})
  })

  it('without asking, an unknown state word still reads as working (0.6.0-rc behaviour)', async () => {
    fetchMock.mockResolvedValueOnce(json([row({ state: 'paused_for_lunch' })]))
    const rows = await makeClient().listTaskRows()
    expect(rows[0].state).toBe('working')
    expect(rows[0].rawState).toBeUndefined()
  })

  it('asking for no_reply reads it as its own state, and an unknown word as unknown', async () => {
    fetchMock.mockResolvedValueOnce(json([row({ state: 'no_reply' }), row({ id: 't2', state: 'paused_for_lunch' })]))
    const rows = await makeClient().listTaskRows({ withNoReply: true })
    expect(rows.map((r) => r.state)).toEqual(['no_reply', 'unknown'])
    expect(rows[1].rawState).toBe('paused_for_lunch')
    expect(rows[0].endedAt).not.toBeNull()
  })

  it('state=no_reply keeps only no_reply rows, even from a server that ignores the filter', async () => {
    fetchMock.mockResolvedValueOnce(json([row({ state: 'no_reply' }), row({ id: 't2', state: 'done' })]))
    const rows = await makeClient().listTaskRows({ state: 'no_reply' })
    expect(rows.map((r) => r.id)).toEqual(['t1'])
  })

  it('reads retry_of', async () => {
    fetchMock.mockResolvedValueOnce(json([row({ retry_of: 't0' }), row({ id: 't2' })]))
    const rows = await makeClient().listTaskRows()
    expect(rows.map((r) => r.retryOf)).toEqual(['t0', null])
  })
})

describe('listTaskPage (with_total=1)', () => {
  it('always asks for the total and for no_reply, and reads the envelope', async () => {
    fetchMock.mockResolvedValueOnce(json({ rows: [row({ state: 'no_reply' })], total: 41, has_more: true }, 200, { 'X-Total-Count': '41' }))
    const page = await makeClient().listTaskPage({ order: 'ended_at', search: 'essay', states: ['no_reply', 'failed'], limit: 1, offset: 20 })
    expect(query()).toEqual({
      path: '/tasks',
      params: { order: 'ended_at', search: 'essay', state: 'no_reply,failed', with_no_reply: '1', with_total: '1', limit: '1', offset: '20' },
    })
    expect(page.total).toBe(41)
    expect(page.hasMore).toBe(true)
    expect(page.rows[0].state).toBe('no_reply')
  })

  it('never reads an unknown state as working', async () => {
    fetchMock.mockResolvedValueOnce(json({ rows: [row({ state: 'snoozed' })], total: 1, has_more: false }))
    const page = await makeClient().listTaskPage()
    expect(page.rows[0].state).toBe('unknown')
    expect(page.rows[0].rawState).toBe('snoozed')
  })

  it('an empty envelope (no caller) is an empty page', async () => {
    fetchMock.mockResolvedValueOnce(json({ rows: [], total: 0, has_more: false }))
    expect(await makeClient().listTaskPage()).toEqual({ rows: [], total: 0, hasMore: false })
  })

  it('a server that still sends a bare array gives a page from it', async () => {
    fetchMock.mockResolvedValueOnce(json([row(), row({ id: 't2' })]))
    const page = await makeClient().listTaskPage({ offset: 10 })
    expect(page).toMatchObject({ total: 12, hasMore: false })
    expect(page.rows).toHaveLength(2)
  })
})

describe('listTaskThreads (GET /v1/task-threads)', () => {
  const thread = {
    thread_id: 'th1',
    title: 'Essay feedback',
    agent_id: 'tutor',
    tags: ['class:7b'],
    updated_at: 1_765_000_200_000,
    ended_at: null,
    latest: { kind: 'question', text: 'Which rubric?', at: 1_765_000_200_000 },
    rollup: { queued: 0, working: 0, needs_input: 1, done: 2, failed: 0, canceled: 0, no_reply: 1, total: 4 },
    question: { call_id: 'q1', task_id: 't3', thread_id: 'th1', kind: 'ask_user', question: 'Which rubric?', choices: ['A', 'B'], asked_at: '2026-12-15T10:00:00Z' },
    tasks: [row(), row({ id: 't2', state: 'no_reply' }), row({ id: 't3', state: 'needs_input', ended_at: null })],
    ended_as: null,
    cost: null,
  }

  it('sends each filter', async () => {
    const cases: Array<[Parameters<DistriClient['listTaskThreads']>[0], Record<string, string>]> = [
      [{}, {}],
      [{ status: 'open' }, { open: '1' }],
      [{ status: 'ended' }, { ended: '1' }],
      [{ tags: ['class:7b', ' term:2 ', ''] }, { tags: 'class:7b,term:2' }],
      [{ kind: 'feedback' }, { kind: 'feedback' }],
      [{ agentId: 'tutor' }, { agent_id: 'tutor' }],
      [{ search: ' essay ' }, { search: 'essay' }],
      [{ order: 'activity' }, { order: 'activity' }],
      [{ order: 'ended_at' }, { order: 'ended_at' }],
      [{ limit: 20, offset: 40 }, { limit: '20', offset: '40' }],
    ]
    const client = makeClient()
    for (const [i, [q, want]] of cases.entries()) {
      fetchMock.mockResolvedValueOnce(json({ rows: [], total: 0, has_more: false }))
      await client.listTaskThreads(q)
      expect(query(i), JSON.stringify(q)).toEqual({ path: '/task-threads', params: want })
    }
  })

  it('never sends started_by: Mine is the token', async () => {
    fetchMock.mockResolvedValueOnce(json({ rows: [], total: 0, has_more: false }))
    await makeClient().listTaskThreads({ status: 'open' })
    expect(query().params.started_by).toBeUndefined()
  })

  it('reads a thread: rollup with no_reply, question, latest, tasks', async () => {
    fetchMock.mockResolvedValueOnce(json({ rows: [thread], total: 31, has_more: true }))
    const page = await makeClient().listTaskThreads({ limit: 1 })
    expect(page.total).toBe(31)
    expect(page.hasMore).toBe(true)
    const t = page.rows[0]
    expect(t).toMatchObject({
      threadId: 'th1',
      title: 'Essay feedback',
      agentId: 'tutor',
      tags: ['class:7b'],
      endedAt: null,
      endedAs: null,
      latest: { kind: 'question', text: 'Which rubric?', at: new Date(1_765_000_200_000).toISOString() },
      rollup: { needsInput: 1, done: 2, noReply: 1, total: 4 },
    })
    expect(t.question).toMatchObject({ callId: 'q1', taskId: 't3', choices: ['A', 'B'] })
    expect(t.tasks.map((r) => r.state)).toEqual(['done', 'no_reply', 'needs_input'])
  })

  it('an ended thread says how it ended; an unknown word is unknown, never working', async () => {
    fetchMock.mockResolvedValueOnce(json({ rows: [
      { ...thread, ended_at: 1_765_000_300_000, ended_as: 'no_reply', question: null },
      { ...thread, thread_id: 'th2', ended_as: 'archived', tasks: [row({ state: 'archived' })] },
    ], total: 2, has_more: false }))
    const page = await makeClient().listTaskThreads({ status: 'ended' })
    expect(page.rows[0].endedAs).toBe('no_reply')
    expect(page.rows[0].endedAt).toBe(new Date(1_765_000_300_000).toISOString())
    expect(page.rows[1].endedAs).toBe('unknown')
    expect(page.rows[1].tasks[0].state).toBe('unknown')
  })
})

describe('live events', () => {
  it('a task.* event carries its thread_id', async () => {
    const frame = (o: unknown) => `event: task.changed\nid: 5-0\ndata: ${JSON.stringify(o)}\n\n`
    fetchMock.mockResolvedValueOnce(new Response(frame({ id: '5-0', type: 'task.changed', task_id: 't1', thread_id: 'th1', state: 'done', at: 1 }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
    const seen: unknown[] = []
    await makeClient().subscribeEvents((e) => seen.push(e))
    expect(seen).toEqual([expect.objectContaining({ type: 'task.changed', id: '5-0', taskId: 't1', threadId: 'th1' })])
  })
})

describe('getTaskCounts (GET /v1/runs/counts)', () => {
  it('sends kind, tags and with_no_reply', async () => {
    fetchMock.mockResolvedValueOnce(json({ queued: 1, working: 2, needs_input: 0, done: 3, failed: 1, canceled: 0, no_reply: 2, total: 9 }))
    const counts = await makeClient().getTaskCounts({ startedBy: 'me', kind: 'feedback', tags: ['class:7b', 'term:2'], withNoReply: true })
    expect(query()).toEqual({
      path: '/runs/counts',
      params: { started_by: 'me', kind: 'feedback', tags: 'class:7b,term:2', with_no_reply: '1' },
    })
    expect(counts).toEqual({ queued: 1, working: 2, needsInput: 0, done: 3, failed: 1, canceled: 0, noReply: 2, total: 9 })
  })

  it('without asking, sends no with_no_reply and noReply is 0', async () => {
    fetchMock.mockResolvedValueOnce(json({ queued: 0, working: 0, needs_input: 0, done: 4, failed: 2, canceled: 0 }))
    const counts = await makeClient().getTaskCounts()
    expect(query()).toEqual({ path: '/runs/counts', params: {} })
    expect(counts.noReply).toBe(0)
  })
})

describe('getTaskDetail (GET /v1/tasks/{id})', () => {
  function route(detail: unknown) {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname.replace(/^\/v1/, '')
      if (path === '/tasks/t1') return json(detail)
      if (path === '/runs/t1') return json({ task_id: 't1', children: [] })
      if (path === '/tasks/t1/files') return json([])
      return json({ error: 'not found' }, 404)
    })
  }

  it('asks for the run tree by default, and never with runTree: false (distri cloud has no /v1/runs/{id})', async () => {
    route(row({ state: 'working', ended_at: null }))
    await makeClient().getTaskDetail('t1')
    const paths = () => fetchMock.mock.calls.map((c) => new URL(String(c[0])).pathname.replace(/^\/v1/, ''))
    expect(paths()).toContain('/runs/t1')
    fetchMock.mockClear()
    const cloud = new DistriClient({ baseUrl: BASE_URL, headers: { Authorization: 'Bearer test-token' }, retryAttempts: 0, runTree: false })
    await cloud.getTaskDetail('t1')
    expect(paths()).not.toContain('/runs/t1')
    // the smaller tasks come from the parent_task_id list instead
    expect(fetchMock.mock.calls.some((c) => new URL(String(c[0])).searchParams.get('parent_task_id') === 't1')).toBe(true)
  })

  it('reads steps and questions, answered ones kept', async () => {
    route(row({
      state: 'done',
      steps: [
        { text: 'Reading the essay', at: 1_765_000_010_000, state: 'done' },
        { text: 'Writing feedback', at: 1_765_000_020_000, state: 'done' },
        { text: '', at: 1, state: 'done' },
      ],
      questions: [
        { call_id: 'q1', task_id: 't1', kind: 'ask_user', question: 'Which rubric?', asked_at: '2026-12-15T10:00:00Z', status: 'completed', answer: 'B', answered_at: '2026-12-15T10:05:00+00:00' },
        { call_id: 'q2', task_id: 't1', kind: 'approval', summary: 'Send to parents?', asked_at: '2026-12-15T10:06:00Z', status: 'expired', answer: null, answered_at: null },
      ],
    }))
    const t = await makeClient().getTaskDetail('t1')
    expect(t.steps).toEqual([
      { text: 'Reading the essay', at: new Date(1_765_000_010_000).toISOString(), state: 'done' },
      { text: 'Writing feedback', at: new Date(1_765_000_020_000).toISOString(), state: 'done' },
    ])
    expect(t.questions).toEqual([
      expect.objectContaining({ callId: 'q1', kind: 'ask_user', question: 'Which rubric?', status: 'completed', answer: 'B', answeredAt: '2026-12-15T10:05:00.000Z' }),
      expect.objectContaining({ callId: 'q2', kind: 'approval', summary: 'Send to parents?', status: 'expired', answer: null, answeredAt: null }),
    ])
  })

  it('a current step is marked current', async () => {
    route(row({ state: 'working', ended_at: null, steps: [{ text: 'Writing feedback', at: 1_765_000_020_000, state: 'current' }], questions: [] }))
    const t = await makeClient().getTaskDetail('t1')
    expect(t.steps?.[0].state).toBe('current')
    expect(t.questions).toEqual([])
  })

  it('an older server without steps or questions leaves them absent', async () => {
    route(row())
    const t = await makeClient().getTaskDetail('t1')
    expect('steps' in t).toBe(false)
    expect('questions' in t).toBe(false)
    expect(String(fetchMock.mock.calls.find((c) => String(c[0]).includes('/tasks/t1?') || String(c[0]).endsWith('/tasks/t1'))?.[0])).toBe(`${BASE_URL}/tasks/t1`)
  })

  it('withNoReply asks for it and reads it strictly', async () => {
    route(row({ state: 'no_reply' }))
    const t = await makeClient().getTaskDetail('t1', { withNoReply: true })
    const urls = fetchMock.mock.calls.map((c) => String(c[0]))
    expect(urls).toContain(`${BASE_URL}/tasks/t1?with_no_reply=1`)
    expect(t.state).toBe('no_reply')
  })
})

describe('retryTask (POST /v1/tasks/{id}/retry)', () => {
  const posted = (n = 0) => ({ url: String(fetchMock.mock.calls[n][0]), init: fetchMock.mock.calls[n][1] as RequestInit })

  it('201: a new task, retry_of set; client_ref sent once, never retried', async () => {
    fetchMock.mockResolvedValueOnce(json(row({ id: 't9', state: 'queued', ended_at: null, retry_of: 't1' }), 201))
    const r = await makeClient().retryTask('t1', { clientRef: 'ref-1' })
    expect(posted().url).toBe(`${BASE_URL}/tasks/t1/retry`)
    expect(posted().init.method).toBe('POST')
    expect(JSON.parse(String(posted().init.body))).toEqual({ client_ref: 'ref-1' })
    expect(r).toMatchObject({ existing: false, task: { id: 't9', retryOf: 't1', state: 'queued' } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('200: the same client_ref answers with the retry made before', async () => {
    fetchMock.mockResolvedValueOnce(json(row({ id: 't9', state: 'working', ended_at: null, retry_of: 't1' }), 200))
    const r = await makeClient().retryTask('t1', { clientRef: 'ref-1' })
    expect(r.existing).toBe(true)
    expect(r.task.id).toBe('t9')
  })

  it('no client_ref: an empty body', async () => {
    fetchMock.mockResolvedValueOnce(json(row({ id: 't9', state: 'queued', retry_of: 't1' }), 201))
    await makeClient().retryTask('t1')
    expect(JSON.parse(String(posted().init.body))).toEqual({})
  })

  it('409: a client_ref of another task is a TaskRetryConflictError with the server words', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'client_ref names another task' }, 409))
    const err = await makeClient().retryTask('t1', { clientRef: 'ref-of-t2' }).catch((e) => e)
    expect(err).toBeInstanceOf(TaskRetryConflictError)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.statusCode).toBe(409)
    expect(err.taskId).toBe('t1')
    expect(err.message).toBe('client_ref names another task')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('other refusals are ApiErrors with their status', async () => {
    for (const status of [402, 403, 404, 429]) {
      fetchMock.mockResolvedValueOnce(json({ error: 'no' }, status))
      const err = await makeClient().retryTask('t1').catch((e) => e)
      expect(err).toBeInstanceOf(ApiError)
      expect(err).not.toBeInstanceOf(TaskRetryConflictError)
      expect(err.statusCode).toBe(status)
    }
  })
})
