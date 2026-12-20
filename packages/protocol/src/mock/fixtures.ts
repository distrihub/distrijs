/**
 * The shared fixtures, and how one is read.
 *
 * `crates/shared/fixtures/` in distrihub/canopy holds the one set of JSON
 * files, `<area>.<case>.json`. This package reads them at a pinned commit and
 * keeps none of its own beside them, except cases that set does not have yet
 * (`fixtures/local/`, in the same format, each owed to the one set).
 *
 * - A value fixture is `{ about, type, value }`: `type` names a type in
 *   `crates/shared/schema/` (`Message`, `ThreadEvent`, `Ask`).
 * - An exchange is `{ about, request: { headers?, body }, response: { headers?,
 *   body } }`: each `body` is the JSON-RPC request or response. A stream's
 *   response is `{ headers?, events: [{ id, data }] }`: `id` is the SSE id and
 *   `data` a JSON-RPC response.
 *
 * A test aid: it is part of `@distri/protocol/mock`, not of the core.
 */
import {
  agentCardSchema, agentExtensionSchema, artifactSchema, getTaskRequestSchema, listTasksRequestSchema, listTasksResponseSchema,
  messageSchema, partSchema, sendMessageRequestSchema, sendMessageResponseSchema, streamResponseSchema, taskSchema,
  taskArtifactUpdateEventSchema, taskStatusUpdateEventSchema,
} from '../a2a';
import type { ErrorShape, JsonRpcError } from '../errors';
import { changeSchema, threadEventSchema } from '../events';
import {
  a2uiParamsSchema, a2uiRendererCapabilitiesSchema, addressingSchema, askDataSchema, askExtSchema, askOutcomeSchema,
  deliveryCardParamsSchema, deliveryCountsSchema, deliveryRequestSchema, deliveryTaskSchema, deliveryUpdateSchema,
  elicitationReplySchema, elicitationSchema, elicitationTaskSchema, labelsSchema, mentionSchema, reactionSchema,
  revisionsSchema, senderSchema, structuredInputSchema, targetSchema, threadMessageSchema,
} from '../extensions';
import { controlSchema, isControlMethod, methodSchema, METHOD_SCHEMAS } from '../methods';
import {
  askResolutionSchema, askRowSchema, deliverySchema, memberSchema, participantSchema, readStateSchema, threadMemberSchema,
  threadSchema,
} from '../model';
import { arr, either, int, json, obj, opt, record, str, ShapeError, type JsonValue, type ParseContext, type Schema } from '../schema';

export interface FixtureHeaders {
  [name: string]: string;
}

export interface JsonRpcRequestBody {
  jsonrpc: string;
  id: string | number | null;
  method: string;
  params?: JsonValue;
}

export interface JsonRpcResponseBody {
  jsonrpc: string;
  id: string | number | null;
  result?: JsonValue;
  error?: JsonRpcError;
}

/** One server-sent event of a stream's response. */
export interface FixtureEvent {
  /** The SSE id: for a thread's stream, the event's cursor. */
  id: string;
  data: JsonRpcResponseBody;
}

export interface ValueFixture {
  about: string;
  /** A type in `crates/shared/schema/`. */
  type: string;
  value: JsonValue;
}

export interface ExchangeFixture {
  about: string;
  request: { headers?: FixtureHeaders; body: JsonRpcRequestBody };
  response: { headers?: FixtureHeaders; body?: JsonRpcResponseBody; events?: FixtureEvent[] };
}

export type Fixture = ValueFixture | ExchangeFixture;

export function isValueFixture(fixture: Fixture): fixture is ValueFixture {
  return 'value' in fixture;
}

export function isExchangeFixture(fixture: Fixture): fixture is ExchangeFixture {
  return 'request' in fixture;
}

/** The events of a stream's fixture, each as the method's item (`data.result`). */
export function eventsOfFixture<T>(fixture: Fixture): T[] {
  if (!isExchangeFixture(fixture) || !fixture.response.events) throw new ShapeError('response.events', 'not a stream fixture');
  return fixture.response.events.map((event) => event.data.result as T); // eslint-disable-line @typescript-eslint/consistent-type-assertions
}

const empty = obj<Record<string, never>>('{}', {});
const errorShapeSchema = obj<ErrorShape>('Error', { word: str, reason: str, try: str });
const rpcErrorSchema = obj<JsonRpcError>('JsonRpcError', { code: int, message: str, data: opt(json) });

/** The type of a `{ about, type, value }` fixture, by the name `crates/shared/schema/` gives it. */
export const TYPE_SCHEMAS: { [type: string]: Schema<unknown> } = {
  // A2A 1.0.1.
  Message: messageSchema,
  Part: partSchema,
  Task: taskSchema,
  Artifact: artifactSchema,
  AgentCard: agentCardSchema,
  AgentExtension: agentExtensionSchema,
  StreamResponse: streamResponseSchema,
  TaskStatusUpdateEvent: taskStatusUpdateEventSchema,
  TaskArtifactUpdateEvent: taskArtifactUpdateEventSchema,
  SendMessageRequest: sendMessageRequestSchema,
  SendMessageResponse: sendMessageResponseSchema,
  GetTaskRequest: getTaskRequestSchema,
  ListTasksRequest: listTasksRequestSchema,
  ListTasksResponse: listTasksResponseSchema,
  JsonRpcError: rpcErrorSchema,
  // Ours.
  Member: memberSchema,
  Thread: threadSchema,
  Participant: participantSchema,
  ThreadMember: threadMemberSchema,
  Delivery: deliverySchema,
  DeliveryUpdate: deliveryUpdateSchema,
  ReadState: readStateSchema,
  Ask: askRowSchema,
  AskResolution: askResolutionSchema,
  Labels: labelsSchema,
  ThreadEvent: threadEventSchema,
  Change: changeSchema,
  Error: errorShapeSchema,
  Empty: empty,
  Reset: empty,
  Lagged: empty,
  // Each extension's data, as it sits under its URI.
  Sender: senderSchema,
  ThreadMeta: threadMessageSchema,
  Addressing: addressingSchema,
  Target: targetSchema,
  Mention: mentionSchema,
  DeliveryRequest: deliveryRequestSchema,
  TaskDelivery: deliveryTaskSchema,
  DeliveryCounts: deliveryCountsSchema,
  DeliveryParams: deliveryCardParamsSchema,
  Revisions: revisionsSchema,
  Reaction: reactionSchema,
  Elicitation: elicitationSchema,
  ElicitationTaskMetadata: elicitationTaskSchema,
  ElicitationMessageMetadata: elicitationReplySchema,
  AskExt: askExtSchema,
  AskData: askDataSchema,
  AskOutcome: askOutcomeSchema,
  StructuredInput: structuredInputSchema,
  A2uiParams: a2uiParamsSchema,
  A2uiRendererCapabilities: a2uiRendererCapabilitiesSchema,
};
// The request and the answer of every method, as `<Method>Request` and `<Method>Response`.
for (const [method, schema] of Object.entries(METHOD_SCHEMAS)) {
  if (!(`${method}Request` in TYPE_SCHEMAS)) TYPE_SCHEMAS[`${method}Request`] = schema.params;
  if (!schema.stream && !(`${method}Response` in TYPE_SCHEMAS)) TYPE_SCHEMAS[`${method}Response`] = schema.result;
}

const idSchema = either(either(str, int), { name: 'null', read: (v, path) => { if (v !== null) throw new ShapeError(path, 'expected an id'); return null; } });
const headersSchema = record('headers', str);

export interface FixtureReport {
  /** What the fixture was read as: its `type`, or its request's method. */
  kind: string;
  /** Keys the type does not name, by path. */
  unknown: string[];
}

function rpcResponse(result: Schema<unknown>): Schema<unknown> {
  return obj<{ jsonrpc: string; id: string | number | null; result?: unknown; error?: JsonRpcError }>('JSON-RPC response', {
    jsonrpc: str,
    id: idSchema,
    result: opt(result),
    error: opt(rpcErrorSchema),
  }, { exactlyOne: [['result', 'error']] });
}

/**
 * Read a fixture as its type. Throws a `ShapeError` naming the path when it
 * does not fit; reports the keys the type does not know. The value is not
 * changed: serialising it again gives the same JSON.
 */
export function readFixture(name: string, fixture: unknown): FixtureReport {
  const ctx: ParseContext = { unknown: [] };
  const file = obj<{ about: string; type?: string; value?: JsonValue; request?: JsonValue; response?: JsonValue }>('fixture', {
    about: str,
    type: opt(str),
    value: opt(json),
    request: opt(json),
    response: opt(json),
  }, { exactlyOne: [['request', 'value']] }).read(fixture, '', ctx);

  if (file.value !== undefined) {
    if (file.type === undefined) throw new ShapeError('type', `${name}: a value fixture names its type`);
    if (file.response !== undefined) throw new ShapeError('response', `${name}: a value fixture has no response`);
    const schema = Object.prototype.hasOwnProperty.call(TYPE_SCHEMAS, file.type) ? TYPE_SCHEMAS[file.type] : undefined;
    if (!schema) throw new ShapeError('type', `no type is registered as "${file.type}"`);
    schema.read(file.value, 'value', ctx);
    return { kind: file.type, unknown: ctx.unknown };
  }

  if (file.type !== undefined) throw new ShapeError('type', `${name}: an exchange has no type`);
  const request = obj<{ headers?: FixtureHeaders; body: JsonRpcRequestBody }>('request', {
    headers: opt(headersSchema),
    body: obj<JsonRpcRequestBody>('JSON-RPC request', { jsonrpc: str, id: idSchema, method: str, params: opt(json) }),
  }).read(file.request, 'request', ctx);
  const method = request.body.method;
  const schema = methodSchema(method) ?? (isControlMethod(method) ? controlSchema(method) : undefined);
  if (!schema) throw new ShapeError('request.body.method', `"${method}" is no method of the protocol`);
  schema.params.read(request.body.params ?? {}, 'request.body.params', ctx);

  if (file.response === undefined) throw new ShapeError('response', 'an exchange has no response');
  const body = rpcResponse(schema.result);
  const event = obj<{ id: string; data: unknown }>('event', { id: str, data: body });
  const response = obj<{ headers?: FixtureHeaders; body?: unknown; events?: { id: string; data: unknown }[] }>('response', {
    headers: opt(headersSchema),
    body: opt(body),
    events: opt(arr(event)),
  }, { exactlyOne: [['body', 'events']] }).read(file.response, 'response', ctx);
  const events = response.events;
  if (events !== undefined) {
    if (!schema.stream) throw new ShapeError('response.events', `${method} is not a streaming method`);
    events.forEach((e, i) => {
      // The SSE id of a thread's event is its cursor.
      const result = (e.data as { result?: { cursor?: unknown } }).result; // eslint-disable-line @typescript-eslint/consistent-type-assertions
      if (result !== undefined && typeof result.cursor === 'string' && result.cursor !== e.id) {
        throw new ShapeError(`response.events[${i}].id`, `the SSE id "${e.id}" is not the event's cursor "${result.cursor}"`);
      }
    });
  }
  return { kind: method, unknown: ctx.unknown };
}
