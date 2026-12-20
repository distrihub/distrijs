/**
 * A member's conversation, live: a client, a store, and the one thread stream
 * that keeps the store current.
 *
 * It does what a chat screen needs and nothing a hub should decide: it loads,
 * subscribes, sends with a message shown at once, and reads again what it
 * missed when the hub says it lagged.
 */
import type { Message, Part, SendMessageRequest } from './a2a';
import type { ProtocolClient } from './client';
import { asProtocolError, type ProtocolError } from './errors';
import type { ThreadEvent } from './events';
import {
  addressing, deliveryRequest, elicitationReply, labels, structuredInputPart, threadMessage,
  type AddressingData, type DeliveryMode, type LabelsData, type MessageKind, type Mention, type NotifyMode, type Target,
} from './extensions';
import type { JsonValue } from './schema';
import { createProtocolStore, type Me, type MessageView, type ProtocolStore } from './store';
import type { StreamHandle } from './stream';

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
  /** The asks this message answers. */
  elicitationIds?: string[];
  /** Honoured by the hub only on the message that opens a thread. */
  labels?: LabelsData;
  /** Wait for the receiver's task to finish before the call returns. Default: no, the hub answers as soon as it has the message. */
  wait?: boolean;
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
  if (options.replyTo !== undefined) message = threadMessage.write(message, { replyTo: options.replyTo });
  const address: AddressingData = {};
  if (options.to !== undefined) address.to = options.to;
  if (options.mentions !== undefined) address.mentions = options.mentions;
  if (options.kind !== undefined) address.kind = options.kind;
  if (Object.keys(address).length > 0) message = addressing.write(message, address);
  if (options.elicitationIds !== undefined && options.elicitationIds.length > 0) {
    message = elicitationReply.write(message, { elicitationIds: options.elicitationIds });
  }
  let request: SendMessageRequest = { message };
  if (options.tenant !== undefined) request.tenant = options.tenant;
  if (!options.wait) request.configuration = { returnImmediately: true };
  if (options.mode !== undefined || options.notify !== undefined) {
    request = deliveryRequest.write(request, {
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.notify !== undefined ? { notify: options.notify } : {}),
    });
  }
  if (options.labels !== undefined) request = labels.write(request, options.labels);
  return request;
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

  constructor(options: SessionOptions) {
    this.options = options;
    this.client = options.client;
    this.store = options.store ?? createProtocolStore(options.me);
    this.pageSize = options.pageSize ?? 50;
    this.newMessageId = options.newMessageId ?? newId;
  }

  /** Subscribe, then load my threads and what I have not read. Subscribing first means nothing falls between the two. */
  async start(): Promise<void> {
    this.stopped = false;
    this.subscribe(this.options.cursor);
    await this.loadThreads();
  }

  stop(): void {
    this.stopped = true;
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
      onLagged: (event) => {
        this.options.onLagged?.(event);
        // The stream is over. Open a new one from now, then read again what the gap hid.
        if (!this.stopped) {
          this.subscribe();
          void this.resync();
        }
      },
      onReset: () => { void this.resync(); },
    });
  }

  private onEvent(event: ThreadEvent): void {
    this.store.applyEvent(event);
    if (event.lagged || event.reset) return;
    const known = event.contextId in this.store.getState().threads;
    const foreign = event.change !== undefined && !['message_edited', 'message_deleted', 'reaction', 'pin', 'typing'].includes(event.change.type);
    // A thread I did not know, or a change this version cannot apply: ask the hub what the thread is now.
    if (!known || foreign) void this.refreshThread(event.contextId);
  }

  private async refreshThread(contextId: string): Promise<void> {
    if (this.fetching.has(contextId)) return;
    this.fetching.add(contextId);
    try {
      this.store.upsertThread(await this.client.getThread({ contextId }));
      const { states } = await this.client.getReadState({ contextIds: [contextId] });
      this.store.setReadStates(states);
      if (this.opened.has(contextId)) await this.loadMembers(contextId);
    } catch (error) {
      this.options.onError?.(asProtocolError(error));
    } finally {
      this.fetching.delete(contextId);
    }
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

  /** Open a thread: who is in it, and its newest messages. */
  async openThread(contextId: string): Promise<void> {
    this.opened.add(contextId);
    if (!(contextId in this.store.getState().threads)) this.store.upsertThread(await this.client.getThread({ contextId }));
    const [, page] = await Promise.all([
      this.loadMembers(contextId),
      this.client.listMessages({ contextId, pageSize: this.pageSize }),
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

  /**
   * Read again what a lag or a reset may have hidden: the thread list, the read
   * state, and every opened thread from its oldest held message on (so edits
   * and deletes made meanwhile are seen, not only new messages).
   */
  async resync(): Promise<void> {
    try {
      await this.loadThreads();
      for (const contextId of this.opened) {
        const held = this.store.getState().messages[contextId] ?? [];
        let afterSeq = (held.find((m) => m.seq !== undefined)?.seq ?? 1) - 1;
        for (;;) {
          const page = await this.client.listMessages({ contextId, afterSeq, pageSize: this.pageSize });
          this.store.addMessages(contextId, page.messages);
          const last = page.messages.map((m) => threadMessage.peek(m)?.seq ?? 0).reduce((a, b) => Math.max(a, b), afterSeq);
          if (page.messages.length === 0 || page.nextPageToken === '' || last === afterSeq) break;
          afterSeq = last;
        }
      }
      this.store.caughtUp();
    } catch (error) {
      this.options.onError?.(asProtocolError(error));
    }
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

  /** Answer an ask: a reply to its thread that names it. `data` fills its form. */
  async answer(askKey: string, reply: { text: string; data?: JsonValue; formId?: string }, options: SendOptions = {}): Promise<MessageView | undefined> {
    const view = this.store.getState().asks[askKey];
    if (!view || view.ask.thread === undefined) throw asProtocolError(new Error(`no such ask: ${askKey}`));
    // Always a text part: a client that draws no form still reads the answer.
    const parts: Part[] = [{ text: reply.text }];
    if (reply.data !== undefined) parts.push(structuredInputPart(reply.data, reply.formId));
    return this.send(view.ask.thread, parts, { ...options, elicitationIds: [view.ask.id] });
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
