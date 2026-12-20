/**
 * The JSON-RPC client: one endpoint, which speaks the comms methods (A2A's and
 * the extensions') and the control methods (`resource.verb`).
 *
 * It holds no logic: a method is its params out and its result back. A failure
 * is always a `ProtocolError`, the one shape `{ word, reason, try }`. Every
 * comms call is one request; only control calls can share one (`batch`).
 */
import {
  A2A_EXTENSIONS_HEADER, A2A_VERSION, A2A_VERSION_HEADER, streamResponseSchema,
  type SendMessageRequest, type StreamResponse, type SubscribeToTaskRequest,
} from './a2a';
import { asProtocolError, errorFromJsonRpc, localError, ProtocolError, type ReceivedError } from './errors';
import { threadEventSchema, type ThreadEvent } from './events';
import { ALL_EXTENSIONS, extensionsHeader, parseExtensionsHeader } from './extensions';
import {
  controlSchema, isControlMethod, methodSchema,
  type CommsMethod, type CommsMethods, type ControlMethod, type ControlMethods, type SubscribeToThreadParams,
} from './methods';
import { parse, ShapeError } from './schema';
import {
  decodeStreamData, runStream, threadPlan, trackTaskStream,
  type ReconnectOptions, type StreamHandle, type StreamHandlers, type TaskStreamProgress, type ThreadStreamHandlers,
} from './stream';
import {
  defaultFetch, defaultTimers, fetchStreamTransport,
  type FetchLike, type StreamSink, type StreamTransport, type Timers,
} from './transport';

export type HeadersInput = Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);

export interface ProtocolClientOptions {
  /** The endpoint, for example `https://hub.example/rpc`. */
  url: string;
  /** Default: the platform's `fetch`. */
  fetch?: FetchLike;
  /** How streams are read. Default: over `fetch`; in React Native pass `eventSourceTransport(...)`. */
  stream?: StreamTransport;
  /** Sent with every request: the login. A function is called per request. */
  headers?: HeadersInput;
  /** The extensions to activate on comms methods. Default: all eight. `[]` is a plain A2A client. */
  extensions?: readonly string[];
  /** Check each result against its type and fail with word `malformed` when it does not fit. Default: off. */
  validate?: boolean;
  /** How streams reconnect after a drop. */
  reconnect?: ReconnectOptions;
  timers?: Timers;
  /** Ids for JSON-RPC requests. Default: a counter. */
  nextId?: () => string | number;
}

export interface CallOptions {
  /** An `AbortSignal`, where the platform has one. */
  signal?: unknown;
}

/**
 * The name of a control method that is declared nowhere: any params, and a
 * result that is unknown. A declared one is refused here, so that params which
 * do not fit it are an error and not an untyped call. There is no way to name
 * the result's type at the call, since that would let a declared method past:
 * declare the method on `ControlMethods`.
 */
type Undeclared<M> = M extends ControlMethod ? never : M;
type ResourceVerb = `${string}.${string}`;

/** One call of a batch, with the type of its result. Made by `client.prepare`. */
export interface PreparedCall<R> {
  method: string;
  params: unknown;
  /** Only the type is used. */
  readonly __result?: R;
}

export type BatchOutcome<R> = { ok: true; result: R } | { ok: false; error: ProtocolError };

type OutcomesOf<T extends readonly PreparedCall<unknown>[]> = {
  -readonly [K in keyof T]: T[K] extends PreparedCall<infer R> ? BatchOutcome<R> : never;
};

interface Envelope {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: ReceivedError;
}

function isEnvelope(value: unknown): value is Envelope {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && ('result' in value || 'error' in value);
}

export class ProtocolClient {
  readonly url: string;
  readonly extensions: readonly string[];
  private readonly fetchImpl: FetchLike;
  private readonly transport: StreamTransport;
  private readonly headersInput?: HeadersInput;
  private readonly validate: boolean;
  private readonly reconnect?: ReconnectOptions;
  readonly timers: Timers;
  private readonly nextId: () => string | number;
  private activated: string[] | undefined;

  constructor(options: ProtocolClientOptions) {
    this.url = options.url;
    this.extensions = options.extensions ?? ALL_EXTENSIONS;
    this.fetchImpl = options.fetch ?? defaultFetch;
    this.transport = options.stream ?? fetchStreamTransport(this.fetchImpl);
    this.headersInput = options.headers;
    this.validate = options.validate ?? false;
    this.reconnect = options.reconnect;
    this.timers = options.timers ?? defaultTimers;
    let counter = 0;
    this.nextId = options.nextId ?? (() => { counter += 1; return counter; });
  }

  /** The extensions the hub said it activated on the last comms call; `undefined` before one, or when it does not say. */
  activatedExtensions(): string[] | undefined {
    return this.activated;
  }

  // ── One call ───────────────────────────────────────────────────────────────

  /** Call a comms method: A2A's, or an extension's. */
  async request<M extends CommsMethod>(method: M, params: CommsMethods[M][0], options: CallOptions = {}): Promise<CommsMethods[M][1]> {
    const result = await this.send(method, params, options);
    return this.checked(method, result) as CommsMethods[M][1]; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  }

  /** Call a control method, `resource.verb`. Typed when the method is declared on `ControlMethods`. */
  call<M extends ControlMethod>(method: M, params: ControlMethods[M][0], options?: CallOptions): Promise<ControlMethods[M][1]>;
  call<M extends ResourceVerb>(method: Undeclared<M>, params?: unknown, options?: CallOptions): Promise<unknown>;
  async call(method: string, params: unknown = {}, options: CallOptions = {}): Promise<unknown> {
    return this.checked(method, await this.send(method, params, options));
  }

  // ── A batch ────────────────────────────────────────────────────────────────

  /** A control call to put in a batch. */
  prepare<M extends ControlMethod>(method: M, params: ControlMethods[M][0]): PreparedCall<ControlMethods[M][1]>;
  prepare<M extends ResourceVerb>(method: Undeclared<M>, params?: unknown): PreparedCall<unknown>;
  prepare(method: string, params: unknown = {}): PreparedCall<unknown> {
    return { method, params };
  }

  /**
   * Several control calls in one request. Each has its own outcome, in the
   * order given: one failing does not fail the others. Rejects only when the
   * request as a whole fails. Control methods only: a comms method (A2A's or an
   * extension's) is never batched, the hub refuses it, so a batch that holds
   * one is refused here before anything is sent.
   */
  async batch<const T extends readonly PreparedCall<unknown>[]>(calls: T, options: CallOptions = {}): Promise<OutcomesOf<T>> {
    if (calls.length === 0) return [] as unknown as OutcomesOf<T>; // eslint-disable-line @typescript-eslint/consistent-type-assertions
    const comms = calls.find((call) => !isControlMethod(call.method));
    if (comms) throw localError('invalid', `${comms.method} is a comms method: only control methods (resource.verb) go in a batch`, { method: 'batch' });
    const ids = calls.map(() => this.nextId());
    const body = calls.map((call, i) => ({ jsonrpc: '2.0', id: ids[i], method: call.method, params: call.params }));
    const answer = await this.post(body, false, 'batch', options);
    if (!Array.isArray(answer)) {
      if (isEnvelope(answer) && answer.error) throw errorFromJsonRpc(answer.error, 'batch');
      throw localError('malformed', 'the answer to a batch is not a list', { method: 'batch' });
    }
    const byId = new Map<string, Envelope>();
    for (const item of answer) {
      if (isEnvelope(item) && item.id !== undefined && item.id !== null) byId.set(String(item.id), item);
    }
    const outcomes = calls.map((call, i): BatchOutcome<unknown> => {
      const item = byId.get(String(ids[i]));
      if (!item) return { ok: false, error: localError('malformed', `the batch has no answer for ${call.method}`, { method: call.method }) };
      if (item.error) return { ok: false, error: errorFromJsonRpc(item.error, call.method) };
      try {
        return { ok: true, result: this.checked(call.method, item.result) };
      } catch (error) {
        return { ok: false, error: asProtocolError(error, call.method) };
      }
    });
    return outcomes as OutcomesOf<T>; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  }

  // ── A2A 1.0.1 ──────────────────────────────────────────────────────────────

  sendMessage(params: CommsMethods['SendMessage'][0], options?: CallOptions) { return this.request('SendMessage', params, options); }
  getTask(params: CommsMethods['GetTask'][0], options?: CallOptions) { return this.request('GetTask', params, options); }
  listTasks(params: CommsMethods['ListTasks'][0] = {}, options?: CallOptions) { return this.request('ListTasks', params, options); }
  cancelTask(params: CommsMethods['CancelTask'][0], options?: CallOptions) { return this.request('CancelTask', params, options); }
  createTaskPushNotificationConfig(params: CommsMethods['CreateTaskPushNotificationConfig'][0], options?: CallOptions) { return this.request('CreateTaskPushNotificationConfig', params, options); }
  getTaskPushNotificationConfig(params: CommsMethods['GetTaskPushNotificationConfig'][0], options?: CallOptions) { return this.request('GetTaskPushNotificationConfig', params, options); }
  listTaskPushNotificationConfigs(params: CommsMethods['ListTaskPushNotificationConfigs'][0], options?: CallOptions) { return this.request('ListTaskPushNotificationConfigs', params, options); }
  deleteTaskPushNotificationConfig(params: CommsMethods['DeleteTaskPushNotificationConfig'][0], options?: CallOptions) { return this.request('DeleteTaskPushNotificationConfig', params, options); }
  getExtendedAgentCard(params: CommsMethods['GetExtendedAgentCard'][0] = {}, options?: CallOptions) { return this.request('GetExtendedAgentCard', params, options); }

  // ── thread/v1 ──────────────────────────────────────────────────────────────

  listThreads(params: CommsMethods['ListThreads'][0] = {}, options?: CallOptions) { return this.request('ListThreads', params, options); }
  getThread(params: CommsMethods['GetThread'][0], options?: CallOptions) { return this.request('GetThread', params, options); }
  listMembers(params: CommsMethods['ListMembers'][0], options?: CallOptions) { return this.request('ListMembers', params, options); }
  listMessages(params: CommsMethods['ListMessages'][0], options?: CallOptions) { return this.request('ListMessages', params, options); }
  leaveThread(params: CommsMethods['LeaveThread'][0], options?: CallOptions) { return this.request('LeaveThread', params, options); }
  setTyping(params: CommsMethods['SetTyping'][0], options?: CallOptions) { return this.request('SetTyping', params, options); }

  // ── delivery/v1 ────────────────────────────────────────────────────────────

  listDeliveries(params: CommsMethods['ListDeliveries'][0], options?: CallOptions) { return this.request('ListDeliveries', params, options); }
  markRead(params: CommsMethods['MarkRead'][0], options?: CallOptions) { return this.request('MarkRead', params, options); }
  getReadState(params: CommsMethods['GetReadState'][0], options?: CallOptions) { return this.request('GetReadState', params, options); }

  // ── revisions/v1 ───────────────────────────────────────────────────────────

  editMessage(params: CommsMethods['EditMessage'][0], options?: CallOptions) { return this.request('EditMessage', params, options); }
  deleteMessage(params: CommsMethods['DeleteMessage'][0], options?: CallOptions) { return this.request('DeleteMessage', params, options); }
  react(params: CommsMethods['React'][0], options?: CallOptions) { return this.request('React', params, options); }
  pin(params: CommsMethods['Pin'][0], options?: CallOptions) { return this.request('Pin', params, options); }

  // ── Streams ────────────────────────────────────────────────────────────────

  /**
   * Send a message and stream its task. If the connection drops once the task
   * is known, the stream goes on with `SubscribeToTask`; it never sends the
   * message twice.
   */
  sendStreamingMessage(params: SendMessageRequest, handlers: StreamHandlers<StreamResponse>): StreamHandle {
    return this.taskStream('SendStreamingMessage', params, { tenant: params.tenant }, handlers);
  }

  /** Stream a task that already exists. After a drop it subscribes again. */
  subscribeToTask(params: SubscribeToTaskRequest, handlers: StreamHandlers<StreamResponse>): StreamHandle {
    return this.taskStream('SubscribeToTask', params, { tenant: params.tenant, taskId: params.id }, handlers);
  }

  /**
   * Stream the caller's threads (all of them, or those named). After a drop it
   * resumes from the cursor of the last event it handed on. `params.cursor`
   * starts it from a cursor kept from an earlier run.
   */
  subscribeToThread(params: SubscribeToThreadParams, handlers: ThreadStreamHandlers): StreamHandle {
    const method = 'SubscribeToThread';
    const plan = threadPlan(method, this.validate ? threadEventSchema : undefined, params.cursor);
    return runStream<ThreadEvent>({
      ...plan,
      connect: (cursor, sink) => {
        const from = cursor ?? params.cursor;
        const withCursor: SubscribeToThreadParams = from === undefined ? { ...params } : { ...params, cursor: from };
        return this.openStream(method, withCursor, sink, from);
      },
    }, {
      onStatus: handlers.onStatus,
      onError: handlers.onError,
      onProblem: handlers.onProblem,
      onEvent: (event) => {
        handlers.onEvent(event);
        if (event.reset !== undefined) handlers.onReset?.(event);
        if (event.lagged !== undefined) handlers.onLagged?.(event);
      },
    }, { reconnect: this.reconnect, timers: this.timers });
  }

  private taskStream(
    method: 'SendStreamingMessage' | 'SubscribeToTask',
    params: unknown,
    known: { tenant?: string; taskId?: string },
    handlers: StreamHandlers<StreamResponse>,
  ): StreamHandle {
    const progress: TaskStreamProgress = { taskId: known.taskId, mayEnd: false };
    const schema = this.validate ? streamResponseSchema : undefined;
    let first = true;
    return runStream<StreamResponse>({
      connect: (_cursor, sink) => {
        if (first) {
          first = false;
          return this.openStream(method, params, sink);
        }
        const again: SubscribeToTaskRequest = known.tenant === undefined
          ? { id: progress.taskId ?? '' }
          : { tenant: known.tenant, id: progress.taskId ?? '' };
        return this.openStream('SubscribeToTask', again, sink);
      },
      decode: (frame) => decodeStreamData<StreamResponse>(frame.data, method, schema),
      inspect: (item) => {
        trackTaskStream(progress, item);
        return {};
      },
      closed: () => (progress.mayEnd ? 'ended' : 'dropped'),
      resumable: () => progress.taskId !== undefined,
    }, handlers, { reconnect: this.reconnect, timers: this.timers });
  }

  private openStream(method: string, params: unknown, sink: StreamSink, lastEventId?: string) {
    let connection: { close(): void } | undefined;
    let closed = false;
    void this.buildHeaders(true).then((headers) => {
      if (closed) return;
      const all: Record<string, string> = { ...headers, Accept: 'text/event-stream' };
      if (lastEventId !== undefined) all['Last-Event-ID'] = lastEventId;
      connection = this.transport({
        url: this.url,
        headers: all,
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId(), method, params }),
      }, {
        ...sink,
        onOpen: (response) => {
          this.noteActivated(response.headers?.get(A2A_EXTENSIONS_HEADER));
          sink.onOpen?.(response);
        },
      });
    }, (error) => { if (!closed) sink.onError(error); });
    return {
      close() {
        closed = true;
        connection?.close();
      },
    };
  }

  // ── The wire ───────────────────────────────────────────────────────────────

  private async send(method: string, params: unknown, options: CallOptions): Promise<unknown> {
    const body = { jsonrpc: '2.0', id: this.nextId(), method, params };
    const answer = await this.post(body, !isControlMethod(method), method, options);
    if (!isEnvelope(answer)) throw localError('malformed', `${method}: the answer is not a JSON-RPC response`, { method });
    if (answer.error) throw errorFromJsonRpc(answer.error, method);
    return answer.result;
  }

  private async post(body: unknown, comms: boolean, method: string, options: CallOptions): Promise<unknown> {
    let status: number | undefined;
    let text: string;
    try {
      const headers = await this.buildHeaders(comms);
      const response = await this.fetchImpl(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: options.signal });
      status = response.status;
      if (comms) this.noteActivated(response.headers.get(A2A_EXTENSIONS_HEADER));
      text = await response.text();
    } catch (error) {
      throw asProtocolError(error, method);
    }
    try {
      return JSON.parse(text);
    } catch {
      const ok = status >= 200 && status < 300;
      throw localError(ok ? 'malformed' : 'http', ok ? `${method}: the answer is not JSON` : `${method}: HTTP ${status}`, { method, status });
    }
  }

  private async buildHeaders(comms: boolean): Promise<Record<string, string>> {
    const given = typeof this.headersInput === 'function' ? await this.headersInput() : this.headersInput;
    const headers: Record<string, string> = { ...(given ?? {}), 'Content-Type': 'application/json', Accept: 'application/json' };
    if (comms) {
      // Control methods are not A2A: they take neither header.
      headers[A2A_VERSION_HEADER] = A2A_VERSION;
      if (this.extensions.length > 0) headers[A2A_EXTENSIONS_HEADER] = extensionsHeader(this.extensions);
    }
    return headers;
  }

  private noteActivated(header: string | null | undefined): void {
    if (header !== null && header !== undefined) this.activated = parseExtensionsHeader(header);
  }

  private checked(method: string, result: unknown): unknown {
    if (!this.validate) return result;
    const schema = methodSchema(method) ?? (isControlMethod(method) ? controlSchema(method) : undefined);
    if (!schema) return result;
    try {
      return parse(schema.result, result);
    } catch (error) {
      throw localError('malformed', `${method}: ${error instanceof ShapeError ? error.message : String(error)}`, { method });
    }
  }
}

export function createProtocolClient(options: ProtocolClientOptions): ProtocolClient {
  return new ProtocolClient(options);
}
