import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  NewTask,
  TaskEvent,
  Question,
  QuestionAnswer,
  TaskCounts,
  TaskCountsQuery,
  TaskDetail,
  TaskKind,
  TaskListQuery,
  TaskRetryOptions,
  TaskRetryResult,
  TaskRow,
  TaskThread,
  TaskThreadQuery,
} from '@distri/core';
import { TaskRetryConflictError, ToolCallClosedError, rateLimitedForMs, retryAfterOfError, uuid } from '@distri/core';
import { useTaskApi, type TaskApi } from './TaskApiContext';
import { useTaskLive, type TaskLiveMode, type TaskLiveOptions, type TaskLiveVerdict } from './taskEvents';

interface Loadable {
  loading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

function toError(e: unknown, fallback: string): Error {
  return e instanceof Error ? e : new Error(fallback);
}

const ENDED_WORDS = new Set(['done', 'failed', 'canceled', 'no_reply']);

/**
 * Whether an off-page event's state can match a state filter. `task.changed`
 * carries the run's state, never `no_reply` (a task that ends with no reply
 * says `done` or `failed`), so a `no_reply` filter takes those too. An event
 * with no state may match anything.
 */
function stateMatches(state: string | undefined, filter: readonly string[]): boolean {
  if (!state || filter.length === 0) return true;
  if (filter.includes(state)) return true;
  return filter.includes('no_reply') && (state === 'done' || state === 'failed');
}

/**
 * The live rule of a page (`useTaskThreads`, `useTaskPage`):
 * - an event of a thread or task on the page, a new task or question
 *   anywhere, or an event with no thread (a server before the Tasks
 *   redesign): refetch (debounced);
 * - a `task.changed` off the page that can bring a row onto it: page 1
 *   (offset 0) whose filter its state can match and whose order puts it
 *   there (`activity`: any change; `ended_at`: an end; `created`: only through
 *   a state filter it now matches): refetch at most once per `slowMs`;
 * - any other event off the page (a later page, a state the filter excludes):
 *   ignore.
 */
function pageVerdict(
  ev: TaskEvent,
  shown: { threads: Set<string>; tasks: Set<string> },
  page: { offset: number; order: string; states: readonly string[] },
): TaskLiveVerdict {
  if (!ev.type.startsWith('task.') && !ev.type.startsWith('question.')) return false;
  if (ev.type === 'task.created' || ev.type === 'question.opened') return true;
  if (!ev.threadId) return true;
  if (
    shown.threads.has(ev.threadId) ||
    (!!ev.taskId && shown.tasks.has(ev.taskId)) ||
    (!!ev.parentTaskId && shown.tasks.has(ev.parentTaskId))
  ) {
    return true;
  }
  if (ev.type !== 'task.changed' || page.offset > 0) return false;
  if (!stateMatches(ev.state, page.states)) return false;
  if (page.order === 'activity') return 'slow';
  if (page.order === 'ended_at') return !ev.state || ENDED_WORDS.has(ev.state) ? 'slow' : false;
  // created: a change does not move a task; it joins page 1 only through a state filter it now matches.
  return page.states.length > 0 ? 'slow' : false;
}

/** A call the hooks need that this TaskApi does not have (a TaskApi written before the Tasks redesign). */
function missing(name: string): Error {
  return new Error(`This task API has no ${name}: it needs @distri/core with the Tasks redesign`);
}

/**
 * Load `fetcher(api)` when the API is ready and `key` changes; keep the last
 * value on refetch so lists never blink. A stale response (an older key) is
 * dropped.
 *
 * Refetches never stack: one asked for while one runs (a poll tick, a live
 * event) runs once after it. While the API is rate limited (a 429's wait) a
 * refetch is held back and runs once when the wait ends.
 */
function useLoad<T>(
  fetcher: ((api: TaskApi) => Promise<T>) | null,
  key: string,
  initial: T,
  options: { resetOnKey?: boolean } = {},
) {
  const api = useTaskApi();
  const [data, setData] = useState<T>(initial);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const seq = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  /** The refetch on its way for the current key, and whether another was asked for meanwhile. */
  const inFlight = useRef<{ seq: number; promise: Promise<void>; again: boolean } | null>(null);
  const heldBack = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** No request before this (epoch ms): a 429 this hook got asked to wait. */
  const pausedUntil = useRef(0);

  const refetch = useCallback(async (): Promise<void> => {
    const f = fetcherRef.current;
    if (!api || !f) return;
    const limited = Math.max(rateLimitedForMs(api), pausedUntil.current - Date.now());
    if (limited > 0) {
      if (!heldBack.current) {
        heldBack.current = setTimeout(() => {
          heldBack.current = undefined;
          void refetchRef.current();
        }, limited);
      }
      return;
    }
    const running = inFlight.current;
    if (running && running.seq === seq.current) {
      running.again = true;
      return running.promise;
    }
    const mine = ++seq.current;
    const entry: { seq: number; promise: Promise<void>; again: boolean } = { seq: mine, promise: Promise.resolve(), again: false };
    entry.promise = (async () => {
      try {
        const value = await f(api);
        if (mine !== seq.current) return;
        setData(value);
        setError(null);
      } catch (e) {
        const asked = retryAfterOfError(e);
        if (asked !== undefined) pausedUntil.current = Date.now() + asked;
        if (mine !== seq.current) return;
        setError(toError(e, 'Request failed'));
      } finally {
        if (mine === seq.current) setLoading(false);
        if (inFlight.current === entry) inFlight.current = null;
      }
      if (entry.again && mine === seq.current) await refetchRef.current();
    })();
    inFlight.current = entry;
    return entry.promise;
  }, [api]);
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;

  const enabled = !!fetcher;
  const initialRef = useRef(initial);
  const resetOnKey = !!options.resetOnKey;
  useEffect(() => {
    // Any response still in flight belongs to the old key: drop it.
    seq.current++;
    inFlight.current = null;
    if (resetOnKey) setData(initialRef.current);
    if (!api || !enabled) return;
    setLoading(true);
    void refetch();
  }, [api, key, enabled, resetOnKey, refetch]);
  useEffect(
    () => () => {
      if (heldBack.current) clearTimeout(heldBack.current);
      heldBack.current = undefined;
    },
    [],
  );

  return { data, setData, loading: loading && !!fetcher, error, refetch, api };
}

// ----- useTasks -----

export interface UseTasksOptions extends TaskLiveOptions {
  enabled?: boolean;
}

export interface UseTasksResult extends Loadable {
  tasks: TaskRow[];
  live: TaskLiveMode;
}

/**
 * The caller's tasks, live. Top-level tasks only unless the query names a
 * parent or sets `rootsOnly: false`. The server scopes the list to the
 * person in the token.
 */
export function useTasks(query: TaskListQuery = {}, options: UseTasksOptions = {}): UseTasksResult {
  const { enabled = true } = options;
  const q = useMemo<TaskListQuery>(
    () => ({ rootsOnly: query.parentTaskId || query.threadId ? undefined : true, ...query }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(query)],
  );
  const { data, loading, error, refetch } = useLoad<TaskRow[]>(
    enabled ? (api) => api.listTaskRows(q) : null,
    JSON.stringify(q),
    [],
  );
  const live = useTaskLive(() => void refetch(), {
    ...options,
    enabled,
    filter: (ev) => ev.type.startsWith('task.') || ev.type.startsWith('question.'),
  });
  return { tasks: data, loading, error, refetch, live };
}

// ----- useTaskPage -----

export interface UseTaskPageResult extends UseTasksResult {
  /** How many match the query (every page). */
  total: number;
  hasMore: boolean;
}

/**
 * One page of the caller's tasks with the total (`GET /v1/tasks?with_total=1`),
 * live: the Tasks redesign's list. Takes every filter of {@link TaskListQuery}
 * (order, search, since/until, states, tags, …). It always asks for
 * `no_reply`, so a task that ended with its question unanswered shows as
 * `no_reply`, and a state this client does not know shows as `unknown`.
 * Needs a TaskApi with `listTaskPage`.
 */
export function useTaskPage(query: TaskListQuery = {}, options: UseTasksOptions = {}): UseTaskPageResult {
  const { enabled = true } = options;
  const q = useMemo<TaskListQuery>(
    () => ({ rootsOnly: query.parentTaskId || query.threadId ? undefined : true, ...query, withNoReply: true }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(query)],
  );
  const { data, loading, error, refetch } = useLoad<{ rows: TaskRow[]; total: number; hasMore: boolean }>(
    enabled
      ? (api) => (api.listTaskPage ? api.listTaskPage(q) : Promise.reject(missing('listTaskPage')))
      : null,
    `page:${JSON.stringify(q)}`,
    { rows: [], total: 0, hasMore: false },
  );
  const shown = useRef({ threads: new Set<string>(), tasks: new Set<string>() });
  shown.current = { threads: new Set(data.rows.map((t) => t.threadId)), tasks: new Set(data.rows.map((t) => t.id)) };
  const page = {
    offset: q.offset ?? 0,
    order: q.order ?? 'activity',
    states: [...(q.state ? [q.state] : []), ...(q.states ?? [])],
  };
  const pageRef = useRef(page);
  pageRef.current = page;
  const live = useTaskLive(() => void refetch(), {
    ...options,
    enabled,
    filter: (ev) => pageVerdict(ev, shown.current, pageRef.current),
  });
  return { tasks: data.rows, total: data.total, hasMore: data.hasMore, loading, error, refetch, live };
}

// ----- useTaskThreads -----

export interface UseTaskThreadsResult extends Loadable {
  /** The page's conversations, each with its root tasks rolled up. */
  threads: TaskThread[];
  total: number;
  hasMore: boolean;
  live: TaskLiveMode;
}

/**
 * The caller's own conversations (`GET /v1/task-threads`; phase 1 is Mine
 * only, from the token), paged by thread, live. Filters: `status` (`open` /
 * `ended`), `tags`, `kind`, `agentId`, `search` (titles), `order`
 * (`activity` / `ended_at`), `limit` / `offset`. `no_reply` is its own
 * state; a state this client does not know is `unknown`. Needs a TaskApi with
 * `listTaskThreads`. Live: it refetches on an event of a thread on the page
 * (events carry `thread_id`) and on a new task or question anywhere; a
 * change off the page that can bring a thread onto it (page 1, a state the
 * filter takes) refetches at most once per `slowMs` (3 s).
 */
export function useTaskThreads(query: TaskThreadQuery = {}, options: UseTasksOptions = {}): UseTaskThreadsResult {
  const { enabled = true } = options;
  const key = JSON.stringify(query);
  const q = useMemo<TaskThreadQuery>(
    () => query,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  const { data, loading, error, refetch } = useLoad<{ rows: TaskThread[]; total: number; hasMore: boolean }>(
    enabled
      ? (api) => (api.listTaskThreads ? api.listTaskThreads(q) : Promise.reject(missing('listTaskThreads')))
      : null,
    `threads:${key}`,
    { rows: [], total: 0, hasMore: false },
  );
  const shown = useRef({ threads: new Set<string>(), tasks: new Set<string>() });
  shown.current = {
    threads: new Set(data.rows.map((t) => t.threadId)),
    tasks: new Set(data.rows.flatMap((t) => t.tasks.map((x) => x.id))),
  };
  // A thread's status filter as states: `ended` holds threads whose tasks all ended, `open` the others.
  const page = {
    offset: q.offset ?? 0,
    order: q.order ?? 'activity',
    states: q.status === 'ended' ? [...ENDED_WORDS] : q.status === 'open' ? ['queued', 'working', 'needs_input'] : [],
  };
  const pageRef = useRef(page);
  pageRef.current = page;
  const live = useTaskLive(() => void refetch(), {
    ...options,
    enabled,
    filter: (ev) => pageVerdict(ev, shown.current, pageRef.current),
  });
  return { threads: data.rows, total: data.total, hasMore: data.hasMore, loading, error, refetch, live };
}

// ----- useTask -----

export interface UseTaskOptions extends TaskLiveOptions {
  /**
   * Read `no_reply` as its own state (`with_no_reply=1`) and states strictly
   * (an unknown word is `unknown`). Default false, as in 0.6.0-rc.
   */
  withNoReply?: boolean;
}

export interface UseTaskResult extends Loadable {
  task: TaskDetail | null;
  live: TaskLiveMode;
  /**
   * Start this task again (`POST /v1/tasks/{id}/retry`) and return the new
   * task. A second call for the same task (a double tap, a remount of the
   * same hook) sends the same `clientRef`, so it never starts two. Needs a
   * TaskApi with `retryTask`.
   */
  retry: () => Promise<TaskRetryResult>;
  /** Answer this task's (or a smaller task's) question; refetches after. */
  answer: (callId: string, answer: QuestionAnswer) => Promise<void>;
  /** Stop the task and the smaller tasks under it; refetches after. */
  cancel: () => Promise<void>;
}

const FILE_LINK_REFRESH_MS = 10 * 60_000;

/** One task with its smaller tasks, live. `null` id loads nothing. */
export function useTask(taskId: string | null | undefined, options: UseTaskOptions = {}): UseTaskResult {
  const withNoReply = !!options.withNoReply;
  const { data, setData, loading, error, refetch, api } = useLoad<TaskDetail | null>(
    taskId ? (a) => (withNoReply ? a.getTaskDetail(taskId, { withNoReply }) : a.getTaskDetail(taskId)) : null,
    `${taskId ?? ''}:${withNoReply}`,
    null,
    // A new id starts empty, not with the previous task.
    { resetOnKey: true },
  );
  const related = useRef<Set<string>>(new Set());
  related.current = new Set([taskId ?? '', ...(data?.childTasks.map((c) => c.id) ?? [])]);
  const live = useTaskLive(() => void refetch(), {
    ...options,
    enabled: !!taskId,
    filter: (ev) =>
      !ev.taskId || related.current.has(ev.taskId) || (!!ev.parentTaskId && related.current.has(ev.parentTaskId)),
  });
  // File links are signed for 15 minutes: refresh the task before they lapse.
  const hasFiles = (data?.files.length ?? 0) > 0;
  useEffect(() => {
    if (!hasFiles) return;
    const t = setInterval(() => void refetch(), FILE_LINK_REFRESH_MS);
    return () => clearInterval(t);
  }, [hasFiles, refetch]);
  const answer = useCallback(
    async (callId: string, a: QuestionAnswer) => {
      if (!api) throw new Error('Distri client not ready');
      try {
        await api.answerQuestion(callId, a);
      } catch (e) {
        // answered or closed elsewhere (409): show the task as it is now, then let the card say so
        if (e instanceof ToolCallClosedError) void refetch();
        throw e;
      }
      // Optimistic: the question closes at once; the refetch brings the new state.
      setData((t) => (t && t.question?.callId === callId ? { ...t, question: null } : t));
      await refetch();
    },
    [api, refetch, setData],
  );
  const cancel = useCallback(async () => {
    if (!api) throw new Error('Distri client not ready');
    if (!taskId) return;
    await api.cancelTaskById(taskId);
    await refetch();
  }, [api, taskId, refetch]);
  const { retry: retryById } = useRetryTask();
  const retry = useCallback(async () => {
    if (!taskId) throw new Error('No task to retry');
    return retryById(taskId);
  }, [taskId, retryById]);
  return { task: data, loading, error, refetch, live, answer, cancel, retry };
}

// ----- useRetryTask -----

export interface UseRetryTaskResult {
  /**
   * Start a failed, canceled or no-reply task again. One `clientRef` per task
   * for the hook's life: calling again for the same task (a double tap)
   * shares the call in flight, or answers with the task it already started.
   * An explicit `clientRef` that differs is its own request. The memory is
   * this hook's: two hooks retrying the same task send two `clientRef`s.
   */
  retry: (taskId: string, options?: TaskRetryOptions) => Promise<TaskRetryResult>;
  retrying: boolean;
  error: Error | null;
}

/** Retry from anywhere (a list row, a thread): `POST /v1/tasks/{id}/retry`. */
export function useRetryTask(): UseRetryTaskResult {
  const api = useTaskApi();
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  /** The hook's own clientRef per task. */
  const refs = useRef(new Map<string, string>());
  /** By task and clientRef. */
  const inFlight = useRef(new Map<string, Promise<TaskRetryResult>>());
  const done = useRef(new Map<string, TaskRetryResult>());

  const retry = useCallback(
    (taskId: string, options: TaskRetryOptions = {}): Promise<TaskRetryResult> => {
      let clientRef = options.clientRef;
      if (!clientRef) {
        clientRef = refs.current.get(taskId) ?? uuid();
        refs.current.set(taskId, clientRef);
      }
      const key = `${taskId}\u0000${clientRef}`;
      const pending = inFlight.current.get(key);
      if (pending) return pending;
      if (!api) return Promise.reject(new Error('Distri client not ready'));
      if (!api.retryTask) return Promise.reject(missing('retryTask'));
      setRetrying(true);
      setError(null);
      const call = api
        .retryTask(taskId, { clientRef })
        .then((result) => {
          done.current.set(key, result);
          return result;
        })
        .catch((e: unknown) => {
          // Two taps of one retry sent at nearly the same moment can get a 409
          // for the second: keep the first answer (contract v2).
          const first = done.current.get(key);
          if (e instanceof TaskRetryConflictError && first) return { ...first, existing: true };
          const err = toError(e, 'Failed to retry the task');
          setError(err);
          throw err;
        })
        .finally(() => {
          inFlight.current.delete(key);
          setRetrying(inFlight.current.size > 0);
        });
      inFlight.current.set(key, call);
      return call;
    },
    [api],
  );
  return { retry, retrying, error };
}

// ----- useCreateTasks -----

export interface UseCreateTasksResult {
  /** Start several at once, all or none (`POST /v1/tasks/batch`). */
  createTasks: (tasks: NewTask[]) => Promise<TaskRow[]>;
  /** Start one (`POST /v1/tasks`). */
  createTask: (task: NewTask) => Promise<TaskRow>;
  creating: boolean;
  error: Error | null;
  /** What the last call started. */
  created: TaskRow[];
}

export function useCreateTasks(): UseCreateTasksResult {
  const api = useTaskApi();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [created, setCreated] = useState<TaskRow[]>([]);

  const run = useCallback(
    async <T,>(fn: (a: TaskApi) => Promise<T>, rows: (v: T) => TaskRow[]): Promise<T> => {
      if (!api) throw new Error('Distri client not ready');
      setCreating(true);
      setError(null);
      try {
        const v = await fn(api);
        setCreated(rows(v));
        return v;
      } catch (e) {
        const err = toError(e, 'Failed to start tasks');
        setError(err);
        throw err;
      } finally {
        setCreating(false);
      }
    },
    [api],
  );

  const createTasks = useCallback(
    (tasks: NewTask[]) => run((a) => a.createTasks(tasks), (v) => v),
    [run],
  );
  const createTask = useCallback(
    (task: NewTask) => run((a) => a.createTask(task), (v) => [v]),
    [run],
  );
  return { createTasks, createTask, creating, error, created };
}

// ----- useTaskCounts -----

const ZERO_COUNTS: TaskCounts = { queued: 0, working: 0, needsInput: 0, done: 0, failed: 0, canceled: 0, noReply: 0 };

export interface UseTaskCountsResult extends Loadable {
  counts: TaskCounts;
  /** queued + working + needsInput. */
  open: number;
  live: TaskLiveMode;
}

/** The caller's tasks by state, live (`GET /v1/runs/counts`). */
export function useTaskCounts(options: UseTasksOptions & TaskCountsQuery = {}): UseTaskCountsResult {
  const { enabled = true, startedOnly = false, startedBy, kind, withNoReply = false } = options;
  const tags = (options.tags ?? []).join(',');
  const { data, loading, error, refetch } = useLoad<TaskCounts>(
    enabled
      ? (api) =>
          api.getTaskCounts({
            ...(startedOnly ? { startedOnly } : {}),
            ...(startedBy ? { startedBy } : {}),
            ...(kind ? { kind } : {}),
            ...(tags ? { tags: tags.split(',') } : {}),
            ...(withNoReply ? { withNoReply } : {}),
          })
      : null,
    `counts:${startedOnly}:${startedBy ?? ''}:${kind ?? ''}:${tags}:${withNoReply}`,
    ZERO_COUNTS,
  );
  const live = useTaskLive(() => void refetch(), { ...options, enabled });
  return { counts: data, open: data.queued + data.working + data.needsInput, loading, error, refetch, live };
}

// ----- useTaskKinds -----

export interface UseTaskKindsResult extends Loadable {
  kinds: TaskKind[];
}

/** The kinds the caller may start; the server filters by the caller's groups. */
export function useTaskKinds(options: { enabled?: boolean } = {}): UseTaskKindsResult {
  const { enabled = true } = options;
  const { data, loading, error, refetch } = useLoad<TaskKind[]>(
    enabled ? (api) => api.listTaskKinds() : null,
    'kinds',
    [],
  );
  return { kinds: data, loading, error, refetch };
}

// ----- useQuestions -----

export interface UseQuestionsResult extends Loadable {
  questions: Question[];
  live: TaskLiveMode;
  /** Answer one: `{text}`, `{choice}` or `{approved}`. Removed from the list at once. */
  answer: (callId: string, answer: QuestionAnswer) => Promise<void>;
}

/** The open questions across the caller's tasks, live (`GET /v1/questions`). */
export function useQuestions(options: UseTasksOptions = {}): UseQuestionsResult {
  const { enabled = true } = options;
  const { data, setData, loading, error, refetch, api } = useLoad<Question[]>(
    enabled ? (a) => a.listQuestions() : null,
    'questions',
    [],
  );
  const live = useTaskLive(() => void refetch(), {
    ...options,
    enabled,
    filter: (ev) => ev.type.startsWith('question.') || ev.type === 'task.changed',
  });
  const answer = useCallback(
    async (callId: string, a: QuestionAnswer) => {
      if (!api) throw new Error('Distri client not ready');
      try {
        await api.answerQuestion(callId, a);
      } catch (e) {
        if (e instanceof ToolCallClosedError) void refetch();
        throw e;
      }
      setData((qs) => qs.filter((q) => q.callId !== callId));
      void refetch();
    },
    [api, refetch, setData],
  );
  return { questions: data, loading, error, refetch, live, answer };
}
