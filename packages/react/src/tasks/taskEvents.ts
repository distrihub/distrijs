import { useEffect, useRef, useState } from 'react';
import type { TaskEvent } from '@distri/core';
import { useTaskApi, type TaskApi } from './TaskApiContext';

/** How the lists stay current: the live stream, or polling while it is down. */
export type TaskLiveMode = 'connecting' | 'live' | 'polling';

/** A live event, or `null` for a polling tick (refetch everything). */
type Listener = (event: TaskEvent | null) => void;

export interface TaskLiveOptions {
  /** Poll interval while the stream is down (ms, default 10 000). */
  pollMs?: number;
  /** Wait before reopening the stream after it failed (ms, default 30 000). */
  retryMs?: number;
}

/**
 * One `/v1/events` stream per task API, shared by every hook on the page and
 * closed when the last one unmounts. When the stream cannot be opened (or
 * drops with an error) the hub polls: each listener gets a `null` tick
 * every `pollMs`, and the stream is retried every `retryMs`.
 */
export class TaskEventHub {
  private listeners = new Set<Listener>();
  private modeListeners = new Set<(mode: TaskLiveMode) => void>();
  private abort?: AbortController;
  private pollTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  mode: TaskLiveMode = 'connecting';
  /** The last stream cursor seen; a reopened stream resumes after it. */
  private lastEventId?: string;

  constructor(
    private readonly api: TaskApi,
    private readonly options: Required<TaskLiveOptions>,
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.open();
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
    const abort = new AbortController();
    this.abort = abort;
    this.setMode('connecting');
    let opened = false;
    this.api
      .subscribeEvents(
        (ev) => {
          if (!opened) {
            opened = true;
            this.stopPolling();
            this.setMode('live');
          }
          if (ev.id) this.lastEventId = ev.id;
          this.emit(ev);
        },
        { signal: abort.signal, lastEventId: this.lastEventId },
      )
      .then(
        () => {
          if (abort.signal.aborted || this.listeners.size === 0) return;
          // The server closed a healthy stream: reopen soon, refetch once.
          this.emit(null);
          this.retryTimer = setTimeout(() => this.open(), 1000);
        },
        () => {
          if (abort.signal.aborted || this.listeners.size === 0) return;
          this.startPolling();
          this.retryTimer = setTimeout(() => this.open(), this.options.retryMs);
        },
      );
    // A stream that opens but stays quiet is still live; mark it so once the
    // request has not failed for a moment.
    setTimeout(() => {
      if (!abort.signal.aborted && this.abort === abort && this.mode === 'connecting' && !this.pollTimer) {
        this.setMode('live');
      }
    }, 1500);
  }

  private startPolling() {
    this.setMode('polling');
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.emit(null), this.options.pollMs);
  }

  private stopPolling() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private clearTimers() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private close() {
    this.abort?.abort();
    this.abort = undefined;
    this.stopPolling();
    this.clearTimers();
    this.setMode('connecting');
  }
}

const hubs = new WeakMap<object, TaskEventHub>();

function hubFor(api: TaskApi, options: TaskLiveOptions): TaskEventHub {
  let hub = hubs.get(api);
  if (!hub) {
    hub = new TaskEventHub(api, { pollMs: options.pollMs ?? 10_000, retryMs: options.retryMs ?? 30_000 });
    hubs.set(api, hub);
  }
  return hub;
}

/**
 * Calls `onChange` (debounced) on every live event that `filter` accepts,
 * and on every polling tick. Returns the live mode.
 */
export function useTaskLive(
  onChange: () => void,
  options: TaskLiveOptions & { enabled?: boolean; filter?: (event: TaskEvent) => boolean; debounceMs?: number } = {},
): TaskLiveMode {
  const api = useTaskApi();
  const { enabled = true, debounceMs = 250 } = options;
  const [mode, setMode] = useState<TaskLiveMode>('connecting');
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const filterRef = useRef(options.filter);
  filterRef.current = options.filter;

  useEffect(() => {
    if (!api || !enabled) return;
    const hub = hubFor(api, options);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = hub.subscribe((ev) => {
      if (ev && filterRef.current && !filterRef.current(ev)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => onChangeRef.current(), debounceMs);
    });
    setMode(hub.mode);
    const offMode = hub.onMode(setMode);
    return () => {
      if (timer) clearTimeout(timer);
      offMode();
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, enabled, debounceMs]);

  return mode;
}
