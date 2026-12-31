import { useEffect, useRef, useState } from 'react';
import { backgroundCredentialKey, compareCredentialKeys, rateLimitedForMs, type DistriClient, type TaskEvent } from '@distri/core';
import { useTaskApi, type TaskApi } from './TaskApiContext';

/** How the lists stay current: the live stream, or polling while it is down. */
export type TaskLiveMode = 'connecting' | 'live' | 'polling';

/** A live event, or `null` for a polling tick (refetch everything). */
type Listener = (event: TaskEvent | null) => void;

export interface TaskLiveOptions {
  /** Poll interval while the stream is down and the page is visible (ms, default 10 000). */
  pollMs?: number;
  /**
   * Poll interval while the stream is down and the page is hidden (ms, default
   * 60 000; 0 stops polling while hidden). When the page shows again the hub
   * ticks once to catch up, if a visible interval has passed, and polls every
   * `pollMs` again.
   */
  hiddenPollMs?: number;
  /** Wait before reopening the stream after it failed (ms, default 30 000). */
  retryMs?: number;
  /** Longest a burst of events holds a refetch back (ms, default 1 500): the debounce fires by then. */
  maxWaitMs?: number;
  /** At most one refetch per this many ms for the events a filter marks `'slow'` (ms, default 3 000). */
  slowMs?: number;
}

/**
 * One `/v1/events` stream per task API, shared by every hook on the page and
 * closed when the last one unmounts. When the stream cannot be opened (or
 * drops with an error) the hub polls: each listener gets a `null` tick
 * every `pollMs`, and the stream is retried every `retryMs`. While the page
 * is hidden it polls every `hiddenPollMs` instead (60 s, or not at all), and
 * catches up with one tick when the page shows again.
 *
 * A stream signs in once, when it opens. When the API's credentials change in
 * place (`setTokens` with another person, another workspace), the hub drops
 * whatever the old stream still brings and opens a new one, signed in as the
 * new person (at the next subscribe or event, or at {@link reopen}).
 */
export class TaskEventHub {
  private listeners = new Set<Listener>();
  private modeListeners = new Set<(mode: TaskLiveMode) => void>();
  private abort?: AbortController;
  private pollTimer?: ReturnType<typeof setInterval>;
  /** Polling (the stream is down), whether or not a timer runs now (none while hidden with `hiddenPollMs` 0). */
  private polling = false;
  /** When the last polling tick (or the start of polling) was. */
  private lastTickAt = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** The one tick held back by a rate limit, sent when it ends. */
  private limitTimer?: ReturnType<typeof setTimeout>;
  /** Wait before reopening a stream the server closed; doubles while it keeps closing. */
  private reopenMs = 1000;
  mode: TaskLiveMode = 'connecting';
  /** The last stream cursor seen; a reopened stream resumes after it. */
  private lastEventId?: string;
  /** The credential key the open stream signed in with (undefined while none is open). */
  private openKey?: string;
  /** Signed out: no stream until {@link reopen} (a sign-in). */
  private paused = false;

  constructor(
    private readonly api: TaskApi,
    private readonly options: Required<Pick<TaskLiveOptions, 'pollMs' | 'retryMs'>> & Pick<TaskLiveOptions, 'hiddenPollMs'>,
  ) {}

  /**
   * The credential key (`backgroundCredentialKey`) the stream now open signed in
   * with; undefined while none is open.
   */
  streamKey(): string | undefined {
    return this.abort ? this.openKey : undefined;
  }

  /** Whom the API sends as now. */
  private currentKey(): string {
    return backgroundCredentialKey(this.api as Parameters<typeof backgroundCredentialKey>[0]);
  }

  /**
   * Closes the stream and opens a new one with the API's current credentials,
   * dropping its cursor (it was the previous person's); listeners refetch.
   */
  reopen(): void {
    this.paused = false;
    if (this.listeners.size === 0) return;
    this.close();
    this.lastEventId = undefined;
    this.open();
    this.emit(null);
  }

  /**
   * The person signed out: closes the stream (and its polling), drops its cursor,
   * and opens none until {@link reopen}. Listeners stay; they hear nothing more
   * from the previous person.
   */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.close();
    this.lastEventId = undefined;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.open();
    else if (this.abort && this.openKey !== undefined && compareCredentialKeys(this.openKey, this.currentKey()) === 'different') this.reopen();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.close();
    };
  }

  onMode(listener: (mode: TaskLiveMode) => void): () => void {
    this.modeListeners.add(listener);
    return () => this.modeListeners.delete(listener);
  }

  private setMode(mode: TaskLiveMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.modeListeners.forEach((l) => l(mode));
  }

  private emit(event: TaskEvent | null) {
    this.listeners.forEach((l) => {
      try {
        l(event);
      } catch {
        // one listener's failure never stops the others
      }
    });
  }

  private open() {
    this.clearTimers();
    if (this.paused) return;
    const abort = new AbortController();
    this.abort = abort;
    // Whom it signs in as is recorded when the request goes, with exactly that token.
    this.openKey = undefined;
    let key: string | undefined;
    let openedAt = 0;
    if (!this.polling) this.setMode('connecting');
    this.signIn()
      .then((signIn) => {
        if (abort.signal.aborted) return;
        key = signIn.key;
        this.openKey = key;
        return this.api.subscribeEvents(
          (ev) => {
            if (abort.signal.aborted) return;
            // A token cleared by a refresh is not known yet: the stream's own person stands.
            if (key === undefined || compareCredentialKeys(key, this.currentKey()) === 'different') {
              // Signed in as someone else since it opened: drop the event, reopen as the new person.
              this.reopen();
              return;
            }
            // A stream that carries events is healthy: the next close reopens fast.
            this.reopenMs = 1000;
            if (ev.id) this.lastEventId = ev.id;
            this.emit(ev);
          },
          {
            signal: abort.signal,
            lastEventId: this.lastEventId,
            headers: signIn.headers,
            onOpen: () => {
              if (abort.signal.aborted) return;
              openedAt = Date.now();
              const wasPolling = this.polling;
              this.stopPolling();
              this.setMode('live');
              // Catch up on what changed while the stream was down.
              if (wasPolling) this.emit(null);
            },
          },
        );
      })
      .then(
        () => {
          if (abort.signal.aborted || this.listeners.size === 0) return;
          // The server closed the stream: reopen with backoff, refetch once.
          // A stream that stayed open a while (the server ends quiet streams
          // every few minutes) was healthy: reopen fast.
          if (openedAt && Date.now() - openedAt > 30_000) this.reopenMs = 1000;
          this.setMode('connecting');
          this.emit(null);
          this.retryTimer = setTimeout(() => this.open(), this.reopenMs);
          this.reopenMs = Math.min(this.reopenMs * 2, this.options.retryMs);
        },
        () => {
          if (abort.signal.aborted || this.listeners.size === 0) return;
          // A cross-origin server that does not allow Last-Event-ID fails the
          // preflight: reopen without it (the catch-up refetch covers the gap).
          this.lastEventId = undefined;
          this.startPolling();
          this.retryTimer = setTimeout(() => this.open(), this.options.retryMs);
        },
      );
  }

  /**
   * Waits for the API's token (a refresh in progress), then names whom the stream
   * signs in as and the exact headers it goes with. An API with no managed token
   * (a fixed header, the mock) sends none of its own.
   */
  private async signIn(): Promise<{ key: string; headers: Record<string, string> }> {
    const api = this.api as Partial<Pick<DistriClient, 'ensureAccessToken' | 'getTokens' | 'workspaceId'>>;
    try {
      await api.ensureAccessToken?.();
    } catch {
      // The stream's own request reports it (and the hub polls).
    }
    let token: string | undefined;
    try {
      token = api.getTokens?.().accessToken || undefined;
    } catch {
      token = undefined;
    }
    const workspaceId = api.workspaceId;
    return {
      key: backgroundCredentialKey(api, token ?? ''),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(workspaceId ? { 'X-Workspace-Id': workspaceId } : {}),
      },
    };
  }

  private startPolling() {
    this.setMode('polling');
    if (this.polling) return;
    this.polling = true;
    this.lastTickAt = Date.now();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    this.schedulePoll();
  }

  private stopPolling() {
    this.polling = false;
    this.clearPollTimer();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private clearPollTimer() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = undefined;
  }

  /** The poll interval for the page as it is now (0: none). */
  private pollEvery(): number {
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    return hidden ? (this.options.hiddenPollMs ?? 60_000) : this.options.pollMs;
  }

  private schedulePoll() {
    this.clearPollTimer();
    const every = this.pollEvery();
    if (every <= 0) return;
    this.pollTimer = setInterval(() => this.tick(), every);
  }

  /**
   * A polling tick: every listener refetches. While the API is rate limited (a
   * 429's wait, from any request of this client or another tab of it) the
   * ticks are held back, and one goes when the wait ends: they never stack.
   */
  private tick() {
    const limited = rateLimitedForMs(this.api);
    if (limited > 0) {
      // Pause the interval; one tick when the wait ends, then the interval again.
      this.clearPollTimer();
      this.limitTimer = setTimeout(() => {
        this.limitTimer = undefined;
        if (!this.polling) return;
        this.tick();
        if (!this.limitTimer) this.schedulePoll();
      }, limited);
      return;
    }
    this.lastTickAt = Date.now();
    this.emit(null);
  }

  /** Hidden: poll every `hiddenPollMs` (or not at all). Shown: catch up once if due, then every `pollMs`. */
  private onVisibility = () => {
    if (!this.polling) return;
    const shown = document.visibilityState !== 'hidden';
    if (shown && Date.now() - this.lastTickAt >= this.options.pollMs) this.tick();
    this.schedulePoll();
  };

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private close() {
    this.abort?.abort();
    this.abort = undefined;
    this.openKey = undefined;
    this.stopPolling();
    this.clearTimers();
    this.setMode('connecting');
  }
}

const hubs = new WeakMap<object, TaskEventHub>();

/**
 * The one live stream of a task API, shared with the task hooks (made on first
 * use). `DistriProvider`'s background client tools follow it too, so a page
 * opens one `/v1/events` stream however many hooks listen.
 */
export function taskEventHubFor(api: TaskApi, options: TaskLiveOptions = {}): TaskEventHub {
  return hubFor(api, options);
}

function hubFor(api: TaskApi, options: TaskLiveOptions): TaskEventHub {
  let hub = hubs.get(api);
  if (!hub) {
    hub = new TaskEventHub(api, {
      pollMs: options.pollMs ?? 10_000,
      hiddenPollMs: options.hiddenPollMs ?? 60_000,
      retryMs: options.retryMs ?? 30_000,
    });
    hubs.set(api, hub);
  }
  return hub;
}

/**
 * What a filter says of an event: `true` refetch (debounced), `false` ignore,
 * `'slow'` refetch at most once per `slowMs` (an event that may bring a row
 * onto a page, from off it: worth a refetch, but not one per event).
 */
export type TaskLiveVerdict = boolean | 'slow';

/**
 * Calls `onChange` on every live event that `filter` accepts, and on every
 * polling tick: debounced (`debounceMs`, at most `maxWaitMs` in a burst), and
 * at most once per `slowMs` for the events the filter marks `'slow'`.
 * Returns the live mode.
 */
export function useTaskLive(
  onChange: () => void,
  options: TaskLiveOptions & { enabled?: boolean; filter?: (event: TaskEvent) => TaskLiveVerdict; debounceMs?: number } = {},
): TaskLiveMode {
  const api = useTaskApi();
  const { enabled = true, debounceMs = 250, maxWaitMs = 1500, slowMs = 3000 } = options;
  const [mode, setMode] = useState<TaskLiveMode>('connecting');
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const filterRef = useRef(options.filter);
  filterRef.current = options.filter;

  useEffect(() => {
    if (!api || !enabled) return;
    const hub = hubFor(api, options);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    /** When the first event of the burst the debounce holds arrived; 0 when none is held. */
    let burstAt = 0;
    let lastFire = 0;
    const fire = () => {
      timer = undefined;
      burstAt = 0;
      if (slowTimer) clearTimeout(slowTimer);
      slowTimer = undefined;
      lastFire = Date.now();
      onChangeRef.current();
    };
    const unsubscribe = hub.subscribe((ev) => {
      const verdict: TaskLiveVerdict = ev && filterRef.current ? filterRef.current(ev) : true;
      if (!verdict) return;
      const now = Date.now();
      if (verdict === 'slow') {
        // A refetch already on its way covers it; else one per slowMs.
        if (timer || slowTimer) return;
        slowTimer = setTimeout(fire, Math.max(debounceMs, lastFire + slowMs - now));
        return;
      }
      if (!burstAt) burstAt = now;
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, Math.min(debounceMs, burstAt + maxWaitMs - now)));
    });
    setMode(hub.mode);
    const offMode = hub.onMode(setMode);
    return () => {
      if (timer) clearTimeout(timer);
      if (slowTimer) clearTimeout(slowTimer);
      offMode();
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, enabled, debounceMs, maxWaitMs, slowMs]);

  return mode;
}
