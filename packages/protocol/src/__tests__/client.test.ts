import { describe, expect, it } from 'vitest';
import {
  ALL_EXTENSIONS, createProtocolClient, DELIVERY_URI, deliveryTask, isProtocolError, ProtocolError, REVISIONS_URI,
  type FetchLike,
} from '../index';
import { createMockHub } from '../mock';
import { fixture, loadFixtures } from './helpers';

const fixtures = loadFixtures();
const params = (name: string) => (fixture(name).request as { params: any }).params;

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
    const response = await c.sendMessage(params('send.direct-people'));
    expect(response.task?.id).toBe('task_ab_1');
    expect(deliveryTask.read(response.task)?.counts.queued).toBe(1);
    const call = hub.calls[0];
    expect(call.method).toBe('SendMessage');
    expect(call.headers['A2A-Version']).toBe('1.0');
    expect(call.headers['A2A-Extensions'].split(', ')).toEqual([...ALL_EXTENSIONS]);
    expect(call.headers.Authorization).toBe('Bearer t');
    expect(c.activatedExtensions()).toEqual([...ALL_EXTENSIONS]);
  });

  it('a plain client sends no A2A-Extensions header and gets an ordinary task', async () => {
    const { hub, client: c } = client([]);
    const response = await c.sendMessage(params('send.plain-client'));
    expect(response.task?.status.state).toBe('TASK_STATE_COMPLETED');
    expect(response.task?.metadata).toBeUndefined();
    expect('A2A-Extensions' in hub.calls[0].headers).toBe(false);
  });

  it('the same request answers by what was activated', async () => {
    const full = await client().client.listMessages(params('list-messages.activated'));
    const bare = await client([]).client.listMessages(params('list-messages.plain'));
    expect(full.messages.map((m) => Object.keys(m.metadata ?? {}).length)).toEqual([3, 3]);
    expect(bare.messages.map((m) => m.metadata)).toEqual([undefined, undefined]);
  });

  it('the server may activate fewer than were asked, and says which', async () => {
    const { hub, client: c } = client();
    hub.activates = () => [DELIVERY_URI];
    await c.getReadState(params('get-read-state.two'));
    expect(c.activatedExtensions()).toEqual([DELIVERY_URI]);
  });

  it('every typed method reaches its method name with its params', async () => {
    const { hub, client: c } = client();
    await c.listThreads(params('list-threads.mine'));
    await c.getThread(params('get-thread.channel'));
    await c.listMembers(params('list-members.direct'));
    await c.addMember(params('add-member.ok'));
    await c.removeMember(params('remove-member.ok'));
    await c.leaveThread(params('leave-thread.ok'));
    await c.setTyping(params('set-typing.ok'));
    await c.listDeliveries(params('list-deliveries.channel-40'));
    await c.markRead(params('mark-read.channel'));
    await c.getReadState(params('get-read-state.two'));
    await c.editMessage(params('edit-message.ok'));
    await c.deleteMessage(params('delete-message.ok'));
    await c.react(params('react.add'));
    await c.pin(params('pin.add'));
    await c.getTask(params('get-task.sent'));
    await c.listTasks(params('list-tasks.context'));
    await c.cancelTask(params('cancel-task.ok'));
    expect(hub.calls.map((call) => call.method)).toEqual([
      'ListThreads', 'GetThread', 'ListMembers', 'AddMember', 'RemoveMember', 'LeaveThread', 'SetTyping', 'ListDeliveries',
      'MarkRead', 'GetReadState', 'EditMessage', 'DeleteMessage', 'React', 'Pin', 'GetTask', 'ListTasks', 'CancelTask',
    ]);
  });

  it('a control method is resource.verb and carries no A2A header', async () => {
    const { hub, client: c } = client();
    const listed = await c.call('member.ls', { pageSize: 2 });
    expect(listed.members).toHaveLength(2);
    const changed = await c.call<{ changed: string[] }>('thread.set', { ids: ['th_channel'], title: 'launch week' });
    expect(changed.changed).toEqual(['th_channel']);
    for (const call of hub.calls) {
      expect('A2A-Extensions' in call.headers).toBe(false);
      expect('A2A-Version' in call.headers).toBe(false);
    }
  });
});

describe('errors are the one shape', () => {
  it('an interrupt to a person surfaces the rejection reason', async () => {
    const error = await failure(client().client.sendMessage(params('send.interrupt-rejected-person')));
    expect(error.toShape()).toEqual({ word: 'unsupported', reason: 'INTERRUPT_UNAVAILABLE', try: 'send it for the next turn' });
    expect(error.code).toBe(-32004);
    expect(error.method).toBe('SendMessage');
    expect(error.message).toBe('Ben Okafor does not take interrupts');
  });

  it('reads the reason from ErrorInfo, from the bare shape, and from a bare A2A error', async () => {
    const c = client().client;
    expect((await failure(c.sendMessage(params('send.not-a-member')))).toShape()).toEqual({ word: 'invalid', reason: 'NOT_A_MEMBER' });
    expect((await failure(c.editMessage(params('edit-message.stale-rev')))).reason).toBe('STALE_REV');
    expect((await failure(c.sendMessage(params('send.rolled-back')))).toShape()).toEqual({ word: 'internal', reason: 'the send was rolled back; nothing was stored', try: 'send it again' });
    expect((await failure(c.call('thread.rm', { ids: ['th_channel'] }))).toShape()).toEqual({ word: 'forbidden', reason: 'only an owner may remove a thread', try: 'ask Asha' });
    expect((await failure(c.getTask({ id: 'task_nope' }))).toShape()).toEqual({ word: 'not_found', reason: 'Task not found' });
  });

  it('a failure that never reached the hub takes the same shape', async () => {
    const down: FetchLike = () => Promise.reject(new TypeError('Network request failed'));
    const offline = createProtocolClient({ url: 'https://hub.example/rpc', fetch: down });
    expect((await failure(offline.getTask({ id: 't' }))).toShape()).toEqual({ word: 'network', reason: 'Network request failed' });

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

describe('a batch', () => {
  it('sends the calls in one request and gives each its own outcome, in order', async () => {
    const { hub, client: c } = client();
    let posts = 0;
    const counting = createProtocolClient({ url: 'u', fetch: (url, init) => { posts += 1; return hub.fetch(url, init); }, validate: true });
    const [thread, task, edit] = await counting.batch([
      counting.prepare('GetThread', params('get-thread.channel')),
      counting.prepare('GetTask', { id: 'task_nope' }),
      counting.prepare('EditMessage', params('edit-message.stale-rev')),
    ] as const);
    expect(posts).toBe(1);
    expect(thread.ok && thread.result.name).toBe('launch');
    expect(!task.ok && task.error.word).toBe('not_found');
    expect(!edit.ok && edit.error.reason).toBe('STALE_REV');
    expect(hub.calls.map((call) => call.method)).toEqual(['GetThread', 'GetTask', 'EditMessage']);
    expect(c).toBeDefined();
  });

  it('a hub that refuses batches fails the batch as a whole, in the one shape', async () => {
    const refusing: FetchLike = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not accepted', data: { word: 'invalid', reason: 'BATCH_REFUSED', try: 'send one call at a time' } } }) });
    const c = createProtocolClient({ url: 'u', fetch: refusing });
    const error = await failure(c.batch([c.prepare('GetTask', { id: 'a' }), c.prepare('GetTask', { id: 'b' })]));
    expect(error.toShape()).toEqual({ word: 'invalid', reason: 'BATCH_REFUSED', try: 'send one call at a time' });
  });

  it('activates only what it is told to', async () => {
    const { hub, client: c } = client([REVISIONS_URI]);
    await c.react(params('react.add'));
    expect(hub.calls[0].headers['A2A-Extensions']).toBe(REVISIONS_URI);
  });
});
