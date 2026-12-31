/**
 * A member's conversation, live: a client, a store, and the one thread stream
 * that keeps the store current.
 *
 * It does what a chat screen needs and nothing a hub should decide: it loads
 * (threads, read state, the asks open for me), subscribes, sends with a message
 * shown at once, and reads again what it may have missed: when the hub says it
 * lagged or reset its cursor, when a frame could not be read, and when a
 * change arrives that this version does not know.
 */
import type { Message, Part, SendMessageRequest, Task } from './a2a';
import type { ProtocolClient } from './client';
import { asProtocolError, ERROR_CODES, localError, REASONS, wordOf, type ProtocolError } from './errors';
import type { ThreadEvent } from './events';
import {
  addressing, askRequest, deliveryRequest, elicitationReply, labels, structuredInputPart, threadMessage,
  type AddressingData, type AskRequest, type DeliveryMode, type LabelsData, type MessageKind, type Mention,
  type NotifyMode, type Target,
} from './extensions';
import type { JsonValue } from './schema';
import { createProtocolStore, type Me, type MessageView, type ProtocolStore } from './store';
import { defaultDelayMs, type StreamHandle } from './stream';

export interface SessionOptions {
  client: ProtocolClient;
  me: Me;
  store?: ProtocolStore;
  /** Messages and threads per page. Default 50. */
  pageSize?: number;
  /** Ids for the messages I send. Default: a random UUID. */
  newMessageId?: () => string;
  /** Only these threads; default every thread of mine. */
  contextIds?: string[];
  /** Start the stream from a cursor kept from an earlier run. */
  cursor?: string;
  /** Told when the hub says this reader lagged, before what was missed is read again. */
  onLagged?(event: ThreadEvent): void;
  /** Told when something done in the background (loading, reading again) fails. */
  onError?(error: ProtocolError): void;
}

export interface SendOptions {
  /** The id of the message; give the same one to send a failed message again. */
  messageId?: string;
  replyTo?: string;
  to?: Target[];
  mentions?: Mention[];
  kind?: MessageKind;
  mode?: DeliveryMode;
  notify?: NotifyMode;
  /** The asks this message answers. With them goes `taskId`, the ask's task, and `replyTo`, the message that asked. */
  elicitationIds?: string[];
  /** The task this message belongs to: only for a reply that answers an ask. Every other message gets a task of its own. */
  taskId?: string;
  /** Raise an ask with this message: its kind becomes `ask`. A form goes beside it as an `input_schema` data part. */
  ask?: AskRequest;
  /** Honoured by the hub only on the message that opens a thread. */
  labels?: LabelsData;
  /**
   * A2A's `configuration.returnImmediately`, for a plain A2A agent that would
   * otherwise hold the call until its task ends. Default: not sent. The hub
   * answers a member's send as soon as it has the message, with its one task.
   */
  returnImmediately?: boolean;
}

export function newId(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  if (cryptoLike && typeof cryptoLike.randomUUID === 'function') return cryptoLike.randomUUID();
  // No crypto (older Hermes): a version 4 shape from Math.random. An id, not a secret.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** The request for one message, with each option under its extension's URI. */
export function buildSendRequest(contextId: string | undefined, parts: Part[], options: SendOptions & { messageId: string; tenant?: string }): SendMessageRequest {
  let message: Message = { messageId: options.messageId, role: 'ROLE_USER', parts };
  if (contextId !== undefined) message.contextId = contextId;
  if (options.taskId !== undefined) message.taskId = options.taskId;
  if (options.replyTo !== undefined) message = threadMessage.write(message, { replyTo: options.replyTo });
  const address: AddressingData = {};
  if (options.to !== undefined) address.to = options.to;
  if (options.mentions !== undefined) address.mentions = options.mentions;
  const kind = options.ask !== undefined ? 'ask' : options.kind;
  if (kind !== undefined) address.kind = kind;
  if (Object.keys(address).length > 0) message = addressing.write(message, address);
  if (options.ask !== undefined) message = askRequest.write(message, options.ask);
  if (options.elicitationIds !== undefined && options.elicitationIds.length > 0) {
    message = elicitationReply.write(message, { elicitationIds: options.elicitationIds });
  }
  let request: SendMessageRequest = { message };
  if (options.tenant !== undefined) request.tenant = options.tenant;
  if (options.returnImmediately !== undefined) request.configuration = { returnImmediately: options.returnImmediately };
  if (options.mode !== undefined || options.notify !== undefined) {
    request = deliveryRequest.write(request, {
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.notify !== undefined ? { notify: options.notify } : {}),
    });
  }
  if (options.labels !== undefined) request = labels.write(request, options.labels);
  return request;
}

/** Whether the same read may go well the next time: it never reached the hub, or the hub failed. What the hub refused it refuses again. */
function mayPass(error: ProtocolError): boolean {
  return error.code === undefined || error.code === ERROR_CODES.INTERNAL_ERROR;
}

export class ProtocolSession {
  readonly client: ProtocolClient;
  readonly store: ProtocolStore;
  private readonly options: SessionOptions;
  private readonly pageSize: number;
  private readonly newMessageId: () => string;
  private stream: StreamHandle | undefined;
  private stopped = true;
  /** Threads whose messages are loaded, and so are read again after a lag. */
  private readonly opened = new Set<string>();
  private readonly fetching = new Set<string>();
  private resyncing = false;
  private resyncAgain = false;
  /** The reads of a thread's asks under way: one at a time, shared by all who ask. */
  private readonly readingAsks = new Map<string, Promise<void>>();
  /** Threads whose asks are to be read once more when the read under way ends: it may have begun too early. */
  private readonly asksAgain = new Set<string>();
  /** Ends the wait before a failed read is tried again. */
  private wake: (() => void) | undefined;

  constructor(options: SessionOptions) {
    this.options = options;
    this.client = options.client;
    this.store = options.store ?? createProtocolStore(options.me);
    this.pageSize = options.pageSize ?? 50;
    this.newMessageId = options.newMessageId ?? newId;
  }

  /**
   * Subscribe, then load my threads, what I have not read, and the asks open
   * in each thread that is not closed. Subscribing first means nothing falls
   * between the two.
   */
  async start(): Promise<void> {
    this.stopped = false;
    this.subscribe(this.options.cursor);
    await this.loadThreads();
    await this.loadOpenAsks();
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
    this.stream?.close();
    this.stream = undefined;
  }

  private subscribe(cursor?: string): void {
    this.stream?.close();
    const params = {
      ...(this.options.contextIds ? { contextIds: this.options.contextIds } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    };
    this.stream = this.client.subscribeToThread(params, {
      onEvent: (event) => this.onEvent(event),
      onStatus: (status) => this.store.setStreamStatus(status),
      onError: (error) => this.options.onError?.(error),
      // A frame that could not be read, or an event the store could not take: say so, and read again as after a reset.
      onProblem: (error) => {
        this.options.onError?.(error);
        if (!this.stopped) void this.resync();
      },
      onLagged: (event) => {
        this.options.onLagged?.(event);
        // The stream is over. Its last cursor goes on after the newest event there was, so a new one from there misses nothing; what was dropped before it is read again.
        if (!this.stopped) {
          this.subscribe(event.cursor);
          void this.resync();
        }
      },
      onReset: () => { void this.resync(); },
    });
  }

  private onEvent(event: ThreadEvent): void {
    const outcome = this.store.applyEvent(event);
    if (event.lagged || event.reset) return;
    const known = event.contextId in this.store.getState().threads;
    // A thread I did not know, or a change this version cannot apply: skip it, and ask the hub what the thread is now.
    if (!known || outcome === 'reread') void this.refreshThread(event.contextId, outcome === 'reread');
    // I read on (here or on another device): how far is the hub's to say.
    else if (event.change?.type === 'read' && event.change.memberId === this.store.me.id) void this.refreshReadState(event.contextId);
    // An ask the stream brought does not say whether I may answer it: the thread's tasks do.
    for (const contextId of this.store.threadsWithUnsaidAsks()) void this.loadAsks(contextId);
    // A message that may have raised one of several asks was deleted: the hub's copies say which lost its words.
    for (const contextId of this.store.takeUnclearAsks()) {
      this.asksAgain.add(contextId);
      void this.readAsks(contextId).catch((error) => {
        const failure = asProtocolError(error, 'ListTasks');
        this.options.onError?.(failure);
        // Words that are gone must not stay here for a read that failed.
        if (mayPass(failure) && !this.stopped) void this.resync();
      });
    }
  }

  /** The thread as the hub has it now. `whole`: also its messages, when they are held, since a change to them was skipped. */
  private async refreshThread(contextId: string, whole = false): Promise<void> {
    if (this.fetching.has(contextId)) return;
    this.fetching.add(contextId);
    try {
      this.store.upsertThread(await this.client.getThread({ contextId }));
      const { states } = await this.client.getReadState({ contextIds: [contextId] });
      this.store.setReadStates(states);
      if (this.opened.has(contextId)) {
        await this.loadMembers(contextId);
        if (whole) {
          await this.rereadMessages(contextId);
          await this.loadAsks(contextId);
        }
      }
    } catch (error) {
      this.options.onError?.(asProtocolError(error));
    } finally {
      this.fetching.delete(contextId);
    }
  }

  private async refreshReadState(contextId: string): Promise<void> {
    try {
      const { states } = await this.client.getReadState({ contextIds: [contextId] });
      this.store.setReadStates(states);
    } catch (error) {
      this.options.onError?.(asProtocolError(error));
    }
  }

  /**
   * The asks of a thread, from `ListTasks`: each task with its elicitations as
   * I may see them, and for each whether I may answer it. An ask that was open
   * here and is no longer listed is dropped. A failure is told to `onError`
   * and leaves what is held: the threads and their messages still load.
   */
  async loadAsks(contextId: string): Promise<void> {
    try {
      await this.readAsks(contextId);
    } catch (error) {
      this.options.onError?.(asProtocolError(error, 'ListTasks'));
    }
  }

  private readAsks(contextId: string): Promise<void> {
    const reading = this.readingAsks.get(contextId) ?? this.readEveryTask(contextId);
    this.readingAsks.set(contextId, reading);
    return reading;
  }

  private async readEveryTask(contextId: string): Promise<void> {
    try {
      do {
        this.asksAgain.delete(contextId);
        const tasks: Task[] = [];
        let pageToken = '';
        do {
          const page = await this.client.listTasks(pageToken ? { contextId, pageSize: this.pageSize, pageToken } : { contextId, pageSize: this.pageSize });
          tasks.push(...page.tasks);
          pageToken = page.nextPageToken;
        } while (pageToken);
        this.store.setThreadTasks(contextId, tasks);
      } while (this.asksAgain.has(contextId));
    } finally {
      this.readingAsks.delete(contextId);
    }
  }

  /** The threads of mine that are not closed: those whose asks are read. */
  private openThreads(): string[] {
    const { threads, threadOrder } = this.store.getState();
    return threadOrder.filter((contextId) => threads[contextId] && !threads[contextId].thread.closed);
  }

  private async loadOpenAsks(): Promise<void> {
    for (const contextId of this.openThreads()) await this.loadAsks(contextId);
  }

  /** My threads and their read state, every page. */
  async loadThreads(): Promise<void> {
    const threads = [];
    let pageToken = '';
    do {
      const page = await this.client.listThreads(pageToken ? { pageSize: this.pageSize, pageToken } : { pageSize: this.pageSize });
      threads.push(...page.threads);
      pageToken = page.nextPageToken;
    } while (pageToken);
    const wanted = this.options.contextIds;
    const mine = wanted ? threads.filter((t) => wanted.includes(t.id)) : threads;
    this.store.setThreads(mine);
    if (mine.length > 0) {
      const { states } = await this.client.getReadState({ contextIds: mine.map((t) => t.id) });
      this.store.setReadStates(states);
    }
  }

  private async loadMembers(contextId: string): Promise<void> {
    const members = [];
    let pageToken = '';
    do {
      const page = await this.client.listMembers(pageToken ? { contextId, pageSize: this.pageSize, pageToken } : { contextId, pageSize: this.pageSize });
      members.push(...page.members);
      pageToken = page.nextPageToken;
    } while (pageToken);
    this.store.setMembers(contextId, members);
  }

  /** Open a thread: who is in it, its newest messages, and its asks. */
  async openThread(contextId: string): Promise<void> {
    this.opened.add(contextId);
    if (!(contextId in this.store.getState().threads)) this.store.upsertThread(await this.client.getThread({ contextId }));
    const [, page] = await Promise.all([
      this.loadMembers(contextId),
      this.client.listMessages({ contextId, pageSize: this.pageSize }),
      this.loadAsks(contextId),
    ]);
    this.store.addMessages(contextId, page.messages);
  }

  /** The page before the oldest message held. Resolves to whether there may be more. */
  async loadOlder(contextId: string): Promise<boolean> {
    const first = (this.store.getState().messages[contextId] ?? []).find((m) => m.seq !== undefined)?.seq;
    if (first === undefined || first <= 1) return false;
    const page = await this.client.listMessages({ contextId, beforeSeq: first, pageSize: this.pageSize });
    this.store.addMessages(contextId, page.messages);
    return page.messages.length > 0 && page.nextPageToken !== '';
  }

  /** A thread's messages from its oldest held one on, every page: edits and deletes made meanwhile are seen, not only new messages. */
  private async rereadMessages(contextId: string): Promise<void> {
    const held = this.store.getState().messages[contextId] ?? [];
    const afterSeq = (held.find((m) => m.seq !== undefined)?.seq ?? 1) - 1;
    let pageToken = '';
    do {
      // A pageToken continues the same query, and wins over afterSeq.
      const page = await this.client.listMessages(pageToken ? { contextId, pageSize: this.pageSize, pageToken } : { contextId, afterSeq, pageSize: this.pageSize });
      this.store.addMessages(contextId, page.messages);
      pageToken = page.messages.length === 0 ? '' : page.nextPageToken;
    } while (pageToken);
  }

  /**
   * Read again what a lag, a reset or a skipped frame may have hidden: the
   * thread list, the read state, the asks (one resolved meanwhile must close
   * for me), who is in every opened thread and its messages from the oldest held
   * on, and how far the messages I sent have got where that is not over. A read
   * that failed is told to `onError` and all of it is tried again, waiting
   * longer each time, until it went well or the session stops; what the hub
   * refuses is not asked again. Until then the stream state says `lagged` or
   * `stale`.
   */
  async resync(): Promise<void> {
    if (this.resyncing) {
      this.resyncAgain = true;
      return;
    }
    this.resyncing = true;
    const onceMore = !this.stopped;
    let tries = 0;
    try {
      for (;;) {
        this.resyncAgain = false;
        const whole = await this.readAgain();
        if (onceMore && this.stopped) return;
        if (whole && !this.resyncAgain) break;
        if (whole) continue;
        if (!onceMore) return;
        tries += 1;
        await this.pause(defaultDelayMs(tries));
        if (this.stopped) return;
      }
      this.store.caughtUp();
    } finally {
      this.resyncing = false;
    }
  }

  /** One pass over all that is held. Each read stands alone, so one that fails does not keep the others from being made. Says whether none needs another try. */
  private async readAgain(): Promise<boolean> {
    let whole = true;
    const read = async (what: () => Promise<void>) => {
      try {
        await what();
      } catch (error) {
        const failure = asProtocolError(error);
        this.options.onError?.(failure);
        if (mayPass(failure)) whole = false;
      }
    };
    await read(() => this.loadThreads());
    for (const contextId of this.openThreads()) {
      this.asksAgain.add(contextId);
      await read(() => this.readAsks(contextId));
    }
    for (const contextId of this.opened) {
      await read(() => this.loadMembers(contextId));
      await read(() => this.rereadMessages(contextId));
    }
    for (const messageId of this.store.openDeliveries()) await read(() => this.loadDeliveries(messageId));
    return whole;
  }

  /** Wait, until the time is over or the session stops. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.client.timers.setTimeout(() => { this.wake = undefined; resolve(); }, ms);
      this.wake = () => {
        this.wake = undefined;
        this.client.timers.clearTimeout(timer);
        resolve();
      };
    });
  }

  /**
   * Send to a thread. The message shows at once as `sending`; it becomes
   * `sent` when the hub takes it and takes its place when the hub's copy
   * arrives on the stream. A refusal leaves it `failed` with the reason, and
   * rejects with the same `ProtocolError`.
   */
  async send(contextId: string, content: string | Part[], options: SendOptions = {}): Promise<MessageView | undefined> {
    const parts: Part[] = typeof content === 'string' ? [{ text: content }] : content;
    const messageId = options.messageId ?? this.newMessageId();
    const request = buildSendRequest(contextId, parts, { ...options, messageId });
    this.store.removePending(messageId);
    this.store.addPending({ ...request.message, contextId });
    try {
      this.store.sendAccepted(messageId, await this.client.sendMessage(request));
    } catch (error) {
      const failure = asProtocolError(error, 'SendMessage');
      this.store.sendFailed(messageId, failure.toShape());
      throw failure;
    }
    return this.store.messageById(messageId);
  }

  /**
   * Send immediately with `delivery/v1` `mode: 'interrupt'`, cancelling the
   * thread's active turn before delivering this message.
   */
  async sendImmediately(contextId: string, content: string | Part[], options: SendOptions = {}): Promise<MessageView | undefined> {
    return this.send(contextId, content, { ...options, mode: 'interrupt' });
  }

  /**
   * Interrupt an active task via A2A `CancelTask`.
   */
  async interrupt(taskId: string): Promise<Task> {
    return this.client.cancelTask({ id: taskId });
  }

  /** Open a direct thread with a member by sending to its card's tenant, with no thread named. Resolves to the new thread's id. */
  async sendTo(tenant: string, content: string | Part[], options: SendOptions = {}): Promise<string | undefined> {
    const parts: Part[] = typeof content === 'string' ? [{ text: content }] : content;
    const messageId = options.messageId ?? this.newMessageId();
    const response = await this.client.sendMessage(buildSendRequest(undefined, parts, { ...options, messageId, tenant }));
    const contextId = response.task?.contextId ?? response.message?.contextId;
    if (contextId) {
      this.store.addPending({ ...buildSendRequest(contextId, parts, { ...options, messageId }).message, contextId });
      this.store.sendAccepted(messageId, response);
      void this.refreshThread(contextId);
    }
    return contextId || undefined;
  }

  /**
   * Answer an ask: a message in the ask's task (`taskId`) that replies to the
   * message that asked (`replyTo`) and names the ask (`elicitationIds`). It
   * makes no new task: the hub answers with the ask's task. `data` fills its
   * form. When the hub says the ask is closed, the thread's asks are read again,
   * so that it closes here too.
   */
  async answer(askKey: string, reply: { text: string; data?: JsonValue; formId?: string }, options: SendOptions = {}): Promise<MessageView | undefined> {
    const view = this.store.getState().asks[askKey];
    if (!view || view.contextId === undefined) throw localError('invalid', `no such ask: ${askKey}`);
    // Always a text part: a client that draws no form still reads the answer.
    const parts: Part[] = [{ text: reply.text }];
    if (reply.data !== undefined) parts.push(structuredInputPart(reply.data, reply.formId));
    const replyTo = view.messageId ?? options.replyTo;
    const { contextId } = view;
    try {
      return await this.send(contextId, parts, {
        ...options,
        taskId: view.taskId,
        ...(replyTo !== undefined ? { replyTo } : {}),
        elicitationIds: [view.elicitationId],
      });
    } catch (error) {
      if (asProtocolError(error).word === wordOf(REASONS.ASK_CLOSED) && !this.stopped) void this.loadAsks(contextId);
      throw error;
    }
  }

  /** Mark a thread read up to a `seq`; default, its newest message. */
  async markRead(contextId: string, upToSeq?: number): Promise<void> {
    const seq = upToSeq ?? this.store.getState().threads[contextId]?.thread.lastSeq;
    if (seq === undefined) return;
    const result = await this.client.markRead({ contextId, upToSeq: seq });
    this.store.setReadStates([{ contextId, ...result }]);
  }

  /** Edit a message of mine. The stream brings the change; the result is applied too, for a client with no stream. */
  async edit(messageId: string, parts: Part[], ifRev?: number): Promise<void> {
    const message = await this.client.editMessage(ifRev === undefined ? { messageId, parts } : { messageId, parts, ifRev });
    const contextId = message.contextId ?? this.store.messageById(messageId)?.contextId;
    if (contextId) this.store.addMessages(contextId, [message]);
  }

  async remove(messageId: string): Promise<void> {
    await this.client.deleteMessage({ messageId });
  }

  async react(messageId: string, emoji: string, remove = false): Promise<void> {
    await this.client.react(remove ? { messageId, emoji, remove } : { messageId, emoji });
  }

  async pin(contextId: string, messageId: string, remove = false): Promise<void> {
    await this.client.pin(remove ? { contextId, messageId, remove } : { contextId, messageId });
  }

  /** Who the message reached, from the hub (for the sender and the thread's owners). */
  async loadDeliveries(messageId: string): Promise<void> {
    let pageToken = '';
    do {
      const page = await this.client.listDeliveries(pageToken ? { messageId, pageSize: this.pageSize, pageToken } : { messageId, pageSize: this.pageSize });
      this.store.setDeliveries(messageId, page.deliveries);
      pageToken = page.nextPageToken;
    } while (pageToken);
  }

  /** The cursor to keep for the next run. */
  cursor(): string | undefined {
    return this.stream?.cursor();
  }
}

export function createProtocolSession(options: SessionOptions): ProtocolSession {
  return new ProtocolSession(options);
}
