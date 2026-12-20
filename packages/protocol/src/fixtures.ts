/**
 * Which type a fixture holds.
 *
 * A fixture file is `<area>.<case>.json`. A `{ about, request, response }`
 * fixture says its type itself: the request's `method`. A `{ about, value }`
 * fixture is typed by its area, the part of its name before the first dot.
 */
import {
  agentCardSchema, artifactSchema, messageSchema, partSchema, streamResponseSchema, taskSchema,
  taskArtifactUpdateEventSchema, taskStatusUpdateEventSchema,
} from './a2a';
import { changeSchema, threadEventSchema } from './events';
import {
  addressingSchema, askSchema, deliveryRequestSchema, deliveryStatusSchema, deliveryTaskSchema, elicitationSchema,
  elicitationTaskSchema, labelsSchema, revisionsSchema, senderSchema, structuredInputSchema, threadMessageSchema,
} from './extensions';
import {
  askCoreSchema, coreLabelsSchema, deliveryRecordSchema, deliverySchema, memberObjectSchema, memberSchema,
  participantSchema, readStateSchema, threadObjectSchema, threadSchema,
} from './model';
import { CONTROL_SCHEMA, isControlMethod, methodSchema } from './methods';
import { arr, either, inspect, int, json, obj, opt, str, ShapeError, type JsonValue, type Schema } from './schema';
import type { ErrorShape, JsonRpcError } from './errors';

/** The type of a `{ about, value }` fixture, by its area. */
export const VALUE_SCHEMAS: { [area: string]: Schema<unknown> } = {
  // The core, as the Names table spells it.
  member: memberSchema,
  thread: threadSchema,
  participant: participantSchema,
  delivery: deliverySchema,
  ask: askCoreSchema,
  labels: coreLabelsSchema,
  // A2A.
  message: messageSchema,
  part: partSchema,
  task: taskSchema,
  artifact: artifactSchema,
  card: agentCardSchema,
  'stream-response': streamResponseSchema,
  'status-update': taskStatusUpdateEventSchema,
  'artifact-update': taskArtifactUpdateEventSchema,
  // What the hub sends for the core.
  'thread-object': threadObjectSchema,
  'member-object': memberObjectSchema,
  'delivery-record': deliveryRecordSchema,
  'read-state': readStateSchema,
  'thread-event': threadEventSchema,
  change: changeSchema,
  // Each extension's data, as it sits under its URI.
  'ext-sender': senderSchema,
  'ext-thread': threadMessageSchema,
  'ext-addressing': addressingSchema,
  'ext-delivery-request': deliveryRequestSchema,
  'ext-delivery-task': deliveryTaskSchema,
  'ext-delivery-status': deliveryStatusSchema,
  'ext-revisions': revisionsSchema,
  'ext-labels': labelsSchema,
  'ext-elicitation': elicitationTaskSchema,
  elicitation: elicitationSchema,
  'ext-ask': askSchema,
  'ext-structured-input': structuredInputSchema,
  error: obj<ErrorShape>('error shape', { word: str, reason: str, try: opt(str) }),
};

const idSchema = either(either(str, int), { name: 'null', read: (v, path) => { if (v !== null) throw new ShapeError(path, 'expected an id'); return null; } });
const rpcErrorSchema = obj<JsonRpcError>('JSON-RPC error', { code: int, message: str, data: opt(json) });

export interface FixtureReport {
  /** What the fixture was read as. */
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
  const outer = inspect(obj<{ about: string; request?: JsonValue; response?: JsonValue; value?: JsonValue; extensions?: string[] }>('fixture', {
    about: str,
    request: opt(json),
    response: opt(json),
    value: opt(json),
    extensions: opt(arr(str)),
  }, { exactlyOne: [['request', 'value']] }), fixture);
  const unknown = [...outer.unknown];
  const file = outer.value;

  if (file.value !== undefined) {
    const area = name.split('.')[0];
    const schema = VALUE_SCHEMAS[area];
    if (!schema) throw new ShapeError('value', `no type is registered for the area "${area}"`);
    unknown.push(...inspect(schema, file.value).unknown.map((p) => `value.${p}`));
    return { kind: schema.name, unknown };
  }

  const request = inspect(obj<{ jsonrpc: string; id: string | number | null; method: string; params?: JsonValue }>('JSON-RPC request', {
    jsonrpc: str,
    id: idSchema,
    method: str,
    params: opt(json),
  }), file.request);
  unknown.push(...request.unknown.map((p) => `request.${p}`));
  const method = request.value.method;
  const schema = methodSchema(method) ?? (isControlMethod(method) ? CONTROL_SCHEMA : undefined);
  if (!schema) throw new ShapeError('request.method', `"${method}" is no method of the protocol`);
  unknown.push(...inspect(schema.params, request.value.params ?? {}).unknown.map((p) => `request.params.${p}`));

  if (file.response === undefined) throw new ShapeError('response', 'a fixture with a request has no response');
  const response = rpcResponse(schema.result);
  if (schema.stream) {
    const streamed = either(
      obj<{ stream: unknown[] }>('stream', { stream: arr(response) }),
      response, // a streaming method refused before its stream began
    );
    unknown.push(...inspect(streamed, file.response).unknown.map((p) => `response.${p}`));
  } else {
    unknown.push(...inspect(response, file.response).unknown.map((p) => `response.${p}`));
  }
  return { kind: method, unknown };
}

