/**
 * How bytes move: `fetch` for a call, a stream transport for server-sent
 * events. Both are injected, so the core names no DOM type and runs where
 * there is none (React Native).
 *
 * - On the web and in Node the defaults work: the platform's `fetch`, and
 *   `fetchStreamTransport`, which reads the response body as it arrives.
 * - React Native's `fetch` gives no response body to read, so a stream there
 *   needs an EventSource that can POST: pass `eventSourceTransport(EventSource)`
 *   with the class from a library such as `react-native-sse`.
 *
 * The browser's own `EventSource` is no default: it can only GET, and every
 * stream here is a JSON-RPC POST.
 */
import { localError } from './errors';

export interface HeadersLike {
  get(name: string): string | null;
}

export interface BodyReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(): unknown;
}

export interface ResponseLike {
  ok: boolean;
  status: number;
  headers: HeadersLike;
  text(): Promise<string>;
  body?: { getReader(): BodyReaderLike } | null;
}

export interface RequestInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: unknown;
}

/** The part of `fetch` this package uses. The platform's `fetch` fits it. */
export type FetchLike = (url: string, init: RequestInitLike) => Promise<ResponseLike>;

export interface SseFrame {
  /** The frame's `id:` line, when it has one. */
  id?: string;
  event?: string;
  data: string;
}

export interface StreamRequest {
  url: string;
  headers: Record<string, string>;
  /** The JSON-RPC request. */
  body: string;
}

export interface StreamSink {
  /** The response has started. */
  onOpen?(response: { status: number; headers?: HeadersLike }): void;
  onFrame(frame: SseFrame): void;
  /** The server ended the stream, or the connection went. */
  onClose(): void;
  onError(error: unknown): void;
}

export interface StreamConnection {
  /** Stop. No sink method is called after this. */
  close(): void;
}

/** Open one streaming request. Reconnecting is not the transport's job. */
export type StreamTransport = (request: StreamRequest, sink: StreamSink) => StreamConnection;

interface Globals {
  fetch?: FetchLike;
  AbortController?: new () => { signal: unknown; abort(): void };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

const globals: Globals = globalThis as Globals; // eslint-disable-line @typescript-eslint/consistent-type-assertions

/** The platform's `fetch`, looked up when called so a polyfill installed later is found. */
export const defaultFetch: FetchLike = (url, init) => {
  const found = globals.fetch;
  if (typeof found !== 'function') {
    return Promise.reject(localError('network', 'no fetch on this platform: pass one in the client options'));
  }
  return found(url, init);
};

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultTimers: Timers = {
  setTimeout: (fn, ms) => {
    if (typeof globals.setTimeout !== 'function') throw localError('network', 'no setTimeout on this platform: pass timers in the client options');
    return globals.setTimeout(fn, ms);
  },
  clearTimeout: (handle) => globals.clearTimeout?.(handle),
};

/**
 * Splits a stream of text into server-sent event frames (the WHATWG
 * algorithm: lines end in LF, CR or CRLF; a blank line ends a frame; a line
 * that starts with a colon is a comment).
 */
export function createSseParser(onFrame: (frame: SseFrame) => void): { push(chunk: string): void } {
  let buffer = '';
  let data: string[] = [];
  let id: string | undefined;
  let event: string | undefined;

  const dispatch = () => {
    if (data.length > 0) {
      const frame: SseFrame = { data: data.join('\n') };
      if (id !== undefined) frame.id = id;
      if (event !== undefined) frame.event = event;
      onFrame(frame);
    }
    data = [];
    id = undefined;
    event = undefined;
  };

  const line = (text: string) => {
    if (text === '') return dispatch();
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const name = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (name === 'data') data.push(value);
    else if (name === 'id') { if (!value.includes('\0')) id = value; }
    else if (name === 'event') event = value;
  };

  return {
    push(chunk) {
      buffer += chunk;
      let start = 0;
      for (;;) {
        let end = -1;
        let skip = 1;
        for (let i = start; i < buffer.length; i += 1) {
          const c = buffer.charCodeAt(i);
          if (c === 10) { end = i; break; }
          if (c === 13) {
            // A CR at the very end may be half of a CRLF: wait for the next chunk.
            if (i === buffer.length - 1) break;
            end = i;
            if (buffer.charCodeAt(i + 1) === 10) skip = 2;
            break;
          }
        }
        if (end === -1) break;
        line(buffer.slice(start, end));
        start = end + skip;
      }
      buffer = buffer.slice(start);
    },
  };
}

/** UTF-8 to text, a chunk at a time, with no `TextDecoder` (older Hermes has none). */
export function createUtf8Decoder(): (bytes: Uint8Array) => string {
  let pending: number[] = [];
  return (bytes) => {
    const all = pending.length > 0 ? [...pending, ...bytes] : bytes;
    let out = '';
    let i = 0;
    while (i < all.length) {
      const b = all[i];
      const need = b < 0x80 ? 1 : b < 0xc0 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
      if (i + need > all.length) break;
      let point = b;
      if (need === 2) point = ((b & 0x1f) << 6) | (all[i + 1] & 0x3f);
      else if (need === 3) point = ((b & 0x0f) << 12) | ((all[i + 1] & 0x3f) << 6) | (all[i + 2] & 0x3f);
      else if (need === 4) point = ((b & 0x07) << 18) | ((all[i + 1] & 0x3f) << 12) | ((all[i + 2] & 0x3f) << 6) | (all[i + 3] & 0x3f);
      else if (b >= 0x80) point = 0xfffd;
      out += String.fromCodePoint(point > 0x10ffff ? 0xfffd : point);
      i += need;
    }
    pending = Array.from(all.slice(i));
    return out;
  };
}

/**
 * Streams over `fetch`, reading the body as it arrives. The default: it works
 * in browsers and in Node. It needs a `fetch` whose response has a readable
 * `body`, which React Native's does not.
 */
export function fetchStreamTransport(fetchImpl: FetchLike = defaultFetch): StreamTransport {
  return (request, sink) => {
    let closed = false;
    const controller = globals.AbortController ? new globals.AbortController() : undefined;
    let reader: BodyReaderLike | undefined;

    const run = async () => {
      const response = await fetchImpl(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        signal: controller?.signal,
      });
      if (closed) return;
      sink.onOpen?.({ status: response.status, headers: response.headers });
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('text/event-stream')) {
        // Not a stream: a JSON-RPC error answered in one piece, or a proxy's page.
        const text = await response.text();
        if (closed) return;
        if (text.trim().startsWith('{')) sink.onFrame({ data: text });
        else sink.onError(localError('http', `HTTP ${response.status}: the answer is not an event stream`, { status: response.status }));
        if (!closed) sink.onClose();
        return;
      }
      if (!response.body) {
        sink.onError(localError('network', 'this fetch gives no response body to read: pass a stream transport (eventSourceTransport) in the client options'));
        return;
      }
      reader = response.body.getReader();
      const decode = createUtf8Decoder();
      const parser = createSseParser((frame) => { if (!closed) sink.onFrame(frame); });
      for (;;) {
        const { done, value } = await reader.read();
        if (closed) return;
        if (value) parser.push(decode(value));
        if (done) break;
      }
      sink.onClose();
    };

    run().catch((error) => { if (!closed) sink.onError(error); });

    return {
      close() {
        if (closed) return;
        closed = true;
        controller?.abort();
        try { void Promise.resolve(reader?.cancel?.()).catch(() => undefined); } catch { /* already gone */ }
      },
    };
  };
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data?: string | null; lastEventId?: string | null; message?: string; type?: string; xhrStatus?: number }) => void): void;
  close(): void;
}

/** An EventSource that takes a method, headers and a body, as `react-native-sse` does. */
export type EventSourceConstructor = new (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; pollingInterval: number },
) => EventSourceLike;

/**
 * Streams over an injected EventSource that can POST. For React Native.
 * Its own reconnecting is switched off (`pollingInterval: 0`): the stream
 * above resumes from its cursor instead.
 */
export function eventSourceTransport(EventSourceImpl: EventSourceConstructor): StreamTransport {
  return (request, sink) => {
    let closed = false;
    const source = new EventSourceImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      pollingInterval: 0,
    });
    const stop = () => {
      closed = true;
      source.close();
    };
    source.addEventListener('open', () => { if (!closed) sink.onOpen?.({ status: 200 }); });
    source.addEventListener('message', (event) => {
      if (closed || typeof event.data !== 'string') return;
      const frame: SseFrame = { data: event.data };
      if (typeof event.lastEventId === 'string' && event.lastEventId !== '') frame.id = event.lastEventId;
      sink.onFrame(frame);
    });
    source.addEventListener('error', (event) => {
      if (closed) return;
      stop();
      sink.onError(localError('network', event.message ?? 'the event stream failed', { status: event.xhrStatus }));
    });
    source.addEventListener('close', () => {
      if (closed) return;
      stop();
      sink.onClose();
    });
    return { close: () => { if (!closed) stop(); } };
  };
}
