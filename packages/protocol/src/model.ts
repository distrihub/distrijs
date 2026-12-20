/**
 * The names of the shared core, and the objects the hub sends for them.
 *
 * Two spellings live here on purpose, because CONTRACT.md has two:
 *
 * - The **core** types (`Member`, `Thread`, `Participant`, `Delivery`, `Ask`,
 *   `Labels`) are the Names table: its field names (`parent_message`,
 *   `last_read_seq`), its words (`reader`, `nothing`, `accepted`, `handed`,
 *   `failed`).
 * - The **wire** objects (`ThreadObject`, `MemberObject`, `DeliveryRecord`,
 *   `ReadState`) are what the extension methods return, as the extension specs
 *   spell them (`parentMessageId`, `guest`, `none`, `queued`, `delivered`,
 *   `rejected`).
 *
 * The functions at the end go from the wire to the core. Nothing of a product
 * is here: a project is a label, and there is no session, action, run or
 * release.
 */
import type { AgentCard, Part, Task } from './a2a';
import { agentCardSchema } from './a2a';
import {
  ask as askView, deliveryWireStateSchema, elicitationTask, formOf, labels as labelsView, labelsSchema, outcomeOf,
  targetSchema,
  type AskOutcome, type DeliveryWireState, type Elicitation, type LabelsData, type Target,
} from './extensions';
import { arr, bool, int, json, obj, oneOf, opt, str, struct, type JsonObject, type JsonValue, type Schema } from './schema';

// ── Core: the Names table ────────────────────────────────────────────────────

export const MEMBER_KINDS = ['person', 'agent'] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/** A person or an agent. */
export interface Member {
  /** Never changes. */
  id: string;
  /** Can be renamed. */
  handle: string;
  kind: MemberKind;
  name: string;
  card?: AgentCard;
}

export const THREAD_KINDS = ['direct', 'group', 'channel', 'inbox', 'reply'] as const;
export type ThreadKind = (typeof THREAD_KINDS)[number];

/** A project name and tags. A label, not an entity. */
export interface Labels {
  project?: string;
  tags: string[];
}

/** A conversation. Its `id` is A2A's contextId. */
export interface Thread {
  id: string;
  kind: ThreadKind;
  title: string;
  /** For a `reply` thread: the message it hangs off. */
  parent_message?: string;
  labels?: Labels;
}

export const PARTICIPANT_ROLES = ['owner', 'member', 'reader'] as const;
export type ParticipantRole = (typeof PARTICIPANT_ROLES)[number];
export const PARTICIPANT_LEVELS = ['all', 'mentions', 'nothing'] as const;
export type ParticipantLevel = (typeof PARTICIPANT_LEVELS)[number];

export interface Participant {
  thread: string;
  member: string;
  role: ParticipantRole;
  level: ParticipantLevel;
  last_read_seq: number;
}

export const DELIVERY_STATES = ['accepted', 'handed', 'read', 'failed'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** When a delivery reached each state, RFC 3339. */
export interface DeliveryTimes {
  accepted?: string;
  handed?: string;
  read?: string;
  failed?: string;
}

/** Our row per message per receiver. */
export interface Delivery {
  message: string;
  member: string;
  state: DeliveryState;
  attempts: number;
  times: DeliveryTimes;
  reason?: string;
}

/** An elicitation on a message's task, resolved once by the first valid reply. */
export interface Ask {
  /** The elicitation's id, unique within its task. */
  id: string;
  task: string;
  thread?: string;
  state: 'open' | 'resolved';
  /** An open ask that holds its task's work until it is answered. */
  blocking: boolean;
  may_answer: Target[];
  people_only: boolean;
  expires_at?: string;
  /** What is asked, as the asker wrote it. */
  data?: JsonValue;
  /** The JSON Schema of its form, when the asking message carries one. */
  form?: JsonValue;
  /** Its choices, when what is asked lists them. */
  choices?: string[];
  resolution?: {
    outcome?: AskOutcome;
    /** The reply that resolved it; absent when the hub closed it. */
    message?: string;
    data?: JsonValue;
  };
}

export const memberSchema: Schema<Member> = obj<Member>('Member', {
  id: str,
  handle: str,
  kind: oneOf('member kind', MEMBER_KINDS),
  name: str,
  card: opt(agentCardSchema),
});
export const coreLabelsSchema: Schema<Labels> = obj<Labels>('Labels', { project: opt(str), tags: arr(str) });
export const threadSchema: Schema<Thread> = obj<Thread>('Thread', {
  id: str,
  kind: oneOf('thread kind', THREAD_KINDS),
  title: str,
  parent_message: opt(str),
  labels: opt(coreLabelsSchema),
});
export const participantSchema: Schema<Participant> = obj<Participant>('Participant', {
  thread: str,
  member: str,
  role: oneOf('participant role', PARTICIPANT_ROLES),
  level: oneOf('participant level', PARTICIPANT_LEVELS),
  last_read_seq: int,
});
export const deliverySchema: Schema<Delivery> = obj<Delivery>('Delivery', {
  message: str,
  member: str,
  state: oneOf('delivery state', DELIVERY_STATES),
  attempts: int,
  times: obj<DeliveryTimes>('delivery times', { accepted: opt(str), handed: opt(str), read: opt(str), failed: opt(str) }),
  reason: opt(str),
});
export const askCoreSchema: Schema<Ask> = obj<Ask>('Ask', {
  id: str,
  task: str,
  thread: opt(str),
  state: oneOf('ask state', ['open', 'resolved']),
  blocking: bool,
  may_answer: arr(targetSchema),
  people_only: bool,
  expires_at: opt(str),
  data: opt(json),
  form: opt(json),
  choices: opt(arr(str)),
  resolution: opt(obj<NonNullable<Ask['resolution']>>('ask resolution', {
    outcome: opt(oneOf('outcome', ['accept', 'decline', 'cancel', 'timed_out'])),
    message: opt(str),
    data: opt(json),
  })),
});

// ── Wire: what the extension methods return ──────────────────────────────────

/** thread/v1's Thread object. Its labels sit in `metadata` under the labels URI. */
export interface ThreadObject {
  /** The contextId. */
  id: string;
  kind: ThreadKind;
  name: string;
  parentMessageId?: string;
  lastSeq: number;
  closed: boolean;
  metadata?: JsonObject;
}

export const WIRE_MEMBER_KINDS = ['person', 'agent', 'system'] as const;
export const WIRE_ROLES = ['owner', 'member', 'guest'] as const;
export type WireRole = (typeof WIRE_ROLES)[number];
export const WIRE_LEVELS = ['all', 'mentions', 'none'] as const;
export type WireLevel = (typeof WIRE_LEVELS)[number];

/** thread/v1's Member object: a member as one thread holds it. */
export interface MemberObject {
  id: string;
  kind: (typeof WIRE_MEMBER_KINDS)[number];
  name: string;
  role: WireRole;
  level: WireLevel;
  joinedSeq: number;
  /** A member who left reads up to here and no further. */
  leftSeq?: number;
}

/** One row of `ListDeliveries`. */
export interface DeliveryRecord {
  receiver: string;
  state: DeliveryWireState;
  at: string;
  reason?: string;
}

/** One row of `GetReadState`. */
export interface ReadState {
  contextId: string;
  lastReadSeq: number;
  unread: number;
  mentions: number;
}

export const threadObjectSchema: Schema<ThreadObject> = obj<ThreadObject>('Thread object', {
  id: str,
  kind: oneOf('thread kind', THREAD_KINDS),
  name: str,
  parentMessageId: opt(str),
  lastSeq: int,
  closed: bool,
  metadata: opt(struct),
});
export const memberObjectSchema: Schema<MemberObject> = obj<MemberObject>('Member object', {
  id: str,
  kind: oneOf('member kind', WIRE_MEMBER_KINDS),
  name: str,
  role: oneOf('role', WIRE_ROLES),
  level: oneOf('level', WIRE_LEVELS),
  joinedSeq: int,
  leftSeq: opt(int),
});
export const deliveryRecordSchema: Schema<DeliveryRecord> = obj<DeliveryRecord>('delivery record', {
  receiver: str,
  state: deliveryWireStateSchema,
  at: str,
  reason: opt(str),
});
export const readStateSchema: Schema<ReadState> = obj<ReadState>('read state', {
  contextId: str,
  lastReadSeq: int,
  unread: int,
  mentions: int,
});

// ── From the wire to the core ────────────────────────────────────────────────

export function labelsFromWire(data: LabelsData | undefined): Labels | undefined {
  if (data === undefined) return undefined;
  return data.scope === undefined ? { tags: data.tags ?? [] } : { project: data.scope, tags: data.tags ?? [] };
}

export function labelsToWire(value: Labels): LabelsData {
  return value.project === undefined ? { tags: value.tags } : { scope: value.project, tags: value.tags };
}

/** The labels of a thread or of a task. */
export function labelsOf(holder: { metadata?: JsonObject } | undefined): Labels | undefined {
  return labelsFromWire(labelsView.peek(holder));
}

export function threadFromWire(object: ThreadObject): Thread {
  const thread: Thread = { id: object.id, kind: object.kind, title: object.name };
  if (object.parentMessageId !== undefined) thread.parent_message = object.parentMessageId;
  const found = labelsOf(object);
  if (found !== undefined) thread.labels = found;
  return thread;
}

const ROLE_FROM_WIRE: Record<WireRole, ParticipantRole> = { owner: 'owner', member: 'member', guest: 'reader' };
const LEVEL_FROM_WIRE: Record<WireLevel, ParticipantLevel> = { all: 'all', mentions: 'mentions', none: 'nothing' };

export function participantFromWire(contextId: string, member: MemberObject, lastReadSeq = 0): Participant {
  return {
    thread: contextId,
    member: member.id,
    role: ROLE_FROM_WIRE[member.role],
    level: LEVEL_FROM_WIRE[member.level],
    last_read_seq: lastReadSeq,
  };
}

const STATE_FROM_WIRE: Record<DeliveryWireState, DeliveryState> = {
  queued: 'accepted',
  delivered: 'handed',
  interrupted: 'handed',
  read: 'read',
  rejected: 'failed',
};

/**
 * The core's word for a wire delivery state. `interrupted` is a hand-over too
 * (it reached the receiver, in the middle of its turn), so it reads `handed`.
 */
export function deliveryStateFromWire(state: DeliveryWireState): DeliveryState {
  return STATE_FROM_WIRE[state];
}

function choicesOf(data: JsonValue | undefined): string[] | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  const choices = data.choices;
  if (!Array.isArray(choices)) return undefined;
  return choices.every((c): c is string => typeof c === 'string') ? choices : undefined;
}

/** An elicitation as an `Ask`. `parts` are those of the asking message, where its form is. */
export function askFromElicitation(
  elicitation: Elicitation,
  where: { taskId: string; contextId?: string; parts?: readonly Part[] },
): Ask {
  const ours = askView.peek(elicitation);
  const resolved = elicitation.state === 'ELICITATION_STATE_RESOLVED';
  const result: Ask = {
    id: elicitation.elicitationId,
    task: where.taskId,
    state: resolved ? 'resolved' : 'open',
    blocking: elicitation.state === 'ELICITATION_STATE_BLOCKED',
    may_answer: ours?.mayAnswer ?? [],
    people_only: ours?.peopleOnly ?? false,
  };
  if (where.contextId !== undefined) result.thread = where.contextId;
  if (ours?.expiresAt !== undefined) result.expires_at = ours.expiresAt;
  if (elicitation.data !== undefined) result.data = elicitation.data;
  const form = where.parts ? formOf(where.parts) : undefined;
  if (form !== undefined) result.form = form.schema;
  const choices = choicesOf(elicitation.data);
  if (choices !== undefined) result.choices = choices;
  if (resolved) {
    const resolution: NonNullable<Ask['resolution']> = {};
    const outcome = outcomeOf(elicitation.resolution);
    if (outcome !== undefined) resolution.outcome = outcome;
    if (elicitation.resolution?.messageId !== undefined) resolution.message = elicitation.resolution.messageId;
    if (elicitation.resolution?.data !== undefined) resolution.data = elicitation.resolution.data;
    result.resolution = resolution;
  }
  return result;
}

/** Every ask of a task, from the snapshot in its metadata. */
export function asksOfTask(task: Task): Ask[] {
  const found = elicitationTask.peek(task);
  if (found === undefined) return [];
  return found.elicitations.map((e) => askFromElicitation(e, { taskId: task.id, contextId: task.contextId, parts: task.status.message?.parts }));
}

export { labelsSchema as wireLabelsSchema };
