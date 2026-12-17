import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DistriClient } from '../distri-client'
import {
  BackgroundCallRunner,
  BACKGROUND_TOOL_FAILED,
  completeBackgroundCall,
  tokenIdentity,
  TokenRefusedError,
  backgroundCallFromWire,
  listBackgroundCalls,
  type BackgroundCallsState,
  type BackgroundEventSource,
  type BackgroundToolSpec,
} from '../background-calls'
import type { TaskEvent } from '../durable-runs'

/**
 * Background client tools (T6084 N5) against a fake of the server's shapes
 * (distri-cloud #397): GET /v1/pending-calls?kind=client_tool&tools=…, claim /
 * renew / release / complete (8dc7ffe1), /answer and the client_tool.* feed events.
 */

const BASE = 'http://localhost:9999/v1'

interface FakeCall {
  call_id: string
  task_id: string
  tool: string
  input: unknown
  waits_on_person?: string
  status: 'pending' | 'completed' | 'expired'
  claimed_by?: string
  claimed_until?: number
  result?: string
}

interface Req {
  method: string
  path: string
  body?: any
  keepalive?: boolean
}

/** The server's pending calls and what it was asked. */
class FakeServer {
  calls = new Map<string, FakeCall>()
  requests: Req[] = []
  /** Throw a network error after completing the next call (the reply is lost on the way). */
  dropNextCompleteReply = false
  /** Statuses to answer the next completions with, before completing (500: a server error, 400: a refusal). */
  completeFailures: number[] = []
  /** Called when a claim arrives, before it is answered. */
  onClaim?: () => void
  /** How the next claims fail, in turn: 'network' throws, a number answers that status; undefined answers as usual. */
  claimFailures: Array<'network' | number | undefined> = []
  /** Completions wait for this before they are answered (a send in flight). */
  completeGate?: Promise<unknown>
  /** 409 bodies as #397 sends them to an end user: no claimed_by (with `sendMine`, #397 1c6e4b27: status and mine; without, the older `{claimed: false, until}`). */
  endUserBodies = false
  /** Send `status: "claimed"` and `mine` on held 409s (the contract, once #397 ships it). */
  sendMine = true
  /** The Authorization header of each request. */
  auth: string[] = []
  /** Bearer tokens the server refuses with a 401 (a rotated key, clock skew). */
  rejectTokens = new Set<string>()

  add(c: Partial<FakeCall> & { call_id: string; tool: string }): FakeCall {
    const call: FakeCall = { task_id: 'task-1', input: {}, status: 'pending', ...c }
    this.calls.set(call.call_id, call)
    return call
  }

  of(path: string, method = 'POST'): Req[] {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(path))
  }

  private json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
  }

  handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const path = url.pathname.replace(/^\/v1/, '')
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    this.requests.push({ method, path: path + url.search, body, keepalive: init?.keepalive })
    const bearer = new Headers(init?.headers).get('authorization') ?? ''
    this.auth.push(bearer)
    if (this.rejectTokens.has(bearer.replace(/^Bearer /, ''))) return this.json(401, { error: 'invalid token' })
    const now = Date.now()

    if (method === 'GET' && path === '/pending-calls') {
      const tools = (url.searchParams.get('tools') ?? '').split(',')
      const rows = [...this.calls.values()]
        .filter((c) => c.status === 'pending' && tools.includes(c.tool))
        .map((c) => ({
          call_id: c.call_id,
          task_id: c.task_id,
          kind: 'client_tool',
          tool: c.tool,
          input: c.input,
          asked_at: '2026-12-16T10:00:00Z',
          ...(c.waits_on_person ? { waits_on_person: c.waits_on_person } : {}),
          ...(c.claimed_by && c.claimed_until! > now
            ? {
                ...(this.endUserBodies ? {} : { claimed_by: c.claimed_by }),
                claimed_until: new Date(c.claimed_until!).toISOString(),
              }
            : {}),
        }))
      return this.json(200, rows)
    }
    let m = /^\/tasks\/([^/]+)$/.exec(path)
    if (method === 'GET' && m) return this.json(200, { id: m[1], agent_id: 'support_triage' })

    m = /^\/pending-calls\/([^/]+)\/(claim|renew|release|answer)$/.exec(path)
    if (method === 'POST' && m) {
      const call = this.calls.get(decodeURIComponent(m[1]))
      if (!call) return this.json(404, { error: 'not found' })
      const op = m[2]
      if (op === 'claim') {
        this.onClaim?.()
        const failure = this.claimFailures.shift()
        if (failure === 'network') throw new TypeError('network error')
        if (failure) return this.json(failure, { error: 'unavailable' })
      }
      const instance = body?.instance_id
      const heldByOther = call.claimed_by && call.claimed_by !== instance && call.claimed_until! > now
      const held409 = (mine: boolean) =>
        this.json(
          409,
          this.endUserBodies
            ? {
                claimed: false,
                until: new Date(call.claimed_until!).toISOString(),
                ...(this.sendMine ? { status: 'claimed', mine } : {}),
              }
            : {
                claimed: false,
                claimed_by: call.claimed_by,
                until: new Date(call.claimed_until!).toISOString(),
                ...(this.sendMine ? { status: 'claimed', mine } : {}),
              },
        )
      if (op === 'answer') {
        if (call.status !== 'pending') return this.json(409, { status: 'conflict' })
        call.status = 'completed'
        call.result = JSON.stringify(body)
        return this.json(200, { id: call.call_id, status: 'completed' })
      }
      if (op === 'release') {
        if (call.claimed_by === instance) {
          call.claimed_by = undefined
          call.claimed_until = undefined
          return this.json(200, { released: true })
        }
        return this.json(200, { released: false })
      }
      if (call.status !== 'pending') return this.json(409, { claimed: false, status: call.status })
      if (op === 'claim') {
        if (heldByOther) return held409(false)
      } else if (!call.claimed_by) {
        return this.json(409, { claimed: false, status: 'pending' })
      } else if (call.claimed_by !== instance || call.claimed_until! <= now) {
        // renew: the holder only, and only while its lease runs; an expired lease of
        // our own is reported as held by us (mine).
        return held409(call.claimed_by === instance)
      }
      call.claimed_by = instance
      call.claimed_until = now + (body?.lease_secs ?? 60) * 1000
      return this.json(200, { claimed: true, until: new Date(call.claimed_until).toISOString() })
    }

    m = /^\/pending-calls\/([^/]+)\/complete$/.exec(path)
    if (method === 'POST' && m) {
      // distri-cloud #397 8dc7ffe1: 404 unknown or not the caller's; 409 closed; 409 claimed by another.
      const call = this.calls.get(decodeURIComponent(m[1]))
      if (!call) return this.json(404, { error: 'not found' })
      if (this.completeGate) await this.completeGate
      const failure = this.completeFailures.shift()
      if (failure) return this.json(failure, { id: call.call_id, status: 'invalid', error: 'the result does not fit' })
      if (call.status !== 'pending') return this.json(409, { id: call.call_id, status: call.status })
      if (call.claimed_by && call.claimed_until! > now && body?.instance_id !== call.claimed_by) {
        return this.json(409, { id: call.call_id, status: 'claimed', mine: false, ...(this.endUserBodies ? {} : { claimed_by: call.claimed_by }) })
      }
      call.status = 'completed'
      call.result = JSON.stringify(body.result)
      if (this.dropNextCompleteReply) {
        this.dropNextCompleteReply = false
        throw new TypeError('network error')
      }
      return this.json(200, { id: call.call_id, status: 'completed' })
    }
    return this.json(500, { error: `unhandled ${method} ${path}` })
  }
}

/** A feed the test drives by hand. */
function manualFeed() {
  const listeners = new Set<(ev: TaskEvent | null) => void>()
  const source: BackgroundEventSource = {
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
  return {
    source,
    emit(ev: TaskEvent | null) {
      listeners.forEach((l) => l(ev))
    },
    get size() {
      return listeners.size
    },
  }
}

function waiting(call: FakeCall): TaskEvent {
  return {
    type: 'client_tool.waiting',
    callId: call.call_id,
    taskId: call.task_id,
    data: {
      type: 'client_tool.waiting',
      task_id: call.task_id,
      call_id: call.call_id,
      tool: call.tool,
      input: call.input,
      ...(call.waits_on_person ? { waits_on_person: call.waits_on_person } : {}),
      at: 1,
    },
  }
}

let server: FakeServer
const completes = () => server.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/complete'))
const originalFetch = globalThis.fetch

function client(): DistriClient {
  return new DistriClient({
    baseUrl: BASE,
    headers: { Authorization: 'Bearer test-token' },
    retryAttempts: 0,
  })
}

function runner(
  tools: BackgroundToolSpec[],
  extra: Partial<ConstructorParameters<typeof BackgroundCallRunner>[0]> = {},
): { runner: BackgroundCallRunner; states: BackgroundCallsState[]; errors: unknown[] } {
  const states: BackgroundCallsState[] = []
  const errors: unknown[] = []
  const r = new BackgroundCallRunner({
    client: client(),
    tools,
    events: manualFeed().source,
    pollMs: 0,
    unloadTarget: null,
    onChange: (s) => states.push(s),
    onError: (e) => errors.push(e),
    completeRetry: { baseDelayMs: 1 },
    ...extra,
  })
  return { runner: r, states, errors }
}

/** Lets the runner's promises settle. */
async function settle(times = 10) {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0))
}

function deferred<T = unknown>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

beforeEach(() => {
  server = new FakeServer()
  globalThis.fetch = vi.fn(server.handle) as unknown as typeof fetch
})

afterEach(() => {
  vi.useRealTimers()
  globalThis.fetch = originalFetch
})

describe('backgroundCallFromWire', () => {
  it('reads a list row and a feed event', () => {
    expect(
      backgroundCallFromWire({
        call_id: 'c1',
        task_id: 't1',
        thread_id: 'th',
        kind: 'client_tool',
        tool: 'lookup_customer',
        input: { email: 'a@example.com' },
        waits_on_person: 'approval',
        deadline_at: '2026-12-19T10:00:00Z',
        claimed_by: 'tab-2',
        claimed_until: '2026-12-16T10:02:00Z',
        asked_at: '2026-12-16T10:00:00Z',
      }),
    ).toEqual({
      callId: 'c1',
      taskId: 't1',
      threadId: 'th',
      tool: 'lookup_customer',
      input: { email: 'a@example.com' },
      waitsOnPerson: 'approval',
      deadlineAt: '2026-12-19T10:00:00Z',
      claimedBy: 'tab-2',
      claimedUntil: '2026-12-16T10:02:00Z',
      askedAt: '2026-12-16T10:00:00Z',
    })
    expect(backgroundCallFromWire({ call_id: 'c1', task_id: 't1' })).toBeNull()
    expect(backgroundCallFromWire({ call_id: 'c1', tool: 'x', task_id: 't', waits_on_person: 'never' })?.waitsOnPerson).toBeUndefined()
  })
})

describe('listBackgroundCalls', () => {
  it('asks for the registered tools only and follows X-Next-Before', async () => {
    let page = 0
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      page++
      const rows = page === 1
        ? [{ call_id: 'a', task_id: 't', tool: 'lookup' }, { call_id: 'b', task_id: 't', tool: 'lookup' }]
        : [{ call_id: 'c', task_id: 't', tool: 'lookup' }]
      expect(url.searchParams.get('kind')).toBe('client_tool')
      expect(url.searchParams.get('tools')).toBe('lookup,refund')
      if (page === 2) expect(url.searchParams.get('before')).toBe('b')
      return new Response(JSON.stringify(rows), { status: 200, headers: page === 1 ? { 'X-Next-Before': 'b' } : {} })
    }) as unknown as typeof fetch
    const { calls, complete } = await listBackgroundCalls(client(), ['lookup', 'refund'], { limit: 2 })
    expect(calls.map((c) => c.callId)).toEqual(['a', 'b', 'c'])
    expect(complete).toBe(true)
  })
})

describe('BackgroundCallRunner', () => {
  it('serves only tools with background: true; others are untouched', async () => {
    server.add({ call_id: 'c-chat', tool: 'chat_only' })
    const chatOnly = vi.fn()
    const { runner: r } = runner([{ name: 'chat_only', handler: chatOnly }])
    r.start()
    await settle()
    expect(r.toolNames).toEqual([])
    expect(server.requests).toEqual([])
    expect(chatOnly).not.toHaveBeenCalled()
    await r.stop()
  })

  it('claims a waiting look-up for 120 s, runs it once and completes it', async () => {
    server.add({ call_id: 'c1', tool: 'lookup_customer', input: { email: 'a@example.com' } })
    const handler = vi.fn(async ({ email }: { email: string }) => ({ name: 'Priya', email }))
    const { runner: r, states } = runner([{ name: 'lookup_customer', background: true, handler }], { instanceId: 'tab-1' })
    r.start()
    await settle()

    expect(server.of('/pending-calls?', 'GET')[0].path).toContain('tools=lookup_customer')
    expect(server.of('/pending-calls/c1/claim')[0].body).toEqual({ instance_id: 'tab-1', lease_secs: 120 })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler.mock.calls[0][0]).toEqual({ email: 'a@example.com' })
    const complete = server.of('/pending-calls/c1/complete')
    expect(complete).toHaveLength(1)
    expect(complete[0].body).toEqual({ result: { name: 'Priya', email: 'a@example.com' }, instance_id: 'tab-1' })
    expect(server.calls.get('c1')!.status).toBe('completed')
    expect(states.at(-1)!.recent[0]).toMatchObject({ outcome: 'completed', call: { callId: 'c1' } })
    expect(states.at(-1)!.running).toEqual([])

    // The same call listed again never runs twice.
    await r.refresh()
    expect(handler).toHaveBeenCalledTimes(1)
    await r.stop()
  })

  it('renews the claim while the tool runs, then stops renewing', async () => {
    vi.useFakeTimers()
    server.add({ call_id: 'c1', tool: 'lookup' })
    const gate = deferred()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], { instanceId: 'tab-1' })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(1)
    expect(r.state.running.map((c) => c.callId)).toEqual(['c1'])

    await vi.advanceTimersByTimeAsync(40_000)
    await vi.advanceTimersByTimeAsync(40_000)
    const renews = server.of('/pending-calls/c1/renew')
    expect(renews).toHaveLength(2)
    expect(renews[0].body).toEqual({ instance_id: 'tab-1', lease_secs: 120 })

    gate.resolve('ok')
    await vi.advanceTimersByTimeAsync(0)
    expect(server.calls.get('c1')!.status).toBe('completed')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(server.of('/pending-calls/c1/renew')).toHaveLength(2)
    await r.stop()
  })

  it('a lost claim (409 on renew) stops quietly and sends nothing', async () => {
    vi.useFakeTimers()
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    const gate = deferred()
    let signal: AbortSignal | undefined
    const { runner: r, errors } = runner(
      [{ name: 'lookup', background: true, handler: (_i, ctx) => ((signal = ctx!.signal), gate.promise) }],
      { instanceId: 'tab-1' },
    )
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    // The lease ran out and another tab took it over.
    call.claimed_by = 'tab-2'
    call.claimed_until = Date.now() + 120_000
    await vi.advanceTimersByTimeAsync(40_000)
    expect(signal!.aborted).toBe(true)
    expect(r.state.running).toEqual([])
    expect(r.state.recent[0].outcome).toBe('claim_lost')

    gate.resolve('late result')
    await vi.advanceTimersByTimeAsync(0)
    expect(completes()).toHaveLength(0)
    expect(errors).toEqual([])
    // No more renewals after the loss.
    await vi.advanceTimersByTimeAsync(80_000)
    expect(server.of('/pending-calls/c1/renew')).toHaveLength(1)
    await r.stop()
  })

  it('a lost claim (404 on renew) stops quietly too', async () => {
    vi.useFakeTimers()
    server.add({ call_id: 'c1', tool: 'lookup' })
    const gate = deferred()
    const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }])
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    server.calls.delete('c1')
    await vi.advanceTimersByTimeAsync(40_000)
    gate.resolve('x')
    await vi.advanceTimersByTimeAsync(0)
    expect(completes()).toHaveLength(0)
    expect(r.state.recent[0].outcome).toBe('claim_lost')
    expect(errors).toEqual([])
    await r.stop()
  })

  it('another tab claiming it (client_tool.claimed) stops this one', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    const feed = manualFeed()
    const gate = deferred()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], {
      instanceId: 'tab-1',
      events: feed.source,
    })
    r.start()
    await settle()
    feed.emit({ type: 'client_tool.claimed', callId: 'c1', taskId: 'task-1', data: { type: 'client_tool.claimed', call_id: 'c1', by: 'tab-1' } })
    expect(r.state.running).toHaveLength(1)
    feed.emit({ type: 'client_tool.claimed', callId: 'c1', taskId: 'task-1', data: { type: 'client_tool.claimed', call_id: 'c1', by: 'tab-2' } })
    expect(r.state.running).toEqual([])
    gate.resolve('x')
    await settle()
    expect(completes()).toHaveLength(0)
    await r.stop()
  })

  it('releases what it holds when the tab closes (pagehide, keepalive) and on stop', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.add({ call_id: 'c2', tool: 'lookup' })
    const unload = new EventTarget()
    const gate = deferred()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], {
      instanceId: 'tab-1',
      unloadTarget: unload as unknown as Window,
    })
    r.start()
    await settle()
    expect(r.state.running.map((c) => c.callId).sort()).toEqual(['c1', 'c2'])

    unload.dispatchEvent(new Event('pagehide'))
    await settle()
    const released = server.of('/pending-calls/').filter((q) => q.path.endsWith('/release'))
    expect(released.map((q) => q.path).sort()).toEqual(['/pending-calls/c1/release', '/pending-calls/c2/release'])
    expect(released.every((q) => q.keepalive === true && q.body.instance_id === 'tab-1')).toBe(true)
    expect(server.calls.get('c1')!.claimed_by).toBeUndefined()

    // The handlers' results come too late: nothing is sent.
    gate.resolve('x')
    await settle()
    expect(completes()).toHaveLength(0)
    await r.stop()
  })

  it('stop (unmount) gives back a held call and stops listening', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    const feed = manualFeed()
    const unload = new EventTarget()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => new Promise(() => {}) }], {
      instanceId: 'tab-1',
      events: feed.source,
      unloadTarget: unload as unknown as Window,
    })
    r.start()
    await settle()
    expect(feed.size).toBe(1)
    await r.stop()
    expect(server.of('/pending-calls/c1/release')).toHaveLength(1)
    expect(server.calls.get('c1')!.claimed_by).toBeUndefined()
    expect(feed.size).toBe(0)
    unload.dispatchEvent(new Event('pagehide'))
    await settle()
    expect(server.of('/pending-calls/c1/release')).toHaveLength(1)
  })

  it('two tabs racing for one call: one runs it, the other stays out', async () => {
    const call = server.add({ call_id: 'c1', tool: 'lookup', input: { q: 1 } })
    const feedA = manualFeed()
    const feedB = manualFeed()
    const ran: string[] = []
    const tool = (tab: string): BackgroundToolSpec => ({
      name: 'lookup',
      background: true,
      handler: async () => {
        ran.push(tab)
        return tab
      },
    })
    // Neither lists it first (the call is parked after both opened).
    server.calls.delete('c1')
    const a = runner([tool('A')], { instanceId: 'tab-A', events: feedA.source }).runner
    const b = runner([tool('B')], { instanceId: 'tab-B', events: feedB.source }).runner
    a.start()
    b.start()
    await settle()
    server.calls.set('c1', call)
    feedA.emit(waiting(call))
    feedB.emit(waiting(call))
    await settle()

    expect(ran).toHaveLength(1)
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(2)
    expect(completes()).toHaveLength(1)
    expect(server.calls.get('c1')!.status).toBe('completed')
    // The loser never ran it, and a later list does not offer it again.
    await a.refresh()
    await b.refresh()
    expect(ran).toHaveLength(1)
    await a.stop()
    await b.stop()
  })

  it('skips a call another tab holds while its lease runs', async () => {
    server.add({ call_id: 'c1', tool: 'lookup', claimed_by: 'tab-2', claimed_until: Date.now() + 60_000 })
    const handler = vi.fn()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { instanceId: 'tab-1' })
    r.start()
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(0)
    expect(handler).not.toHaveBeenCalled()
    await r.stop()
  })

  it('a 404 on completion (unknown, or not ours) ends quietly, with no other route tried', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    const { runner: r, errors } = runner([
      {
        name: 'lookup',
        background: true,
        handler: () => {
          server.calls.delete('c1') // the call went away while it ran
          return 'x'
        },
      },
    ])
    r.start()
    await settle()
    expect(completes()).toHaveLength(1)
    expect(server.requests.filter((q) => q.path.includes('complete-tool'))).toEqual([])
    expect(r.state.recent[0].outcome).toBe('lost')
    expect(errors).toEqual([])
    await r.stop()
  })

  it('a 409 claimed by another tab on completion drops the result quietly, without marking it done', async () => {
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    const { runner: r, errors } = runner(
      [
        {
          name: 'lookup',
          background: true,
          handler: () => {
            call.claimed_by = 'tab-2' // our lease ran out and another tab took it
            call.claimed_until = Date.now() + 60_000
            return 'x'
          },
        },
      ],
      { instanceId: 'tab-1' },
    )
    r.start()
    await settle()
    expect(r.state.recent[0].outcome).toBe('claim_lost')
    expect(server.calls.get('c1')!.status).toBe('pending')
    expect(errors).toEqual([])
    // Not done: after the other tab gives it back, a later list takes it.
    call.claimed_by = undefined
    call.claimed_until = undefined
    await r.refresh()
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(2)
    await r.stop()
  })

  it('a completion whose reply was lost is retried, and its own 409 completed is a duplicate', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.dropNextCompleteReply = true
    const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler: () => 'x' }], { instanceId: 'tab-1' })
    r.start()
    await settle(30)
    expect(completes()).toHaveLength(2)
    expect(r.state.recent[0].outcome).toBe('duplicate')
    expect(errors).toEqual([])
    await r.stop()
  })

  it('a failing handler sends a generic failed result, never the raw error text', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    const { runner: r, errors } = runner([
      { name: 'lookup', background: true, handler: () => { throw new Error('shop admin is down') } },
    ])
    r.start()
    await settle()
    expect(completes()[0].body.result).toEqual({ success: false, error: BACKGROUND_TOOL_FAILED })
    expect(JSON.stringify(completes()[0].body)).not.toContain('shop admin is down')
    expect((errors[0] as Error).message).toBe('shop admin is down')
    await r.stop()
  })

  it.each([400, 403, 410])('a refused result (%i) ends the call here: never claimed or run again', async (code) => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [code]
    const handler = vi.fn(() => 'x')
    const feed = manualFeed()
    const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler }], { instanceId: 'tab-1', events: feed.source })
    r.start()
    await settle()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(completes()).toHaveLength(1)
    expect(r.state.recent[0].outcome).toBe('failed')
    expect(server.of('/pending-calls/c1/release')).toHaveLength(1)
    expect(errors).toHaveLength(1)
    // The call is still open on the server; the next lists and events never take it again.
    feed.emit(null)
    await settle()
    feed.emit(waiting(server.calls.get('c1')!))
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(1)
    expect(handler).toHaveBeenCalledTimes(1)
    await r.stop()
  })

  it('after server errors, the same result is sent again; the handler runs once', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [500, 503]
    const handler = vi.fn(() => ({ found: true }))
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], {
      instanceId: 'tab-1',
      completeRetry: { attempts: 1, baseDelayMs: 1 },
      resendEveryMs: 5,
    })
    r.start()
    await settle(40)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(completes()).toHaveLength(3)
    expect(completes().every((q) => JSON.stringify(q.body) === JSON.stringify({ result: { found: true }, instance_id: 'tab-1' }))).toBe(true)
    expect(server.calls.get('c1')!.status).toBe('completed')
    expect(r.state.recent[0].outcome).toBe('completed')
    await r.stop()
  })

  it('no completion try goes out after the call is given back (stop during the retry wait)', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [500, 500, 500]
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => 'x' }], {
      completeRetry: { attempts: 3, baseDelayMs: 30 },
    })
    r.start()
    await settle()
    expect(completes()).toHaveLength(1)
    await r.stop()
    await new Promise((res) => setTimeout(res, 120))
    expect(completes()).toHaveLength(1)
    expect(server.of('/pending-calls/c1/release')).toHaveLength(1)
  })

  it('when every resend fails, the call ends here and is never run again', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [500, 500, 500]
    const handler = vi.fn(() => 'x')
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], {
      completeRetry: { attempts: 1, baseDelayMs: 1 },
      resendRounds: 3,
      resendEveryMs: 5,
    })
    r.start()
    await settle(40)
    expect(completes()).toHaveLength(3)
    expect(r.state.recent[0].outcome).toBe('failed')
    await r.refresh()
    await settle()
    expect(handler).toHaveBeenCalledTimes(1)
    await r.stop()
  })

  it('a lease that runs out is picked up by another tab; the first tab sends nothing', async () => {
    vi.useFakeTimers()
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    const gateA = deferred()
    const ranB = vi.fn(() => 'from B')
    // Tab A claims and hangs, and its renewals never get through (asleep, offline).
    const a = runner([{ name: 'lookup', background: true, handler: () => gateA.promise }], {
      instanceId: 'tab-A',
      renewEveryMs: 10 * 60_000,
    })
    a.runner.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(call.claimed_by).toBe('tab-A')
    const b = runner([{ name: 'lookup', background: true, handler: ranB }], { instanceId: 'tab-B' })
    b.runner.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(ranB).not.toHaveBeenCalled() // A's lease still runs
    await vi.advanceTimersByTimeAsync(121_000)
    await b.runner.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(ranB).toHaveBeenCalledTimes(1)
    expect(server.calls.get('c1')!.result).toBe(JSON.stringify('from B'))
    // A wakes up: its completion is refused (closed), and it ends quietly.
    gateA.resolve('from A')
    await vi.advanceTimersByTimeAsync(0)
    expect(server.calls.get('c1')!.result).toBe(JSON.stringify('from B'))
    expect(a.errors).toEqual([])
    await a.runner.stop()
    await b.runner.stop()
  })

  it('a claim that lands after pagehide runs nothing and is given back', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    const unload = new EventTarget()
    server.onClaim = () => unload.dispatchEvent(new Event('pagehide'))
    const handler = vi.fn(() => 'x')
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], {
      instanceId: 'tab-1',
      unloadTarget: unload as unknown as Window,
    })
    r.start()
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(1)
    expect(handler).not.toHaveBeenCalled()
    expect(server.of('/pending-calls/c1/release')).toEqual([expect.objectContaining({ keepalive: true })])
    // Back from the back-forward cache: it serves again.
    server.onClaim = undefined
    unload.dispatchEvent(new Event('pageshow'))
    await settle()
    expect(handler).toHaveBeenCalledTimes(1)
    await r.stop()
  })

  it('keeps at most 50 answered or closed cards', async () => {
    for (let i = 0; i < 60; i++) server.add({ call_id: `q${i}`, tool: 'ask', waits_on_person: 'question' })
    const feed = manualFeed()
    const { runner: r } = runner([{ name: 'ask', background: true }], { events: feed.source })
    r.start()
    await settle()
    expect(r.state.cards).toHaveLength(60)
    for (let i = 0; i < 60; i++) {
      feed.emit({ type: 'client_tool.closed', callId: `q${i}`, taskId: 'task-1', data: { type: 'client_tool.closed', call_id: `q${i}` } })
    }
    expect(r.state.cards.length).toBe(50)
    await r.stop()
  })

  describe('409 bodies (contract r2: status and mine)', () => {
    async function outcomeOf(body: unknown, opts: { instanceId?: string; resend?: boolean } = {}) {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 409 })) as unknown as typeof fetch
      return completeBackgroundCall(client(), 'c1', 'x', { instanceId: 'tab-1', ...opts })
    }
    it('reads status and mine, never claimed_by alone', async () => {
      expect(await outcomeOf({ status: 'claimed', mine: true })).toBe('mine')
      expect(await outcomeOf({ status: 'claimed', mine: false, claimed_by: 'tab-2' })).toBe('held_elsewhere')
      expect(await outcomeOf({ status: 'claimed' })).toBe('held_elsewhere') // a missing mine is false
      expect(await outcomeOf({ status: 'completed' })).toBe('closed')
      expect(await outcomeOf({ status: 'completed' }, { resend: true })).toBe('duplicate')
      expect(await outcomeOf({ status: 'expired' })).toBe('closed')
    })
  })

  it("an end user's older 409 for a call held elsewhere ({claimed: false, until}) is not done: taken after the release", async () => {
    server.endUserBodies = true
    server.sendMine = false
    server.add({ call_id: 'c1', tool: 'lookup', claimed_by: 'tab-2', claimed_until: Date.now() + 60_000 })
    const handler = vi.fn(() => 'x')
    const feed = manualFeed()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { instanceId: 'tab-1', events: feed.source })
    r.start()
    // The list shows an end user only claimed_until: the tab leaves the call alone.
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(0)
    // The feed's waiting event carries no lease: the tab claims, and gets the end user's
    // 409 body (no claimed_by, no status). Held elsewhere, not done.
    feed.emit(waiting(server.calls.get('c1')!))
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(1)
    expect(handler).not.toHaveBeenCalled()
    // The holder gives it back; the next list takes it.
    server.calls.get('c1')!.claimed_by = undefined
    server.calls.get('c1')!.claimed_until = undefined
    feed.emit(null)
    await settle()
    expect(handler).toHaveBeenCalledTimes(1)
    expect(server.calls.get('c1')!.status).toBe('completed')
    await r.stop()
  })

  it('a lease that runs out during resends is claimed again: one handler run, one completion', async () => {
    vi.useFakeTimers()
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [500]
    const handler = vi.fn(() => 'found')
    const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler }], {
      instanceId: 'tab-1',
      leaseSecs: 1,
      renewEveryMs: 2_000,
      resendEveryMs: 5_000,
      completeRetry: { attempts: 1 },
    })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(completes()).toHaveLength(1) // the 500
    await vi.advanceTimersByTimeAsync(6_000)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(server.of('/pending-calls/c1/claim').length).toBeGreaterThanOrEqual(2) // claimed again as its own
    expect(completes()).toHaveLength(2)
    expect(call.status).toBe('completed')
    expect(call.result).toBe(JSON.stringify('found'))
    expect(r.state.recent[0].outcome).toBe('completed')
    expect(errors).toHaveLength(1) // the 500 only
    await r.stop()
  })

  it("an end user's own lapsed lease (renew 409 with mine: true, no claimed_by) is claimed again: no rerun", async () => {
    vi.useFakeTimers()
    server.endUserBodies = true // #397 1c6e4b27: {claimed: false, status: 'claimed', mine, until}
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    const gate = deferred()
    const handler = vi.fn(() => gate.promise)
    const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler }], {
      instanceId: 'tab-1',
      leaseSecs: 1,
      renewEveryMs: 2_000,
    })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2_000) // the lease lapsed: renew answers mine: true
    const renew = server.requests.findIndex((q) => q.path.endsWith('/renew'))
    expect(renew).toBeGreaterThan(-1)
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(2)
    expect(r.state.running.map((c) => c.callId)).toEqual(['c1'])
    gate.resolve('found')
    await vi.advanceTimersByTimeAsync(0)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(completes()).toHaveLength(1)
    expect(call.status).toBe('completed')
    expect(errors).toEqual([])
    await r.stop()
  })

  it('a re-claim of our lapsed lease that fails on the network keeps the call and its result: one run', async () => {
    vi.useFakeTimers()
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [500]
    // The first claim goes through; the re-claims at 2 s and 4 s hit the network (and a 503).
    server.claimFailures = [undefined, 'network', 503]
    const handler = vi.fn(() => 'found')
    const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler }], {
      instanceId: 'tab-1',
      leaseSecs: 1,
      renewEveryMs: 2_000,
      resendEveryMs: 5_000,
      completeRetry: { attempts: 1 },
      // One try per claim: this test is about the runner's re-claim rounds, not the transport's retries.
      leaseRetry: false,
    })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(completes()).toHaveLength(1) // the 500
    await vi.advanceTimersByTimeAsync(5_000) // 2 s: renew says mine, re-claim fails; 4 s: a 503; 5 s: the resend waits
    expect(r.state.running.map((c) => c.callId)).toEqual(['c1'])
    expect(completes()).toHaveLength(1)
    expect(r.state.recent).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000) // 6 s: claimed again, the stored result goes
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(4)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(completes()).toHaveLength(2)
    expect(call.status).toBe('completed')
    expect(call.result).toBe(JSON.stringify('found'))
    expect(r.state.recent[0].outcome).toBe('completed')
    expect(errors).toHaveLength(3) // the 500, the network error, the 503
    await r.stop()
  })

  it('re-claims are bounded: one that never gets through gives the call up here, never reruns it', async () => {
    vi.useFakeTimers()
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    server.claimFailures = [undefined, ...Array(20).fill('network')]
    const gate = deferred()
    const handler = vi.fn(() => gate.promise)
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], {
      instanceId: 'tab-1',
      leaseSecs: 1,
      renewEveryMs: 2_000,
      resendRounds: 3,
      leaseRetry: false,
    })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(4) // the claim and 3 re-claims
    expect(r.state.running).toEqual([])
    expect(r.state.recent[0].outcome).toBe('failed')
    gate.resolve('late')
    await vi.advanceTimersByTimeAsync(0)
    expect(completes()).toHaveLength(0)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(call.status).toBe('pending')
    await r.stop()
  })

  it('on pagehide with a send in flight, the result goes again with keepalive before the release', async () => {
    const call = server.add({ call_id: 'c1', tool: 'lookup' })
    const hold = deferred()
    server.completeGate = hold.promise
    const unload = new EventTarget()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => 'found' }], {
      instanceId: 'tab-1',
      unloadTarget: unload as unknown as Window,
    })
    r.start()
    await settle()
    expect(completes()).toHaveLength(1) // on its way, unanswered
    unload.dispatchEvent(new Event('pagehide'))
    server.completeGate = undefined
    await settle()
    const sent = server.requests.filter((q) => q.keepalive === true)
    expect(sent.map((q) => q.path)).toEqual(['/pending-calls/c1/complete', '/pending-calls/c1/release'])
    expect(sent[0].body).toEqual({ result: 'found', instance_id: 'tab-1' })
    expect(call.status).toBe('completed')
    hold.resolve(undefined)
    await settle()
    await r.stop()
  })

  describe('the shared client changes person or workspace before the runner stops', () => {
    const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, '')}.s`

    for (const change of ['person', 'workspace'] as const) {
      it(`a new ${change}: no complete, renew or release goes out under it`, async () => {
        vi.useFakeTimers()
        const real = new DistriClient({ baseUrl: BASE, accessToken: jwt('person-1'), workspaceId: 'ws-1', retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const unload = new EventTarget()
        const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], {
          client: real,
          instanceId: 'tab-1',
          renewEveryMs: 1_000,
          unloadTarget: unload as unknown as Window,
        })
        r.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(server.of('/pending-calls/c1/claim')).toHaveLength(1)
        const before = server.requests.length
        if (change === 'person') real.setTokens({ accessToken: jwt('person-2') })
        else real.workspaceId = 'ws-2'
        gate.resolve('person-1 data')
        await vi.advanceTimersByTimeAsync(5_000)
        unload.dispatchEvent(new Event('pagehide'))
        await r.stop()
        await vi.advanceTimersByTimeAsync(0)
        expect(server.requests.slice(before)).toEqual([])
        expect(call.status).toBe('pending')
        expect(r.state.running).toEqual([])
      })
    }

    it('a refresh of the same person goes on serving', async () => {
      const real = new DistriClient({ baseUrl: BASE, accessToken: `${jwt('person-1')}a`, workspaceId: 'ws-1', retryAttempts: 0 })
      const call = server.add({ call_id: 'c1', tool: 'lookup' })
      const gate = deferred()
      const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], { client: real, instanceId: 'tab-1' })
      r.start()
      await settle()
      real.setTokens({ accessToken: `${jwt('person-1')}b` })
      gate.resolve('found')
      await settle()
      expect(call.status).toBe('completed')
      await r.stop()
    })

    it("an event from a stream signed in as someone else makes no card or claim", async () => {
      const real = new DistriClient({ baseUrl: BASE, accessToken: jwt('person-2'), workspaceId: 'ws-1', retryAttempts: 0 })
      const feed = manualFeed()
      let streamKey: string | undefined = 'ws-1#sub:person-1' // opened before the switch
      const card = server.add({ call_id: 'c1', tool: 'approve', waits_on_person: 'approval', input: { secret: 'person-1' } })
      const look = server.add({ call_id: 'c2', tool: 'lookup' })
      server.calls.delete('c1')
      server.calls.delete('c2') // the list (person-2's) has neither
      const handler = vi.fn(() => 'x')
      const { runner: r } = runner(
        [
          { name: 'approve', background: true, waitsOnPerson: 'approval' },
          { name: 'lookup', background: true, handler },
        ],
        { client: real, events: { ...feed.source, streamKey: () => streamKey } },
      )
      r.start()
      await settle()
      feed.emit(waiting(card))
      feed.emit(waiting(look))
      await settle()
      expect(r.state.cards).toEqual([])
      expect(server.of('/pending-calls/c2/claim')).toHaveLength(0)
      expect(handler).not.toHaveBeenCalled()
      // The same events on a stream signed in as person-2 are taken.
      streamKey = 'ws-1#sub:person-2'
      feed.emit(waiting(card))
      await settle()
      expect(r.state.cards.map((c) => c.call.callId)).toEqual(['c1'])
      await r.stop()
    })

    it('two tokens with no subject have different, 64-bit fingerprints', () => {
      const a = tokenIdentity('opaque-one')
      const b = tokenIdentity('opaque-two')
      expect(a).toMatch(/^token:[0-9a-f]{16}$/)
      expect(a).not.toBe(b)
      expect(tokenIdentity('opaque-one')).toBe(a)
      expect(a).not.toContain('opaque')
    })

    const jwtExp = (claims: Record<string, unknown>, expMs: number) =>
      `h.${btoa(JSON.stringify({ ...claims, exp: Math.floor(expMs / 1000) })).replace(/=+$/, '')}.s`

    for (const who of ['the same person', 'another person'] as const) {
      it(`a refresh that resolves later, to ${who}: ${who === 'the same person' ? 'keeps serving and completes once with the new token' : 'nothing goes out under the new token'}`, async () => {
        vi.useFakeTimers()
        const first = jwtExp({ sub: 'person-1' }, Date.now() + 50_000)
        const next = jwtExp({ sub: who === 'the same person' ? 'person-1' : 'person-2' }, Date.now() + 3_600_000)
        const refresh = deferred<string>()
        const onTokenRefresh = vi.fn(() => refresh.promise)
        const real = new DistriClient({ baseUrl: BASE, accessToken: first, workspaceId: 'ws-1', tokenRefreshSkewMs: 0, onTokenRefresh, retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const handler = vi.fn(() => gate.promise)
        const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { client: real, instanceId: 'tab-1', completeRetry: { attempts: 1 } })
        r.start()
        await vi.advanceTimersByTimeAsync(0)
        expect(server.auth[server.requests.findIndex((q) => q.path.endsWith('/claim'))]).toBe(`Bearer ${first}`)
        await vi.advanceTimersByTimeAsync(80_000) // 40 s renews; at 80 s the token has expired: the refresh starts
        expect(onTokenRefresh).toHaveBeenCalledTimes(1)
        expect(real.getTokens().accessToken).toBeUndefined() // the client cleared it while refreshing
        gate.resolve('found') // the result is ready mid-refresh
        await vi.advanceTimersByTimeAsync(0)
        expect(r.state.running.map((c) => c.callId)).toEqual(['c1']) // not halted: not known yet
        const before = server.requests.length
        refresh.resolve(next)
        await vi.advanceTimersByTimeAsync(0)
        const after = server.requests.slice(before).map((q, i) => ({ path: q.path, auth: server.auth[before + i] }))
        if (who === 'the same person') {
          expect(after.filter((q) => q.path.endsWith('/complete'))).toEqual([{ path: '/pending-calls/c1/complete', auth: `Bearer ${next}` }])
          expect(after.every((q) => q.auth === `Bearer ${next}`)).toBe(true)
          expect(call.status).toBe('completed')
          expect(handler).toHaveBeenCalledTimes(1)
          // Still serving: the next renewal goes out.
          server.add({ call_id: 'c2', tool: 'lookup' })
          await r.refresh()
          await vi.advanceTimersByTimeAsync(0)
          expect(server.of('/pending-calls/c2/claim')).toHaveLength(1)
        } else {
          expect(after).toEqual([])
          expect(call.status).toBe('pending')
          expect(r.state.running).toEqual([])
        }
        await r.stop()
      })
    }

    it("an embed token's end user is part of the identity: a switch between two end users of one minter is noticed", async () => {
      const eu = (id: string, extra = '') => `${jwt('minter')}`.replace(
        /^h\.[^.]+/,
        `h.${btoa(JSON.stringify({ sub: 'minter', end_user_provider: 'api', end_user_external_id: id, n: extra })).replace(/=+$/, '')}`,
      )
      expect(tokenIdentity(eu('teacher-1'))).not.toBe(tokenIdentity(eu('teacher-2')))
      expect(tokenIdentity(eu('teacher-1', 'a'))).toBe(tokenIdentity(eu('teacher-1', 'b'))) // a refresh: same end user
      expect(tokenIdentity(eu('teacher-1'))).not.toContain('teacher')
      const keyed = (k: string) => `h.${btoa(JSON.stringify({ sub: 'minter', end_user_key: k })).replace(/=+$/, '')}.s`
      expect(tokenIdentity(keyed('u1'))).not.toBe(tokenIdentity(keyed('u2')))

      const real = new DistriClient({ baseUrl: BASE, accessToken: eu('teacher-1'), workspaceId: 'ws-1', retryAttempts: 0 })
      const call = server.add({ call_id: 'c1', tool: 'lookup' })
      const gate = deferred()
      const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], { client: real, instanceId: 'tab-1' })
      r.start()
      await settle()
      const before = server.requests.length
      real.setTokens({ accessToken: eu('teacher-2') })
      gate.resolve('teacher-1 data')
      await settle()
      expect(server.requests.slice(before)).toEqual([])
      expect(call.status).toBe('pending')
      await r.stop()
    })

    it('hands each request (and a card answer) the exact token and workspace it checked, as explicit headers', async () => {
      const token = jwt('person-1')
      const real = new DistriClient({ baseUrl: BASE, accessToken: token, workspaceId: 'ws-1', retryAttempts: 0 })
      const given: { path: string; auth?: string; ws?: string }[] = []
      const answered: { headers?: Record<string, string> }[] = []
      const stub = {
        getTokens: () => real.getTokens(),
        ensureAccessToken: () => real.ensureAccessToken(),
        get workspaceId() {
          return real.workspaceId
        },
        answerQuestion: (id: string, a: never, o?: { headers?: Record<string, string> }) => {
          answered.push({ headers: o?.headers })
          return real.answerQuestion(id, a, o)
        },
        subscribeEvents: real.subscribeEvents.bind(real),
        fetch: (path: RequestInfo | URL, init?: RequestInit) => {
          const h = init?.headers as Record<string, string> | undefined
          given.push({ path: String(path), auth: h?.Authorization, ws: h?.['X-Workspace-Id'] })
          return real.fetch(path, init)
        },
      }
      server.add({ call_id: 'c1', tool: 'lookup' })
      server.add({ call_id: 'q1', tool: 'ask', waits_on_person: 'question' })
      const { runner: r } = runner(
        [
          { name: 'lookup', background: true, handler: () => 'x' },
          { name: 'ask', background: true, waitsOnPerson: 'question' },
        ],
        { client: stub as never, instanceId: 'tab-1' },
      )
      r.start()
      await settle()
      expect(server.calls.get('c1')!.status).toBe('completed')
      expect(given.map((g) => g.path.split('?')[0])).toEqual(['/pending-calls', '/pending-calls/c1/claim', '/pending-calls/c1/complete'])
      expect(given.every((g) => g.auth === `Bearer ${token}` && g.ws === 'ws-1')).toBe(true)
      // A card's answer (/answer) goes once, with the same checked headers.
      await r.answer('q1', { text: 'yes' } as never)
      expect(answered).toEqual([{ headers: { Authorization: `Bearer ${token}`, 'X-Workspace-Id': 'ws-1' } }])
      expect(server.calls.get('q1')!.status).toBe('completed')
      expect(server.of('/pending-calls/q1/answer')).toHaveLength(1)
      await r.stop()
    })

    describe('a 401 on a checked token', () => {
      const tok = (sub: string, n: string) => `h.${btoa(JSON.stringify({ sub, n })).replace(/=+$/, '')}.s`

      it('the result goes once more with the refreshed token: completed, one run', async () => {
        const a = tok('person-1', 'a')
        const b = tok('person-1', 'b')
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => b, retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const handler = vi.fn(() => gate.promise)
        const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { client: real, instanceId: 'tab-1' })
        r.start()
        await settle()
        server.rejectTokens.add(a) // the key rotated while the tool ran
        gate.resolve('found')
        await settle(20)
        expect(call.status).toBe('completed')
        expect(handler).toHaveBeenCalledTimes(1)
        const sent = server.requests.map((q, i) => ({ path: q.path, auth: server.auth[i] })).filter((q) => q.path.endsWith('/complete'))
        expect(sent.at(-1)).toEqual({ path: '/pending-calls/c1/complete', auth: `Bearer ${b}` })
        expect(r.state.recent[0].outcome).toBe('completed')
        await r.stop()
      })

      it('a second 401 with the refreshed token gives the call up here', async () => {
        const a = tok('person-1', 'a')
        const b = tok('person-1', 'b')
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => b, retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const handler = vi.fn(() => gate.promise)
        const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { client: real, instanceId: 'tab-1' })
        r.start()
        await settle()
        server.rejectTokens.add(a)
        server.rejectTokens.add(b)
        gate.resolve('found')
        await settle(20)
        expect(call.status).toBe('pending')
        expect(r.state.running).toEqual([])
        expect(r.state.recent[0].outcome).toBe('failed')
        expect(handler).toHaveBeenCalledTimes(1)
        await r.stop()
      })

      it("the refresh hands back the same token (an embed's cached one): not resent now, held and sent later with a new token", async () => {
        const a = tok('person-1', 'a')
        const b = tok('person-1', 'b')
        let next = a // the embed's cached token, until its provisioner mints a new one
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => next, retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const handler = vi.fn(() => gate.promise)
        const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler }], { client: real, instanceId: 'tab-1', resendEveryMs: 200 })
        r.start()
        await settle()
        server.rejectTokens.add(a)
        gate.resolve('found')
        await settle(20)
        // One send by the runner (the client's own 401 retry resends its header once), then held.
        expect(server.of('/pending-calls/c1/complete').length).toBeGreaterThanOrEqual(2)
        expect(call.status).toBe('pending')
        expect(r.state.running.map((c) => c.callId)).toEqual(['c1']) // still held, not given up
        expect(errors.some((e) => e instanceof TokenRefusedError)).toBe(true)
        next = b // the provisioner mints a new token
        await new Promise((res) => setTimeout(res, 260)) // the next round
        await settle(20)
        expect(call.status).toBe('completed')
        expect(handler).toHaveBeenCalledTimes(1)
        const sent = server.requests.map((q, i) => ({ path: q.path, auth: server.auth[i] })).filter((q) => q.path.endsWith('/complete'))
        expect(sent.at(-1)!.auth).toBe(`Bearer ${b}`)
        expect(sent.filter((q) => q.auth === `Bearer ${b}`)).toHaveLength(1)
        await r.stop()
      })

      it('the same token keeps coming back: held for resendRounds, then given up (never rerun here)', async () => {
        const a = tok('person-1', 'a')
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => a, retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const handler = vi.fn(() => gate.promise)
        const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { client: real, instanceId: 'tab-1', resendRounds: 3, resendEveryMs: 1 })
        r.start()
        await settle()
        server.rejectTokens.add(a)
        gate.resolve('found')
        await new Promise((res) => setTimeout(res, 30))
        await settle(40)
        expect(call.status).toBe('pending')
        expect(r.state.recent[0].outcome).toBe('failed')
        expect(handler).toHaveBeenCalledTimes(1)
        // 3 rounds, each one runner send (+ the client's own retry of its header): never the same token twice in a round.
        expect(server.of('/pending-calls/c1/complete')).toHaveLength(6)
        await r.stop()
      })

      it('a claim refused with a 401, and the same token back, is not asked again with it', async () => {
        const a = tok('person-1', 'a')
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => a, retryAttempts: 0 })
        const feed = manualFeed()
        const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => 'x' }], { client: real, instanceId: 'tab-1', events: feed.source })
        r.start()
        await settle()
        server.rejectTokens.add(a) // refused from now on (the list went through)
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        feed.emit(waiting(call))
        await settle(20)
        expect(server.of('/pending-calls/c1/claim')).toHaveLength(2) // the runner's one, and the client's own retry
        expect(call.status).toBe('pending')
        await r.stop()
      })

      it('a claim refused with a 401 is asked once more with the refreshed token', async () => {
        const a = tok('person-1', 'a')
        const b = tok('person-1', 'b')
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => b, retryAttempts: 0 })
        server.rejectTokens.add(a)
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => 'x' }], { client: real, instanceId: 'tab-1' })
        r.start()
        await settle(20)
        expect(call.status).toBe('completed')
        expect(server.auth.filter((x) => x === `Bearer ${b}`).length).toBeGreaterThan(0)
        await r.stop()
      })

      it('no token comes back after a 401: the result is held and retried, bounded by resendRounds, then given up (never rerun)', async () => {
        const a = tok('person-1', 'a')
        const onTokenRefresh = vi.fn(async (): Promise<string> => {
          throw new Error('the provisioner is down')
        })
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh, retryAttempts: 0 })
        const call = server.add({ call_id: 'c1', tool: 'lookup' })
        const gate = deferred()
        const handler = vi.fn(() => gate.promise)
        const { runner: r, errors } = runner([{ name: 'lookup', background: true, handler }], {
          client: real,
          instanceId: 'tab-1',
          resendRounds: 3,
          resendEveryMs: 1,
        })
        r.start()
        await settle()
        server.rejectTokens.add(a)
        gate.resolve('found')
        await settle(200)
        expect(call.status).toBe('pending')
        expect(r.state.running).toEqual([])
        expect(r.state.recent[0].outcome).toBe('failed')
        expect(handler).toHaveBeenCalledTimes(1)
        // Nothing went out without a token, nor with another.
        const completes = server.requests.map((q, i) => ({ path: q.path, auth: server.auth[i] })).filter((q) => q.path.endsWith('/complete'))
        expect(completes.every((q) => q.auth === `Bearer ${a}`)).toBe(true)
        expect(errors.length).toBeGreaterThan(0)
        await r.stop()
      })

      it("a card's answer refused with a 401, then a switch: no answer goes out as the next person", async () => {
        const a = tok('person-1', 'a')
        const next = tok('person-2', 'a')
        const real = new DistriClient({ baseUrl: BASE, accessToken: a, workspaceId: 'ws-1', onTokenRefresh: async () => next, retryAttempts: 0 })
        const call = server.add({ call_id: 'q1', tool: 'ask', waits_on_person: 'question' })
        const { runner: r } = runner([{ name: 'ask', background: true, waitsOnPerson: 'question' }], { client: real })
        r.start()
        await settle()
        expect(r.state.cards).toHaveLength(1)
        server.rejectTokens.add(a)
        await expect(r.answer('q1', { text: 'yes' } as never)).rejects.toThrow()
        expect(server.auth).not.toContain(`Bearer ${next}`)
        expect(call.status).toBe('pending')
        await r.stop()
      })
    })

    it('a card is not answered under the next person', async () => {
      const real = new DistriClient({ baseUrl: BASE, accessToken: jwt('person-1'), retryAttempts: 0 })
      const call = server.add({ call_id: 'c1', tool: 'approve', waits_on_person: 'approval' })
      const { runner: r } = runner([{ name: 'approve', background: true, waitsOnPerson: 'approval' }], { client: real })
      r.start()
      await settle()
      expect(r.state.cards).toHaveLength(1)
      real.setTokens({ accessToken: jwt('person-2') })
      await expect(r.respond('c1', { approved: true })).rejects.toThrow()
      expect(completes()).toHaveLength(0)
      expect(call.status).toBe('pending')
      await r.stop()
    })
  })

  it("another tab's claim answered to an end user with mine: false is held elsewhere, not done", async () => {
    server.endUserBodies = true
    server.add({ call_id: 'c1', tool: 'lookup', claimed_by: 'tab-2', claimed_until: Date.now() + 60_000 })
    const feed = manualFeed()
    const handler = vi.fn(() => 'x')
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { instanceId: 'tab-1', events: feed.source })
    r.start()
    await settle()
    feed.emit(waiting(server.calls.get('c1')!))
    await settle()
    expect(server.of('/pending-calls/c1/claim')).toHaveLength(1)
    expect(handler).not.toHaveBeenCalled()
    server.calls.get('c1')!.claimed_by = undefined
    server.calls.get('c1')!.claimed_until = undefined
    feed.emit(null)
    await settle()
    expect(handler).toHaveBeenCalledTimes(1)
    await r.stop()
  })

  it('pagehide during a resend wait sends the result once with keepalive, then releases', async () => {
    server.add({ call_id: 'c1', tool: 'lookup' })
    server.completeFailures = [500]
    const unload = new EventTarget()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => 'found' }], {
      instanceId: 'tab-1',
      unloadTarget: unload as unknown as Window,
      completeRetry: { attempts: 1 },
      resendEveryMs: 60_000,
    })
    r.start()
    await settle()
    expect(completes()).toHaveLength(1)
    unload.dispatchEvent(new Event('pagehide'))
    await settle()
    const tail = server.requests.slice(-2)
    expect(tail.map((q) => q.path)).toEqual(['/pending-calls/c1/complete', '/pending-calls/c1/release'])
    expect(tail.every((q) => q.keepalive === true)).toBe(true)
    expect(tail[0].body).toEqual({ result: 'found', instance_id: 'tab-1' })
    expect(server.calls.get('c1')!.status).toBe('completed')
    await r.stop()
  })

  it('a real DistriClient that gets a new JWT on expiry sends it on /renew and /complete', async () => {
    vi.useFakeTimers()
    const jwt = (sub: string, exp: number) =>
      `h.${btoa(JSON.stringify({ sub, exp: Math.floor(exp / 1000) })).replace(/=+$/, '')}.s`
    // A refresh: the same person (sub), a new token.
    const first = jwt('person-1', Date.now() + 100_000)
    const second = jwt('person-1', Date.now() + 3_600_000)
    expect(second).not.toBe(first)
    const refresh = vi.fn(async () => second)
    const real = new DistriClient({ baseUrl: BASE, accessToken: first, tokenRefreshSkewMs: 0, onTokenRefresh: refresh, retryAttempts: 0 })
    server.add({ call_id: 'c1', tool: 'lookup' })
    const gate = deferred()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler: () => gate.promise }], {
      client: real,
      instanceId: 'tab-1',
    })
    r.start()
    await vi.advanceTimersByTimeAsync(0)
    const claimAt = server.requests.findIndex((q) => q.path === '/pending-calls/c1/claim')
    expect(server.auth[claimAt]).toBe(`Bearer ${first}`)
    // Renewals at 40 s and 80 s use the first token; at 120 s it has expired.
    await vi.advanceTimersByTimeAsync(120_000)
    const renews = server.requests.map((q, i) => [q, server.auth[i]] as const).filter(([q]) => q.path.endsWith('/renew'))
    expect(renews).toHaveLength(3)
    expect(renews[0][1]).toBe(`Bearer ${first}`)
    expect(renews[2][1]).toBe(`Bearer ${second}`)
    expect(refresh).toHaveBeenCalledTimes(1)
    gate.resolve('x')
    await vi.advanceTimersByTimeAsync(0)
    const completeAt = server.requests.findIndex((q) => q.path === '/pending-calls/c1/complete')
    expect(server.auth[completeAt]).toBe(`Bearer ${second}`)
    await r.stop()
  })

  describe('waitsOnPerson', () => {
    it('shows a card, never runs or claims it unattended, and completes on respond', async () => {
      server.add({ call_id: 'c1', tool: 'confirm_refund', input: { summary: 'Refund €42?' } })
      const handler = vi.fn()
      const { runner: r } = runner([{ name: 'confirm_refund', background: true, waitsOnPerson: 'approval', handler }])
      r.start()
      await settle()
      expect(handler).not.toHaveBeenCalled()
      expect(server.of('/pending-calls/c1/claim')).toHaveLength(0)
      expect(r.state.cards).toHaveLength(1)
      expect(r.state.cards[0]).toMatchObject({ status: 'waiting', call: { callId: 'c1', waitsOnPerson: 'approval' } })

      await r.respond('c1', { approved: true })
      // A card holds no claim: no instance_id.
      expect(server.of('/pending-calls/c1/complete')[0].body).toEqual({ result: { approved: true } })
      expect(r.state.cards[0].status).toBe('answered')
      expect(handler).not.toHaveBeenCalled()
      await r.stop()
    })

    it('the call saying it waits on a person is enough for a card', async () => {
      server.add({ call_id: 'c1', tool: 'refund', waits_on_person: 'approval' })
      const handler = vi.fn()
      const { runner: r } = runner([{ name: 'refund', background: true, handler }])
      r.start()
      await settle()
      expect(handler).not.toHaveBeenCalled()
      expect(r.state.cards.map((c) => c.call.callId)).toEqual(['c1'])
      await r.stop()
    })

    it('answers through /answer, and a second answer closes the card', async () => {
      server.add({ call_id: 'c1', tool: 'ask', waits_on_person: 'question' })
      const a = runner([{ name: 'ask', background: true }]).runner
      const b = runner([{ name: 'ask', background: true }]).runner
      a.start()
      b.start()
      await settle()
      await a.answer('c1', { text: 'yes' })
      expect(server.of('/pending-calls/c1/answer')[0].body).toEqual({ text: 'yes' })
      await b.respond('c1', { text: 'no' })
      expect(a.state.cards[0].status).toBe('answered')
      expect(b.state.cards[0].status).toBe('closed')
      await a.stop()
      await b.stop()
    })

    it('client_tool.closed closes the card and says who answered', async () => {
      const call = server.add({ call_id: 'c1', tool: 'confirm_refund', waits_on_person: 'approval' })
      const feed = manualFeed()
      const { runner: r } = runner([{ name: 'confirm_refund', background: true }], { events: feed.source })
      r.start()
      await settle()
      call.status = 'completed'
      feed.emit({ type: 'client_tool.closed', callId: 'c1', taskId: 'task-1', data: { type: 'client_tool.closed', call_id: 'c1', answered_by: 'Ravi' } })
      expect(r.state.cards[0]).toMatchObject({ status: 'closed', answeredBy: 'Ravi' })
      r.dismiss('c1')
      expect(r.state.cards).toEqual([])
      await r.stop()
    })

    it('a card whose call left the list closes on the next list', async () => {
      server.add({ call_id: 'c1', tool: 'confirm_refund', waits_on_person: 'approval' })
      const feed = manualFeed()
      const { runner: r } = runner([{ name: 'confirm_refund', background: true }], { events: feed.source })
      r.start()
      await settle()
      server.calls.get('c1')!.status = 'expired'
      feed.emit(null)
      await settle()
      expect(r.state.cards[0].status).toBe('closed')
      await r.stop()
    })
  })

  it('a waiting event for a tool this tab does not serve is ignored', async () => {
    const feed = manualFeed()
    const handler = vi.fn()
    const { runner: r } = runner([{ name: 'lookup', background: true, handler }], { events: feed.source })
    r.start()
    await settle()
    feed.emit(waiting({ call_id: 'x', task_id: 't', tool: 'other', input: {}, status: 'pending' }))
    await settle()
    expect(server.of('/pending-calls/x/claim')).toHaveLength(0)
    await r.stop()
  })
})
