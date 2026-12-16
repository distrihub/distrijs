import { describe, it, expect, afterEach, vi } from 'vitest'
import React from 'react'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'
import type { BackgroundEventSource, DistriClient, TaskEvent } from '@distri/core'
import { DistriProvider, useDistri } from '../DistriProvider'
import { useDistriAuth } from '../DistriAuthProvider'
import { taskEventHubFor, TaskApiProvider, useTaskLive } from '@distri/state/react'
import { DistriClient as RealClient } from '@distri/core'
import { BackgroundToolsProvider, useBackgroundCalls, type BackgroundClientTool } from '../background/BackgroundToolsProvider'
import { BackgroundCallCard, BackgroundCalls } from '../background/BackgroundCallCard'

/**
 * `<DistriProvider tools={…}>` serves background client tool calls (T6084 N5):
 * a look-up runs by itself, a tool that waits on a person is a card, and what
 * the tab holds is given back on unmount.
 */

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

interface Row {
  call_id: string
  task_id: string
  tool: string
  input: unknown
  waits_on_person?: string
}

/** A stub of the client calls the runner makes. */
function stubClient(rows: Row[]) {
  const posts: { path: string; body: any; keepalive?: boolean }[] = []
  const client = {
    fetch: vi.fn(async (path: string, init?: RequestInit) => {
      if (!init?.method || init.method === 'GET') {
        if (path.startsWith('/pending-calls')) return new Response(JSON.stringify(rows), { status: 200 })
        return new Response('{}', { status: 404 })
      }
      const body = JSON.parse(String(init.body))
      posts.push({ path, body, keepalive: init.keepalive })
      if (path.endsWith('/claim')) return new Response(JSON.stringify({ claimed: true, until: 'x' }), { status: 200 })
      if (path.endsWith('/release')) return new Response(JSON.stringify({ released: true }), { status: 200 })
      if (path.endsWith('/complete')) return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      return new Response(JSON.stringify({ claimed: true }), { status: 200 })
    }),
    answerQuestion: vi.fn(async () => {}),
    subscribeEvents: vi.fn(() => new Promise<void>(() => {})),
  }
  const completes = () => posts.filter((p) => p.path.endsWith('/complete'))
  return { client: client as unknown as DistriClient & typeof client, posts, completes }
}

function manualFeed() {
  const listeners = new Set<(ev: TaskEvent | null) => void>()
  const source: BackgroundEventSource = {
    subscribe(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
  return { source, emit: (ev: TaskEvent | null) => listeners.forEach((l) => l(ev)) }
}

describe('BackgroundToolsProvider', () => {
  it('runs a look-up by itself and shows what ran', async () => {
    const { client, posts, completes } = stubClient([{ call_id: 'c1', task_id: 't1', tool: 'lookup_customer', input: { email: 'a@x' } }])
    const handler = vi.fn(async () => ({ name: 'Priya' }))
    function Lines() {
      const { recent } = useBackgroundCalls()
      return <ul>{recent.map((r) => <li key={r.call.callId}>{`${r.call.tool} ran here: ${r.outcome}`}</li>)}</ul>
    }
    render(
      <BackgroundToolsProvider
        client={client}
        tools={[{ name: 'lookup_customer', background: true, handler }]}
        runnerOptions={{ events: manualFeed().source, pollMs: 0 }}
      >
        <Lines />
      </BackgroundToolsProvider>,
    )
    await screen.findByText('lookup_customer ran here: completed')
    expect(handler).toHaveBeenCalledTimes(1)
    expect(posts[0]).toMatchObject({ path: '/pending-calls/c1/claim', body: { lease_secs: 120 } })
    expect(completes()).toEqual([expect.objectContaining({ path: '/pending-calls/c1/complete', body: expect.objectContaining({ result: { name: 'Priya' } }) })])
  })

  it('a tool that waits on a person is a card; Approve sends the result', async () => {
    const { client, posts, completes } = stubClient([
      { call_id: 'c2', task_id: 't1', tool: 'confirm_refund', input: { summary: 'Refund €42.00 to Priya?' } },
    ])
    const handler = vi.fn()
    render(
      <BackgroundToolsProvider
        client={client}
        tools={[{ name: 'confirm_refund', background: true, waitsOnPerson: 'approval', handler }]}
        runnerOptions={{ events: manualFeed().source, pollMs: 0 }}
      >
        <BackgroundCalls />
      </BackgroundToolsProvider>,
    )
    await screen.findByText('Refund €42.00 to Priya?')
    expect(handler).not.toHaveBeenCalled()
    expect(posts.filter((p) => p.path.endsWith('/claim'))).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByText('Answered here.')
    expect(completes()).toEqual([expect.objectContaining({ path: '/pending-calls/c2/complete', body: { result: { approved: true } } })])
  })

  it("draws the tool's own card with render, and closes it when someone else answers", async () => {
    const { client, completes } = stubClient([{ call_id: 'c3', task_id: 't1', tool: 'confirm_refund', input: { amount: 42 } }])
    const feed = manualFeed()
    const tool: BackgroundClientTool = {
      name: 'confirm_refund',
      background: true,
      waitsOnPerson: 'approval',
      render: ({ input, respond, status }) => (
        <div>
          <span>{`Refund ${input.amount}? (${status})`}</span>
          <button onClick={() => void respond({ approved: false })}>Do not refund</button>
        </div>
      ),
    }
    function Cards() {
      const { cards } = useBackgroundCalls({ taskId: 't1' })
      return <>{cards.map((c) => <BackgroundCallCard key={c.call.callId} card={c} />)}</>
    }
    render(
      <BackgroundToolsProvider client={client} tools={[tool]} runnerOptions={{ events: feed.source, pollMs: 0 }}>
        <Cards />
      </BackgroundToolsProvider>,
    )
    await screen.findByText('Refund 42? (waiting)')
    act(() =>
      feed.emit({ type: 'client_tool.closed', callId: 'c3', taskId: 't1', data: { type: 'client_tool.closed', call_id: 'c3', answered_by: 'Ravi' } }),
    )
    await screen.findByText('Ravi answered.')
    expect(completes()).toEqual([])
  })

  it('gives back a held call on unmount', async () => {
    const { client, posts } = stubClient([{ call_id: 'c4', task_id: 't1', tool: 'lookup', input: {} }])
    const view = render(
      <BackgroundToolsProvider
        client={client}
        tools={[{ name: 'lookup', background: true, handler: () => new Promise(() => {}) }]}
        runnerOptions={{ events: manualFeed().source, pollMs: 0, instanceId: 'tab-1' }}
      />,
    )
    await waitFor(() => expect(posts.some((p) => p.path === '/pending-calls/c4/claim')).toBe(true))
    view.unmount()
    await waitFor(() => expect(posts.some((p) => p.path === '/pending-calls/c4/release')).toBe(true))
    expect(posts.find((p) => p.path === '/pending-calls/c4/release')!.body).toEqual({ instance_id: 'tab-1' })
  })

  it('gives back a held call when the tab closes (pagehide)', async () => {
    const { client, posts } = stubClient([{ call_id: 'c5', task_id: 't1', tool: 'lookup', input: {} }])
    render(
      <BackgroundToolsProvider
        client={client}
        tools={[{ name: 'lookup', background: true, handler: () => new Promise(() => {}) }]}
        runnerOptions={{ events: manualFeed().source, pollMs: 0 }}
      />,
    )
    await waitFor(() => expect(posts.some((p) => p.path === '/pending-calls/c5/claim')).toBe(true))
    window.dispatchEvent(new Event('pagehide'))
    await waitFor(() => expect(posts.some((p) => p.path === '/pending-calls/c5/release' && p.keepalive)).toBe(true))
  })

  it('a token refresh (auth loading again) keeps the runner: nothing aborted, released or run twice', async () => {
    const { client, posts, completes } = stubClient([{ call_id: 'c8', task_id: 't1', tool: 'lookup', input: {} }])
    let finish!: (v: string) => void
    let signal: AbortSignal | undefined
    const handler = vi.fn((_input: unknown, ctx?: { signal: AbortSignal }) => {
      signal = ctx?.signal
      return new Promise<string>((r) => (finish = r))
    })
    const tools: BackgroundClientTool[] = [{ name: 'lookup', background: true, handler }]
    const opts = { events: manualFeed().source, pollMs: 0, instanceId: 'tab-1' }
    const view = render(<BackgroundToolsProvider client={client} ready identity="ws|alice" tools={tools} runnerOptions={opts} />)
    await waitFor(() => expect(handler).toHaveBeenCalledTimes(1))

    // The embed refreshes its token: loading again (not ready, refreshing), then ready.
    view.rerender(<BackgroundToolsProvider client={client} ready={false} refreshing identity="ws|alice" tools={tools} runnerOptions={opts} />)
    await new Promise((r) => setTimeout(r, 10))
    view.rerender(<BackgroundToolsProvider client={client} ready identity="ws|alice" tools={tools} runnerOptions={opts} />)
    await new Promise((r) => setTimeout(r, 10))
    expect(signal!.aborted).toBe(false)
    expect(posts.filter((p) => p.path.endsWith('/release'))).toEqual([])

    await act(async () => finish('done'))
    await waitFor(() => expect(completes()).toHaveLength(1))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(posts.filter((p) => p.path.endsWith('/claim'))).toHaveLength(1)
  })

  it('signing out while a handler runs stops: aborted, given back, nothing sent, cards cleared', async () => {
    const { client, posts, completes } = stubClient([
      { call_id: 'c10', task_id: 't1', tool: 'lookup', input: {} },
      { call_id: 'c11', task_id: 't1', tool: 'confirm', input: { summary: 'Refund?' } },
    ])
    let finish!: (v: string) => void
    let signal: AbortSignal | undefined
    const tools: BackgroundClientTool[] = [
      {
        name: 'lookup',
        background: true,
        handler: (_i: unknown, ctx?: { signal: AbortSignal }) => {
          signal = ctx?.signal
          return new Promise<string>((r) => (finish = r))
        },
      },
      { name: 'confirm', background: true, waitsOnPerson: 'approval' },
    ]
    const opts = { events: manualFeed().source, pollMs: 0, instanceId: 'tab-1' }
    const view = render(
      <BackgroundToolsProvider client={client} ready identity="ws|alice" tools={tools} runnerOptions={opts}>
        <BackgroundCalls empty={<span>nothing waits</span>} />
      </BackgroundToolsProvider>,
    )
    await screen.findByText('Refund?')
    await waitFor(() => expect(signal).toBeDefined())

    // The host signs out: authReady false, no refresh under way.
    view.rerender(
      <BackgroundToolsProvider client={client} ready={false} identity="ws|alice" tools={tools} runnerOptions={opts}>
        <BackgroundCalls empty={<span>nothing waits</span>} />
      </BackgroundToolsProvider>,
    )
    await screen.findByText('nothing waits')
    expect(signal!.aborted).toBe(true)
    await waitFor(() => expect(posts.some((p) => p.path === '/pending-calls/c10/release')).toBe(true))
    await act(async () => finish('late'))
    await new Promise((r) => setTimeout(r, 10))
    expect(completes()).toEqual([])
  })

  it('a user switch while a handler runs stops serving the first person and starts afresh', async () => {
    const { client, posts, completes } = stubClient([{ call_id: 'c12', task_id: 't1', tool: 'lookup', input: {} }])
    const finishes: Array<(v: string) => void> = []
    const signals: AbortSignal[] = []
    const tools: BackgroundClientTool[] = [
      {
        name: 'lookup',
        background: true,
        handler: (_i: unknown, ctx?: { signal: AbortSignal }) => {
          signals.push(ctx!.signal)
          return new Promise<string>((r) => finishes.push(r))
        },
      },
    ]
    const opts = { events: manualFeed().source, pollMs: 0 }
    const view = render(<BackgroundToolsProvider client={client} ready identity="ws|alice" tools={tools} runnerOptions={opts} />)
    await waitFor(() => expect(signals).toHaveLength(1))

    view.rerender(<BackgroundToolsProvider client={client} ready identity="ws|bob" tools={tools} runnerOptions={opts} />)
    await waitFor(() => expect(posts.some((p) => p.path === '/pending-calls/c12/release')).toBe(true))
    expect(signals[0].aborted).toBe(true)
    // Alice's result never goes out.
    await act(async () => finishes[0]('alice'))
    await new Promise((r) => setTimeout(r, 10))
    expect(completes()).toEqual([])
    // Bob's runner lists and claims for Bob, with its own instance id.
    await waitFor(() => expect(signals).toHaveLength(2))
    const claims = posts.filter((p) => p.path === '/pending-calls/c12/claim')
    expect(claims).toHaveLength(2)
    expect(claims[0].body.instance_id).not.toBe(claims[1].body.instance_id)
    await act(async () => finishes[1]('bob'))
    await waitFor(() => expect(completes()).toHaveLength(1))
    expect(completes()[0].body.result).toBe('bob')
  })

  it('does not start before auth is ready', async () => {
    const { client } = stubClient([{ call_id: 'c9', task_id: 't1', tool: 'lookup', input: {} }])
    const tools: BackgroundClientTool[] = [{ name: 'lookup', background: true, handler: vi.fn() }]
    const view = render(<BackgroundToolsProvider client={client} ready={false} tools={tools} runnerOptions={{ events: manualFeed().source, pollMs: 0 }} />)
    await new Promise((r) => setTimeout(r, 20))
    expect(client.fetch).not.toHaveBeenCalled()
    view.rerender(<BackgroundToolsProvider client={client} ready tools={tools} runnerOptions={{ events: manualFeed().source, pollMs: 0 }} />)
    await waitFor(() => expect(client.fetch).toHaveBeenCalled())
  })

  it('tools without background: true are untouched (no list, no claim)', async () => {
    const { client } = stubClient([{ call_id: 'c6', task_id: 't1', tool: 'lookup', input: {} }])
    const handler = vi.fn()
    render(
      <BackgroundToolsProvider client={client} tools={[{ name: 'lookup', handler }]} runnerOptions={{ events: manualFeed().source }}>
        <BackgroundCalls empty={<span>nothing waits</span>} />
      </BackgroundToolsProvider>,
    )
    await screen.findByText('nothing waits')
    await new Promise((r) => setTimeout(r, 20))
    expect(client.fetch).not.toHaveBeenCalled()
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('DistriProvider tools', () => {
  /** A fake server for DistriProvider tests: answers the background routes, records method, path and bearer. */
  function recordingServer() {
    const seen: { req: string; auth: string; body?: any }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const req = `${init?.method ?? 'GET'} ${url.pathname}`
      seen.push({ req, auth: new Headers(init?.headers).get('authorization') ?? '', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
      if (url.pathname === '/v1/pending-calls') {
        return new Response(JSON.stringify([{ call_id: 'c30', task_id: 't', tool: 'lookup', input: {} }]), { status: 200 })
      }
      if (url.pathname.endsWith('/claim')) return new Response(JSON.stringify({ claimed: true }), { status: 200 })
      if (url.pathname.endsWith('/release')) return new Response(JSON.stringify({ released: true }), { status: 200 })
      return new Response('{}', { status: 404 })
    })
    return seen
  }

  const jwt = (sub: string) =>
    `h.${btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '')}.s`

  it('sign-out then sign-in as another person while mounted: the new runner sends the new token', async () => {
    const seen = recordingServer()
    const signals: AbortSignal[] = []
    const tools = [{ name: 'lookup', background: true, handler: (_i: unknown, ctx?: { signal: AbortSignal }) => (signals.push(ctx!.signal), new Promise(() => {})) }]
    const alice = jwt('alice')
    const bob = jwt('bob')
    const base = { baseUrl: 'http://api.test/v1', retryAttempts: 0 }
    const view = render(<DistriProvider config={{ ...base, accessToken: alice }} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(signals).toHaveLength(1))
    expect(seen.find((x) => x.req === 'POST /v1/pending-calls/c30/claim')!.auth).toBe(`Bearer ${alice}`)

    // Sign out (the host's authReady false, no token), then in as Bob.
    view.rerender(<DistriProvider config={{ ...base, authReady: false }} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(signals[0].aborted).toBe(true))
    const before = seen.length
    view.rerender(<DistriProvider config={{ ...base, accessToken: bob }} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(signals).toHaveLength(2))
    const after = seen.slice(before).filter((x) => x.req !== 'POST /v1/pending-calls/c30/release')
    expect(after.length).toBeGreaterThan(0)
    expect(after.every((x) => x.auth === `Bearer ${bob}`)).toBe(true)
  })

  it('two tokens with no subject are two people: a change restarts serving on the new token', async () => {
    const seen = recordingServer()
    const signals: AbortSignal[] = []
    const tools = [{ name: 'lookup', background: true, handler: (_i: unknown, ctx?: { signal: AbortSignal }) => (signals.push(ctx!.signal), new Promise(() => {})) }]
    const base = { baseUrl: 'http://api.test/v1', retryAttempts: 0 }
    const view = render(<DistriProvider config={{ ...base, accessToken: 'opaque-one' }} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(signals).toHaveLength(1))
    const before = seen.length
    view.rerender(<DistriProvider config={{ ...base, accessToken: 'opaque-two' }} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(signals).toHaveLength(2))
    expect(signals[0].aborted).toBe(true)
    const claims = seen.filter((x) => x.req === 'POST /v1/pending-calls/c30/claim')
    expect(claims.map((c) => c.auth)).toEqual(['Bearer opaque-one', 'Bearer opaque-two'])
    expect(claims[0].body.instance_id).not.toBe(claims[1].body.instance_id)
    // The client already sends as the new token: the old instance's claim is not given back
    // under it (the coordinator's S1); its lease runs out instead.
    const oldInstance = claims[0].body.instance_id
    expect(seen.slice(before).filter((x) => x.req.endsWith('/release') && x.body?.instance_id === oldInstance)).toEqual([])
  })

  it("a person switch with a task hook mounted: the previous person's waiting call never shows", async () => {
    // Each /v1/events open is a stream the test writes to, with the bearer it signed in with.
    const streams: { auth: string; write: (text: string) => void }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (url.pathname === '/v1/events') {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
        init?.signal?.addEventListener('abort', () => {
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
        streams.push({ auth, write: (text) => controller.enqueue(new TextEncoder().encode(text)) })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.pathname === '/v1/pending-calls') return new Response('[]', { status: 200 })
      return new Response('{}', { status: 404 })
    })
    const sse = (callId: string, secret: string) =>
      `event: client_tool.waiting\ndata: ${JSON.stringify({ type: 'client_tool.waiting', task_id: 't', call_id: callId, tool: 'approve', input: { secret }, waits_on_person: 'approval', at: 1 })}\n\n`
    // A listener that holds the shared stream across the switch (a task hook under the
    // host's own TaskApiProvider, or any hook that does not remount).
    let held: (() => void) | undefined
    function TaskHook() {
      const { client } = useDistri()
      React.useEffect(() => {
        if (client && !held) held = taskEventHubFor(client).subscribe(() => {})
      }, [client])
      return null
    }
    function Cards() {
      const { cards } = useBackgroundCalls()
      return <ul>{cards.map((c) => <li key={c.call.callId}>card {c.call.callId} {JSON.stringify(c.call.input)}</li>)}</ul>
    }
    const tools = [{ name: 'approve', background: true, waitsOnPerson: 'approval' as const }]
    const alice = jwt('alice')
    const bob = jwt('bob')
    const base = { baseUrl: 'http://api.test/v1', retryAttempts: 0 }
    const app = (token: string) => (
      <DistriProvider config={{ ...base, accessToken: token }} tools={tools}>
        <TaskHook />
        <Cards />
      </DistriProvider>
    )
    const view = render(app(alice))
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(streams[0].auth).toBe(`Bearer ${alice}`)
    await act(async () => streams[0].write(sse('a1', 'alice-1')))
    await waitFor(() => expect(screen.queryByText(/card a1/)).not.toBeNull())

    view.rerender(app(bob))
    await waitFor(() => expect(streams.some((x) => x.auth === `Bearer ${bob}`)).toBe(true))
    expect(screen.queryByText(/card a1/)).toBeNull() // Alice's cards cleared
    // Alice's stream, if anything still reads it, brings another of her calls.
    await act(async () => {
      try {
        streams[0].write(sse('a2', 'alice-2'))
      } catch {
        // closed: nothing comes through
      }
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(screen.queryByText(/alice/)).toBeNull()
    // Bob's own stream works.
    const bobs = streams.filter((x) => x.auth === `Bearer ${bob}`)
    await act(async () => bobs[bobs.length - 1].write(sse('b1', 'bob-1')))
    await waitFor(() => expect(screen.queryByText(/card b1/)).not.toBeNull())
    expect(screen.queryByText(/alice/)).toBeNull()
    held?.()
  })

  it("a task hook across a person switch: no event of the first person reaches it, and it refetches under the new token", async () => {
    const streams: { auth: string; write: (text: string) => void }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (url.pathname === '/v1/events') {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
        init?.signal?.addEventListener('abort', () => {
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
        streams.push({ auth, write: (text) => controller.enqueue(new TextEncoder().encode(text)) })
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response('{}', { status: 404 })
    })
    const sse = (taskId: string) =>
      `event: task.updated\ndata: ${JSON.stringify({ type: 'task.updated', task_id: taskId, at: 1 })}\n\n`
    const alice = jwt('alice')
    const bob = jwt('bob')
    const client = new RealClient({ baseUrl: 'http://api.test/v1', accessToken: alice, retryAttempts: 0 })
    const reached: string[] = []
    const refetches: string[] = []
    function Hook() {
      useTaskLive(() => refetches.push(client.getTokens().accessToken === bob ? 'bob' : 'alice'), {
        debounceMs: 0,
        filter: (ev) => (reached.push(ev.taskId ?? '?'), true),
      })
      return null
    }
    render(<TaskApiProvider api={client}><Hook /></TaskApiProvider>)
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => streams[0].write(sse('alice-task-1')))
    await waitFor(() => expect(reached).toEqual(['alice-task-1']))

    client.setTokens({ accessToken: bob }) // a switch in place, the hook stays mounted
    await act(async () => {
      streams[0].write(sse('alice-task-2'))
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(reached).toEqual(['alice-task-1'])
    await waitFor(() => expect(streams.map((x) => x.auth)).toEqual([`Bearer ${alice}`, `Bearer ${bob}`]))
    await waitFor(() => expect(refetches).toContain('bob'))
    await act(async () => streams[1].write(sse('bob-task-1')))
    await waitFor(() => expect(reached).toEqual(['alice-task-1', 'bob-task-1']))
  })

  for (const how of ['authReady false', 'the token removed'] as const) {
    it(`sign-out (${how}) with useTaskLive mounted: the stream closes, no further events arrive; a sign-in opens it again`, async () => {
      const streams: { auth: string; write: (text: string) => void; closed: boolean }[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const auth = new Headers(init?.headers).get('authorization') ?? ''
        if (url.pathname === '/v1/events') {
          let controller!: ReadableStreamDefaultController<Uint8Array>
          const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
          const stream = { auth, closed: false, write: (text: string) => controller.enqueue(new TextEncoder().encode(text)) }
          init?.signal?.addEventListener('abort', () => {
            stream.closed = true
            try {
              controller.close()
            } catch {
              // already closed
            }
          })
          streams.push(stream)
          return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
        if (url.pathname === '/v1/pending-calls') return new Response('[]', { status: 200 })
        return new Response('{}', { status: 404 })
      })
      const sse = (taskId: string) => `event: task.updated\ndata: ${JSON.stringify({ type: 'task.updated', task_id: taskId, at: 1 })}\n\n`
      const reached: string[] = []
      function Hook() {
        useTaskLive(() => {}, { debounceMs: 0, filter: (ev) => (reached.push(ev.taskId ?? '?'), true) })
        return null
      }
      const alice = jwt('alice')
      const bob = jwt('bob')
      const base = { baseUrl: 'http://api.test/v1', retryAttempts: 0 }
      const app = (config: Record<string, unknown>) => (
        <DistriProvider config={{ ...base, ...config }}>
          <Hook />
        </DistriProvider>
      )
      const view = render(app({ accessToken: alice }))
      await waitFor(() => expect(streams.length).toBeGreaterThan(0))
      const aliceStream = streams[streams.length - 1]
      await act(async () => aliceStream.write(sse('alice-1')))
      await waitFor(() => expect(reached).toContain('alice-1'))

      view.rerender(app(how === 'authReady false' ? { accessToken: alice, authReady: false } : {}))
      await waitFor(() => expect(streams.every((x) => x.closed)).toBe(true))
      const opened = streams.length
      await act(async () => {
        try {
          aliceStream.write(sse('alice-2'))
        } catch {
          // closed
        }
        await new Promise((r) => setTimeout(r, 30))
      })
      expect(reached).not.toContain('alice-2')
      expect(streams.length).toBe(opened) // nothing reopened while signed out

      view.rerender(app({ accessToken: bob }))
      await waitFor(() => expect(streams.some((x) => !x.closed && x.auth === `Bearer ${bob}`)).toBe(true))
    })
  }

  for (const variant of ["the client's token", "the client's and the provider's token"] as const) {
    it(`a clientId embed refreshing its token (${variant} briefly null) keeps useTaskLive's stream open`, async () => {
      const streams: { auth: string; write: (text: string) => void; closed: boolean }[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const auth = new Headers(init?.headers).get('authorization') ?? ''
        if (url.pathname === '/v1/events') {
          let controller!: ReadableStreamDefaultController<Uint8Array>
          const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
          const stream = { auth, closed: false, write: (text: string) => controller.enqueue(new TextEncoder().encode(text)) }
          init?.signal?.addEventListener('abort', () => {
            stream.closed = true
            try {
              controller.close()
            } catch {
              // already closed
            }
          })
          streams.push(stream)
          return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response('{}', { status: 404 })
      })
      const sse = (taskId: string) => `event: task.updated\ndata: ${JSON.stringify({ type: 'task.updated', task_id: taskId, at: 1 })}\n\n`
      const realNow = Date.now()
      const embedToken = (n: string, expMs: number) =>
        `h.${btoa(JSON.stringify({ sub: 'minter', end_user_provider: 'api', end_user_external_id: 'teacher-1', n, exp: Math.floor(expMs / 1000) })).replace(/=+$/, '')}.s`
      const first = embedToken('1', realNow + 3_600_000)
      const second = embedToken('2', realNow + 36_000_000)
      const reached: string[] = []
      const driver: { auth?: ReturnType<typeof useDistriAuth>; client?: ReturnType<typeof useDistri>['client'] } = {}
      function Driver() {
        driver.auth = useDistriAuth()
        driver.client = useDistri().client
        return null
      }
      function Hook() {
        useTaskLive(() => {}, { debounceMs: 0, filter: (ev) => (reached.push(ev.taskId ?? '?'), true) })
        return null
      }
      /** What the embed's provisioner does when it has a token (AuthLoading). */
      const provision = (token: string) =>
        act(async () => {
          driver.auth!.setToken(token)
          driver.auth!.setStatus('authenticated')
          driver.auth!.resolveAuth(token)
        })
      render(
        <DistriProvider config={{ baseUrl: 'http://api.test/v1', clientId: 'app_1', retryAttempts: 0 }}>
          <Driver />
          <Hook />
        </DistriProvider>,
      )
      await waitFor(() => expect(driver.auth?.status).toBe('loading')) // the stream asked for a token
      await provision(first)
      await waitFor(() => expect(streams.some((x) => x.auth === `Bearer ${first}`)).toBe(true))
      const live = streams.find((x) => x.auth === `Bearer ${first}`)!
      await act(async () => live.write(sse('before')))
      await waitFor(() => expect(reached).toContain('before'))
      const opened = streams.length

      // An hour later the token is expiring: the next request starts the embed's refresh.
      vi.spyOn(Date, 'now').mockImplementation(() => realNow + 3_590_000)
      void driver.client!.fetch('/ping').catch(() => {})
      await waitFor(() => expect(driver.auth?.status).toBe('loading'))
      expect(driver.client!.getTokens().accessToken).toBeUndefined() // the client cleared it
      if (variant === "the client's and the provider's token") await act(async () => driver.auth!.setToken(null))
      await act(async () => {
        live.write(sse('during'))
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(reached).toContain('during')
      expect(live.closed).toBe(false)

      await provision(second)
      await act(async () => {
        live.write(sse('after'))
        await new Promise((r) => setTimeout(r, 20))
      })
      expect(reached).toEqual(expect.arrayContaining(['before', 'during', 'after']))
      expect(live.closed).toBe(false) // the same stream all along: never closed or reopened
      expect(streams.length).toBe(opened)
      expect(driver.client!.getTokens().accessToken).toBe(second)
    })
  }

  /** A fake /v1/events server: each open is a stream the test writes to, with the bearer it signed in with. */
  function eventStreams() {
    const streams: { auth: string; write: (text: string) => void; closed: boolean }[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (url.pathname === '/v1/events') {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
        const stream = { auth, closed: false, write: (text: string) => controller.enqueue(new TextEncoder().encode(text)) }
        init?.signal?.addEventListener('abort', () => {
          stream.closed = true
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
        streams.push(stream)
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (url.pathname === '/v1/pending-calls') return new Response('[]', { status: 200 })
      return new Response('{}', { status: 404 })
    })
    return streams
  }
  const taskEvent = (taskId: string) => `event: task.updated\ndata: ${JSON.stringify({ type: 'task.updated', task_id: taskId, at: 1 })}\n\n`
  /** A write that may land on a closed stream (then nothing comes through). */
  const tryWrite = async (stream: { write: (t: string) => void }, text: string) =>
    act(async () => {
      try {
        stream.write(text)
      } catch {
        // closed
      }
      await new Promise((r) => setTimeout(r, 20))
    })

  it('sign-out, then the same person signs in again, with useTaskLive mounted: a new stream as them, events again', async () => {
    const streams = eventStreams()
    const reached: string[] = []
    function Hook() {
      useTaskLive(() => {}, { debounceMs: 0, filter: (ev) => (reached.push(ev.taskId ?? '?'), true) })
      return null
    }
    const alice = jwt('alice')
    const base = { baseUrl: 'http://api.test/v1', retryAttempts: 0 }
    const app = (config: Record<string, unknown>) => (
      <DistriProvider config={{ ...base, ...config }}>
        <Hook />
      </DistriProvider>
    )
    const view = render(app({ accessToken: alice }))
    await waitFor(() => expect(streams.some((x) => !x.closed)).toBe(true))
    const first = streams.find((x) => !x.closed)!
    view.rerender(app({ accessToken: alice, authReady: false }))
    await waitFor(() => expect(first.closed).toBe(true))
    await tryWrite(first, taskEvent('while-out'))
    view.rerender(app({ accessToken: alice }))
    await waitFor(() => expect(streams.some((x) => x !== first && !x.closed && x.auth === `Bearer ${alice}`)).toBe(true))
    const again = streams.find((x) => x !== first && !x.closed)!
    await act(async () => again.write(taskEvent('back')))
    await waitFor(() => expect(reached).toContain('back'))
    expect(reached).not.toContain('while-out')
  })

  it('an app that mounts with no token opens the stream at once on its first token (no 30 s wait)', async () => {
    const streams = eventStreams()
    const reached: string[] = []
    function Hook() {
      useTaskLive(() => {}, { debounceMs: 0, filter: (ev) => (reached.push(ev.taskId ?? '?'), true) })
      return null
    }
    const alice = jwt('alice')
    const base = { baseUrl: 'http://api.test/v1', retryAttempts: 0 }
    const app = (config: Record<string, unknown>) => (
      <DistriProvider config={{ ...base, ...config }}>
        <Hook />
      </DistriProvider>
    )
    const view = render(app({ accessToken: undefined }))
    await act(async () => new Promise((r) => setTimeout(r, 30))) // its first open fails: no token
    expect(streams).toHaveLength(0)
    view.rerender(app({ accessToken: alice }))
    await waitFor(() => expect(streams.some((x) => !x.closed && x.auth === `Bearer ${alice}`)).toBe(true), { timeout: 1000 })
    await act(async () => streams[streams.length - 1].write(taskEvent('first')))
    await waitFor(() => expect(reached).toContain('first'))
  })

  it("a clientId embed whose token goes A, then none, then B (another end user): the stream reopens as B; A's events stop", async () => {
    const streams = eventStreams()
    const realNow = Date.now()
    const endUser = (id: string, expMs: number) =>
      `h.${btoa(JSON.stringify({ sub: 'minter', end_user_provider: 'api', end_user_external_id: id, exp: Math.floor(expMs / 1000) })).replace(/=+$/, '')}.s`
    const a = endUser('teacher-1', realNow + 3_600_000)
    const b = endUser('teacher-2', realNow + 36_000_000)
    const reached: string[] = []
    const driver: { auth?: ReturnType<typeof useDistriAuth>; client?: ReturnType<typeof useDistri>['client'] } = {}
    function Driver() {
      driver.auth = useDistriAuth()
      driver.client = useDistri().client
      return null
    }
    function Hook() {
      useTaskLive(() => {}, { debounceMs: 0, filter: (ev) => (reached.push(ev.taskId ?? '?'), true) })
      return null
    }
    const provision = (token: string) =>
      act(async () => {
        driver.auth!.setToken(token)
        driver.auth!.setStatus('authenticated')
        driver.auth!.resolveAuth(token)
      })
    render(
      <DistriProvider config={{ baseUrl: 'http://api.test/v1', clientId: 'app_1', retryAttempts: 0 }}>
        <Driver />
        <Hook />
      </DistriProvider>,
    )
    await waitFor(() => expect(driver.auth?.status).toBe('loading'))
    await provision(a)
    await waitFor(() => expect(streams.some((x) => !x.closed && x.auth === `Bearer ${a}`)).toBe(true))
    const aStream = streams.find((x) => x.auth === `Bearer ${a}`)!
    await act(async () => aStream.write(taskEvent('a-1')))
    await waitFor(() => expect(reached).toContain('a-1'))

    vi.spyOn(Date, 'now').mockImplementation(() => realNow + 3_590_000)
    void driver.client!.fetch('/ping').catch(() => {})
    await waitFor(() => expect(driver.auth?.status).toBe('loading'))
    await act(async () => driver.auth!.setToken(null)) // none, for a moment
    await provision(b) // another end user of the same embed
    await waitFor(() => expect(aStream.closed).toBe(true))
    await waitFor(() => expect(streams.some((x) => !x.closed && x.auth === `Bearer ${b}`)).toBe(true))
    await tryWrite(aStream, taskEvent('a-2'))
    const bStream = streams.find((x) => !x.closed && x.auth === `Bearer ${b}`)!
    await act(async () => bStream.write(taskEvent('b-1')))
    await waitFor(() => expect(reached).toContain('b-1'))
    expect(reached).not.toContain('a-2')
  })

  it('stops when the host sets authReady false while a handler runs', async () => {
    const seen: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      seen.push(`${init?.method ?? 'GET'} ${url.pathname}`)
      if (url.pathname === '/v1/pending-calls') {
        return new Response(JSON.stringify([{ call_id: 'c20', task_id: 't', tool: 'lookup', input: {} }]), { status: 200 })
      }
      if (url.pathname.endsWith('/claim')) return new Response(JSON.stringify({ claimed: true }), { status: 200 })
      if (url.pathname.endsWith('/release')) return new Response(JSON.stringify({ released: true }), { status: 200 })
      return new Response('{}', { status: 404 })
    })
    let signal: AbortSignal | undefined
    const tools = [{ name: 'lookup', background: true, handler: (_i: unknown, ctx?: { signal: AbortSignal }) => ((signal = ctx?.signal), new Promise(() => {})) }]
    const config = { baseUrl: 'http://api.test/v1', headers: { Authorization: 'Bearer t' }, retryAttempts: 0 }
    const view = render(<DistriProvider config={config} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(signal).toBeDefined())
    view.rerender(<DistriProvider config={{ ...config, authReady: false }} tools={tools}><span>app</span></DistriProvider>)
    await waitFor(() => expect(seen).toContain('POST /v1/pending-calls/c20/release'))
    expect(signal!.aborted).toBe(true)
  })

  it('serves the background tools it is given', async () => {
    const seen: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      seen.push(`${method} ${url.pathname}${url.search}`)
      if (url.pathname === '/v1/pending-calls') {
        return new Response(JSON.stringify([{ call_id: 'c7', task_id: 't7', tool: 'lookup', input: { q: 'x' } }]), { status: 200 })
      }
      if (url.pathname.endsWith('/claim')) return new Response(JSON.stringify({ claimed: true }), { status: 200 })
      if (url.pathname === '/v1/pending-calls/c7/complete') return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
      // The live stream is not up: the hooks poll.
      return new Response('{}', { status: 404 })
    })
    const handler = vi.fn(async () => 'found')
    render(
      <DistriProvider
        config={{ baseUrl: 'http://api.test/v1', headers: { Authorization: 'Bearer t' }, retryAttempts: 0 }}
        tools={[{ name: 'lookup', background: true, handler }, { name: 'chat_tool', handler: vi.fn() }]}
      >
        <span>app</span>
      </DistriProvider>,
    )
    await waitFor(() => expect(seen).toContain('POST /v1/pending-calls/c7/complete'))
    expect(handler).toHaveBeenCalledWith({ q: 'x' }, expect.anything())
    expect(seen.find((s) => s.startsWith('GET /v1/pending-calls'))).toContain('tools=lookup&')
  })
})
