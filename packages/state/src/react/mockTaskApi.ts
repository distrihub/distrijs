import {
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
  type TaskRow,
  type TaskStartedBy,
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

function matches(t: TaskRow, q: TaskListQuery, me: TaskStartedBy): boolean {
  // As the server: a task with a kind or a starter.
  if (q.startedOnly && !t.startedBy && !t.kind) return false;
  if (q.startedBy && t.startedBy?.id !== (q.startedBy === 'me' ? me.id : q.startedBy)) return false;
  if (q.rootsOnly && t.parentTaskId) return false;
  if (q.parentTaskId && t.parentTaskId !== q.parentTaskId) return false;
  if (q.threadId && t.threadId !== q.threadId) return false;
  if (q.kind && t.kind !== q.kind) return false;
  if (q.agentId && t.agentId !== q.agentId) return false;
  if (q.state && t.state !== q.state) return false;
  if (q.tags?.some((tag) => !t.tags.includes(tag))) return false;
  return true;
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
      if (['done', 'failed', 'canceled'].includes(next.state)) next.endedAt = next.updatedAt;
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
    const c: TaskCounts = { queued: 0, working: 0, needsInput: 0, done: 0, failed: 0, canceled: 0 };
    for (const t of tasks.values()) {
      if (t.parentTaskId) continue;
      if (q.startedOnly && !t.startedBy && !t.kind) continue;
      if (q.startedBy && t.startedBy?.id !== (q.startedBy === 'me' ? me.id : q.startedBy)) continue;
      if (t.state === 'needs_input') c.needsInput++;
      else c[t.state]++;
    }
    return c;
  };

  const api: MockTaskApi = {
    listTaskRows: (q: TaskListQuery = {}) =>
      guard(() =>
        [...tasks.values()]
          .filter((t) => matches(t, q, me))
          .map(withCounts)
          .sort((a, b) => Number(b.needsInput) - Number(a.needsInput) || b.createdAt.localeCompare(a.createdAt))
          .slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 100)),
      ),
    getTaskDetail: (id: string) =>
      guard((): TaskDetail => {
        const t = tasks.get(id);
        if (!t) throw Object.assign(new Error(`Task not found: ${id}`), { status: 404 });
        const inputs = inputsOf.get(id);
        return { ...withCounts(t), childTasks: childrenOf(id).map(withCounts), ...(inputs ? { inputs } : {}) };
      }),
    createTask: (t: NewTask) => guard(() => start(t, true)),
    cancelTaskById: (id: string) =>
      guard(() => {
        const t = tasks.get(id);
        if (!t) throw Object.assign(new Error(`Task not found: ${id}`), { status: 404 });
        const stop = (x: TaskRow) => {
          if (['done', 'failed', 'canceled'].includes(x.state)) return;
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
