import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SharedPoller, type LockManagerLike, type VisibilityLike } from '../shared-poller'
import { ApiError } from '../types'
import { channelBus } from './helpers/channel-bus'

/** In-memory Web Locks: one holder per name, the others queued in order; abort leaves the queue. */
function fakeLocks(): LockManagerLike {
  const held = new Set<string>()
  const queues = new Map<string, Array<{ cb: () => Promise<unknown>; resolve: (v: unknown) => void }>>()
  const pump = (name: string) => {
    const q = queues.get(name) ?? []
    if (held.has(name) || q.length === 0) return
    const next = q.shift()!
    held.add(name)
    void next.cb().then((v) => {
      held.delete(name)
      next.resolve(v)
      pump(name)
    })
  }
  return {
    request(name, options, cb) {
      return new Promise((resolve, reject) => {
        const entry = { cb: () => Promise.resolve(cb({})), resolve }
        const q = queues.get(name) ?? []
        queues.set(name, q)
        q.push(entry)
        options.signal?.addEventListener('abort', () => {
          const i = q.indexOf(entry)
          if (i >= 0) {
            q.splice(i, 1)
            reject(new DOMException('aborted', 'AbortError'))
          }
        })
        pump(name)
      })
    },
  }
}

function page(hidden = false): VisibilityLike & { set(h: boolean): void } {
  const listeners = new Set<() => void>()
  return {
    hidden: () => hidden,
    onChange: (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    set(h) {
      hidden = h
      listeners.forEach((l) => l())
    },
  }
}

describe('SharedPoller', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('two tabs, one poller: only the leader polls; the other gets its answers; the lock passes on when it closes', async () => {
    const locks = fakeLocks()
    const channel = channelBus()
    const fetchA = vi.fn(async () => ['a'])
    const fetchB = vi.fn(async () => ['b'])
    const seenA: string[][] = []
    const seenB: string[][] = []
    const env = { locks, channel, visibility: null }
    const a = new SharedPoller({ key: 'tasks|t1', intervalMs: 4000, fetch: fetchA, onData: (d) => seenA.push(d), env })
    const b = new SharedPoller({ key: 'tasks|t1', intervalMs: 4000, fetch: fetchB, onData: (d) => seenB.push(d), env })
    a.start()
    await vi.advanceTimersByTimeAsync(0)
    b.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(a.role).toBe('leader')
    expect(b.role).toBe('follower')
    // B joined: it gets what A has at once, with no request of its own.
    expect(seenB).toEqual([['a']])
    await vi.advanceTimersByTimeAsync(12_000)
    expect(fetchA).toHaveBeenCalledTimes(4)
    expect(fetchB).not.toHaveBeenCalled()
    expect(seenB).toHaveLength(4)
    // B asks for a refresh: A polls now.
    await b.refresh()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchA).toHaveBeenCalledTimes(5)
    // A's tab closes: B takes the lock and polls from then on.
    a.stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(b.role).toBe('leader')
    expect(fetchB).toHaveBeenCalledTimes(1)
    b.stop()
  })

  it('without Web Locks or BroadcastChannel each tab polls, but a hidden tab does not; it catches up when shown', async () => {
    const visibility = page()
    const fetch = vi.fn(async () => 1)
    const p = new SharedPoller({ key: 'k', intervalMs: 10_000, fetch, onData: () => {}, env: { locks: null, visibility } })
    p.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(p.role).toBe('solo')
    expect(fetch).toHaveBeenCalledTimes(1)
    visibility.set(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    visibility.set(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(2)
    p.stop()
  })

  it('a 429 holds the next poll back for its Retry-After; a rate-limited client polls nothing until it ends', async () => {
    let limitedFor = 0
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new ApiError('limited', 429, { retry_after: 60 }), {}))
      .mockResolvedValue([])
    const p = new SharedPoller({
      key: 'k',
      intervalMs: 4000,
      fetch,
      onData: () => {},
      rateLimitedForMs: () => limitedFor,
      env: { locks: null, visibility: null },
    })
    p.start()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    // The client (or another tab) is limited now: the due poll waits, then goes once.
    limitedFor = 30_000
    await vi.advanceTimersByTimeAsync(4_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    limitedFor = 0
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fetch).toHaveBeenCalledTimes(3)
    p.stop()
  })

  it('polls never stack: refreshes while one runs make one more', async () => {
    let release!: () => void
    const fetch = vi.fn(() => new Promise<number>((r) => (release = () => r(1))))
    const p = new SharedPoller({ key: 'k', intervalMs: 60_000, fetch, onData: () => {}, env: { locks: null, visibility: null } })
    p.start()
    void p.refresh()
    void p.refresh()
    void p.refresh()
    expect(fetch).toHaveBeenCalledTimes(1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(2)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).toHaveBeenCalledTimes(2)
    p.stop()
  })
})
