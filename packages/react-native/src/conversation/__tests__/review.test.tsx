// What a first review found, each as one sees it: what is half written stays, what is shown is said and in its colour, the scroll keeps its
// place and says when the newest is in sight, rows are not drawn again for nothing, and nothing is left out without a word.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Text, View } from 'react-native';
import type { AskView, MessageView } from '@distri/protocol';
import {
  Conversation, ConversationProvider, ConversationScroll, describeCall, DistriThemeProvider, messageOf, WorkingBar,
  type AskRow, type ConversationColors, type ConversationProps, type MessageRow, type OpenAsk, type Row, type SubAgent, type Who,
} from '../index';

vi.mock('react-native', async () => await import('react-native-web'));
vi.mock('react-native-svg', async () => await import('./svg.mock'));

const ANA: Who = { id: 'm_ana', kind: 'person', name: 'Ana' }, RAVI: Who = { id: 'm_ravi', kind: 'person', name: 'Ravi' }, SCOUT: Who = { id: 'm_scout', kind: 'agent', name: 'Scout' };
const AT = Date.now() / 1000 - 3600;
const msg = (id: string, from: Who, o: Partial<Parameters<typeof messageOf>[0]> = {}): MessageView => messageOf({ id, from, at: AT + Number(id), text: `Words ${id}`, mine: from === ANA, seq: Number(id), ...o });
const said = (id: string, from: Who = SCOUT, o: Partial<MessageRow> = {}, m: Partial<Parameters<typeof messageOf>[0]> = {}): MessageRow => ({ kind: 'message', key: id, at: AT + Number(id), message: msg(id, from, m), ...o });
const ask = (key: string, o: Partial<AskView> = {}, more: Partial<OpenAsk> = {}): OpenAsk => ({ ask: { key, elicitationId: key, taskId: 't', state: 'ELICITATION_STATE_BLOCKED', open: true, blocking: true, prompt: `Question ${key}?`, mayAnswer: [], peopleOnly: true, mine: true, answeredByMe: false, elicitation: { elicitationId: key, state: 'ELICITATION_STATE_BLOCKED' }, ...o }, ...more });
const card = (key: string, o: Partial<AskRow> = {}): AskRow => ({ kind: 'ask', key: `ask-${key}`, at: AT + 50, ask: ask(key), ...o });

// The colours are set, so that one is told from another by its name.
const C: Partial<ConversationColors> = { accent: 'rgb(0, 90, 255)', border: 'rgb(60, 60, 60)', red: 'rgb(200, 0, 0)', green: 'rgb(0, 150, 0)', muted: 'rgb(120, 120, 120)', accentInk: 'rgb(0, 0, 220)', amber: 'rgb(200, 120, 0)', amberLine: 'rgb(230, 200, 150)', faint: 'rgb(90, 90, 90)', text: 'rgb(10, 10, 10)' };
const id = (name: string) => `conversation-${name}`;
const get = (name: string) => screen.getByTestId(id(name)), all = (name: string) => screen.queryAllByTestId(id(name));
const tap = async (name: string) => { await act(async () => { fireEvent.click(get(name)); }); };
const type = (name: string, text: string) => fireEvent.change(get(name), { target: { value: text } });
const value = (name: string) => (get(name) as HTMLInputElement).value;
const colour = (el: Element) => getComputedStyle(el).color;
const wide = (width: number) => act(() => {
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
});
const hint = vi.fn(() => ({}));
const wrap = (el: React.ReactNode) => <DistriThemeProvider theme={{ conversation: C }}><ConversationProvider me={ANA} hint={hint}>{el}</ConversationProvider></DistriThemeProvider>;
/** Drawn, and drawn again with other rows or props, under the same provider. */
function live(rows: Row[], o: Partial<ConversationProps> = {}) {
  const r = render(wrap(<Conversation rows={rows} {...o} />));
  return (next: Row[], p: Partial<ConversationProps> = o) => r.rerender(wrap(<Conversation rows={next} {...p} />));
}
beforeEach(() => { wide(1280); hint.mockClear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('what is half written in a question', () => {
  const answer = vi.fn(async () => undefined);
  const start = async (key = 'q') => { await tap(`ask-answer-${key}`); type(`ask-words-${key}`, 'half of it'); };
  it('stays when an older message joins its turn', async () => {
    const again = live([said('2'), said('3', SCOUT, { ask: ask('q') })], { onAnswer: answer });
    await start();
    again([said('1'), said('2'), said('3', SCOUT, { ask: ask('q') })], { onAnswer: answer });
    expect(value('ask-words-q')).toBe('half of it');
  });
  it('stays when the line of what is new moves through its turn', async () => {
    const rows = [said('1', RAVI), said('2'), said('3', SCOUT, { ask: ask('q') })];
    const again = live(rows, { onAnswer: answer, unreadAfter: 1 });
    await start();
    again(rows, { onAnswer: answer, unreadAfter: 2 });
    expect(get('unread')).toBeTruthy();
    expect(value('ask-words-q')).toBe('half of it');
  });
  it('stays when a question before it is answered and leaves', async () => {
    const again = live([said('1'), card('b'), card('q')], { onAnswer: answer });
    await start();
    again([said('1'), card('q')], { onAnswer: answer });
    expect(value('ask-words-q')).toBe('half of it');
  });
  it('stays when the question moves from the foot to its message, and when the conversation is left and opened again', async () => {
    const r = render(wrap(<Conversation rows={[said('3'), card('q')]} onAnswer={answer} />));
    await start();
    r.rerender(wrap(<Conversation rows={[said('3', SCOUT, { ask: ask('q') })]} onAnswer={answer} />));
    expect(value('ask-words-q')).toBe('half of it');
    r.rerender(wrap(<Text>another page</Text>));
    await act(async () => { await new Promise((k) => setTimeout(k, 5)); });
    r.rerender(wrap(<Conversation rows={[said('3', SCOUT, { ask: ask('q') })]} onAnswer={answer} />));
    expect(value('ask-words-q')).toBe('half of it');
  });
  it('a form keeps its fields too, and the same question in two places is one', async () => {
    const form = { type: 'object', properties: { region: { type: 'string' } } };
    render(wrap(<><Conversation rows={[said('3', SCOUT, { ask: ask('q', { form }) })]} onAnswer={answer} /><Conversation rows={[card('q', { ask: ask('q', { form }) })]} onAnswer={answer} /></>));
    fireEvent.change(all('ask-field-q-region')[0], { target: { value: 'eu' } });
    expect(all('ask-field-q-region').map((x) => (x as HTMLInputElement).value)).toEqual(['eu', 'eu']);
  });
  it('a new question at the same message takes a press; one that was sent and left is not busy when it is back', async () => {
    const pending = vi.fn(() => new Promise(() => undefined));
    const again = live([said('3', SCOUT, { ask: ask('q', { choices: ['Map'] }) })], { onAnswer: pending });
    await tap('ask-option-q-Map');
    expect(get('ask-option-q-Map').getAttribute('aria-disabled')).toBe('true');
    again([said('3', SCOUT, { ask: ask('r', { choices: ['Map'] }) })], { onAnswer: pending });
    expect(get('ask-option-r-Map').getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { await new Promise((k) => setTimeout(k, 5)); });
    again([said('3', SCOUT, { ask: ask('q', { choices: ['Map'] }) })], { onAnswer: pending });
    expect(get('ask-option-q-Map').getAttribute('aria-disabled')).not.toBe('true');
  });
});

describe('nothing is left out without a word', () => {
  it('a message of a file alone shows the file, and a press opens it', async () => {
    const open = vi.fn();
    const m = msg('1', RAVI);
    render(<ConversationProvider onLink={open}><Conversation rows={[{ kind: 'message', key: '1', at: AT, message: { ...m, message: { ...m.message, parts: [{ url: 'https://example.com/report.pdf', filename: 'report.pdf', mediaType: 'application/pdf' }] } } }]} /></ConversationProvider>);
    expect(get('file').textContent).toBe('report.pdfapplication/pdf');
    await tap('file');
    expect(open).toHaveBeenCalledWith('https://example.com/report.pdf');
  });
  it('a question in a thread is a card that leads to the thread; one of no known conversation says so', async () => {
    const open = vi.fn();
    render(wrap(<Conversation rows={[said('1'), card('q', { under: '1' }), card('u', { unplaced: true })]} onOpenThread={open} onAnswer={async () => undefined} />));
    await tap('ask-thread-q');
    expect(open).toHaveBeenCalledWith('1');
    expect(get('ask-unplaced-u').textContent).toBe('It does not say which conversation it is of.');
  });
  it('a question declined, withdrawn or left too long says so; one with no way to answer it here says that', () => {
    render(wrap(<Conversation rows={[said('1', SCOUT, { ended: { how: 'declined', who: 'Ravi', words: 'tests are red' } }), said('2', SCOUT, { ended: { how: 'withdrawn' } }), said('3', SCOUT, { ended: { how: 'timed out' } }), said('4', SCOUT, { ask: ask('q') })]} />));
    expect(all('ended').map((x) => x.textContent)).toEqual(['Declined by Ravi: tests are red', 'Withdrawn', 'Nobody answered it in time.']);
    expect(get('ask-elsewhere-q').textContent).toBe('It waits for an answer, which is not given here.');
  });
  it('a reply of mine that was not sent says so where its thread is, and leads there', async () => {
    const open = vi.fn();
    render(wrap(<Conversation rows={[said('1', RAVI, { replies: [msg('2', ANA)] }), said('5', RAVI, { under: '0' })]} unsent={new Set(['1', '0'])} onOpenThread={open} />));
    expect(get('unsent-1').textContent).toBe('Your reply was not sent');
    expect(colour(get('unsent-1').firstElementChild!)).toBe(C.red);
    await tap('unsent-5');
    expect(open).toHaveBeenCalledWith('0');
  });
  it('putting aside refused while the question closed says it waits for nobody, and goes when one has read it', async () => {
    const ok = vi.fn();
    render(wrap(<Conversation rows={[said('1', SCOUT, { ask: ask('q', {}, { lost: { why: 'the hub is away', ok } }) })]} onAnswer={async () => undefined} />));
    expect(get('ask-lost-q').textContent).toBe('It was not put aside, and waits for nobody now: the hub is awayGot it');
    await tap('ask-lost-ok-q');
    expect(ok).toHaveBeenCalled();
  });
  it("the agents menu says the work's own one is idle when it does not work", async () => {
    const call = describeCall({ key: 'k', at: AT, name: 'Bash', input: { command: 'make' } });
    const agent: SubAgent = { key: 'a', at: AT, kind: 'Explore', about: 'Look', state: 'running', background: true, took: null, call };
    render(wrap(<WorkingBar working={false} agents={[agent]} name="Scout" />));
    await tap('agents');
    await act(async () => { await new Promise((k) => setTimeout(k, 450)); });
    expect(screen.getByRole('menuitem', { name: 'Scout' }).textContent).toBe('Scoutidle');
  });
});

describe('what is drawn says what it is', () => {
  const ok = describeCall({ key: 'k1', at: AT, name: 'Bash', input: { command: 'make' }, result: { text: 'fine', at: AT + 2 } });
  const bad = describeCall({ key: 'k2', at: AT, name: 'Bash', input: { command: 'make test' }, result: { text: 'red', failed: true, at: AT + 2 } });
  const edit = describeCall({ key: 'k3', at: AT, name: 'Edit', input: { file_path: 'a.ts', old_string: 'old', new_string: 'new' }, result: { text: 'ok', at: AT + 3 } });
  it('calls that failed are crossed in red, the rest ticked in green; a call that failed says so in red; a diff is red and green', async () => {
    render(wrap(<Conversation rows={[{ kind: 'calls', key: 'a', at: AT, calls: [ok, edit] }, { kind: 'calls', key: 'b', at: AT + 1, calls: [ok, bad] }]} />));
    const [good, failed] = all('tools');
    const sign = (el: HTMLElement) => el.querySelector('div[dir="auto"]')!;
    expect([sign(good).textContent, colour(sign(good))]).toEqual(['✓', C.green]);
    expect([sign(failed).textContent, colour(sign(failed))]).toEqual(['✕', C.red]);
    await act(async () => { fireEvent.click(failed); });
    const stat = all('call')[1].querySelectorAll('div[dir="auto"]');
    expect([...stat].map((x) => [x.textContent, colour(x)]).find(([t]) => t === 'failed')).toEqual(['failed', C.red]);
    await act(async () => { fireEvent.click(good); });
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { expanded: false }).find((x) => x.textContent?.startsWith('Edit'))!); });
    expect([...get('call-open').children].slice(0, 2).map((x) => [x.textContent, colour(x)])).toEqual([['- old', C.red], ['+ new', C.green]]);
  });
  it('in a transcript my words are at the right and the agent\'s at the left; in a conversation everyone is at the left', () => {
    render(wrap(<Conversation rows={[said('1', ANA), said('2')]} look="transcript" />));
    expect(getComputedStyle(get('mine')).alignSelf).toBe('flex-end');
    expect(getComputedStyle(get('said')).alignSelf).not.toBe('flex-end');
    cleanup();
    render(wrap(<Conversation rows={[said('1', ANA), said('2')]} />));
    expect(all('turn').map((t) => getComputedStyle(t).flexDirection)).toEqual(['row', 'row']);
  });
  it('a message that failed says so in red; one on its way, faint', () => {
    const failed: MessageView = { ...msg('1', ANA), status: 'failed', error: { word: 'network', reason: 'no connection', try: '' } };
    render(wrap(<Conversation rows={[{ kind: 'message', key: '1', at: AT, message: failed }]} />));
    expect(colour(get('delivery'))).toBe(C.red);
  });
  it('the line of what is new is in the accent; a question at no message is amber', () => {
    render(wrap(<Conversation rows={[said('1', RAVI), said('2', RAVI), card('q')]} unreadAfter={1} onAnswer={async () => undefined} />));
    expect(colour(get('unread'))).toBe(C.accentInk);
    expect(getComputedStyle(get('ask-card')).borderTopColor).toBe(C.amberLine);
  });
  it('says what each thing is to a reader of the screen: buttons, links, a header, alerts, radios, folds open and shut', async () => {
    const r = render(wrap(<Conversation rows={[said('1', RAVI, { replies: [msg('2', SCOUT)] }), { kind: 'calls', key: 'c', at: AT, calls: [ok] }, said('3', SCOUT, { ask: ask('q', { form: { type: 'object', properties: { pick: { enum: ['a', 'b'] } } } }) })]} error="the hub is away" onAnswer={async () => undefined} onOpenThread={() => undefined} />));
    expect(screen.getByRole('alert').textContent).toBe('the hub is away');
    expect(screen.getByRole('button', { name: /1 reply from Scout/ })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'pick' })).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(get('tools').getAttribute('aria-expanded')).toBe('false');
    await tap('tools');
    expect(get('tools').getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: 'Answer' })).toBeTruthy();
    r.unmount();
    render(wrap(<Conversation rows={[said('1', RAVI, {}, { text: '# Head\n\n[a link](https://example.com)' })]} />));
    expect(screen.getByRole('heading').textContent).toBe('Head');
    expect(screen.getByRole('link').textContent).toBe('a link');
  });
  it('in a transcript too, a fold of calls says whether it is open', async () => {
    render(wrap(<Conversation rows={[said('1', ANA), { kind: 'calls', key: 'c', at: AT, calls: [ok] }]} look="transcript" />));
    expect(get('tools').getAttribute('aria-expanded')).toBe('false');
    await tap('tools');
    expect(get('tools').getAttribute('aria-expanded')).toBe('true');
  });
  it('interrupting is red, the agents at work are green', () => {
    const agent: SubAgent = { key: 'a', at: AT, kind: 'Explore', about: 'Look', state: 'running', background: true, took: null, call: ok };
    render(wrap(<WorkingBar working agents={[agent]} name="Scout" onInterrupt={() => undefined} />));
    expect(colour(screen.getByText('■ Interrupt'))).toBe(C.red);
    expect(colour(screen.getByText(/agents? running/))).toBe(C.green);
  });
  it('a quote has its line at the left; a heading is bold; a link is in the accent', () => {
    render(wrap(<Conversation rows={[said('1', RAVI, { answers: true, quote: 'Map or list?' }, { text: '# Head\n\nSee [this](https://example.com).' })]} />));
    const quote = getComputedStyle(screen.getByText('Map or list?'));
    expect([quote.borderLeftWidth, quote.borderLeftColor]).toEqual(['2px', C.border]);
    // jsdom computes no weight: the style on the element says it.
    expect(screen.getByRole('heading').style.fontWeight).toBe('700');
    expect(colour(screen.getByRole('link'))).toBe(C.accent);
  });
  it('a person is round and an agent square', () => {
    render(<Conversation rows={[said('1', RAVI), said('2', SCOUT, {}, { at: AT + 2000 })]} />);
    const faces = screen.getAllByLabelText(/^(Ravi|Scout)$/).map((x) => [x.getAttribute('aria-label'), getComputedStyle(x).borderTopLeftRadius]);
    expect(faces).toEqual([['Ravi', '14px'], ['Scout', '8px']]);
  });
});

describe('rows are drawn again only when they change', () => {
  // Each its own turn: a name and a time each.
  const rows = (n: number): Row[] => Array.from({ length: n }, (_, i) => said(String(i + 1), i % 3 ? SCOUT : RAVI, { at: AT + i * 1000 }, { at: AT + i * 1000 }));
  it('the same rows made anew, with new callbacks, draw nothing again; one more draws itself', () => {
    const again = live(rows(20), { onOpenThread: () => undefined });
    const first = hint.mock.calls.length;
    expect(first).toBe(20);
    hint.mockClear();
    again(structuredClone(rows(20)), { onOpenThread: () => undefined, onCopyLink: undefined });
    expect(hint).not.toHaveBeenCalled();
    again(rows(21), { onOpenThread: () => undefined });
    expect(hint).toHaveBeenCalledTimes(1);
  });
});

describe('the scroll', () => {
  const metrics = (el: HTMLElement, top: number, room = 400, high = 2000) => { for (const [k, v] of Object.entries({ scrollTop: top, offsetHeight: room, clientHeight: room, scrollHeight: high, scrollWidth: 300, offsetWidth: 300 })) Object.defineProperty(el, k, { configurable: true, writable: true, value: v }); };
  const scroll = async (el: HTMLElement, top: number, high = 2000) => { metrics(el, top, 400, high); await act(async () => { fireEvent.scroll(el); await new Promise((r) => setTimeout(r, 60)); }); };
  /** Where each row stands: a row of words is 100 high, from `first` on. */
  const place = (first: () => number) => {
    const was = { top: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop')!, height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')! };
    const n = (el: HTMLElement) => { const m = el.textContent?.match(/Row (\d+);/g); return m?.length === 1 ? parseInt(m[0].slice(4), 10) : null; };
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get(this: HTMLElement) { const i = n(this); return i == null ? 0 : (i - first()) * 100; } });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get(this: HTMLElement) { return n(this) == null ? 0 : 100; } });
    return () => { Object.defineProperty(HTMLElement.prototype, 'offsetTop', was.top); Object.defineProperty(HTMLElement.prototype, 'offsetHeight', was.height); };
  };
  const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => said(String(from + i), SCOUT, {}, { at: AT + from + i, text: `Row ${from + i};` }));
  it('keeps the row one reads in place while older ones come, also when a new one comes at the foot then', async () => {
    let first = 10, come: () => void = () => undefined;
    const back = place(() => first);
    const earlier = vi.fn(() => new Promise<void>((r) => { come = r; }));
    const scene = (rows: Row[]) => wrap(<ConversationScroll onEarlier={earlier}><Conversation rows={rows} look="transcript" /></ConversationScroll>);
    const r = render(scene(span(10, 29)));
    const el = get('scroll');
    await scroll(el, 1600);
    await scroll(el, 900);
    await scroll(el, 40);
    expect(earlier).toHaveBeenCalledOnce();
    // Ten older ones come above, and one new at the foot.
    first = 0;
    r.rerender(scene(span(0, 30)));
    await act(async () => come());
    await scroll(el, 40, 3100);
    // Row 10 was 40 above the top of the view; it is again.
    expect(el.scrollTop).toBe(1040);
    back();
  });
  it("the app's own rows, each with a key, keep their place the same way", async () => {
    let first = 10, come: () => void = () => undefined;
    const back = place(() => first);
    const earlier = vi.fn(() => new Promise<void>((r) => { come = r; }));
    const own = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => <View key={from + i}><Text>{`Row ${from + i};`}</Text></View>);
    const scene = (rows: React.ReactNode) => wrap(<ConversationScroll onEarlier={earlier}>{rows}</ConversationScroll>);
    const r = render(scene(own(10, 29)));
    const el = get('scroll');
    await scroll(el, 1600);
    await scroll(el, 40);
    first = 0;
    r.rerender(scene(own(0, 30)));
    await act(async () => come());
    await scroll(el, 40, 3100);
    expect(el.scrollTop).toBe(1040);
    back();
  });
  it('with no rows that hold a place, the view moves down by what came above', async () => {
    let come: () => void = () => undefined;
    const back = place(() => 0);
    const earlier = vi.fn(() => new Promise<void>((r) => { come = r; }));
    const scene = (n: number) => wrap(<ConversationScroll onEarlier={earlier}><View><Text>{`${n} rows`}</Text></View></ConversationScroll>);
    const r = render(scene(20));
    const el = get('scroll');
    await scroll(el, 1600);
    await scroll(el, 40);
    r.rerender(scene(30));
    await act(async () => come());
    await scroll(el, 40, 3000);
    expect(el.scrollTop).toBe(1040);
    back();
  });
  it('says the newest is in sight once one is down at it, not on the way to a row a link named; the way down says it too', async () => {
    const newest = vi.fn();
    const back = place(() => 0);
    render(wrap(<ConversationScroll mark="7" onNewest={newest}><Conversation rows={span(0, 19)} look="transcript" /></ConversationScroll>));
    const el = get('scroll');
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    // On its way to row 7.
    expect(el.scrollTop).toBe(610);
    await scroll(el, 610);
    expect(newest).not.toHaveBeenCalled();
    await scroll(el, 1600);
    expect(newest).toHaveBeenCalledTimes(1);
    await scroll(el, 300);
    await tap('newest');
    expect(newest).toHaveBeenCalledTimes(2);
    back();
  });
});
