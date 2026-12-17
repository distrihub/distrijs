import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_RETRY_AFTER_MS,
  RateLimitGate,
  retryAfterMs,
  sendWithRetry,
} from '../rate-limit'
import { claimBackgroundCall, completeBackgroundCall, renewBackgroundCall } from '../background-calls'
import { DistriClient } from '../distri-client'
import { ApiError } from '../types'
import { channelBus } from './helpers/channel-bus'

/** A 429 as distri-cloud sends it: `Retry-After` and a JSON `{retry_after}`. */
function limited(seconds: number, opts: { header?: boolean; body?: boolean } = {}): Response {
  const { header = true, body = true } = opts
  return new Response(
    JSON.stringify(body ? { error: 'rate_limit_exceeded', retry_after: seconds } : { error: 'rate_limit_exceeded' }),
    { status: 429, headers: header ? { 'Retry-After': String(seconds), 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' } },
  )
}
const ok = (body: unknown = { ok: true }) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

describe('retryAfterMs', () => {
  it('reads the JSON retry_after first: a cross-origin page cannot read Retry-After', () => {
    expect(retryAfterMs(new Headers(), { retry_after: 42 })).toBe(42_000)
    expect(retryAfterMs(new Headers({ 'Retry-After': '10' }), { retry_after: 42 })).toBe(42_000)
    expect(retryAfterMs(null, { retry_after: '7' })).toBe(7_000)
  })

  it('falls back to Retry-After (seconds or a date), and to nothing', () => {
    expect(retryAfterMs(new Headers({ 'Retry-After': '60' }))).toBe(60_000)
    const now = Date.parse('2026-12-17T00:00:00Z')
    expect(retryAfterMs(new Headers({ 'Retry-After': 'Thu, 17 Dec 2026 00:00:30 GMT' }), undefined, now)).toBe(30_000)
    expect(retryAfterMs(new Headers(), { error: 'x' })).toBeUndefined()
  })

  it('caps a long wait at 120 s', () => {
    expect(retryAfterMs(null, { retry_after: 3600 })).toBe(MAX_RETRY_AFTER_MS)
    expect(retryAfterMs(new Headers({ 'Retry-After': '900' }))).toBe(120_000)
  })
})

describe('sendWithRetry', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('a 429 then a 200: waits the body retry_after (plus jitter), never sooner, then sends again', async () => {
    const send = vi.fn().mockResolvedValueOnce(limited(60, { header: false })).mockResolvedValueOnce(ok())
    const out = sendWithRetry(send, { random: () => 0.5 })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(send).toHaveBeenCalledTimes(1)
    // Jitter: up to a quarter more, at most 5 s (random 0.5 → 2.5 s).
    await vi.advanceTimersByTimeAsync(2_501)
    expect(send).toHaveBeenCalledTimes(2)
    expect((await out).status).toBe(200)
  })

  it('honours the Retry-After header when the body names no wait', async () => {
    const send = vi.fn().mockResolvedValueOnce(limited(5, { body: false })).mockResolvedValueOnce(ok())
    const out = sendWithRetry(send, { random: () => 0 })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect((await out).status).toBe(200)
  })

  it('a 429 naming no wait backs off with jitter', async () => {
    const send = vi.fn().mockResolvedValueOnce(limited(0, { header: false, body: false })).mockResolvedValueOnce(ok())
    const out = sendWithRetry(send, { random: () => 0, baseDelayMs: 1000 })
    await vi.advanceTimersByTimeAsync(499)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect((await out).status).toBe(200)
  })

  it('network errors and 5xx back off; a 4xx is returned at once', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 400 }))
    const out = sendWithRetry(send, { random: () => 0 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await out).status).toBe(400)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('gives up at the bound (5 minutes) and hands back the last 429: nothing is dropped quietly', async () => {
    const send = vi.fn(async () => limited(60))
    const out = sendWithRetry(send, { random: () => 0 })
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    const last = await out
    expect(last.status).toBe(429)
    // Tries at 0, 60, 120, 180, 240 and 300 s; the next wait would end past 5 minutes.
    expect(send).toHaveBeenCalledTimes(6)
  })

  it('a deadline sooner than the bound stops sooner (a renewal stops with its lease)', async () => {
    const send = vi.fn(async () => limited(30))
    const out = sendWithRetry(send, { random: () => 0, deadline: Date.now() + 100_000 })
    await vi.advanceTimersByTimeAsync(200_000)
    expect((await out).status).toBe(429)
    expect(send).toHaveBeenCalledTimes(4) // 0, 30, 60, 90 s
  })
})

describe('DistriClient.completeTool on 429', () => {
  const result = { tool_call_id: 'c1', tool_name: 't', parts: [] } as never
  const originalFetch = globalThis.fetch
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = originalFetch
  })

  function client(fetchImpl: typeof fetch, totalMs?: number) {
    globalThis.fetch = fetchImpl
    return new DistriClient({
      baseUrl: 'https://api.test/v1',
      headers: { Authorization: 'Bearer test-token' },
      retryAttempts: 0,
      ...(totalMs ? { completeToolRetry: { totalMs } } : {}),
    } as never)
  }

  it('a 429 then a 200: the result goes through after Retry-After', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(limited(60)).mockResolvedValueOnce(ok({ status: 'completed' }))
    const c = client(fetchImpl as never)
    const out = c.completeTool('agent', result)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // The client knows it is limited: polls wait.
    expect(c.rateLimitedForMs()).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(36_000)
    await expect(out).resolves.toEqual({ status: 'completed' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('still limited at the bound: throws a 429 ApiError with the wait, never drops it', async () => {
    const fetchImpl = vi.fn(async () => limited(60))
    const out = client(fetchImpl as never, 150_000).completeTool('agent', result)
    const caught = out.catch((e) => e)
    await vi.advanceTimersByTimeAsync(400_000)
    const error = await caught
    expect(error).toBeInstanceOf(ApiError)
    expect(error.statusCode).toBe(429)
    expect(error.retryAfterMs).toBe(60_000)
    expect(fetchImpl).toHaveBeenCalledTimes(3) // 0, ~60, ~120 s; the next would end past 150 s
  })
})

describe('background client-tool writes on 429', () => {
  it('a lease write is not retried after an error before the request (a token refresh that failed)', async () => {
    const refusal = new Error('No token yet')
    const fetch = vi.fn(async () => {
      throw refusal
    })
    await expect(claimBackgroundCall({ fetch } as never, 'c1', 'tab-1', 120)).rejects.toBe(refusal)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("a lease write asks the client for no retries of its own (they would stack on these)", async () => {
    const fetch = vi.fn(async () => ok({ claimed: true }))
    await claimBackgroundCall({ fetch } as never, 'c1', 'tab-1', 120)
    expect(fetch.mock.calls[0][2]).toEqual({ retryAttempts: 0 })
  })

  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('a claim refused by the rate limit is sent again and taken', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(limited(10)).mockResolvedValueOnce(ok({ claimed: true, until: '2026-12-17T00:02:00Z' }))
    const out = claimBackgroundCall({ fetch } as never, 'c1', 'tab-1', 120, undefined, { random: () => 0 })
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(out).resolves.toEqual({ held: true, until: '2026-12-17T00:02:00Z' })
  })

  it('a renewal never retries past its lease: it throws the 429 before the lease ends', async () => {
    const fetch = vi.fn(async () => limited(60))
    const start = Date.now()
    const out = renewBackgroundCall({ fetch } as never, 'c1', 'tab-1', 120, undefined, { random: () => 0, deadline: start + 118_000 })
    const caught = out.catch((e) => e)
    await vi.advanceTimersByTimeAsync(300_000)
    const error = await caught
    expect(error.statusCode).toBe(429)
    expect(fetch).toHaveBeenCalledTimes(2) // 0 and 60 s; 120 s is past the lease
  })

  it('complete: a 429 then a 200 completes, waiting its retry_after', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(limited(20, { header: false })).mockResolvedValueOnce(ok())
    const out = completeBackgroundCall({ fetch } as never, 'c1', { v: 1 }, { instanceId: 'tab-1' })
    await vi.advanceTimersByTimeAsync(19_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(6_000)
    await expect(out).resolves.toBe('completed')
  })

  it('complete: still limited at the bound throws the 429 (the runner keeps the result and says so)', async () => {
    const fetch = vi.fn(async () => limited(60))
    const caught = completeBackgroundCall({ fetch } as never, 'c1', { v: 1 }, { instanceId: 'tab-1', retry: { totalMs: 90_000 } }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(300_000)
    const error = await caught
    expect(error.statusCode).toBe(429)
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('RateLimitGate', () => {
  it('a 429 of another person or workspace does not pause this tab; a change of identity opens the gate', async () => {
    const bus = channelBus()
    const x = new RateLimitGate('distri-rate-limit:y', bus)
    const y = new RateLimitGate('distri-rate-limit:y', bus)
    x.setIdentity('who-x')
    y.setIdentity('who-y')
    x.note(60_000)
    await Promise.resolve()
    expect(y.remainingMs()).toBe(0)
    // The same client signs in as someone else: the old person's wait is not theirs.
    x.setIdentity('who-z')
    expect(x.remainingMs()).toBe(0)
    x.close()
    y.close()
  })

  it('the client re-keys its gate on setTokens and dispose closes its channel', () => {
    const c = new DistriClient({ baseUrl: 'https://api.test/v1', accessToken: 'a.eyJzdWIiOiJ4In0.s' })
    c.rateLimit.note(60_000)
    expect(c.rateLimitedForMs()).toBeGreaterThan(0)
    let told = 0
    c.onCredentialsChange(() => told++)
    c.setTokens({ accessToken: 'a.eyJzdWIiOiJ5In0.s' })
    expect(told).toBe(1)
    expect(c.rateLimitedForMs()).toBe(0)
    // The same person's refreshed token is no change.
    c.setTokens({ accessToken: 'b.eyJzdWIiOiJ5In0.t' })
    expect(told).toBe(1)
    c.dispose()
    c.dispose()
  })

  it('credentialKey is what the client last announced; managesTokens tells a signed-out client from one with no auth', () => {
    const c = new DistriClient({ baseUrl: 'https://api.test/v1', accessToken: 'a.eyJzdWIiOiJ4In0.s', workspaceId: 'w1' })
    expect(c.credentialKey()).toBe('w1#sub:x')
    c.workspaceId = 'w2'
    expect(c.credentialKey()).toBe('w2#sub:x')
    expect(c.managesTokens()).toBe(true)
    c.setTokens({ accessToken: undefined })
    expect(c.credentialKey()).toBe('w2#')
    expect(new DistriClient({ baseUrl: 'http://localhost:3033' }).managesTokens()).toBe(false)
    expect(new DistriClient({ baseUrl: 'http://x', headers: { 'x-api-key': 'k' }, accessToken: 'a.b.c' }).managesTokens()).toBe(false)
  })

  it('a 429 in one tab pauses the polls of the other tabs of the origin', async () => {
    const bus = channelBus()
    const a = new RateLimitGate('distri-rate-limit:x', bus)
    const b = new RateLimitGate('distri-rate-limit:x', bus)
    expect(b.remainingMs()).toBe(0)
    a.note(60_000)
    await Promise.resolve()
    expect(a.remainingMs()).toBeGreaterThan(59_000)
    expect(b.remainingMs()).toBeGreaterThan(59_000)
    a.close()
    b.close()
  })
})
