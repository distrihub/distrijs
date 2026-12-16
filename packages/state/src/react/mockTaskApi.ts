import {
  TaskRetryConflictError,
  ToolCallClosedError,
  type NewTask,
  type Question,
  type QuestionAnswer,
  type TaskCounts,
  type TaskCountsQuery,
  type TaskDetail,
  type TaskEvent,
  type TaskKind,
  type TaskListQuery,
  type TaskPage,
  type TaskRetryOptions,
  type TaskRetryResult,
  type TaskRow,
  type TaskRowState,
  type TaskStartedBy,
  type TaskThread,
  type TaskThreadPage,
  type TaskThreadQuery,
} from '@distri/core';
import type { TaskApi } from './TaskApiContext';

/**
 * An in-memory task server with the same calls as `DistriClient`: lists,
 * counts, kinds, questions, answers and a live event stream. A product
 * builds its screens against it before the server lands; Storybook shows
 * the parts with it.
 *
 * With `simulate` on, a started task runs a short script: queued → working
 * (with a step line) → done; the first task of a batch whose kind has an
 * `ask` script stops on that question until it is answered.
 */
export interface MockTaskApiOptions {
  tasks?: TaskRow[];
  /** Smaller tasks by parent id. */
  children?: Record<string, TaskRow[]>;
  kinds?: TaskKind[];
  /** Run started tasks through a short script. Default true. */
  simulate?: boolean;
  /** Script speed: 1 is real time (a few seconds per task), 0 runs at once. */
  speed?: number;
  /** The question a started task of this kind asks (first of a batch only). */
  ask?: Record<string, Omit<Question, 'callId' | 'taskId' | 'askedAt'>>;
  /** Fail every call with this error (to show error states). */
  failWith?: Error;
  /** Who the caller is: what `startedBy: 'me'` matches and what new tasks carry. Default Ms Tan, an end user. */
  me?: TaskStartedBy;
}

const MS_TAN: TaskStartedBy = { kind: 'end_user', id: 'eu-ms-tan', label: 'Ms Tan' };

export interface MockTaskApi extends TaskApi {
  /** Controls for stories and tests. */
  mock: {
    /** Every task, top level and smaller. */
    all(): TaskRow[];
    /** Change a task and emit `task.changed`. */
    update(id: string, patch: Partial<TaskRow>): void;
    /** Ask a question on a task (it goes to needs_input). */
    ask(taskId: string, q: Omit<Question, 'callId' | 'taskId' | 'askedAt'>): Question;
    /** Answers given, in order. */
    answers: Array<{ callId: string; answer: QuestionAnswer }>;
    /** Stop the scripts' timers. */
    dispose(): void;
  };
}

let seq = 0;
const nextId = (p: string) => `${p}-${Date.now().toString(36)}-${(++seq).toString(36)}`;

const now = () => new Date().toISOString();

/** A TaskRow with defaults, for mocks and stories. */
export function mockTaskRow(partial: Partial<TaskRow> & { id: string }): TaskRow {
  const t = now();
  return {
    n: null,
    title: '',
    kind: null,
    agentId: null,
    tags: [],
    state: 'working',
    needsInput: false,
    threadId: `thread-${partial.id}`,
    parentTaskId: null,
    children: { total: 0, done: 0, failed: 0, needsInput: 0 },
    createdAt: t,
    updatedAt: t,
    endedAt: null,
    step: null,
    question: null,
    result: null,
    error: null,
    files: [],
    outputs: [],
    startedBy: null,
    ...partial,
  };
}

/** What a client that did not ask for `no_reply` sees: such a task as done (the mock keeps no run status). */
function hideNoReply(t: TaskRow): TaskRow {
  return t.state === 'no_reply' ? { ...t, state: t.error ? 'failed' : 'done' } : t;
}

const ENDED: TaskRowState[] = ['done', 'failed', 'canceled', 'no_reply'];

function matches(t: TaskRow, q: TaskListQuery, me: TaskStartedBy): boolean {
  // As the server: a task with a kind or a starter.
  if (q.startedOnly && !t.startedBy && !t.kind) return false;
  if (q.startedBy && t.startedBy?.id !== (q.startedBy === 'me' ? me.id : q.startedBy)) return false;
  if (q.rootsOnly && t.parentTaskId) return false;
  if (q.parentTaskId && t.parentTaskId !== q.parentTaskId) return false;
  if (q.threadId && t.threadId !== q.threadId) return false;
  if (q.kind && t.kind !== q.kind) return false;
  if (q.agentId && t.agentId !== q.agentId) return false;
  const states: TaskRowState[] = [...(q.state ? [q.state] : []), ...(q.states ?? [])];
  const asks = !!q.withNoReply || states.includes('no_reply');
  const state = asks ? t.state : hideNoReply(t).state;
  if (states.length && !states.includes(state)) return false;
  if (q.tags?.some((tag) => !t.tags.includes(tag))) return false;
  if (q.search?.trim() && !t.title.toLowerCase().includes(q.search.trim().toLowerCase())) return false;
  const since = q.since ? new Date(q.since).toISOString() : null;
  const until = q.until ? new Date(q.until).toISOString() : null;
  if (since && t.createdAt < since) return false;
  if (until && t.createdAt >= until) return false;
  return true;
}

function sortRows(rows: TaskRow[], order: TaskListQuery['order']): TaskRow[] {
  const ended = (t: TaskRow) => t.endedAt ?? t.updatedAt;
  return rows.sort((a, b) =>
    order === 'created'
      ? b.createdAt.localeCompare(a.createdAt)
      : order === 'ended_at'
        ? ended(b).localeCompare(ended(a))
        : Number(b.needsInput) - Number(a.needsInput) || b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt),
  );
}

function render(template: string, inputs: Record<string, unknown>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => String(inputs[k] ?? ''));
}

export function createMockTaskApi(options: MockTaskApiOptions = {}): MockTaskApi {
  const { simulate = true, speed = 1, failWith, me = MS_TAN } = options;
  const tasks = new Map<string, TaskRow>();
  let n = 0;
  for (const t of options.tasks ?? []) {
    tasks.set(t.id, { ...t });
    n = Math.max(n, t.n ?? 0);
  }
  for (const [parent, kids] of Object.entries(options.children ?? {})) {
    for (const k of kids) tasks.set(k.id, { ...k, parentTaskId: parent });
  }
  const kinds = options.kinds ?? [];
  const listeners = new Set<(e: TaskEvent) => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const answers: Array<{ callId: string; answer: QuestionAnswer }> = [];
  const resumes = new Map<string, () => void>();
  /** Canceled tasks: their scripts stop. */
  const stopped = new Set<string>();
  const inputsOf = new Map<string, Record<string, unknown>>();

  const emit = (e: TaskEvent) => listeners.forEach((l) => l(e));
  const later = (ms: number, fn: () => void, taskId?: string) => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (taskId && stopped.has(taskId)) return;
      fn();
    }, ms * speed);
    timers.add(t);
  };
  const guard = async <T,>(fn: () => T): Promise<T> => {
    await Promise.resolve();
    if (failWith) throw failWith;
    return fn();
  };

  const childrenOf = (id: string) => [...tasks.values()].filter((t) => t.parentTaskId === id);
  const withCounts = (t: TaskRow): TaskRow => {
    const kids = childrenOf(t.id);
    if (kids.length === 0) return t;
    return {
      ...t,
      children: {
        total: kids.length,
        done: kids.filter((k) => k.state === 'done').length,
        failed: kids.filter((k) => k.state === 'failed').length,
        needsInput: kids.filter((k) => k.needsInput).length,
      },
      needsInput: t.needsInput || kids.some((k) => k.needsInput),
    };
  };

  const update = (id: string, patch: Partial<TaskRow>) => {
    const t = tasks.get(id);
    if (!t) return;
    const next: TaskRow = { ...t, ...patch, updatedAt: now() };
    if ('state' in patch) {
      next.needsInput = next.state === 'needs_input';
      if (ENDED.includes(next.state)) next.endedAt = next.updatedAt;
    }
    tasks.set(id, next);
    emit({ type: 'task.changed', taskId: id });
    if (next.parentTaskId) emit({ type: 'task.changed', taskId: next.parentTaskId });
  };

  const ask = (taskId: string, q: Omit<Question, 'callId' | 'taskId' | 'askedAt'>): Question => {
    const question: Question = { ...q, callId: nextId('call'), taskId, askedAt: now() };
    update(taskId, { state: 'needs_input', question, step: null });
    emit({ type: 'question.opened', taskId, callId: question.callId });
    return question;
  };

  const finish = (id: string) => {
    const t = tasks.get(id);
    if (!t) return;
    const slug = (t.title || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    update(id, {
      state: 'done',
      step: null,
      result: `Saved “${t.title}” as a draft.`,
      files: [{ name: `${slug}.lesson.mdx`, size: 48_213, mime: 'text/markdown', url: `https://files.example/${slug}.lesson.mdx` }],
      outputs: t.kind === 'create_lessons' ? [{ kind: 'lesson', id: `L-${slug}`, title: t.title, url: `https://app.example/lessons/${slug}` }] : [],
    });
  };

  const script = (id: string, asks: boolean) => {
    if (!simulate) return;
    later(800, () => update(id, { state: 'working', step: 'Planning the lesson' }), id);
    later(2000, () => update(id, { step: 'Writing pages 1 and 2' }), id);
    const q = asks ? options.ask?.[tasks.get(id)?.kind ?? ''] : undefined;
    if (q) {
      later(3500, () => {
        ask(id, q);
        resumes.set(id, () => {
          update(id, { state: 'working', step: 'Writing page 3' });
          later(2500, () => finish(id), id);
        });
      }, id);
    } else {
      later(5000, () => finish(id), id);
    }
  };

  const start = (t: NewTask, first: boolean): TaskRow => {
    const kind = kinds.find((k) => k.kind === t.kind);
    if (t.kind && !kind) {
      throw Object.assign(new Error(`Unknown kind ${t.kind}`), { status: 400 });
    }
    const id = nextId('task');
    const inputs = t.inputs ?? {};
    const title =
      t.title ||
      (typeof inputs.title === 'string' && inputs.title) ||
      (typeof inputs.topic === 'string' && inputs.topic) ||
      (typeof inputs.prompt === 'string' && inputs.prompt.slice(0, 80)) ||
      kind?.title ||
      'Task';
    const row = mockTaskRow({
      id,
      n: ++n,
      title,
      kind: t.kind ?? null,
      agentId: kind?.agentId ?? t.agent ?? null,
      tags: [...new Set([...(kind?.tags ?? []).map((x) => render(x, inputs)), ...(t.tags ?? [])])],
      state: 'queued',
      startedBy: me,
    });
    tasks.set(id, row);
    inputsOf.set(id, inputs);
    emit({ type: 'task.created', taskId: id });
    script(id, first);
    return row;
  };

  const counts = (q: TaskCountsQuery = {}): TaskCounts => {
    const c: TaskCounts = { queued: 0, working: 0, needsInput: 0, done: 0, failed: 0, canceled: 0, noReply: 0 };
    for (const raw of tasks.values()) {
      const t = q.withNoReply ? raw : hideNoReply(raw);
      if (t.parentTaskId) continue;
      if (q.startedOnly && !t.startedBy && !t.kind) continue;
      if (q.startedBy && t.startedBy?.id !== (q.startedBy === 'me' ? me.id : q.startedBy)) continue;
      if (q.kind && t.kind !== q.kind) continue;
      if (q.tags?.some((tag) => !t.tags.includes(tag))) continue;
      if (t.state === 'needs_input') c.needsInput++;
      else if (t.state === 'no_reply') c.noReply = (c.noReply ?? 0) + 1;
      else if (t.state !== 'unknown') c[t.state]++;
    }
    c.total = c.queued + c.working + c.needsInput + c.done + c.failed + c.canceled + (c.noReply ?? 0);
    return c;
  };

  /** The query's rows, in its order, before paging. */
  const listAll = (q: TaskListQuery) => {
    const states = [...(q.state ? [q.state] : []), ...(q.states ?? [])];
    const asks = !!q.withNoReply || states.includes('no_reply');
    return sortRows(
      [...tasks.values()].filter((t) => matches(t, q, me)).map((t) => withCounts(asks ? t : hideNoReply(t))),
      q.order,
    );
  };
  /** Retries by `clientRef`: the task retried and the task started. */
  const retries = new Map<string, { of: string; task: TaskRow }>();

  const thread = (threadId: string, roots: TaskRow[]): TaskThread => {
    const byAge = [...roots].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const last = byAge[byAge.length - 1];
    const rollup = { queued: 0, working: 0, needsInput: 0, done: 0, failed: 0, canceled: 0, noReply: 0, total: 0 };
    for (const t of byAge) {
      rollup.total++;
      if (t.state === 'needs_input') rollup.needsInput++;
      else if (t.state === 'no_reply') rollup.noReply++;
      else if (t.state !== 'unknown') rollup[t.state]++;
    }
    const allEnded = byAge.every((t) => ENDED.includes(t.state));
    const open = [...byAge].reverse().find((t) => t.question);
    const latest = open?.question
      ? { kind: 'question', text: open.question.question ?? open.question.summary ?? 'Waiting on you', at: open.updatedAt }
      : last.state === 'done' && last.result
        ? { kind: 'result', text: last.result, at: last.endedAt ?? last.updatedAt }
        : last.state === 'failed'
          ? { kind: 'error', text: last.error ?? 'Failed', at: last.endedAt ?? last.updatedAt }
          : last.state === 'no_reply'
            ? { kind: 'result', text: 'Ended with no reply', at: last.endedAt ?? last.updatedAt }
            : { kind: 'step', text: last.step ?? (last.state === 'queued' ? 'Waiting to start' : 'Working…'), at: last.updatedAt };
    return {
      threadId,
      title: byAge[0].title || null,
      agentId: byAge.find((t) => t.agentId)?.agentId ?? null,
      tags: [...new Set(byAge.flatMap((t) => t.tags))],
      updatedAt: byAge.map((t) => t.updatedAt).sort().pop()!,
      endedAt: allEnded ? byAge.map((t) => t.endedAt ?? t.updatedAt).sort().pop()! : null,
      latest,
      rollup,
      question: open?.question ?? null,
      tasks: byAge.slice(-20),
      endedAs: allEnded ? last.state : null,
      cost: null,
    };
  };

  const api: MockTaskApi = {
    listTaskRows: (q: TaskListQuery = {}) =>
      guard(() => listAll(q).slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 100))),
    listTaskPage: (q: TaskListQuery = {}) =>
      guard((): TaskPage => {
        const all = listAll({ ...q, withNoReply: true });
        const offset = q.offset ?? 0;
        const rows = all.slice(offset, offset + (q.limit ?? 50));
        return { rows, total: all.length, hasMore: offset + rows.length < all.length };
      }),
    listTaskThreads: (q: TaskThreadQuery = {}) =>
      guard((): TaskThreadPage => {
        // Mine only: the caller's own root tasks.
        const byThread = new Map<string, TaskRow[]>();
        for (const t of tasks.values()) {
          if (t.parentTaskId || t.startedBy?.id !== me.id) continue;
          if (q.kind && t.kind !== q.kind) continue;
          if (q.agentId && t.agentId !== q.agentId) continue;
          byThread.set(t.threadId, [...(byThread.get(t.threadId) ?? []), withCounts(t)]);
        }
        let rows = [...byThread.entries()].map(([id, roots]) => thread(id, roots));
        rows = rows.filter(
          (th) =>
            (!q.status || (q.status === 'open' ? th.endedAt === null : th.endedAt !== null)) &&
            (q.tags ?? []).every((tag) => th.tasks.some((t) => t.tags.includes(tag))) &&
            (!q.search?.trim() || th.tasks.some((t) => t.title.toLowerCase().includes(q.search!.trim().toLowerCase()))),
        );
        rows.sort((a, b) =>
          q.order === 'ended_at'
            ? (b.endedAt ?? b.updatedAt).localeCompare(a.endedAt ?? a.updatedAt)
            : Number(!!b.question) - Number(!!a.question) || b.updatedAt.localeCompare(a.updatedAt),
        );
        const offset = q.offset ?? 0;
        const page = rows.slice(offset, offset + Math.min(q.limit ?? 20, 100));
        return { rows: page, total: rows.length, hasMore: offset + page.length < rows.length };
      }),
    retryTask: (id: string, opts: TaskRetryOptions = {}) =>
      guard((): TaskRetryResult => {
        const t = tasks.get(id);
        if (!t) throw Object.assign(new Error(`Task not found: ${id}`), { status: 404 });
        if (opts.clientRef) {
          const before = retries.get(opts.clientRef);
          if (before && before.of === id) return { task: tasks.get(before.task.id) ?? before.task, existing: true };
          if (before) throw new TaskRetryConflictError(id, 'client_ref names another task');
        }
        if (!['failed', 'canceled', 'no_reply'].includes(t.state)) {
          throw new TaskRetryConflictError(id, 'only a failed, canceled or no-reply task can be retried');
        }
        const row = start(
          {
            // A kind the mock was not given starts as its agent; the row keeps the kind.
            ...(t.kind && kinds.some((k) => k.kind === t.kind) ? { kind: t.kind } : { agent: t.agentId ?? 'agent' }),
            title: t.title,
            tags: t.tags,
            inputs: inputsOf.get(id) ?? {},
          },
          true,
        );
        const next: TaskRow = { ...row, kind: t.kind, threadId: t.threadId, retryOf: id };
        tasks.set(next.id, next);
        if (opts.clientRef) retries.set(opts.clientRef, { of: id, task: next });
        return { task: next, existing: false };
      }),
    getTaskDetail: (id: string, q: { withNoReply?: boolean } = {}) =>
      guard((): TaskDetail => {
        const raw = tasks.get(id);
        if (!raw) throw Object.assign(new Error(`Task not found: ${id}`), { status: 404 });
        const t = q.withNoReply ? raw : hideNoReply(raw);
        const inputs = inputsOf.get(id);
        return {
          ...withCounts(t),
          childTasks: childrenOf(id).map(withCounts),
          ...(inputs ? { inputs } : {}),
          steps: t.step ? [{ text: t.step, at: t.updatedAt, state: t.state === 'working' ? 'current' : 'done' }] : [],
          questions: t.question ? [{ ...t.question, status: 'pending', answer: null, answeredAt: null }] : [],
        };
      }),
    createTask: (t: NewTask) => guard(() => start(t, true)),
    cancelTaskById: (id: string) =>
      guard(() => {
        const t = tasks.get(id);
        if (!t) throw Object.assign(new Error(`Task not found: ${id}`), { status: 404 });
        const stop = (x: TaskRow) => {
          if (ENDED.includes(x.state)) return;
          resumes.delete(x.id);
          stopped.add(x.id);
          update(x.id, { state: 'canceled', step: null, question: null });
          childrenOf(x.id).forEach(stop);
        };
        stop(t);
      }),
    createTasks: (list: NewTask[]) =>
      guard(() => {
        // All or none: check every line first.
        const bad = list.findIndex((t) => (t.kind ? !kinds.some((k) => k.kind === t.kind) : !t.agent));
        if (bad >= 0) throw Object.assign(new Error(`Line ${bad + 1}: unknown kind`), { status: 400 });
        return list.map((t, i) => start(t, i === 0));
      }),
    getTaskCounts: (q?: TaskCountsQuery) => guard(() => counts(q)),
    listTaskKinds: () => guard(() => kinds),
    listQuestions: () =>
      guard(() =>
        [...tasks.values()]
          .map((t) => t.question)
          .filter((q): q is Question => !!q)
          .sort((a, b) => b.askedAt.localeCompare(a.askedAt)),
      ),
    answerQuestion: (callId: string, answer: QuestionAnswer) =>
      guard(() => {
        const t = [...tasks.values()].find((x) => x.question?.callId === callId);
        if (!t) throw new ToolCallClosedError(callId, 'conflict');
        answers.push({ callId, answer });
        update(t.id, { question: null, state: 'working', step: 'Carrying on' });
        emit({ type: 'question.answered', taskId: t.id, callId });
        const resume = resumes.get(t.id);
        resumes.delete(t.id);
        if (resume) resume();
      }),
    subscribeEvents: (onEvent, opts) =>
      new Promise<void>((resolve, reject) => {
        if (failWith) {
          reject(failWith);
          return;
        }
        listeners.add(onEvent);
        const stop = () => {
          listeners.delete(onEvent);
          resolve();
        };
        if (opts?.signal?.aborted) return stop();
        opts?.signal?.addEventListener('abort', stop, { once: true });
        opts?.onOpen?.();
      }),
    mock: {
      all: () => [...tasks.values()],
      update,
      ask,
      answers,
      dispose: () => {
        timers.forEach((t) => clearTimeout(t));
        timers.clear();
      },
    },
  };
  return api;
}
