import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@distri/core'
import { TaskEventHub } from '../react/taskEvents'
import type { TaskApi } from '../react/TaskApiContext'

const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, '')}.s`
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

interface Open {
  /** The headers the request went with. */
  headers?: Record<string, string>
  push: (ev: TaskEvent) => void
  /** The server answers: the stream is open. */
  open: () => void
  signal?: AbortSignal
}

/** A task API whose streams the test drives. `autoOpen: false` holds each response until `open()`. */
function fakeApi(token: string, workspaceId = 'ws-1', autoOpen = true) {
  const state = { token, workspaceId }
  const opens: Open[] = []
  const api = {
    getTokens: () => ({ accessToken: state.token }),
    ensureAccessToken: async () => {},
    get workspaceId() {
      return state.workspaceId
    },
    subscribeEvents: (onEvent: (ev: TaskEvent) => void, options?: { signal?: AbortSignal; onOpen?: () => void; headers?: Record<string, string> }) => {
      opens.push({ headers: options?.headers, push: onEvent, open: () => options?.onOpen?.(), signal: options?.signal })
      if (autoOpen) options?.onOpen?.()
      return new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve()))
    },
  } as unknown as TaskApi
  return { api, state, opens }
}

const waiting = (callId: string): TaskEvent => ({ type: 'client_tool.waiting', callId, taskId: 't', data: { call_id: callId } })
const ids = (got: (TaskEvent | null)[]) => got.filter((e) => e !== null).map((e) => e!.callId)

describe('TaskEventHub: credentials changing in place', () => {
  it('sends the stream request with exactly the token and workspace it checked', async () => {
    const { api, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const off = hub.subscribe(() => {})
    await flush()
    expect(opens[0].headers).toEqual({ Authorization: `Bearer ${jwt('alice')}`, 'X-Workspace-Id': 'ws-1' })
    off()
  })

  it("drops the old stream's events after a switch and reopens as the new person", async () => {
    const { api, state, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    await flush()
    expect(opens).toHaveLength(1)
    opens[0].push(waiting('a1'))
    expect(ids(got)).toEqual(['a1'])

    state.token = jwt('bob')
    opens[0].push(waiting('a2')) // still Alice's stream
    await flush()
    expect(opens).toHaveLength(2)
    expect(opens[0].signal?.aborted).toBe(true)
    expect(opens[1].headers?.Authorization).toBe(`Bearer ${jwt('bob')}`)
    opens[0].push(waiting('a3')) // late, from the closed stream
    opens[1].push(waiting('b1'))
    expect(ids(got)).toEqual(['a1', 'b1'])
    off()
  })

  it('keys the stream on the token it was sent with, not on the one present when the response arrives', async () => {
    const { api, state, opens } = fakeApi(jwt('alice'), 'ws-1', false)
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    await flush()
    expect(opens[0].headers?.Authorization).toBe(`Bearer ${jwt('alice')}`)
    expect(hub.streamKey()).toBe('ws-1#sub:alice')
    state.token = jwt('bob') // switched while the request was on its way
    opens[0].open()
    opens[0].push(waiting('a1')) // the stream is Alice's
    await flush()
    expect(ids(got)).toEqual([])
    expect(opens).toHaveLength(2)
    expect(opens[1].headers?.Authorization).toBe(`Bearer ${jwt('bob')}`)
    off()
  })

  it('a new subscriber after a switch gets a stream signed in as the new person, and its key', async () => {
    const { api, state, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const off1 = hub.subscribe(() => {})
    await flush()
    const aliceKey = hub.streamKey()
    state.token = jwt('bob')
    const off2 = hub.subscribe(() => {})
    await flush()
    expect(opens).toHaveLength(2)
    expect(opens[1].headers?.Authorization).toBe(`Bearer ${jwt('bob')}`)
    expect(hub.streamKey()).not.toBe(aliceKey)
    expect(hub.streamKey()).toBe('ws-1#sub:bob')
    off1()
    off2()
    expect(hub.streamKey()).toBeUndefined()
  })

  it('a change of workspace reopens too; a refresh of the same person, or a token cleared mid-refresh, does not', async () => {
    const { api, state, opens } = fakeApi(`${jwt('alice')}x`)
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    await flush()
    state.token = `${jwt('alice')}y` // a refresh: same sub
    opens[0].push(waiting('a1'))
    state.token = '' // cleared while refreshing: not known yet
    opens[0].push(waiting('a2'))
    await flush()
    expect(opens).toHaveLength(1)
    state.token = `${jwt('alice')}z`
    state.workspaceId = 'ws-2'
    opens[0].push(waiting('a3'))
    await flush()
    expect(opens).toHaveLength(2)
    expect(opens[1].headers?.['X-Workspace-Id']).toBe('ws-2')
    expect(ids(got)).toEqual(['a1', 'a2'])
    off()
  })

  it('reopen() opens a fresh stream without the previous cursor and asks listeners to refetch', async () => {
    const { api, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    await flush()
    hub.reopen()
    await flush()
    expect(opens).toHaveLength(2)
    expect(opens[0].signal?.aborted).toBe(true)
    expect(got).toEqual([null])
    off()
  })
})
