import { describe, expect, it } from 'vitest';
import {
  createProtocolStore, deliveryStep, isProtocolError, textOf,
  type DeliveryState, type ListTasksResponse, type Message, type ProtocolError, type SendMessageRequest,
  type SendMessageResponse, type Task, type Thread, type ThreadEvent,
} from '../index';
import { settle } from '../mock';
import { clone, eventsOf, paramsOf, resultOf, until, valueOf } from './helpers';
import { ana, NO_TASKS, ravi, storySession } from './story';
import type { ListMessagesResult } from './types';

const ASK = 'task-ask-1:e1';

/** What the tests here prove: that the store mirrors what a hub says. They do not prove a hub: the mock answers from fixtures. */
describe('threads', () => {
  it('lists my threads with their unread counts and labels, then a thread with its participants (every page) and messages in order', async () => {
    const { session: s, store, hub, errors } = storySession();
    await s.start();
    expect(store.getState().threadOrder).toEqual(['th_ana_ravi', 'th_eng']);
    expect(store.getState().threads.th_eng).toMatchObject({ unread: 2, mentions: 1, lastReadSeq: 410 });
    expect(store.getState().threads.th_ana_ravi.unread).toBe(0);
    // A thread's labels are a typed field of the Thread object.
    expect(store.getState().threads.th_eng.thread.labels).toEqual({ scope: 'canopy', tags: ['core-3.0', 'protocol'] });
    expect(store.getState().threads.th_ana_ravi.thread.labels).toBeUndefined();

    await s.openThread('th_eng');
    expect(store.getState().threads.th_eng.members?.map((m) => [m.name, m.role, m.level, m.leftSeq])).toEqual([
      ['Ana Lima', 'owner', 'all', undefined], ['Builder', 'member', 'mentions', undefined], ['Gil Costa', 'guest', 'none', 300], ['Ravi Shah', 'member', 'all', undefined],
    ]);
    expect(hub.callsOf('ListMembers').map((c) => c.params)).toEqual([{ contextId: 'th_eng', pageSize: 50 }, { contextId: 'th_eng', pageSize: 50, pageToken: 'm_guest' }]);
    const messages = store.getState().messages.th_eng;
    expect(messages.map((m) => [m.seq, textOf(m.message), m.sender?.name, m.mine])).toEqual([[412, 'The batch is green.', 'Ana Lima', true], [413, 'Good. Ship it.', 'Ravi Shah', false]]);
    expect(messages[1].replyTo).toBe('msg-eng-412');
    expect(errors).toEqual([]);
    s.stop();
  });

  it('a message from someone else on the stream is unread and brings its thread to the top; marking read clears it', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    const fromRavi = eventsOf('stream.resume-from-cursor')[2]; // seq 413, in th_eng
    hub.push(fromRavi);
    await until(() => store.getState().threads.th_eng.unread === 3);
    expect(store.getState().threadOrder).toEqual(['th_eng', 'th_ana_ravi']);
    expect(store.getState().threads.th_eng.thread.lastSeq).toBe(413);
    hub.push(fromRavi); // the same event again changes nothing
    await settle();
    expect(store.getState().threads.th_eng.unread).toBe(3);
    expect(store.getState().messages.th_eng).toHaveLength(1);

    hub.handle('MarkRead', (params) => ({ lastReadSeq: (params as { upToSeq: number }).upToSeq, unread: 0 }));
    await s.markRead('th_eng');
    expect(hub.callsOf('MarkRead')[0].params).toEqual({ contextId: 'th_eng', upToSeq: 413 });
    expect(store.getState().threads.th_eng).toMatchObject({ unread: 0, mentions: 0, lastReadSeq: 413 });
    s.stop();
  });

  it('messages are kept in the order of their seq however they arrive', () => {
    const store = createProtocolStore(ana);
    const [m412, , m413] = eventsOf('stream.resume-from-cursor');
    const [m500] = eventsOf('stream.lagged-reader');
    for (const event of [m500, m413, m412, m413, valueOf<ThreadEvent>('thread-event.message')]) expect(store.applyEvent(event)).toBe('applied');
    expect(store.getState().messages.th_eng.map((m) => m.seq)).toEqual([412, 413, 500]);
  });
});

describe('sending', () => {
  it('a send shows queued, then delivered, then read from stream events, and the optimistic message becomes the hub\'s', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    await s.openThread('th_ana_ravi');

    const seen: DeliveryState[] = [];
    store.subscribe(() => {
      const state = store.getState().deliveries['msg-d-3']?.state;
      if (state && seen[seen.length - 1] !== state) seen.push(state);
    });

    const sending = s.send('th_ana_ravi', 'Lunch at one?', { messageId: 'msg-d-3' });
    // At once, before the hub has answered: shown last, as mine, with no place yet.
    const optimistic = store.getState().messages.th_ana_ravi[0];
    expect(optimistic).toMatchObject({ id: 'msg-d-3', status: 'sending', mine: true });
    expect(optimistic.seq).toBeUndefined();
    expect(store.getState().deliveries['msg-d-3']).toBeUndefined();

    const view = await sending;
    expect(view).toMatchObject({ status: 'sent', taskId: 'task-d-3' });
    expect(store.getState().deliveries['msg-d-3']).toMatchObject({ state: 'queued', taskId: 'task-d-3', counts: { queued: 1 } });
    // Exactly what the shared fixture says a send is.
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('direct.send'));

    hub.push(valueOf<ThreadEvent>('direct.receive')); // the hub's copy, placed
    for (const event of eventsOf('stream.delivery-trail')) hub.push(event);
    await until(() => store.getState().deliveries['msg-d-3'].state === 'read');

    expect(seen).toEqual(['queued', 'delivered', 'read']);
    const trail = store.getState().deliveries['msg-d-3'];
    expect(trail.steps).toEqual(['queued', 'delivered', 'read']);
    // A screen's words are a function over the wire's state, not another type.
    expect(trail.steps.map(deliveryStep)).toEqual(['accepted', 'handed', 'read']);
    expect(trail.receivers).toEqual([{ receiver: 'm_ravi', state: 'read', at: '2026-12-20T10:00:09Z' }]);

    // Reconciled: one message, now the hub's, in its place, and not counted as unread.
    const mine = store.getState().messages.th_ana_ravi.filter((m) => m.id === 'msg-d-3');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ seq: 3, status: 'sent', mine: true });
    expect(mine[0].sender?.id).toBe('m_ana');
    expect(mine[0].message.role).toBe('ROLE_AGENT'); // the hub's copy: role is a direction, not who wrote it
    expect(store.getState().threads.th_ana_ravi).toMatchObject({ unread: 0, thread: { lastSeq: 3 } });
    s.stop();
  });

  it('delivery states that arrive late or twice never move a trail backwards', () => {
    const store = createProtocolStore(ana);
    const [queued, delivered, read] = eventsOf('stream.delivery-trail');
    // The states arrive before the message that ties the task to it, and out of order.
    for (const event of [read, delivered, valueOf<ThreadEvent>('direct.receive'), queued, delivered]) store.applyEvent(event);
    expect(store.getState().deliveries['msg-d-3']).toMatchObject({ state: 'read', steps: ['read'] });
  });

  it('an interrupt to a person is refused whole: the message is marked with the hub\'s word and sentence, and no delivery exists', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    const error = await s.send('th_ana_ravi', 'Look at this now.', { messageId: 'msg-int-2', mode: 'interrupt' }).catch((e: unknown) => e);
    expect(isProtocolError(error)).toBe(true);
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('interrupt.rejected-person'));
    const shape = { word: 'interrupt_unavailable', reason: 'Ravi Shah is a person and takes no interrupt.', try: 'Send it without mode interrupt.' };
    expect((error as ProtocolError).toShape()).toEqual(shape);
    expect((error as ProtocolError).code).toBe(-32004);
    expect(store.messageById('msg-int-2')).toMatchObject({ status: 'failed', error: shape });
    // No message, task or delivery was made, so there is no trail to draw.
    expect(store.getState().deliveries['msg-int-2']).toBeUndefined();
    s.stop();
  });

  it('an interrupt to an agent and a person is refused whole too; one to an agent alone goes in at once', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    const mixed = paramsOf<SendMessageRequest>('interrupt.rejected-mixed');
    const error = await s.send('th_eng', 'Look at this now.', { messageId: 'msg-int-3', mode: 'interrupt', to: [{ kind: 'member', id: 'm_builder' }, { kind: 'member', id: 'm_ravi' }] }).catch((e: unknown) => e);
    expect(hub.callsOf('SendMessage')[0].params).toEqual(mixed);
    expect((error as ProtocolError).word).toBe('interrupt_unavailable');
    expect(store.getState().deliveries['msg-int-3']).toBeUndefined();

    await s.send('th_ana_builder', 'Stop: the migration is wrong.', { messageId: 'msg-int-1', kind: 'work', mode: 'interrupt', notify: 'silent' });
    expect(hub.callsOf('SendMessage')[1].params).toEqual(paramsOf('interrupt.accepted'));
    expect(store.getState().deliveries['msg-int-1']).toMatchObject({ state: 'delivered', counts: { delivered: 1 } });
    store.applyEvent(valueOf<ThreadEvent>('interrupt.accepted-event'));
    const trail = store.getState().deliveries['msg-int-1'];
    expect(trail.receivers).toEqual([{ receiver: 'm_builder', state: 'interrupted', at: '2026-12-20T10:00:00Z' }]);
    expect(deliveryStep(trail.state)).toBe('handed');
    s.stop();
  });

  it('a rolled back send leaves the message marked failed and nothing else; sending it again with the same id replaces it', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    await expect(s.send('th_eng', 'This one is lost.', { messageId: 'msg-eng-450' })).rejects.toMatchObject({ word: 'send_failed', reason: 'The message was not stored.', try: 'Send it again with the same messageId.', code: -32603 });
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('send.rolled-back'));
    expect(store.getState().messages.th_eng.map((m) => [m.id, m.status])).toEqual([['msg-eng-450', 'failed']]);
    expect(store.getState().deliveries['msg-eng-450']).toBeUndefined();
    // Nothing of it is on the hub.
    expect(resultOf<ListMessagesResult>('send.rolled-back-nothing-left').messages).toEqual([]);

    hub.handle('SendMessage', (): SendMessageResponse => ({ task: { id: 'task-eng-450', contextId: 'th_eng', status: { state: 'TASK_STATE_SUBMITTED' } } }));
    await s.send('th_eng', 'This one is lost.', { messageId: 'msg-eng-450' });
    expect(store.getState().messages.th_eng.map((m) => [m.id, m.status, m.error])).toEqual([['msg-eng-450', 'sent', undefined]]);
    expect(store.getState().deliveries['msg-eng-450'].state).toBe('queued');
    s.stop();
  });

  it('a send that failed here but reached the hub becomes the hub\'s message when its copy arrives, with nothing left marked failed', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    hub.handle('SendMessage', () => { throw new TypeError('Network request failed'); });
    await expect(s.send('th_ana_ravi', 'Lunch at one?', { messageId: 'msg-d-3' })).rejects.toMatchObject({ word: 'network' });
    expect(store.messageById('msg-d-3')).toMatchObject({ status: 'failed', error: { word: 'network', reason: 'Network request failed', try: '' } });
    hub.push(valueOf<ThreadEvent>('direct.receive'));
    for (const event of eventsOf('stream.delivery-trail')) hub.push(event);
    await until(() => store.getState().deliveries['msg-d-3']?.state === 'read');
    const view = store.messageById('msg-d-3');
    expect(view).toMatchObject({ status: 'sent', seq: 3, mine: true });
    expect(view?.error).toBeUndefined();
    expect(store.getState().deliveries['msg-d-3'].steps).toEqual(['queued', 'delivered', 'read']);
    s.stop();
  });

  it('a reply inside a task does not take the task from the message that was sent: its delivery trail stays the sent message\'s', () => {
    const store = createProtocolStore(ana);
    const sent = clone(valueOf<ThreadEvent>('outside-agent.reply-rewritten'));
    const reply = valueOf<ThreadEvent>('outside-agent.reply-rewritten'); // msg-eng-431, in task-eng-430
    // The message that was sent, msg-eng-430, in its own task.
    const message = sent.a2a?.message as Message;
    message.messageId = 'msg-eng-430';
    (message.metadata as Record<string, unknown>)['https://distri.dev/a2a/extensions/thread/v1'] = { seq: 430 };
    store.applyEvent({ ...sent, cursor: 'c_000000000430', seq: 430 });
    store.applyEvent(reply);
    const read: ThreadEvent = { cursor: 'c_000000000432', contextId: 'th_eng', at: '2026-12-20T10:00:03Z', a2a: { statusUpdate: { taskId: 'task-eng-430', contextId: 'th_eng', status: { state: 'TASK_STATE_COMPLETED' }, metadata: { 'https://distri.dev/a2a/extensions/delivery/v1': { receiver: 'm_translator', state: 'read', at: '2026-12-20T10:00:03Z' } } } } };
    store.applyEvent(read);
    expect(Object.keys(store.getState().deliveries)).toEqual(['msg-eng-430']);
  });

  it('a channel send is one task with the hub\'s count over 40 receivers, listed on demand; the sender has no row', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    await s.send('th_eng', 'The batch is green.', { messageId: 'msg-eng-412' });
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('channel.send-40'));
    expect(store.getState().deliveries['msg-eng-412']).toMatchObject({ state: 'queued', taskId: 'task-eng-412', counts: { queued: 40 }, receivers: [] });
    await s.loadDeliveries('msg-eng-412');
    const trail = store.getState().deliveries['msg-eng-412'];
    expect(trail.receivers).toHaveLength(40);
    expect(trail.receivers.some((r) => r.receiver === 'm_ana')).toBe(false);
    expect(trail.state).toBe('queued'); // five receivers are still queued
    expect(trail.receivers.filter((r) => r.state === 'read')).toHaveLength(25);
    expect(trail.reason).toBe('RECEIVER_GONE'); // why the one rejected was
    s.stop();
  });

  it('puts each option under its extension, and nothing the hub owns', async () => {
    const { hub, session: s } = storySession();
    hub.handle('SendMessage', (): SendMessageResponse => ({ task: { id: 't', contextId: 'th_eng', status: { state: 'TASK_STATE_SUBMITTED' } } }));
    await s.send('th_eng', '@Ravi look', { messageId: 'm1', replyTo: 'msg-eng-412', to: [{ kind: 'member', id: 'm_ravi' }], mentions: [{ id: 'm_ravi', part: 0, start: 0, end: 5 }], kind: 'work', mode: 'interrupt', notify: 'silent' });
    const sent = hub.callsOf('SendMessage')[0].params as SendMessageRequest;
    expect(sent.message.metadata).toEqual({
      'https://distri.dev/a2a/extensions/thread/v1': { replyTo: 'msg-eng-412' },
      'https://distri.dev/a2a/extensions/addressing/v1': { to: [{ kind: 'member', id: 'm_ravi' }], mentions: [{ id: 'm_ravi', part: 0, start: 0, end: 5 }], kind: 'work' },
    });
    expect(sent.message.extensions).toEqual(['https://distri.dev/a2a/extensions/thread/v1', 'https://distri.dev/a2a/extensions/addressing/v1']);
    expect(sent.metadata).toEqual({ 'https://distri.dev/a2a/extensions/delivery/v1': { mode: 'interrupt', notify: 'silent' } });
    expect(sent.message.role).toBe('ROLE_USER');
    expect(sent.message.taskId).toBeUndefined();
    expect(sent.configuration).toBeUndefined();
    s.stop();
  });
});

describe('a plain message', () => {
  it('with no extension still parses and is shown, placed by the event that carried it', () => {
    const plain = valueOf<Message>('ext-sender.absent'); // the message as a client that activated nothing reads it
    expect(plain.metadata).toBeUndefined();
    const store = createProtocolStore(ana);
    store.applyEvent({ cursor: 'p1', contextId: 'th_eng', seq: 412, at: '2026-12-20T10:00:00Z', a2a: { message: plain } });
    const [view] = store.getState().messages.th_eng;
    expect(view).toMatchObject({ id: 'msg-eng-412', seq: 412, mine: false, kind: 'note', status: 'sent', rev: 0, deleted: false, reactions: [], pinned: false });
    expect(view.sender).toBeUndefined();
    expect(textOf(view.message)).toBe('The batch is green.');
  });

  it('a page of them is drawn from roles alone', () => {
    const store = createProtocolStore(ana);
    store.addMessages('th_eng', [valueOf<Message>('ext-sender.absent'), valueOf<Message>('ext-thread.absent')]);
    expect(store.getState().messages.th_eng.map((m) => [textOf(m.message), m.seq, m.sender])).toEqual([['The batch is green.', undefined, undefined], ['Good. Ship it.', undefined, undefined]]);
  });
});

describe('edits, deletes, reactions', () => {
  const [created, edited, deleted] = eventsOf('stream.edit-delete');

  function settleIn(order: ThreadEvent[]) {
    const store = createProtocolStore(ana);
    for (const event of order) expect(store.applyEvent(event)).toBe('applied');
    return store.getState().messages.th_ops;
  }

  it('an edit and a delete arriving out of order settle correctly: every order ends the same', () => {
    const orders = [
      [created, edited, deleted], [created, deleted, edited], [edited, created, deleted],
      [edited, deleted, created], [deleted, created, edited], [deleted, edited, created],
    ];
    const results = orders.map(settleIn);
    for (const result of results) {
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ id: 'msg-ops-1', seq: 1, deleted: true, rev: 3 });
      expect(result[0].message.parts).toEqual([]); // a tombstone: place and sender kept, content gone
      expect(result[0].sender?.id).toBe('m_ravi');
      expect(result[0].editedAt).toBeUndefined();
    }
    for (const result of results) expect(result).toEqual(results[0]);
  });

  it('an edit shows the message as it now is; an older edit that arrives later does not undo it', () => {
    const edit = (cursor: string, text: string, rev: number, editedAt: string): ThreadEvent => {
      const event = clone(edited);
      const message = event.change?.message;
      if (!message?.metadata) throw new Error('the edit fixture carries its message');
      message.parts = [{ text }];
      message.metadata['https://distri.dev/a2a/extensions/revisions/v1'] = { rev, editedAt };
      return { ...event, cursor };
    };
    const older = edit('x2b', 'fisrt', 2, '2026-12-20T10:00:02Z');
    const newer = edit('x2c', 'first!', 3, '2026-12-20T10:00:05Z');
    for (const order of [[created, older, newer], [created, newer, older], [newer, older, created]]) {
      const [view] = settleIn(order);
      expect(textOf(view.message)).toBe('first!');
      expect(view).toMatchObject({ seq: 1, rev: 3, editedAt: '2026-12-20T10:00:05Z', deleted: false });
    }
  });

  it('reactions and pins follow the revisions the hub sends, and the higher rev stays whatever arrives after it', () => {
    const store = createProtocolStore(ana);
    store.applyEvent(valueOf<ThreadEvent>('thread-event.message')); // msg-eng-412, no revisions yet
    const reaction = valueOf<ThreadEvent>('thread-event.change-reaction'); // rev 2
    const pin = valueOf<ThreadEvent>('thread-event.change-pin'); // rev 3
    store.applyEvent(pin);
    expect(store.messageById('msg-eng-412')).toMatchObject({ rev: 3, pinned: true, reactions: [{ emoji: '👍', count: 1, mine: false }] });
    store.applyEvent(reaction); // rev 2, late: it changes nothing
    expect(store.messageById('msg-eng-412')).toMatchObject({ rev: 3, pinned: true });
  });

  it('typing is shown for a while, and ends when that member\'s message arrives', () => {
    const store = createProtocolStore(ana);
    store.setThreads([valueOf<Thread>('thread.channel')]);
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-typing'));
    expect(store.getState().threads.th_eng.typing).toEqual([{ memberId: 'm_ravi', at: '2026-12-20T10:00:03Z' }]);
    store.applyEvent(eventsOf('stream.resume-from-cursor')[2]); // from Ravi
    expect(store.getState().threads.th_eng.typing).toEqual([]);
  });
});

describe('asks', () => {
  const listOpen = resultOf<ListTasksResponse>('ask.list-open');
  const onlyOpen: ListTasksResponse = { ...listOpen, tasks: listOpen.tasks.filter((task) => task.id === 'task-ask-1'), totalSize: 1 };

  function withAsks(me = ana, tasks: ListTasksResponse = listOpen) {
    const made = storySession(me);
    let answer = tasks;
    made.hub.handle('ListTasks', (params) => ((params as { contextId?: string }).contextId === 'th_eng' ? answer : NO_TASKS));
    return { ...made, setTasks: (next: ListTasksResponse) => { answer = next; } };
  }

  it('are read on start from ListTasks, with the hub\'s word on whether each is mine', async () => {
    const { session: s, store, hub } = withAsks();
    await s.start();
    // One call per thread that is not closed, on a cold start: nothing waits for a stream event.
    expect(hub.callsOf('ListTasks').map((c) => c.params)).toEqual([{ contextId: 'th_ana_ravi', pageSize: 50 }, { contextId: 'th_eng', pageSize: 50 }]);
    expect(store.getState().openAsks.map((a) => a.key)).toEqual([ASK]);
    expect(store.getState().asks[ASK]).toMatchObject({
      open: true, mine: true, blocking: true, state: 'ELICITATION_STATE_BLOCKED', taskId: 'task-ask-1', contextId: 'th_eng',
      prompt: 'Ship 0.12.0 to production?', choices: ['Ship', 'Hold'], peopleOnly: true, mayAnswer: [{ kind: 'team', id: 'team_release' }], expiresAt: '2026-12-20T12:00:00Z',
    });
    // The one resolved while I was away is closed, and the hub says who answered.
    expect(store.getState().asks['task-ask-0:e0']).toMatchObject({ open: false, mine: false, answeredByMe: true, resolvedBy: 'msg-answer-0', outcome: { outcome: 'accept', by: 'm_ana', choice: 'Ship' } });
    s.stop();
  });

  it('whether I may answer is the hub\'s word alone: the same ask is not mine when the hub says so, whoever I am', async () => {
    const notMine = clone(onlyOpen);
    const meta = notMine.tasks[0].metadata?.['https://github.com/a2aproject/experimental-ext-elicitation/tree/main/v1'] as { elicitations: { metadata: Record<string, { mine: boolean }> }[] };
    meta.elicitations[0].metadata['https://distri.dev/a2a/extensions/ask/v1'].mine = false;
    const { session: s, store } = withAsks(ana, notMine);
    await s.start();
    expect(store.getState().openAsks).toEqual([]);
    expect(store.getState().asks[ASK]).toMatchObject({ open: true, mine: false });
    s.stop();
  });

  it('an ask answered by someone else closes for me', async () => {
    const { session: s, store } = withAsks(ravi, onlyOpen);
    await s.start();
    expect(store.getState().openAsks.map((a) => a.key)).toEqual([ASK]);

    store.applyEvent(valueOf<ThreadEvent>('ask.closed-event'));
    expect(store.getState().openAsks).toEqual([]);
    expect(store.getState().asks[ASK]).toMatchObject({ open: false, answeredByMe: false, resolvedBy: 'msg-answer-1', outcome: { outcome: 'accept', by: 'm_ana', choice: 'Ship', at: '2026-12-20T10:00:02Z' } });

    store.applyEvent(valueOf<ThreadEvent>('ask.open-event')); // a late copy of the open ask does not reopen it
    expect(store.getState().openAsks).toEqual([]);
    s.stop();
  });

  it('an ask resolved while I lagged closes for me: the resync reads the asks again', async () => {
    const { hub, session: s, store, setTasks, lagged } = withAsks(ravi, onlyOpen);
    await s.start();
    expect(store.getState().openAsks).toHaveLength(1);
    // While this reader is away Ana answers. No event of it reaches the reader.
    setTasks({ ...onlyOpen, tasks: [resultOf<SendMessageResponse>('ask.answered-once').task as Task] });
    hub.push(valueOf<ThreadEvent>('thread-event.lagged'));
    await until(() => lagged.length === 1 && store.getState().openAsks.length === 0 && !store.getState().stream.lagged);
    expect(store.getState().asks[ASK]).toMatchObject({ open: false, answeredByMe: false, resolvedBy: 'msg-answer-1' });
    s.stop();
  });

  it('an ask the hub no longer lists after a reset is dropped, not left open for ever', async () => {
    const { hub, session: s, store, setTasks } = withAsks(ravi, onlyOpen);
    await s.start();
    setTasks(NO_TASKS);
    hub.push(valueOf<ThreadEvent>('thread-event.reset'));
    await until(() => store.getState().openAsks.length === 0 && !store.getState().stream.stale);
    expect(store.getState().asks[ASK]).toBeUndefined();
    s.stop();
  });

  it('an ask the stream brings does not say whether it is mine, so the session reads the thread\'s tasks to learn', async () => {
    const { hub, session: s, store, setTasks } = withAsks(ana, NO_TASKS);
    await s.start();
    expect(store.getState().asks).toEqual({});
    setTasks(onlyOpen);
    const before = hub.callsOf('ListTasks').length;
    hub.push(valueOf<ThreadEvent>('ask.open-event'));
    await until(() => store.getState().openAsks.length === 1);
    expect(hub.callsOf('ListTasks').slice(before).map((c) => c.params)).toEqual([{ contextId: 'th_eng', pageSize: 50 }]);
    expect(store.getState().asks[ASK]).toMatchObject({ mine: true, open: true });
    s.stop();
  });

  it('answering is a message in the ask\'s task that replies to the asking message; a second answer is refused with the hub\'s word', async () => {
    const { hub, session: s, store } = withAsks(ana, onlyOpen);
    await s.start();
    store.applyEvent(valueOf<ThreadEvent>('ask.raised-event')); // the message that asked: its id and its task
    expect(store.getState().asks[ASK].messageId).toBe('msg-ask-1');

    const view = await s.answer(ASK, { text: 'Ship' }, { messageId: 'msg-answer-1' });
    // taskId, replyTo and elicitationIds, exactly as the shared fixture has the reply.
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('ask.answered-once'));
    // It made no task: the answer is the ask's task, resolved.
    expect(view).toMatchObject({ status: 'sent', taskId: 'task-ask-1' });
    expect(store.getState().asks[ASK]).toMatchObject({ open: false, answeredByMe: true, resolvedBy: 'msg-answer-1' });
    expect(store.getState().openAsks).toEqual([]);
    expect(store.getState().deliveries['msg-answer-1']).toBeUndefined();

    const error = await s.answer(ASK, { text: 'Ship' }, { messageId: 'msg-answer-2' }).catch((e: unknown) => e);
    expect(hub.callsOf('SendMessage')[1].params).toEqual(paramsOf('ask.closed-for-rest'));
    expect((error as ProtocolError).toShape()).toEqual({ word: 'ask_closed', reason: 'This ask was already answered by Ana Lima.', try: 'Read the thread for the answer.' });
    expect((error as ProtocolError).code).toBe(-32602);
    s.stop();
  });

  it('a hub that cannot list tasks does not stop the threads from loading: the failure is told, the asks stay empty', async () => {
    const { hub, session: s, store, errors } = storySession();
    hub.handle('ListTasks', () => { throw { code: -32601, message: 'Method not found' }; });
    await s.start();
    await s.openThread('th_eng');
    expect(store.getState().threadOrder).toEqual(['th_ana_ravi', 'th_eng']);
    expect(store.getState().messages.th_eng).toHaveLength(2);
    expect(store.getState().asks).toEqual({});
    expect((errors as ProtocolError[]).map((e) => [e.word, e.method])).toEqual([['unknown_method', 'ListTasks'], ['unknown_method', 'ListTasks'], ['unknown_method', 'ListTasks']]);
    s.stop();
  });

  it('raising an ask is a message of kind ask with ask/v1 on it; the hub\'s elicitation is tied to the message that asked', async () => {
    const { hub, session: s, store } = withAsks(ana, NO_TASKS);
    await s.start();
    await s.send('th_eng', 'Ship 0.12.0 to production? Reply Ship or Hold.', {
      messageId: 'msg-ask-1',
      ask: { prompt: 'Ship 0.12.0 to production?', choices: ['Ship', 'Hold'], mayAnswer: [{ kind: 'team', id: 'team_release' }], peopleOnly: true, expiresAt: '2026-12-20T12:00:00Z', blocking: true },
    });
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('ask.raise'));
    expect(store.getState().asks[ASK]).toMatchObject({ open: true, blocking: true, messageId: 'msg-ask-1', taskId: 'task-ask-1', prompt: 'Ship 0.12.0 to production?' });
    s.stop();
  });
});

describe('a reader that lagged', () => {
  it('is told, subscribes again, and reads again what it held, so nothing missed stays missed', async () => {
    const { hub, session: s, store, lagged, errors } = storySession();
    await s.start();
    await s.openThread('th_eng');
    expect(store.getState().stream.status).toBe('open');

    // The hub sends what it still held for this reader, then says it lagged. One more message was sent meanwhile and never reaches the stream.
    const [held, notice] = eventsOf('stream.lagged-reader');
    const missed = clone(held.a2a?.message as Message);
    missed.messageId = 'msg-eng-501';
    missed.parts = [{ text: 'Batch 15 is green.' }];
    (missed.metadata as Record<string, { seq?: number }>)['https://distri.dev/a2a/extensions/thread/v1'].seq = 501;
    const page = resultOf<ListMessagesResult>('thread.list-messages');
    hub.handle('ListMessages', (): ListMessagesResult => ({ messages: [...page.messages, held.a2a?.message as Message, missed], nextPageToken: '' }));
    const tasksBefore = hub.callsOf('ListTasks').length;
    hub.push(held);
    hub.push(notice);

    await until(() => lagged.length === 1 && store.getState().messages.th_eng.length === 4 && !store.getState().stream.lagged);
    expect(hub.callsOf('SubscribeToThread')).toHaveLength(2);
    // From the cursor it was given with `lagged`, which is after the newest event there was: the gap is read, and nothing falls between the two.
    expect(hub.callsOf('SubscribeToThread')[1].params).toEqual({ cursor: notice.cursor });
    expect(hub.callsOf('ListMessages').map((c) => c.params)).toContainEqual({ contextId: 'th_eng', afterSeq: 411, pageSize: 50 });
    expect(hub.callsOf('ListTasks').length).toBeGreaterThan(tasksBefore); // the asks are read again too
    expect(store.getState().messages.th_eng.map((m) => [m.seq, textOf(m.message)])).toEqual([[412, 'The batch is green.'], [413, 'Good. Ship it.'], [500, 'Batch 14 is green.'], [501, 'Batch 15 is green.']]);
    await until(() => store.getState().stream.status === 'open');
    expect(errors).toEqual([]);
    s.stop();
  });

  it('reads again who is in an opened thread and how far what I sent has got', async () => {
    const { hub, session: s, store, errors } = storySession();
    await s.start();
    await s.openThread('th_ana_ravi');
    await s.send('th_ana_ravi', 'Lunch at one?', { messageId: 'msg-d-3' });
    expect(store.getState().deliveries['msg-d-3'].state).toBe('queued');
    // Meanwhile Ravi read it and Cai left; the events never reached this reader.
    hub.handle('ListDeliveries', () => ({ deliveries: [{ receiver: 'm_ravi', state: 'read', at: '2026-12-20T10:00:09Z' }], nextPageToken: '' }));
    const left = { id: 'm_cai', kind: 'person', name: 'Cai', role: 'guest', level: 'all', joinedSeq: 0, leftSeq: 2 };
    hub.handle('ListMembers', () => ({ members: [left], nextPageToken: '' }));
    const pages = hub.callsOf('ListDeliveries').length;
    hub.push(valueOf<ThreadEvent>('thread-event.lagged'));
    await until(() => store.getState().deliveries['msg-d-3'].state === 'read' && !store.getState().stream.lagged);
    expect(store.getState().threads.th_ana_ravi.members).toEqual([left]);
    expect(hub.callsOf('ListDeliveries').slice(pages).map((c) => c.params)).toEqual([{ messageId: 'msg-d-3', pageSize: 50 }]);
    // What is over is not asked for again.
    await s.resync();
    expect(hub.callsOf('ListDeliveries')).toHaveLength(pages + 1);
    expect(errors).toEqual([]);
    s.stop();
  });

  it.each(['ListThreads', 'GetReadState', 'ListTasks', 'ListMembers', 'ListMessages', 'ListDeliveries'])('a read that failed is tried again until it goes well: %s', async (method) => {
    const { hub, session: s, store, errors } = storySession();
    await s.start();
    await s.openThread('th_ana_ravi');
    await s.send('th_ana_ravi', 'Lunch at one?', { messageId: 'msg-d-3' });
    const well: Record<string, unknown> = {
      ListThreads: { threads: [valueOf<Thread>('thread.direct')], nextPageToken: '' }, GetReadState: { states: [] }, ListTasks: NO_TASKS,
      ListMembers: { members: [], nextPageToken: '' }, ListMessages: { messages: [], nextPageToken: '' }, ListDeliveries: { deliveries: [], nextPageToken: '' },
    };
    let left = 2;
    let answered = 0;
    hub.handle(method, () => {
      if (left > 0) { left -= 1; throw { code: -32603, message: 'Internal error' }; }
      answered += 1;
      return well[method];
    });
    hub.push(valueOf<ThreadEvent>('thread-event.lagged'));
    expect(store.getState().stream.lagged).toBe(true); // and says so until all of it is read
    await until(() => !store.getState().stream.lagged);
    expect(left).toBe(0);
    expect(answered).toBeGreaterThan(0); // not only asked until it stopped failing: it was read
    expect((errors as ProtocolError[]).map((e) => e.code)).toEqual([-32603, -32603]);
    s.stop();
  });

  it('what the hub refuses is not asked again, and a session that stopped tries nothing more', async () => {
    const { hub, session: s, store, errors } = storySession();
    await s.start();
    await s.openThread('th_eng');
    hub.handle('ListMembers', () => { throw { code: -32602, message: 'Invalid params' }; });
    const before = hub.callsOf('ListMembers').length;
    hub.push(valueOf<ThreadEvent>('thread-event.lagged'));
    await until(() => !store.getState().stream.lagged);
    expect(hub.callsOf('ListMembers')).toHaveLength(before + 1);
    expect(errors).toHaveLength(1);

    hub.handle('ListThreads', () => { s.stop(); throw { code: -32603, message: 'Internal error' }; });
    const asked = hub.callsOf('ListThreads').length;
    hub.push(valueOf<ThreadEvent>('thread-event.reset'));
    await until(() => hub.callsOf('ListThreads').length === asked + 1);
    await settle(200);
    expect(hub.callsOf('ListThreads')).toHaveLength(asked + 1);
  });

  it('reads a page of messages on by its pageToken, which continues the same query', async () => {
    const { hub, session: s, store } = storySession();
    await s.start();
    await s.openThread('th_eng');
    const page = resultOf<ListMessagesResult>('thread.list-messages');
    const [held] = eventsOf('stream.lagged-reader');
    hub.handle('ListMessages', (params): ListMessagesResult => {
      const { pageToken } = params as { pageToken?: string };
      return pageToken === undefined ? { messages: page.messages, nextPageToken: 'p_2' } : { messages: [held.a2a?.message as Message], nextPageToken: '' };
    });
    const before = hub.callsOf('ListMessages').length;
    await s.resync();
    expect(hub.callsOf('ListMessages').slice(before).map((c) => c.params)).toEqual([
      { contextId: 'th_eng', afterSeq: 411, pageSize: 50 },
      { contextId: 'th_eng', pageSize: 50, pageToken: 'p_2' },
    ]);
    expect(store.getState().messages.th_eng.map((m) => m.seq)).toEqual([412, 413, 500]);
    s.stop();
  });
});
