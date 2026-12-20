/**
 * The state an app draws from: threads with their participants and unread
 * counts, a thread's messages in order, the delivery trail of a message I
 * sent, and the asks open for me.
 *
 * It is a mirror of what the hub said, and decides nothing. Every input is
 * something the hub sent (a method's result, a stream event) or something the
 * app is about to send (a pending message). Applying the same input twice
 * changes nothing, and inputs that arrive out of order settle to the same
 * state: a message is placed by its `seq`, a change wins by its `rev`, a
 * delete is final, a delivery only moves forward, a resolved ask stays
 * resolved.
 *
 * No framework: `subscribe` and `getState` are all a view layer needs (they
 * are the two arguments of React's `useSyncExternalStore`). State objects are
 * replaced, never changed in place, and a part that did not change keeps its
 * identity.
 */
import type { Message, StreamResponse, Task, TaskStatusUpdateEvent } from './a2a';
import type { ErrorShape } from './errors';
import { isMessageChange, isTypingChange, type MessageChange, type ThreadEvent } from './events';
import {
  addressing, deliveryStatus, deliveryTask, elicitationTask, messageKindOf, revisions, sender, threadMessage,
  type DeliveryCounts, type DeliveryStatusData, type DeliveryWireState, type Elicitation, type MessageKind,
  type Reaction, type RevisionsData, type SenderData, type Target,
} from './extensions';
import {
  askFromElicitation, deliveryStateFromWire,
  type Ask, type DeliveryRecord, type DeliveryState, type MemberObject, type ReadState, type ThreadObject,
} from './model';
import type { StreamStatus } from './stream';

/** Who is looking. Asks and unread counts are relative to this member. */
export interface Me {
  id: string;
  kind?: 'person' | 'agent';
  /** Ids of my teams and roles, for asks addressed to one. */
  teams?: string[];
  roles?: string[];
}

export interface TypingMember {
  memberId: string;
  /** When the hub said so, RFC 3339. */
  at: string;
}

export interface ThreadView {
  thread: ThreadObject;
  /** The participants, once listed. */
  members?: MemberObject[];
  lastReadSeq: number;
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
  /** The state as the wire spelt it. */
  wire: DeliveryWireState;
  at: string;
  reason?: string;
}

/** How far a message I sent has got. */
export interface DeliveryTrail {
  messageId: string;
  taskId?: string;
  /**
   * Where it stands as a whole: the least far of its receivers, leaving out
   * those it failed for; `failed` when it failed for all of them or the hub
   * refused the send.
   */
  state: DeliveryState;
  /** Why, when a receiver was rejected or the send was refused. */
  reason?: string;
  /** Each state the trail has stood at, in the order it got there. */
  steps: DeliveryState[];
  receivers: ReceiverDelivery[];
  /** The hub's own count over all receivers, when it sent one. */
  counts?: DeliveryCounts;
}

export interface AskView {
  /** `<taskId>:<elicitationId>`. */
  key: string;
  ask: Ask;
  open: boolean;
  /** Whether I am one of those who may answer. */
  mine: boolean;
  /** Resolved by a message I sent. */
  answeredByMe: boolean;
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

const RANK: Record<DeliveryState, number> = { accepted: 0, handed: 1, read: 2, failed: 3 };
const NO_MESSAGES: MessageView[] = [];

function placeOf(view: MessageView): number {
  return view.seq ?? Infinity;
}

function sortViews(views: MessageView[]): MessageView[] {
  // Stable: messages with no seq yet keep the order they were written in.
  return views.map((v, i) => ({ v, i })).sort((a, b) => placeOf(a.v) - placeOf(b.v) || a.i - b.i).map((x) => x.v);
}

function mayAnswer(me: Me, ask: Ask): boolean {
  if (ask.people_only && me.kind === 'agent') return false;
  if (ask.may_answer.length === 0) return true;
  return ask.may_answer.some((t: Target) => {
    if (t.kind === 'everyone') return true;
    if (t.kind === 'member') return t.id === me.id;
    if (t.kind === 'team') return t.id !== undefined && (me.teams ?? []).includes(t.id);
    return t.id !== undefined && (me.roles ?? []).includes(t.id);
  });
}

function summarise(trail: DeliveryTrail): Pick<DeliveryTrail, 'state' | 'reason'> {
  const live = trail.receivers.filter((r) => r.state !== 'failed');
  const failed = trail.receivers.find((r) => r.state === 'failed');
  if (trail.receivers.length > 0) {
    if (live.length === 0) return { state: 'failed', reason: failed?.reason };
    const least = live.reduce((a, b) => (RANK[b.state] < RANK[a.state] ? b : a));
    return { state: least.state, reason: failed?.reason };
  }
  const c = trail.counts;
  if (c && c.queued + c.delivered + c.read + c.rejected > 0) {
    if (c.queued > 0) return { state: 'accepted' };
    if (c.delivered > 0) return { state: 'handed' };
    if (c.read > 0) return { state: 'read' };
    return { state: 'failed' };
  }
  return { state: trail.state, reason: trail.reason };
}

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
  /** Ids of messages I sent, to know my own reply when it resolves an ask. */
  private readonly sentByMe = new Set<string>();
  /** Changes that arrived before their message. */
  private readonly earlyChanges = new Map<string, MessageChange[]>();
  /** Delivery states that arrived before the task was tied to its message. */
  private readonly earlyDeliveries = new Map<string, DeliveryStatusData[]>();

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
  setThreads(threads: ThreadObject[]): void {
    const next: ProtocolState['threads'] = {};
    for (const thread of threads) next[thread.id] = this.threadView(thread);
    this.set({ threads: next, threadOrder: threads.map((t) => t.id) });
  }

  upsertThread(thread: ThreadObject): void {
    const known = thread.id in this.state.threads;
    this.set({
      threads: { ...this.state.threads, [thread.id]: this.threadView(thread) },
      threadOrder: known ? this.state.threadOrder : [thread.id, ...this.state.threadOrder],
    });
  }

  private threadView(thread: ThreadObject): ThreadView {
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

  setMembers(contextId: string, members: MemberObject[]): void {
    this.set({ threads: this.patchThread(contextId, (v) => ({ ...v, members })) });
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
      if (old) list[at] = view;
      else list.push(view);
      this.threadOfMessage.set(view.id, contextId);
      if (view.taskId !== undefined) this.tie(view.taskId, view.id);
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
      message: deleted ? { ...message, parts: [] } : newer && old ? { ...message, parts: old.message.parts } : message,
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

  /** One change to one message. The higher `rev` wins whatever the order of arrival, and a delete is final. */
  private settle(view: MessageView, change: MessageChange): MessageView {
    const r: RevisionsData = change.revisions;
    const deletes = change.type === 'message_deleted' || r.deleted === true;
    if (deletes) {
      if (view.deleted && view.rev >= r.rev) return view;
      // A tombstone keeps its place and its sender, and nothing of what it was.
      const tombstone: MessageView = { ...view, deleted: true, rev: Math.max(view.rev, r.rev), message: { ...view.message, parts: [] }, reactions: [], pinned: false };
      delete tombstone.editedAt;
      return tombstone;
    }
    if (view.deleted || r.rev < view.rev) return view;
    const next: MessageView = { ...view, rev: r.rev, reactions: r.reactions ?? [], pinned: r.pinned ?? false };
    if (r.editedAt !== undefined) next.editedAt = r.editedAt;
    if (change.type === 'message_edited' && change.parts !== undefined) next.message = { ...view.message, parts: change.parts };
    return next;
  }

  private applyChange(contextId: string, change: MessageChange): void {
    const list = this.state.messages[contextId] ?? NO_MESSAGES;
    const at = list.findIndex((v) => v.id === change.messageId);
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

  /** The hub took the message: its one task, or (from a plain agent) a bare reply. */
  sendAccepted(messageId: string, response: { task?: Task; message?: Message }): void {
    this.sentByMe.add(messageId);
    this.patchMessage(messageId, (v) => {
      const next: MessageView = { ...v, status: 'sent' };
      delete next.error;
      if (response.task) next.taskId = response.task.id;
      return next;
    });
    const old = this.state.deliveries[messageId];
    const trail: DeliveryTrail = old ?? { messageId, state: 'accepted', steps: ['accepted'], receivers: [] };
    this.putTrail(response.task ? { ...trail, taskId: response.task.id } : trail);
    if (response.task) {
      this.tie(response.task.id, messageId);
      this.applyTask(response.task);
    }
    if (response.message?.contextId) this.mergeMessages(response.message.contextId, [response.message], true);
  }

  /** The send did not go through. The message stays, marked, with the reason. */
  sendFailed(messageId: string, error: ErrorShape): void {
    this.patchMessage(messageId, (v) => ({ ...v, status: 'failed', error }));
    const old = this.state.deliveries[messageId];
    this.putTrail({
      messageId,
      taskId: old?.taskId,
      state: 'failed',
      reason: error.reason,
      steps: [...(old?.steps ?? []), 'failed'],
      receivers: old?.receivers ?? [],
    });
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

  private tie(taskId: string, messageId: string): void {
    if (this.messageOfTask.get(taskId) === messageId) return;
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

  private moveDelivery(messageId: string, taskId: string | undefined, data: DeliveryStatusData | DeliveryRecord): void {
    const old = this.state.deliveries[messageId] ?? { messageId, taskId, state: 'accepted' as const, steps: [], receivers: [] };
    const state = deliveryStateFromWire(data.state);
    const at = old.receivers.findIndex((r) => r.receiver === data.receiver);
    const before = at === -1 ? undefined : old.receivers[at];
    // A delivery only moves forward: an older state that arrives late changes nothing.
    if (before && RANK[state] <= RANK[before.state]) return;
    const entry: ReceiverDelivery = { receiver: data.receiver, state, wire: data.state, at: data.at };
    if (data.reason !== undefined) entry.reason = data.reason;
    const receivers = [...old.receivers];
    if (at === -1) receivers.push(entry);
    else receivers[at] = entry;
    this.putTrail({ ...old, taskId: old.taskId ?? taskId, receivers });
  }

  /** The rows of `ListDeliveries` for a message. */
  setDeliveries(messageId: string, records: DeliveryRecord[]): void {
    for (const record of records) this.moveDelivery(messageId, this.state.deliveries[messageId]?.taskId, record);
  }

  // ── Tasks and asks ─────────────────────────────────────────────────────────

  /** A task as the hub has it now (`SendMessage`'s result, `GetTask`, or a stream's snapshot). */
  applyTask(task: Task): void {
    const messageId = this.messageOfTask.get(task.id);
    const counts = deliveryTask.peek(task)?.counts;
    if (messageId !== undefined && counts) {
      const old = this.state.deliveries[messageId] ?? { messageId, taskId: task.id, state: 'accepted' as const, steps: [], receivers: [] };
      this.putTrail({ ...old, counts });
    }
    const found = elicitationTask.peek(task)?.elicitations;
    if (found) this.putAsks(found, { taskId: task.id, contextId: task.contextId, parts: task.status.message?.parts });
  }

  private applyStatus(update: TaskStatusUpdateEvent): void {
    const delivery = deliveryStatus.peek(update);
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
    if (changed) this.putAsks(changed, { taskId: update.taskId, contextId: update.contextId, parts: update.status.message?.parts });
  }

  private putAsks(elicitations: Elicitation[], where: { taskId: string; contextId?: string; parts?: Message['parts'] }): void {
    const asks = { ...this.state.asks };
    for (const elicitation of elicitations) {
      const key = `${where.taskId}:${elicitation.elicitationId}`;
      const old = asks[key];
      // Resolved once: a late copy of the open ask does not reopen it.
      if (old && !old.open && elicitation.state !== 'ELICITATION_STATE_RESOLVED') continue;
      const ask = askFromElicitation(elicitation, where);
      if (ask.form === undefined && old?.ask.form !== undefined) ask.form = old.ask.form;
      asks[key] = { key, ask, open: ask.state === 'open', mine: mayAnswer(this.me, ask), answeredByMe: false };
    }
    this.set(this.askPatch(asks));
  }

  private askPatch(asks: ProtocolState['asks']): Pick<ProtocolState, 'asks' | 'openAsks'> {
    const next: ProtocolState['asks'] = {};
    for (const [key, view] of Object.entries(asks)) {
      const by = view.ask.resolution?.message;
      const answeredByMe = by !== undefined && this.sentByMe.has(by);
      next[key] = answeredByMe === view.answeredByMe ? view : { ...view, answeredByMe };
    }
    const open = Object.values(next).filter((a) => a.open && a.mine);
    const old = this.state.openAsks;
    const same = open.length === old.length && open.every((a, i) => a === old[i]);
    return { asks: next, openAsks: same ? old : open };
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

  /** One event of `SubscribeToThread`. */
  applyEvent(event: ThreadEvent): void {
    if (event.a2a) {
      const item = event.a2a;
      // The event's contextId and seq are the hub's; a message that carries neither still lands in its place.
      if (item.message) this.mergeMessages(item.message.contextId || event.contextId, [item.message], true, event.seq);
      else this.applyStreamResponse(item);
    } else if (event.change) {
      const change = event.change;
      if (isMessageChange(change)) {
        this.applyChange(event.contextId, change);
      } else if (isTypingChange(change)) {
        const typing: TypingMember = { memberId: change.memberId, at: event.at };
        this.set({ threads: this.patchThread(event.contextId, (v) => ({ ...v, typing: [...v.typing.filter((t) => t.memberId !== typing.memberId), typing] })) });
      }
      // Any other change is one this version does not know: the session reads the thread again.
    } else if (event.lagged) {
      this.set({ stream: { ...this.state.stream, lagged: true } });
    } else if (event.reset) {
      this.set({ stream: { ...this.state.stream, stale: true } });
    }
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

/** Who is typing in a thread now: those the hub named within the last `ttlMs`. */
export function typingNow(view: ThreadView | undefined, nowMs: number, ttlMs = 6000): string[] {
  if (!view) return [];
  return view.typing.filter((t) => nowMs - Date.parse(t.at) < ttlMs).map((t) => t.memberId);
}
