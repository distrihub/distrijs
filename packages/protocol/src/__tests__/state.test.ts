import { describe, expect, it } from 'vitest';
import {
  createProtocolClient, createProtocolSession, createProtocolStore, isProtocolError, messageSchema, parse, textOf,
  type DeliveryState, type Me, type Message, type ThreadEvent,
} from '../index';
import { createMockHub, settle } from '../mock';
import { eventsOf, fixture, instantTimers, loadFixtures, until } from './helpers';

const fixtures = loadFixtures();
const asha: Me = { id: 'm_asha', kind: 'person', teams: ['team_release'] };

function session(me: Me = asha) {
  const hub = createMockHub(fixtures);
  const client = createProtocolClient({ url: 'https://hub.example/rpc', fetch: hub.fetch, stream: hub.stream, timers: instantTimers(), validate: true });
  const lagged: ThreadEvent[] = [];
  const errors: unknown[] = [];
  const s = createProtocolSession({ client, me, onLagged: (e) => lagged.push(e), onError: (e) => errors.push(e) });
  return { hub, session: s, store: s.store, lagged, errors };
}

describe('threads', () => {
  it('lists my threads with their unread counts, then a thread with its participants and messages in order', async () => {
    const { session: s, store, errors } = session();
    await s.start();
    expect(store.getState().threadOrder).toEqual(['th_ab', 'th_channel']);
    expect(store.getState().threads.th_channel).toMatchObject({ unread: 2, mentions: 1, lastReadSeq: 5 });
    expect(store.getState().threads.th_ab.unread).toBe(0);

    await s.openThread('th_ab');
    expect(store.getState().threads.th_ab.members?.map((m) => [m.name, m.role])).toEqual([['Asha Rao', 'owner'], ['Ben Okafor', 'member']]);
    const messages = store.getState().messages.th_ab;
    expect(messages.map((m) => [m.seq, textOf(m.message), m.sender?.name, m.mine])).toEqual([[1, 'morning', 'Ben Okafor', false], [2, 'morning!', 'Asha Rao', true]]);
    expect(messages[1].replyTo).toBe('msg_ab_0');
    expect(errors).toEqual([]);
    s.stop();
  });

  it('a message from someone else on the stream is unread and brings its thread to the top; marking read clears it', async () => {
    const { hub, session: s, store } = session();
    await s.start();
    const [first] = eventsOf('stream.from-start'); // Ben, seq 8, in th_channel
    hub.push(first);
    await until(() => store.getState().threads.th_channel.unread === 3);
    expect(store.getState().threadOrder).toEqual(['th_channel', 'th_ab']);
    expect(store.getState().threads.th_channel.thread.lastSeq).toBe(8);
    hub.push(first); // the same event again changes nothing
    await settle();
    expect(store.getState().threads.th_channel.unread).toBe(3);
    expect(store.getState().messages.th_channel).toHaveLength(1);

    hub.handle('MarkRead', (params) => ({ lastReadSeq: (params as { upToSeq: number }).upToSeq, unread: 0 }));
    await s.markRead('th_channel');
    expect(hub.callsOf('MarkRead')[0].params).toEqual({ contextId: 'th_channel', upToSeq: 8 });
    expect(store.getState().threads.th_channel).toMatchObject({ unread: 0, mentions: 0, lastReadSeq: 8 });
    s.stop();
  });

  it('messages are kept in the order of their seq however they arrive', () => {
    const store = createProtocolStore(asha);
    const events = eventsOf('stream.from-start');
    for (const i of [3, 0, 4, 1, 2, 1]) store.applyEvent(events[i]);
    expect(store.getState().messages.th_channel.map((m) => m.seq)).toEqual([8, 9, 10, 11, 12]);
  });
});

describe('sending', () => {
  it('a send shows accepted, then handed, then read from stream events, and the optimistic message becomes the hub\'s', async () => {
    const { hub, session: s, store } = session();
    await s.start();
    await s.openThread('th_ab');

    const seen: DeliveryState[] = [];
    store.subscribe(() => {
      const state = store.getState().deliveries.msg_ab_1?.state;
      if (state && seen[seen.length - 1] !== state) seen.push(state);
    });

    const sending = s.send('th_ab', 'lunch?', { messageId: 'msg_ab_1' });
    // At once, before the hub has answered: shown last, as mine, with no place yet.
    const optimistic = store.getState().messages.th_ab[2];
    expect(optimistic).toMatchObject({ id: 'msg_ab_1', status: 'sending', mine: true });
    expect(optimistic.seq).toBeUndefined();
    expect(store.getState().deliveries.msg_ab_1).toBeUndefined();

    const view = await sending;
    expect(view).toMatchObject({ status: 'sent', taskId: 'task_ab_1' });
    expect(store.getState().deliveries.msg_ab_1).toMatchObject({ state: 'accepted', taskId: 'task_ab_1', counts: { queued: 1 } });
    // Exactly what the fixture says a send is.
    expect(hub.callsOf('SendMessage')[0].params).toEqual((fixture('send.direct-people').request as { params: unknown }).params);

    for (const event of eventsOf('stream.delivery-trail')) hub.push(event);
    await until(() => store.getState().deliveries.msg_ab_1.state === 'read');

    expect(seen).toEqual(['accepted', 'handed', 'read']);
    const trail = store.getState().deliveries.msg_ab_1;
    expect(trail.steps).toEqual(['accepted', 'handed', 'read']);
    expect(trail.receivers).toEqual([{ receiver: 'm_ben', state: 'read', wire: 'read', at: '2026-12-20T10:00:09Z' }]);

    // Reconciled: one message, now the hub's, in its place, and not counted as unread.
    const mine = store.getState().messages.th_ab.filter((m) => m.id === 'msg_ab_1');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ seq: 3, status: 'sent', mine: true, rev: 1 });
    expect(mine[0].sender?.id).toBe('m_asha');
    expect(mine[0].message.role).toBe('ROLE_AGENT'); // the hub's copy: role is a direction, not who wrote it
    expect(store.getState().messages.th_ab.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(store.getState().threads.th_ab.unread).toBe(0);
    s.stop();
  });

  it('delivery states that arrive late or twice never move a trail backwards', () => {
    const store = createProtocolStore(asha);
    const [message, queued, delivered, read] = eventsOf('stream.delivery-trail');
    // The states arrive before the message that ties the task to it, and out of order.
    for (const event of [read, delivered, message, queued, delivered]) store.applyEvent(event);
    expect(store.getState().deliveries.msg_ab_1).toMatchObject({ state: 'read', steps: ['read'] });
  });

  it('an interrupt to a person surfaces the rejection reason on the message and its trail', async () => {
    const { session: s, store } = session();
    await s.start();
    const error = await s.send('th_ab', 'now!', { messageId: 'msg_ab_int', mode: 'interrupt' }).catch((e) => e);
    expect(isProtocolError(error)).toBe(true);
    expect(error.reason).toBe('INTERRUPT_UNAVAILABLE');
    const view = store.messageById('msg_ab_int');
    expect(view).toMatchObject({ status: 'failed', error: { word: 'unsupported', reason: 'INTERRUPT_UNAVAILABLE', try: 'send it for the next turn' } });
    expect(store.getState().deliveries.msg_ab_int).toMatchObject({ state: 'failed', reason: 'INTERRUPT_UNAVAILABLE', steps: ['failed'] });
    s.stop();
  });

  it('a rejection that arrives as a delivery state surfaces its reason too', () => {
    const store = createProtocolStore(asha);
    store.addPending({ messageId: 'msg_ab_int', contextId: 'th_ab', role: 'ROLE_USER', parts: [{ text: 'now!' }] });
    store.sendAccepted('msg_ab_int', { task: { id: 'task_ab_int', contextId: 'th_ab', status: { state: 'TASK_STATE_SUBMITTED' } } });
    for (const event of eventsOf('stream.interrupt-rejected')) store.applyEvent(event);
    expect(store.getState().deliveries.msg_ab_int).toMatchObject({ state: 'failed', reason: 'INTERRUPT_UNAVAILABLE', steps: ['accepted', 'failed'] });
    expect(store.getState().deliveries.msg_ab_int.receivers[0]).toMatchObject({ receiver: 'm_ben', wire: 'rejected' });
  });

  it('a rolled back send leaves the message marked failed, and sending it again with the same id replaces it', async () => {
    const { hub, session: s, store } = session();
    await s.start();
    await expect(s.send('th_ab', 'this one is lost', { messageId: 'msg_ab_rb' })).rejects.toMatchObject({ word: 'internal' });
    expect(store.getState().messages.th_ab.map((m) => [m.id, m.status])).toEqual([['msg_ab_rb', 'failed']]);

    hub.handle('SendMessage', () => ({ task: { id: 'task_rb', contextId: 'th_ab', status: { state: 'TASK_STATE_SUBMITTED' } } }));
    await s.send('th_ab', 'this one is lost', { messageId: 'msg_ab_rb' });
    expect(store.getState().messages.th_ab.map((m) => [m.id, m.status, m.error])).toEqual([['msg_ab_rb', 'sent', undefined]]);
    expect(store.getState().deliveries.msg_ab_rb.state).toBe('accepted');
    s.stop();
  });

  it('a channel send is one task with the hub\'s count over 40 receivers, listed on demand', async () => {
    const { session: s, store } = session();
    await s.start();
    await s.send('th_channel', 'release notes are up', { messageId: 'msg_c_40' });
    expect(store.getState().deliveries.msg_c_40).toMatchObject({ state: 'accepted', counts: { queued: 40 }, receivers: [] });
    await s.loadDeliveries('msg_c_40');
    const trail = store.getState().deliveries.msg_c_40;
    expect(trail.receivers).toHaveLength(40);
    expect(trail.state).toBe('accepted'); // two receivers are still queued
    expect(trail.receivers.filter((r) => r.state === 'read')).toHaveLength(30);
    s.stop();
  });

  it('puts each option under its extension, and nothing the hub owns', async () => {
    const { hub, session: s } = session();
    hub.handle('SendMessage', () => ({ task: { id: 't', contextId: 'th_channel', status: { state: 'TASK_STATE_SUBMITTED' } } }));
    await s.send('th_channel', '@Ben look', { messageId: 'm1', replyTo: 'msg_c_3', to: [{ kind: 'member', id: 'm_ben' }], mentions: [{ id: 'm_ben', part: 0, start: 0, end: 4 }], kind: 'work', mode: 'interrupt', notify: 'silent' });
    const sent = hub.callsOf('SendMessage')[0].params as { message: Message; metadata: Record<string, unknown> };
    expect(sent.message.metadata).toEqual({
      'https://distri.dev/a2a/extensions/thread/v1': { replyTo: 'msg_c_3' },
      'https://distri.dev/a2a/extensions/addressing/v1': { to: [{ kind: 'member', id: 'm_ben' }], mentions: [{ id: 'm_ben', part: 0, start: 0, end: 4 }], kind: 'work' },
    });
    expect(sent.message.extensions).toEqual(['https://distri.dev/a2a/extensions/thread/v1', 'https://distri.dev/a2a/extensions/addressing/v1']);
    expect(sent.metadata).toEqual({ 'https://distri.dev/a2a/extensions/delivery/v1': { mode: 'interrupt', notify: 'silent' } });
    expect(sent.message.role).toBe('ROLE_USER');
    s.stop();
  });
});

describe('a plain message', () => {
  it('with no extension still parses and is shown, placed by the event that carried it', () => {
    const plain = parse(messageSchema, fixture('message.plain').value);
    const store = createProtocolStore(asha);
    store.applyEvent({ cursor: 'p1', contextId: 'th_plain', seq: 4, at: '2026-12-20T10:00:00Z', a2a: { message: plain } });
    const [view] = store.getState().messages.th_plain;
    expect(view).toMatchObject({ id: 'msg_plain_1', seq: 4, mine: false, kind: 'note', status: 'sent', rev: 0, deleted: false, reactions: [], pinned: false });
    expect(view.sender).toBeUndefined();
    expect(textOf(view.message)).toBe('hello');
  });

  it('the page a plain client gets is drawn from roles alone', () => {
    const store = createProtocolStore(asha);
    const page = (fixture('list-messages.plain').response as { result: { messages: Message[] } }).result.messages;
    store.addMessages('th_ab', page);
    expect(store.getState().messages.th_ab.map((m) => [textOf(m.message), m.seq, m.sender])).toEqual([['morning', undefined, undefined], ['morning!', undefined, undefined]]);
  });
});

describe('edits, deletes, reactions', () => {
  const [created, edited, deleted] = eventsOf('stream.edit-delete');

  function settleIn(order: ThreadEvent[]) {
    const store = createProtocolStore(asha);
    for (const event of order) store.applyEvent(event);
    return store.getState().messages.th_edit;
  }

  it('an edit and a delete arriving out of order settle correctly: every order ends the same', () => {
    const orders = [
      [created, edited, deleted], [created, deleted, edited], [edited, created, deleted],
      [edited, deleted, created], [deleted, created, edited], [deleted, edited, created],
    ];
    const results = orders.map(settleIn);
    for (const result of results) {
      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ id: 'msg_x_1', seq: 1, deleted: true, rev: 3 });
      expect(result[0].message.parts).toEqual([]); // a tombstone: place and sender kept, content gone
      expect(result[0].sender?.id).toBe('m_ben');
    }
    for (const result of results) expect(result).toEqual(results[0]);
  });

  it('an edit shows the new parts; an older edit that arrives later does not undo it', () => {
    const older = { ...edited, cursor: 'x2b', change: { type: 'message_edited', messageId: 'msg_x_1', parts: [{ text: 'fisrt' }], revisions: { rev: 2 } } };
    const newer = { ...edited, cursor: 'x2c', change: { type: 'message_edited', messageId: 'msg_x_1', parts: [{ text: 'first!' }], revisions: { rev: 3, editedAt: '2026-12-20T10:00:05Z' } } };
    for (const order of [[created, older, newer], [created, newer, older], [newer, older, created]]) {
      const [view] = settleIn(order);
      expect(textOf(view.message)).toBe('first!');
      expect(view).toMatchObject({ rev: 3, editedAt: '2026-12-20T10:00:05Z', deleted: false });
    }
  });

  it('reactions and pins follow the revisions the hub sends', () => {
    const store = createProtocolStore(asha);
    store.applyEvent(fixture('thread-event.message').value as ThreadEvent);
    expect(store.messageById('msg_c_7')).toMatchObject({ rev: 3, pinned: true, reactions: [{ emoji: '👍', count: 2, mine: true }], kind: 'ask' });
    store.applyEvent(fixture('thread-event.pin').value as ThreadEvent);
    expect(store.messageById('msg_c_7')).toMatchObject({ rev: 4, pinned: true, reactions: [{ emoji: '👍', count: 1, mine: false }] });
    store.applyEvent(fixture('thread-event.reaction').value as ThreadEvent); // rev 3, late
    expect(store.messageById('msg_c_7')?.rev).toBe(4);
  });

  it('typing is shown for a while, and ends when that member\'s message arrives', () => {
    const store = createProtocolStore(asha);
    store.setThreads([{ id: 'th_channel', kind: 'channel', name: 'launch', lastSeq: 7, closed: false }]);
    store.applyEvent(fixture('thread-event.typing').value as ThreadEvent);
    expect(store.getState().threads.th_channel.typing).toEqual([{ memberId: 'm_ben', at: '2026-12-20T10:00:24Z' }]);
    store.applyEvent(eventsOf('stream.from-start')[0]); // from Ben
    expect(store.getState().threads.th_channel.typing).toEqual([]);
  });
});

describe('asks', () => {
  const events = eventsOf('stream.ask-answered-once');
  const key = 'task_ask_1:e1';

  it('an ask answered by someone else closes for me', () => {
    const store = createProtocolStore(asha);
    store.applyEvent(events[0]);
    store.applyEvent(events[1]);
    expect(store.getState().openAsks.map((a) => a.key)).toEqual([key]);
    expect(store.getState().asks[key]).toMatchObject({ open: true, mine: true, ask: { state: 'open', thread: 'th_channel', choices: ['Ship', 'Hold'], people_only: true } });

    store.applyEvent(events[2]); // Ben's reply
    expect(store.getState().openAsks).toHaveLength(1); // a reply alone closes nothing: the hub resolves
    store.applyEvent(events[3]);
    expect(store.getState().openAsks).toEqual([]);
    expect(store.getState().asks[key]).toMatchObject({ open: false, answeredByMe: false, ask: { state: 'resolved', resolution: { outcome: 'accept', message: 'msg_c_ans' } } });

    store.applyEvent(events[1]); // a late copy of the open ask does not reopen it
    expect(store.getState().openAsks).toEqual([]);
  });

  it('for the one who answered it, it closes as answered by me', () => {
    const store = createProtocolStore({ id: 'm_ben', kind: 'person', teams: ['team_release'] });
    for (const event of events) store.applyEvent(event);
    expect(store.getState().asks[key]).toMatchObject({ open: false, answeredByMe: true });
  });

  it('is not open for a member who may not answer: off the team, or an agent when only people may', () => {
    for (const me of [{ id: 'm_cara', kind: 'person' as const }, { id: 'm_scout2', kind: 'agent' as const, teams: ['team_release'] }]) {
      const store = createProtocolStore(me);
      store.applyEvent(events[0]);
      store.applyEvent(events[1]);
      expect(store.getState().openAsks).toEqual([]);
      expect(store.getState().asks[key]).toMatchObject({ open: true, mine: false });
    }
  });

  it('answering sends a reply that names the ask, and a second answer is refused with the reason', async () => {
    const { hub, session: s, store } = session();
    await s.start();
    store.applyEvent(events[0]);
    store.applyEvent(events[1]);
    await s.answer(key, { text: 'Ship' }, { messageId: 'msg_c_ans', replyTo: 'msg_c_ask' });
    expect(hub.callsOf('SendMessage')[0].params).toEqual((fixture('send.ask-answer').request as { params: unknown }).params);
    const error = await s.answer(key, { text: 'Hold' }, { messageId: 'msg_c_ans2', replyTo: 'msg_c_ask' }).catch((e) => e);
    expect(error.reason).toBe('ALREADY_RESOLVED');
    s.stop();
  });
});

describe('a reader that lagged', () => {
  it('is told, subscribes again, and reads again what it held, so nothing missed stays missed', async () => {
    const { hub, session: s, store, lagged, errors } = session();
    await s.start();
    await s.openThread('th_ab');
    expect(store.getState().stream.status).toBe('open');

    // While it lags: message 2 is edited and message 3 is sent. Neither event reaches it.
    const page = (fixture('list-messages.activated').response as { result: { messages: Message[] } }).result.messages;
    const edited = (fixture('edit-message.ok').response as { result: Message }).result;
    const third = eventsOf('stream.delivery-trail')[0].a2a?.message as Message;
    hub.handle('ListMessages', (params) => {
      const p = params as { afterSeq?: number };
      return { messages: p.afterSeq === 0 ? [page[0], edited, third] : [], nextPageToken: '' };
    });
    hub.push(eventsOf('stream.lagged')[0]);

    await until(() => lagged.length === 1 && store.getState().messages.th_ab.length === 3 && !store.getState().stream.lagged);
    expect(hub.callsOf('SubscribeToThread')).toHaveLength(2);
    expect(hub.callsOf('SubscribeToThread')[1].params).toEqual({}); // from now: the gap is read, not replayed
    expect(hub.callsOf('ListMessages').map((c) => c.params)).toContainEqual({ contextId: 'th_ab', afterSeq: 0, pageSize: 50 });
    expect(store.getState().messages.th_ab.map((m) => [m.seq, textOf(m.message), m.rev])).toEqual([[1, 'morning', 1], [2, 'good morning!', 2], [3, 'lunch?', 1]]);
    expect(store.getState().stream.status).toBe('open');
    expect(errors).toEqual([]);
    s.stop();
  });
});
