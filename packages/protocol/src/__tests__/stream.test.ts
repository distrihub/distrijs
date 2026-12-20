import { describe, expect, it } from 'vitest';
import {
  createProtocolClient, createSseParser, createUtf8Decoder, eventSourceTransport, fetchStreamTransport,
  type EventSourceConstructor, type FetchLike, type ProtocolError, type SendMessageRequest, type SseFrame,
  type StreamProblem, type StreamResponse, type StreamStatus, type ThreadEvent,
} from '../index';
import { createMockHub, settle } from '../mock';
import { clone, eventsOf, exchange, instantTimers, loadFixtures, paramsOf, scripted, until, valueOf, type Script } from './helpers';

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
    let error: unknown;
    fetchStreamTransport(fetchImpl)({ url: 'u', headers: {}, body: '{}' }, { onFrame: () => undefined, onClose: () => undefined, onError: (e) => { error = e; } });
    await until(() => error !== undefined);
    expect((error as ProtocolError).reason).toMatch(/eventSourceTransport/);
  });

  it('the EventSource transport posts the request and switches off the library reconnect', () => {
    interface Heard { data?: string; lastEventId?: string; message?: string }
    class FakeEventSource {
      static made: FakeEventSource[] = [];
      listeners: Record<string, (e: Heard) => void> = {};
      closed = false;
      constructor(public url: string, public init: unknown) { FakeEventSource.made.push(this); }
      addEventListener(type: string, listener: (e: Heard) => void) { this.listeners[type] = listener; }
      close() { this.closed = true; }
    }
    const frames: SseFrame[] = [];
    const ends: string[] = [];
    const connection = eventSourceTransport(FakeEventSource as unknown as EventSourceConstructor)(
      { url: 'https://hub.example/rpc', headers: { 'A2A-Version': '1.0' }, body: '{"method":"SubscribeToThread"}' },
      { onFrame: (f) => frames.push(f), onClose: () => ends.push('close'), onError: () => ends.push('error') },
    );
    const source = FakeEventSource.made[0];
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

/** A client over a scripted transport: each connection plays what its script says. */
function scriptedClient(scripts: ((cursor: string | undefined) => Script)[], validate = true) {
  const { stream, opened } = scripted(scripts);
  const client = createProtocolClient({ url: 'https://hub.example/rpc', fetch: async () => { throw new Error('no calls here'); }, stream, timers: instantTimers(), validate });
  return { client, opened };
}

const at = '2026-12-20T10:00:00Z';
const message = (cursor: string, seq: number): ThreadEvent => ({
  cursor, contextId: 'th_eng', seq, at,
  a2a: { message: { messageId: `m-${cursor}`, contextId: 'th_eng', role: 'ROLE_AGENT', parts: [{ text: cursor }], metadata: { 'https://distri.dev/a2a/extensions/thread/v1': { seq } }, extensions: ['https://distri.dev/a2a/extensions/thread/v1'] } },
});
const status = (cursor: string, taskId: string): ThreadEvent => ({ cursor, contextId: 'th_eng', at, a2a: { statusUpdate: { taskId, contextId: 'th_eng', status: { state: 'TASK_STATE_WORKING' } } } });

describe('SubscribeToThread', () => {
  // The shared resume fixture: three messages, a reaction, a status update (all kept), then typing (live, not kept).
  const resume = eventsOf('stream.resume-from-cursor');
  const kept = resume.slice(0, 5);
  const typing = resume[5];

  it('a dropped stream resumes from its cursor with no loss and no double, in order', async () => {
    const { hub, client, timers } = threadClient();
    hub.seedThreadLog(kept).cutNextAfter(3);
    const seen: ThreadEvent[] = [];
    const statuses: StreamStatus[] = [];
    const handle = client.subscribeToThread({ contextIds: ['th_eng', 'th_ana_ravi'] }, { onEvent: (e) => seen.push(e), onStatus: (s) => statuses.push(s) });
    await until(() => seen.length === 5);
    await settle();

    expect(seen).toEqual(kept);
    // A message and a change take a seq; the status update takes none.
    expect(seen.map((e) => e.seq)).toEqual([412, 3, 413, 414, undefined]);
    const opens = hub.callsOf('SubscribeToThread');
    expect(opens).toHaveLength(2);
    expect(opens[0].params).toEqual({ contextIds: ['th_eng', 'th_ana_ravi'] });
    // The second connection asks for what came after the third event, both ways a hub may read it.
    expect(opens[1].params).toEqual({ contextIds: ['th_eng', 'th_ana_ravi'], cursor: 'c_000000001003' });
    expect(opens[1].headers['Last-Event-ID']).toBe('c_000000001003');
    expect(opens[1].headers.Accept).toBe('text/event-stream');
    expect(statuses).toEqual(['open', 'reconnecting', 'open']);
    expect(timers.waits).toEqual([500]);
    expect(handle.cursor()).toBe('c_000000001005');

    // A later drop, and an event that arrives while away, are picked up the same way.
    hub.drop();
    const late = message('c_000000001006', 415);
    hub.push(late);
    await until(() => seen.length === 6);
    expect(seen[5].cursor).toBe('c_000000001006');
    expect(hub.callsOf('SubscribeToThread')[2].params).toEqual({ contextIds: ['th_eng', 'th_ana_ravi'], cursor: 'c_000000001005' });
    handle.close();
    expect(await handle.done).toBe('closed');
    expect(hub.openStreams()).toBe(0);
  });

  it('what the shared fixture says a hub answers a resume with: every event once, each SSE id its cursor, and never the cursor asked from', async () => {
    const { hub, client } = threadClient();
    const answer = exchange('stream.resume-from-cursor');
    hub.handle('SubscribeToThread', () => (answer.response.events ?? []).map((event) => event.data));
    const seen: ThreadEvent[] = [];
    const params = paramsOf<{ cursor: string }>('stream.resume-from-cursor');
    const handle = client.subscribeToThread(params, { onEvent: (e) => seen.push(e) });
    await until(() => seen.length === resume.length);
    expect(seen).toEqual(resume);
    expect((answer.response.events ?? []).map((e) => e.id)).toEqual(resume.map((e) => e.cursor));
    expect(new Set(resume.map((e) => e.cursor)).size).toBe(resume.length); // no cursor twice
    expect(resume.map((e) => e.cursor)).not.toContain(params.cursor);
    expect(handle.cursor()).toBe(typing.cursor);
    expect(handle.status()).toBe('open');
    handle.close();
  });

  it('a drop between two events of the same seq with different cursors loses neither and doubles neither', async () => {
    const log = [message('c1', 5), status('c2', 'task5'), { ...message('c3', 5), cursor: 'c3' }, message('c4', 6)];
    const { client, opened } = scriptedClient([
      () => ({ frames: [log[0]], then: 'drop' }),
      (cursor) => ({ frames: log.slice(log.findIndex((e) => e.cursor === cursor) + 1), then: 'stay' }),
    ]);
    const seen: string[] = [];
    const handle = client.subscribeToThread({}, { onEvent: (e) => seen.push(e.cursor) });
    await until(() => seen.length >= 4);
    await settle();
    expect(seen).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect(opened).toEqual([undefined, 'c1']);
    handle.close();
  });

  it('a duplicate after a resume: a hub that replays the last two events hands each on once, and the cursor never goes back', async () => {
    const log = [message('c1', 1), message('c2', 2), message('c3', 3)];
    const { client } = scriptedClient([
      () => ({ frames: log.slice(0, 2), then: 'drop' }),
      () => ({ frames: log, then: 'stay' }), // at least once: c1 and c2 again, then c3
    ]);
    const seen: string[] = [];
    const cursors: (string | undefined)[] = [];
    const handle = client.subscribeToThread({}, { onEvent: (e) => { seen.push(e.cursor); cursors.push(handle.cursor()); } });
    await until(() => seen.includes('c3'));
    await settle();
    expect(seen).toEqual(['c1', 'c2', 'c3']);
    expect(cursors).toEqual(['c1', 'c2', 'c3']);
    expect(handle.cursor()).toBe('c3');
    handle.close();
  });

  it('a cursor is an event\'s identity: a frame with a cursor already handed on is a repeat, also within one connection and from the cursor it started with', async () => {
    const { client } = scriptedClient([() => ({ frames: [message('c0', 1), message('c1', 2), message('c1', 2), message('c2', 3), message('c1', 2)], then: 'stay' })]);
    const seen: string[] = [];
    const handle = client.subscribeToThread({ cursor: 'c0' }, { onEvent: (e) => seen.push(e.cursor) });
    await until(() => seen.includes('c2'));
    await settle();
    expect(seen).toEqual(['c1', 'c2']);
    handle.close();
  });

  it('a drop right after a typing event resumes with the typing event\'s cursor, which the hub takes as the last kept event before it', async () => {
    const { hub, client } = threadClient(createMockHub());
    const seen: string[] = [];
    const handle = client.subscribeToThread({}, { onEvent: (e) => seen.push(e.cursor) });
    await until(() => hub.openStreams() === 1);
    hub.push(kept[0]);
    hub.push(typing); // sent, not kept
    await until(() => seen.length === 2);
    hub.drop();
    hub.push(kept[2]); // while away
    await until(() => seen.length === 3);
    await settle();
    expect(hub.callsOf('SubscribeToThread')[1].params).toEqual({ cursor: typing.cursor });
    // Nothing lost, nothing twice, and the typing is not replayed.
    expect(seen).toEqual([kept[0].cursor, typing.cursor, kept[2].cursor]);
    handle.close();
  });

  it('a lagged notice ends the stream: the caller is told, nothing after it is handed on, and there is no reconnect', async () => {
    const [held, notice] = eventsOf('stream.lagged-reader');
    const { client, opened } = scriptedClient([() => ({ frames: [held, notice, message('c_after', 501)], then: 'drop' })]);
    const lagged: ThreadEvent[] = [];
    const seen: ThreadEvent[] = [];
    const statuses: StreamStatus[] = [];
    const handle = client.subscribeToThread(paramsOf('stream.lagged-reader'), { onEvent: (e) => seen.push(e), onLagged: (e) => lagged.push(e), onStatus: (s) => statuses.push(s) });
    expect(await handle.done).toBe('lagged');
    await settle();
    expect(seen).toEqual([held, notice]);
    expect(lagged).toEqual([notice]);
    expect(statuses).toEqual(['open', 'lagged']);
    expect(opened).toHaveLength(1);
  });

  it('a cursor older than the feed gets one reset, and the stream goes on', async () => {
    const { hub, client } = threadClient();
    const answer = exchange('stream.cursor-too-old');
    hub.handle('SubscribeToThread', () => (answer.response.events ?? []).map((event) => event.data));
    const resets: ThreadEvent[] = [];
    const seen: ThreadEvent[] = [];
    const handle = client.subscribeToThread(paramsOf('stream.cursor-too-old'), { onEvent: (e) => seen.push(e), onReset: (e) => resets.push(e) });
    await until(() => seen.length === 1);
    expect(resets).toEqual([valueOf<ThreadEvent>('thread-event.reset')].map((e) => ({ ...e, cursor: seen[0].cursor, at: seen[0].at })));
    expect(seen[0].reset).toEqual({});
    hub.push(kept[0]);
    await until(() => seen.length === 2);
    expect(handle.status()).toBe('open');
    handle.close();
  });

  it('a frame that does not decode is skipped and reported, and the stream goes on past it', async () => {
    // What a hub of another version might send: a known change without what its type carries, and something that is no event at all.
    const stale = { cursor: 'c2', contextId: 'th_eng', seq: 2, at, change: { type: 'message_edited', messageId: 'm-c1', member: 'm_ravi', data: { parts: [{ text: 'edited' }] } } };
    const { client, opened } = scriptedClient([
      () => ({ frames: [message('c1', 1), stale, { cursor: 'c3', nonsense: true }, message('c4', 3)], then: 'drop' }),
      () => ({ frames: [message('c5', 4)], then: 'stay' }),
    ]);
    const seen: string[] = [];
    const problems: [string, StreamProblem][] = [];
    const errors: ProtocolError[] = [];
    const statuses: StreamStatus[] = [];
    const handle = client.subscribeToThread({}, {
      onEvent: (e) => seen.push(e.cursor),
      onProblem: (error, what) => problems.push([error.word, what]),
      onError: (e) => errors.push(e),
      onStatus: (s) => statuses.push(s),
    });
    await until(() => seen.includes('c5'));
    expect(seen).toEqual(['c1', 'c4', 'c5']);
    expect(problems).toEqual([['malformed', 'frame'], ['malformed', 'frame']]);
    expect(errors).toEqual([]); // not failed: only told
    expect(statuses).not.toContain('failed');
    // The skipped frames are behind it: the resume asks for what came after the last frame, read or not.
    expect(opened).toEqual([undefined, 'c4']);
    handle.close();
  });

  it('skips past an unreadable last frame on resume, by its SSE id', async () => {
    const { client, opened } = scriptedClient([
      () => ({ frames: [message('c1', 1), { cursor: 'c2', nonsense: true }], then: 'drop' }),
      () => ({ frames: [], then: 'stay' }),
    ]);
    const handle = client.subscribeToThread({}, { onEvent: () => undefined });
    await until(() => opened.length === 2);
    expect(opened[1]).toBe('c2');
    handle.close();
  });

  it('a handler that throws does not take the stream down: it is reported and the next event arrives', async () => {
    const { client } = scriptedClient([() => ({ frames: [message('c1', 1), message('c2', 2), message('c3', 3)], then: 'stay' })]);
    const seen: string[] = [];
    const problems: [string, string, StreamProblem][] = [];
    const handle = client.subscribeToThread({}, {
      onEvent: (e) => {
        if (e.cursor === 'c2') throw new TypeError("Cannot read properties of undefined (reading 'deleted')");
        seen.push(e.cursor);
      },
      onProblem: (error, what) => problems.push([error.word, error.reason, what]),
    });
    await until(() => seen.includes('c3'));
    expect(seen).toEqual(['c1', 'c3']);
    expect(problems).toEqual([['handler', "Cannot read properties of undefined (reading 'deleted')", 'handler']]);
    expect(handle.status()).toBe('open');
    expect(handle.cursor()).toBe('c3');
    handle.close();
  });

  it('a refusal is final: the hub\'s error in the one shape, and no retry', async () => {
    const { hub, client } = threadClient();
    hub.handle('SubscribeToThread', () => { throw clone(exchange('send.not-a-member').response.body?.error); });
    const errors: ProtocolError[] = [];
    const handle = client.subscribeToThread({ contextIds: ['th_x'] }, { onEvent: () => undefined, onError: (e) => errors.push(e) });
    expect(await handle.done).toBe('failed');
    expect(errors[0].toShape()).toEqual({ word: 'not_a_member', reason: 'm_zed is not in this thread.', try: 'Add the member to the thread, or send without it.' });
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
    expect(errors[0].toShape()).toEqual({ word: 'dropped', reason: 'offline', try: '' });
  });
});

describe('task streams are pure A2A', () => {
  const request = paramsOf<SendMessageRequest>('task-stream.send-streaming');

  it('SendStreamingMessage hands on each StreamResponse and ends with the task', async () => {
    const { hub, client } = threadClient();
    const seen: StreamResponse[] = [];
    const handle = client.sendStreamingMessage(request, { onEvent: (e) => seen.push(e) });
    expect(await handle.done).toBe('ended');
    expect(seen.map((e) => Object.keys(e)[0])).toEqual(['task', 'artifactUpdate', 'statusUpdate']);
    expect(hub.callsOf('SendStreamingMessage')).toHaveLength(1);
  });

  it('after a drop it goes on with SubscribeToTask and never sends the message twice', async () => {
    const { hub, client } = threadClient();
    hub.cutNextAfter(1);
    const seen: StreamResponse[] = [];
    const handle = client.sendStreamingMessage(request, { onEvent: (e) => seen.push(e) });
    expect(await handle.done).toBe('ended');
    expect(hub.callsOf('SendStreamingMessage')).toHaveLength(1);
    expect(hub.callsOf('SubscribeToTask').map((c) => c.params)).toEqual([paramsOf('task-stream.subscribe')]);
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
