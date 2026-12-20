import { describe, expect, it } from 'vitest';
import {
  changeSchema, CHANGE_TYPES, createProtocolStore, knownChange, parse, textOf, threadEventSchema,
  type ChangeType, type Message, type ProtocolError, type ProtocolStore, type Thread, type ThreadEvent, type ThreadMember,
} from '../index';
import { isValueFixture, settle } from '../mock';
import { clone, loadLocal, loadShared, resultOf, scripted, until, valueOf } from './helpers';
import { ana, storyClient, storyHub, storySession } from './story';
import type { ListMembersResult, ListMessagesResult } from './types';

/**
 * The `change` event, exactly as CONTRACT.md revision 2 (R6) has it:
 * `change{ type, messageId?, memberId?, message?, revisions?, member?, thread? }`.
 * For each type the contract names there is a fixture in the one set, and it
 * goes through the stream with validation on and into the store: it must not
 * end the stream and must not make the store throw.
 */
const SHARED_CASE: Record<ChangeType, string> = {
  message_edited: 'thread-event.change-edited',
  message_deleted: 'thread-event.change-deleted',
  reaction: 'thread-event.change-reaction',
  pin: 'thread-event.change-pin',
  member_joined: 'thread-event.change-member-joined',
  member_left: 'thread-event.change-member-left',
  thread_updated: 'thread-event.change-thread-updated',
  read: 'thread-event.change-read',
  typing: 'thread-event.change-typing',
};

const REV = 'https://distri.dev/a2a/extensions/revisions/v1';

/** A store that holds the channel, its members, and the two messages the change fixtures are about. */
function seeded(): ProtocolStore {
  const store = createProtocolStore(ana);
  store.setThreads([valueOf<Thread>('thread.channel')]);
  store.setMembers('th_eng', resultOf<ListMembersResult>('thread.list-members').members);
  const original = clone(resultOf<Message>('revisions.edit-message')); // msg-eng-400 after its edit: put it back to how it was
  original.parts = [{ text: 'Release notes are in the wiki.' }];
  (original.metadata as Record<string, unknown>)[REV] = { rev: 1 };
  store.addMessages('th_eng', [original, ...resultOf<ListMessagesResult>('thread.list-messages').messages]);
  return store;
}

describe('the change event, one shared fixture per type', () => {
  it('the one set holds a fixture for every type the contract names, and none is a local copy', () => {
    const shared = loadShared();
    const local = loadLocal();
    for (const type of CHANGE_TYPES) {
      const name = SHARED_CASE[type];
      const found = shared[name];
      expect(found, `${name} is not in the shared set`).toBeDefined();
      expect(isValueFixture(found) && (found.value as { change?: { type?: string } }).change?.type).toBe(type);
      expect(local[name]).toBeUndefined();
    }
  });

  it.each(CHANGE_TYPES)('%s: read with validation on, handed on by the stream, which stays open', async (type) => {
    const event = valueOf<ThreadEvent>(SHARED_CASE[type]);
    expect(parse(threadEventSchema, clone(event))).toEqual(event);
    expect(knownChange(event.change ?? { type: '' })?.type).toBe(type);

    const before: ThreadEvent = { cursor: 'c_before', contextId: 'th_eng', at: event.at, lagged: undefined, reset: undefined, a2a: { statusUpdate: { taskId: 't', contextId: 'th_eng', status: { state: 'TASK_STATE_WORKING' } } } };
    const after: ThreadEvent = { ...before, cursor: 'c_after' };
    const { stream } = scripted([() => ({ frames: [clone(before), event, clone(after)], then: 'stay' })]);
    const client = storyClient(storyHub(), { stream });
    const seen: ThreadEvent[] = [];
    const problems: ProtocolError[] = [];
    const handle = client.subscribeToThread({}, { onEvent: (e) => seen.push(e), onProblem: (e) => problems.push(e), onError: (e) => problems.push(e) });
    await until(() => seen.length === 3);
    expect(seen[1]).toEqual(event);
    expect(problems).toEqual([]);
    expect(handle.status()).toBe('open');
    handle.close();
  });

  it.each(CHANGE_TYPES)('%s: the store applies it and does not throw', (type) => {
    const store = seeded();
    expect(store.applyEvent(valueOf<ThreadEvent>(SHARED_CASE[type]))).toBe('applied');
  });

  it('message_edited carries the Message as it now is: the text, the rev and the place it always had', () => {
    const store = seeded();
    const event = valueOf<ThreadEvent>('thread-event.change-edited');
    store.applyEvent(event);
    const view = store.messageById('msg-eng-400');
    expect(view && textOf(view.message)).toBe('Release notes are in the wiki (edited).');
    // Its own seq is 400; the edit took 414, which is the thread's newest now.
    expect(view).toMatchObject({ seq: 400, rev: 2, editedAt: '2026-12-20T10:00:03Z', deleted: false });
    expect(store.getState().threads.th_eng.thread.lastSeq).toBe(414);
    expect(store.getState().threads.th_eng.unread).toBe(0); // an edit is not a new message
    store.applyEvent(event); // the same event again changes nothing
    expect(store.messageById('msg-eng-400')).toEqual(view);
  });

  it('message_edited for a message that is not held yet still lands, whole, in its place', () => {
    const store = createProtocolStore(ana);
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-edited'));
    expect(store.getState().messages.th_eng.map((m) => [m.id, m.seq, m.rev, m.sender?.id])).toEqual([['msg-eng-400', 400, 2, 'm_ravi']]);
  });

  it('message_deleted leaves a tombstone: place and sender kept, content gone, and it is final', () => {
    const store = seeded();
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-deleted'));
    const view = store.messageById('msg-eng-400');
    expect(view).toMatchObject({ seq: 400, deleted: true, rev: 3, reactions: [], pinned: false });
    expect(view?.message.parts).toEqual([]);
    expect(view?.sender?.id).toBe('m_ravi');
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-edited')); // the edit before it, late
    expect(store.messageById('msg-eng-400')).toMatchObject({ deleted: true, rev: 3 });
  });

  it('reaction and pin carry the message\'s revisions after the change; each adds one to rev', () => {
    const store = seeded();
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-reaction'));
    expect(store.messageById('msg-eng-412')).toMatchObject({ rev: 2, reactions: [{ emoji: '👍', count: 1, mine: false }], pinned: false });
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-pin'));
    expect(store.messageById('msg-eng-412')).toMatchObject({ rev: 3, reactions: [{ emoji: '👍', count: 1, mine: false }], pinned: true });
  });

  it('a reaction replayed late never rolls a count back: the higher rev stays, and an equal rev is the same revision', () => {
    const store = seeded();
    const base = valueOf<ThreadEvent>('thread-event.change-reaction');
    const reaction = (cursor: string, rev: number, count: number): ThreadEvent => ({ ...base, cursor, change: { ...base.change, type: 'reaction', revisions: { rev, reactions: [{ emoji: '👍', count, mine: false }] } } });
    const count = () => store.messageById('msg-eng-412')?.reactions[0]?.count;
    store.applyEvent(reaction('r1', 2, 1));
    store.applyEvent(reaction('r2', 3, 2));
    store.applyEvent(reaction('r1-again', 2, 1)); // the older one, replayed after the newer
    expect(count()).toBe(2);
    expect(store.messageById('msg-eng-412')?.rev).toBe(3);
    // A hub that did not move rev could not be settled; what is held stays, so nothing goes backwards.
    store.applyEvent(reaction('r3', 3, 1));
    expect(count()).toBe(2);
  });

  it('member_joined and member_left carry the thread\'s Member object, and a loaded list follows them', () => {
    const store = seeded();
    const builder = (): ThreadMember | undefined => store.getState().threads.th_eng.members?.find((m) => m.id === 'm_builder');
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-member-joined'));
    expect(builder()).toEqual({ id: 'm_builder', kind: 'agent', name: 'Builder', role: 'member', level: 'mentions', joinedSeq: 417 });
    expect(store.getState().threads.th_eng.members).toHaveLength(3); // the same member, not a second row
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-member-left'));
    expect(builder()?.leftSeq).toBe(419);
  });

  it('thread_updated carries the Thread as it now is', () => {
    const store = seeded();
    store.applyEvent(valueOf<ThreadEvent>('thread-event.change-thread-updated'));
    expect(store.getState().threads.th_eng.thread).toEqual({ id: 'th_eng', kind: 'channel', name: 'engineering (archived)', lastSeq: 420, closed: true, labels: { scope: 'canopy', tags: ['core-3.0', 'protocol'] } });
  });

  it('typing carries memberId and no seq; read carries memberId and no revisions', () => {
    const store = seeded();
    const typing = valueOf<ThreadEvent>('thread-event.change-typing');
    expect(typing.seq).toBeUndefined();
    store.applyEvent(typing);
    expect(store.getState().threads.th_eng.typing).toEqual([{ memberId: 'm_ravi', at: typing.at }]);
    const read = valueOf<ThreadEvent>('thread-event.change-read');
    expect(read.change).toEqual({ type: 'read', memberId: 'm_ravi' });
    const before = store.getState().threads.th_eng;
    store.applyEvent(read);
    expect(store.getState().threads.th_eng).toMatchObject({ unread: before.unread, lastReadSeq: before.lastReadSeq, thread: { lastSeq: 421 } });
  });

  it('when I read on from elsewhere, the session asks the hub how far', async () => {
    const { hub, session: s } = storySession();
    await s.start();
    const before = hub.callsOf('GetReadState').length;
    const mine = clone(valueOf<ThreadEvent>('thread-event.change-read'));
    if (mine.change) mine.change.memberId = 'm_ana';
    hub.push(valueOf<ThreadEvent>('thread-event.change-read')); // Ravi's: nothing to ask
    hub.push({ ...mine, cursor: 'c_mine' });
    await until(() => hub.callsOf('GetReadState').length === before + 1);
    await settle();
    expect(hub.callsOf('GetReadState')[before].params).toEqual({ contextIds: ['th_eng'] });
    expect(hub.callsOf('GetReadState')).toHaveLength(before + 1);
    s.stop();
  });
});

describe('a change this version does not know', () => {
  const unknown = valueOf<ThreadEvent>('thread-event.change-unknown');

  it('is let through by the schema as it came, and is no known change', () => {
    expect(parse(threadEventSchema, clone(unknown))).toEqual(unknown);
    expect(parse(changeSchema, { type: 'something_new', anything: [1, { deep: true }] })).toEqual({ type: 'something_new', anything: [1, { deep: true }] });
    expect(knownChange(unknown.change ?? { type: '' })).toBeUndefined();
  });

  it('is skipped by the store, which says so and changes nothing', () => {
    const store = seeded();
    const before = store.getState();
    expect(store.applyEvent(unknown)).toBe('reread');
    expect(store.getState()).toBe(before);
  });

  it('does not end the stream, and the session reads the thread again: the thread, its read state, its members, its messages and its asks', async () => {
    const { hub, session: s, store, errors } = storySession();
    await s.start();
    await s.openThread('th_eng');
    const calls = () => hub.calls.map((c) => c.method);
    const before = calls().length;
    hub.push(unknown);
    await until(() => calls().slice(before).includes('ListTasks'));
    await settle();
    expect(calls().slice(before)).toEqual(['GetThread', 'GetReadState', 'ListMembers', 'ListMembers', 'ListMessages', 'ListTasks']);
    expect(store.getState().stream.status).toBe('open');
    expect(errors).toEqual([]);
    // The stream is alive: the next event arrives.
    hub.push(valueOf<ThreadEvent>('thread-event.change-typing'));
    await until(() => store.getState().threads.th_eng.typing.length === 1);
    s.stop();
  });
});

describe('a change of a known type that does not carry what its type carries', () => {
  // The shape before revision 2: `member` for `memberId`, and free `data` for `message`.
  const old = { cursor: 'c_old', contextId: 'th_eng', seq: 414, at: '2026-12-20T10:00:03Z', change: { type: 'message_edited', messageId: 'msg-eng-400', member: 'm_ravi', data: { parts: [{ text: 'edited' }] } } };
  const oldTyping = { cursor: 'c_old.t1', contextId: 'th_eng', at: '2026-12-20T10:00:03Z', change: { type: 'typing', member: 'm_ravi' } };

  it('is refused by the schema, naming what is missing', () => {
    expect(() => parse(threadEventSchema, clone(old))).toThrow(/change\.message.*has no "message"/);
    expect(() => parse(threadEventSchema, clone(oldTyping))).toThrow(/change\.memberId/);
  });

  it('with validation off it reaches the store, which skips it without throwing and stores no half of it', () => {
    const store = seeded();
    const before = store.getState();
    expect(store.applyEvent(old as unknown as ThreadEvent)).toBe('reread');
    expect(store.applyEvent(oldTyping as unknown as ThreadEvent)).toBe('reread');
    expect(store.getState()).toBe(before);
    expect(store.getState().threads.th_eng.typing).toEqual([]);
    // Nor does anything else that is no event at all.
    for (const junk of [{}, { cursor: 'x', contextId: 'th_eng', at: 'now', change: null }, { cursor: 'x', contextId: 'th_eng', at: 'now', a2a: { message: { messageId: 'm' } } }]) {
      expect(() => store.applyEvent(junk as unknown as ThreadEvent)).not.toThrow();
    }
  });

  it('with validation on the frame is skipped and the session reads again, as after a reset; the stream stays open', async () => {
    const { hub, session: s, store, errors } = storySession();
    await s.start();
    await s.openThread('th_eng');
    const threads = hub.callsOf('ListThreads').length;
    hub.push(old as unknown as ThreadEvent);
    await until(() => hub.callsOf('ListThreads').length === threads + 1 && errors.length === 1);
    expect((errors[0] as ProtocolError).word).toBe('malformed');
    expect((errors[0] as ProtocolError).reason).toMatch(/SubscribeToThread: change\.message/);
    expect(store.getState().stream.status).toBe('open');
    hub.push(valueOf<ThreadEvent>('thread-event.change-edited'));
    await until(() => store.messageById('msg-eng-400')?.rev === 2);
    s.stop();
  });
});
