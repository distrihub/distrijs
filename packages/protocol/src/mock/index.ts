/**
 * A hub for tests. It answers from fixtures and holds no rules of its own.
 *
 * A fixture is one JSON file, `<area>.<case>.json`:
 *
 * - `{ about, request, response }`: `request` is a JSON-RPC request and
 *   `response` its JSON-RPC response; for a streaming method `response` is
 *   `{ "stream": [ <JSON-RPC response>, ... ] }`, one per event.
 * - `{ about, value }`: one value of a type.
 *
 * An optional `extensions` beside `request` is the `A2A-Extensions` the request
 * was sent with (`[]`: a plain client), for a case that differs by activation.
 *
 * The mock gives a client its two injections: `hub.fetch` and `hub.stream`.
 * It keeps the log of a thread stream, so a test can cut the connection and
 * see the client resume from its cursor.
 */
import { A2A_EXTENSIONS_HEADER } from '../a2a';
import type { JsonRpcError } from '../errors';
import type { ThreadEvent } from '../events';
import { parseExtensionsHeader } from '../extensions';
import type { FetchLike, SseFrame, StreamSink, StreamTransport } from '../transport';

export interface Fixture {
  about: string;
  request?: unknown;
  response?: unknown;
  value?: unknown;
  /** The extensions the request activates; absent when the case does not depend on it. */
  extensions?: string[];
}

export interface MockCall {
  method: string;
  params: unknown;
  headers: Record<string, string>;
  /** Whether it asked for a stream. */
  stream: boolean;
}

export interface MockContext {
  headers: Record<string, string>;
  /** The extensions the request activated. */
  extensions: string[];
}

/** Answers a method: a result, or throw a `JsonRpcError`-shaped object (`{ code, message, data }`). */
export type MockHandler = (params: unknown, context: MockContext) => unknown;

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deep equality of two JSON values; the order of an object's keys does not count. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => sameJson(a[k], b[k]));
  }
  return false;
}

function isRpcError(value: unknown): value is JsonRpcError {
  return isObject(value) && typeof value.code === 'number' && typeof value.message === 'string';
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

interface OpenStream {
  method: string;
  sink: StreamSink;
  closed: boolean;
  /** Frames this connection has been given. */
  sent: number;
}

export class MockHub {
  /** Every request, in order. */
  readonly calls: MockCall[] = [];
  private readonly fixtures: Fixture[];
  private readonly handlers = new Map<string, MockHandler>();
  private readonly open = new Set<OpenStream>();
  private readonly threadLog: ThreadEvent[] = [];
  private cutAfter: number | undefined;
  /** Extensions the mock says it activated; default, whatever was asked. */
  activates: ((asked: string[]) => string[]) | undefined;

  constructor(fixtures: Fixture[] | Record<string, Fixture> = []) {
    this.fixtures = Array.isArray(fixtures) ? fixtures : Object.values(fixtures);
  }

  /** Answer a method with code instead of a fixture. */
  handle(method: string, handler: MockHandler): this {
    this.handlers.set(method, handler);
    return this;
  }

  /** The calls of one method. */
  callsOf(method: string): MockCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  // ── Calls ──────────────────────────────────────────────────────────────────

  readonly fetch: FetchLike = async (_url, init) => {
    const headers = init.headers;
    let body: unknown;
    try {
      body = JSON.parse(init.body ?? '');
    } catch {
      return this.respond({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, headers);
    }
    const answer = Array.isArray(body)
      ? body.map((one: RpcRequest) => this.answer(one, headers))
      : this.answer(body as RpcRequest, headers); // eslint-disable-line @typescript-eslint/consistent-type-assertions
    return this.respond(answer, headers);
  };

  private respond(answer: unknown, headers: Record<string, string>) {
    const text = JSON.stringify(answer);
    const asked = parseExtensionsHeader(header(headers, A2A_EXTENSIONS_HEADER));
    const echoed = (this.activates ? this.activates(asked) : asked).join(', ');
    return {
      ok: true,
      status: 200,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : name.toLowerCase() === A2A_EXTENSIONS_HEADER.toLowerCase() && echoed ? echoed : null) },
      text: async () => text,
    };
  }

  private context(headers: Record<string, string>): MockContext {
    return { headers, extensions: parseExtensionsHeader(header(headers, A2A_EXTENSIONS_HEADER)) };
  }

  private answer(request: RpcRequest, headers: Record<string, string>): unknown {
    const id = request.id ?? null;
    const method = request.method ?? '';
    this.calls.push({ method, params: request.params, headers, stream: false });
    const context = this.context(headers);
    const handler = this.handlers.get(method);
    if (handler) {
      try {
        return { jsonrpc: '2.0', id, result: handler(request.params, context) };
      } catch (error) {
        if (isRpcError(error)) return { jsonrpc: '2.0', id, error };
        throw error;
      }
    }
    const fixture = this.find(method, request.params, context.extensions);
    if (!fixture || !isObject(fixture.response)) {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `the mock hub has no fixture for ${method} with these params`, data: { word: 'unknown_method', reason: 'NO_FIXTURE' } } };
    }
    // The fixture's response with this request's id.
    return { ...fixture.response, id };
  }

  /** The fixture for a request: the one whose params are these, else the only one of its method. */
  private find(method: string, params: unknown, extensions: string[]): Fixture | undefined {
    const ofMethod = this.fixtures.filter((f) => isObject(f.request) && f.request.method === method);
    const activation = (f: Fixture) => f.extensions === undefined || sameJson([...f.extensions].sort(), [...extensions].sort());
    const exact = ofMethod.filter((f) => isObject(f.request) && sameJson(f.request.params ?? {}, params ?? {}));
    return exact.find((f) => f.extensions !== undefined && activation(f))
      ?? exact.find(activation)
      ?? (ofMethod.filter(activation).length === 1 ? ofMethod.filter(activation)[0] : undefined);
  }

  // ── Streams ────────────────────────────────────────────────────────────────

  readonly stream: StreamTransport = (request, sink) => {
    const body = JSON.parse(request.body) as RpcRequest; // eslint-disable-line @typescript-eslint/consistent-type-assertions
    const method = body.method ?? '';
    this.calls.push({ method, params: body.params, headers: request.headers, stream: true });
    const connection: OpenStream = { method, sink, closed: false, sent: 0 };
    this.open.add(connection);

    // Like a network: nothing arrives in the same turn the request is made.
    void Promise.resolve().then(() => {
      if (connection.closed) return;
      sink.onOpen?.({ status: 200, headers: { get: () => null } });
      if (method === 'SubscribeToThread' && !this.handlers.has(method)) {
        // A thread's stream is the log: what was seeded or pushed, after the cursor asked for. It stays open.
        this.replay(connection, isObject(body.params) && typeof body.params.cursor === 'string' ? body.params.cursor : undefined);
        return;
      }
      const handler = this.handlers.get(method);
      let frames: unknown;
      if (handler) {
        try {
          frames = handler(body.params, this.context(request.headers));
        } catch (error) {
          if (!isRpcError(error)) throw error;
          this.give(connection, { data: JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error }) });
          this.end(connection);
          return;
        }
      } else {
        const fixture = this.find(method, body.params, this.context(request.headers).extensions);
        frames = isObject(fixture?.response) ? fixture.response.stream ?? fixture.response : undefined;
      }
      if (frames === undefined) {
        this.give(connection, { data: JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: `the mock hub has no fixture for ${method}` } }) });
        this.end(connection);
        return;
      }
      for (const frame of Array.isArray(frames) ? frames : [frames]) {
        if (connection.closed) return;
        const result = isObject(frame) && isObject(frame.result) ? frame.result : undefined;
        const out: SseFrame = { data: JSON.stringify(frame) };
        if (result && typeof result.cursor === 'string') out.id = result.cursor;
        this.give(connection, out);
      }
      // A task's stream ends when the hub has no more to say; a thread's stays open.
      if (method !== 'SubscribeToThread') this.end(connection);
    });

    return {
      close: () => {
        connection.closed = true;
        this.open.delete(connection);
      },
    };
  };

  private give(connection: OpenStream, frame: SseFrame): void {
    if (connection.closed) return;
    connection.sent += 1;
    connection.sink.onFrame(frame);
    if (this.cutAfter !== undefined && connection.sent >= this.cutAfter) {
      this.cutAfter = undefined;
      this.end(connection);
    }
  }

  private end(connection: OpenStream): void {
    if (connection.closed) return;
    connection.closed = true;
    this.open.delete(connection);
    connection.sink.onClose();
  }

  private frameOf(event: ThreadEvent): SseFrame {
    return { id: event.cursor, data: JSON.stringify({ jsonrpc: '2.0', id: 1, result: event }) };
  }

  private replay(connection: OpenStream, cursor: string | undefined): void {
    let from = 0;
    if (cursor !== undefined) {
      const at = this.threadLog.findIndex((e) => e.cursor === cursor);
      if (at === -1) {
        // A cursor the log no longer has: say so, then go on from the start of what is kept.
        const first = this.threadLog[0];
        if (first) this.give(connection, this.frameOf({ cursor: `reset-${cursor}`, contextId: first.contextId, at: first.at, reset: {} }));
      } else {
        from = at + 1;
      }
    }
    for (const event of this.threadLog.slice(from)) this.give(connection, this.frameOf(event));
  }

  /** Put events in the thread stream's log without sending them: what a new subscriber is replayed. */
  seedThreadLog(events: ThreadEvent[]): this {
    this.threadLog.push(...events);
    return this;
  }

  /**
   * A new event on the thread stream: logged, and sent to every open
   * subscriber. A `lagged` event is not logged, and closes the streams it is
   * sent to, as the hub does to a reader that fell behind.
   */
  push(event: ThreadEvent): void {
    const lagged = event.lagged !== undefined;
    if (!lagged) this.threadLog.push(event);
    for (const connection of [...this.open]) {
      if (connection.method !== 'SubscribeToThread') continue;
      this.give(connection, this.frameOf(event));
      if (lagged) this.end(connection);
    }
  }

  /** Cut every open stream, as a lost connection does. The log is kept. */
  drop(): void {
    for (const connection of [...this.open]) this.end(connection);
  }

  /** Cut the next connection after it has been given `frames` frames. */
  cutNextAfter(frames: number): this {
    this.cutAfter = frames;
    return this;
  }

  /** How many streams are open now. */
  openStreams(): number {
    return this.open.size;
  }
}

export function createMockHub(fixtures: Fixture[] | Record<string, Fixture> = []): MockHub {
  return new MockHub(fixtures);
}

/** Let everything already queued on the mock arrive. */
export async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}
