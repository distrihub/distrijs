import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_RETRY_AFTER_MS,
  RateLimitGate,
  retryAfterMs,
  sendWithRetry,
} from '../rate-limit'
import { claimBackgroundCall, completeBackgroundCall, renewBackgroundCall } from '../background-calls'
import { CredentialsChangedError, DistriClient, NoTokenError } from '../distri-client'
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
    await vi.advanceTimersByTimeAsync(749)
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

describe('a write waiting to be sent again never goes out under another identity (security review #135)', () => {
  const result = { tool_call_id: 'c1', tool_name: 't', parts: [] } as never
  const originalFetch = globalThis.fetch
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '')
  const jwt = (sub: string) => `${b64({ alg: 'none' })}.${b64({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = originalFetch
  })

  function client(fetchImpl: ReturnType<typeof vi.fn>) {
    globalThis.fetch = fetchImpl as never
    return new DistriClient({ baseUrl: 'https://api.test/v1', accessToken: jwt('person-x'), workspaceId: 'w1', retryAttempts: 0 })
  }
  const authOf = (call: unknown[]) => new Headers((call[1] as RequestInit).headers).get('Authorization')

  it('complete-tool: a 429, then another person signs in during the wait: no second request, a CredentialsChangedError', async () => {
    const fetchImpl = vi.fn(async () => limited(30))
    const c = client(fetchImpl)
    const caught = c.completeTool('agent', result).catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    c.setTokens({ accessToken: jwt('person-y') })
    await vi.advanceTimersByTimeAsync(60_000)
    const error = await caught
    expect(error).toBeInstanceOf(CredentialsChangedError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('complete-tool: a workspace switch during the wait stops it too', async () => {
    const fetchImpl = vi.fn(async () => limited(30))
    const c = client(fetchImpl)
    const caught = c.completeTool('agent', result).catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    c.workspaceId = 'w2'
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await caught).toBeInstanceOf(CredentialsChangedError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('claimPendingCall: another person during the wait: no claim goes out with their token', async () => {
    const fetchImpl = vi.fn(async () => limited(30))
    const c = client(fetchImpl)
    const caught = c.claimPendingCall('c1', 'tab-1').catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    c.setTokens({ accessToken: jwt('person-y') })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await caught).toBeInstanceOf(CredentialsChangedError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it("the same person's refreshed token: the retry goes, pinned to that token", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(limited(30)).mockResolvedValueOnce(ok({ status: 'completed' }))
    const c = client(fetchImpl)
    const out = c.completeTool('agent', result)
    await vi.advanceTimersByTimeAsync(1_000)
    const fresh = jwt('person-x').replace('.sig', '.sig2')
    c.setTokens({ accessToken: fresh })
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(out).resolves.toEqual({ status: 'completed' })
    expect(authOf(fetchImpl.mock.calls[1])).toBe(`Bearer ${fresh}`)
  })

  function refreshing(fetchImpl: ReturnType<typeof vi.fn>, next: () => Promise<string | null>, token = jwt('person-x')) {
    globalThis.fetch = fetchImpl as never
    return new DistriClient({ baseUrl: 'https://api.test/v1', accessToken: token, workspaceId: 'w1', retryAttempts: 0, onTokenRefresh: next })
  }

  it('a 401 on the pinned token: refreshed, checked again, and sent once more with the new token', async () => {
    const fresh = jwt('person-x').replace('.sig', '.fresh')
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response('{}', { status: 401 })).mockResolvedValueOnce(ok({ status: 'completed' }))
    const c = refreshing(fetchImpl, async () => fresh)
    await expect(c.completeTool('agent', result)).resolves.toEqual({ status: 'completed' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(authOf(fetchImpl.mock.calls[0])).not.toBe(`Bearer ${fresh}`)
    expect(authOf(fetchImpl.mock.calls[1])).toBe(`Bearer ${fresh}`)
  })

  it('a 401 whose refresh names someone else: nothing more is sent', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }))
    const c = refreshing(fetchImpl, async () => jwt('person-y'))
    await expect(c.completeTool('agent', result)).rejects.toBeInstanceOf(CredentialsChangedError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('a write that started with no token adopts its first identity once: a 401 whose refresh names someone else sends nothing more', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 401 }))
    const tokens = [jwt('person-x'), jwt('person-y')]
    globalThis.fetch = fetchImpl as never
    const c = new DistriClient({ baseUrl: 'https://api.test/v1', workspaceId: 'w1', retryAttempts: 0, onTokenRefresh: async () => tokens.shift() ?? null })
    await expect(c.completeTool('agent', result)).rejects.toBeInstanceOf(CredentialsChangedError)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(authOf(fetchImpl.mock.calls[0])).toBe(`Bearer ${jwt('person-x')}`)
  })

  it('a client that manages tokens and has none after the wait sends nothing', async () => {
    const fetchImpl = vi.fn(async () => limited(30))
    let refresh: () => Promise<string | null> = async () => jwt('person-x')
    const c = refreshing(fetchImpl, () => refresh())
    const caught = c.completeTool('agent', result).catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    // The token lapses and its refresh fails while the 429 is waited out; a later refresh
    // (the one fetchAbsolute would run on its own) would name someone else.
    let failed = false
    refresh = async () => {
      if (!failed) {
        failed = true
        throw new Error('refresh failed')
      }
      return jwt('person-y')
    }
    ;(c as unknown as { accessToken?: string }).accessToken = undefined
    await vi.advanceTimersByTimeAsync(60_000)
    const error = await caught
    expect(error).toBeInstanceOf(NoTokenError)
    expect(error.code).toBe('NO_TOKEN')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('a 429 is charged to the identity the request left as: a switch while it was on its way does not pause the new one', async () => {
    vi.useRealTimers()
    let c!: DistriClient
    const fetchImpl = vi.fn(async () => {
      c.setTokens({ accessToken: jwt('person-y') }) // switched while the request is out
      return limited(60)
    })
    c = client(fetchImpl)
    await c.fetch('/anything')
    await new Promise((r) => setTimeout(r, 0))
    expect(c.rateLimitedForMs()).toBe(0)
  })

  it("complete-tool with asIdentity: a kept answer of X is not sent while Y is signed in; X's own goes", async () => {
    const fetchImpl = vi.fn(async () => ok({ status: 'completed' }))
    const c = client(fetchImpl)
    const x = c.credentialKey()
    c.setTokens({ accessToken: jwt('person-y') })
    await expect(c.completeTool('agent', result, { asIdentity: x })).rejects.toBeInstanceOf(CredentialsChangedError)
    expect(fetchImpl).not.toHaveBeenCalled()
    c.setTokens({ accessToken: jwt('person-x') })
    await expect(c.completeTool('agent', result, { asIdentity: x })).resolves.toEqual({ status: 'completed' })
    expect(authOf(fetchImpl.mock.calls[0])).toBe(`Bearer ${jwt('person-x')}`)
  })

  it('complete-tool takes an abort signal: no further try once aborted', async () => {
    const fetchImpl = vi.fn(async () => limited(30))
    const c = client(fetchImpl)
    const abort = new AbortController()
    const caught = c.completeTool('agent', result, { signal: abort.signal }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    abort.abort()
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await caught).statusCode).toBe(429)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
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
  it('a received until is capped and a non-finite one ignored; a 429 noted for a previous identity is dropped', async () => {
    const bus = channelBus()
    const g = new RateLimitGate('distri-rate-limit:z', bus)
    g.setIdentity('who')
    const forge = bus('distri-rate-limit:z')
    forge.postMessage({ type: 'rate_limited', until: Infinity, who: 'who' })
    await Promise.resolve()
    expect(g.remainingMs()).toBe(0)
    forge.postMessage({ type: 'rate_limited', until: Date.now() + 10 * 3600_000, who: 'who' })
    await Promise.resolve()
    expect(g.remainingMs()).toBeLessThanOrEqual(125_000)
    const h = new RateLimitGate()
    h.setIdentity('x')
    const sentAs = h.currentIdentity
    h.setIdentity('y')
    h.note(60_000, sentAs)
    expect(h.remainingMs()).toBe(0)
    g.close()
    forge.close()
  })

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

describe('backoffMs', () => {
  it('never draws below ¾ of the step, so the default write retries outlast a 20 s restart', async () => {
    const { backoffMs } = await import('../rate-limit')
    const low = () => 0
    const high = () => 1
    expect(backoffMs(1, 1000, 8000, low)).toBe(750)
    expect(backoffMs(1, 1000, 8000, high)).toBe(1000)
    expect(backoffMs(5, 1000, 8000, low)).toBe(6000)
    let least = 0
    for (let n = 1; n <= 6; n++) least += backoffMs(n, 1000, 8000, low)
    expect(least).toBeGreaterThan(20_000)
  })
})
