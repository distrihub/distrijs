import { describe, it, expect, vi, afterEach } from 'vitest'
import React from 'react'
import { renderHook, waitFor, cleanup, act } from '@testing-library/react'
import { DistriClient, type TaskSummary } from '@distri/core'
import { pollIdentity } from '../useBackgroundTasks'
import { useBackgroundTasks } from '../useBackgroundTasks'
import { createChatStore, ChatStoreContext, type ChatStore } from '../stores/chatStateStore'
import { DistriContext } from '../DistriProvider'

/**
 * Tests for the background task-monitor hook. Follows the style of
 * chatStateStore-task-tree.test.ts: a fresh store per test, plain objects
 * for wire payloads, and assertions against store state.
 *
 * The DistriClient is mocked — only `listTasks` / `cancelTask` are used.
 */

const ROOT = 'task-root-aaaaaaaa'
const CHILD1 = 'task-child1-bbbbbb'
const CHILD2 = 'task-child2-cccccc'

function summary(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: ROOT,
    thread_id: 'thread-1',
    parent_task_id: null,
    status: 'running',
    created_at: 1000,
    updated_at: 2000,
    preview: null,
    last_event_at: null,
    ...overrides,
  }
}

interface MockClient {
  listTasks: ReturnType<typeof vi.fn>
  cancelTask: ReturnType<typeof vi.fn>
}

function makeClient(responses: TaskSummary[] | (() => TaskSummary[])): MockClient {
  const resolve = typeof responses === 'function' ? responses : () => responses
  return {
    listTasks: vi.fn(async () => resolve()),
    cancelTask: vi.fn(async () => undefined),
  }
}

function makeWrapper(store: ChatStore, client: MockClient) {
  return ({ children }: { children: React.ReactNode }) =>
    React.createElement(
      DistriContext.Provider,
      { value: { client: client as never, error: null, isLoading: false } },
      React.createElement(ChatStoreContext.Provider, { value: store }, children),
    )
}

afterEach(() => cleanup())

describe('useBackgroundTasks', () => {
  it('initial fetch populates the store with mapped statuses, tree wiring, and metadata', async () => {
    const store = createChatStore()
    const client = makeClient([
      summary({ id: ROOT, status: 'running' }),
      summary({
        id: CHILD1,
        parent_task_id: ROOT,
        status: 'completed',
        preview: 'rendered scene 2',
        last_event_at: 3000,
      }),
      summary({ id: CHILD2, parent_task_id: ROOT, status: 'canceled' }),
    ])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 60_000 }),
      { wrapper: makeWrapper(store, client) },
    )

    await waitFor(() => expect(result.current.tasks).toHaveLength(3))

    expect(client.listTasks).toHaveBeenCalledWith({ threadId: 'thread-1', parentTaskId: undefined })

    const root = store.getState().tasks.get(ROOT)!
    expect(root.status).toBe('running')
    expect(root.parentTaskId).toBeUndefined()
    expect(root.childTaskIds).toEqual([CHILD1, CHILD2])
    expect(root.startTime).toBe(1000)

    const child1 = store.getState().tasks.get(CHILD1)!
    expect(child1.parentTaskId).toBe(ROOT)
    expect(child1.status).toBe('completed')
    expect(child1.endTime).toBe(3000) // terminal → last_event_at
    expect(child1.metadata).toMatchObject({
      preview: 'rendered scene 2',
      last_event_at: 3000,
      remote_status: 'completed',
    })

    // canceled has no TaskState equivalent → failed, raw status preserved.
    const child2 = store.getState().tasks.get(CHILD2)!
    expect(child2.status).toBe('failed')
    expect(child2.metadata).toMatchObject({ remote_status: 'canceled' })
  })

  it('maps input_required to running (non-terminal) and keeps polling on it', async () => {
    const store = createChatStore()
    const client = makeClient([summary({ id: ROOT, status: 'input_required' })])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 20 }),
      { wrapper: makeWrapper(store, client) },
    )

    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    expect(store.getState().tasks.get(ROOT)!.status).toBe('running')

    // input_required is non-terminal, so the poll loop must keep going.
    await waitFor(() => expect(client.listTasks.mock.calls.length).toBeGreaterThanOrEqual(3))
  })

  it('stops polling once every listed task is terminal', async () => {
    const store = createChatStore()
    const client = makeClient([
      summary({ id: ROOT, status: 'completed' }),
      summary({ id: CHILD1, parent_task_id: ROOT, status: 'failed' }),
    ])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 20 }),
      { wrapper: makeWrapper(store, client) },
    )

    await waitFor(() => expect(result.current.tasks).toHaveLength(2))
    expect(client.listTasks).toHaveBeenCalledTimes(1)

    // Give the (stopped) loop several poll intervals — no further fetches.
    await act(() => new Promise((r) => setTimeout(r, 120)))
    expect(client.listTasks).toHaveBeenCalledTimes(1)
  })

  it('refresh() re-fetches after polling has stopped', async () => {
    const store = createChatStore()
    const client = makeClient([summary({ id: ROOT, status: 'completed' })])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 20 }),
      { wrapper: makeWrapper(store, client) },
    )

    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    expect(client.listTasks).toHaveBeenCalledTimes(1)

    await act(() => result.current.refresh())
    expect(client.listTasks).toHaveBeenCalledTimes(2)
  })

  it('hydrates a placeholder parent for parentTaskId-scoped listings (root excluded)', async () => {
    const store = createChatStore()
    const client = makeClient([
      summary({ id: CHILD1, parent_task_id: ROOT, status: 'running' }),
    ])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { parentTaskId: ROOT, pollMs: 60_000 }),
      { wrapper: makeWrapper(store, client) },
    )

    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    expect(client.listTasks).toHaveBeenCalledWith({ threadId: 'thread-1', parentTaskId: ROOT })

    // The scoped listing excludes ROOT, but SubTaskTree needs a root to
    // anchor at — the merge hydrates a placeholder.
    const root = store.getState().tasks.get(ROOT)!
    expect(root).toBeTruthy()
    expect(root.childTaskIds).toEqual([CHILD1])
    expect(store.getState().getTaskTree(ROOT).map((t) => t.id)).toEqual([ROOT, CHILD1])
  })

  it('merging is idempotent and preserves event-path state (title, children, startTime)', async () => {
    const store = createChatStore()
    // Seed the store via the event path first.
    store.getState().processMessage(
      { type: 'run_started', taskId: ROOT, data: { taskId: ROOT } } as never,
      true,
    )
    store.getState().updateTask(ROOT, { title: 'Sub-agent: planner', startTime: 42 })

    const client = makeClient([
      summary({ id: ROOT, status: 'completed', last_event_at: 5000 }),
      summary({ id: CHILD1, parent_task_id: ROOT, status: 'running' }),
    ])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 20 }),
      { wrapper: makeWrapper(store, client) },
    )

    // Wait for at least two polls so the merge runs more than once.
    await waitFor(() => expect(client.listTasks.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(result.current.tasks).toHaveLength(2)

    const root = store.getState().tasks.get(ROOT)!
    expect(root.title).toBe('Sub-agent: planner') // event-path title preserved
    expect(root.startTime).toBe(42)               // event-path startTime preserved
    expect(root.status).toBe('completed')         // poll status applied
    expect(root.childTaskIds.filter((id) => id === CHILD1)).toHaveLength(1) // no dupes
  })

  it('cancel() delegates to client.cancelTask(agentId, taskId) and refreshes', async () => {
    const store = createChatStore()
    const client = makeClient([summary({ id: ROOT, status: 'completed' })])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 60_000, agentId: 'blink_video' }),
      { wrapper: makeWrapper(store, client) },
    )
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))

    await act(() => result.current.cancel(ROOT))
    expect(client.cancelTask).toHaveBeenCalledWith('blink_video', ROOT)
    expect(client.listTasks.mock.calls.length).toBeGreaterThanOrEqual(2) // refreshed after cancel
  })

  it('cancel() without an agentId rejects with a clear error', async () => {
    const store = createChatStore()
    const client = makeClient([summary({ id: ROOT, status: 'completed' })])

    const { result } = renderHook(
      () => useBackgroundTasks('thread-1', { pollMs: 60_000 }),
      { wrapper: makeWrapper(store, client) },
    )
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))

    await expect(result.current.cancel(ROOT)).rejects.toThrow(/agentId/)
    expect(client.cancelTask).not.toHaveBeenCalled()
  })

  it('does nothing while disabled, fetches once enabled', async () => {
    const store = createChatStore()
    const client = makeClient([summary({ id: ROOT, status: 'completed' })])

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useBackgroundTasks('thread-1', { pollMs: 60_000, enabled }),
      { wrapper: makeWrapper(store, client), initialProps: { enabled: false } },
    )

    await act(() => new Promise((r) => setTimeout(r, 30)))
    expect(client.listTasks).not.toHaveBeenCalled()
    expect(result.current.tasks).toHaveLength(0)

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    expect(client.listTasks).toHaveBeenCalledTimes(1)
  })

  describe('two tabs of one person on one thread (T8378)', () => {
    /** Web Locks and BroadcastChannel in memory: one holder per name; posts reach the other channels. */
    function crossTabEnv() {
      const held = new Set<string>()
      const waiting: Array<{ name: string; grant: () => void }> = []
      const locks = {
        request(name: string, options: { signal?: AbortSignal }, cb: (l: unknown) => Promise<unknown>) {
          return new Promise((resolve, reject) => {
            const grant = () => {
              held.add(name)
              void Promise.resolve(cb({})).then((v) => {
                held.delete(name)
                resolve(v)
                const i = waiting.findIndex((w) => w.name === name)
                if (i >= 0) waiting.splice(i, 1)[0].grant()
              })
            }
            if (!held.has(name)) grant()
            else {
              const entry = { name, grant }
              waiting.push(entry)
              options.signal?.addEventListener('abort', () => {
                const i = waiting.indexOf(entry)
                if (i >= 0) {
                  waiting.splice(i, 1)
                  reject(new Error('aborted'))
                }
              })
            }
          })
        },
      }
      const byName = new Map<string, Set<{ l: Set<(e: { data: unknown }) => void> }>>()
      const channel = (name: string) => {
        const peers = byName.get(name) ?? new Set()
        byName.set(name, peers)
        const self = { l: new Set<(e: { data: unknown }) => void>() }
        peers.add(self)
        return {
          postMessage: (data: unknown) => {
            for (const p of peers) if (p !== self) p.l.forEach((f) => queueMicrotask(() => f({ data: structuredClone(data) })))
          },
          addEventListener: (_: 'message', f: (e: { data: unknown }) => void) => self.l.add(f),
          removeEventListener: (_: 'message', f: (e: { data: unknown }) => void) => self.l.delete(f),
          close: () => peers.delete(self),
        }
      }
      return { locks, channel, visibility: null }
    }

    /** A client that signs in with a token the test changes in place, as DistriProvider does. */
    function signedIn(token: string | undefined, rows: TaskSummary[] = [summary({ id: ROOT, status: 'running' })]) {
      const listeners = new Set<() => void>()
      let current = token
      return Object.assign(makeClient(() => rows), {
        getTokens: () => ({ accessToken: current }),
        onCredentialsChange: (l: () => void) => {
          listeners.add(l)
          return () => listeners.delete(l)
        },
        setToken(next: string | undefined) {
          current = next
          listeners.forEach((l) => l())
        },
      })
    }

    it('one tab polls for both; the other tab shows the same tasks without a request of its own', async () => {
      const env = crossTabEnv()
      const storeA = createChatStore()
      const storeB = createChatStore()
      const clientA = signedIn('token-x')
      const clientB = signedIn('token-x')
      const a = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(storeA, clientA) })
      await waitFor(() => expect(a.result.current.tasks).toHaveLength(1))
      const b = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(storeB, clientB) })
      await waitFor(() => expect(b.result.current.tasks).toHaveLength(1))
      expect(clientA.listTasks).toHaveBeenCalledTimes(1)
      expect(clientB.listTasks).not.toHaveBeenCalled()
      expect(storeB.getState().tasks.get(ROOT)?.status).toBe('running')
      // Tab A closes: tab B takes over the polling.
      a.unmount()
      await waitFor(() => expect(clientB.listTasks).toHaveBeenCalledTimes(1))
      b.unmount()
    })

    it('follows the person: another token on the same client leaves the old poller and starts its own', async () => {
      const env = crossTabEnv()
      const storeA = createChatStore()
      const storeB = createChatStore()
      const clientA = signedIn('token-x', [summary({ id: ROOT, status: 'running' })])
      const clientB = signedIn('token-x', [summary({ id: ROOT, status: 'running' })])
      const a = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(storeA, clientA) })
      await waitFor(() => expect(a.result.current.tasks).toHaveLength(1))
      const b = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(storeB, clientB) })
      await waitFor(() => expect(b.result.current.tasks).toHaveLength(1))
      expect(clientB.listTasks).not.toHaveBeenCalled()
      // Tab A signs in as Y, the same thread mounted: it leads Y's poll; B takes X's over.
      act(() => clientA.setToken('token-y'))
      await waitFor(() => expect(clientA.listTasks).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(clientB.listTasks).toHaveBeenCalledTimes(1))
      // B polling X's again does not reach A (another person now), and A's poll does not reach B.
      const aCalls = clientA.listTasks.mock.calls.length
      await act(async () => {
        await b.result.current.refresh()
      })
      await waitFor(() => expect(clientB.listTasks).toHaveBeenCalledTimes(2))
      expect(clientA.listTasks).toHaveBeenCalledTimes(aCalls)
      a.unmount()
      b.unmount()
    })

    it('a sign-out stops polling and drops the tasks; a follower hears nothing more', async () => {
      const env = crossTabEnv()
      const storeA = createChatStore()
      const storeB = createChatStore()
      const clientA = signedIn('token-x')
      const clientB = signedIn('token-x')
      const a = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(storeA, clientA) })
      await waitFor(() => expect(a.result.current.tasks).toHaveLength(1))
      const b = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(storeB, clientB) })
      await waitFor(() => expect(b.result.current.tasks).toHaveLength(1))
      act(() => clientB.setToken(undefined))
      await waitFor(() => expect(b.result.current.tasks).toEqual([]))
      await act(async () => {
        await a.result.current.refresh()
      })
      await waitFor(() => expect(clientA.listTasks).toHaveBeenCalledTimes(2))
      expect(b.result.current.tasks).toEqual([])
      expect(clientB.listTasks).not.toHaveBeenCalled()
      // A refresh while signed out sends nothing.
      await act(async () => {
        await b.result.current.refresh()
      })
      expect(clientB.listTasks).not.toHaveBeenCalled()
      a.unmount()
      b.unmount()
    })

    it('mounted before the token arrives: polls nothing (no shared empty key), then polls once signed in', async () => {
      const env = crossTabEnv()
      const store = createChatStore()
      const client = signedIn(undefined)
      const h = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: env }), { wrapper: makeWrapper(store, client) })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(client.listTasks).not.toHaveBeenCalled()
      act(() => client.setToken('token-x'))
      await waitFor(() => expect(h.result.current.tasks).toHaveLength(1))
      expect(client.listTasks).toHaveBeenCalledTimes(1)
      h.unmount()
    })

    const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const jwt = (sub: string, expSecondsFromNow: number) =>
      `${b64url({ alg: 'none' })}.${b64url({ sub, exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`
    /** A real client whose listTasks the test answers. */
    function realClient(config: ConstructorParameters<typeof DistriClient>[0]) {
      const client = new DistriClient(config)
      const listTasks = vi.fn(async () => [summary({ id: ROOT, status: 'running' })])
      Object.assign(client, { listTasks, cancelTask: vi.fn() })
      return { client, listTasks }
    }
    const solo = { locks: null, visibility: null }

    it('a render during a token refresh (the token cleared for a moment) keeps polling and keeps its tasks', async () => {
      let land!: (token: string) => void
      const { client, listTasks } = realClient({
        baseUrl: 'http://api.test/v1',
        accessToken: jwt('u1', -10), // expired: the next request refreshes it
        onTokenRefresh: () => new Promise<string>((r) => (land = r)),
      })
      const store = createChatStore()
      const h = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 30, pollEnv: solo }), { wrapper: makeWrapper(store, client as never) })
      await waitFor(() => expect(h.result.current.tasks).toHaveLength(1))
      void client.ensureAccessToken() // the refresh starts: the client holds no token now
      expect(client.getTokens().accessToken).toBeUndefined()
      h.rerender()
      expect(h.result.current.tasks).toHaveLength(1)
      const before = listTasks.mock.calls.length
      await waitFor(() => expect(listTasks.mock.calls.length).toBeGreaterThan(before + 1))
      await act(async () => land(jwt('u1', 3600))) // the same person again
      const after = listTasks.mock.calls.length
      await waitFor(() => expect(listTasks.mock.calls.length).toBeGreaterThan(after + 1))
      expect(h.result.current.tasks).toHaveLength(1)
      h.unmount()
    })

    it('a client with no auth at all (a local server, cookie auth) polls on its own', async () => {
      const { client, listTasks } = realClient({ baseUrl: 'http://localhost:3033/v1' })
      expect(pollIdentity(client)).toEqual({ mode: 'solo' })
      const store = createChatStore()
      const h = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000 }), { wrapper: makeWrapper(store, client as never) })
      await waitFor(() => expect(h.result.current.tasks).toHaveLength(1))
      expect(listTasks).toHaveBeenCalledTimes(1)
      // One that manages tokens and holds none is signed out: nothing.
      expect(pollIdentity(new DistriClient({ baseUrl: 'http://x', onTokenRefresh: async () => null }))).toEqual({ mode: 'none' })
      h.unmount()
    })

    it('a workspace switch with the same token re-keys the poll; lock and channel names carry no workspace or person', async () => {
      const env = crossTabEnv()
      const names: string[] = []
      const record = {
        ...env,
        channel: (name: string) => {
          names.push(name)
          return env.channel(name)
        },
      }
      const { client, listTasks } = realClient({ baseUrl: 'http://api.test/v1', accessToken: jwt('u1', 3600), workspaceId: 'w1' })
      const store = createChatStore()
      const h = renderHook(() => useBackgroundTasks('thread-1', { pollMs: 60_000, pollEnv: record }), { wrapper: makeWrapper(store, client as never) })
      await waitFor(() => expect(h.result.current.tasks).toHaveLength(1))
      expect(listTasks).toHaveBeenCalledTimes(1)
      act(() => {
        client.workspaceId = 'w2'
      })
      await waitFor(() => expect(listTasks).toHaveBeenCalledTimes(2))
      const pollNames = names.filter((n) => n.startsWith('distri-poll:'))
      expect(new Set(pollNames).size).toBe(2)
      for (const n of pollNames) expect(n).not.toMatch(/w1|w2|u1|thread-1/)
      h.unmount()
    })

    it('the one-off refresh (no loop mounted) drops its answer when another person signed in while it was on its way', async () => {
      const store = createChatStore()
      const client = signedIn('token-x')
      let answer!: (rows: TaskSummary[]) => void
      client.listTasks.mockImplementationOnce(() => new Promise<TaskSummary[]>((r) => (answer = r)))
      const h = renderHook(() => useBackgroundTasks('thread-1', { enabled: false }), { wrapper: makeWrapper(store, client) })
      let done!: Promise<void>
      act(() => {
        done = h.result.current.refresh()
      })
      act(() => client.setToken('token-y'))
      await act(async () => {
        answer([summary({ id: ROOT, status: 'running' })])
        await done
      })
      expect(h.result.current.tasks).toEqual([])
      expect(store.getState().tasks.size).toBe(0)
      h.unmount()
    })

    it('a 429 holds the next poll back for its retry_after instead of polling every pollMs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
      try {
        const store = createChatStore()
        const client = makeClient([summary({ status: 'running' })])
        client.listTasks
          .mockRejectedValueOnce(Object.assign(new Error('limited'), { statusCode: 429, details: { retry_after: 30 } }))
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        renderHook(() => useBackgroundTasks('thread-1', { pollMs: 4000, pollEnv: { locks: null, visibility: null } }), {
          wrapper: makeWrapper(store, client),
        })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(29_000)
        })
        expect(client.listTasks).toHaveBeenCalledTimes(1)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000)
        })
        expect(client.listTasks).toHaveBeenCalledTimes(2)
        warn.mockRestore()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

