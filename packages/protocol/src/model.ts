/**
 * The names of the shared core, spelt once: as the wire spells them.
 *
 * Every name is camelCase, as A2A's JSON binding, and every word is the
 * extension's (`guest`, `none`, `queued`, `delivered`, `rejected`). There is no
 * second vocabulary: what a screen calls a state (`handed over`) is a function
 * over the wire's word (`deliveryStep`), never another type.
 *
 * `Thread`, `ThreadMember`, `DeliveryUpdate` and `ReadState` are what the
 * extension methods answer. `Member`, `Participant`, `Delivery` and `Ask` are
 * the hub's rows, which control methods answer and the shared fixtures hold.
 * Nothing of a product is here: a project is a label's `scope`, and there is
 * no session, action, run or release.
 */
import type { Part, Task } from './a2a';
import {
  ask as askView, askDataSchema, deliveryModeSchema, deliveryStateSchema, elicitationStateSchema, elicitationTask,
  formOf, labelsSchema, outcomeOf, outcomeSchema, targetSchema,
  type DeliveryMode, type DeliveryState, type Elicitation, type ElicitationState, type LabelsData, type Outcome,
  type Target,
} from './extensions';
import { accepts, arr, bool, int, json, obj, oneOf, opt, str, type JsonValue, type Schema } from './schema';

export const MEMBER_KINDS = ['person', 'agent'] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/** A person or an agent. */
export interface Member {
  /** Never changes. */
  id: string;
  /** What people type to name it. Can be renamed, so nothing is keyed by it. */
  handle: string;
  kind: MemberKind;
  name: string;
  /** Where its own A2A card is served. */
  cardUrl?: string;
}

export const THREAD_KINDS = ['direct', 'group', 'channel', 'inbox', 'reply'] as const;
export type ThreadKind = (typeof THREAD_KINDS)[number];

/** An opaque scope (a product puts its own id there: a project's, for one) and tags. A label, not an entity. */
export type Labels = LabelsData;

/** A conversation: thread/v1's Thread object. It is ours, not A2A's, so its fields are typed and it has no `metadata`. */
export interface Thread {
  /** A2A's contextId. */
  id: string;
  kind: ThreadKind;
  /** Its title. Empty where a thread has none of its own (a direct thread is shown by its other member). */
  name: string;
  /** For a `reply` thread: the message it hangs off. */
  parentMessageId?: string;
  /** The newest sequence number given in this thread; 0 before its first message. */
  lastSeq: number;
  /** A closed thread takes no new message. */
  closed: boolean;
  /** Present only for a caller that activated labels/v1. */
  labels?: Labels;
}

export const THREAD_ROLES = ['owner', 'member', 'guest'] as const;
export type ThreadRole = (typeof THREAD_ROLES)[number];
export const LEVELS = ['all', 'mentions', 'none'] as const;
/** What of a thread reaches a member. */
export type Level = (typeof LEVELS)[number];

/** One member in one thread: the hub's row. */
export interface Participant {
  thread: string;
  member: string;
  role: ThreadRole;
  level: Level;
  /** Read up to and including this; 0 when nothing is read. */
  lastReadSeq: number;
  /** The thread's `lastSeq` when the member joined: it reads from the next one on. */
  joinedSeq: number;
  /** Set when the member left: it reads up to this and no further. */
  leftSeq?: number;
}

/** A member as a thread lists it: thread/v1's Member object (`ListMembers`, and a `member_joined` or `member_left` change). */
export interface ThreadMember {
  id: string;
  kind: MemberKind;
  name: string;
  role: ThreadRole;
  level: Level;
  joinedSeq: number;
  leftSeq?: number;
}

/** One message reaching one receiver: the hub's row. A message to 40 other members is one Task and 40 of these; the sender has none. */
export interface Delivery {
  message: string;
  member: string;
  state: DeliveryState;
  /** How the sender asked for it to arrive. */
  mode: DeliveryMode;
  /** How many times the hub tried to hand it over. */
  attempts: number;
  /** Why it was rejected. */
  reason?: string;
  queuedAt: string;
  deliveredAt?: string;
  readAt?: string;
  rejectedAt?: string;
}

/** One row of `GetReadState`: where the caller stands in one thread. */
export interface ReadState {
  contextId: string;
  lastReadSeq: number;
  unread: number;
  /** Unread messages that mention the caller. */
  mentions: number;
}

/** How an ask ended. */
export interface AskResolution {
  outcome: Outcome;
  /** The reply that resolved it; absent when the hub closed it (it timed out, its task ended). */
  messageId?: string;
  /** Who answered, as the hub stamped the reply's sender. */
  by?: string;
  /** The choice picked, for an ask with choices. */
  choice?: string;
  /** The form's values, for an ask with a form. */
  content?: JsonValue;
  at: string;
}

/**
 * An ask: an elicitation on a message's task, resolved once by the first valid
 * reply. The hub's row; on the wire it is an `Elicitation` in the task's
 * metadata.
 */
export interface Ask {
  /** The elicitation's id, unique within its task. */
  id: string;
  /** The task of the message that asked. */
  task: string;
  /** The message that asked: a reply names it as `replyTo`. */
  message: string;
  thread: string;
  state: ElicitationState;
  /** The question, in words. */
  prompt: string;
  mayAnswer: Target[];
  /** Only a person's reply resolves it. */
  peopleOnly: boolean;
  /** The answers offered. */
  choices?: string[];
  /** The form, as a JSON Schema. */
  form?: JsonValue;
  expiresAt?: string;
  resolution?: AskResolution;
}

export const memberSchema: Schema<Member> = obj<Member>('Member', {
  id: str,
  handle: str,
  kind: oneOf('member kind', MEMBER_KINDS),
  name: str,
  cardUrl: opt(str),
});
export const threadSchema: Schema<Thread> = obj<Thread>('Thread', {
  id: str,
  kind: oneOf('thread kind', THREAD_KINDS),
  name: str,
  parentMessageId: opt(str),
  lastSeq: int,
  closed: bool,
  labels: opt(labelsSchema),
});
export const participantSchema: Schema<Participant> = obj<Participant>('Participant', {
  thread: str,
  member: str,
  role: oneOf('thread role', THREAD_ROLES),
  level: oneOf('level', LEVELS),
  lastReadSeq: int,
  joinedSeq: int,
  leftSeq: opt(int),
});
export const threadMemberSchema: Schema<ThreadMember> = obj<ThreadMember>('ThreadMember', {
  id: str,
  kind: oneOf('member kind', MEMBER_KINDS),
  name: str,
  role: oneOf('thread role', THREAD_ROLES),
  level: oneOf('level', LEVELS),
  joinedSeq: int,
  leftSeq: opt(int),
});
export const deliverySchema: Schema<Delivery> = obj<Delivery>('Delivery', {
  message: str,
  member: str,
  state: deliveryStateSchema,
  mode: deliveryModeSchema,
  attempts: int,
  reason: opt(str),
  queuedAt: str,
  deliveredAt: opt(str),
  readAt: opt(str),
  rejectedAt: opt(str),
});
export const readStateSchema: Schema<ReadState> = obj<ReadState>('ReadState', {
  contextId: str,
  lastReadSeq: int,
  unread: int,
  mentions: int,
});
export const askResolutionSchema: Schema<AskResolution> = obj<AskResolution>('AskResolution', {
  outcome: outcomeSchema,
  messageId: opt(str),
  by: opt(str),
  choice: opt(str),
  content: opt(json),
  at: str,
});
export const askRowSchema: Schema<Ask> = obj<Ask>('Ask', {
  id: str,
  task: str,
  message: str,
  thread: str,
  state: elicitationStateSchema,
  prompt: str,
  mayAnswer: arr(targetSchema),
  peopleOnly: bool,
  choices: opt(arr(str)),
  form: opt(json),
  expiresAt: opt(str),
  resolution: opt(askResolutionSchema),
});

// ── A screen's words, as functions over the wire's ───────────────────────────

/** How far a delivery has got, in the plan's words. `interrupted` is a hand-over too: it went in at once. */
export type DeliveryStep = 'accepted' | 'handed' | 'read' | 'failed';

const STEP_OF_STATE: Record<DeliveryState, DeliveryStep> = {
  queued: 'accepted',
  delivered: 'handed',
  interrupted: 'handed',
  read: 'read',
  rejected: 'failed',
};

/** What a screen calls a delivery state. A word to draw, not a type of the protocol. */
export function deliveryStep(state: DeliveryState): DeliveryStep {
  return STEP_OF_STATE[state];
}

// ── From an elicitation to an ask ────────────────────────────────────────────

/**
 * An elicitation as the hub's `Ask` row. `message` is the message that asked;
 * `parts` are the parts of a message that carries its form, when the
 * elicitation's own `data` does not. `undefined` when the elicitation is not
 * one of ours (no ask/v1 in its metadata, or no prompt).
 */
export function askFromElicitation(
  elicitation: Elicitation,
  where: { task: string; message: string; thread: string; parts?: readonly Part[] },
): Ask | undefined {
  const ours = askView.peek(elicitation);
  const question = elicitation.data;
  if (ours === undefined || !accepts(askDataSchema, question)) return undefined;
  const result: Ask = {
    id: elicitation.elicitationId,
    task: where.task,
    message: where.message,
    thread: where.thread,
    state: elicitation.state,
    prompt: question.prompt,
    mayAnswer: ours.mayAnswer,
    peopleOnly: ours.peopleOnly,
  };
  if (question.choices !== undefined) result.choices = question.choices;
  const form = question.form ?? (where.parts ? formOf(where.parts)?.schema : undefined);
  if (form !== undefined) result.form = form;
  if (ours.expiresAt !== undefined) result.expiresAt = ours.expiresAt;
  const outcome = outcomeOf(elicitation.resolution);
  if (outcome !== undefined) {
    const messageId = elicitation.resolution?.messageId;
    result.resolution = messageId === undefined ? { ...outcome } : { ...outcome, messageId };
  }
  return result;
}

/** The elicitations of a task, from the snapshot in its metadata; none when it carries no elicitation. */
export function elicitationsOfTask(task: Task): Elicitation[] {
  return elicitationTask.peek(task)?.elicitations ?? [];
}
