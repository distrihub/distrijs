/**
 * The state an app draws from: threads with their participants and unread
 * counts, a thread's messages in order, the delivery trail of a message I
 * sent, and the asks open for me.
 *
 * It is a mirror of what the hub said, and decides nothing. Every input is
 * something the hub sent (a method's result, a stream event) or something the
 * app is about to send (a pending message). Applying the same input twice
 * changes nothing, and inputs that arrive out of order settle to the same
 * state: a message is placed by its `seq`, the higher `rev` wins (every edit,
 * delete, reaction and pin adds one), a delete is final, of two things said of
 * a delivery the later one stands (the hub may take back what never arrived, and
 * queue it again), a resolved ask stays resolved. Who may answer an ask is the
 * hub's word (`mine`), never worked out here.
 *
 * A deleted message's words are gone from every copy held: its tombstone keeps
 * who, where and when, and an ask it raised says nothing of what it asked. Where
 * a task holds several asks, which one it raised is the hub's to say
 * (`takeUnclearAsks`).
 *
 * An event it cannot apply (a change of a type this version does not know, or
 * one that does not carry what its type carries) is skipped, never thrown on:
 * `applyEvent` says so, and the session reads the thread again.
 *
 * No framework: `subscribe` and `getState` are all a view layer needs (they
 * are the two arguments of React's `useSyncExternalStore`). State objects are
 * replaced, never changed in place, and a part that did not change keeps its
 * identity.
 */
import type { Message, Metadata, StreamResponse, Task, TaskStatusUpdateEvent } from './a2a';
import type { ErrorShape } from './errors';
import { knownChange, type MessageRevisedChange, type ThreadEvent } from './events';
import {
  addressing, ADDRESSING_URI, ask as askExt, askDataSchema, askRequest, deliveryTask, deliveryUpdate, elicitationReply, elicitationTask, formOf,
  messageKindOf, outcomeOf, revisions, sender, SENDER_URI, threadMessage, THREAD_URI,
  type AskOutcome, type DeliveryCounts, type DeliveryState, type DeliveryUpdate, type Elicitation,
  type ElicitationState, type MessageKind, type Reaction, type RevisionsData, type SenderData, type Target,
} from './extensions';
import type { ReadState, Thread, ThreadMember } from './model';
import { accepts, type JsonObject, type JsonValue } from './schema';
import type { StreamStatus } from './stream';

/** Who is looking. `mine` on a message and `answeredByMe` on an ask are relative to this member. */
export interface Me {
  id: string;
}

export interface TypingMember {
  memberId: string;
  /** When the hub said so, RFC 3339. */
  at: string;
}

export interface ThreadView {
  thread: Thread;
  /** The participants, once listed. */
  members?: ThreadMember[];
  lastReadSeq: number;
  /**
   * The hub's count (`GetReadState`, `MarkRead`). Between two reads of it, a
   * message that arrives on the stream from someone else adds one: a guess to
   * draw with, which the hub's next number replaces.
   */
  unread: number;
  /** Unread messages that mention me. */
  mentions: number;
  typing: TypingMember[];
}

export type SendStatus =
  /** Shown before the hub has answered. */
  | 'sending'
  /** The hub has it. */
  | 'sent'
  /** The hub refused it, or it never got there; `error` says why. */
  | 'failed';

export interface MessageView {
  /** The messageId. */
  id: string;
  contextId: string;
  /** The message as the hub last sent it (or, while `sending`, as I wrote it). A deleted one has no parts. */
  message: Message;
  /** Its place in the thread. Absent until the hub has placed it. */
  seq?: number;
  sender?: SenderData;
  mine: boolean;
  kind: MessageKind;
  replyTo?: string;
  taskId?: string;
  status: SendStatus;
  error?: ErrorShape;
  /** 0 when the hub sent no revisions. */
  rev: number;
  editedAt?: string;
  deleted: boolean;
  reactions: Reaction[];
  pinned: boolean;
}

export interface ReceiverDelivery {
  receiver: string;
  state: DeliveryState;
  at: string;
  reason?: string;
}

/** How far a message I sent has got, in delivery/v1's states. `deliveryStep` gives a screen's word for one. */
export interface DeliveryTrail {
  messageId: string;
  taskId?: string;
  /**
   * Where it stands as a whole: the least far of its receivers, leaving out
   * those it was rejected for; `rejected` when it was rejected for all of
   * them.
   */
  state: DeliveryState;
  /** Why, when a receiver was rejected. */
  reason?: string;
  /** Each state the trail has stood at, in the order it got there. `queued` comes again when the hub took back a hand-over that never arrived. */
  steps: DeliveryState[];
  receivers: ReceiverDelivery[];
  /** The hub's own count over all receivers, when it sent one. */
  counts?: DeliveryCounts;
}

/** An ask as the hub's elicitation says it, with what the store knows beside it. */
export interface AskView {
  /** `<taskId>:<elicitationId>`. */
  key: string;
  elicitationId: string;
  /** The task of the message that asked: a reply carries it as its `taskId`. */
  taskId: string;
  contextId?: string;
  /**
   * The message that asked: a reply names it as `replyTo`. An elicitation does
   * not say it, so it is worked out: the one message of the task that asked, or
   * of several the one whose question this is. Absent while that is not plain.
   */
  messageId?: string;
  state: ElicitationState;
  /** Not resolved, as far as the hub has said. One past its `expiresAt` takes no answer although it still says so: `askTakesAnswer`. */
  open: boolean;
  /** An open ask that holds its task's work until it is answered. */
  blocking: boolean;
  /** The question, in words. */
  prompt?: string;
  choices?: string[];
  /** The JSON Schema of its form. */
  form?: JsonValue;
  mayAnswer: Target[];
  peopleOnly: boolean;
  expiresAt?: string;
  /** Whether I may answer: the hub's word. `false` until the hub has said. */
  mine: boolean;
  /** How it ended, when it is resolved. */
  outcome?: AskOutcome;
  /** The reply that resolved it; absent when the hub closed it. */
  resolvedBy?: string;
  /** Resolved by me. */
  answeredByMe: boolean;
  /** The elicitation as the hub last sent it. */
  elicitation: Elicitation;
}

/** The thread stream, as far as a screen cares. Its cursor is not here (it moves with every event): ask the session. */
export interface StreamState {
  status: StreamStatus | 'idle';
  /** The hub said this reader fell behind; missed events must be paged. */
  lagged: boolean;
  /** The hub reset the cursor; what is held may be stale until read again. */
  stale: boolean;
}

export interface ProtocolState {
  threads: { [contextId: string]: ThreadView };
  /** The threads in the hub's order, the one with the newest message first. */
  threadOrder: string[];
  /** A thread's messages by `seq`, then those still being sent. */
  messages: { [contextId: string]: MessageView[] };
  /** By messageId. */
  deliveries: { [messageId: string]: DeliveryTrail };
  /** By `AskView.key`. */
  asks: { [key: string]: AskView };
  /** The asks I may answer that nobody has answered yet. */
  openAsks: AskView[];
  stream: StreamState;
}

const RANK: Record<DeliveryState, number> = { queued: 0, delivered: 1, interrupted: 1, read: 2, rejected: 3 };
const NO_MESSAGES: MessageView[] = [];

function placeOf(view: MessageView): number {
  return view.seq ?? Infinity;
}

function sortViews(views: MessageView[]): MessageView[] {
  // Stable: messages with no seq yet keep the order they were written in.
  return views.map((v, i) => ({ v, i })).sort((a, b) => placeOf(a.v) - placeOf(b.v) || a.i - b.i).map((x) => x.v);
}

function summarise(trail: DeliveryTrail): Pick<DeliveryTrail, 'state' | 'reason'> {
  const live = trail.receivers.filter((r) => r.state !== 'rejected');
  const rejected = trail.receivers.find((r) => r.state === 'rejected');
  if (trail.receivers.length > 0) {
    if (live.length === 0) return { state: 'rejected', reason: rejected?.reason };
    const least = live.reduce((a, b) => (RANK[b.state] < RANK[a.state] ? b : a));
    return { state: least.state, reason: rejected?.reason };
  }
  const c = trail.counts;
  if (c && c.queued + c.delivered + c.read + c.rejected > 0) {
    if (c.queued > 0) return { state: 'queued' };
    if (c.delivered > 0) return { state: 'delivered' };
    if (c.read > 0) return { state: 'read' };
    return { state: 'rejected' };
  }
  return { state: trail.state, reason: trail.reason };
}

/** What stays in a tombstone's metadata: who wrote it, where it stands and whom it was for. */
const STAYS: readonly string[] = [SENDER_URI, THREAD_URI, ADDRESSING_URI];

/**
 * A deleted message: its id, its place, its sender and whom it was for. Nothing
 * of what it said (its parts, the ask it raised, another system's keys) or of
 * how it was revised.
 */
function tombstoneOf(message: Message): Message {
  const { metadata, extensions, ...rest } = message;
  delete rest.referenceTaskIds;
  const tombstone: Message = { ...rest, parts: [] };
  const kept: Metadata = Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => STAYS.includes(key)));
  if (Object.keys(kept).length > 0) tombstone.metadata = kept;
  const listed = (extensions ?? []).filter((uri) => STAYS.includes(uri));
  if (listed.length > 0) tombstone.extensions = listed;
  return tombstone;
}

/** Whether a message raises an ask. One that answers an ask does so only when it says what it asks. */
function asks(message: Message): boolean {
  return messageKindOf(message) === 'ask' && (elicitationReply.peek(message) === undefined || askRequest.peek(message) !== undefined);
}

/** An outcome without what was chosen or filled in: that there was an answer, and how it ended, stays. */
function withoutAnswer<T extends JsonObject | AskOutcome>(outcome: T): T {
  const rest = { ...outcome };
  delete rest.choice;
  delete rest.content;
  return rest;
}

/** The ask with its answer's words gone. */
function forgetAnswer(view: AskView): AskView {
  if (view.outcome === undefined || (view.outcome.choice === undefined && view.outcome.content === undefined)) return view;
  const data = view.elicitation.resolution?.data;
  const elicitation = typeof data === 'object' && data !== null && !Array.isArray(data)
    ? { ...view.elicitation, resolution: { ...view.elicitation.resolution, data: withoutAnswer(data) } }
    : view.elicitation;
  return { ...view, outcome: withoutAnswer(view.outcome), elicitation };
}

/** The ask with the words of the message that raised it gone, and what was chosen of them. */
function forgetAsk(view: AskView): AskView {
  const next = forgetAnswer(view);
  if (next.prompt === '' && next.choices === undefined && next.form === undefined) return next;
  const bare: AskView = { ...next, prompt: '', elicitation: { ...next.elicitation, data: { prompt: '' } } };
  delete bare.choices;
  delete bare.form;
  return bare;
}

/** A time of the contract (RFC 3339 in UTC, with any number of digits after the second) as text that sorts. */
function sortable(at: string): string {
  const [, second, fraction = ''] = /^(.{19})(?:\.(\d+))?/.exec(at) ?? [];
  return second === undefined ? at : `${second}.${fraction.padEnd(9, '0')}`;
}

/**
 * Whether what is said now of a delivery takes the place of what was said
 * before: the later of the two does, whatever the order they arrive in. At one
 * moment, the one further on.
 */
function supersedes(next: Pick<DeliveryUpdate, 'state' | 'at'>, held: ReceiverDelivery): boolean {
  const [a, b] = [sortable(next.at), sortable(held.at)];
  return a > b || (a === b && RANK[next.state] > RANK[held.state]);
}

/** What the store did with an event: applied it, or could not and the thread must be read again. */
export type EventOutcome = 'applied' | 'reread';

export class ProtocolStore {
  readonly me: Me;
  private state: ProtocolState = {
    threads: {},
    threadOrder: [],
    messages: {},
    deliveries: {},
    asks: {},
    openAsks: [],
    stream: { status: 'idle', lagged: false, stale: false },
  };
  private readonly listeners = new Set<() => void>();
  /** Where each message is. */
  private readonly threadOfMessage = new Map<string, string>();
  private readonly messageOfTask = new Map<string, string>();
  /** The messages that asked, by their task (one task can hold several asks), each with its question when it is known. */
  private readonly askingOfTask = new Map<string, Map<string, string | undefined>>();
  /** Asks whose `mine` the hub has said. */
  private readonly mineSaid = new Set<string>();
  /** Ids of messages I sent, to know my own reply when it resolves an ask. */
  private readonly sentByMe = new Set<string>();
  /** Messages that were deleted. */
  private readonly deleted = new Set<string>();
  /** Asks whose own message was deleted: none of their words is kept, whatever copy comes later. */
  private readonly wordless = new Set<string>();
  /** Threads where a deleted message may have raised one of several asks: which, the hub's own copies say. */
  private readonly unclearAsks = new Set<string>();
  /** Changes that arrived before their message. */
  private readonly earlyChanges = new Map<string, MessageRevisedChange[]>();
  /** Delivery states that arrived before the task was tied to its message. */
  private readonly earlyDeliveries = new Map<string, DeliveryUpdate[]>();

  constructor(me: Me) {
    this.me = me;
  }

  getState = (): ProtocolState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(patch: Partial<ProtocolState>): void {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  // ── Threads ────────────────────────────────────────────────────────────────

  /** The hub's list of my threads, in its order. Threads it no longer lists are dropped. */
  setThreads(threads: Thread[]): void {
    const next: ProtocolState['threads'] = {};
    for (const thread of threads) next[thread.id] = this.threadView(thread);
    this.set({ threads: next, threadOrder: threads.map((t) => t.id) });
  }

  upsertThread(thread: Thread): void {
    const known = thread.id in this.state.threads;
    this.set({
      threads: { ...this.state.threads, [thread.id]: this.threadView(thread) },
      threadOrder: known ? this.state.threadOrder : [thread.id, ...this.state.threadOrder],
    });
  }

  private threadView(thread: Thread): ThreadView {
    const old = this.state.threads[thread.id];
    if (!old) return { thread, lastReadSeq: 0, unread: 0, mentions: 0, typing: [] };
    // A message may already have moved lastSeq past what this listing saw.
    return { ...old, thread: old.thread.lastSeq > thread.lastSeq ? { ...thread, lastSeq: old.thread.lastSeq } : thread };
  }

  private patchThread(contextId: string, patch: (view: ThreadView) => ThreadView): ProtocolState['threads'] {
    const view = this.state.threads[contextId];
    if (!view) return this.state.threads;
    return { ...this.state.threads, [contextId]: patch(view) };
  }

  setMembers(contextId: string, members: ThreadMember[]): void {
    this.set({ threads: this.patchThread(contextId, (v) => ({ ...v, members })) });
  }

  /** One member joined, left or changed. Only a list that was loaded is kept current: the rest is read when the thread is opened. */
  private putMember(contextId: string, member: ThreadMember): void {
    const view = this.state.threads[contextId];
    if (!view?.members) return;
    const at = view.members.findIndex((m) => m.id === member.id);
    const members = at === -1 ? [...view.members, member] : view.members.map((m, i) => (i === at ? member : m));
    this.set({ threads: this.patchThread(contextId, (v) => ({ ...v, members })) });
  }

  /** An event that takes a seq moves the thread's newest seq, whatever it is: an edit has one of its own. */
  private sawSeq(contextId: string, seq: number | undefined): void {
    const view = this.state.threads[contextId];
    if (seq === undefined || !view || seq <= view.thread.lastSeq) return;
    this.set({ threads: this.patchThread(contextId, (v) => ({ ...v, thread: { ...v.thread, lastSeq: seq } })) });
  }

  /** The hub's read state (`GetReadState`, or the result of `MarkRead`). */
  setReadStates(states: (Pick<ReadState, 'contextId' | 'lastReadSeq' | 'unread'> & { mentions?: number })[]): void {
    let threads = this.state.threads;
    for (const s of states) {
      const view = threads[s.contextId];
      if (!view) continue;
      // The hub's count of mentions comes only with GetReadState; reading everything clears it.
      const mentions = s.mentions ?? (s.unread === 0 ? 0 : view.mentions);
      threads = { ...threads, [s.contextId]: { ...view, lastReadSeq: s.lastReadSeq, unread: s.unread, mentions } };
    }
    this.set({ threads });
  }

  // ── Messages ───────────────────────────────────────────────────────────────

  /** Messages the hub listed (history). They do not count as unread: the hub's read state says what is. */
  addMessages(contextId: string, messages: Message[]): void {
    this.mergeMessages(contextId, messages, false);
  }

  private mergeMessages(contextId: string, incoming: Message[], live: boolean, seqOfEvent?: number): void {
    if (incoming.length === 0) return;
    const list = [...(this.state.messages[contextId] ?? NO_MESSAGES)];
    let threads = this.state.threads;
    let order = this.state.threadOrder;
    let asks = false;

    for (const message of incoming) {
      const at = list.findIndex((v) => v.id === message.messageId);
      const old = at === -1 ? undefined : list[at];
      let view = this.viewOf(contextId, message, old);
      // A client that did not activate thread/v1 still gets the place from the event's own seq.
      if (view.seq === undefined && seqOfEvent !== undefined) view = { ...view, seq: seqOfEvent };
      for (const change of this.earlyChanges.get(message.messageId) ?? []) view = this.settle(view, change);
      this.earlyChanges.delete(message.messageId);
      if (view.deleted && this.forgetWordsOf(contextId, view.id, view)) asks = true;
      if (old) list[at] = view;
      else list.push(view);
      this.threadOfMessage.set(view.id, contextId);
      // A reply that answers an ask is a message in the ask's task: the task stays tied to the message that asked.
      const answers = elicitationReply.peek(message) !== undefined;
      if (view.taskId !== undefined && !answers) this.tie(view.taskId, view.id);
      if (view.taskId !== undefined && this.noteAsking(view.taskId, message)) asks = true;
      if (view.mine) {
        this.sentByMe.add(view.id);
        asks = true;
      }

      const placedNow = view.seq !== undefined && old?.seq === undefined;
      const thread = threads[contextId];
      if (placedNow && thread && view.seq !== undefined) {
        const seq = view.seq;
        const counts = live && !view.mine && seq > thread.lastReadSeq;
        const mentioned = counts && (addressing.peek(message)?.mentions ?? []).some((m) => m.id === this.me.id);
        threads = {
          ...threads,
          [contextId]: {
            ...thread,
            thread: seq > thread.thread.lastSeq ? { ...thread.thread, lastSeq: seq } : thread.thread,
            unread: thread.unread + (counts ? 1 : 0),
            mentions: thread.mentions + (mentioned ? 1 : 0),
            typing: view.sender ? thread.typing.filter((t) => t.memberId !== view.sender?.id) : thread.typing,
          },
        };
        if (live && order[0] !== contextId) order = [contextId, ...order.filter((id) => id !== contextId)];
      }
    }

    const patch: Partial<ProtocolState> = { messages: { ...this.state.messages, [contextId]: sortViews(list) }, threads, threadOrder: order };
    this.set(asks ? { ...patch, ...this.askPatch(this.state.asks) } : patch);
  }

  private viewOf(contextId: string, message: Message, old: MessageView | undefined): MessageView {
    const rev = revisions.peek(message);
    const who = sender.peek(message) ?? old?.sender;
    const place = threadMessage.peek(message);
    const incomingRev = rev?.rev ?? 0;
    // A change that already arrived may be newer than this copy of the message.
    const newer = old !== undefined && old.rev > incomingRev;
    const deleted = (old?.deleted ?? false) || rev?.deleted === true;
    const base: MessageView = {
      id: message.messageId,
      contextId,
      // The copy of the higher rev is the message; a tombstone is the same whichever copy it was made from.
      message: deleted ? tombstoneOf(message) : newer && old ? old.message : message,
      mine: (old?.mine ?? false) || (who !== undefined && who.id === this.me.id),
      kind: messageKindOf(message),
      status: 'sent',
      rev: newer && old ? old.rev : incomingRev,
      deleted,
      reactions: newer && old ? old.reactions : rev?.reactions ?? [],
      pinned: newer && old ? old.pinned : rev?.pinned ?? false,
    };
    const seq = place?.seq ?? old?.seq;
    if (seq !== undefined) base.seq = seq;
    if (who !== undefined) base.sender = who;
    const replyTo = place?.replyTo ?? old?.replyTo;
    if (replyTo !== undefined) base.replyTo = replyTo;
    const taskId = message.taskId ?? old?.taskId;
    if (taskId !== undefined && taskId !== '') base.taskId = taskId;
    const editedAt = newer && old ? old.editedAt : rev?.editedAt;
    if (editedAt !== undefined && !deleted) base.editedAt = editedAt;
    if (deleted) {
      base.reactions = [];
      base.pinned = false;
    }
    return base;
  }

  /**
   * One change to one message. The higher `rev` wins whatever the order of
   * arrival, and a delete is final. Equal revs are the same revision, so the
   * one held stays: a change replayed late never rolls anything back.
   */
  private settle(view: MessageView, change: MessageRevisedChange): MessageView {
    const r: RevisionsData = change.revisions;
    const deletes = change.type === 'message_deleted' || r.deleted === true;
    if (deletes) {
      if (view.deleted && view.rev >= r.rev) return view;
      // A tombstone keeps its place and its sender, and nothing of what it was.
      const tombstone: MessageView = { ...view, deleted: true, rev: Math.max(view.rev, r.rev), message: tombstoneOf(view.message), reactions: [], pinned: false };
      delete tombstone.editedAt;
      return tombstone;
    }
    if (view.deleted || r.rev <= view.rev) return view;
    const next: MessageView = { ...view, rev: r.rev, reactions: r.reactions ?? [], pinned: r.pinned ?? false };
    if (r.editedAt !== undefined) next.editedAt = r.editedAt;
    return next;
  }

  private applyChange(contextId: string, change: MessageRevisedChange): void {
    const list = this.state.messages[contextId] ?? NO_MESSAGES;
    const at = list.findIndex((v) => v.id === change.messageId);
    if ((change.type === 'message_deleted' || change.revisions.deleted === true) && this.forgetWordsOf(contextId, change.messageId, at === -1 ? undefined : list[at])) {
      this.set(this.askPatch(this.state.asks));
    }
    if (at === -1) {
      // Its message has not arrived (or is not loaded): keep it for when it does.
      this.earlyChanges.set(change.messageId, [...(this.earlyChanges.get(change.messageId) ?? []), change]);
      return;
    }
    const settled = this.settle(list[at], change);
    if (settled === list[at]) return;
    const next = [...list];
    next[at] = settled;
    this.set({ messages: { ...this.state.messages, [contextId]: next } });
  }

  // ── Sending ────────────────────────────────────────────────────────────────

  /** Show a message I am sending, before the hub has answered. */
  addPending(message: Message & { contextId: string }): void {
    const contextId = message.contextId;
    if (this.threadOfMessage.has(message.messageId)) return;
    const view: MessageView = {
      id: message.messageId,
      contextId,
      message,
      mine: true,
      kind: messageKindOf(message),
      status: 'sending',
      rev: 0,
      deleted: false,
      reactions: [],
      pinned: false,
    };
    const replyTo = threadMessage.peek(message)?.replyTo;
    if (replyTo !== undefined) view.replyTo = replyTo;
    this.threadOfMessage.set(view.id, contextId);
    this.sentByMe.add(view.id);
    this.set({ messages: { ...this.state.messages, [contextId]: [...(this.state.messages[contextId] ?? NO_MESSAGES), view] } });
  }

  /**
   * The hub took the message: its one task, or (from a plain agent) a bare
   * reply. A reply that answers an ask comes back with the ask's task, which
   * is not this message's: it gets no delivery trail of its own.
   */
  sendAccepted(messageId: string, response: { task?: Task; message?: Message }): void {
    this.sentByMe.add(messageId);
    const sent = this.messageById(messageId);
    const answers = sent !== undefined && elicitationReply.peek(sent.message) !== undefined;
    this.patchMessage(messageId, (v) => {
      const next: MessageView = { ...v, status: 'sent' };
      delete next.error;
      if (response.task) next.taskId = response.task.id;
      return next;
    });
    if (!answers) {
      const old = this.state.deliveries[messageId];
      const trail: DeliveryTrail = old ?? { messageId, state: 'queued', steps: ['queued'], receivers: [] };
      this.putTrail(response.task ? { ...trail, taskId: response.task.id } : trail);
    }
    if (response.task) {
      if (!answers) this.tie(response.task.id, messageId, true);
      if (sent !== undefined) this.noteAsking(response.task.id, sent.message);
      this.applyTask(response.task);
    }
    if (response.message?.contextId) this.mergeMessages(response.message.contextId, [response.message], true);
  }

  /**
   * The send did not go through. The message stays, marked, with the error.
   * There is no delivery trail to show: a refused send made no message, task
   * or delivery on the hub (an interrupt is all or nothing).
   */
  sendFailed(messageId: string, error: ErrorShape): void {
    this.patchMessage(messageId, (v) => ({ ...v, status: 'failed', error }));
  }

  /** Take a failed message out (the app is about to send it again, or the person gave up). */
  removePending(messageId: string): void {
    const contextId = this.threadOfMessage.get(messageId);
    if (contextId === undefined) return;
    const list = this.state.messages[contextId] ?? NO_MESSAGES;
    const view = list.find((v) => v.id === messageId);
    if (!view || view.seq !== undefined) return;
    this.threadOfMessage.delete(messageId);
    const deliveries = { ...this.state.deliveries };
    delete deliveries[messageId];
    this.set({ messages: { ...this.state.messages, [contextId]: list.filter((v) => v.id !== messageId) }, deliveries });
  }

  private patchMessage(messageId: string, patch: (view: MessageView) => MessageView): void {
    const contextId = this.threadOfMessage.get(messageId);
    if (contextId === undefined) return;
    const list = this.state.messages[contextId] ?? NO_MESSAGES;
    const at = list.findIndex((v) => v.id === messageId);
    if (at === -1) return;
    const next = [...list];
    next[at] = patch(list[at]);
    this.set({ messages: { ...this.state.messages, [contextId]: next } });
  }

  // ── Deliveries ─────────────────────────────────────────────────────────────

  /**
   * A task is its sent message's. A later message in the same task (an agent's
   * reply carries the task's id too) does not take it over: the first tie
   * stands, unless the hub itself answered my send with the task (`mine`).
   */
  private tie(taskId: string, messageId: string, mine = false): void {
    const tied = this.messageOfTask.get(taskId);
    if (tied === messageId || (tied !== undefined && !mine)) return;
    this.messageOfTask.set(taskId, messageId);
    const waiting = this.earlyDeliveries.get(taskId);
    if (waiting) {
      this.earlyDeliveries.delete(taskId);
      for (const data of waiting) this.moveDelivery(messageId, taskId, data);
    }
  }

  private putTrail(trail: DeliveryTrail): void {
    const { state, reason } = summarise(trail);
    const last = trail.steps[trail.steps.length - 1];
    const next: DeliveryTrail = { ...trail, state, steps: last === state ? trail.steps : [...trail.steps, state] };
    if (reason === undefined) delete next.reason;
    else next.reason = reason;
    if (next.taskId === undefined) delete next.taskId;
    this.set({ deliveries: { ...this.state.deliveries, [trail.messageId]: next } });
  }

  private moveDelivery(messageId: string, taskId: string | undefined, data: DeliveryUpdate): void {
    const old = this.state.deliveries[messageId] ?? { messageId, taskId, state: 'queued' as const, steps: [], receivers: [] };
    const state = data.state;
    const at = old.receivers.findIndex((r) => r.receiver === data.receiver);
    const before = at === -1 ? undefined : old.receivers[at];
    // An older word that arrives late changes nothing. A later one does, also back to `queued`: what nobody confirmed is handed again.
    if (before && !supersedes(data, before)) return;
    const entry: ReceiverDelivery = { receiver: data.receiver, state, at: data.at };
    if (data.reason !== undefined) entry.reason = data.reason;
    const receivers = [...old.receivers];
    if (at === -1) receivers.push(entry);
    else receivers[at] = entry;
    this.putTrail({ ...old, taskId: old.taskId ?? taskId, receivers });
  }

  /** The rows of `ListDeliveries` for a message. */
  setDeliveries(messageId: string, records: DeliveryUpdate[]): void {
    for (const record of records) this.moveDelivery(messageId, this.state.deliveries[messageId]?.taskId, record);
  }

  // ── Tasks and asks ─────────────────────────────────────────────────────────

  /**
   * A task as the hub has it now (`SendMessage`'s result, `GetTask`, a stream's
   * snapshot). `listed`: it came from `ListTasks`, where the hub says for each
   * elicitation whether the caller may answer it; one that says nothing there
   * is not the caller's.
   */
  applyTask(task: Task, listed = false): void {
    const messageId = this.messageOfTask.get(task.id);
    const counts = deliveryTask.peek(task)?.counts;
    if (messageId !== undefined && counts) {
      const old = this.state.deliveries[messageId] ?? { messageId, taskId: task.id, state: 'queued' as const, steps: [], receivers: [] };
      this.putTrail({ ...old, counts });
    }
    // A message that asked is in the task's history, when the hub sends one.
    for (const message of task.history ?? []) this.noteAsking(task.id, message);
    const asking = (task.history ?? []).find(asks);
    const found = elicitationTask.peek(task)?.elicitations;
    if (found) this.putAsks(found, { taskId: task.id, contextId: task.contextId, parts: task.status.message?.parts ?? asking?.parts }, listed);
  }

  /**
   * Every task of a thread, as `ListTasks` listed them. An ask that was open
   * here and that the hub no longer lists is gone: it is dropped, so nothing
   * resolved or removed while the reader was away stays open for ever.
   */
  setThreadTasks(contextId: string, tasks: Task[]): void {
    for (const task of tasks) this.applyTask(task, true);
    const listed = new Set<string>();
    for (const task of tasks) for (const e of elicitationTask.peek(task)?.elicitations ?? []) listed.add(`${task.id}:${e.elicitationId}`);
    const asks = { ...this.state.asks };
    let dropped = false;
    for (const view of Object.values(asks)) {
      if (view.contextId === contextId && view.open && !listed.has(view.key)) {
        delete asks[view.key];
        this.mineSaid.delete(view.key);
        dropped = true;
      }
    }
    if (dropped) this.set(this.askPatch(asks));
  }

  private applyStatus(update: TaskStatusUpdateEvent): void {
    const delivery = deliveryUpdate.peek(update);
    if (delivery) {
      const messageId = this.messageOfTask.get(update.taskId);
      if (messageId === undefined) {
        this.earlyDeliveries.set(update.taskId, [...(this.earlyDeliveries.get(update.taskId) ?? []), delivery]);
      } else {
        this.moveDelivery(messageId, update.taskId, delivery);
      }
    }
    // Elicitation puts what changed on the status message, since a status has no metadata of its own.
    const changed = elicitationTask.peek(update.status.message)?.elicitations;
    if (changed) this.putAsks(changed, { taskId: update.taskId, contextId: update.contextId, parts: update.status.message?.parts }, false);
  }

  private putAsks(elicitations: Elicitation[], where: { taskId: string; contextId?: string; parts?: Message['parts'] }, listed: boolean): void {
    const asks = { ...this.state.asks };
    // The parts beside several asks do not say whose form they hold.
    const partsForm = elicitations.length === 1 && where.parts ? formOf(where.parts)?.schema : undefined;
    for (const elicitation of elicitations) {
      const key = `${where.taskId}:${elicitation.elicitationId}`;
      const old = asks[key];
      const resolved = elicitation.state === 'ELICITATION_STATE_RESOLVED';
      // Resolved once: a late copy of the open ask does not reopen it.
      if (old && !old.open && !resolved) continue;
      const ours = askExt.peek(elicitation);
      // Who may answer is the hub's word. Where it does not say (a stream's delta), what it said before stands.
      if (ours?.mine !== undefined || listed) this.mineSaid.add(key);
      const view: AskView = {
        key,
        elicitationId: elicitation.elicitationId,
        taskId: where.taskId,
        state: elicitation.state,
        open: !resolved,
        blocking: elicitation.state === 'ELICITATION_STATE_BLOCKED',
        mayAnswer: ours?.mayAnswer ?? old?.mayAnswer ?? [],
        peopleOnly: ours?.peopleOnly ?? old?.peopleOnly ?? false,
        mine: ours?.mine ?? (listed ? false : old?.mine ?? false),
        answeredByMe: false,
        elicitation,
      };
      if (old?.messageId !== undefined) view.messageId = old.messageId;
      const contextId = where.contextId ?? old?.contextId;
      if (contextId !== undefined && contextId !== '') view.contextId = contextId;
      const question = accepts(askDataSchema, elicitation.data) ? elicitation.data : undefined;
      const prompt = question?.prompt ?? old?.prompt;
      if (prompt !== undefined) view.prompt = prompt;
      // What the hub asks now is the whole question: what it no longer says (its message was deleted) is not kept from before.
      const choices = question ? question.choices : old?.choices;
      if (choices !== undefined) view.choices = choices;
      const form = question?.form ?? partsForm ?? (question ? undefined : old?.form);
      if (form !== undefined) view.form = form;
      const expiresAt = ours?.expiresAt ?? old?.expiresAt;
      if (expiresAt !== undefined) view.expiresAt = expiresAt;
      if (resolved) {
        const outcome = outcomeOf(elicitation.resolution);
        if (outcome !== undefined) view.outcome = outcome;
        if (elicitation.resolution?.messageId !== undefined) view.resolvedBy = elicitation.resolution.messageId;
      }
      asks[key] = view;
    }
    this.set(this.askPatch(asks));
  }

  /** Keep a message that asks, by the task it asks on. Says whether it is new. */
  private noteAsking(taskId: string, message: Message): boolean {
    if (!asks(message)) return false;
    const asking = this.askingOfTask.get(taskId) ?? new Map<string, string | undefined>();
    this.askingOfTask.set(taskId, asking);
    const known = asking.has(message.messageId);
    const question = this.deleted.has(message.messageId) ? undefined : askRequest.peek(message)?.prompt ?? asking.get(message.messageId);
    if (known && asking.get(message.messageId) === question) return false;
    asking.set(message.messageId, question);
    return true;
  }

  /**
   * A message was deleted, so the ask it raised says nothing of what it asked.
   * Here that is done only where its task holds that one ask. A task can hold
   * several, and an elicitation does not name its message, so there the hub's
   * copies are read again: it has taken the words out of the right one. Says
   * whether the message was not known to be deleted.
   */
  private forgetWordsOf(contextId: string, messageId: string, message: MessageView | undefined): boolean {
    if (this.deleted.has(messageId)) return false;
    this.deleted.add(messageId);
    for (const asking of this.askingOfTask.values()) if (asking.has(messageId)) asking.set(messageId, undefined);
    // A message that is held and asked nothing raised no ask.
    if (message !== undefined && message.kind !== 'ask') return true;
    const all = Object.values(this.state.asks);
    const own = all.find((view) => view.messageId === messageId);
    if (own !== undefined && this.isOnlyAsk(own, all)) this.wordless.add(own.key);
    else if (all.some((view) => view.contextId === contextId && view.prompt !== '' && (message?.taskId === undefined || view.taskId === message.taskId))) this.unclearAsks.add(contextId);
    return true;
  }

  private isOnlyAsk(view: AskView, all: AskView[]): boolean {
    return all.filter((other) => other.taskId === view.taskId).length === 1 && (this.askingOfTask.get(view.taskId)?.size ?? 0) <= 1;
  }

  /** The message that raised an ask, where that is plain. */
  private askedBy(view: AskView, all: AskView[]): string | undefined {
    // Once its words are gone there is nothing left to tell it by: what was known stays.
    if (view.messageId !== undefined && (view.prompt === '' || this.deleted.has(view.messageId))) return view.messageId;
    const asking = [...(this.askingOfTask.get(view.taskId) ?? [])];
    if (asking.length === 1 && this.isOnlyAsk(view, all)) {
      const [[messageId, question]] = asking;
      return question === undefined || view.prompt === undefined || view.prompt === '' || question === view.prompt ? messageId : undefined;
    }
    // Several: the one that asked this, if only one did and it is the only ask of it.
    const same = asking.filter(([, question]) => question !== undefined && question === view.prompt);
    const twins = all.filter((other) => other.taskId === view.taskId && other.prompt === view.prompt);
    return same.length === 1 && twins.length === 1 ? same[0][0] : undefined;
  }

  /** An ask without the words of a message that was deleted: the one that asked, or a free answer (a choice made stays: a decision is not taken back by deleting). */
  private withoutDeleted(view: AskView): AskView {
    if (this.wordless.has(view.key)) return forgetAsk(view);
    if (view.choices === undefined && view.resolvedBy !== undefined && this.deleted.has(view.resolvedBy)) return forgetAnswer(view);
    return view;
  }

  /** What the store knows beside each ask: the message that asked, and whether its answer was mine. */
  private askPatch(asks: ProtocolState['asks']): Pick<ProtocolState, 'asks' | 'openAsks'> {
    const next: ProtocolState['asks'] = {};
    const all = Object.values(asks);
    for (const [key, held] of Object.entries(asks)) {
      const view = this.withoutDeleted(held);
      const answeredByMe = (view.outcome?.by !== undefined && view.outcome.by === this.me.id)
        || (view.resolvedBy !== undefined && this.sentByMe.has(view.resolvedBy));
      const messageId = this.askedBy(held, all);
      if (answeredByMe === view.answeredByMe && messageId === view.messageId) {
        next[key] = view;
        continue;
      }
      const changed: AskView = { ...view, answeredByMe };
      if (messageId === undefined) delete changed.messageId;
      else changed.messageId = messageId;
      next[key] = changed;
    }
    const open = Object.values(next).filter((a) => a.open && a.mine);
    const old = this.state.openAsks;
    const same = open.length === old.length && open.every((a, i) => a === old[i]);
    return { asks: next, openAsks: same ? old : open };
  }

  /** Threads that hold an ask whose `mine` the hub has not said yet: the session reads their tasks. */
  threadsWithUnsaidAsks(): string[] {
    const found = new Set<string>();
    for (const view of Object.values(this.state.asks)) {
      if (view.open && view.contextId !== undefined && !this.mineSaid.has(view.key)) found.add(view.contextId);
    }
    return [...found];
  }

  /** Threads whose asks must be read again since a message was deleted and the store cannot tell which ask it raised. Each is named once. */
  takeUnclearAsks(): string[] {
    const found = [...this.unclearAsks];
    this.unclearAsks.clear();
    return found;
  }

  /** The messages I sent whose delivery is not over, so that a lag may have hidden how it went on. */
  openDeliveries(): string[] {
    return Object.values(this.state.deliveries).filter((t) => t.state !== 'read' && t.state !== 'rejected' && this.messageById(t.messageId)?.mine === true).map((t) => t.messageId);
  }

  // ── The stream ─────────────────────────────────────────────────────────────

  /** One item of an A2A stream, from a thread stream or a task's own. */
  applyStreamResponse(item: StreamResponse): void {
    if (item.message) {
      const contextId = item.message.contextId ?? this.threadOfMessage.get(item.message.messageId);
      if (contextId !== undefined && contextId !== '') this.mergeMessages(contextId, [item.message], true);
    } else if (item.task) {
      this.applyTask(item.task);
    } else if (item.statusUpdate) {
      this.applyStatus(item.statusUpdate);
    }
    // An artifact update is the agent's work, not the conversation's state: the app reads it from the task.
  }

  /**
   * One event of `SubscribeToThread`. It never throws: an event that cannot be
   * applied (a change this version does not know, or anything malformed) is
   * skipped and answered `reread`, and whoever feeds the store reads the
   * thread again.
   */
  applyEvent(event: ThreadEvent): EventOutcome {
    try {
      return this.applyEventUnguarded(event);
    } catch {
      return 'reread';
    }
  }

  private applyEventUnguarded(event: ThreadEvent): EventOutcome {
    if (event.a2a) {
      const item = event.a2a;
      // The event's contextId and seq are the hub's; a message that carries neither still lands in its place.
      if (item.message) this.mergeMessages(item.message.contextId || event.contextId, [item.message], true, event.seq);
      else this.applyStreamResponse(item);
      return 'applied';
    }
    if (event.change) {
      const change = knownChange(event.change);
      if (change === undefined) return 'reread';
      this.sawSeq(event.contextId, event.seq);
      switch (change.type) {
        case 'message_edited':
          // The message as it now is. Its own seq is the place it always had; the event's seq is the edit's.
          this.mergeMessages(change.message.contextId || event.contextId, [change.message], false);
          break;
        case 'message_deleted':
        case 'reaction':
        case 'pin':
          this.applyChange(event.contextId, change);
          break;
        case 'member_joined':
        case 'member_left':
          this.putMember(event.contextId, change.member);
          break;
        case 'thread_updated':
          this.upsertThread(change.thread);
          break;
        case 'typing': {
          const typing: TypingMember = { memberId: change.memberId, at: event.at };
          this.set({ threads: this.patchThread(event.contextId, (v) => ({ ...v, typing: [...v.typing.filter((t) => t.memberId !== typing.memberId), typing] })) });
          break;
        }
        case 'read':
          // It takes no seq and makes nothing unread. How far is the hub's to say (`GetReadState`); the session asks when it was me.
          break;
      }
      return 'applied';
    }
    if (event.lagged) this.set({ stream: { ...this.state.stream, lagged: true } });
    else if (event.reset) this.set({ stream: { ...this.state.stream, stale: true } });
    return 'applied';
  }

  setStreamStatus(status: StreamState['status']): void {
    if (status !== this.state.stream.status) this.set({ stream: { ...this.state.stream, status } });
  }

  /** What was missed has been read again. */
  caughtUp(): void {
    if (this.state.stream.lagged || this.state.stream.stale) this.set({ stream: { ...this.state.stream, lagged: false, stale: false } });
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  messageById(messageId: string): MessageView | undefined {
    const contextId = this.threadOfMessage.get(messageId);
    return contextId === undefined ? undefined : this.state.messages[contextId]?.find((v) => v.id === messageId);
  }
}

export function createProtocolStore(me: Me): ProtocolStore {
  return new ProtocolStore(me);
}

// Selectors. Each returns a part of the state as it is, so its identity changes only when it does.

export const selectThreads = (state: ProtocolState): ProtocolState['threads'] => state.threads;
export const selectThreadOrder = (state: ProtocolState): string[] => state.threadOrder;
export const selectThread = (contextId: string) => (state: ProtocolState): ThreadView | undefined => state.threads[contextId];
export const selectMessages = (contextId: string) => (state: ProtocolState): MessageView[] => state.messages[contextId] ?? NO_MESSAGES;
export const selectDeliveryTrail = (messageId: string) => (state: ProtocolState): DeliveryTrail | undefined => state.deliveries[messageId];
export const selectOpenAsks = (state: ProtocolState): AskView[] => state.openAsks;
export const selectStream = (state: ProtocolState): StreamState => state.stream;

/**
 * Whether an ask still takes an answer: it is open, and the time it is open
 * until has not come. The hub refuses a later answer (`ask_closed`) whether or
 * not it has marked the ask closed yet, so a screen need not wait for that.
 */
export function askTakesAnswer(view: Pick<AskView, 'open' | 'expiresAt'>, nowMs: number): boolean {
  return view.open && (view.expiresAt === undefined || !(nowMs >= Date.parse(view.expiresAt)));
}

/** The asks I may answer that still take an answer now. */
export function openAsksNow(state: Pick<ProtocolState, 'openAsks'>, nowMs: number): AskView[] {
  return state.openAsks.filter((view) => askTakesAnswer(view, nowMs));
}

/** Who is typing in a thread now: those the hub named within the last `ttlMs`. */
export function typingNow(view: ThreadView | undefined, nowMs: number, ttlMs = 6000): string[] {
  if (!view) return [];
  return view.typing.filter((t) => nowMs - Date.parse(t.at) < ttlMs).map((t) => t.memberId);
}
