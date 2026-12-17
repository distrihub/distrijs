/**
 * One poller per resource across a person's tabs.
 *
 * The server counts every tab of one person in one bucket (see
 * `rate-limit.ts`), so two tabs polling the same list spend it twice for one
 * answer. A {@link SharedPoller} makes one tab the leader for a key (a Web
 * Lock, `navigator.locks`): only it polls, and it hands every answer to the
 * others over a `BroadcastChannel`. When the leader's tab closes, the lock
 * passes to another tab, which polls from then on.
 *
 * Where either API is missing (an old browser, React Native, a test), each
 * tab polls on its own (`solo`), and never while its page is hidden: it
 * catches up once when the page shows again.
 *
 * Every poll waits out a rate limit (`rateLimitedForMs`, a 429's
 * `Retry-After`), and polls never stack: one runs at a time, and the asks
 * that come while it runs make one more.
 */
import { defaultChannelFactory, retryAfterOfError, type ChannelFactory, type ChannelLike } from './rate-limit';

/** The part of `navigator.locks` the poller uses (tests pass a fake). */
export interface LockManagerLike {
  request(name: string, options: { signal?: AbortSignal }, callback: (lock: unknown) => Promise<unknown>): Promise<unknown>;
}

/** Whether the page is hidden, and when that changes (`document` in a browser). */
export interface VisibilityLike {
  hidden(): boolean;
  onChange(listener: () => void): () => void;
}

export interface SharedPollerEnv {
  /** Default `navigator.locks` where there is one; null: never shared. */
  locks?: LockManagerLike | null;
  /** Default `BroadcastChannel`; a factory that returns null: never shared. */
  channel?: ChannelFactory;
  /** Default `document`'s visibility; null: always visible. */
  visibility?: VisibilityLike | null;
}

export interface SharedPollerOptions<T> {
  /** The resource, the same in every tab that may share it (include the person and workspace). */
  key: string;
  /** Wait between polls (ms). */
  intervalMs: number;
  /** One poll. Its answer must survive `structuredClone` (it is posted to the other tabs). */
  fetch: () => Promise<T>;
  /** Every answer, this tab's own or another tab's. */
  onData: (data: T) => void;
  onError?: (error: unknown) => void;
  /** Whether to poll again after this answer (default yes). No: idle until {@link SharedPoller.refresh}. */
  keepPolling?: (data: T) => boolean;
  /** How long the client is still rate limited for (ms): the next poll waits it out. */
  rateLimitedForMs?: () => number;
  env?: SharedPollerEnv;
}

export type SharedPollerRole = 'leader' | 'follower' | 'solo' | 'stopped';

type Message<T> = { type: 'data'; data: T } | { type: 'want' } | { type: 'poll' };

function browserVisibility(): VisibilityLike | null {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return null;
  return {
    hidden: () => document.visibilityState === 'hidden',
    onChange: (listener) => {
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    },
  };
}

function browserLocks(): LockManagerLike | null {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  return locks && typeof locks.request === 'function' ? locks : null;
}

export class SharedPoller<T> {
  role: SharedPollerRole = 'stopped';
  private readonly locks: LockManagerLike | null;
  private readonly channelFactory: ChannelFactory;
  private readonly visibility: VisibilityLike | null;
  private channel: ChannelLike | null = null;
  private abort?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private again = false;
  private lastData?: { data: T };
  private lastPollAt = 0;
  /** The last answer said stop polling: no timer until a refresh (or a tab asks). */
  private resting = false;
  private offVisibility?: () => void;
  /** Resolves the leader's lock callback (gives the lock back) on stop. */
  private releaseLock?: () => void;

  constructor(private readonly options: SharedPollerOptions<T>) {
    const env = options.env ?? {};
    this.locks = env.locks !== undefined ? env.locks : browserLocks();
    this.channelFactory = env.channel ?? defaultChannelFactory;
    this.visibility = env.visibility !== undefined ? env.visibility : browserVisibility();
  }

  start(): void {
    if (this.role !== 'stopped') return;
    this.abort = new AbortController();
    const channel = this.locks ? this.channelFactory(`distri-poll:${this.options.key}`) : null;
    if (!this.locks || !channel) {
      channel?.close();
      this.startSolo();
      return;
    }
    this.channel = channel;
    channel.addEventListener('message', this.onMessage);
    const abort = this.abort;
    // Until the lock is ours, this tab follows: ask the leader for what it has.
    this.role = 'follower';
    this.post({ type: 'want' });
    this.locks
      .request(`distri-poll:${this.options.key}`, { signal: abort.signal }, () => {
        if (abort.signal.aborted) return Promise.resolve();
        this.role = 'leader';
        this.resting = false;
        void this.pollNow();
        return new Promise<void>((resolve) => {
          this.releaseLock = resolve;
        });
      })
      .catch(() => {
        // aborted while waiting for the lock: stopped
      });
  }

  stop(): void {
    if (this.role === 'stopped') return;
    this.role = 'stopped';
    this.abort?.abort();
    this.abort = undefined;
    this.clearTimer();
    this.releaseLock?.();
    this.releaseLock = undefined;
    this.offVisibility?.();
    this.offVisibility = undefined;
    if (this.channel) {
      this.channel.removeEventListener('message', this.onMessage);
      this.channel.close();
      this.channel = null;
    }
  }

  /** Poll now (a follower asks the leader), and keep polling if it had stopped. */
  refresh(): Promise<void> {
    if (this.role === 'stopped') return Promise.resolve();
    this.resting = false;
    if (this.role === 'follower') {
      this.post({ type: 'poll' });
      return Promise.resolve();
    }
    return this.pollNow();
  }

  private startSolo(): void {
    this.role = 'solo';
    this.offVisibility = this.visibility?.onChange(() => {
      if (this.role !== 'solo') return;
      if (this.visibility!.hidden()) {
        this.clearTimer();
        return;
      }
      // Shown again: catch up once if a poll is due, else wait out the rest.
      if (this.resting) return;
      const due = this.lastPollAt + this.options.intervalMs - Date.now();
      if (due <= 0) void this.pollNow();
      else this.schedule(due);
    });
    void this.pollNow();
  }

  private onMessage = (event: { data: unknown }): void => {
    const msg = event.data as Message<T> | null;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'data' && this.role === 'follower') {
      this.deliver(msg.data);
    } else if (this.role === 'leader' && (msg.type === 'want' || msg.type === 'poll')) {
      if (msg.type === 'want' && this.lastData) {
        // A tab joined: what the leader has is enough, until the next poll.
        this.post({ type: 'data', data: this.lastData.data });
        if (!this.resting) return;
      }
      this.resting = false;
      void this.pollNow();
    }
  };

  private post(message: Message<T>): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // a closed channel, or data that cannot be cloned: the other tabs poll on their own when they lead
    }
  }

  private deliver(data: T): void {
    try {
      this.options.onData(data);
    } catch (e) {
      this.options.onError?.(e);
    }
  }

  private polls(): boolean {
    return this.role === 'leader' || this.role === 'solo';
  }

  /** One poll, unless one runs (then one more after it), or a rate limit holds (then when it ends). */
  private pollNow(): Promise<void> {
    if (!this.polls()) return Promise.resolve();
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    const limited = this.options.rateLimitedForMs?.() ?? 0;
    if (limited > 0) {
      this.schedule(limited);
      return Promise.resolve();
    }
    this.clearTimer();
    this.inFlight = this.pollOnce().finally(() => {
      this.inFlight = undefined;
      if (this.again && this.polls()) {
        this.again = false;
        void this.pollNow();
      }
    });
    return this.inFlight;
  }

  private async pollOnce(): Promise<void> {
    this.lastPollAt = Date.now();
    let next = this.options.intervalMs;
    try {
      const data = await this.options.fetch();
      if (!this.polls()) return;
      this.lastData = { data };
      this.deliver(data);
      this.post({ type: 'data', data });
      if (this.options.keepPolling && !this.options.keepPolling(data)) {
        this.resting = true;
        return;
      }
    } catch (e) {
      if (!this.polls()) return;
      this.options.onError?.(e);
      // A 429: not before its Retry-After; any other failure: the usual wait.
      const asked = retryAfterOfError(e);
      if (asked !== undefined) next = Math.max(next, asked);
    }
    if (this.again) return;
    this.schedule(next);
  }

  private schedule(ms: number): void {
    this.clearTimer();
    if (!this.polls()) return;
    if (this.role === 'solo' && this.visibility?.hidden()) {
      // A hidden tab polls nothing; it catches up when shown.
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pollNow();
    }, Math.max(0, ms));
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
