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
import { agentCardSchema, sendMessageRequestSchema } from '../a2a';
import { jsonRpcErrorSchema, type JsonRpcError } from '../errors';
import { changeSchema, threadEventSchema } from '../events';
import { WIRE_SCHEMAS } from '../generated/wire';
import { controlSchema, isControlMethod, listMessagesParamsSchema, methodSchema } from '../methods';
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

/** The type of a `{ about, type, value }` fixture, by the name `crates/shared/schema/` gives it. */
export const TYPE_SCHEMAS: { [type: string]: Schema<unknown> } = {
  ...WIRE_SCHEMAS,
  // Where this package holds a value to more than the schema says, or has a type the schema holds only a part of.
  AgentCard: agentCardSchema,
  Change: changeSchema,
  ListMessagesRequest: listMessagesParamsSchema,
  SendMessageRequest: sendMessageRequestSchema,
  ThreadEvent: threadEventSchema,
};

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
    error: opt(jsonRpcErrorSchema),
  }, { exactlyOne: [['result', 'error']] });
}

/**
 * Read a fixture as its type. Throws a `ShapeError` naming the path when it
 * does not fit; reports the keys the type does not know, also inside the
 * extensions' data in every `metadata`. The value is not changed: serialising it again gives the same JSON.
 */
export function readFixture(name: string, fixture: unknown): FixtureReport {
  const ctx: ParseContext = { unknown: [], metadata: true };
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
