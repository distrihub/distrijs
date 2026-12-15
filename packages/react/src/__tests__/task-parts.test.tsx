import { describe, it, expect, afterEach, vi } from 'vitest'
import React from 'react'
import { render, renderHook, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react'
import { ToolCallClosedError, type TaskEvent } from '@distri/core'
import { TaskApiProvider } from '@distri/state/react'
import { createMockTaskApi, type MockTaskApi } from '@distri/state/react'
import { useCreateTasks, useQuestions, useTask, useTaskCounts, useTasks } from '@distri/state/react'
import { TaskEventHub } from '@distri/state/react'
import { TaskList } from '../components/tasks/TaskList'
import { TaskPage } from '../components/tasks/TaskPage'
import { StartSeveral } from '../components/tasks/StartSeveral'
import { AskCard } from '../components/tasks/AskCard'
import { AgentList } from '../components/tasks/AgentList'
import { demoAsk, demoKinds, demoQuestionTask, demoTasks, demoUnitChildren } from '../components/tasks/demoData'

afterEach(() => cleanup())

function setup(opts: Parameters<typeof createMockTaskApi>[0] = {}) {
  const api = createMockTaskApi({ tasks: demoTasks, children: { 'task-41': demoUnitChildren }, kinds: demoKinds, ask: demoAsk, simulate: false, ...opts })
  const wrapper = ({ children }: { children: React.ReactNode }) => <TaskApiProvider api={api}>{children}</TaskApiProvider>
  return { api, wrapper }
}

describe('task hooks', () => {
  it('useTasks lists top-level tasks and follows live changes', async () => {
    const { api, wrapper } = setup()
    const { result } = renderHook(() => useTasks(), { wrapper })
    await waitFor(() => expect(result.current.tasks).toHaveLength(demoTasks.length))
    expect(result.current.tasks.every((t) => !t.parentTaskId)).toBe(true)
    // needs_input sorts first
    expect(result.current.tasks[0].id).toBe('task-44')

    act(() => api.mock.update('task-46', { state: 'working', step: 'Reading results' }))
    await waitFor(() => expect(result.current.tasks.find((t) => t.id === 'task-46')?.step).toBe('Reading results'))
  })

  it('useTasks filters by kind and label on the server', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useTasks({ kind: 'write_report' }), { wrapper })
    await waitFor(() => expect(result.current.tasks.map((t) => t.id)).toEqual(['task-43']))
  })

  it('an answer refused as closed (409) refetches the task and rethrows', async () => {
    const { api, wrapper } = setup()
    const { result } = renderHook(() => useTask('task-44'), { wrapper })
    await waitFor(() => expect(result.current.task?.question?.callId).toBe('call-44'), { timeout: 5000 })
    const getDetail = vi.spyOn(api, 'getTaskDetail')
    vi.spyOn(api, 'answerQuestion').mockRejectedValueOnce(new ToolCallClosedError('call-44', 'conflict'))
    await act(async () => {
      await expect(result.current.answer('call-44', { choice: 'x' })).rejects.toBeInstanceOf(ToolCallClosedError)
    })
    await waitFor(() => expect(getDetail).toHaveBeenCalled(), { timeout: 5000 })

    const q = renderHook(() => useQuestions(), { wrapper })
    await waitFor(() => expect(q.result.current.questions.length).toBeGreaterThan(0), { timeout: 5000 })
    const list = vi.spyOn(api, 'listQuestions')
    vi.spyOn(api, 'answerQuestion').mockRejectedValueOnce(new ToolCallClosedError('call-44', 'expired'))
    await act(async () => {
      await expect(q.result.current.answer('call-44', { choice: 'x' })).rejects.toBeInstanceOf(ToolCallClosedError)
    })
    await waitFor(() => expect(list).toHaveBeenCalled(), { timeout: 5000 })
  })

  it('useTask carries the children and answers the question', async () => {
    const { api, wrapper } = setup()
    const { result } = renderHook(() => useTask('task-44'), { wrapper })
    await waitFor(() => expect(result.current.task?.question?.callId).toBe('call-44'))
    await act(() => result.current.answer('call-44', { choice: 'Debate ladder' }))
    expect(api.mock.answers).toEqual([{ callId: 'call-44', answer: { choice: 'Debate ladder' } }])
    await waitFor(() => expect(result.current.task?.state).toBe('working'))
    expect(result.current.task?.question).toBeNull()

    const unit = renderHook(() => useTask('task-41'), { wrapper })
    await waitFor(() => expect(unit.result.current.task?.childTasks).toHaveLength(3))
    expect(unit.result.current.task?.children).toEqual({ total: 3, done: 2, failed: 0, needsInput: 0 })
  })

  it('useQuestions drops an answered question at once', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => useQuestions(), { wrapper })
    await waitFor(() => expect(result.current.questions).toHaveLength(1))
    await act(() => result.current.answer('call-44', { text: 'Use a relay' }))
    expect(result.current.questions).toHaveLength(0)
  })

  it('useCreateTasks starts a batch; useTaskCounts follows', async () => {
    const { wrapper } = setup()
    const { result } = renderHook(() => ({ create: useCreateTasks(), counts: useTaskCounts() }), { wrapper })
    await waitFor(() => expect(result.current.counts.counts.queued).toBe(1))
    await act(async () => {
      await result.current.create.createTasks([
        { kind: 'create_lessons', inputs: { topic: 'A', class: '1A' } },
        { kind: 'create_lessons', inputs: { topic: 'B', class: '1A' } },
      ])
    })
    expect(result.current.create.created.map((t) => t.title)).toEqual(['A', 'B'])
    expect(result.current.create.created[0].tags).toContain('class:1A')
    await waitFor(() => expect(result.current.counts.counts.queued).toBe(3))
  })

  it('a bad line starts nothing (all or none)', async () => {
    const { api, wrapper } = setup()
    const { result } = renderHook(() => useCreateTasks(), { wrapper })
    await act(async () => {
      await expect(result.current.createTasks([{ kind: 'create_lessons', inputs: {} }, { kind: 'nope', inputs: {} }])).rejects.toThrow(/Line 2/)
    })
    expect(api.mock.all()).toHaveLength(demoTasks.length + demoUnitChildren.length)
    expect(result.current.error?.message).toMatch(/Line 2/)
  })
})

describe('review fixes', () => {
  it('useTasks loads when enabled turns on', async () => {
    const { wrapper } = setup()
    const { result, rerender } = renderHook(({ on }) => useTasks({}, { enabled: on }), { wrapper, initialProps: { on: false } })
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.tasks).toHaveLength(0)
    rerender({ on: true })
    await waitFor(() => expect(result.current.tasks.length).toBeGreaterThan(0))
  })

  it('useTask drops the old task when the id changes', async () => {
    const { wrapper } = setup()
    const { result, rerender } = renderHook(({ id }) => useTask(id), { wrapper, initialProps: { id: 'task-44' as string | null } })
    await waitFor(() => expect(result.current.task?.id).toBe('task-44'))
    rerender({ id: null })
    expect(result.current.task).toBeNull()
    await new Promise((r) => setTimeout(r, 50))
    expect(result.current.task).toBeNull()
  })

  it('a second question on the same row is not shown as answered', async () => {
    const { api, wrapper } = setup()
    render(<TaskList initialShow="all" kinds={demoKinds} />, { wrapper })
    fireEvent.click(await screen.findByRole('button', { name: 'Spot the flaw' }))
    await waitFor(() => expect(api.mock.answers).toHaveLength(1))
    act(() => { api.mock.ask('task-44', { kind: 'ask_user', question: 'And the ending?', choices: ['Quiz', 'Exit ticket'] }) })
    await screen.findByRole('button', { name: 'Exit ticket' })
  })

  it('AskCard shows a 409 as answered elsewhere', async () => {
    const { wrapper } = setup()
    render(<AskCard question={{ callId: 'gone', taskId: 't', kind: 'ask_user', question: 'Q?', choices: ['A'], askedAt: new Date().toISOString() }} />, { wrapper })
    fireEvent.click(screen.getByRole('button', { name: 'A' }))
    await screen.findByText('Already answered elsewhere.')
  })
})

describe('started by', () => {
  it('Mine · All mine filters by startedBy and rows say who for', async () => {
    const { wrapper } = setup({ me: { kind: 'member', id: 'm-jun', label: 'jun@heyzippy.io' } })
    render(<TaskList initialShow="all" showStartedBy kinds={demoKinds} />, { wrapper })
    await screen.findByText('Counter-arguments · Sec 1 English')
    expect(screen.getAllByText('· for Ms Tan · end user').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Mine' }))
    await waitFor(() => expect(screen.queryByText('Counter-arguments · Sec 1 English')).toBeNull())
    expect(screen.getByText('How did 1A do on comprehension this term?')).toBeTruthy()
  })

  it('hides All activity when the host fixes query.startedOnly', async () => {
    const { wrapper } = setup()
    render(<TaskList initialShow="all" kinds={demoKinds} query={{ startedOnly: false }} />, { wrapper })
    await screen.findByText('Counter-arguments · Sec 1 English')
    expect(screen.queryByLabelText('All activity')).toBeNull()
  })

  it('the failed count keeps its colour with no host theme', async () => {
    const { wrapper } = setup()
    render(<TaskList initialShow="all" kinds={demoKinds} />, { wrapper })
    const failed = await screen.findByText(/· 1 failed/)
    expect(failed.className).toContain('hsl(var(--destructive,0_84%_60%))')
  })

  it('labels the wider choice All mine (never Everyone), with a tooltip', async () => {
    const { wrapper } = setup()
    render(<TaskList initialShow="all" showStartedBy kinds={demoKinds} />, { wrapper })
    await screen.findByText('Counter-arguments · Sec 1 English')
    expect(screen.queryByText('Everyone')).toBeNull()
    const allMine = screen.getByRole('button', { name: 'All mine' })
    expect(allMine.getAttribute('aria-pressed')).toBe('true')
    expect(allMine.getAttribute('title')).toMatch(/end users/)
    expect(screen.getByRole('button', { name: 'Mine' }).getAttribute('title')).toBe('Tasks you started')
  })

  it('the selected segment has a background even with no host theme (fallback colours)', async () => {
    const { wrapper } = setup()
    render(<TaskList initialShow="all" kinds={demoKinds} />, { wrapper })
    await screen.findByText('Counter-arguments · Sec 1 English')
    const all = screen.getByRole('button', { name: 'All' })
    expect(all.getAttribute('aria-pressed')).toBe('true')
    // With --background unset, the fallback (distri's light theme) applies.
    expect(all.className).toContain('hsl(var(--background,0_0%_100%))')
    expect(all.parentElement?.className).toContain('hsl(var(--muted,210_40%_96%))')
    expect(screen.getByRole('button', { name: 'Open' }).className).not.toContain('--background')
  })

  it('the counts line follows Mine · All mine and shows failed tasks', async () => {
    const { wrapper } = setup({ me: { kind: 'member', id: 'm-jun', label: 'jun@heyzippy.io' } })
    const { container } = render(<TaskList initialShow="all" showStartedBy kinds={demoKinds} />, { wrapper })
    const line = () => container.querySelector('[aria-live="polite"]')?.textContent ?? ''
    // All mine: Ms Tan's working, needs-an-answer, done and failed tasks, Jun's queued one.
    await waitFor(() => expect(line()).toContain('1 working · 1 queued'), { timeout: 5000 })
    expect(line()).toContain('1 failed')
    fireEvent.click(screen.getByRole('button', { name: 'Mine' }))
    await waitFor(() => expect(line()).toContain('0 working · 1 queued'), { timeout: 5000 })
    expect(line()).toContain('0 need an answer')
    expect(line()).not.toContain('failed')
  })

  it('useTaskCounts({ startedBy }) counts only that starter\'s tasks', async () => {
    const { wrapper } = setup({ me: { kind: 'member', id: 'm-jun', label: 'jun@heyzippy.io' } })
    const { result } = renderHook(() => ({ me: useTaskCounts({ startedBy: 'me' }), tan: useTaskCounts({ startedBy: 'eu-ms-tan' }) }), { wrapper })
    await waitFor(() => expect(result.current.me.counts.queued).toBe(1), { timeout: 5000 })
    expect(result.current.me.counts.working).toBe(0)
    await waitFor(() => expect(result.current.tan.loading).toBe(false), { timeout: 5000 })
    expect(result.current.tan.counts.queued).toBe(0)
    expect(result.current.tan.counts.working).toBe(1)
  })
})

describe('started only', () => {
  it('TaskList lists started tasks by default; All activity shows the rest', async () => {
    const { api, wrapper } = setup()
    act(() => api.mock.update('task-46', { startedBy: null, kind: null }))
    render(<TaskList initialShow="all" kinds={demoKinds} />, { wrapper })
    await screen.findByText('Counter-arguments · Sec 1 English')
    expect(screen.queryByText('How did 1A do on comprehension this term?')).toBeNull()
    fireEvent.click(screen.getByLabelText('All activity'))
    await screen.findByText('How did 1A do on comprehension this term?')
  })

  it('useTaskCounts({ startedOnly }) counts only started tasks', async () => {
    const { api, wrapper } = setup()
    act(() => api.mock.update('task-46', { startedBy: null, kind: null }))
    const { result } = renderHook(() => ({ all: useTaskCounts(), started: useTaskCounts({ startedOnly: true }) }), { wrapper })
    await waitFor(() => expect(result.current.all.counts.queued).toBe(1))
    await waitFor(() => expect(result.current.started.loading).toBe(false))
    expect(result.current.started.counts.queued).toBe(0)
  })
})

describe('cancel and try again', () => {
  it('useTask.cancel stops the task and the ones under it', async () => {
    const { api, wrapper } = setup()
    const { result } = renderHook(() => useTask('task-41'), { wrapper })
    await waitFor(() => expect(result.current.task?.childTasks).toHaveLength(3))
    await act(() => result.current.cancel())
    expect(result.current.task?.state).toBe('canceled')
    expect(api.mock.all().find((t) => t.id === 'task-41-3')?.state).toBe('canceled')
    expect(api.mock.all().find((t) => t.id === 'task-41-1')?.state).toBe('done')
  })

  it('TaskPage starts a failed task again with its inputs', async () => {
    const { api, wrapper } = setup()
    const onRetried = vi.fn()
    const [first] = await api.createTasks([{ kind: 'create_lessons', inputs: { topic: 'Endings', class: '1A' } }])
    act(() => api.mock.update(first.id, { state: 'failed', error: 'boom' }))
    render(<TaskPage taskId={first.id} kinds={demoKinds} onRetried={onRetried} />, { wrapper })
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(onRetried).toHaveBeenCalledTimes(1))
    expect(onRetried.mock.calls[0][0]).toMatchObject({ title: 'Endings', kind: 'create_lessons' })
  })
})

describe('TaskEventHub', () => {
  it('polls while the stream cannot open, and goes live when it does', async () => {
    vi.useFakeTimers()
    try {
      let fail = true
      let push: ((e: TaskEvent) => void) | undefined
      const api = {
        subscribeEvents: vi.fn((onEvent: (e: TaskEvent) => void, opts?: { onOpen?: () => void }) => {
          if (fail) return Promise.reject(new Error('down'))
          push = onEvent
          opts?.onOpen?.()
          return new Promise<void>(() => undefined)
        }),
      } as unknown as MockTaskApi
      const hub = new TaskEventHub(api, { pollMs: 1000, retryMs: 5000 })
      const seen: Array<TaskEvent | null> = []
      const off = hub.subscribe((e) => seen.push(e))
      await vi.advanceTimersByTimeAsync(0)
      expect(hub.mode).toBe('polling')
      await vi.advanceTimersByTimeAsync(2100)
      expect(seen.filter((e) => e === null).length).toBe(2)
      fail = false
      await vi.advanceTimersByTimeAsync(3000) // the retry opens the stream
      expect(hub.mode).toBe('live') // open, even before any event
      push?.({ type: 'task.changed', taskId: 't' })
      const ticks = seen.length
      await vi.advanceTimersByTimeAsync(3000)
      expect(seen.length).toBe(ticks) // no more polling
      off()
    } finally {
      vi.useRealTimers()
    }
  })

  /** A fake stream API: each call opens at once and stays open until `end(i)`. */
  function streamApi() {
    const calls: Array<{ opts: { lastEventId?: string }; push: (e: TaskEvent) => void; end: () => void }> = []
    const api = {
      subscribeEvents: vi.fn((onEvent: (e: TaskEvent) => void, opts: { lastEventId?: string; onOpen?: () => void }) => {
        let end = () => undefined as void
        const done = new Promise<void>((resolve) => { end = resolve })
        calls.push({ opts: { lastEventId: opts.lastEventId }, push: onEvent, end })
        opts.onOpen?.()
        return done
      }),
    } as unknown as MockTaskApi
    return { api, calls }
  }

  it('two streams that end at once wait 1 s, then 2 s', async () => {
    vi.useFakeTimers()
    try {
      const { api, calls } = streamApi()
      const hub = new TaskEventHub(api, { pollMs: 1000, retryMs: 30_000 })
      const off = hub.subscribe(() => undefined)
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toHaveLength(1)
      calls[0].end()
      await vi.advanceTimersByTimeAsync(999)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(2)
      calls[1].end()
      await vi.advanceTimersByTimeAsync(1999)
      expect(calls).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(3)
      off()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a stream open over 30 s that ends cleanly reopens after 1 s, resuming from its cursor', async () => {
    vi.useFakeTimers()
    try {
      const { api, calls } = streamApi()
      const hub = new TaskEventHub(api, { pollMs: 1000, retryMs: 30_000 })
      const off = hub.subscribe(() => undefined)
      await vi.advanceTimersByTimeAsync(0)
      // A cursor, then two quick closes grow the backoff to 4 s.
      calls[0].push({ id: 'c-7', type: 'task.changed', taskId: 't' })
      calls[0].end()
      await vi.advanceTimersByTimeAsync(1000)
      calls[1].end()
      await vi.advanceTimersByTimeAsync(2000)
      expect(calls).toHaveLength(3)
      // The third stream stays open (no events) past 30 s, then the server ends it.
      await vi.advanceTimersByTimeAsync(31_000)
      calls[2].end()
      await vi.advanceTimersByTimeAsync(999)
      expect(calls).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(4)
      expect(calls[3].opts.lastEventId).toBe('c-7')
      off()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('parts', () => {
  it('TaskList shows rows, filters needs-an-answer, answers in place', async () => {
    const { api, wrapper } = setup()
    render(<TaskList initialShow="all" kinds={demoKinds} />, { wrapper })
    await screen.findByText('Counter-arguments · Sec 1 English')
    expect(screen.getByText('T44')).toBeTruthy()
    expect(screen.getAllByText('Create lessons').length).toBeGreaterThan(0)
    expect(screen.getByText('Zippy said the key has lapsed: open Zippy again.')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '◆ Needs an answer' }))
    await waitFor(() => expect(screen.queryByText('Narrative writing · a unit of 3')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Spot the flaw' }))
    await waitFor(() => expect(api.mock.answers).toHaveLength(1))
    expect(api.mock.answers[0].answer).toEqual({ choice: 'Spot the flaw' })
  })

  it('TaskPage shows the question, files and smaller tasks', async () => {
    const { wrapper } = setup()
    render(<TaskPage taskId="task-44" kinds={demoKinds} />, { wrapper })
    await screen.findByText('Which game for page 3?')
    expect(screen.getByText('plan.md')).toBeTruthy()
    cleanup()
    render(<TaskPage taskId="task-41" kinds={demoKinds} />, { wrapper })
    await screen.findByText('Lesson 1 · Openings that hook')
    expect(screen.getByText(/Smaller tasks under it · 2\/3 done/)).toBeTruthy()
  })

  it('StartSeveral refuses an incomplete line, then starts all lines', async () => {
    const { api, wrapper } = setup()
    const onStarted = vi.fn()
    render(
      <StartSeveral
        kinds={demoKinds}
        onStarted={onStarted}
        initialLines={[
          { kind: 'create_lessons', inputs: { topic: 'A', class: '1A' }, tags: ['subject:english'] },
          { kind: 'create_lessons', inputs: { topic: '' }, tags: [] },
        ]}
      />,
      { wrapper },
    )
    fireEvent.click(screen.getByRole('button', { name: 'Start 2 tasks' }))
    await screen.findByText(/nothing starts until every line is right/)
    expect(onStarted).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('Topic (line 2)'), { target: { value: 'B' } })
    fireEvent.change(screen.getByLabelText('Class (line 2)'), { target: { value: '1B' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start 2 tasks' }))
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
    expect(onStarted.mock.calls[0][0].map((t: { title: string }) => t.title)).toEqual(['A', 'B'])
    expect(api.mock.all().filter((t) => t.title === 'B')[0].tags).toContain('class:1B')
  })

  it('AskCard approval sends approved', async () => {
    const onAnswer = vi.fn(async () => undefined)
    render(<AskCard question={{ callId: 'c', taskId: 't', kind: 'approval', summary: 'Save 3 drafts?', askedAt: new Date().toISOString() }} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByText('Answered: Approved')
    expect(onAnswer).toHaveBeenCalledWith('c', { approved: true })
  })

  it('AskCard writes a free answer', async () => {
    const onAnswer = vi.fn(async () => undefined)
    render(<AskCard question={demoQuestionTask.question!} onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Write an answer…' }))
    fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'A quiz' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('call-44', { text: 'A quiz' }))
  })

  it('AgentList groups kinds by agent', async () => {
    const { wrapper } = setup()
    render(<AgentList />, { wrapper })
    await screen.findByText('zippy_lessons')
    expect(screen.getByText('zippy_class_analyst')).toBeTruthy()
    expect(screen.getAllByText('teacher')).toHaveLength(3)
  })
})
