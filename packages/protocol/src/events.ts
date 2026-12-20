/**
 * What `SubscribeToThread` streams.
 *
 * A `ThreadEvent` is ours: a cursor to resume from, the thread, the sequence
 * number where the event has one, the time, and exactly one of
 *
 * - `a2a`: an A2A `StreamResponse`, unchanged;
 * - `change`: something other than a new message (an edit, a delete, a
 *   reaction, a pin, someone typing);
 * - `reset`: the cursor the reader gave is older than the log, so what it holds
 *   may be stale and it must read again from the methods;
 * - `lagged`: the reader fell behind, the stream closes after this, and it must
 *   page what it missed.
 *
 * `SendStreamingMessage` and `SubscribeToTask` stream plain `StreamResponse`s.
 */
import { partSchema, streamResponseSchema, type Part, type StreamResponse } from './a2a';
import { revisionsSchema, type RevisionsData } from './extensions';
import { arr, bool, int, obj, oneOf, opt, str, ShapeError, type JsonValue, type Schema } from './schema';

/** The four changes revisions/v1 names. Each has its own `seq` in the thread. */
export const MESSAGE_CHANGE_TYPES = ['message_edited', 'message_deleted', 'reaction', 'pin'] as const;
export type MessageChangeType = (typeof MESSAGE_CHANGE_TYPES)[number];

/**
 * A change to one message. It carries the message's revisions as they are
 * after the change, so a reader settles by `rev` and not by arrival order.
 */
export interface MessageChange {
  type: MessageChangeType;
  messageId: string;
  revisions: RevisionsData;
  /** `message_edited`: the new parts. */
  parts?: Part[];
  /** `reaction`: the emoji, who, and whether it was taken away. */
  emoji?: string;
  memberId?: string;
  remove?: boolean;
}

/** Someone is typing. It has no `seq` and is never replayed. */
export interface TypingChange {
  type: 'typing';
  memberId: string;
}

/** A change this version does not know. A reader keeps it and reads again what it shows. */
export interface OtherChange {
  type: string;
  [key: string]: JsonValue | undefined;
}

export type Change = MessageChange | TypingChange | OtherChange;

export function isMessageChange(change: Change): change is MessageChange {
  return MESSAGE_CHANGE_TYPES.some((t) => t === change.type);
}

export function isTypingChange(change: Change): change is TypingChange {
  return change.type === 'typing';
}

export interface ThreadEvent {
  /** Opaque. Give the last one back to resume. Also the SSE `id`. */
  cursor: string;
  contextId: string;
  /** The event's place in its thread. Absent where it has none (typing, reset, lagged). */
  seq?: number;
  /** RFC 3339. */
  at: string;
  a2a?: StreamResponse;
  change?: Change;
  reset?: Record<string, never>;
  lagged?: Record<string, never>;
}

export const THREAD_EVENT_KEYS = ['a2a', 'change', 'reset', 'lagged'] as const;
export type ThreadEventKind = (typeof THREAD_EVENT_KEYS)[number];

export function threadEventKind(event: ThreadEvent): ThreadEventKind {
  const kind = THREAD_EVENT_KEYS.find((k) => event[k] !== undefined);
  if (kind === undefined) throw new ShapeError('', 'a ThreadEvent with none of a2a, change, reset, lagged');
  return kind;
}

const messageChangeSchema = obj<MessageChange>('message change', {
  type: oneOf('message change type', MESSAGE_CHANGE_TYPES),
  messageId: str,
  revisions: revisionsSchema,
  parts: opt(arr(partSchema)),
  emoji: opt(str),
  memberId: opt(str),
  remove: opt(bool),
});
const typingChangeSchema = obj<TypingChange>('typing change', {
  type: oneOf('typing', ['typing']),
  memberId: str,
});

export const changeSchema: Schema<Change> = {
  name: 'change',
  read(value, path, ctx) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ShapeError(path, 'expected a change');
    const type = (value as { type?: unknown }).type; // eslint-disable-line @typescript-eslint/consistent-type-assertions
    if (typeof type !== 'string') throw new ShapeError(path ? `${path}.type` : 'type', 'a change has no "type"');
    if (MESSAGE_CHANGE_TYPES.some((t) => t === type)) return messageChangeSchema.read(value, path, ctx);
    if (type === 'typing') return typingChangeSchema.read(value, path, ctx);
    return value as OtherChange; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};

const empty: Schema<Record<string, never>> = obj<Record<string, never>>('{}', {});

export const threadEventSchema: Schema<ThreadEvent> = obj<ThreadEvent>('ThreadEvent', {
  cursor: str,
  contextId: str,
  seq: opt(int),
  at: str,
  a2a: opt(streamResponseSchema),
  change: opt(changeSchema),
  reset: opt(empty),
  lagged: opt(empty),
}, { exactlyOne: [THREAD_EVENT_KEYS] });
