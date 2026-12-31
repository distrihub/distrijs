import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '@distri/core'
import { TaskEventHub } from '../react/taskEvents'
import type { TaskApi } from '../react/TaskApiContext'

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** A task API whose stream never opens, so the hub polls. */
const downApi = () =>
  ({ subscribeEvents: () => Promise.reject(new Error('stream down')) }) as unknown as TaskApi

/** A page whose visibility the test sets (the state package runs under node); it counts its listeners. */
function fakeDocument() {
  const target = new EventTarget()
  const listeners = new Set<EventListenerOrEventListenerObject>()
  const doc = {
    visibilityState: 'visible' as 'visible' | 'hidden',
    addEventListener: (type: string, l: EventListenerOrEventListenerObject) => {
      if (type === 'visibilitychange') listeners.add(l)
      target.addEventListener(type, l)
    },
    removeEventListener: (type: string, l: EventListenerOrEventListenerObject) => {
      if (type === 'visibilitychange') listeners.delete(l)
      target.removeEventListener(type, l)
    },
  }
  const set = (state: 'visible' | 'hidden') => {
    doc.visibilityState = state
    target.dispatchEvent(new Event('visibilitychange'))
  }
  return { doc, set, listening: () => listeners.size }
}

describe('TaskEventHub: polling while the stream is down follows the page visibility', () => {
  let page: ReturnType<typeof fakeDocument>
  beforeEach(() => {
    vi.useFakeTimers()
    page = fakeDocument()
    vi.stubGlobal('document', page.doc)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  async function polling(options: { hiddenPollMs?: number } = {}) {
    const hub = new TaskEventHub(downApi(), { pollMs: 10_000, retryMs: 600_000, ...options })
    const ticks: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => ticks.push(ev))
    await flush()
    expect(hub.mode).toBe('polling')
    return { hub, ticks, off }
  }

  it('polls every 10 s while visible', async () => {
    const { ticks, off } = await polling()
    vi.advanceTimersByTime(30_000)
    expect(ticks).toEqual([null, null, null])
    off()
  })

  it('polls every 60 s while hidden, and catches up with one tick when shown again', async () => {
    const { ticks, off } = await polling()
    vi.advanceTimersByTime(10_000)
    expect(ticks).toHaveLength(1)
    page.set('hidden')
    vi.advanceTimersByTime(59_000)
    expect(ticks).toHaveLength(1)
    vi.advanceTimersByTime(1_000)
    expect(ticks).toHaveLength(2)
    vi.advanceTimersByTime(30_000)
    page.set('visible')
    expect(ticks).toHaveLength(3) // the catch-up tick
    vi.advanceTimersByTime(10_000)
    expect(ticks).toHaveLength(4) // and every 10 s again
    off()
  })

  it('hiddenPollMs 0 stops polling while hidden', async () => {
    const { hub, ticks, off } = await polling({ hiddenPollMs: 0 })
    page.set('hidden')
    vi.advanceTimersByTime(300_000)
    expect(ticks).toHaveLength(0)
    expect(hub.mode).toBe('polling')
    page.set('visible')
    expect(ticks).toHaveLength(1)
    off()
  })

  it('a quick hide and show does not tick early', async () => {
    const { ticks, off } = await polling()
    vi.advanceTimersByTime(4_000)
    page.set('hidden')
    page.set('visible')
    expect(ticks).toHaveLength(0)
    vi.advanceTimersByTime(10_000)
    expect(ticks).toHaveLength(1)
    off()
  })

  it('stops listening to the page once nothing polls', async () => {
    const { ticks, off } = await polling()
    expect(page.listening()).toBe(1)
    off()
    expect(page.listening()).toBe(0)
    page.set('hidden')
    page.set('visible')
    vi.advanceTimersByTime(60_000)
    expect(ticks).toHaveLength(0)
  })

  it('pause() (sign-out) stops polling and listening; a visibility change after it starts nothing; reopen() polls again', async () => {
    const api = { subscribeEvents: vi.fn(() => Promise.reject(new Error('stream down'))) } as unknown as TaskApi
    const hub = new TaskEventHub(api, { pollMs: 10_000, retryMs: 25_000 })
    const ticks: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => ticks.push(ev))
    await flush()
    expect(hub.mode).toBe('polling')
    expect(page.listening()).toBe(1)
    hub.pause()
    expect(page.listening()).toBe(0)
    const opens = (api.subscribeEvents as ReturnType<typeof vi.fn>).mock.calls.length
    page.set('hidden')
    page.set('visible')
    vi.advanceTimersByTime(600_000)
    await flush()
    expect(ticks).toHaveLength(0)
    expect((api.subscribeEvents as ReturnType<typeof vi.fn>).mock.calls.length).toBe(opens)
    expect(vi.getTimerCount()).toBe(0)
    // signed in again: the stream fails, polling and listening come back, once
    hub.reopen()
    await flush()
    expect(hub.mode).toBe('polling')
    expect(page.listening()).toBe(1)
    page.set('hidden')
    vi.advanceTimersByTime(60_000)
    expect(ticks.filter((t) => t === null).length).toBeGreaterThanOrEqual(2) // reopen's refetch, then the hidden tick
    off()
    expect(page.listening()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('holds polling ticks back while the API is rate limited (a 429), then sends one: they never stack', async () => {
    let until = 0
    const api = {
      subscribeEvents: () => Promise.reject(new Error('stream down')),
      rateLimitedForMs: () => Math.max(0, until - Date.now()),
    } as unknown as TaskApi
    const hub = new TaskEventHub(api, { pollMs: 10_000, retryMs: 600_000 })
    const ticks: (TaskEvent | null)[] = []
    const off = hub.subscribe((ev) => ticks.push(ev))
    await flush()
    vi.advanceTimersByTime(10_000)
    expect(ticks).toHaveLength(1)
    until = Date.now() + 35_000 // a 429 asked for 35 s
    vi.advanceTimersByTime(34_999) // the ticks due meanwhile are held back
    expect(ticks).toHaveLength(1)
    vi.advanceTimersByTime(1) // the wait ends: one tick
    expect(ticks).toHaveLength(2)
    vi.advanceTimersByTime(10_000) // then every 10 s again
    expect(ticks).toHaveLength(3)
    off()
  })
})
