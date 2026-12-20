import { describe, expect, it } from 'vitest';
import {
  accepts, askTakesAnswer, controlSchema, createProtocolStore, deliveryStep, isControlMethod, openAsksNow, parse, shapeOf,
  type JsonValue, type ListTasksResponse, type Message, type Paged, type Project, type ProtocolError, type SendMessageRequest, type Task, type Team,
  type Thread, type ThreadEvent,
} from '../index';
import { createMockHub, settle, TYPE_SCHEMAS } from '../mock';
import { clone, errorOf, eventsOf, exchange, loadFixtures, paramsOf, resultOf, until, valueOf } from './helpers';
import { ana, NO_TASKS, storyClient, storyHub, storySession } from './story';
import type { ListMembersResult, ListMessagesResult } from './types';

/**
 * What a client can see of the contract's revisions 3 to 7, each with its
 * fixture: the shared set's where it has one, else a local one written from the
 * words and shapes of canopy's own code.
 */
const ASK = 'task-ask-1:e1';
const ELICITATION = 'https://github.com/a2aproject/experimental-ext-elicitation/tree/main/v1';
const WORDS = /0\.12\.0|Hold/;

async function failure(promise: Promise<unknown>): Promise<ProtocolError> {
  return promise.then(() => { throw new Error('expected a refusal'); }, (error: ProtocolError) => error);
}

describe('revision 3', () => {
  it('a team and a project are what the types crate says: who is in a team is a paged list and no field, a project is keyed by its scope', async () => {
    const team = parse(TYPE_SCHEMAS.Team, valueOf('team.release')) as Team;
    expect(team).toEqual({ id: 'team_release', name: 'Release' });
    const project = parse(TYPE_SCHEMAS.Project, valueOf('project.label')) as Project;
    expect(valueOf<Thread>('thread.channel').labels?.scope).toBe(project.scope);

    const c = storyClient(storyHub());
    const members = await c.call('member.ls', paramsOf('control.team-members'));
    expect([members.items.map((m) => m.handle), members.nextPageToken]).toEqual([['ana'], 'm_ana']);
    expect((await c.call('project.ls', {})).items).toEqual([project]);
  });

  it('one page in and one paged answer out, for every list; a token is opaque and goes back as it came', async () => {
    expect(accepts(TYPE_SCHEMAS.Page, valueOf('page.request'))).toBe(true);
    const page = parse(TYPE_SCHEMAS.Paged, valueOf('page.team-members')) as Paged<string>;
    expect(valueOf<{ pageToken: string }>('page.request').pageToken).toBe(page.nextPageToken);

    const { hub, session: s } = storySession();
    await s.start();
    await s.openThread('th_eng');
    expect(hub.callsOf('ListMembers')[1].params).toMatchObject({ pageToken: resultOf<ListMembersResult>('thread.list-members').nextPageToken });
    // The second page of the replies to one message: the store's token, beside the query it continues.
    const replies = await storyClient(createMockHub(loadFixtures())).listMessages(paramsOf('thread.list-replies'));
    expect(replies).toEqual(resultOf<ListMessagesResult>('thread.list-replies'));
    s.stop();
  });

  it('in a set a field left out stays as it is, and null is refused by the field\'s name', async () => {
    const params = controlSchema('thread.set').params;
    expect(accepts(params, paramsOf('control.thread-set'))).toBe(true);
    expect(accepts(params, { ids: ['th_eng'] })).toBe(true);
    expect(accepts(params, paramsOf('control.thread-set-null-refused'))).toBe(false);
    for (const method of ['member.set', 'team.set', 'tag.set']) expect(accepts(controlSchema(method).params, { ids: ['x'], name: null, tags: null }), method).toBe(false);
    // The compiler refuses it too: params that do not fit a declared method are no untyped call.
    // @ts-expect-error null is no value of a field of a set
    const refused = storyClient(storyHub()).call('thread.set', { ids: ['th_eng'], name: null });
    const c = storyClient(storyHub());
    interface Foo { changed: string[] }
    // Nor does naming a result let it past.
    // @ts-expect-error the result of a declared method is not the caller's to name
    void c.prepare<Foo>('thread.set', { name: null });
    // @ts-expect-error the same for a call of its own
    void (() => c.call<Foo>('thread.set', { name: null }));
    // One declared nowhere takes any params, and answers what is unknown.
    const product: () => Promise<unknown> = () => c.call('widget.ls', { colour: 'red' });
    expect(product).toBeDefined();
    const error = await failure(refused);
    expect(error.word).toBe('invalid_params');
    expect(error.reason).toMatch(/`name`.*`null` is not a value here/);
  });

  it('a list field is changed by what to add and what to take off', async () => {
    const { items } = await storyClient(storyHub()).call('tag.set', { ids: ['th_eng'], tags: { add: ['release'], remove: ['protocol'] } });
    expect(items[0].labels?.tags).toEqual(['core-3.0', 'release']);
    expect(accepts(controlSchema('tag.set').params, { ids: ['th_eng'], tags: ['release'] })).toBe(false);
  });

  it('methods is a control method though its name has no dot: no A2A header, and it goes in a batch', async () => {
    const hub = storyHub();
    const c = storyClient(hub);
    expect([isControlMethod('methods'), isControlMethod('member.ls'), isControlMethod('GetTask')]).toEqual([true, true, false]);
    const { methods } = await c.call('methods', {});
    expect(methods[0]).toMatchObject({ name: 'project.show', guard: { need: 'read', org: { kind: 'project' }, on: [{ kind: 'project', param: 'id' }] } });
    expect('A2A-Version' in hub.calls[0].headers).toBe(false);
    const [again] = await c.batch([c.prepare('methods', {})]);
    expect(again.ok).toBe(true);
    const odd = clone(resultOf<{ methods: { guard: { org: { kind: string } } }[] }>('control.methods'));
    odd.methods[0].guard.org.kind = 'galaxy';
    expect(() => parse(controlSchema('methods').result, odd)).toThrow(/methods\[0\]\.guard\.org\.kind: expected a kind of GuardOrg/);
  });

  it('a cursor is opaque: the one of a reset and of a lagged is kept and sent back like any other', async () => {
    const reset = valueOf<ThreadEvent>('thread-event.reset');
    const { hub, session: s, store } = storySession();
    await s.start();
    hub.push(reset);
    await until(() => !store.getState().stream.stale && s.cursor() === reset.cursor);
    hub.drop();
    await until(() => hub.callsOf('SubscribeToThread').length === 2);
    expect(hub.callsOf('SubscribeToThread')[1].params).toEqual({ cursor: 'c_000000000500.r' });
    s.stop();
  });

  it('what is sent between the lagged notice and the new stream is not lost: the stream goes on from the notice\'s cursor', async () => {
    const { hub, session: s, store, errors } = storySession();
    await s.start();
    const [, notice] = eventsOf('stream.lagged-reader');
    hub.push(notice);
    hub.push(eventsOf('stream.resume-from-cursor')[2]); // while no stream is open
    expect(hub.openStreams()).toBe(0);
    await until(() => store.messageById('msg-eng-413') !== undefined);
    expect(hub.callsOf('SubscribeToThread').map((c) => c.params)).toEqual([{}, { cursor: 'c_000000002009.l' }]);
    expect(errors).toEqual([]);
    s.stop();
  });

  it('an ask past its time takes no answer, whether or not the hub has marked it closed', async () => {
    const open = valueOf<{ expiresAt: string }>('ask.open').expiresAt;
    const at = Date.parse(open);
    const { hub, session: s, store } = storySession();
    const listed = resultOf<ListTasksResponse>('ask.list-open');
    hub.handle('ListTasks', (params) => ((params as { contextId: string }).contextId === 'th_eng' ? listed : NO_TASKS));
    await s.start();
    expect(openAsksNow(store.getState(), at - 1).map((a) => a.key)).toEqual([ASK]);
    expect(openAsksNow(store.getState(), at)).toEqual([]);
    expect(store.getState().openAsks.map((a) => a.key)).toEqual([ASK]); // the hub has not said so yet
    expect(askTakesAnswer({ open: true }, at)).toBe(true);
    expect(askTakesAnswer({ open: false }, 0)).toBe(false);

    store.applyEvent(valueOf<ThreadEvent>('ask.raised-event'));
    const before = hub.callsOf('ListTasks').length;
    const error = await failure(s.answer(ASK, { text: 'Ship' }, { messageId: 'msg-answer-late' }));
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('ask.expired-refused'));
    expect(error.toShape()).toEqual({ word: 'ask_closed', reason: 'This ask was open until a time that has passed.', try: 'Read the thread for the answer.' });
    // The thread's asks are read again, so that it closes here as soon as the hub says it is.
    await until(() => hub.callsOf('ListTasks').length === before + 1);
    expect(hub.callsOf('ListTasks')[before].params).toMatchObject({ contextId: 'th_eng' });
    s.stop();
  });

  it('a send that would reach nobody is refused with its reason, and the message says so', async () => {
    const { session: s, store } = storySession();
    const error = await failure(s.send('th_builder_outside', 'Anyone here?', { messageId: 'msg-nobody-1' }));
    expect(error.toShape()).toEqual({
      word: 'reaches_nobody',
      reason: 'Nobody else in this thread would ever get this: an outside agent is sent only what names it.',
      try: 'Name it: mention it, or address the message to it.',
    });
    expect(error.code).toBe(-32004);
    expect(store.messageById('msg-nobody-1')).toMatchObject({ status: 'failed', error: error.toShape() });
  });
});

describe('revision 4', () => {
  it('a message id that is taken is refused in words that name nothing; another id is a message of its own', async () => {
    const { hub, session: s, store } = storySession();
    const error = await failure(s.send('th_eng', 'Ship it.', { messageId: 'msg-taken-1' }));
    expect(hub.callsOf('SendMessage')[0].params).toEqual(paramsOf('send.message-id-taken'));
    expect(error.toShape()).toEqual({ word: 'invalid', reason: 'This message id cannot be used: choose another.', try: '' });
    expect(store.messageById('msg-taken-1')?.status).toBe('failed');
    // The ids this package makes are UUIDs, so honest use never meets it.
    s.store.removePending('msg-taken-1');
    hub.handle('SendMessage', (params) => ({ task: { id: 't', contextId: 'th_eng', status: { state: 'TASK_STATE_SUBMITTED' }, history: [(params as SendMessageRequest).message] } }));
    expect((await s.send('th_eng', 'Ship it.'))?.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('a resend is the same sender, thread and id, and answers the first result', () => {
    const again = exchange('send.duplicate-message-id');
    expect(again.about).toMatch(/in the same thread within 24 hours/);
    expect(paramsOf('send.duplicate-message-id')).toEqual(paramsOf('direct.send'));
    expect(resultOf<{ task: Task }>('send.duplicate-message-id').task.id).toBe(resultOf<{ task: Task }>('direct.send').task.id);
  });
});

describe('revision 5', () => {
  it('tasks are listed the one whose status changed last first, and the store shows the same asks whatever the order', () => {
    const listed = resultOf<ListTasksResponse>('ask.list-open');
    const times = listed.tasks.map((task) => task.status.timestamp ?? '');
    expect(times).toEqual([...times].sort().reverse());
    const asks = [listed.tasks, [...listed.tasks].reverse()].map((tasks) => {
      const store = createProtocolStore(ana);
      store.setThreadTasks('th_eng', tasks);
      return [store.getState().openAsks.map((a) => a.key), store.getState().asks['task-ask-0:e0'].outcome?.choice];
    });
    expect(asks).toEqual([[[ASK], 'Ship'], [[ASK], 'Ship']]);
  });

  /** A store that holds the ask and the message that raised it. */
  function asked() {
    const store = createProtocolStore(ana);
    store.setThreads([valueOf<Thread>('thread.channel')]);
    store.applyEvent(valueOf<ThreadEvent>('ask.raised-event'));
    store.setThreadTasks('th_eng', resultOf<ListTasksResponse>('ask.list-open').tasks);
    expect(JSON.stringify(store.getState().messages)).toMatch(WORDS);
    expect(store.getState().asks[ASK]).toMatchObject({ messageId: 'msg-ask-1', open: true, choices: ['Ship', 'Hold'] });
    return store;
  }
  const deleted = (messageId: string): ThreadEvent => {
    const event = clone(valueOf<ThreadEvent>('thread-event.change-deleted'));
    return { ...event, cursor: `c_gone_${messageId}`, seq: 440, change: { ...event.change, type: 'message_deleted', messageId } };
  };
  const words = (store: ReturnType<typeof createProtocolStore>) => JSON.stringify([store.getState().messages, store.getState().asks[ASK]]);

  it('the message that raised an ask was deleted: the ask closes as cancelled and nothing held says what it asked, in whatever order the two events come', () => {
    const events = [deleted('msg-ask-1'), valueOf<ThreadEvent>('ask.deleted-event')];
    for (const order of [events, [...events].reverse()]) {
      const store = asked();
      for (const event of order) expect(store.applyEvent(event)).toBe('applied');
      expect(words(store)).not.toMatch(WORDS);
      expect(store.getState().openAsks).toEqual([]);
      // That there was an ask, who might answer it and how it ended stays.
      const view = store.getState().asks[ASK];
      expect(view).toMatchObject({ open: false, prompt: '', outcome: { outcome: 'cancel' }, mayAnswer: [{ kind: 'team', id: 'team_release' }] });
      expect([view.choices, view.form, view.resolvedBy]).toEqual([undefined, undefined, undefined]);
      // The tombstone: who wrote it, where it stands and whom it was for; not the ask it raised.
      const tombstone = store.messageById('msg-ask-1')?.message;
      expect(tombstone?.parts).toEqual([]);
      expect(Object.keys(tombstone?.metadata ?? {}).some((key) => key.includes('/ask/') || key === ELICITATION)).toBe(false);
      expect(store.messageById('msg-ask-1')).toMatchObject({ deleted: true, sender: { kind: 'agent' } });
    }
  });

  it('one that was answered before its message was deleted keeps how it ended, and not the choice in its words', () => {
    const store = asked();
    store.applyEvent(valueOf<ThreadEvent>('ask.closed-event'));
    store.applyEvent(deleted('msg-ask-1'));
    expect(words(store)).not.toMatch(WORDS);
    expect(store.getState().asks[ASK].outcome).toEqual({ outcome: 'accept', by: 'm_ana', at: '2026-12-20T10:00:02Z' });
    // A copy of the ask that comes late does not bring the words back.
    store.applyEvent(valueOf<ThreadEvent>('ask.closed-event'));
    expect(words(store)).not.toMatch(WORDS);
  });

  it('a deleted answer takes back its own words and not the decision: a choice stays, a free answer goes', () => {
    const store = asked();
    store.applyEvent(valueOf<ThreadEvent>('ask.closed-event'));
    store.applyEvent(deleted('msg-answer-1'));
    expect(store.getState().asks[ASK].outcome?.choice).toBe('Ship');

    const free = clone(valueOf<ThreadEvent>('ask.closed-event'));
    const held = free.a2a?.statusUpdate?.status.message?.metadata?.[ELICITATION] as { elicitations: { data: { choices?: string[] } }[] };
    delete held.elicitations[0].data.choices;
    const other = createProtocolStore(ana);
    other.applyEvent(free);
    expect(other.getState().asks[ASK].outcome?.choice).toBe('Ship');
    other.applyEvent(deleted('msg-answer-1')); // the answer itself is not held
    expect(other.getState().asks[ASK].outcome).toEqual({ outcome: 'accept', by: 'm_ana', at: '2026-12-20T10:00:02Z' });
  });
});

describe('a task with several asks', () => {
  const REV = 'https://distri.dev/a2a/extensions/revisions/v1';
  const ADDRESSING = 'https://distri.dev/a2a/extensions/addressing/v1';
  const ASK_EXT = 'https://distri.dev/a2a/extensions/ask/v1';
  const TASK = 'task-two';
  type Asked = { id: string; message: string; seq: number; prompt: string; choices: string[] };
  const ship: Asked = { id: 'e1', message: 'msg-a', seq: 501, prompt: 'Ship it?', choices: ['Ship', 'Hold'] };
  const tell: Asked = { id: 'e2', message: 'msg-b', seq: 502, prompt: 'Tell the customer?', choices: ['Now', 'Later'] };
  const who = { mayAnswer: [{ kind: 'team', id: 'team_release' }], peopleOnly: true };

  const raised = (ask: Asked): ThreadEvent => ({
    cursor: `c_${ask.message}`, contextId: 'th_eng', seq: ask.seq, at: '2026-12-20T10:00:00Z',
    a2a: { message: { messageId: ask.message, contextId: 'th_eng', taskId: TASK, role: 'ROLE_AGENT', parts: [{ text: ask.prompt }], metadata: {
      [ADDRESSING]: { kind: 'ask' }, [ASK_EXT]: { prompt: ask.prompt, choices: ask.choices, ...who },
    } } },
  });
  const gone = (ask: Asked): ThreadEvent => ({
    cursor: `c_gone_${ask.message}`, contextId: 'th_eng', seq: ask.seq + 10, at: '2026-12-20T10:01:00Z',
    change: { type: 'message_deleted', messageId: ask.message, memberId: 'm_builder', revisions: { rev: 2, deleted: true } },
  });
  /** An ask as the hub lists it: whole, answered, or cleaned and closed since its message was deleted. */
  const elicitation = (ask: Asked, state: 'open' | 'answered' | 'deleted' | 'answered and deleted') => ({
    elicitationId: ask.id,
    state: state === 'open' ? 'ELICITATION_STATE_BLOCKED' as const : 'ELICITATION_STATE_RESOLVED' as const,
    data: state.includes('deleted') ? { prompt: '' } : { prompt: ask.prompt, choices: ask.choices },
    metadata: { [ASK_EXT]: { ...who, mine: state === 'open' } },
    ...(state === 'open' ? {} : { resolution: { data: { at: '2026-12-20T10:01:00Z', ...(state === 'deleted' ? { outcome: 'cancel' } : { outcome: 'accept', by: 'm_ana', ...(state === 'answered' ? { choice: ask.choices[0] } : {}) }) } } }),
  });
  const task = (...elicitations: ReturnType<typeof elicitation>[]): Task => ({ id: TASK, contextId: 'th_eng', status: { state: 'TASK_STATE_WORKING' }, metadata: { [ELICITATION]: { elicitations } as unknown as JsonValue } });
  const list = (...elicitations: ReturnType<typeof elicitation>[]): ListTasksResponse => ({ tasks: [task(...elicitations)], nextPageToken: '', pageSize: 50, totalSize: 1 });
  const held = (store: ReturnType<typeof createProtocolStore>, ask: Asked) => store.getState().asks[`${TASK}:${ask.id}`];

  it.each([['the first', ship, tell], ['the second', tell, ship]])('deleting %s leaves the other as it was: open, with its words; the deleted one follows the hub', (_which, dropped, kept) => {
    for (const order of [[ship, tell], [tell, ship]]) {
      const store = createProtocolStore(ana);
      store.setThreads([valueOf<Thread>('thread.channel')]);
      // As the stream brings them: a message, then the ask it raised, then the other's.
      order.forEach((ask, i) => {
        store.applyEvent(raised(ask));
        store.setThreadTasks('th_eng', [task(...order.slice(0, i + 1).map((a) => elicitation(a, 'open')))]);
      });
      // Each ask is tied to the message that raised it, whichever came first.
      expect([held(store, ship).messageId, held(store, tell).messageId]).toEqual(['msg-a', 'msg-b']);

      const before = held(store, kept);
      store.applyEvent(gone(dropped));
      expect(held(store, kept)).toEqual(before);
      expect(store.takeUnclearAsks()).toEqual(['th_eng']); // whose words they were is the hub's to say
      expect(store.takeUnclearAsks()).toEqual([]);

      store.setThreadTasks('th_eng', [task(elicitation(dropped, 'deleted'), elicitation(kept, 'open'))]);
      expect(held(store, kept)).toMatchObject({ open: true, mine: true, prompt: kept.prompt, choices: kept.choices, messageId: kept.message });
      expect(held(store, dropped)).toMatchObject({ open: false, prompt: '', outcome: { outcome: 'cancel' } });
      expect(held(store, dropped).choices).toBeUndefined();
      expect(store.getState().openAsks.map((a) => a.elicitationId)).toEqual([kept.id]);
      expect(JSON.stringify([store.getState().messages, held(store, dropped)])).not.toContain(dropped.prompt);
    }
  });

  it.each([['the first', ship, tell], ['the second', tell, ship]])('deleting %s after both were answered: the hub closes nothing and says nothing, so the session reads the asks again', async (_which, dropped, kept) => {
    const { hub, session: s, store, errors } = storySession();
    let answer = list(elicitation(ship, 'answered'), elicitation(tell, 'answered'));
    let fails = 0;
    hub.handle('ListTasks', (params) => {
      if ((params as { contextId?: string }).contextId !== 'th_eng') return NO_TASKS;
      if (fails > 0) { fails -= 1; throw { code: -32603, message: 'Internal error' }; }
      return answer;
    });
    await s.start();
    hub.push(raised(ship));
    hub.push(raised(tell));
    await until(() => held(store, tell)?.messageId === 'msg-b');
    expect(held(store, dropped).prompt).toBe(dropped.prompt);

    answer = list(elicitation(dropped, 'answered and deleted'), elicitation(kept, 'answered'));
    fails = 1; // and one read that fails is tried again
    hub.push(gone(dropped));
    await until(() => held(store, dropped).prompt === '');
    expect(held(store, dropped).outcome).toEqual({ outcome: 'accept', by: 'm_ana', at: '2026-12-20T10:01:00Z' });
    expect(held(store, kept)).toMatchObject({ prompt: kept.prompt, outcome: { choice: kept.choices[0] } });
    expect(errors).toHaveLength(1);
    s.stop();
  });

  it('a message that asks beside an ask whose own message is not held does not become its message', () => {
    const store = createProtocolStore(ana);
    store.setThreadTasks('th_eng', [task(elicitation(ship, 'open'))]);
    store.applyEvent(raised(tell)); // the second ask's message, before the ask itself
    expect(held(store, ship).messageId).toBeUndefined();
    store.applyEvent(gone(tell));
    expect(held(store, ship)).toMatchObject({ open: true, prompt: ship.prompt, choices: ship.choices });
    expect(REV in (store.messageById('msg-b')?.message.metadata ?? {})).toBe(false);
  });
});

describe('revision 6', () => {
  it('a direct thread takes no third member: the refusal says what to do instead', async () => {
    expect(shapeOf(errorOf('control.thread-add-direct-refused'))).toEqual({ word: 'direct_thread', reason: 'A direct thread is between its two members.', try: 'Open a group with the three of you.' });
    const error = await failure(storyClient(storyHub()).call('thread.add', paramsOf('control.thread-add-direct-refused')));
    expect(error.word).toBe('direct_thread');
  });

  /** A store that sent one message to Builder and then gets these events. */
  function sent(events: ThreadEvent[]) {
    const store = createProtocolStore(ana);
    const message: Message & { contextId: string } = { messageId: 'msg-eng-440', contextId: 'th_eng', role: 'ROLE_USER', parts: [{ text: 'Look at this.' }] };
    store.addPending(message);
    store.sendAccepted('msg-eng-440', { task: { id: 'task-eng-440', contextId: 'th_eng', status: { state: 'TASK_STATE_SUBMITTED' } } });
    for (const event of events) store.applyEvent(event);
    return store.getState().deliveries['msg-eng-440'];
  }

  it('a hand-over nobody confirmed is taken back: the delivery is queued again, with why, and goes on from there', () => {
    const events = eventsOf('stream.delivery-taken-back');
    const back = sent(events.slice(0, 3));
    expect(back).toMatchObject({ state: 'queued', steps: ['queued', 'delivered', 'queued'] });
    expect(back.receivers).toEqual([{ receiver: 'm_builder', state: 'queued', at: '2026-12-20T10:01:01Z', reason: 'Nobody said in time that it arrived.' }]);
    const read = sent(events);
    expect(read.steps.map(deliveryStep)).toEqual(['accepted', 'handed', 'accepted', 'handed', 'read']);
    expect(read.receivers[0].reason).toBeUndefined();
    // The same events late or twice: the later word stands.
    expect(sent([...events, events[2], events[1], events[0]]).receivers).toEqual(read.receivers);
    expect(sent([...events].reverse()).state).toBe('read');
  });
});

describe('revision 7', () => {
  it('a message that was deleted before it could be handed again is told to its sender', () => {
    const store = createProtocolStore(ana);
    store.addPending({ messageId: 'msg-eng-440', contextId: 'th_eng', role: 'ROLE_USER', parts: [{ text: 'Never mind.' }] });
    store.sendAccepted('msg-eng-440', { task: { id: 'task-eng-440', contextId: 'th_eng', status: { state: 'TASK_STATE_SUBMITTED' } } });
    for (const event of eventsOf('stream.delivery-deleted')) store.applyEvent(event);
    expect(store.getState().deliveries['msg-eng-440']).toMatchObject({ state: 'rejected', reason: 'DELETED' });
  });

  it('a list of tasks says how many there are at least: every page is read by its token, never by the total', async () => {
    const { hub, session: s, store, errors } = storySession();
    const { tasks } = resultOf<ListTasksResponse>('ask.list-open');
    hub.handle('ListTasks', (params): ListTasksResponse => {
      const { contextId, pageToken } = params as { contextId?: string; pageToken?: string };
      if (contextId !== 'th_eng') return NO_TASKS;
      return pageToken === undefined ? { tasks: [tasks[0]], nextPageToken: 'next', pageSize: 1, totalSize: 1 } : { tasks: [tasks[1]], nextPageToken: '', pageSize: 1, totalSize: 1 };
    });
    await s.start();
    await settle();
    expect(Object.keys(store.getState().asks).sort()).toEqual(['task-ask-0:e0', ASK]);
    expect(errors).toEqual([]);
    s.stop();
  });
});
