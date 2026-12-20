/**
 * The extensions that put people into A2A: our six, and typed views of the two
 * adopted ones (Elicitation with Structured Input, and A2UI).
 *
 * An extension's data sits in `metadata` under the extension's URI, never as a
 * bare key (A2UI's renderer capabilities are the one exception, as A2UI defines
 * them). Each view below reads and writes exactly there, and a message or an
 * artifact that carries one also lists the URI in its `extensions`.
 *
 * Who may write what: `sender`, `seq`, the revisions and every delivery state
 * are the hub's; a client that sends them has them dropped or is refused. The
 * views say which is which.
 */
import type { AgentCard, AgentExtension, Metadata, Part } from './a2a';
import {
  accepts, arr, bool, int, json, obj, oneOf, opt, parse, str, struct,
  type JsonObject, type JsonValue, type Schema,
} from './schema';

export const DISTRI_EXTENSION_BASE = 'https://distri.dev/a2a/extensions/';

export const SENDER_URI = 'https://distri.dev/a2a/extensions/sender/v1';
export const THREAD_URI = 'https://distri.dev/a2a/extensions/thread/v1';
export const ADDRESSING_URI = 'https://distri.dev/a2a/extensions/addressing/v1';
export const DELIVERY_URI = 'https://distri.dev/a2a/extensions/delivery/v1';
export const REVISIONS_URI = 'https://distri.dev/a2a/extensions/revisions/v1';
export const LABELS_URI = 'https://distri.dev/a2a/extensions/labels/v1';
/** Ours, but it lives inside an Elicitation's own `metadata`, not on a message. */
export const ASK_URI = 'https://distri.dev/a2a/extensions/ask/v1';

/** Adopted. A draft: the URI changes when it graduates, so name it only through this constant. */
export const ELICITATION_URI = 'https://github.com/a2aproject/experimental-ext-elicitation/tree/main/v1';
/** The commit of the Elicitation draft these types were read from. */
export const ELICITATION_PINNED_COMMIT = 'aaa7aa1d30655fdea143092fa95809a726a60c82';
/** Adopted with Elicitation: the form of an ask is a Structured Input data part. */
export const STRUCTURED_INPUT_URI = 'https://github.com/a2aproject/experimental-ext-structured-input/tree/main/v1';
/** Adopted for cards. */
export const A2UI_URI = 'https://a2ui.org/a2a-extension/a2ui/v1.0';
/** Named by the sender extension; written by the hub for an agent that declares it. */
export const SHARED_TASK_URI = 'https://a2a-protocol.org/extensions/shared-task/v1';

/** The six that are ours, in the order CONTRACT.md lists them. */
export const DISTRI_EXTENSIONS = [SENDER_URI, THREAD_URI, ADDRESSING_URI, DELIVERY_URI, REVISIONS_URI, LABELS_URI] as const;
/** The eight a full client activates. */
export const ALL_EXTENSIONS = [...DISTRI_EXTENSIONS, ELICITATION_URI, A2UI_URI] as const;

/** The value of the `A2A-Extensions` header: the URIs, comma-separated. */
export function extensionsHeader(uris: readonly string[]): string {
  return [...new Set(uris)].join(', ');
}

/** The URIs a server says it activated, from its `A2A-Extensions` response header. */
export function parseExtensionsHeader(value: string | null | undefined): string[] {
  if (!value) return [];
  return value.split(',').map((s) => s.trim()).filter((s) => s !== '');
}

interface Holder {
  metadata?: Metadata;
}

function listsExtensions(holder: object): holder is { extensions?: string[] } {
  return 'messageId' in holder || 'artifactId' in holder;
}

export interface ExtensionView<T> {
  readonly uri: string;
  readonly schema: Schema<T>;
  /** The data under the URI, checked. `undefined` when absent; throws a `ShapeError` when malformed. */
  read(holder: Holder | undefined): T | undefined;
  /** As `read`, but `undefined` for malformed data too: for drawing, where a bad neighbour must not blank the page. */
  peek(holder: Holder | undefined): T | undefined;
  /** A copy of the holder with the data under the URI (and the URI listed, on a message or an artifact). */
  write<H extends Holder>(holder: H, data: T): H;
  /** A copy of the holder without it. */
  remove<H extends Holder>(holder: H): H;
}

/** Read whatever sits under a URI, unchecked. */
export function readExtension(holder: Holder | undefined, uri: string): JsonValue | undefined {
  return holder?.metadata?.[uri];
}

/** A copy of the holder with `data` under `uri` in its metadata. */
export function writeExtension<H extends Holder>(holder: H, uri: string, data: JsonValue): H {
  const next: H = { ...holder, metadata: { ...(holder.metadata ?? {}), [uri]: data } };
  if (listsExtensions(next)) {
    const listed = next.extensions ?? [];
    if (!listed.includes(uri)) next.extensions = [...listed, uri];
  }
  return next;
}

export function removeExtension<H extends Holder>(holder: H, uri: string): H {
  if (holder.metadata === undefined || !(uri in holder.metadata)) return holder;
  const metadata: Metadata = { ...holder.metadata };
  delete metadata[uri];
  const next: H = { ...holder, metadata };
  if (Object.keys(metadata).length === 0) delete next.metadata;
  if (listsExtensions(next) && next.extensions) {
    const listed = next.extensions.filter((u) => u !== uri);
    if (listed.length === 0) delete next.extensions;
    else next.extensions = listed;
  }
  return next;
}

export function defineExtension<T>(uri: string, schema: Schema<T>): ExtensionView<T> {
  return {
    uri,
    schema,
    read(holder) {
      const raw = readExtension(holder, uri);
      return raw === undefined ? undefined : schema.read(raw, `metadata[${uri}]`, { unknown: [] });
    },
    peek(holder) {
      const raw = readExtension(holder, uri);
      return raw !== undefined && accepts(schema, raw) ? raw : undefined;
    },
    write(holder, data) {
      parse(schema, data);
      return writeExtension(holder, uri, data as unknown as JsonValue);
    },
    remove(holder) {
      return removeExtension(holder, uri);
    },
  };
}

// ── sender/v1 ────────────────────────────────────────────────────────────────

export const SENDER_KINDS = ['person', 'agent', 'system'] as const;
export type SenderKind = (typeof SENDER_KINDS)[number];
export const STANDINGS = ['owner', 'lead', 'member', 'guest', 'engine'] as const;
export type Standing = (typeof STANDINGS)[number];

/** Who wrote a message. All of it is set by the hub from the login. */
export interface SenderData {
  /** The member's id, which never changes. */
  id: string;
  kind: SenderKind;
  name: string;
  handle: string;
  standing: Standing;
  /** A member id; only from a delegation token. */
  onBehalfOf?: string;
  /** RFC 3339. */
  sentAt: string;
  cardUrl?: string;
}

export const senderSchema = obj<SenderData>('sender/v1', {
  id: str,
  kind: oneOf('sender kind', SENDER_KINDS),
  name: str,
  handle: str,
  standing: oneOf('standing', STANDINGS),
  onBehalfOf: opt(str),
  sentAt: str,
  cardUrl: opt(str),
});

/** On `Message.metadata`, and on `TaskStatusUpdateEvent.metadata` when a member wrote the status message. Hub-set. */
export const sender = defineExtension(SENDER_URI, senderSchema);

// ── thread/v1 ────────────────────────────────────────────────────────────────

export interface ThreadMessageData {
  /** Hub-set: the message's place in its thread, from 1, no gaps. Absent on what a client sends. */
  seq?: number;
  /** Client-set: the `messageId` this one replies to. */
  replyTo?: string;
}

export const threadMessageSchema = obj<ThreadMessageData>('thread/v1 (message)', {
  seq: opt(int),
  replyTo: opt(str),
});

/** On `Message.metadata`. */
export const threadMessage = defineExtension(THREAD_URI, threadMessageSchema);

// ── addressing/v1 ────────────────────────────────────────────────────────────

export const TARGET_KINDS = ['member', 'team', 'role', 'everyone'] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

/** Whom a message is for. The channel is the `contextId`, never a target. */
export interface Target {
  kind: TargetKind;
  /** Absent for `everyone`. */
  id?: string;
}

export interface Mention {
  /** The member mentioned. */
  id: string;
  /** Index of the text part. */
  part: number;
  /** Offsets in Unicode code points of that part, not UTF-16 units. */
  start: number;
  end: number;
}

export const MESSAGE_KINDS = ['note', 'work', 'report', 'debrief', 'decision', 'ask'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** Client-set, checked by the hub. Absent `to` means every participant, each by their level. */
export interface AddressingData {
  to?: Target[];
  mentions?: Mention[];
  /** Default `note`. `work` needs standing owner, lead or engine. */
  kind?: MessageKind;
}

export const targetSchema = obj<Target>('target', { kind: oneOf('target kind', TARGET_KINDS), id: opt(str) });
export const mentionSchema = obj<Mention>('mention', { id: str, part: int, start: int, end: int });
export const addressingSchema = obj<AddressingData>('addressing/v1', {
  to: opt(arr(targetSchema)),
  mentions: opt(arr(mentionSchema)),
  kind: opt(oneOf('message kind', MESSAGE_KINDS)),
});

/** On `Message.metadata`. */
export const addressing = defineExtension(ADDRESSING_URI, addressingSchema);

/** The kind of a message; `note` when it says nothing, which is what a plain client sends. */
export function messageKindOf(holder: Holder | undefined): MessageKind {
  return addressing.peek(holder)?.kind ?? 'note';
}

/** A mention's offsets for a JavaScript string (UTF-16), from its code point offsets. */
export function mentionRange(text: string, mention: Pick<Mention, 'start' | 'end'>): { start: number; end: number } {
  const points = Array.from(text);
  const units = (n: number) => points.slice(0, n).join('').length;
  return { start: units(mention.start), end: units(mention.end) };
}

/** Code point offsets for a mention that covers `[start, end)` of a JavaScript string. */
export function mentionOffsets(text: string, start: number, end: number): { start: number; end: number } {
  return { start: Array.from(text.slice(0, start)).length, end: Array.from(text.slice(0, end)).length };
}

// ── delivery/v1 (with read state) ────────────────────────────────────────────

export const DELIVERY_MODES = ['next_turn', 'interrupt'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];
export const NOTIFY_MODES = ['normal', 'silent'] as const;
export type NotifyMode = (typeof NOTIFY_MODES)[number];

/** Client-set, on `SendMessageRequest.metadata`. */
export interface DeliveryRequestData {
  /** Default `next_turn`. */
  mode?: DeliveryMode;
  notify?: NotifyMode;
}

export interface DeliveryCounts {
  queued: number;
  delivered: number;
  read: number;
  rejected: number;
}

/** Hub-set, on `Task.metadata`: how far the one sent message has got, counted over its receivers. */
export interface DeliveryTaskData {
  counts: DeliveryCounts;
  position?: number;
}

/** The delivery states as the wire spells them. */
export const DELIVERY_WIRE_STATES = ['queued', 'delivered', 'interrupted', 'read', 'rejected'] as const;
export type DeliveryWireState = (typeof DELIVERY_WIRE_STATES)[number];

/** Hub-set, on `TaskStatusUpdateEvent.metadata`: one receiver's delivery moved. */
export interface DeliveryStatusData {
  /** The receiving member's id. */
  receiver: string;
  state: DeliveryWireState;
  reason?: string;
  /** RFC 3339. */
  at: string;
}

/** On the member's card, in the extension's `params`. */
export interface DeliveryCardParams {
  interrupt: boolean;
}

export const deliveryRequestSchema = obj<DeliveryRequestData>('delivery/v1 (request)', {
  mode: opt(oneOf('delivery mode', DELIVERY_MODES)),
  notify: opt(oneOf('notify', NOTIFY_MODES)),
});
export const deliveryCountsSchema = obj<DeliveryCounts>('delivery counts', { queued: int, delivered: int, read: int, rejected: int });
export const deliveryTaskSchema = obj<DeliveryTaskData>('delivery/v1 (task)', { counts: deliveryCountsSchema, position: opt(int) });
export const deliveryWireStateSchema = oneOf('delivery state', DELIVERY_WIRE_STATES);
export const deliveryStatusSchema = obj<DeliveryStatusData>('delivery/v1 (status)', {
  receiver: str,
  state: deliveryWireStateSchema,
  reason: opt(str),
  at: str,
});
export const deliveryCardParamsSchema = obj<DeliveryCardParams>('delivery/v1 (card)', { interrupt: bool });

/** On `SendMessageRequest.metadata`. Client-set. */
export const deliveryRequest = defineExtension(DELIVERY_URI, deliveryRequestSchema);
/** On `Task.metadata`. Hub-set. */
export const deliveryTask = defineExtension(DELIVERY_URI, deliveryTaskSchema);
/** On `TaskStatusUpdateEvent.metadata`. Hub-set. */
export const deliveryStatus = defineExtension(DELIVERY_URI, deliveryStatusSchema);

// ── revisions/v1 ─────────────────────────────────────────────────────────────

export interface Reaction {
  emoji: string;
  count: number;
  /** Whether the member reading this is one of the `count`. */
  mine: boolean;
}

/** Hub-set, on `Message.metadata`. */
export interface RevisionsData {
  /** From 1; one more on each change. */
  rev: number;
  editedAt?: string;
  /** A tombstone: the message keeps its seq and its sender, and has no content. */
  deleted?: boolean;
  reactions?: Reaction[];
  pinned?: boolean;
}

export const reactionSchema = obj<Reaction>('reaction', { emoji: str, count: int, mine: bool });
export const revisionsSchema = obj<RevisionsData>('revisions/v1', {
  rev: int,
  editedAt: opt(str),
  deleted: opt(bool),
  reactions: opt(arr(reactionSchema)),
  pinned: opt(bool),
});

/** On `Message.metadata`. Hub-set. */
export const revisions = defineExtension(REVISIONS_URI, revisionsSchema);

// ── labels/v1 ────────────────────────────────────────────────────────────────

/**
 * On the Thread object and on `Task.metadata`, read from the thread and never
 * copied to each message. On `SendMessageRequest.metadata` it is honoured only
 * on the message that opens a thread.
 */
export interface LabelsData {
  /** Opaque. A product puts its own id here (a project's, for one). */
  scope?: string;
  tags?: string[];
}

export const labelsSchema = obj<LabelsData>('labels/v1', { scope: opt(str), tags: opt(arr(str)) });

export const labels = defineExtension(LABELS_URI, labelsSchema);

// ── Elicitation (adopted), with ask/v1 inside it and Structured Input for the form ──

export const ELICITATION_STATES = [
  'ELICITATION_STATE_UNSPECIFIED',
  'ELICITATION_STATE_WAITING',
  'ELICITATION_STATE_BLOCKED',
  'ELICITATION_STATE_RESOLVED',
] as const;
export type ElicitationState = (typeof ELICITATION_STATES)[number];

export interface ElicitationResolution {
  /** The reply that resolved it. Absent when the server closed it (a timeout, a cancel). */
  messageId?: string;
  data?: JsonValue;
}

export interface Elicitation {
  elicitationId: string;
  state: ElicitationState;
  /** What is asked. */
  data?: JsonValue;
  /** Set when the state is RESOLVED. */
  resolution?: ElicitationResolution;
  /** Ours sits here, under `ASK_URI`. */
  metadata?: JsonObject;
}

/** On `Task.metadata` (every elicitation of the task) and on `TaskStatus.message.metadata` (those that changed). Hub-set. */
export interface ElicitationTaskData {
  elicitations: Elicitation[];
}

/** On the `Message.metadata` of a reply: which elicitations it answers. Client-set. */
export interface ElicitationReplyData {
  elicitationIds: string[];
}

export const ASK_OUTCOMES = ['accept', 'decline', 'cancel', 'timed_out'] as const;
/** `resolution.data.outcome`. */
export type AskOutcome = (typeof ASK_OUTCOMES)[number];

/** Ours, in `Elicitation.metadata[ASK_URI]`. Hub-set. */
export interface AskData {
  /** Who may answer, named as addressing names its targets. */
  mayAnswer: Target[];
  /** Only a person's reply resolves it. */
  peopleOnly: boolean;
  expiresAt?: string;
}

export const elicitationStateSchema = oneOf('ElicitationState', ELICITATION_STATES);
export const elicitationSchema = obj<Elicitation>('Elicitation', {
  elicitationId: str,
  state: elicitationStateSchema,
  data: opt(json),
  resolution: opt(obj<ElicitationResolution>('ElicitationResolution', { messageId: opt(str), data: opt(json) })),
  metadata: opt(struct),
});
export const elicitationTaskSchema = obj<ElicitationTaskData>('elicitation (task)', { elicitations: arr(elicitationSchema) });
export const elicitationReplySchema = obj<ElicitationReplyData>('elicitation (reply)', { elicitationIds: arr(str) });
export const askSchema = obj<AskData>('ask/v1', { mayAnswer: arr(targetSchema), peopleOnly: bool, expiresAt: opt(str) });

/** On `Task.metadata`, and on a status message's metadata. Hub-set. */
export const elicitationTask = defineExtension(ELICITATION_URI, elicitationTaskSchema);
/** On a reply's `Message.metadata`. Client-set. */
export const elicitationReply = defineExtension(ELICITATION_URI, elicitationReplySchema);
/** On `Elicitation.metadata`. Hub-set. */
export const ask = defineExtension(ASK_URI, askSchema);

/** The outcome of a resolved elicitation, when its resolution carries one of ours. */
export function outcomeOf(resolution: ElicitationResolution | undefined): AskOutcome | undefined {
  const data = resolution?.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  return ASK_OUTCOMES.find((o) => o === data.outcome);
}

export const STRUCTURED_INPUT_TYPES = ['input_schema', 'structured_input', 'validation_error'] as const;
export type StructuredInputType = (typeof STRUCTURED_INPUT_TYPES)[number];

/** On `Part.metadata`: what a data part of a form is. */
export interface StructuredInputData {
  type: StructuredInputType;
  /** Ties an `input_schema` to its `structured_input` reply. */
  id?: string;
}

export const structuredInputSchema = obj<StructuredInputData>('structured input', {
  type: oneOf('structured input type', STRUCTURED_INPUT_TYPES),
  id: opt(str),
});

/** On `Part.metadata`. */
export const structuredInput = defineExtension(STRUCTURED_INPUT_URI, structuredInputSchema);

export const JSON_SCHEMA_MEDIA_TYPE = 'application/schema+json';

/** The form of a message, if it carries one: the JSON Schema of its `input_schema` part. */
export function formOf(parts: readonly Part[]): { schema: JsonValue; id?: string } | undefined {
  for (const part of parts) {
    const info = structuredInput.peek(part);
    if (info?.type === 'input_schema' && part.data !== undefined) return { schema: part.data, id: info.id };
  }
  return undefined;
}

/** A `structured_input` data part: the reply to a form. */
export function structuredInputPart(data: JsonValue, id?: string): Part {
  const part: Part = { data };
  return structuredInput.write(part, id === undefined ? { type: 'structured_input' } : { type: 'structured_input', id });
}

// ── A2UI (adopted) ───────────────────────────────────────────────────────────

export const A2UI_MEDIA_TYPE = 'application/a2ui+json';
/** A bare key on `Message.metadata`, as A2UI defines it. */
export const A2UI_RENDERER_CAPABILITIES_KEY = 'a2uiRendererCapabilities';

/** One A2UI message. Its inside is A2UI's own and is carried as it came. */
export type A2uiMessage = JsonObject;

/** On the member's card, in the extension's `params`. */
export interface A2uiCardParams {
  supportedCatalogIds: string[];
}

export const a2uiCardParamsSchema = obj<A2uiCardParams>('a2ui (card)', { supportedCatalogIds: arr(str) });

/** Whether a part is an A2UI card. The media type decides; `metadata.mimeType` repeats it. */
export function isA2uiPart(part: Part): boolean {
  return part.data !== undefined && (part.mediaType === A2UI_MEDIA_TYPE || part.metadata?.mimeType === A2UI_MEDIA_TYPE);
}

/** The A2UI messages of a part; `undefined` when it is not an A2UI part or is not an array of objects. */
export function readA2ui(part: Part): A2uiMessage[] | undefined {
  if (!isA2uiPart(part)) return undefined;
  return accepts(arr(struct), part.data) ? part.data : undefined;
}

/** An A2UI data part. A message that carries one must also carry a text part. */
export function a2uiPart(messages: A2uiMessage[]): Part {
  return { data: messages, mediaType: A2UI_MEDIA_TYPE, metadata: { mimeType: A2UI_MEDIA_TYPE } };
}

export function readRendererCapabilities(holder: Holder | undefined): JsonValue | undefined {
  return holder?.metadata?.[A2UI_RENDERER_CAPABILITIES_KEY];
}

export function writeRendererCapabilities<H extends Holder>(holder: H, capabilities: JsonValue): H {
  return { ...holder, metadata: { ...(holder.metadata ?? {}), [A2UI_RENDERER_CAPABILITIES_KEY]: capabilities } };
}

// ── What a card declares ─────────────────────────────────────────────────────

/** The declaration of an extension on a card, if the card has it. */
export function declaredExtension(card: Pick<AgentCard, 'capabilities'> | undefined, uri: string): AgentExtension | undefined {
  return card?.capabilities.extensions?.find((e) => e.uri === uri);
}

/** Whether a member takes an interrupt: its card says so. A card that says nothing does not. */
export function takesInterrupt(card: Pick<AgentCard, 'capabilities'> | undefined): boolean {
  const params = declaredExtension(card, DELIVERY_URI)?.params;
  return accepts(deliveryCardParamsSchema, params) && params.interrupt;
}

/** The A2UI catalogs a member can draw; none when its card does not declare A2UI. */
export function supportedCatalogs(card: Pick<AgentCard, 'capabilities'> | undefined): string[] {
  const params = declaredExtension(card, A2UI_URI)?.params;
  return accepts(a2uiCardParamsSchema, params) ? params.supportedCatalogIds : [];
}
