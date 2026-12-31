import { describe, expect, it } from 'vitest';
import {
  accepts, ALL_EXTENSIONS, controlSchema, createProtocolClient, DELIVERY_URI, deliveryTask, DISTRI_EXTENSIONS, errorData,
  isProtocolError, METHOD_SCHEMAS, ProtocolError, REASONS, REVISIONS_URI, SENDER_URI, shapeOf, wordOf,
  type FetchLike, type SendMessageRequest,
} from '../index';
import { createMockHub } from '../mock';
import { errorOf, exchange, loadFixtures, paramsOf } from './helpers';

const fixtures = loadFixtures();

function client(extensions?: readonly string[]) {
  const hub = createMockHub(fixtures);
  return { hub, client: createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, extensions, validate: true, headers: { Authorization: 'Bearer t' } }) };
}

async function failure(promise: Promise<unknown>): Promise<ProtocolError> {
  try {
    await promise;
  } catch (error) {
    if (isProtocolError(error)) return error;
    throw error;
  }
  throw new Error('expected the call to fail');
}

describe('one call', () => {
  it('SendMessage returns the one task of the sent message, typed', async () => {
    const { hub, client: c } = client();
    // The second fixture with these params (the same id sent again) is found only by a hub that keeps state; the mock answers the first.
    const response = await c.sendMessage(paramsOf('direct.send'));
    expect(response.task?.id).toBe('task-d-3');
    expect(deliveryTask.read(response.task)?.counts.queued).toBe(1);
    const call = hub.calls[0];
    expect(call.method).toBe('SendMessage');
    expect(call.headers['A2A-Version']).toBe('1.0');
    expect(call.headers['A2A-Extensions'].split(', ')).toEqual([...ALL_EXTENSIONS]);
    expect(call.headers.Authorization).toBe('Bearer t');
    // What the hub activated is what its answer's header says: the six of ours here, not all eight asked for.
    expect(c.activatedExtensions()).toEqual([...DISTRI_EXTENSIONS]);
  });

  it('a plain client sends no A2A-Extensions header, names the member by tenant, and gets an ordinary task', async () => {
    const { hub, client: c } = client([]);
    const response = await c.sendMessage(paramsOf('plain-client.no-extension'));
    expect(response.task?.status.state).toBe('TASK_STATE_COMPLETED');
    expect(response.task?.metadata).toBeUndefined();
    expect('A2A-Extensions' in hub.calls[0].headers).toBe(false);
    expect((hub.calls[0].params as SendMessageRequest).tenant).toBe('canopy/builder');
  });

  it('an extension the hub does not know is not activated, and the hub says which were', async () => {
    const asked = exchange('plain-client.unknown-extension').request.headers?.['A2A-Extensions'].split(', ') ?? [];
    const { client: c } = client(asked);
    await c.sendMessage(paramsOf('plain-client.unknown-extension'));
    expect(asked).toHaveLength(2);
    expect(c.activatedExtensions()).toEqual([SENDER_URI]);
  });

  it('the server may activate fewer than were asked, and says which', async () => {
    const { hub, client: c } = client();
    hub.activates = () => [DELIVERY_URI];
    await c.getReadState(paramsOf('delivery.get-read-state'));
    expect(c.activatedExtensions()).toEqual([DELIVERY_URI]);
  });

  it('every typed method reaches its method name with its params, and its answer fits its type', async () => {
    const { hub, client: c } = client();
    await c.listThreads(paramsOf('thread.list-threads'));
    await c.getThread(paramsOf('thread.get-thread'));
    await c.listMembers(paramsOf('thread.list-members'));
    await c.listMessages(paramsOf('thread.list-messages'));
    await c.listMessages(paramsOf('thread.list-replies')); // with a pageToken
    await c.leaveThread(paramsOf('thread.leave'));
    await c.setTyping(paramsOf('thread.set-typing'));
    await c.listDeliveries(paramsOf('channel.deliveries-40'));
    await c.markRead(paramsOf('delivery.mark-read'));
    await c.getReadState(paramsOf('delivery.get-read-state'));
    await c.editMessage(paramsOf('revisions.edit-message'));
    await c.deleteMessage(paramsOf('revisions.delete-message'));
    await c.react(paramsOf('revisions.react'));
    await c.react(paramsOf('revisions.unreact'));
    await c.pin(paramsOf('revisions.pin'));
    await c.getTask(paramsOf('plain-client.get-task'));
    await c.listTasks(paramsOf('channel.one-task'));
    await c.cancelTask(paramsOf('plain-client.cancel-task'));
    expect(hub.calls.map((call) => call.method)).toEqual([
      'ListThreads', 'GetThread', 'ListMembers', 'ListMessages', 'ListMessages', 'LeaveThread', 'SetTyping', 'ListDeliveries',
      'MarkRead', 'GetReadState', 'EditMessage', 'DeleteMessage', 'React', 'React', 'Pin', 'GetTask', 'ListTasks', 'CancelTask',
    ]);
    // A token is the store's and opaque: it goes back as it came.
    expect(hub.calls[4].params).toEqual(paramsOf('thread.list-replies'));
  });

  it('thread/v1 has no AddMember or RemoveMember: who is in a thread is control (thread.add, thread.drop)', async () => {
    const { hub, client: c } = client();
    expect('AddMember' in METHOD_SCHEMAS).toBe(false);
    expect('RemoveMember' in METHOD_SCHEMAS).toBe(false);
    expect('addMember' in c).toBe(false);
    expect('removeMember' in c).toBe(false);
    const added = await c.call('thread.add', paramsOf('control.thread-add'));
    expect(added.items.map((m) => [m.id, m.role, m.level])).toEqual([['m_ravi', 'member', 'all'], ['m_guest', 'guest', 'mentions']]);
    const dropped = await c.call('thread.drop', paramsOf('control.thread-drop'));
    expect(dropped).toEqual({ ids: ['m_guest'] });
    expect(hub.calls.map((call) => call.method)).toEqual(['thread.add', 'thread.drop']);
    // A role is the thread's word, never another.
    expect(accepts(controlSchema('thread.add').params, paramsOf('control.thread-add'))).toBe(true);
    expect(accepts(controlSchema('thread.add').params, { id: 'th_eng', members: [{ member: 'm_ravi', role: 'reader' }] })).toBe(false);
    expect(accepts(controlSchema('thread.drop').params, { id: 'th_eng', members: [{ member: 'm_ravi' }] })).toBe(false);
  });

  it('a control method is resource.verb and carries no A2A header', async () => {
    const { hub, client: c } = client();
    const listed = await c.call('member.ls', paramsOf('control.member-ls'));
    expect(listed.items).toHaveLength(2);
    const changed = await c.call('thread.set', paramsOf('control.thread-set'));
    expect(changed.items.map((t) => [t.id, t.name])).toEqual([['th_eng', 'engineering (3.0)']]);
    for (const call of hub.calls) {
      expect('A2A-Extensions' in call.headers).toBe(false);
      expect('A2A-Version' in call.headers).toBe(false);
    }
  });
});

describe('errors are the one shape', () => {
  it('the word is ErrorInfo.reason in lower case, the sentence metadata.reason, what to try metadata.try', () => {
    // The four errors of the shared set, read as a hub built on the Rust types sends them.
    expect(shapeOf(errorOf('ask.closed-for-rest'))).toEqual({ word: 'ask_closed', reason: 'This ask was already answered by Ana Lima.', try: 'Read the thread for the answer.' });
    expect(shapeOf(errorOf('interrupt.rejected-person'))).toEqual({ word: 'interrupt_unavailable', reason: 'Ravi Shah is a person and takes no interrupt.', try: 'Send it without mode interrupt.' });
    expect(shapeOf(errorOf('revisions.edit-stale-rev'))).toEqual({ word: 'stale_rev', reason: 'The message is at revision 2, not 1.', try: 'Read the message again and edit that.' });
    expect(shapeOf(errorOf('send.rolled-back'))).toEqual({ word: 'send_failed', reason: 'The message was not stored.', try: 'Send it again with the same messageId.' });
    expect(shapeOf(errorOf('send.not-a-member'))).toEqual({ word: 'not_a_member', reason: 'm_zed is not in this thread.', try: 'Add the member to the thread, or send without it.' });
  });

  it('every error of the shared set carries data as an array with one ErrorInfo, never the bare shape', () => {
    let checked = 0;
    for (const [name, found] of Object.entries(fixtures)) {
      const error = 'response' in found ? found.response.body?.error : undefined;
      if (!error || error.data === undefined) continue;
      expect(Array.isArray(error.data), name).toBe(true);
      const infos = (error.data as { '@type'?: string }[]).filter((d) => d['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo');
      expect(infos, name).toHaveLength(1);
      checked += 1;
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  it('the five words of the contract, each with its code in the shared set', () => {
    const codes = (reason: string) => Object.values(fixtures)
      .map((f) => ('response' in f ? f.response.body?.error : undefined))
      .filter((e) => e !== undefined && shapeOf(e).word === wordOf(reason))
      .map((e) => e?.code);
    expect(new Set(codes(REASONS.NOT_A_MEMBER))).toEqual(new Set([-32602]));
    expect(new Set(codes(REASONS.STALE_REV))).toEqual(new Set([-32602]));
    expect(new Set(codes(REASONS.ASK_CLOSED))).toEqual(new Set([-32602]));
    expect(new Set(codes(REASONS.INTERRUPT_UNAVAILABLE))).toEqual(new Set([-32004]));
    expect(new Set(codes(REASONS.SEND_FAILED))).toEqual(new Set([-32603]));
  });

  it('A2A\'s own refusals keep A2A\'s ErrorInfo: the word is its reason, the sentence A2A\'s message, and there is nothing to try', async () => {
    expect(shapeOf(errorOf('error.version-not-supported'))).toEqual({ word: 'version_not_supported', reason: 'version not supported: 1.1', try: '' });
    expect(shapeOf(errorOf('ext-a2ui.no-text-refused'))).toEqual({ word: 'content_type_not_supported', reason: 'incompatible content types', try: '' });
    // A bare A2A error, with no detail at all: the word comes from the code.
    const error = await failure(client().client.getTask(paramsOf('plain-client.task-not-found')));
    expect(error.toShape()).toEqual({ word: 'not_found', reason: 'Task not found', try: '' });
    expect(error.code).toBe(-32001);
  });

  it('an ErrorInfo of another domain beside ours does not win, and the bare shape in data is not read', () => {
    const ours = errorData({ word: 'stale_rev', reason: 'The message is at revision 2, not 1.', try: 'Read it again.' }) as unknown[];
    const mixed = { code: -32602, message: 'Invalid params', data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_PARAMS', domain: 'a2a-protocol.org' }, ...ours] as never };
    expect(shapeOf(mixed)).toEqual({ word: 'stale_rev', reason: 'The message is at revision 2, not 1.', try: 'Read it again.' });
    expect(shapeOf({ code: -32603, message: 'Internal error', data: { word: 'internal', reason: 'the send was rolled back', try: 'send it again' } })).toEqual({ word: 'internal', reason: 'Internal error', try: '' });
  });

  it('a failed call is a ProtocolError with the shape, the code and the method; its message is the sentence', async () => {
    const error = await failure(client().client.editMessage(paramsOf('revisions.edit-stale-rev')));
    expect(error.toShape()).toEqual({ word: 'stale_rev', reason: 'The message is at revision 2, not 1.', try: 'Read the message again and edit that.' });
    expect(error.code).toBe(-32602);
    expect(error.method).toBe('EditMessage');
    expect(error.message).toBe('The message is at revision 2, not 1.');
  });

  it('a control error is the same shape, with a code outside A2A\'s', async () => {
    const error = await failure(client().client.call('thread.rm', paramsOf('control.thread-rm-refused')));
    expect(error.toShape()).toEqual({ word: 'forbidden', reason: 'Only an owner may remove a thread.', try: 'Ask Ana Lima.' });
    expect(error.code === undefined || error.code > -32001 || error.code < -32099).toBe(true);
  });

  it('a failure that never reached the hub takes the same shape', async () => {
    const down: FetchLike = () => Promise.reject(new TypeError('Network request failed'));
    const offline = createProtocolClient({ url: 'https://hub.example/rpc', fetch: down });
    expect((await failure(offline.getTask({ id: 't' }))).toShape()).toEqual({ word: 'network', reason: 'Network request failed', try: '' });

    const gateway: FetchLike = async () => ({ ok: false, status: 502, headers: { get: () => 'text/html' }, text: async () => '<html>Bad gateway</html>' });
    const behind = createProtocolClient({ url: 'https://hub.example/rpc', fetch: gateway });
    const error = await failure(behind.getTask({ id: 't' }));
    expect(error.word).toBe('http');
    expect(error.status).toBe(502);
  });

  it('with validate on, a result that does not fit its type is malformed, not passed on', async () => {
    const { hub, client: c } = client();
    hub.handle('GetThread', () => ({ id: 'th', kind: 'crowd', name: 'x', lastSeq: 1, closed: false }));
    const error = await failure(c.getThread({ contextId: 'th' }));
    expect(error.word).toBe('malformed');
    expect(error.reason).toMatch(/kind/);
  });
});

describe('a batch is for control methods only', () => {
  it('sends the calls in one request and gives each its own outcome, in order', async () => {
    const { hub } = client();
    let posts = 0;
    const counting = createProtocolClient({ url: 'u', fetch: (url, init) => { posts += 1; return hub.fetch(url, init); }, validate: true });
    const [members, removed, set] = await counting.batch([
      counting.prepare('member.ls', paramsOf('control.member-ls')),
      counting.prepare('thread.rm', paramsOf('control.thread-rm-refused')),
      counting.prepare('thread.set', paramsOf('control.thread-set')),
    ] as const);
    expect(posts).toBe(1);
    expect(members.ok && members.result.items).toHaveLength(2);
    expect(!removed.ok && removed.error.word).toBe('forbidden');
    expect(set.ok && set.result.items.map((t) => t.id)).toEqual(['th_eng']);
    expect(hub.calls.map((call) => call.method)).toEqual(['member.ls', 'thread.rm', 'thread.set']);
    expect(hub.calls.every((call) => !('A2A-Version' in call.headers))).toBe(true);
  });

  it('a comms method is refused before anything is sent: the hub takes no batch of them', async () => {
    const { hub, client: c } = client();
    const smuggled = { method: 'GetTask', params: { id: 'a' } };
    const error = await failure(c.batch([c.prepare('member.ls', {}), smuggled]));
    expect(error.toShape()).toEqual({ word: 'invalid', reason: 'GetTask is a comms method: only control methods (resource.verb) go in a batch', try: '' });
    expect(hub.calls).toEqual([]);
  });

  it('a hub that refuses the batch fails it as a whole, in the one shape', async () => {
    const refused = { code: -32600, message: 'Invalid request', data: errorData({ word: 'batch_refused', reason: 'Batches are not accepted.', try: 'Send one call at a time.' }) };
    const refusing: FetchLike = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ jsonrpc: '2.0', id: null, error: refused }) });
    const c = createProtocolClient({ url: 'u', fetch: refusing });
    const error = await failure(c.batch([c.prepare('member.ls', {}), c.prepare('team.ls', {})]));
    expect(error.toShape()).toEqual({ word: 'batch_refused', reason: 'Batches are not accepted.', try: 'Send one call at a time.' });
  });

  it('activates only what it is told to', async () => {
    const { hub, client: c } = client([REVISIONS_URI]);
    await c.react(paramsOf('revisions.react'));
    expect(hub.calls[0].headers['A2A-Extensions']).toBe(REVISIONS_URI);
  });
});
