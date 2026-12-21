// What is worked out before anything is drawn: the rows, the turns, the calls, the answers, the times.
import { describe, expect, it } from 'vitest';
import type { AskView, DeliveryTrail, MessageView } from '@distri/protocol';
import { contentOf, fieldsOf, readAsk } from '../asks';
import { callDiff, callStat, describeCall, inputLine, tail, tally, took, type RawCall } from '../calls';
import type { Who } from '../host';
import { arrivals, conversationRows, filesOf, messageOf, sentAt, stillQueued, threadRows, turnsOf, withLines, type MessageRow, type Row } from '../rows';
import { clock, day, duration, exact, sameDay, toMs } from '../time';

const ANA: Who = { id: 'm_ana', kind: 'person', name: 'Ana' }, RAVI: Who = { id: 'm_ravi', kind: 'person', name: 'Ravi' }, SCOUT: Who = { id: 'm_scout', kind: 'agent', name: 'Scout' };
const AT = new Date(2026, 11, 18, 12, 0, 0).getTime() / 1000;
const msg = (id: string, from: Who, o: Partial<Parameters<typeof messageOf>[0]> = {}) => messageOf({ id, from, thread: 'th', at: AT + Number(id), text: `Words ${id}`, mine: from === ANA, seq: Number(id), ...o });
const said = (id: string, from: Who = SCOUT, o: Partial<MessageRow> = {}, m: Partial<Parameters<typeof messageOf>[0]> = {}): MessageRow => { const message = msg(id, from, m); return { kind: 'message', key: id, at: sentAt(message), message, ...o }; };
const raw = (o: Partial<RawCall> = {}): RawCall => ({ key: 'k', at: AT, name: 'Bash', input: { command: 'make' }, result: { text: 'one\ntwo\n' }, ...o });
const calls = (key: string, at = AT): Row => ({ kind: 'calls', key, at, calls: [describeCall(raw())] });

describe('messages of elsewhere', () => {
  it("that came at one turn are one row, asks first; mine and the agent's own stay themselves", () => {
    const l = arrivals([said('1', RAVI, { place: 'T5' }), said('2', RAVI, { place: 'T6' }, { kind: 'ask' }), said('3', ANA, { place: 'direct' }), said('4')]);
    expect(l.map((r) => r.kind)).toEqual(['arrived', 'message', 'message']);
    expect(l[0].kind === 'arrived' && l[0].messages.map((x) => x.key)).toEqual(['2', '1']);
  });
});

describe('turns', () => {
  const talk: Row[] = [said('1', ANA), { kind: 'activity', key: 'r', at: AT + 2, text: 'read your message' }, calls('t', AT + 3), said('4')];
  it("a turn is one writer's; what an agent did is under its own name", () => {
    expect(turnsOf(talk, { self: { id: SCOUT.id, name: 'My helper' } }).map((x) => [x.name, x.rows.map((r) => r.kind)])).toEqual([['Ana', ['message']], ['My helper', ['activity', 'calls', 'message']]]);
    // What was done before a word was said is the agent's all the same; and with no word of it, whoever did it is said so.
    expect(turnsOf(talk.slice(0, 2), { self: SCOUT }).map((x) => x.name)).toEqual(['Ana', 'Scout']);
    expect(turnsOf(talk).map((x) => x.name)).toEqual(['Ana', 'Scout']);
    // Never a person's, though one spoke first.
    expect(turnsOf([said('0', RAVI), ...talk]).map((x) => x.name)).toEqual(['Ravi', 'Ana', 'Scout']);
    expect(turnsOf(talk.slice(0, 2), { doing: 'someone at work' }).map((x) => x.name)).toEqual(['Ana', 'someone at work']);
  });
  it('a note is under the turn it is about in a talk of one agent\'s, and stands alone elsewhere', () => {
    const rows: Row[] = [said('1', ANA), said('2'), { kind: 'note', key: 'n', at: AT + 3, text: 'Interrupted' }, { kind: 'activity', key: 'm', at: AT + 4, text: 'It said more.', follows: true }];
    expect(turnsOf(rows, { self: SCOUT }).map((t) => t.rows.length)).toEqual([1, 3]);
    expect(turnsOf(rows).map((t) => t.by)).toEqual(['member', 'member', 'note', 'member']);
  });
  it('a name is said again after a while, and for what an agent was started with', () => {
    expect(turnsOf([said('1', RAVI), said('2', RAVI), said('3', RAVI, { at: AT + 2 + 15 * 60 })])).toHaveLength(2);
    expect(turnsOf([said('1', RAVI, { brief: true }), said('2', RAVI)]).map((t) => t.brief)).toEqual([true, false]);
  });
  it('a name is as it is now where the app knows it, and mine is mine before the hub has stamped it', () => {
    const sending: MessageView = { ...msg('9', ANA), sender: undefined, status: 'sending' };
    const rows: Row[] = [said('1', RAVI), { kind: 'message', key: '9', at: AT + 9, message: sending }];
    expect(turnsOf(rows, { me: ANA, nameOf: (w) => (w.id === RAVI.id ? 'Ravi S.' : undefined) }).map((t) => t.name)).toEqual(['Ravi S.', 'Ana']);
  });
});

describe('rows from the protocol', () => {
  const ask = (o: Partial<AskView> = {}): AskView => ({ key: 't:e', elicitationId: 'e', taskId: 't', messageId: '2', contextId: 'th', state: 'ELICITATION_STATE_BLOCKED', open: true, blocking: true, prompt: 'Ship?', choices: ['Ship', 'Hold'], mayAnswer: [], peopleOnly: true, mine: true, answeredByMe: false, elicitation: { elicitationId: 'e', state: 'ELICITATION_STATE_BLOCKED' }, ...o });
  it('a reply stands under its message, a reply to a reply too; one whose message is not here says so', () => {
    const rows = conversationRows([msg('1', RAVI), msg('2', SCOUT, { replyTo: '1' }), msg('3', ANA, { replyTo: '2' }), msg('4', RAVI, { replyTo: '0' })]);
    expect(rows.map((r) => r.kind === 'message' && [r.key, r.replies?.map((m) => m.id), r.under])).toEqual([['1', ['2', '3'], undefined], ['4', [], '0']]);
    expect(conversationRows([msg('1', RAVI), msg('2', SCOUT, { replyTo: '1' })], { threads: false })).toHaveLength(2);
  });
  it('replies in a ring lose nothing and end', () => {
    const rows = conversationRows([msg('1', RAVI, { replyTo: '2' }), msg('2', SCOUT, { replyTo: '1' })]);
    expect(rows.flatMap((r) => (r.kind === 'message' ? [r.key, ...(r.replies ?? []).map((m) => m.id)] : [])).sort()).toEqual(['1', '2']);
  });
  it('an ask is answerable where the hub says it is mine and it is still open; answered, it says by whom and what', () => {
    const at = (a: AskView, nowMs?: number) => conversationRows([msg('2', SCOUT)], { asks: [a], name: () => 'Ravi', nowMs })[0] as MessageRow;
    expect(at(ask()).ask?.ask.key).toBe('t:e');
    expect(at(ask({ mine: false })).ask).toBeNull();
    expect(at(ask({ expiresAt: '2026-12-18T10:00:00Z' }), Date.parse('2026-12-18T10:00:00Z')).ask).toBeNull();
    const done = at(ask({ open: false, outcome: { outcome: 'accept', by: 'm_ravi', choice: 'Ship', at: '2026-12-18T10:00:00Z' } }));
    expect([done.ask, done.answered]).toEqual([null, 'Ravi: Ship']);
  });
  it('an ask that stands at no message is a row after them all, moves to its message once that is known, and one of another conversation is not shown', () => {
    const keys = (a: AskView, messages = [msg('1', RAVI), msg('2', SCOUT)]) => conversationRows(messages, { asks: [a] }).map((r) => (r.kind === 'ask' || r.ask ? `${r.key}!` : r.key));
    expect(keys(ask({ messageId: undefined }))).toEqual(['1', '2', 'ask-t:e!']);
    expect(keys(ask())).toEqual(['1', '2!']);
    expect(keys(ask({ messageId: '0' }))).toEqual(['1', '2', 'ask-t:e!']);
    expect(keys(ask({ messageId: undefined, contextId: 'other' }))).toEqual(['1', '2']);
    expect(keys(ask({ messageId: undefined, mine: false }))).toEqual(['1', '2']);
    expect(conversationRows([], { asks: [ask({ messageId: undefined })], thread: 'th' })).toHaveLength(1);
    // Under nobody's name, whoever spoke last.
    expect(turnsOf(conversationRows([msg('2', SCOUT)], { asks: [ask({ messageId: undefined })] })).map((t) => t.by)).toEqual(['member', 'own']);
  });
  it('an ask whose message was deleted has no words and takes no answer, at its message or alone', () => {
    const gone = { prompt: '', choices: undefined };
    expect((conversationRows([msg('2', SCOUT, { deleted: true })], { asks: [ask(gone)] })[0] as MessageRow).ask).toBeNull();
    expect((conversationRows([msg('2', SCOUT, { deleted: true })], { asks: [ask()] })[0] as MessageRow).ask).toBeNull();
    expect(conversationRows([msg('1', RAVI)], { asks: [ask({ ...gone, messageId: undefined })] })).toHaveLength(1);
  });
  it('a thread has its message and every reply, each with its own ask; an ask in a thread is a card in the conversation that leads there', () => {
    const messages = [msg('1', RAVI), msg('2', SCOUT, { replyTo: '1' }), msg('3', ANA, { replyTo: '2' }), msg('4', RAVI)], parts = { asks: [ask()] };
    const t = threadRows(messages, '1', parts);
    expect([t.root?.key, t.replies.map((r) => [r.key, !!r.ask])]).toEqual(['1', [['2', true], ['3', false]]]);
    expect(conversationRows(messages, parts).map((r) => [r.key, r.kind === 'ask' ? r.under : null])).toEqual([['1', null], ['4', null], ['ask-t:e', '1']]);
    expect(threadRows(messages, '9', parts)).toEqual({ root: null, replies: [] });
  });
  it('an ask that says no conversation is shown in each it is given to, and says so; with no conversation known, every one given is', () => {
    const rows = (a: AskView, o = {}) => conversationRows([msg('1', RAVI)], { asks: [a], ...o }).flatMap((r) => (r.kind === 'ask' ? [[r.key, !!r.unplaced]] : []));
    expect(rows(ask({ messageId: undefined, contextId: undefined }))).toEqual([['ask-t:e', true]]);
    expect(rows(ask({ messageId: undefined }))).toEqual([['ask-t:e', false]]);
    expect(conversationRows([], { asks: [ask({ messageId: undefined, contextId: 'other' })] }).map((r) => r.kind === 'ask' && r.unplaced)).toEqual([true]);
    expect(conversationRows([messageOf({ id: '1', from: RAVI, at: AT, text: 'x' })], { asks: [ask({ messageId: undefined })] })).toHaveLength(2);
  });
  it('an ask that ended with no answer says how: declined, withdrawn, or nobody answered in time', () => {
    const at = (a: Partial<AskView>, nowMs?: number) => (conversationRows([msg('2', SCOUT)], { asks: [ask(a)], name: () => 'Ravi', nowMs })[0] as MessageRow).ended;
    const out = (outcome: 'decline' | 'cancel' | 'timed_out', choice?: string) => ({ open: false, outcome: { outcome, by: 'm_ravi', at: '2026-12-18T10:00:00Z', ...(choice ? { choice } : null) } });
    expect(at(out('decline', 'tests are red'))).toEqual({ how: 'declined', who: 'Ravi', words: 'tests are red' });
    expect(at(out('cancel'))).toEqual({ how: 'withdrawn', who: 'Ravi' });
    expect(at(out('timed_out'))).toEqual({ how: 'timed out' });
    expect(at({ expiresAt: '2026-12-18T10:00:00Z' }, Date.parse('2026-12-18T10:00:01Z'))).toEqual({ how: 'timed out' });
    expect(at({})).toBeNull();
  });
  it("a message's files are what is not words", () => {
    const m = msg('1', RAVI);
    const parts = [{ text: 'see' }, { url: 'https://x/a.png', mediaType: 'image/png', filename: 'a.png' }, { data: { a: 1 } }];
    expect(filesOf({ ...m, message: { ...m.message, parts } })).toEqual(parts.slice(1));
    expect(filesOf({ ...m, deleted: true, message: { ...m.message, parts } })).toEqual([]);
  });
  it('a trail is drawn on mine alone', () => {
    const trail: DeliveryTrail = { messageId: '1', state: 'queued', steps: ['queued'], receivers: [] };
    expect(conversationRows([msg('1', ANA), msg('2', RAVI)], { trails: { 1: trail, 2: trail } }).map((r) => r.kind === 'message' && !!r.trail)).toEqual([true, false]);
  });
  it('lines stand before each new day, and once before the first message after the last one read that is not mine', () => {
    const rows = [said('1', RAVI, { at: AT - 86400 }), said('2', RAVI), said('3', ANA), said('4', RAVI), said('5', RAVI)];
    expect(withLines(rows, { days: true, unreadAfter: 2 }).map((r) => (r.kind === 'line' ? r.line : r.key))).toEqual(['day', '1', 'day', '2', '3', 'unread', '4', '5']);
    expect(withLines(rows, { unreadAfter: 5 })).toHaveLength(5);
    expect(withLines(rows, {})).toHaveLength(5);
    // The line parts one writer's turn.
    expect(turnsOf(withLines([said('1', RAVI), said('2', RAVI)], { unreadAfter: 1 })).map((t) => t.by)).toEqual(['member', 'line', 'member']);
  });
  it('words of mine are queued until they are among the rows', () => {
    const q = [{ text: 'Go ', at: AT + 100 }, { text: 'Stop', at: AT + 100 }];
    expect(stillQueued(q, [said('101', ANA, {}, { text: 'Go' })]).map((x) => x.text)).toEqual(['Stop']);
  });
});

describe('calls', () => {
  it('says what came back in a few words', () => {
    expect([callStat(raw()), callStat(raw({ result: { text: 'x' } })), callStat(raw({ result: { text: '' } })), callStat(raw({ result: null })), callStat(raw({ result: { text: 'boom', failed: true } })), callStat(raw({ name: 'Grep', result: { text: 'a\nb' } }))]).toEqual(['2 lines', '1 line', 'done', 'running', 'failed', '2 matches']);
  });
  it('says an edit as lines added and taken, and draws its diff', () => {
    const edit = raw({ name: 'Edit', input: { file_path: 'v.ts', old_string: 'a', new_string: 'a\nb\nc' } });
    expect(callStat(edit)).toBe('+3 −1');
    expect(callDiff(edit)).toEqual([{ sign: '-', text: 'a' }, { sign: '+', text: 'a' }, { sign: '+', text: 'b' }, { sign: '+', text: 'c' }]);
    expect(callDiff(raw())).toBeNull();
    expect(callDiff(raw({ name: 'Write', input: { content: 'x\n'.repeat(90) } }))).toHaveLength(81);
  });
  it('is drawn from what an engine recorded of it', () => {
    expect(describeCall(raw({ result: { text: 'ok', at: AT + 5 } }))).toEqual({ key: 'k', at: AT, name: 'Bash', about: 'make', state: 'ok', stat: '1 line', input: '$ make', output: 'ok', diff: null, endedAt: AT + 5 });
    expect(describeCall(raw({ input: undefined, result: undefined }))).toMatchObject({ about: '{}', state: 'running', output: null });
    expect(inputLine({ file_path: 'x'.repeat(200) })).toHaveLength(158);
    expect(tail(Array.from({ length: 50 }, (_, i) => i).join('\n')).split('\n')[0]).toBe('… 10 lines before');
  });
  it('took from its first call to the last thing back; no time while one runs or where none is said', () => {
    const one = (from: number, to: number | null) => describeCall(raw({ at: AT + from, result: to === null ? null : { text: 'x', at: AT + to } }));
    expect([took([one(100, 110), one(120, 148)]), took([one(100, 200)]), took([one(0, 3725)])]).toEqual(['48s', '1m 40s', '1h 02m']);
    expect([took([one(100, 110), one(120, null)]), took([describeCall(raw())]), took([])]).toEqual([null, null, null]);
    expect(tally([one(0, 1), one(0, 1), describeCall(raw({ name: 'Read' }))])).toBe('Bash 2 · Read 1');
  });
});

describe('a form', () => {
  const form = { type: 'object', required: ['region'], properties: { region: { type: 'string', title: 'Region', default: 'eu' }, nodes: { type: 'integer' }, size: { enum: [1, 2] }, live: { type: ['boolean', 'null'] }, why: { type: 'string', maxLength: 900 }, app: { const: 'shop' } } };
  it('is its schema\'s fields', () => {
    expect(fieldsOf(form)).toEqual([
      { key: 'region', label: 'Region', required: true, kind: 'text', value: 'eu' }, { key: 'nodes', label: 'nodes', required: false, kind: 'text' }, { key: 'size', label: 'size', required: false, kind: 'choice', choices: ['1', '2'] },
      { key: 'live', label: 'live', required: false, kind: 'choice', choices: ['true', 'false'] }, { key: 'why', label: 'why', required: false, kind: 'long' }, { key: 'app', label: 'app', required: false, kind: 'text', value: 'shop', fixed: true },
    ]);
    expect([fieldsOf(undefined), fieldsOf('x'), fieldsOf([])]).toEqual([[], [], []]);
  });
  it('gives values as the schema has them, and leaves the empty ones out', () => {
    expect(contentOf(form, { region: 'eu', nodes: ' 3 ', size: '2', live: 'false', why: ' ' })).toEqual({ region: 'eu', nodes: 3, size: 2, live: false });
    // Words that are no number go as they are: whoever checks the answer says what is wrong.
    expect(contentOf(form, { nodes: 'many' })).toEqual({ nodes: 'many' });
  });
  it('a question is a form when it has fields, else its choices, unless the app knows better', () => {
    const ask = { choices: ['A'] } as unknown as AskView;
    expect(readAsk({ ask })).toEqual({ kind: 'question', options: [{ id: 'A', label: 'A' }], fields: [] });
    expect(readAsk({ ask, kind: 'approval', options: [{ id: '1', label: 'A' }] }).options).toEqual([{ id: '1', label: 'A' }]);
  });
});

describe('times', () => {
  const now = new Date(2026, 11, 18, 15, 42).getTime(), at = (...d: [number, number, number, number, number]) => new Date(...d).getTime();
  it('are the clock\'s today, with the day this week, the date when older', () => {
    expect([clock(at(2026, 11, 18, 9, 5), now), clock(at(2026, 11, 15, 9, 5), now), clock(at(2026, 9, 12, 9, 5), now), clock(at(2025, 9, 12, 9, 5), now), clock(null, now)]).toEqual(['09:05', 'Tue 09:05', '12 Oct 09:05', '12 Oct 2025 09:05', '']);
    expect(exact(at(2026, 11, 18, 9, 5))).toBe('Fri 18 Dec 2026, 09:05:00');
  });
  it('take what the protocol sends and what an app holds', () => {
    expect([toMs('2026-12-18T10:00:00Z'), toMs(1797588000), toMs(1797588000000), toMs('never'), toMs(null)]).toEqual([1797588000000, 1797588000000, 1797588000000, null, null]);
  });
  it('a day is one of the last two, else its date; a length is said short', () => {
    const words = { today: 'Today', yesterday: 'Yesterday' };
    expect([day(at(2026, 11, 18, 1, 0), words, now), day(at(2026, 11, 17, 23, 59), words, now), day(at(2026, 11, 14, 9, 0), words, now)]).toEqual(['Today', 'Yesterday', 'Mon 14 Dec']);
    expect([sameDay(at(2026, 11, 18, 0, 0), at(2026, 11, 18, 23, 59)), sameDay(at(2026, 11, 17, 23, 59), at(2026, 11, 18, 0, 0))]).toEqual([true, false]);
    expect([duration(9), duration(134), duration(3700)]).toEqual(['9s', '2m 14s', '1h 01m']);
  });
});
