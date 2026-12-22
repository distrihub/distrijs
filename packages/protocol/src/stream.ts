/**
 * A stream that survives a dropped connection, a frame it cannot read and a
 * handler that throws.
 *
 * - A thread stream (`SubscribeToThread`) keeps the cursor of the last event it
 *   handed on and reconnects with it; the hub sends every kept event after it
 *   once, so nothing is lost. A cursor is an event's identity (no other event
 *   has it), so an event whose cursor was already handed on is a repeat and is
 *   skipped, however far back it is: nothing is seen twice, and the cursor
 *   never goes back. When the hub says the reader lagged, the stream stops and
 *   says so: the reader pages what it missed and subscribes again.
 * - A frame that does not decode is skipped and reported (`onProblem`), and the
 *   stream goes on: a newer hub's one unknown shape must not stop every live
 *   update. The reader reads again what the frame may have said, as after a
 *   `reset`. Only the hub's own refusal (a JSON-RPC error) ends a stream.
 * - A task stream (`SendStreamingMessage`, `SubscribeToTask`) has no cursor in
 *   A2A 1.0. It resumes the A2A way: once it knows the task's id it subscribes
 *   to that task again, which answers with the task as it is now.
 *
 * Events are handed on in the order they arrive, which within a thread is the
 * order of their `seq`.
 */
import { isTerminalTaskState, type StreamResponse } from './a2a';
import { asProtocolError, errorFromJsonRpc, localError, ProtocolError, type ReceivedError } from './errors';
import type { ThreadEvent } from './events';
import { parse, ShapeError, type Schema } from './schema';
import type { SseFrame, StreamConnection, StreamSink, Timers } from './transport';

export type StreamStatus =
  /** The first connection is being made. */
  | 'connecting'
  | 'open'
  /** The connection dropped and is being made again from the cursor. */
  | 'reconnecting'
  /** The hub said the reader fell behind. Over: page, then subscribe again. */
  | 'lagged'
  /** The hub finished the stream (a task stream whose task is done or waits). */
  | 'ended'
  /** The caller closed it. */
  | 'closed'
  /** It failed and will not be tried again. */
  | 'failed';

export interface StreamHandlers<T> {
  onEvent(item: T): void;
  onStatus?(status: StreamStatus): void;
  /** The stream failed for good. A drop that is being retried is not an error. */
  onError?(error: ProtocolError): void;
  /**
   * Something went wrong and the stream goes on: a frame did not decode and
   * was skipped (`what` is `frame`, the error's word `malformed`), or
   * `onEvent` threw (`what` is `handler`). Either way what the event said may
   * not be held: read it again from the methods.
   */
  onProblem?(error: ProtocolError, what: StreamProblem): void;
}

export type StreamProblem = 'frame' | 'handler';

export interface ThreadStreamHandlers extends StreamHandlers<ThreadEvent> {
  /** The reader fell behind; the stream is over. Also given to `onEvent`. */
  onLagged?(event: ThreadEvent): void;
  /** The cursor was older than the log; what the reader holds may be stale. Also given to `onEvent`. */
  onReset?(event: ThreadEvent): void;
}

export interface StreamHandle {
  close(): void;
  /** The cursor of the last event handed on. */
  cursor(): string | undefined;
  status(): StreamStatus;
  /** Settles when the stream is over, with how. Never rejects. */
  done: Promise<StreamStatus>;
}

export interface ReconnectOptions {
  /** How many times in a row to reconnect before giving up. Default: no limit. */
  retries?: number;
  /** The wait before the nth try in a row, from 1. Default: 0.5s doubling to 15s. */
  delayMs?(attempt: number): number;
}

export const defaultDelayMs = (attempt: number): number => Math.min(500 * 2 ** (attempt - 1), 15000);

/** One item of a stream from the `data` of its frame: a JSON-RPC response, or the item bare. */
export function decodeStreamData<T>(data: string, method: string, schema?: Schema<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw localError('malformed', `${method}: a stream frame is not JSON`, { method });
  }
  if (typeof value === 'object' && value !== null && 'jsonrpc' in value) {
    const envelope = value as { result?: unknown; error?: ReceivedError }; // eslint-disable-line @typescript-eslint/consistent-type-assertions
    if (envelope.error) throw errorFromJsonRpc(envelope.error, method);
    value = envelope.result;
  }
  if (schema === undefined) return value as T; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  try {
    return parse(schema, value);
  } catch (error) {
    throw localError('malformed', `${method}: ${error instanceof ShapeError ? error.message : String(error)}`, { method });
  }
}

export interface StreamPlan<T> {
  /** Open a connection. `cursor` is set when resuming. */
  connect(cursor: string | undefined, sink: StreamSink): StreamConnection;
  decode(frame: SseFrame): T;
  /** What an item means for the stream. */
  inspect(item: T, frame: SseFrame): { cursor?: string; duplicate?: boolean; lagged?: boolean };
  /** A frame that did not decode is being skipped: the cursor to go on from, if the frame names one. */
  skipped?(frame: SseFrame): string | undefined;
  /** The hub closed the connection: is that the end, or a drop? */
  closed(): 'ended' | 'dropped';
  /** After a drop: can it be picked up again? */
  resumable(): boolean;
}

export function runStream<T>(
  plan: StreamPlan<T>,
  handlers: StreamHandlers<T>,
  options: { reconnect?: ReconnectOptions; timers: Timers },
): StreamHandle {
  const retries = options.reconnect?.retries ?? Infinity;
  const delayMs = options.reconnect?.delayMs ?? defaultDelayMs;
  let status: StreamStatus = 'connecting';
  let cursor: string | undefined;
  let attempt = 0;
  let connection: StreamConnection | undefined;
  let timer: unknown;
  let over = false;
  let settle: (status: StreamStatus) => void = () => undefined;
  const done = new Promise<StreamStatus>((resolve) => { settle = resolve; });

  const setStatus = (next: StreamStatus) => {
    if (status === next) return;
    status = next;
    handlers.onStatus?.(next);
  };

  const finish = (how: StreamStatus, error?: ProtocolError) => {
    if (over) return;
    over = true;
    connection?.close();
    connection = undefined;
    if (timer !== undefined) options.timers.clearTimeout(timer);
    setStatus(how);
    if (error) handlers.onError?.(error);
    settle(how);
  };

  const problem = (error: ProtocolError, what: StreamProblem) => {
    try {
      handlers.onProblem?.(error, what);
    } catch {
      // Nothing more to tell.
    }
  };

  const dropped = (error?: unknown) => {
    if (over) return;
    connection?.close();
    connection = undefined;
    if (!plan.resumable() || attempt >= retries) {
      finish('failed', error instanceof ProtocolError ? error : localError('dropped', error === undefined ? 'the stream ended before it was done' : asProtocolError(error).reason));
      return;
    }
    attempt += 1;
    setStatus('reconnecting');
    timer = options.timers.setTimeout(() => {
      timer = undefined;
      if (!over) open();
    }, delayMs(attempt));
  };

  const open = () => {
    const mine: { connection?: StreamConnection } = {};
    const current = () => !over && connection === mine.connection;
    const sink: StreamSink = {
      onOpen(response) {
        if (current() && response.status >= 200 && response.status < 300) setStatus('open');
      },
      onFrame(frame) {
        if (!current()) return;
        let item: T;
        try {
          item = plan.decode(frame);
        } catch (error) {
          const failure = asProtocolError(error);
          // The hub answered with an error: that is its last word.
          if (failure.code !== undefined) {
            finish('failed', failure);
            return;
          }
          // A frame this version cannot read. Go past it, say so, and stay open.
          const past = plan.skipped?.(frame);
          if (past !== undefined) cursor = past;
          attempt = 0;
          setStatus('open');
          problem(failure, 'frame');
          return;
        }
        const seen = plan.inspect(item, frame);
        if (seen.duplicate) return;
        if (seen.cursor !== undefined) cursor = seen.cursor;
        attempt = 0;
        setStatus('open');
        try {
          handlers.onEvent(item);
        } catch (error) {
          // The reader's own failure must not take the stream down with it.
          problem(localError('handler', error instanceof Error ? error.message : String(error)), 'handler');
        }
        if (seen.lagged) finish('lagged');
      },
      onClose() {
        if (!current()) return;
        if (plan.closed() === 'ended') finish('ended');
        else dropped();
      },
      onError(error) {
        if (!current()) return;
        const known = error instanceof ProtocolError ? error : undefined;
        // The hub answered and said no: trying again gets the same answer.
        const refused = known !== undefined && (known.code !== undefined || (known.status !== undefined && known.status >= 400 && known.status < 500));
        if (refused) finish('failed', known);
        else dropped(error);
      },
    };
    try {
      mine.connection = plan.connect(cursor, sink);
      connection = mine.connection;
    } catch (error) {
      finish('failed', asProtocolError(error));
    }
  };

  // Let the caller hold the handle before the first event can arrive.
  void Promise.resolve().then(() => { if (!over) open(); });

  return {
    close: () => finish('closed'),
    cursor: () => cursor,
    status: () => status,
    done,
  };
}

/** How many cursors a thread stream remembers, to know a repeat. */
export const SEEN_CURSORS = 2048;

/**
 * The parts of a plan a thread stream needs beyond its connection. `from` is
 * the cursor the stream starts from, when it has one: its own event is never
 * sent again, and is a repeat if it is.
 */
export function threadPlan(method: string, schema: Schema<ThreadEvent> | undefined, from?: string): Pick<StreamPlan<ThreadEvent>, 'decode' | 'inspect' | 'skipped' | 'closed' | 'resumable'> {
  // A cursor is an event's identity, so the cursors handed on are the events handed on.
  const seen = new Set<string>();
  const order: string[] = [];
  const remember = (cursor: string) => {
    if (seen.has(cursor)) return;
    seen.add(cursor);
    order.push(cursor);
    if (order.length > SEEN_CURSORS) seen.delete(order.shift() ?? '');
  };
  if (from !== undefined) remember(from);
  return {
    decode: (frame) => decodeStreamData<ThreadEvent>(frame.data, method, schema),
    inspect(event, frame) {
      const next = typeof event.cursor === 'string' && event.cursor !== '' ? event.cursor : frame.id;
      if (next === undefined) return { lagged: event.lagged !== undefined };
      if (seen.has(next)) return { duplicate: true };
      remember(next);
      return { cursor: next, lagged: event.lagged !== undefined };
    },
    skipped(frame) {
      // The SSE id is the cursor: the next connection starts after the frame that could not be read.
      if (frame.id === undefined || frame.id === '') return undefined;
      remember(frame.id);
      return frame.id;
    },
    // A thread stream has no end of its own: a close is always a drop.
    closed: () => 'dropped',
    resumable: () => true,
  };
}

/** What a task stream has learnt so far: which task, and whether the hub may now end the stream. */
export interface TaskStreamProgress {
  taskId?: string;
  mayEnd: boolean;
}

export function trackTaskStream(progress: TaskStreamProgress, item: StreamResponse): void {
  const taskId = item.task?.id ?? item.statusUpdate?.taskId ?? item.artifactUpdate?.taskId ?? item.message?.taskId;
  if (taskId !== undefined && taskId !== '') progress.taskId = taskId;
  const state = item.task?.status.state ?? item.statusUpdate?.status.state;
  if (item.message !== undefined) {
    // A bare Message is the whole answer: there is no task to wait for.
    progress.mayEnd = true;
  } else if (state !== undefined) {
    progress.mayEnd = isTerminalTaskState(state) || state === 'TASK_STATE_INPUT_REQUIRED' || state === 'TASK_STATE_AUTH_REQUIRED';
  }
}
