/**
 * A hub for tests. It answers from fixtures and holds no rules of its own.
 *
 * A fixture is one JSON file of the shared set, `<area>.<case>.json` (see
 * `./fixtures`): a value `{ about, type, value }`, or an exchange `{ about,
 * request: { headers?, body }, response: { headers?, body } }` whose stream
 * response is `{ headers?, events: [{ id, data }] }`.
 *
 * The request's `A2A-Extensions` header is what the case was sent with; the
 * response's is what the hub activated, and the mock answers with it.
 *
 * The mock gives a client its two injections: `hub.fetch` and `hub.stream`.
 * It keeps the log of a thread stream, so a test can cut the connection and
 * see the client resume from its cursor.
 */
import { A2A_EXTENSIONS_HEADER } from '../a2a';
import { errorData, type JsonRpcError } from '../errors';
import type { ThreadEvent } from '../events';
import { parseExtensionsHeader } from '../extensions';
import type { FetchLike, SseFrame, StreamSink, StreamTransport } from '../transport';
import { isExchangeFixture, type ExchangeFixture, type Fixture } from './fixtures';

export * from './fixtures';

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
  private readonly fixtures: ExchangeFixture[];
  private readonly handlers = new Map<string, MockHandler>();
  private readonly open = new Set<OpenStream>();
  private readonly threadLog: ThreadEvent[] = [];
  /** Cursors of events that were sent and not kept (typing, reset, lagged), each with how much of the log was before it: a resume goes on from there. */
  private readonly unkept = new Map<string, number>();
  private cutAfter: number | undefined;
  /** Extensions the mock says it activated; default, whatever was asked. */
  activates: ((asked: string[]) => string[]) | undefined;

  constructor(fixtures: Fixture[] | Record<string, Fixture> = []) {
    this.fixtures = (Array.isArray(fixtures) ? fixtures : Object.values(fixtures)).filter(isExchangeFixture);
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
    if (Array.isArray(body)) return this.respond(body.map((one: RpcRequest) => this.answer(one, headers).body), headers);
    const answer = this.answer(body as RpcRequest, headers); // eslint-disable-line @typescript-eslint/consistent-type-assertions
    return this.respond(answer.body, headers, answer.activated);
  };

  /** What the hub says it activated: what a test set, else what the fixture's response says, else whatever was asked. */
  private activatedFor(headers: Record<string, string>, fixture?: ExchangeFixture): string[] {
    const asked = parseExtensionsHeader(header(headers, A2A_EXTENSIONS_HEADER));
    if (this.activates) return this.activates(asked);
    const said = fixture?.response.headers ? header(fixture.response.headers, A2A_EXTENSIONS_HEADER) : undefined;
    return said === undefined ? asked : parseExtensionsHeader(said);
  }

  private respond(answer: unknown, headers: Record<string, string>, activated?: string[]) {
    const text = JSON.stringify(answer);
    const echoed = (activated ?? this.activatedFor(headers)).join(', ');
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

  private noFixture(method: string): JsonRpcError {
    return {
      code: -32601,
      message: 'Method not found',
      data: errorData({ word: 'no_fixture', reason: `The mock hub has no fixture for ${method} with these params.`, try: 'Add a handler with hub.handle, or a fixture.' }),
    };
  }

  private answer(request: RpcRequest, headers: Record<string, string>): { body: unknown; activated?: string[] } {
    const id = request.id ?? null;
    const method = request.method ?? '';
    this.calls.push({ method, params: request.params, headers, stream: false });
    const context = this.context(headers);
    const handler = this.handlers.get(method);
    if (handler) {
      try {
        return { body: { jsonrpc: '2.0', id, result: handler(request.params, context) } };
      } catch (error) {
        if (isRpcError(error)) return { body: { jsonrpc: '2.0', id, error } };
        throw error;
      }
    }
    const fixture = this.find(method, request.params, context.extensions);
    if (!fixture || !isObject(fixture.response.body)) return { body: { jsonrpc: '2.0', id, error: this.noFixture(method) } };
    // The fixture's response with this request's id.
    return { body: { ...fixture.response.body, id }, activated: this.activatedFor(headers, fixture) };
  }

  /**
   * The fixture for a request: the one whose params are these (of several,
   * the one sent with the same extensions), else the only one of its method.
   */
  private find(method: string, params: unknown, extensions: string[]): ExchangeFixture | undefined {
    const ofMethod = this.fixtures.filter((f) => f.request.body.method === method);
    const activation = (f: ExchangeFixture) => {
      const sent = parseExtensionsHeader(f.request.headers ? header(f.request.headers, A2A_EXTENSIONS_HEADER) : undefined);
      return sameJson([...sent].sort(), [...extensions].sort());
    };
    const exact = ofMethod.filter((f) => sameJson(f.request.body.params ?? {}, params ?? {}));
    return exact.find(activation) ?? exact[0] ?? (ofMethod.length === 1 ? ofMethod[0] : undefined);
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
        // A stream's events, each with its SSE id; or the one answer of a stream refused before it began.
        const fixture = this.find(method, body.params, this.context(request.headers).extensions);
        const events = fixture?.response.events;
        if (events) {
          for (const event of events) {
            if (connection.closed) return;
            this.give(connection, { id: event.id, data: JSON.stringify(event.data) });
          }
          if (method !== 'SubscribeToThread') this.end(connection);
          return;
        }
        frames = fixture?.response.body;
      }
      if (frames === undefined) {
        this.give(connection, { data: JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: this.noFixture(method) }) });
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
      const before = this.unkept.get(cursor);
      if (before !== undefined) {
        // The cursor of an event that was not kept resumes from the last kept event before it.
        from = before;
      } else if (at === -1) {
        // A cursor the log no longer has: say so, then go on from the start of what is kept.
        const first = this.threadLog[0];
        if (first) {
          this.unkept.set(`reset-${cursor}`, this.threadLog.length);
          this.give(connection, this.frameOf({ cursor: `reset-${cursor}`, contextId: first.contextId, at: first.at, reset: {} }));
        }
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
   * subscriber. `typing` is sent and not kept. A `lagged` event is not logged
   * either, and closes the streams it is sent to, as the hub does to a reader
   * that fell behind; its cursor goes on after what is logged now.
   */
  push(event: ThreadEvent): void {
    const lagged = event.lagged !== undefined;
    if (event.change?.type === 'typing' || lagged) this.unkept.set(event.cursor, this.threadLog.length);
    else this.threadLog.push(event);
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
