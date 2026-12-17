import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackgroundCallRunner } from '../background-calls'

/**
 * T8378: a renewal that keeps getting 429 never outlives the 120 s claim. Its
 * retries stop before the lease ends; then the runner claims the call again
 * (no other tab took it: it keeps running here and sends its result).
 */
describe('BackgroundCallRunner: renewals under a rate limit', () => {
  beforeEach(() => vi.useFakeTimers({ now: Date.parse('2026-12-17T00:00:00Z') }))
  afterEach(() => vi.useRealTimers())

  it('stops renewing at the lease end, then claims the call again and completes it', async () => {
    const calls: string[] = []
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const fetch = vi.fn(async (path: string) => {
      const op = path.split('?')[0].split('/').pop()!
      calls.push(op)
      const until = new Date(Date.now() + 120_000).toISOString()
      if (path.startsWith('/pending-calls?')) {
        return json(200, [{ call_id: 'c1', task_id: 't1', tool: 'lookup', input: {}, asked_at: new Date().toISOString() }])
      }
      if (op === 'claim') return json(200, { claimed: true, until })
      if (op === 'renew') return json(429, { error: 'rate_limit_exceeded', retry_after: 60 })
      if (op === 'complete') return json(200, { status: 'completed' })
      return json(404, {})
    })
    let finish!: (v: unknown) => void
    const handler = vi.fn(() => new Promise((r) => (finish = r)))
    const errors: unknown[] = []
    const runner = new BackgroundCallRunner({
      client: { fetch, answerQuestion: vi.fn(), subscribeEvents: vi.fn() } as never,
      tools: [{ name: 'lookup', background: true, handler }],
      events: { subscribe: () => () => {} },
      pollMs: 0,
      unloadTarget: null,
      instanceId: 'tab-1',
      onError: (e) => errors.push(e),
    })
    runner.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.filter((c) => c === 'claim')).toHaveLength(1)
    // 40 s: a renewal gets 429, waits 60 s, 100 s: 429 again; the next wait would pass the lease (120 s).
    await vi.advanceTimersByTimeAsync(110_000)
    expect(calls.filter((c) => c === 'renew')).toHaveLength(2)
    expect(errors).toHaveLength(1)
    // 120 s: the lease is over; no renewal is sent past it: the call is claimed again.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.filter((c) => c === 'renew')).toHaveLength(2)
    expect(calls.filter((c) => c === 'claim')).toHaveLength(2)
    finish('found')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.filter((c) => c === 'complete')).toHaveLength(1)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(runner.state.recent[0].outcome).toBe('completed')
    await runner.stop()
  })

  it('another tab took the call while the lease lapsed: this run is aborted and its result never sent', async () => {
    const calls: string[] = []
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    let claims = 0
    const fetch = vi.fn(async (path: string) => {
      const op = path.split('?')[0].split('/').pop()!
      calls.push(op)
      const until = new Date(Date.now() + 120_000).toISOString()
      if (op === 'claim') {
        claims += 1
        // The first claim is ours; by the re-claim, tab-2 holds it.
        return claims === 1 ? json(200, { claimed: true, until }) : json(409, { claimed: false, status: 'claimed', mine: false, claimed_by: 'tab-2', until })
      }
      if (op === 'renew') return json(429, { error: 'rate_limit_exceeded', retry_after: 60 })
      return json(200, { status: 'completed' })
    })
    let signal: AbortSignal | undefined
    let finish!: (v: unknown) => void
    const handler = vi.fn((_input: unknown, ctx?: { signal: AbortSignal }) => {
      signal = ctx?.signal
      return new Promise((r) => (finish = r))
    })
    const events = new Set<(e: unknown) => void>()
    const runner = new BackgroundCallRunner({
      client: { fetch, answerQuestion: vi.fn(), subscribeEvents: vi.fn() } as never,
      tools: [{ name: 'lookup', background: true, handler }],
      events: { subscribe: (l) => (events.add(l as never), () => events.delete(l as never)) },
      pollMs: 0,
      unloadTarget: null,
      instanceId: 'tab-1',
    })
    runner.start()
    events.forEach((l) =>
      l({ type: 'client_tool.waiting', callId: 'c1', taskId: 't1', data: { call_id: 'c1', task_id: 't1', tool: 'lookup', input: {} } }),
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(handler).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(120_000) // renewals fail through the lease; the re-claim finds tab-2
    expect(calls.filter((c) => c === 'claim')).toHaveLength(2)
    expect(signal?.aborted).toBe(true)
    expect(runner.state.running).toEqual([])
    expect(runner.state.recent[0].outcome).toBe('claim_lost')
    finish('late')
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).not.toContain('complete')
    await runner.stop()
  })

  it('a person change halts the runner and stops a claim still retrying (no more sends with the old token)', async () => {
    const calls: string[] = []
    let token = 'a.eyJzdWIiOiJ4In0.s'
    const fetch = vi.fn(async (path: string) => {
      calls.push(path.split('?')[0].split('/').pop()!)
      if (path.startsWith('/pending-calls?')) return new Response('[]', { status: 200 })
      return new Response(JSON.stringify({ retry_after: 30 }), { status: 429 })
    })
    const events = new Set<(e: unknown) => void>()
    const runner = new BackgroundCallRunner({
      client: { fetch, answerQuestion: vi.fn(), subscribeEvents: vi.fn(), getTokens: () => ({ accessToken: token }) } as never,
      tools: [{ name: 'lookup', background: true, handler: vi.fn() }],
      events: { subscribe: (l) => (events.add(l as never), () => events.delete(l as never)) },
      pollMs: 0,
      unloadTarget: null,
      instanceId: 'tab-1',
    })
    runner.start()
    await vi.advanceTimersByTimeAsync(0)
    events.forEach((l) =>
      l({ type: 'client_tool.waiting', callId: 'c1', taskId: 't1', data: { call_id: 'c1', task_id: 't1', tool: 'lookup', input: {} } }),
    )
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls.filter((c) => c === 'claim')).toHaveLength(1)
    token = 'a.eyJzdWIiOiJ5In0.s' // another person
    await runner.refresh() // the runner sees it: halts
    await vi.advanceTimersByTimeAsync(300_000)
    expect(calls.filter((c) => c === 'claim')).toHaveLength(1)
    await runner.stop()
  })

  it('a person change halts the runner and stops a release still retrying', async () => {
    const calls: string[] = []
    let token = 'a.eyJzdWIiOiJ4In0.s'
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const fetch = vi.fn(async (path: string) => {
      const op = path.split('?')[0].split('/').pop()!
      calls.push(op)
      if (path.startsWith('/pending-calls?')) return json(200, [])
      if (op === 'claim') return json(200, { claimed: true, until: new Date(Date.now() + 120_000).toISOString() })
      if (op === 'complete') return json(400, { error: 'refused' }) // refused: the call is given up and released
      return json(429, { retry_after: 30 })
    })
    const events = new Set<(e: unknown) => void>()
    const runner = new BackgroundCallRunner({
      client: { fetch, answerQuestion: vi.fn(), subscribeEvents: vi.fn(), getTokens: () => ({ accessToken: token }) } as never,
      tools: [{ name: 'lookup', background: true, handler: () => 'found' }],
      events: { subscribe: (l) => (events.add(l as never), () => events.delete(l as never)) },
      pollMs: 0,
      unloadTarget: null,
      instanceId: 'tab-1',
      onError: () => {},
    })
    runner.start()
    await vi.advanceTimersByTimeAsync(0)
    events.forEach((l) =>
      l({ type: 'client_tool.waiting', callId: 'c1', taskId: 't1', data: { call_id: 'c1', task_id: 't1', tool: 'lookup', input: {} } }),
    )
    await vi.advanceTimersByTimeAsync(1_000)
    expect(calls.filter((c) => c === 'release')).toHaveLength(1) // got a 429, waiting to retry
    token = 'a.eyJzdWIiOiJ5In0.s' // another person
    await runner.refresh() // halts
    await vi.advanceTimersByTimeAsync(300_000)
    expect(calls.filter((c) => c === 'release')).toHaveLength(1)
    await runner.stop()
  })
})

