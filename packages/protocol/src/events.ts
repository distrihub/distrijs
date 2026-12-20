/**
 * What `SubscribeToThread` streams.
 *
 * A `ThreadEvent` is ours: a cursor to resume from, the thread, the sequence
 * number where the event has one, the time, and exactly one of
 *
 * - `a2a`: an A2A `StreamResponse`, unchanged;
 * - `change`: something other than a new message (an edit, a delete, a
 *   reaction, a pin, a member joining or leaving, the thread changing, someone
 *   reading or typing);
 * - `reset`: the cursor the reader gave is older than the feed, so what it holds
 *   may be stale and it must read again from the methods;
 * - `lagged`: the reader fell behind, the stream closes after this, and it must
 *   page what it missed and subscribe again.
 *
 * A message and every change but `typing` take the next `seq` of their thread;
 * a status update, an artifact update, `typing`, `reset` and `lagged` take
 * none. Every event has a cursor no other event has: a cursor is opaque, and a
 * client only keeps it and sends it back. A resume sends every kept event after
 * that cursor once, in the order first sent, and never the event of the cursor
 * itself; `typing` is not kept, and its cursor resumes from the last kept event
 * before it.
 *
 * `SendStreamingMessage` and `SubscribeToTask` stream plain `StreamResponse`s.
 */
import { messageSchema, streamResponseSchema, type Message, type StreamResponse } from './a2a';
import { revisionsSchema, type RevisionsData } from './extensions';
import { threadMemberSchema, threadSchema, type Thread, type ThreadMember } from './model';
import { int, obj, oneOf, opt, str, ShapeError, type Fields, type JsonValue, type Schema } from './schema';

/** The types of change the contract names. More may be added: a reader skips a type it does not know and reads the thread again. */
export const CHANGE_TYPES = [
  'message_edited', 'message_deleted', 'reaction', 'pin', 'member_joined', 'member_left', 'thread_updated', 'read', 'typing',
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/**
 * A change, with every field it may carry. Which are there is by `type`:
 *
 * - `message_edited`: `message`, the Message as it now is, with its sender,
 *   seq and revisions;
 * - `message_deleted`, `reaction`, `pin`: `messageId` and `revisions`, that
 *   message's revisions/v1 after the change, as the reader sees it;
 * - `member_joined`, `member_left`: `member`, thread/v1's Member object;
 * - `thread_updated`: `thread`;
 * - `read`: `memberId`, and no `revisions`;
 * - `typing`: `memberId`.
 *
 * `memberId` is who did it.
 */
export interface Change {
  /** One of `CHANGE_TYPES`, or a type this version does not know. */
  type: string;
  messageId?: string;
  memberId?: string;
  message?: Message;
  revisions?: RevisionsData;
  member?: ThreadMember;
  thread?: Thread;
}

/** `message_edited`. */
export interface MessageEditedChange extends Change {
  type: 'message_edited';
  message: Message;
}

/** `message_deleted`, `reaction`, `pin`. */
export interface MessageRevisedChange extends Change {
  type: 'message_deleted' | 'reaction' | 'pin';
  messageId: string;
  revisions: RevisionsData;
}

/** `member_joined`, `member_left`. */
export interface MembershipChange extends Change {
  type: 'member_joined' | 'member_left';
  member: ThreadMember;
}

/** `thread_updated`. */
export interface ThreadUpdatedChange extends Change {
  type: 'thread_updated';
  thread: Thread;
}

/** `read`: a member read on; how far is in the hub's read state. `typing`: it has no `seq` and is never replayed. */
export interface MemberChange extends Change {
  type: 'read' | 'typing';
  memberId: string;
}

export type KnownChange = MessageEditedChange | MessageRevisedChange | MembershipChange | ThreadUpdatedChange | MemberChange;

const all = {
  messageId: opt(str),
  memberId: opt(str),
  message: opt(messageSchema),
  revisions: opt(revisionsSchema),
  member: opt(threadMemberSchema),
  thread: opt(threadSchema),
};

function typed<T extends Change, const K extends T['type']>(name: string, types: readonly K[], required: Partial<Fields<T>>): Schema<T> {
  // The required fields replace their optional entries: one object, every key named.
  return obj<T>(name, { type: oneOf(`${name} type`, types), ...all, ...required } as unknown as Fields<T>); // eslint-disable-line @typescript-eslint/consistent-type-assertions
}

const KNOWN: Schema<KnownChange>[] = [
  typed<MessageEditedChange, 'message_edited'>('message_edited change', ['message_edited'], { message: messageSchema }),
  typed<MessageRevisedChange, 'message_deleted' | 'reaction' | 'pin'>('message change', ['message_deleted', 'reaction', 'pin'], { messageId: str, revisions: revisionsSchema }),
  typed<MembershipChange, 'member_joined' | 'member_left'>('membership change', ['member_joined', 'member_left'], { member: threadMemberSchema }),
  typed<ThreadUpdatedChange, 'thread_updated'>('thread_updated change', ['thread_updated'], { thread: threadSchema }),
  typed<MemberChange, 'read' | 'typing'>('member change', ['read', 'typing'], { memberId: str }),
];
const SCHEMA_OF_TYPE = new Map<string, Schema<KnownChange>>([
  ['message_edited', KNOWN[0]], ['message_deleted', KNOWN[1]], ['reaction', KNOWN[1]], ['pin', KNOWN[1]],
  ['member_joined', KNOWN[2]], ['member_left', KNOWN[2]], ['thread_updated', KNOWN[3]], ['read', KNOWN[4]], ['typing', KNOWN[4]],
]);

function typeOf(value: unknown, path: string): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ShapeError(path, 'expected a change');
  const type = (value as { type?: unknown }).type; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  if (typeof type !== 'string') throw new ShapeError(path ? `${path}.type` : 'type', 'a change has no "type"');
  return type;
}

/** Whether a change's type is one this version knows. */
export function isKnownChangeType(type: string): type is ChangeType {
  return SCHEMA_OF_TYPE.has(type);
}

/**
 * A change of a type this version knows, with the fields that type carries:
 * `undefined` for an unknown type and for a known one that does not carry
 * them. A reader that gets `undefined` skips the change and reads the thread
 * again.
 */
export function knownChange(change: Change | { [key: string]: JsonValue | undefined }): KnownChange | undefined {
  const schema = typeof change.type === 'string' ? SCHEMA_OF_TYPE.get(change.type) : undefined;
  if (schema === undefined) return undefined;
  try {
    return schema.read(change, '', { unknown: [] });
  } catch {
    return undefined;
  }
}

/**
 * A change. One of a known type must carry what its type carries; one of an
 * unknown type is let through as it came, since a newer hub may send it.
 */
export const changeSchema: Schema<Change> = {
  name: 'Change',
  read(value, path, ctx) {
    const schema = SCHEMA_OF_TYPE.get(typeOf(value, path));
    if (schema !== undefined) return schema.read(value, path, ctx);
    return value as Change; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};

export interface ThreadEvent {
  /** Opaque, and no other event has it. Give the last one back to resume. Also the SSE `id`. */
  cursor: string;
  contextId: string;
  /** The event's place in its thread. Absent where it takes none (a status or artifact update, typing, reset, lagged). */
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
