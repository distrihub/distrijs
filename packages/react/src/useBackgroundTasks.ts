import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { SharedPoller, backgroundCredentialKey, fingerprint, rateLimitedForMs, type SharedPollerEnv, type TaskSummary, type TaskSummaryStatus } from '@distri/core';
import { useDistri } from './DistriProvider';
import { useChatStoreApi, type ChatStore, type TaskState } from './stores/chatStateStore';

/** Wire statuses after which a task can never change again. */
const TERMINAL_STATUSES: ReadonlySet<TaskSummaryStatus> = new Set([
  'completed',
  'failed',
  'canceled',
]);

/**
 * Map a server {@link TaskSummaryStatus} onto the client-side
 * `TaskState.status` union:
 *
 *  - `completed` / `failed`  → identical.
 *  - `canceled`              → `'failed'` (TaskState has no canceled state;
 *                              the raw wire status is preserved in
 *                              `TaskState.metadata.remote_status`).
 *  - `input_required`        → `'running'` (non-terminal, still active).
 *  - `pending` / `running`   → identical.
 */
export function mapTaskSummaryStatus(status: TaskSummaryStatus): TaskState['status'] {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
    case 'canceled':
      return 'failed';
    case 'running':
    case 'input_required':
      return 'running';
    case 'pending':
    default:
      return 'pending';
  }
}

/**
 * Merge a batch of server {@link TaskSummary} objects into a chat store's
 * `tasks` map so the existing SubTaskTree / SubTaskCard renderers pick them
 * up. The merge is idempotent and mirrors the event path's tree wiring:
 *
 *  - `parentTaskId` is set from `parent_task_id`.
 *  - the child is appended to the parent's `childTaskIds` (dedup'd).
 *  - when the parent isn't in the store yet (e.g. a `parentTaskId`-scoped
 *    query, which excludes the root), a placeholder parent task is hydrated
 *    so `SubTaskTree` can anchor a root at it (`rootTaskId={parentTaskId}`).
 *  - `preview`, `last_event_at`, and the raw wire status (`remote_status`)
 *    are stored in `TaskState.metadata`.
 *  - fields the event path owns (title, childTaskIds, startTime) are
 *    preserved when the task already exists in the store.
 */
export function mergeTaskSummaries(store: ChatStore, summaries: TaskSummary[]): void {
  for (const summary of summaries) {
    const state = store.getState();
    const existing = state.tasks.get(summary.id);
    const isTerminal = TERMINAL_STATUSES.has(summary.status);

    state.updateTask(summary.id, {
      id: summary.id,
      parentTaskId: summary.parent_task_id ?? existing?.parentTaskId,
      childTaskIds: existing?.childTaskIds ?? [],
      title: existing?.title ?? 'Agent Run',
      status: mapTaskSummaryStatus(summary.status),
      startTime: existing?.startTime ?? summary.created_at,
      endTime: isTerminal
        ? existing?.endTime ?? summary.last_event_at ?? summary.updated_at
        : existing?.endTime,
      metadata: {
        ...existing?.metadata,
        preview: summary.preview ?? undefined,
        last_event_at: summary.last_event_at ?? undefined,
        intent: summary.intent ?? undefined,
        context_used_tokens: summary.context_used_tokens ?? undefined,
        context_window_tokens: summary.context_window_tokens ?? undefined,
        remote_status: summary.status,
      },
    });

    // Wire the child into the parent, exactly like the event path does.
    if (summary.parent_task_id) {
      const parent = store.getState().tasks.get(summary.parent_task_id);
      if (!parent) {
        // Hydrate a placeholder root so SubTaskTree(rootTaskId=parent) works
        // even when the scoped listing excludes the root. Its real status
        // arrives when its own summary is merged (same batch or later poll)
        // or when the caller hydrates it via `client.getTaskById`.
        store.getState().updateTask(summary.parent_task_id, {
          id: summary.parent_task_id,
          childTaskIds: [summary.id],
          title: 'Agent Run',
          status: 'running',
        });
      } else if (!parent.childTaskIds.includes(summary.id)) {
        store.getState().updateTask(summary.parent_task_id, {
          childTaskIds: [...parent.childTaskIds, summary.id],
        });
      }
    }
  }
}

/**
 * Whom a client polls as, for sharing a poll across tabs:
 * - `shared`: it holds a token; `key` names the person and workspace (a token's
 *   `sub`, else a fingerprint: never the token itself);
 * - `solo`: it signs in with a fixed header (or cannot say), so whom it signs in
 *   as is unknown: it polls on its own, never shared;
 * - `none`: it manages tokens and holds none (signed out, or not signed in
 *   yet): nothing is polled.
 */
export type PollIdentity = { mode: 'shared'; key: string } | { mode: 'solo' } | { mode: 'none' };

type IdentityClient = {
  credentialKey?: () => string;
  managesTokens?: () => boolean;
  getTokens?: () => { accessToken?: string };
  hasStaticAuth?: () => boolean;
  workspaceId?: string;
};

/**
 * Whom `client` polls as. Read from what the client last announced
 * (`credentialKey()`), never from the token it holds right now: a refresh
 * clears that token for a moment, and that is no sign-out. A client with no
 * auth at all (a local server, cookie auth) polls on its own.
 */
export function pollIdentity(client: unknown): PollIdentity {
  if (!client) return { mode: 'none' };
  const c = client as IdentityClient;
  let key: string;
  if (typeof c.credentialKey === 'function') {
    key = c.credentialKey();
  } else if (typeof c.getTokens === 'function') {
    let token: string | undefined;
    try {
      token = c.getTokens().accessToken || undefined;
    } catch {
      token = undefined;
    }
    key = token ? backgroundCredentialKey(c as Parameters<typeof backgroundCredentialKey>[0], token) : `${c.workspaceId ?? ''}#`;
  } else {
    return { mode: 'solo' };
  }
  const who = key.slice(key.indexOf('#') + 1);
  if (who) return { mode: 'shared', key };
  if (c.hasStaticAuth?.()) return { mode: 'solo' };
  // Manages tokens and holds none: signed out, or not signed in yet. No auth at all: alone.
  if (typeof c.managesTokens === 'function') return c.managesTokens() ? { mode: 'none' } : { mode: 'solo' };
  return { mode: 'none' };
}

function identityKeyOf(client: unknown): string {
  const identity = pollIdentity(client);
  return identity.mode === 'shared' ? `shared:${identity.key}` : identity.mode;
}

export interface UseBackgroundTasksOptions {
  /**
   * Scope the listing to the sub-tree under this task (the task itself is
   * excluded by the server; a placeholder parent is hydrated client-side).
   */
  parentTaskId?: string;
  /** Poll interval in ms while any listed task is non-terminal. Default 4000. */
  pollMs?: number;
  /** Master switch. When false, nothing is fetched. Default true. */
  enabled?: boolean;
  /**
   * Agent id used by `cancel()`. `DistriClient.cancelTask(agentId, taskId)`
   * routes through the per-agent A2A client, so cancellation is unavailable
   * until this is provided.
   */
  agentId?: string;
  /**
   * Where the poll is shared from (tests). Default: one tab of this person
   * polls a thread (a Web Lock) and the others get its answers (a
   * `BroadcastChannel`); without those APIs each tab polls, never while hidden.
   */
  pollEnv?: SharedPollerEnv;
}

export interface UseBackgroundTasksResult {
  /**
   * The tasks returned by the latest poll, read from the chat store after
   * merging (so event-path enrichments like titles are reflected).
   */
  tasks: TaskState[];
  /** Force an immediate re-fetch; re-arms polling if activity is found. */
  refresh: () => Promise<void>;
  /** Cancel a task via the A2A cancel endpoint. Requires `opts.agentId`. */
  cancel: (taskId: string) => Promise<void>;
}

/**
 * Poll the task-monitor listing (`GET /tasks?thread_id=…`) for a thread and
 * merge results into the surrounding chat store's `tasks` map so
 * SubTaskTree / SubTaskCard render background tasks alongside live ones.
 *
 * Polling model (kept deliberately simple):
 *  - one initial fetch whenever `enabled && threadId && client` holds;
 *  - re-polls every `pollMs` while at least one listed task is non-terminal
 *    (`pending` / `running` / `input_required`);
 *  - STOPS entirely once every listed task is terminal — call `refresh()`
 *    (or change `threadId` / `enabled`) to re-arm;
 *  - a failed poll logs a warning and keeps polling (transient errors); a
 *    429 waits its `Retry-After` first, and no poll goes while the client is
 *    rate limited (the server counts all of a person's tabs together);
 *  - one tab polls for all: the tabs of one person and workspace on one
 *    thread share a {@link SharedPoller} (a Web Lock picks the tab, a
 *    `BroadcastChannel` carries its answers). Without those APIs every tab
 *    polls, and a hidden tab does not;
 *  - it follows whom the client sends as ({@link pollIdentity}): another
 *    person or workspace stops the old poller (its tasks are dropped) and
 *    starts one under the new key; a sign-out stops it; before a token arrives
 *    nothing polls. A client with a fixed auth header polls on its own.
 *
 * Must be mounted inside a `ChatStoreContext` subtree (i.e. under `<Chat>` /
 * `useChat`, or an explicit `ChatStoreContext.Provider`) and a
 * `DistriProvider`.
 */
export function useBackgroundTasks(
  threadId: string | undefined,
  opts: UseBackgroundTasksOptions = {},
): UseBackgroundTasksResult {
  const { parentTaskId, pollMs = 4000, enabled = true, agentId } = opts;
  const { client } = useDistri();
  const store = useChatStoreApi();
  const [tasks, setTasks] = useState<TaskState[]>([]);
  // The active polling loop publishes its "fetch now (and re-arm)" entry
  // point here; refresh() calls through it so a manual refresh can restart
  // a stopped loop. Null when no loop is mounted (disabled / no thread).
  const tickRef = useRef<(() => Promise<void>) | null>(null);

  /** Merge one answer (this tab's poll, or another tab's) into the store. */
  const merge = useCallback(
    (summaries: TaskSummary[]) => {
      mergeTaskSummaries(store, summaries);
      const state = store.getState();
      setTasks(
        summaries
          .map((s) => state.tasks.get(s.id))
          .filter((t): t is TaskState => Boolean(t)),
      );
    },
    [store],
  );

  /** One fetch+merge pass (no loop mounted). */
  const fetchAndMerge = useCallback(async (): Promise<void> => {
    if (!client || !threadId) return;
    const asked = identityKeyOf(client);
    if (asked === 'none') return;
    const summaries = await client.listTasks({ threadId, parentTaskId });
    // Signed in as someone else (or out) while it was on its way: not theirs.
    if (identityKeyOf(client) !== asked) return;
    merge(summaries);
  }, [client, threadId, parentTaskId, merge]);

  // Whom the client sends as: the provider changes the token and the workspace in
  // place, and the client says so (onCredentialsChange).
  const [credentialTick, credentialsChanged] = useReducer((n: number) => n + 1, 0);
  /** The poller running now, and whom it polls as. */
  const running = useRef<{ poller: SharedPoller<TaskSummary[]>; identityKey: string } | null>(null);
  useEffect(() => {
    const c = client as (typeof client & { onCredentialsChange?: (l: () => void) => () => void }) | null;
    return c?.onCredentialsChange?.(() => {
      // Stop at once, before React renders: no answer for the old person is merged meanwhile.
      const now = running.current;
      if (now && now.identityKey !== identityKeyOf(client)) {
        now.poller.stop();
        running.current = null;
        setTasks([]);
      }
      credentialsChanged();
    });
  }, [client]);
  void credentialTick;
  const identityKey = identityKeyOf(client);
  const identityKeyRef = useRef(identityKey);
  identityKeyRef.current = identityKey;

  // Read once per poller: an inline object must not restart polling on every render.
  const pollEnvRef = useRef(opts.pollEnv);
  pollEnvRef.current = opts.pollEnv;
  useEffect(() => {
    if (!enabled || !client || !threadId) return;
    // Signed out, or no token yet: poll nothing, show nothing of anyone.
    if (identityKey === 'none') {
      setTasks([]);
      return;
    }
    const c = client as typeof client & { baseUrl?: string };
    const shared = identityKey.startsWith('shared:');
    // The lock and channel names carry a fingerprint, never the workspace or the person.
    const poller: SharedPoller<TaskSummary[]> = new SharedPoller<TaskSummary[]>({
      key: `background-tasks|${fingerprint(`${c.baseUrl ?? ''}|${identityKey}|${threadId}|${parentTaskId ?? ''}`)}`,
      intervalMs: pollMs,
      fetch: () => client.listTasks({ threadId, parentTaskId }),
      onData: (summaries) => {
        // Signed in as someone else since: not theirs.
        if (identityKeyOf(client) !== identityKey) return;
        merge(summaries);
      },
      onError: (err) => console.warn('[useBackgroundTasks] poll failed:', err),
      // Everything terminal: polling stops until refresh()/deps change.
      keepPolling: (summaries) => summaries.some((s) => !TERMINAL_STATUSES.has(s.status)),
      rateLimitedForMs: () => rateLimitedForMs(client),
      // Whom a fixed header signs in as is unknown: never shared with other tabs.
      env: shared ? pollEnvRef.current : { ...pollEnvRef.current, locks: null },
    });
    tickRef.current = () => poller.refresh();
    running.current = { poller, identityKey };
    poller.start();

    return () => {
      tickRef.current = null;
      poller.stop();
      if (running.current?.poller === poller) running.current = null;
      // The next person (or nobody) sees none of these tasks.
      setTasks([]);
    };
  }, [enabled, client, threadId, parentTaskId, pollMs, merge, identityKey]);

  const refresh = useCallback(async () => {
    if (tickRef.current) {
      await tickRef.current();
    } else if (identityKeyRef.current !== 'none') {
      // No active loop (disabled or unmounted deps) — one-shot fetch; never signed out.
      await fetchAndMerge();
    }
  }, [fetchAndMerge]);

  const cancel = useCallback(
    async (taskId: string) => {
      if (!client) throw new Error('useBackgroundTasks: client not available');
      if (!agentId) {
        throw new Error(
          'useBackgroundTasks: cancel() requires the `agentId` option — DistriClient.cancelTask(agentId, taskId) routes through the per-agent A2A client.',
        );
      }
      await client.cancelTask(agentId, taskId);
      await refresh();
    },
    [client, agentId, refresh],
  );

  return { tasks, refresh, cancel };
}
