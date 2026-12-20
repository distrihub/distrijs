import { describe, expect, it } from 'vitest';
import {
  createProtocolClient, createSseParser, createUtf8Decoder, eventSourceTransport, fetchStreamTransport,
  type EventSourceConstructor, type FetchLike, type ProtocolError, type SseFrame, type StreamResponse, type StreamStatus,
  type ThreadEvent,
} from '../index';
import { createMockHub, settle } from '../mock';
import { eventsOf, fixture, instantTimers, loadFixtures, until } from './helpers';

const fixtures = loadFixtures();

describe('server-sent events', () => {
  it('splits frames across chunks, line endings, comments and many data lines', () => {
    const frames: SseFrame[] = [];
    const parser = createSseParser((f) => frames.push(f));
    parser.push(': hello\r\nid: c1\r\ndata: {"a":');
    parser.push('1}\r\n\r\nid: c2\ndata: line one\ndata: line two\n\n');
    parser.push('event: note\rdata: cr only\r\r');
    parser.push('data: last');
    parser.push('\n\n');
    expect(frames).toEqual([
      { id: 'c1', data: '{"a":1}' },
      { id: 'c2', data: 'line one\nline two' },
      { event: 'note', data: 'cr only' },
      { data: 'last' },
    ]);
  });

  it('decodes UTF-8 that is cut in the middle of a character, with no TextDecoder', () => {
    const bytes = new TextEncoder().encode('naïve 👍 日本');
    const decode = createUtf8Decoder();
    let text = '';
    for (let i = 0; i < bytes.length; i += 3) text += decode(bytes.slice(i, i + 3));
    expect(text).toBe('naïve 👍 日本');
  });

  it('the fetch transport reads a body as it arrives', async () => {
    const chunks = ['id: 1\ndata: {"n":1}\n\nid: 2\nda', 'ta: {"n":2}\n\n'].map((c) => new TextEncoder().encode(c));
    const fetchImpl: FetchLike = async (_url, init) => {
      expect(init.method).toBe('POST');
      return {
        ok: true, status: 200, headers: { get: (n) => (n.toLowerCase() === 'content-type' ? 'text/event-stream' : null) }, text: async () => '',
        body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: chunks.shift() } : { done: true }) }) },
      };
    };
    const frames: SseFrame[] = [];
    let closed = false;
    fetchStreamTransport(fetchImpl)({ url: 'u', headers: {}, body: '{}' }, { onFrame: (f) => frames.push(f), onClose: () => { closed = true; }, onError: (e) => { throw e; } });
    await until(() => closed);
    expect(frames).toEqual([{ id: '1', data: '{"n":1}' }, { id: '2', data: '{"n":2}' }]);
  });

  it('a fetch with no body to read (React Native) says to inject a transport', async () => {
    const fetchImpl: FetchLike = async () => ({ ok: true, status: 200, headers: { get: () => 'text/event-stream' }, text: async () => '', body: null });
    let error: any;
    fetchStreamTransport(fetchImpl)({ url: 'u', headers: {}, body: '{}' }, { onFrame: () => undefined, onClose: () => undefined, onError: (e) => { error = e; } });
    await until(() => error !== undefined);
    expect(error.reason).toMatch(/eventSourceTransport/);
  });

  it('the EventSource transport posts the request and switches off the library reconnect', () => {
    const made: any[] = [];
    class FakeEventSource {
      listeners: Record<string, (e: any) => void> = {};
      closed = false;
      constructor(public url: string, public init: any) { made.push(this); }
      addEventListener(type: string, listener: (e: any) => void) { this.listeners[type] = listener; }
      close() { this.closed = true; }
    }
    const frames: SseFrame[] = [];
    const ends: string[] = [];
    const connection = eventSourceTransport(FakeEventSource as unknown as EventSourceConstructor)(
      { url: 'https://hub.example/rpc', headers: { 'A2A-Version': '1.0' }, body: '{"method":"SubscribeToThread"}' },
      { onFrame: (f) => frames.push(f), onClose: () => ends.push('close'), onError: () => ends.push('error') },
    );
    const source = made[0];
    expect(source.init).toEqual({ method: 'POST', headers: { 'A2A-Version': '1.0' }, body: '{"method":"SubscribeToThread"}', pollingInterval: 0 });
    source.listeners.message({ data: '{"n":1}', lastEventId: 'c1' });
    source.listeners.message({ data: '{"n":2}', lastEventId: '' });
    expect(frames).toEqual([{ id: 'c1', data: '{"n":1}' }, { data: '{"n":2}' }]);
    source.listeners.error({ message: 'timeout' });
    expect(ends).toEqual(['error']);
    expect(source.closed).toBe(true);
    connection.close();
  });
});

function threadClient(hub = createMockHub(fixtures)) {
  const timers = instantTimers();
  const client = createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, timers, validate: true });
  return { hub, client, timers };
}

describe('SubscribeToThread', () => {
  it('a dropped stream resumes from its cursor with no loss and no double, in order', async () => {
    const { hub, client, timers } = threadClient();
    const log = eventsOf('stream.from-start');
    hub.seedThreadLog(log).cutNextAfter(3);
    const seen: ThreadEvent[] = [];
    const statuses: StreamStatus[] = [];
    const handle = client.subscribeToThread({ contextIds: ['th_channel'] }, { onEvent: (e) => seen.push(e), onStatus: (s) => statuses.push(s) });
    await until(() => seen.length === 5);
    await settle();

    expect(seen.map((e) => e.cursor)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(seen.map((e) => e.seq)).toEqual([8, 9, 10, 11, 12]);
    const opens = hub.callsOf('SubscribeToThread');
    expect(opens).toHaveLength(2);
    expect(opens[0].params).toEqual({ contextIds: ['th_channel'] });
    // The second connection asks for what came after the third event, both ways a hub may read it.
    expect(opens[1].params).toEqual({ contextIds: ['th_channel'], cursor: 'r3' });
    expect(opens[1].headers['Last-Event-ID']).toBe('r3');
    expect(opens[1].headers.Accept).toBe('text/event-stream');
    // What the hub answers a resume with is exactly the resume fixture.
    expect(seen.slice(3)).toEqual(eventsOf('stream.resume-from-cursor'));
    expect(statuses).toEqual(['open', 'reconnecting', 'open']);
    expect(timers.waits).toEqual([500]);
    expect(handle.cursor()).toBe('r5');

    // A later drop, and events that arrive while away, are picked up the same way.
    hub.drop();
    const late = { ...log[4], cursor: 'r6', seq: 13 };
    hub.push(late);
    await until(() => seen.length === 6);
    expect(seen[5].cursor).toBe('r6');
    expect(hub.callsOf('SubscribeToThread')[2].params).toEqual({ contextIds: ['th_channel'], cursor: 'r5' });
    handle.close();
    expect(await handle.done).toBe('closed');
    expect(hub.openStreams()).toBe(0);
  });

  it('an event the hub sends again with the cursor already handed on is not handed on twice', async () => {
    const { hub, client } = threadClient(createMockHub());
    const [first, second] = eventsOf('stream.from-start');
    const seen: string[] = [];
    const handle = client.subscribeToThread({}, { onEvent: (e) => seen.push(e.cursor) });
    await settle();
    hub.push(first);
    hub.push(first);
    hub.push(second);
    await until(() => seen.length === 2);
    await settle();
    expect(seen).toEqual(['r1', 'r2']);
    handle.close();
  });

  it('tells the caller when the hub says it lagged, and stops instead of reconnecting', async () => {
    const { hub, client } = threadClient();
    const lagged: ThreadEvent[] = [];
    const seen: ThreadEvent[] = [];
    const handle = client.subscribeToThread({ contextIds: ['th_ab'] }, { onEvent: (e) => seen.push(e), onLagged: (e) => lagged.push(e) });
    await until(() => hub.openStreams() === 1);
    hub.push(eventsOf('stream.lagged')[0]);
    expect(await handle.done).toBe('lagged');
    expect(lagged).toEqual(eventsOf('stream.lagged'));
    expect(seen).toEqual(lagged);
    await settle();
    expect(hub.callsOf('SubscribeToThread')).toHaveLength(1);
  });

  it('a cursor older than the log gets reset, and the stream goes on', async () => {
    const { hub, client } = threadClient();
    const resets: ThreadEvent[] = [];
    const seen: ThreadEvent[] = [];
    hub.seedThreadLog(eventsOf('stream.from-start'));
    const handle = client.subscribeToThread({ contextIds: ['th_channel'], cursor: 'long-gone' }, { onEvent: (e) => seen.push(e), onReset: (e) => resets.push(e) });
    await until(() => seen.length === 6);
    expect(resets).toHaveLength(1);
    expect(seen[0].reset).toEqual({});
    expect(seen.slice(1).map((e) => e.cursor)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    expect(handle.status()).toBe('open');
    handle.close();
  });

  it('a refusal is final: the error in the one shape, and no retry', async () => {
    const { hub, client } = threadClient();
    hub.handle('SubscribeToThread', () => { throw { code: -32602, message: 'not in th_x', data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'NOT_A_MEMBER' }] }; });
    const errors: ProtocolError[] = [];
    const handle = client.subscribeToThread({ contextIds: ['th_x'] }, { onEvent: () => undefined, onError: (e) => errors.push(e) });
    expect(await handle.done).toBe('failed');
    expect(errors[0].reason).toBe('NOT_A_MEMBER');
    await settle();
    expect(hub.callsOf('SubscribeToThread')).toHaveLength(1);
  });

  it('gives up after the retries it was allowed', async () => {
    const down: FetchLike = () => Promise.reject(new TypeError('offline'));
    const timers = instantTimers();
    const client = createProtocolClient({ url: 'u', fetch: down, timers, reconnect: { retries: 3 } });
    const errors: ProtocolError[] = [];
    const handle = client.subscribeToThread({}, { onEvent: () => undefined, onError: (e) => errors.push(e) });
    expect(await handle.done).toBe('failed');
    expect(timers.waits).toEqual([500, 1000, 2000]);
    expect(errors[0].toShape()).toEqual({ word: 'dropped', reason: 'offline' });
  });
});

describe('task streams are pure A2A', () => {
  it('SendStreamingMessage hands on each StreamResponse and ends with the task', async () => {
    const { hub, client } = threadClient();
    const seen: StreamResponse[] = [];
    const request = (fixture('task-stream.send-streaming').request as { params: any }).params;
    const handle = client.sendStreamingMessage(request, { onEvent: (e) => seen.push(e) });
    expect(await handle.done).toBe('ended');
    expect(seen.map((e) => Object.keys(e)[0])).toEqual(['task', 'artifactUpdate', 'statusUpdate']);
    expect(hub.callsOf('SendStreamingMessage')).toHaveLength(1);
  });

  it('after a drop it goes on with SubscribeToTask and never sends the message twice', async () => {
    const { hub, client } = threadClient();
    hub.cutNextAfter(1);
    const seen: StreamResponse[] = [];
    const request = (fixture('task-stream.send-streaming').request as { params: any }).params;
    const handle = client.sendStreamingMessage(request, { onEvent: (e) => seen.push(e) });
    expect(await handle.done).toBe('ended');
    expect(hub.callsOf('SendStreamingMessage')).toHaveLength(1);
    expect(hub.callsOf('SubscribeToTask').map((c) => c.params)).toEqual([{ tenant: 'scout', id: 'task_s_1' }]);
    expect(seen[seen.length - 1].statusUpdate?.status.state).toBe('TASK_STATE_COMPLETED');
  });

  it('a stream that drops before any task is known fails as dropped', async () => {
    const { hub, client } = threadClient();
    hub.handle('SendStreamingMessage', () => []);
    const errors: ProtocolError[] = [];
    const handle = client.sendStreamingMessage({ message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'x' }] } }, { onEvent: () => undefined, onError: (e) => errors.push(e) });
    expect(await handle.done).toBe('failed');
    expect(errors[0].word).toBe('dropped');
  });
});
