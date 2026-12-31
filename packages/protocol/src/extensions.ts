/**
 * The extensions that put people into A2A: our six, and typed views of the two
 * adopted ones (Elicitation with Structured Input, and A2UI).
 *
 * An extension's data sits in `metadata` under the extension's URI, never as a
 * bare key (A2UI's renderer capabilities are the one exception, as A2UI defines
 * them). Each view below reads and writes exactly there, and a message or an
 * artifact that carries one also lists the URI in its `extensions`.
 *
 * Who may write what: only the hub writes `sender`, `seq`, the revisions,
 * delivery counts and states, and an elicitation's state. A value a client sends
 * for any of them is dropped before anything is stored, the send goes on, and
 * the client's value appears nowhere. The views say which is which.
 *
 * The data's types are generated from canopy's schema; the URIs, the views and
 * what is worked out from them are here.
 */
import type { AgentCard } from './a2a';
import {
  a2uiParamsSchema, a2uiRendererCapabilitiesSchema, addressingSchema, askExtSchema, askOutcomeSchema, askRequestSchema,
  deliveryCardParamsSchema, deliveryRequestSchema, deliveryTaskSchema, deliveryUpdateSchema, elicitationReplySchema,
  elicitationTaskSchema, labelsSchema, revisionsSchema, senderSchema, sharedTaskSenderSchema, structuredInputSchema, threadMessageSchema,
  type A2uiParams, type AgentExtension, type AskOutcome, type ElicitationResolution, type Mention, type MessageKind,
  type Metadata, type Part,
} from './generated/wire';
import { accepts, arr, parse, struct, type JsonObject, type JsonValue, type Schema } from './schema';

export {
  a2uiParamsSchema, a2uiRendererCapabilitiesSchema, addressingSchema, askDataSchema, askExtSchema, askOutcomeSchema,
  askRequestSchema, deliveryCardParamsSchema, deliveryCountsSchema, deliveryModeSchema, deliveryRequestSchema,
  deliveryStateSchema, deliveryTaskSchema, deliveryUpdateSchema, DELIVERY_MODES, DELIVERY_STATES, elicitationOnMessageSchema,
  elicitationReplySchema, elicitationResolutionSchema, elicitationSchema, elicitationStateSchema, elicitationTaskSchema,
  ELICITATION_STATES, labelsSchema, mentionSchema, messageKindSchema, MESSAGE_KINDS, notifyModeSchema, NOTIFY_MODES,
  outcomeSchema, OUTCOMES, reactionSchema, revisionsSchema, senderKindSchema, senderSchema, SENDER_KINDS,
  sharedTaskSenderSchema, standingSchema, STANDINGS, structuredInputSchema, structuredInputTypeSchema, STRUCTURED_INPUT_TYPES,
  targetKindSchema, targetSchema, TARGET_KINDS, threadMessageSchema,
  type A2uiParams, type A2uiRendererCapabilities, type AddressingData, type AskData, type AskExt, type AskOutcome,
  type AskRequest, type DeliveryCardParams, type DeliveryCounts, type DeliveryMode, type DeliveryRequestData,
  type DeliveryState, type DeliveryTaskData, type DeliveryUpdate, type Elicitation, type ElicitationOnMessage,
  type ElicitationReplyData, type ElicitationResolution, type ElicitationState, type ElicitationTaskData, type LabelsData,
  type Mention, type MessageKind, type NotifyMode, type Outcome, type Reaction, type RevisionsData, type SenderData,
  type SenderKind, type SharedTaskSender, type Standing, type StructuredInputData, type StructuredInputType, type Target,
  type TargetKind, type ThreadMessageData,
} from './generated/wire';

export const DISTRI_EXTENSION_BASE = 'https://distri.dev/a2a/extensions/';

export const SENDER_URI = 'https://distri.dev/a2a/extensions/sender/v1';
export const THREAD_URI = 'https://distri.dev/a2a/extensions/thread/v1';
export const ADDRESSING_URI = 'https://distri.dev/a2a/extensions/addressing/v1';
export const DELIVERY_URI = 'https://distri.dev/a2a/extensions/delivery/v1';
export const REVISIONS_URI = 'https://distri.dev/a2a/extensions/revisions/v1';
export const LABELS_URI = 'https://distri.dev/a2a/extensions/labels/v1';
/** Ours. On a message it raises an ask; inside an Elicitation's own `metadata` it says who may answer. */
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

/** On `Message.metadata`, and on `TaskStatusUpdateEvent.metadata` when a member wrote the status message. Hub-set. */
export const sender = defineExtension(SENDER_URI, senderSchema);
/** On the `Message.metadata` the hub sends an outside agent that declares the Shared Task draft: the same id. Hub-set. */
export const sharedTaskSender = defineExtension(SHARED_TASK_URI, sharedTaskSenderSchema);

// ── thread/v1 ────────────────────────────────────────────────────────────────

/** On `Message.metadata`. */
export const threadMessage = defineExtension(THREAD_URI, threadMessageSchema);

// ── addressing/v1 ────────────────────────────────────────────────────────────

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

/** On `SendMessageRequest.metadata`. Client-set. */
export const deliveryRequest = defineExtension(DELIVERY_URI, deliveryRequestSchema);
/** On `Task.metadata`. Hub-set. */
export const deliveryTask = defineExtension(DELIVERY_URI, deliveryTaskSchema);
/** On `TaskStatusUpdateEvent.metadata`. Hub-set. */
export const deliveryUpdate = defineExtension(DELIVERY_URI, deliveryUpdateSchema);

// ── revisions/v1 ─────────────────────────────────────────────────────────────

/** On `Message.metadata`. Hub-set. */
export const revisions = defineExtension(REVISIONS_URI, revisionsSchema);

// ── labels/v1 ────────────────────────────────────────────────────────────────

/** On `Task.metadata` and `SendMessageRequest.metadata`. A thread's are its own `labels` field. */
export const labels = defineExtension(LABELS_URI, labelsSchema);

// ── Elicitation (adopted), with ask/v1 inside it and Structured Input for the form ──

/** On `Task.metadata`, and on a status message's metadata. Hub-set. */
export const elicitationTask = defineExtension(ELICITATION_URI, elicitationTaskSchema);
/** On a reply's `Message.metadata`. Client-set. */
export const elicitationReply = defineExtension(ELICITATION_URI, elicitationReplySchema);
/** On `Elicitation.metadata`. Hub-set. */
export const ask = defineExtension(ASK_URI, askExtSchema);
/** On the `Message.metadata` of a message that raises an ask. Client-set. */
export const askRequest = defineExtension(ASK_URI, askRequestSchema);

/** What a resolved elicitation says, when its resolution is one of ours. */
export function outcomeOf(resolution: ElicitationResolution | undefined): AskOutcome | undefined {
  const data = resolution?.data;
  return accepts(askOutcomeSchema, data) ? data : undefined;
}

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

/** The A2UI version these types speak: the key of `a2uiRendererCapabilities`. */
export const A2UI_VERSION = '1.0';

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

/** What the renderer that sent a message can show, for this A2UI version; `undefined` when it says nothing or it does not fit. */
export function readRendererCapabilities(holder: Holder | undefined, version: string = A2UI_VERSION): A2uiParams | undefined {
  const raw = holder?.metadata?.[A2UI_RENDERER_CAPABILITIES_KEY];
  return accepts(a2uiRendererCapabilitiesSchema, raw) ? raw[version] : undefined;
}

/** A copy of the holder that says what its renderer can show, keyed by the A2UI version. */
export function writeRendererCapabilities<H extends Holder>(holder: H, capabilities: A2uiParams, version: string = A2UI_VERSION): H {
  const value: JsonObject = { [version]: { ...capabilities } };
  return { ...holder, metadata: { ...(holder.metadata ?? {}), [A2UI_RENDERER_CAPABILITIES_KEY]: value } };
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
  return accepts(a2uiParamsSchema, params) ? params.supportedCatalogIds ?? [] : [];
}
