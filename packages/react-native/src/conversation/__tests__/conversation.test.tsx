// A conversation as one sees and presses it, drawn by react-native-web.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Text } from 'react-native';
import type { AskView, DeliveryTrail, MessageView } from '@distri/protocol';
import {
  Conversation, ConversationProvider, ConversationScroll, describeCall, deliveryWords, defaultWords, DistriThemeProvider, messageOf, Question, ThreadPane, WorkingBar,
  type ConversationProps, type MessageRow, type OpenAsk, type Row, type SubAgent, type Who,
} from '../index';

vi.mock('react-native', async () => await import('react-native-web'));
vi.mock('react-native-svg', async () => await import('./svg.mock'));

const ANA: Who = { id: 'm_ana', kind: 'person', name: 'Ana' }, RAVI: Who = { id: 'm_ravi', kind: 'person', name: 'Ravi' }, SCOUT: Who = { id: 'm_scout', kind: 'agent', name: 'Scout' };
const AT = Date.now() / 1000 - 3600;
type Over = Partial<Parameters<typeof messageOf>[0]>;
const msg = (id: string, from: Who, o: Over = {}): MessageView => messageOf({ id, from, at: AT + Number(id), text: `Words ${id}`, mine: from === ANA, seq: Number(id), ...o });
const said = (id: string, from: Who = SCOUT, o: Partial<MessageRow> = {}, m: Over = {}): MessageRow => ({ kind: 'message', key: id, at: AT + Number(id), message: msg(id, from, m), ...o });
const call = describeCall({ key: 'k', at: AT, name: 'Bash', input: { command: 'make' }, result: { text: 'all good', at: AT + 5 } });
const edit = describeCall({ key: 'k2', at: AT, name: 'Edit', input: { file_path: 'a.ts', old_string: 'old', new_string: 'new' }, result: { text: 'ok', at: AT + 8 } });
const openAsk = (o: Partial<AskView> = {}, more: Partial<OpenAsk> = {}): OpenAsk => ({ ask: { key: 'a1', elicitationId: 'a1', taskId: 't', messageId: '1', state: 'ELICITATION_STATE_BLOCKED', open: true, blocking: true, prompt: 'Map or list?', mayAnswer: [], peopleOnly: true, mine: true, answeredByMe: false, elicitation: { elicitationId: 'a1', state: 'ELICITATION_STATE_BLOCKED' }, ...o }, ...more });

const id = (name: string) => `conversation-${name}`;
const get = (name: string) => screen.getByTestId(id(name)), query = (name: string) => screen.queryByTestId(id(name)), all = (name: string) => screen.queryAllByTestId(id(name));
const tap = async (name: string) => { await act(async () => { fireEvent.click(get(name)); }); };
const draw = (rows: ConversationProps['rows'], o: Partial<ConversationProps> = {}) => render(<ConversationProvider me={ANA}><Conversation rows={rows} {...o} /></ConversationProvider>);
const wide = (width: number) => act(() => {
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
});
beforeEach(() => wide(1280));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('a conversation', () => {
  it('says a name once for a turn, and what an agent did under its own; a fold opens its calls, a call its diff', async () => {
    draw([said('1', ANA), { kind: 'calls', key: 't', at: AT + 2, calls: [call, edit] }, said('3')]);
    expect(all('turn')).toHaveLength(2);
    expect(screen.getAllByText('Scout')).toHaveLength(1);
    expect(get('tools').textContent).toMatch(/✓2 tool calls {2}Bash 1 · Edit 18s/);
    expect(all('call')).toHaveLength(0);
    await tap('tools');
    expect(all('call').map((x) => x.textContent)).toEqual([expect.stringMatching(/^Bashmake1 line/), expect.stringMatching(/^Edita\.ts\+1 −1/)]);
    await act(async () => { fireEvent.click(within(all('call')[1]).getByRole('button')); });
    expect(get('call-open').textContent).toBe('- old+ newok');
  });
  it('words are drawn as Markdown, deleted ones not at all, edited ones say so', () => {
    draw([said('1', RAVI, {}, { text: 'a **bold** word' }), said('2', RAVI, {}, { text: 'Secret', deleted: true }), said('3', RAVI, {}, { edited: true })]);
    expect(getComputedStyle(screen.getByText('bold').parentElement!).fontWeight).toBe('700');
    expect(screen.queryByText('Secret')).toBeNull();
    expect(screen.getByText('Taken back by who wrote it.')).toBeTruthy();
    expect(screen.getAllByText('edited')).toHaveLength(1);
  });
  it('says how far a message of mine has got, and offers to send one again that was not sent', async () => {
    const trail = (o: Partial<DeliveryTrail>): DeliveryTrail => ({ messageId: 'm', state: 'queued', steps: [], receivers: [], ...o });
    const at = new Date(AT * 1000).toISOString(), sent = msg('1', ANA), w = defaultWords;
    expect([deliveryWords(sent, null, w), deliveryWords(sent, trail({}), w), deliveryWords(sent, trail({ state: 'rejected', reason: 'the thread is closed' }), w), deliveryWords({ ...sent, status: 'sending' }, null, w)]).toEqual([null, '✓ accepted', '✕ rejected: the thread is closed', 'sending…']);
    expect(deliveryWords(sent, trail({ state: 'delivered', receivers: [{ receiver: 'x', state: 'delivered', at }] }), w)).toMatch(/^✓✓ handed over, \d\d:\d\d$|^✓✓ handed over, \w{3} \d\d:\d\d$/);
    expect(deliveryWords(sent, trail({ state: 'read', receivers: [{ receiver: 'x', state: 'read', at }] }), w)).toMatch(/^✓✓ read, /);
    const again = vi.fn(), failed: MessageView = { ...msg('2', ANA), status: 'failed', error: { word: 'network', reason: 'no connection', try: '' } };
    draw([{ kind: 'message', key: '2', at: AT, message: failed }], { onSendAgain: again });
    expect(get('delivery').textContent).toBe('✕ not sent: no connection');
    await tap('again-2');
    expect(again).toHaveBeenCalledWith(failed);
  });
  it('a delivery that was taken back says it waits again, and why', () => {
    const at = new Date(AT * 1000).toISOString(), trail: DeliveryTrail = { messageId: '1', state: 'queued', steps: ['queued', 'delivered', 'queued'], receivers: [{ receiver: 'x', state: 'queued', at, reason: 'nobody confirmed it' }] };
    draw([said('1', ANA, { trail })]);
    expect(get('delivery').textContent).toBe('✓ accepted, waiting to be handed over again: nobody confirmed it');
  });
  it('what may be out of date says so until it is read again, and is never called empty', () => {
    const r = draw([], { behind: true, empty: 'Nothing was said here yet.' });
    expect(get('behind').textContent).toMatch(/out of date/);
    expect(query('empty')).toBeNull();
    r.rerender(<ConversationProvider me={ANA}><Conversation rows={[said('1')]} /></ConversationProvider>);
    expect(query('behind')).toBeNull();
  });
  it('an empty one, one being read, one not read and one read in part are four things', () => {
    draw([], { empty: 'Nothing was said here yet.' });
    expect(get('empty').textContent).toBe('Nothing was said here yet.');
    cleanup();
    draw(null, { empty: 'Nothing was said here yet.' });
    expect(screen.getByText('Reading the conversation…')).toBeTruthy();
    expect(query('empty')).toBeNull();
    cleanup();
    draw(null, { error: 'the hub is away' });
    expect(get('error').textContent).toBe('the hub is away');
    expect(screen.queryByText('Reading the conversation…')).toBeNull();
    cleanup();
    draw([], { partly: 'A part was not read', empty: 'Nothing was said here yet.' });
    expect(get('partly').textContent).toBe('A part was not read');
    expect(query('empty')).toBeNull();
  });
  it('who is typing, what waits to be sent, the lines between days and before what is new', () => {
    draw([said('1', RAVI, { at: AT - 3 * 86400 }), said('2', RAVI), said('3', RAVI)], { typing: ['Ravi', 'Scout'], queued: ['On it'], queuedNote: 'waits', days: true, unreadAfter: 2 });
    expect(get('typing').textContent).toBe('Ravi, Scout are typing…');
    expect(get('queued').textContent).toBe('On itwaits');
    expect(all('day')).toHaveLength(2);
    expect(get('unread').textContent).toBe('New');
    expect(get('unread').compareDocumentPosition(screen.getByText('Words 3')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(get('unread').compareDocumentPosition(screen.getByText('Words 2')) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });
  it('a line of what was done leads where the app says; a row of the app\'s own is drawn as it is', async () => {
    const go = vi.fn();
    draw([{ kind: 'activity', key: 's', at: AT, icon: 'term', lead: 'started', text: ' another one', end: 'details ›', onPress: go }, { kind: 'own', key: 'o', at: AT + 1, render: () => <Text>Mine alone</Text> }, { kind: 'activity', key: 'b', at: AT + 2, text: 'could not be read', bare: true }]);
    expect(get('activity').textContent).toBe('started another onedetails ›');
    await tap('activity');
    expect(go).toHaveBeenCalledOnce();
    expect(screen.getByText('Mine alone')).toBeTruthy();
    expect(get('activity-bare').textContent).toBe('could not be read');
  });
});

describe('a transcript', () => {
  it('my words are at the right, the agent\'s plain, and what was handed over together is one box that opens', async () => {
    draw([said('1', SCOUT, { brief: true }), said('2'), said('3', RAVI, { place: '#app' }), said('4', RAVI, { place: 'Pictures' }, { kind: 'ask' }), said('5', ANA), { kind: 'note', key: 'n', at: AT + 6, text: 'Interrupted' }], { look: 'transcript' });
    expect(all('mine').map((x) => x.textContent?.replace(/\d\d:\d\d|[A-Z][a-z]{2} /g, ''))).toEqual(['Words 1', 'Words 5']);
    expect(all('said')).toHaveLength(1);
    expect(get('arrived').textContent).toMatch(/2 new messagesfrom 2 places, handed over together at this turn · the ask first/);
    expect(screen.queryByText('Words 3')).toBeNull();
    await tap('arrived');
    expect(screen.getByText('Words 3')).toBeTruthy();
    expect(get('note').textContent).toMatch(/^Interrupted · /);
  });
  it('opened at a moment, it says where that is, once what is before it was read', () => {
    const rows = [said('1'), said('100'), said('200')];
    draw(rows, { look: 'transcript', from: AT + 100, more: true });
    expect(query('from')).toBeTruthy();
    cleanup();
    draw(rows, { look: 'transcript', from: AT + 100 });
    expect(get('from').textContent).toMatch(/^From .*Words 100/);
    expect(get('from').textContent).not.toMatch(/Words 1(?!00)/);
  });
  it('an agent it started says whether it runs, and opens to its call', async () => {
    const agent: SubAgent = { key: 'a', at: AT, kind: 'Reviewer', about: 'Read the change', state: 'running', background: true, took: null, call };
    draw([{ kind: 'agent', key: 'a', at: AT, agent }], { look: 'transcript' });
    expect(get('agent').textContent).toContain('running in the background');
    await act(async () => { fireEvent.click(within(get('agent')).getByRole('button')); });
    expect(all('call')).toHaveLength(1);
  });
});

describe('a thread', () => {
  const root = said('1', RAVI, { replies: [msg('3', SCOUT), msg('4', RAVI), msg('5', ANA)] });
  it('a message says how many replied, who and when; a press leads there, and what is no message has no such line', async () => {
    const open = vi.fn();
    draw([root, said('2', SCOUT, { loose: true })], { onOpenThread: open });
    expect(get('replies-1').textContent).toMatch(/3 replies.*Scout, Ravi and 1 more· .*\d\d:\d\d$/);
    await tap('replies-1');
    expect(open).toHaveBeenLastCalledWith('1');
    expect(query('message-2')).toBeNull();
  });
  it('a pointer on a message shows its buttons, a right click its menu; a narrow screen has the button to reply always', async () => {
    const open = vi.fn(), copy = vi.fn();
    draw([said('1', RAVI)], { onOpenThread: open, onCopyLink: copy });
    expect(query('reply-1')).toBeNull();
    fireEvent.mouseEnter(get('message-1').firstElementChild!);
    fireEvent.mouseOver(get('message-1').firstElementChild!);
    await tap('reply-1');
    expect(open).toHaveBeenCalledWith('1');
    fireEvent.contextMenu(get('message-1'), { clientX: 40, clientY: 50 });
    await act(async () => { fireEvent.click(await screen.findByTestId(id('link-1'))); });
    expect(copy).toHaveBeenCalledWith('1');
    cleanup();
    wide(390);
    draw([said('1', RAVI)], { onOpenThread: open });
    expect(get('reply-1')).toBeTruthy();
  });
  it('a reply whose message is not here leads to its thread; a message on its way cannot be replied to', async () => {
    const open = vi.fn();
    wide(390);
    draw([said('8', RAVI, { under: '0' }), { kind: 'message', key: '9', at: AT + 9, message: { ...msg('9', ANA), status: 'sending' } }], { onOpenThread: open });
    await tap('under-8');
    expect(open).toHaveBeenCalledWith('0');
    expect(query('reply-9')).toBeNull();
  });
  const pane = (o: Partial<Parameters<typeof ThreadPane>[0]> = {}) => render(<ConversationProvider me={ANA}><ThreadPane root={root} replies={[said('3'), said('4', RAVI)]} where="# app" onClose={() => undefined} onCopyLink={() => undefined} {...o}><Text>the box</Text></ThreadPane></ConversationProvider>);
  it('has the message, its replies and a box; at the side it closes, over the whole screen it goes back', async () => {
    const close = vi.fn();
    pane({ onClose: close });
    expect(get('thread-sub').textContent).toBe('# app · 2 replies');
    for (const t of ['Words 1', 'Words 3', 'Words 4', 'the box']) expect(screen.getByText(t)).toBeTruthy();
    // The message says nothing of its replies here: they are under it.
    expect(query('replies-1')).toBeNull();
    expect(getComputedStyle(get('thread')).width).toBe('400px');
    await tap('thread-close');
    cleanup();
    pane({ full: true, onClose: close, replies: [] });
    expect(getComputedStyle(get('thread')).position).toBe('absolute');
    expect(get('thread-count').textContent).toBe('No replies yet');
    await tap('thread-back');
    expect(close).toHaveBeenCalledTimes(2);
  });
  it('offers no thread inside the thread, also when the app hands over all it has', () => {
    wide(390);
    const all = { onOpenThread: vi.fn(), onCopyLink: vi.fn() };
    pane({ ...all, full: true });
    expect(query('reply-3')).toBeNull();
    expect(get('message-3')).toBeTruthy();
  });
  it('with no message drawn, its replies are, and it says why; further back or failed, it reads on or tries again; a box when one may write', async () => {
    const again = vi.fn();
    pane({ root: null });
    expect(get('thread-none').textContent).toBe('Reading the thread…');
    expect(screen.getByText('Words 3')).toBeTruthy();
    expect(get('thread-sub').textContent).toBe('# app · 2 replies');
    expect(screen.queryByText('the box')).toBeNull();
    expect(query('thread-again')).toBeNull();
    cleanup();
    pane({ root: null, found: { state: 'gone' } });
    expect(get('thread-none').textContent).toBe('The message this thread is under is not here any more.');
    cleanup();
    pane({ root: null, found: { state: 'further' }, onAgain: again });
    expect(get('thread-again').textContent).toBe('Read on');
    await tap('thread-again');
    cleanup();
    pane({ root: null, found: { state: 'failed', why: 'the hub is away' }, onAgain: again });
    expect(get('thread-none').textContent).toBe('The message this thread is under could not be read: the hub is away');
    await tap('thread-again');
    expect(again).toHaveBeenCalledTimes(2);
    cleanup();
    pane({ root: null, found: { state: 'there' }, message: '1' });
    expect(get('thread-none').textContent).toBe('It is under something that is not shown here.');
    expect(screen.getByText('the box')).toBeTruthy();
    expect(get('thread-link')).toBeTruthy();
    cleanup();
    pane({ canWrite: false });
    expect(screen.queryByText('the box')).toBeNull();
  });
  it("under a row the app draws, that row is the thread's head", () => {
    pane({ root: { kind: 'own', key: 'u1', at: AT, render: () => <Text>release #41 failed</Text> }, message: 'u1' });
    expect(screen.getByText('release #41 failed')).toBeTruthy();
    expect(query('thread-none')).toBeNull();
    expect(screen.getByText('the box')).toBeTruthy();
  });
});

describe('a question', () => {
  const show = (a: OpenAsk, answer = vi.fn(async (): Promise<unknown> => undefined), o: object = {}) => { render(<Question ask={a} onAnswer={answer} {...o} />); return answer; };
  const type = (name: string, text: string) => fireEvent.change(get(name), { target: { value: text } });
  it('with options is answered by a press, once', async () => {
    const answer = show(openAsk({ choices: ['Map', 'List'] }));
    await tap('ask-option-a1-Map');
    expect(answer).toHaveBeenCalledWith({ kind: 'option', id: 'Map', label: 'Map' });
    // Sent, it stays busy until it leaves: a second press sends nothing.
    await tap('ask-option-a1-List');
    expect(answer).toHaveBeenCalledOnce();
  });
  it('for a yes is approved, or declined with a word why', async () => {
    const answer = show(openAsk({}, { kind: 'approval' }));
    await tap('ask-decline-a1');
    type('ask-words-a1', 'tests are red');
    await tap('ask-decline-send-a1');
    expect(answer).toHaveBeenLastCalledWith({ kind: 'decline', words: 'tests are red' });
    cleanup();
    const yes = show(openAsk({}, { kind: 'approval' }));
    await tap('ask-approve-a1');
    expect(yes).toHaveBeenCalledWith({ kind: 'approve' });
  });
  it('an answer thought better of, or refused, can be given again; refused, it says why', async () => {
    const answer = show(openAsk({}, { kind: 'approval' }), vi.fn<() => Promise<unknown>>().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('you may not answer this')));
    await tap('ask-approve-a1');
    expect(query('ask-error-a1')).toBeNull();
    await tap('ask-approve-a1');
    expect(get('ask-error-a1').textContent).toBe('you may not answer this');
    await tap('ask-approve-a1');
    expect(answer).toHaveBeenCalledTimes(3);
  });
  it('with no choices takes words, and not none', async () => {
    const answer = show(openAsk());
    await tap('ask-answer-a1');
    await tap('ask-words-send-a1');
    expect(answer).not.toHaveBeenCalled();
    type('ask-words-a1', 'the hub alone');
    await tap('ask-words-send-a1');
    expect(answer).toHaveBeenCalledWith({ kind: 'words', words: 'the hub alone' });
  });
  it('with a form is sent when what it needs is given, as its schema has it; away from its place it leads there', async () => {
    const form = { type: 'object', required: ['region'], properties: { region: { type: 'string' }, nodes: { type: 'integer' }, track: { enum: ['testers', 'everyone'], default: 'testers' } } };
    const answer = show(openAsk({ form }));
    await tap('ask-fields-send-a1');
    expect(answer).not.toHaveBeenCalled();
    type('ask-field-a1-region', 'eu');
    type('ask-field-a1-nodes', '3');
    await tap('ask-field-a1-track-everyone');
    await tap('ask-fields-send-a1');
    expect(answer).toHaveBeenCalledWith({ kind: 'fields', values: { region: 'eu', nodes: '3', track: 'everyone' }, content: { region: 'eu', nodes: 3, track: 'everyone' } });
    cleanup();
    const go = vi.fn();
    show(openAsk({ form }), undefined, { onOpen: go });
    expect(get('ask-fill-a1').textContent).toBe('Fill 3 fields');
    await tap('ask-fill-a1');
    expect(go).toHaveBeenCalled();
  });
  it('put aside, it says what that means and can be brought back; what is to be known first is said', async () => {
    const aside = vi.fn(), back = vi.fn();
    show(openAsk({}, { notice: 'No phone was told of it.' }), undefined, { onPutAside: aside });
    expect(get('ask-notice-a1').textContent).toBe('No phone was told of it.');
    await tap('ask-aside-a1');
    expect(aside).toHaveBeenCalled();
    cleanup();
    show(openAsk({}, { aside: { words: 'Put aside, unanswered.', back } }));
    await tap('ask-back-a1');
    expect(back).toHaveBeenCalled();
    expect(query('ask-answer-a1')).toBeNull();
  });
  it('whose time ends while it is on screen takes no answer any more', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-20T11:59:58Z') });
    show(openAsk({ choices: ['Map'], expiresAt: '2026-12-20T12:00:00Z' }));
    expect(get('ask-option-a1-Map')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(query('ask-option-a1-Map')).toBeNull();
    expect(get('ask-expired-a1').textContent).toBe('The time to answer this is over.');
  });
  it('that stands at no message is a card of its own, answered there, in both looks', async () => {
    for (const look of ['conversation', 'transcript'] as const) {
      const answer = vi.fn(async () => undefined);
      draw([said('1'), { kind: 'ask', key: 'ask-a1', at: AT + 1, ask: openAsk({ messageId: undefined, choices: ['Map'] }) }], { look, onAnswer: answer });
      expect(get('ask-card').textContent).toContain('◆ Map or list?');
      await tap('ask-option-a1-Map');
      expect(answer).toHaveBeenCalledOnce();
      cleanup();
    }
  });
  it('stands in its message, and a conversation with no way to answer shows none', async () => {
    const answer = vi.fn(async () => undefined), rows: Row[] = [said('1', SCOUT, { ask: openAsk({ choices: ['Map'] }) })];
    draw(rows, { onAnswer: answer });
    await tap('ask-option-a1-Map');
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ ask: expect.objectContaining({ key: 'a1' }) }), { kind: 'option', id: 'Map', label: 'Map' });
    cleanup();
    draw(rows);
    expect(query('ask-a1')).toBeNull();
  });
});

describe('the scroll', () => {
  const metrics = (el: HTMLElement, top: number, room = 400, high = 2000) => { for (const [k, v] of Object.entries({ scrollTop: top, offsetHeight: room, clientHeight: room, scrollHeight: high, scrollWidth: 300, offsetWidth: 300 })) Object.defineProperty(el, k, { configurable: true, writable: true, value: v }); };
  it('reads older ones near the top, once while they come, and shows the way back down', async () => {
    let come: () => void = () => undefined;
    const earlier = vi.fn(() => new Promise<void>((r) => { come = r; }));
    render(<ConversationScroll onEarlier={earlier}><Text>rows</Text></ConversationScroll>);
    const el = get('scroll');
    // The first one tells the room and the rows; then one scrolls.
    for (const top of [1600, 900, 40, 20]) { metrics(el, top); await act(async () => { fireEvent.scroll(el); await new Promise((r) => setTimeout(r, 120)); }); }
    expect(earlier).toHaveBeenCalledOnce();
    expect(get('newest').textContent).toBe('The newest ↓');
    await act(async () => come());
  });
  it('goes to a row a link named and marks it for a moment', async () => {
    const was = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')!;
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get(this: HTMLElement) { return this.textContent?.includes('Words 2') && this.dataset.testid === id('marked') ? 700 : 0; } });
    vi.useFakeTimers();
    render(<ConversationProvider><ConversationScroll mark="2"><Conversation rows={[said('1'), said('2', RAVI)]} /></ConversationScroll></ConversationProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    expect(get('marked').textContent).toContain('Words 2');
    expect(get('marked').textContent).not.toContain('Words 1');
    // What is before it stays in sight.
    expect(get('scroll').scrollTop).toBe(610);
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(query('marked')).toBeNull();
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', was);
  });
});

describe('the bar over the box', () => {
  const agent = (key: string, state: SubAgent['state']): SubAgent => ({ key, at: AT, kind: 'Explore', about: `Look ${key}`, state, background: true, took: null, call });
  it('counts what works, says what runs, opens its agents and interrupts; with nothing at work there is none', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const stop = vi.fn();
    const bar = (o: object) => <WorkingBar working since={1_800_000_000 - 134} now="Bash · make" agents={[agent('1', 'running'), agent('2', 'done')]} name="Scout" onInterrupt={stop} {...o} />;
    const r = render(bar({}));
    expect(get('working').textContent).toBe('Working2m 14s1/2 agents running ⌄Bash · make■ Interrupt');
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(get('working-for').textContent).toBe('2m 17s');
    await tap('interrupt');
    expect(stop).toHaveBeenCalledOnce();
    await tap('agents');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(get('agents-2').textContent).toBe('Look 2done');
    r.rerender(bar({ working: false, since: null, onInterrupt: undefined }));
    expect(get('working').textContent).toMatch(/^In the background1\/2 agents running ⌄Bash · make$/);
    r.rerender(bar({ working: false, agents: [agent('2', 'done')] }));
    expect(query('working')).toBeNull();
  });
});

describe('what the app gives', () => {
  it('its colours, its weights, its faces, its names, its words and its test ids', () => {
    render(
      <DistriThemeProvider theme={{ conversation: { text: 'rgb(1, 2, 3)' }, fonts: { weight: (w) => ({ fontFamily: w === '700' ? 'Georgia' : 'Arial' }) } }}>
        <ConversationProvider testID={(n) => `app-${n}`} words={{ replies: (n) => `${n} antworten` }} member={(m) => (m === RAVI.id ? { id: m, handle: 'ravi', kind: 'person', name: 'Ravi S.' } : undefined)} renderFace={(w, size) => <Text>{`[${w.name}/${size}]`}</Text>}>
          <Conversation rows={[said('1', RAVI, { replies: [msg('2', SCOUT)] })]} />
        </ConversationProvider>
      </DistriThemeProvider>,
    );
    const name = screen.getByText('Ravi S.');
    expect(getComputedStyle(name).color).toBe('rgb(1, 2, 3)');
    expect(name.style.fontFamily).toBe('Georgia');
    expect(screen.getByText('[Ravi S./28]')).toBeTruthy();
    expect(screen.getByTestId('app-replies-1').textContent).toContain('1 antworten');
  });
  it('nothing at all, and it still draws', async () => {
    render(<Conversation rows={[said('1', RAVI)]} />);
    await waitFor(() => expect(screen.getByText('Words 1')).toBeTruthy());
  });
});
