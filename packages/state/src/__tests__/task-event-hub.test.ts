import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@distri/core'
import { TaskEventHub } from '../react/taskEvents'
import type { TaskApi } from '../react/TaskApiContext'

const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, '')}.s`

/** A task API whose streams the test drives: each open records the token it signed in with. */
function fakeApi(token: string, workspaceId = 'ws-1') {
  const state = { token, workspaceId }
  const opens: { token: string; workspaceId: string; push: (ev: TaskEvent) => void; signal?: AbortSignal }[] = []
  const api = {
    getTokens: () => ({ accessToken: state.token }),
    get workspaceId() {
      return state.workspaceId
    },
    subscribeEvents: (onEvent: (ev: TaskEvent) => void, options?: { signal?: AbortSignal; onOpen?: () => void }) => {
      opens.push({ token: state.token, workspaceId: state.workspaceId, push: onEvent, signal: options?.signal })
      options?.onOpen?.()
      return new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve()))
    },
  } as unknown as TaskApi
  return { api, state, opens }
}

const waiting = (callId: string): TaskEvent => ({ type: 'client_tool.waiting', callId, taskId: 't', data: { call_id: callId } })

describe('TaskEventHub: credentials changing in place', () => {
  it("drops the old stream's events after a switch and reopens as the new person", async () => {
    const { api, state, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    expect(opens).toHaveLength(1)
    opens[0].push(waiting('a1'))
    expect(got).toEqual([waiting('a1')])

    state.token = jwt('bob')
    opens[0].push(waiting('a2')) // still Alice's stream
    expect(got.filter((e) => e?.callId === 'a2')).toEqual([])
    expect(opens).toHaveLength(2)
    expect(opens[0].signal?.aborted).toBe(true)
    expect(opens[1].token).toBe(jwt('bob'))
    opens[0].push(waiting('a3')) // late, from the closed stream
    opens[1].push(waiting('b1'))
    expect(got.filter((e) => e !== null).map((e) => e!.callId)).toEqual(['a1', 'b1'])
    off()
  })

  it('a new subscriber after a switch gets a stream signed in as the new person, and its key', () => {
    const { api, state, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const off1 = hub.subscribe(() => {})
    const aliceKey = hub.streamKey()
    state.token = jwt('bob')
    const off2 = hub.subscribe(() => {})
    expect(opens).toHaveLength(2)
    expect(opens[1].token).toBe(jwt('bob'))
    expect(hub.streamKey()).not.toBe(aliceKey)
    expect(hub.streamKey()).toBe('ws-1|sub:bob')
    off1()
    off2()
    expect(hub.streamKey()).toBeUndefined()
  })

  it('a change of workspace reopens too; a refresh of the same person does not', () => {
    const { api, state, opens } = fakeApi(`${jwt('alice')}x`)
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    state.token = `${jwt('alice')}y` // a refresh: same sub
    opens[0].push(waiting('a1'))
    expect(opens).toHaveLength(1)
    state.workspaceId = 'ws-2'
    opens[0].push(waiting('a2'))
    expect(opens).toHaveLength(2)
    expect(got.filter((e) => e !== null).map((e) => e!.callId)).toEqual(['a1'])
    off()
  })

  it('reopen() opens a fresh stream without the previous cursor and asks listeners to refetch', () => {
    const { api, opens } = fakeApi(jwt('alice'))
    const hub = new TaskEventHub(api, { pollMs: 60_000, retryMs: 60_000 })
    const got: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => got.push(ev))
    hub.reopen()
    expect(opens).toHaveLength(2)
    expect(opens[0].signal?.aborted).toBe(true)
    expect(got).toEqual([null])
    off()
  })
})
