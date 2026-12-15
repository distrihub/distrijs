import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  NewTask,
  Question,
  QuestionAnswer,
  TaskCounts,
  TaskCountsQuery,
  TaskDetail,
  TaskKind,
  TaskListQuery,
  TaskRow,
} from '@distri/core';
import { ToolCallClosedError } from '@distri/core';
import { useTaskApi, type TaskApi } from './TaskApiContext';
import { useTaskLive, type TaskLiveMode, type TaskLiveOptions } from './taskEvents';

interface Loadable {
  loading: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

function toError(e: unknown, fallback: string): Error {
  return e instanceof Error ? e : new Error(fallback);
}

/**
 * Load `fetcher(api)` when the API is ready and `key` changes; keep the last
 * value on refetch so lists never blink. A stale response (an older key) is
 * dropped.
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

  const refetch = useCallback(async () => {
    const f = fetcherRef.current;
    if (!api || !f) return;
    const mine = ++seq.current;
    try {
      const value = await f(api);
      if (mine !== seq.current) return;
      setData(value);
      setError(null);
    } catch (e) {
      if (mine !== seq.current) return;
      setError(toError(e, 'Request failed'));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [api]);

  const enabled = !!fetcher;
  const initialRef = useRef(initial);
  const resetOnKey = !!options.resetOnKey;
  useEffect(() => {
    // Any response still in flight belongs to the old key: drop it.
    seq.current++;
    if (resetOnKey) setData(initialRef.current);
    if (!api || !enabled) return;
    setLoading(true);
    void refetch();
  }, [api, key, enabled, resetOnKey, refetch]);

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

// ----- useTask -----

export interface UseTaskResult extends Loadable {
  task: TaskDetail | null;
  live: TaskLiveMode;
  /** Answer this task's (or a smaller task's) question; refetches after. */
  answer: (callId: string, answer: QuestionAnswer) => Promise<void>;
  /** Stop the task and the smaller tasks under it; refetches after. */
  cancel: () => Promise<void>;
}

const FILE_LINK_REFRESH_MS = 10 * 60_000;

/** One task with its smaller tasks, live. `null` id loads nothing. */
export function useTask(taskId: string | null | undefined, options: TaskLiveOptions = {}): UseTaskResult {
  const { data, setData, loading, error, refetch, api } = useLoad<TaskDetail | null>(
    taskId ? (a) => a.getTaskDetail(taskId) : null,
    taskId ?? '',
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
  return { task: data, loading, error, refetch, live, answer, cancel };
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

const ZERO_COUNTS: TaskCounts = { queued: 0, working: 0, needsInput: 0, done: 0, failed: 0, canceled: 0 };

export interface UseTaskCountsResult extends Loadable {
  counts: TaskCounts;
  /** queued + working + needsInput. */
  open: number;
  live: TaskLiveMode;
}

/** The caller's tasks by state, live (`GET /v1/runs/counts`). */
export function useTaskCounts(options: UseTasksOptions & TaskCountsQuery = {}): UseTaskCountsResult {
  const { enabled = true, startedOnly = false, startedBy } = options;
  const { data, loading, error, refetch } = useLoad<TaskCounts>(
    enabled
      ? (api) => api.getTaskCounts({ ...(startedOnly ? { startedOnly } : {}), ...(startedBy ? { startedBy } : {}) })
      : null,
    `counts:${startedOnly}:${startedBy ?? ''}`,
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
