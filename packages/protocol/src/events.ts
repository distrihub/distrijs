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
 * A message and every change but `typing` and `read` take the next `seq` of
 * their thread; a status update, an artifact update, `typing`, `read`, `reset`
 * and `lagged` take none, so reading a thread makes nothing unread in it. Every
 * event has a cursor no other event has: a cursor is opaque, and a client only
 * keeps it and sends it back. A resume sends every kept event after that cursor
 * once, in the order first sent, and never the event of the cursor itself;
 * `typing` is not kept, and its cursor resumes from the last kept event before
 * it; the cursor of a `reset` or a `lagged` resumes after the newest event there
 * was when it was sent.
 *
 * `SendStreamingMessage` and `SubscribeToTask` stream plain `StreamResponse`s.
 */
import {
  changeSchema as wireChangeSchema, threadEventSchema as wireThreadEventSchema,
  type Change, type Message, type RevisionsData, type Thread, type ThreadEvent, type ThreadMember,
} from './generated/wire';
import { ShapeError, struct, type JsonValue, type Schema } from './schema';

/**
 * `Change` is a change with every field it may carry; which are there is by
 * `type`, which is one of `CHANGE_TYPES` or a type this version does not know.
 */
export { laggedSchema, resetSchema, type Change, type Lagged, type Reset, type ThreadEvent } from './generated/wire';

/** The types of change the contract names. More may be added: a reader skips a type it does not know and reads the thread again. */
export const CHANGE_TYPES = [
  'message_edited', 'message_deleted', 'reaction', 'pin', 'member_joined', 'member_left', 'thread_updated', 'read', 'typing',
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** `message_edited`: the Message as it now is, with its sender, seq and revisions. */
export interface MessageEditedChange extends Change {
  type: 'message_edited';
  message: Message;
}

/** `message_deleted`, `reaction`, `pin`: that message's revisions/v1 after the change, as the reader sees it. */
export interface MessageRevisedChange extends Change {
  type: 'message_deleted' | 'reaction' | 'pin';
  messageId: string;
  revisions: RevisionsData;
}

/** `member_joined`, `member_left`: thread/v1's Member object. */
export interface MembershipChange extends Change {
  type: 'member_joined' | 'member_left';
  member: ThreadMember;
}

/** `thread_updated`. */
export interface ThreadUpdatedChange extends Change {
  type: 'thread_updated';
  thread: Thread;
}

/** `read`: a member read on; how far is in the hub's read state. `typing`: never replayed. Neither has a `seq`. `memberId` is who did it. */
export interface MemberChange extends Change {
  type: 'read' | 'typing';
  memberId: string;
}

export type KnownChange = MessageEditedChange | MessageRevisedChange | MembershipChange | ThreadUpdatedChange | MemberChange;

/** What a change of each type carries. The contract says it in words (revision 2, R6); its JSON Schema does not. */
const CARRIES: { [T in ChangeType]: readonly (keyof Change)[] } = {
  message_edited: ['message'],
  message_deleted: ['messageId', 'revisions'],
  reaction: ['messageId', 'revisions'],
  pin: ['messageId', 'revisions'],
  member_joined: ['member'],
  member_left: ['member'],
  thread_updated: ['thread'],
  read: ['memberId'],
  typing: ['memberId'],
};

const knownChangeSchema: Schema<KnownChange> = {
  name: wireChangeSchema.name,
  read(value, path, ctx) {
    const change = struct.read(value, path, ctx);
    const type = String(change.type);
    if (!isKnownChangeType(type)) throw new ShapeError(path ? `${path}.type` : 'type', `no change is of type "${type}"`);
    for (const key of CARRIES[type]) {
      if (change[key] === undefined) throw new ShapeError(path ? `${path}.${key}` : key, `a ${type} change has no "${key}"`);
    }
    return wireChangeSchema.read(value, path, ctx) as KnownChange; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};

/** Whether a change's type is one this version knows. */
export function isKnownChangeType(type: string): type is ChangeType {
  return Object.prototype.hasOwnProperty.call(CARRIES, type);
}

/**
 * A change of a type this version knows, with the fields that type carries:
 * `undefined` for an unknown type and for a known one that does not carry
 * them. A reader that gets `undefined` skips the change and reads the thread
 * again.
 */
export function knownChange(change: Change | { [key: string]: JsonValue | undefined }): KnownChange | undefined {
  if (typeof change.type !== 'string' || !isKnownChangeType(change.type)) return undefined;
  try {
    return knownChangeSchema.read(change, '', { unknown: [] });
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
    const type = struct.read(value, path, ctx).type;
    if (typeof type !== 'string') throw new ShapeError(path ? `${path}.type` : 'type', 'a change has no "type"');
    if (isKnownChangeType(type)) return knownChangeSchema.read(value, path, ctx);
    return value as Change; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};

export const THREAD_EVENT_KEYS = ['a2a', 'change', 'reset', 'lagged'] as const;
export type ThreadEventKind = (typeof THREAD_EVENT_KEYS)[number];

export function threadEventKind(event: ThreadEvent): ThreadEventKind {
  const kind = THREAD_EVENT_KEYS.find((k) => event[k] !== undefined);
  if (kind === undefined) throw new ShapeError('', 'a ThreadEvent with none of a2a, change, reset, lagged');
  return kind;
}

/** The generated schema reads any change; this one holds a change to what its type carries. */
export const threadEventSchema: Schema<ThreadEvent> = {
  name: wireThreadEventSchema.name,
  read(value, path, ctx) {
    const { change, ...rest } = struct.read(value, path, ctx);
    if (change === undefined) return wireThreadEventSchema.read(value, path, ctx);
    changeSchema.read(change, path ? `${path}.change` : 'change', ctx);
    // The change is read; the rest is the generated schema's, which needs to see that there is one.
    wireThreadEventSchema.read({ ...rest, change: { type: '' } }, path, ctx);
    return value as ThreadEvent; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};
