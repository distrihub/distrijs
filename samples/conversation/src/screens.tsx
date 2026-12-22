// The screens the reference pictures are of (screens/*.png, checked by screens.mjs): every look of the pieces, on fixed data and fixed
// fonts, so that a change to how anything is drawn shows as a picture that is no longer the same. Names and places are made up.
import './fonts.css';
import { Text, View } from 'react-native';
import {
  ActivityLine, Conversation, ConversationProvider, DistriThemeProvider, MarkdownView, messageOf, Question, ThreadPane, WorkingBar,
  type ActivityRow, type AskField, type ConversationColors, type MessageRow, type OpenAsk, type Row, type SubAgent, type ToolCall, type Who,
} from '@distri/react-native/conversation';
import type { DeliveryTrail } from '@distri/protocol';

const T = new Date(2026, 11, 18, 14, 0, 0).getTime() / 1000;
const at = (m: number) => T + m * 60;
const ANA: Who = { id: 'me', kind: 'person', name: 'Ana', handle: 'ana' }, RAVI: Who = { id: 'r', kind: 'person', name: 'Ravi', handle: 'ravi' };
const LEAD: Who = { id: 'm-lead', kind: 'agent', name: 'Lead', handle: 'lead' }, BUILDER: Who = { id: 'm-builder', kind: 'agent', name: 'Builder', handle: 'builder' };
const HUB: Who = { id: '', kind: 'system', name: 'hub' };

const COLORS: ConversationColors = {
  bg: '#0c0f0d', surface: '#121713', raised: '#1a201b', press: '#1c231d', hair: '#1f2621', border: '#2a322c', text: '#efeadf', body: '#cfc9bc', muted: '#8f968d', faint: '#6f776f',
  accent: '#3b82f6', accentInk: '#8cb8f5', accentSoft: 'rgba(59,130,246,.14)', onAccent: '#ffffff', green: '#c6f135', amber: '#f5b13d', red: '#ff5a4f', blue: '#86b8ff', purple: '#a78bfa',
  running: '#c6f135', idle: '#6b746c', log: '#0a0c0b', code: '#080a09', greenBg: '#1b230c', greenLine: '#4d6512', redLine: '#6a2723', blueBg: '#111b29', blueLine: '#2c4a72', amberBg: '#241b0c', amberLine: '#6a4a14',
};
const THEME = { conversation: COLORS, fonts: { body: 'DejaVu Sans', mono: 'DejaVu Sans Mono' } };
// The page behind a screen taller than the window is the screen's own colour.
if (typeof document !== 'undefined') document.documentElement.style.background = COLORS.bg;

type W = Omit<Partial<MessageRow>, 'message'> & { from?: Who; text?: string; message?: string | null; mine?: boolean; asks?: boolean; edited?: boolean; gone?: boolean; delivery?: DeliveryTrail['state']; why?: string; failed?: string; replies?: MessageRow['replies'] };
/** A message row, as an app's adapter makes one. */
function w(key: string, m: number, o: W = {}): MessageRow {
  const { from = LEAD, text = `Words ${key}`, message = key, asks, edited, gone, delivery, why, failed, ...row } = o;
  const mine = from === ANA;
  const id = message ?? key;
  const trail: DeliveryTrail | null = delivery ? { messageId: id, state: delivery, steps: [delivery], ...(why ? { reason: why } : null), receivers: delivery === 'delivered' ? [{ receiver: '', state: delivery, at: new Date(at(m + 1) * 1000).toISOString() }] : [] } : null;
  const made = messageOf({ id, at: at(m), text, from, mine, kind: asks ? 'ask' : 'note', edited, deleted: gone, seq: Number.isInteger(Number(key)) ? Number(key) : undefined });
  const said = failed ? { ...made, status: 'failed' as const, error: { word: 'network', reason: failed, try: '' } } : made;
  return { kind: 'message', key, at: at(m), message: said, trail, loose: message == null, ...row };
}
const reply = (key: string, m: number, from: Who = RAVI, text = `Reply ${key}`) => messageOf({ id: key, at: at(m), text, from, mine: from === ANA });
const ask = (id: string, o: Partial<OpenAsk> & { title?: string } = {}): OpenAsk => {
  const { title = 'Map or list?', ...rest } = o;
  return {
    kind: 'question', options: [{ id: 'map', label: 'Map' }, { id: 'list', label: 'List' }],
    ask: { key: id, elicitationId: id, taskId: '', state: 'ELICITATION_STATE_BLOCKED', open: true, blocking: true, prompt: title, mayAnswer: [], peopleOnly: true, mine: true, answeredByMe: false, elicitation: { elicitationId: id, state: 'ELICITATION_STATE_BLOCKED' } },
    ...rest,
  };
};
let n = 0;
const call = (name: string, about: string, took: number, o: Partial<ToolCall> = {}): ToolCall => ({ key: `k${++n}`, at: at(20), endedAt: at(20) + took, name, about, state: 'ok', stat: '12 lines', input: `$ ${about}`, output: 'one\ntwo', diff: null, ...o });
const edit = call('Edit', 'src/list.tsx', 5, { stat: '+2 −1', diff: [{ sign: '-', text: 'const a = 1' }, { sign: '+', text: 'const a = 2' }, { sign: '+', text: 'const b = 3' }] });
const tools = (key: string, m: number, calls: ToolCall[]): Row => ({ kind: 'calls', key, at: at(m), calls });
const helper = (key: string, m: number, o: Partial<SubAgent> = {}): SubAgent => ({ key, at: at(m), kind: 'Explore', about: 'Find every list that keeps a place', state: 'done', background: false, took: '1m 12s', call: call('Agent', 'Explore', 72), ...o });
const agentRow = (key: string, m: number, o: Partial<SubAgent> = {}): Row => ({ kind: 'agent', key, at: at(m), agent: helper(key, m, o) });
const step = (key: string, m: number, o: Partial<ActivityRow>): Row => ({ kind: 'activity', key, at: at(m), text: '', ...o });
const run = (key: string, m: number, number: string, state: 'passed' | 'failed'): Row => ({
  kind: 'own', key, at: at(m),
  render: () => <View style={{ paddingLeft: 38 }}><ActivityLine lead={<Text style={{ color: state === 'failed' ? COLORS.red : COLORS.green }}>{state === 'failed' ? '✕' : '✓'}</Text>}>{`release ${number} ${state}`}</ActivityLine></View>,
});
const form: AskField[] = [{ key: 'a', label: 'Title', required: true }, { key: 'b', label: 'Notes' }];

export const CONV: Row[] = [
  w('0a', -5, { message: null, text: 'Hello from the agent.' }),
  w('1', 0, { from: RAVI, text: 'The list jumps when an **older** page comes in, and the words of this one are long enough to wrap on a phone.', replies: [reply('r1', 3), reply('r2', 5, LEAD), reply('r3', 6, ANA)] }),
  w('2', 1, { from: RAVI, edited: true }), w('3', 2, { from: RAVI, gone: true, text: '' }),
  w('4', 8, { from: ANA, delivery: 'queued' }), w('5', 9, { from: ANA, delivery: 'delivered' }), w('6', 10, { from: ANA, delivery: 'rejected', why: 'this channel is closed' }), w('6b', 11, { from: ANA, failed: 'no connection' }),
  step('s1', 20, { icon: 'play', text: 'read your message with 2 others in one turn', whole: true }),
  tools('t1', 20, [call('Read', 'src/list.tsx', 2), edit]), agentRow('h1', 21), agentRow('h2', 21, { state: 'running', background: true, took: null }),
  tools('t2', 22, [call('Bash', 'pnpm test', 3, { state: 'failed', stat: 'failed' })]),
  step('s2', 22, { icon: 'term', lead: 'started a session', text: ' S31 on T9 · the tests', timed: true, end: 'details ›', onPress: () => undefined }),
  step('s3', 23, { text: 'Its session does not say more.', bare: true, follows: true }),
  step('s4', 23, { icon: 'chat', text: 'Its session said more after this.', whole: true, follows: true, end: 'S31 from 14:24 ›', onPress: () => undefined }),
  step('s5', 23, { icon: 'play', text: 'went on when shop:31, which it had started, ended', whole: true, timed: true }),
  w('7', 24, { message: null, text: 'Fixed it.' }), w('8', 25, { message: null, note: 'This names @ravi', text: 'It is out.' }),
  w('9', 45, { from: HUB, text: 'From the hub itself' }), w('10', 45.5, { from: HUB, brief: true, text: 'What it was started with' }),
  w('11', 50, { asks: true, ask: ask('11') }),
  w('12', 51, { asks: true, ask: ask('12', { kind: 'approval', options: [], notice: 'No phone was told of it.' }) }),
  w('13', 52, { asks: true, ask: ask('13', { kind: 'form', options: [], fields: form }) }),
  w('14', 53, { asks: true, ask: ask('14', { options: [] }) }),
  w('15', 54, { asks: true, answered: 'Ravi: Map' }), w('16', 55, { from: RAVI, answers: true, quote: 'Map or list, and why?', text: 'Map' }), w('17', 56, { from: RAVI, under: '0' }),
  { kind: 'note', key: 'n1', at: at(57), text: 'Ravi joined' }, { kind: 'note', key: 'n2', at: at(57), text: 'Lead left' },
  run('u1', 58, '#41', 'failed'), run('u2', 59, '#42', 'passed'),
];
const SESSION: Row[] = [
  w('1', 0, { from: HUB, brief: true, text: 'Fix the list that jumps when an older page comes in, in a branch, with a test.' }),
  w('2', 1, { message: null, text: 'I will read the list first.\n\n- one\n- two' }), tools('t1', 2, [call('Read', 'src/list.tsx', 2), edit]), agentRow('h1', 3), agentRow('h2', 3, { state: 'failed', took: null }),
  w('3', 4, { from: RAVI, place: '#shop' }), w('4', 4, { place: 'T9', asks: true, from: BUILDER }), tools('t2', 5, [call('Bash', 'pnpm build', 0, { state: 'running', stat: 'running', output: null, endedAt: undefined })]),
  w('5', 6, { from: RAVI, place: '#shop' }), w('6', 7, { from: ANA, place: 'direct message' }), { kind: 'note', key: 'n', at: at(8), text: 'Interrupted' },
  w('7', 9, { message: null, ask: ask('7') }), step('s', 10, { icon: 'term', lead: 'asked a session', text: ': go', timed: true, end: 'details ›', onPress: () => undefined }),
];
const DIRECT: Row[] = [
  w('1', 0, { from: ANA }), step('s', 1, { icon: 'play', text: 'read your message', whole: true }), w('a', 2, { from: RAVI, place: '#shop' }), w('b', 2, { from: RAVI, place: 'T9' }),
  w('2', 3, { message: null }), { kind: 'note', key: 'n', at: at(4), text: 'Interrupted' }, w('3', 5, { from: RAVI, text: 'One\n\ntwo' }),
];
const MD = '# Title\n\nSome **bold**, *leaning*, ~~struck~~ and `code` with a [link](https://example.com) and https://example.com/a.\n\n## Second\n\n- one\n  - nested\n    - deeper\n- [x] done\n- [ ] not done\n\n1. first\n2. second\n\n> quoted words\n\n| Check | Phone | Web |\n|:--|:-:|--:|\n| Type `check` | ok | ok |\n| A much longer cell than the heading of it | 212 | 318 |\n\n---\n\n```yaml\nname: build # why\nport: 7373\nok: true\n```\n\n```sh\ngit push --force "$X" # now\n```\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n```\n\n### Third\n\n```\nplain https://example.com text\n```\n';
const file = (m: MessageRow, parts: object[]): MessageRow => ({ ...m, message: { ...m.message, message: { ...m.message.message, parts } } as MessageRow['message'] });
const SILENT: Row[] = [
  file(w('f1', 30, { from: RAVI, text: '' }), [{ url: 'https://example.com/report.pdf', filename: 'report.pdf', mediaType: 'application/pdf' }, { data: { a: 1 } }]),
  w('d1', 31, { asks: true, ended: { how: 'declined', who: 'Ravi', words: 'tests are red' } }), w('d2', 32, { asks: true, ended: { how: 'timed out' } }),
  w('d3', 33, { asks: true, ask: ask('d3') }),
  { kind: 'ask', key: 'ask-q1', at: at(34), ask: ask('q1', { title: 'Which build?' }), under: '1' },
  { kind: 'ask', key: 'ask-q2', at: at(34), ask: ask('q2', { title: 'Keep the old one?', kind: 'approval', options: [] }), unplaced: true },
];

const acts = { onOpenThread: () => undefined, onCopyLink: () => undefined, onAnswer: async () => undefined, onPutAside: () => undefined, onSendAgain: () => undefined };
const agents = [...CONV, ...SESSION].flatMap((r) => (r.kind === 'agent' ? [r.agent] : []));
const box = <View style={{ height: 44, backgroundColor: COLORS.raised }} />;
const replies = (r: MessageRow): MessageRow[] => (r.replies ?? []).map((m) => ({ kind: 'message', key: m.id, at: m.sender?.sentAt ?? T, message: m }));

export const SCREENS = ['conversation', 'direct', 'session', 'states', 'markdown', 'document', 'thread', 'thread-run', 'thread-further', 'working', 'unsent', 'lost', 'silent'] as const;
export type ScreenName = (typeof SCREENS)[number];

function Screen({ name, phone }: { name: ScreenName; phone: boolean }) {
  const root = CONV[1] as MessageRow;
  switch (name) {
    case 'conversation':
      return <Conversation rows={CONV} unreadAfter={14} {...acts} />;
    case 'direct':
      return <Conversation rows={DIRECT} self={{ id: 'm-lead', name: 'My lead' }} typing={['Lead']} queued={['On it, and one that is longer']} queuedNote="✓ accepted · it is read at its next turn" more {...acts} />;
    case 'session':
      return <Conversation rows={SESSION} look="transcript" from={at(4)} queued={['Then the search']} queuedNote="✓ accepted · it is read at its next turn" {...acts} />;
    case 'states':
      return (
        <View style={{ gap: 20 }}>
          <Conversation rows={null} empty="Nothing was said here yet." />
          <Conversation rows={null} error="the hub is away" />
          <Conversation rows={[]} empty="Nothing was said here yet." />
          <Conversation rows={[]} partly="A part could not be read" empty="Nothing was said here yet." />
          <Conversation rows={DIRECT.slice(0, 1)} behind />
        </View>
      );
    case 'markdown':
      return <MarkdownView text={MD} selectable />;
    case 'document':
      return <MarkdownView text={MD} doc />;
    case 'thread':
      return <View style={{ height: 600, flexDirection: 'row' }}><ThreadPane root={root} replies={replies(root)} where="# shop" full={phone} onClose={() => undefined} {...acts}>{box}</ThreadPane></View>;
    case 'thread-run':
    case 'thread-further': {
      const ran = name === 'thread-run';
      const under = ran ? [w('30', 60, { from: RAVI, under: 'up-41', text: 'Why did it fail?' }), w('31', 61, { under: 'up-41', text: 'The **signing** step: the key ran out.' })] : [w('32', 62, { from: ANA, under: '99', text: 'Is this still on?' })];
      return (
        <View style={{ height: 600, flexDirection: 'row' }}>
          <ThreadPane root={ran ? (CONV.find((r) => r.key === 'u1') as Row & { kind: 'own' }) : null} message={ran ? 'up-41' : '99'} found={{ state: ran ? 'there' : 'further' }} onAgain={() => undefined} replies={under} where="# shop" full={phone} onClose={() => undefined} {...acts}>{box}</ThreadPane>
        </View>
      );
    }
    case 'working':
      return (
        <View style={{ gap: 12 }}>
          {[true, false].map((working) => <WorkingBar key={String(working)} working={working} since={T + 3600 - 134} now="Bash · make" agents={agents} name="S7, the session" onInterrupt={() => undefined} compact={phone} pad={12} ticking={false} />)}
        </View>
      );
    case 'unsent':
      return <Conversation rows={[CONV[0], CONV[1], CONV.find((r) => r.key === '17')!]} unsent={new Set(['1', '0'])} {...acts} />;
    case 'lost':
      return <Question ask={{ ...ask('a9', { kind: 'approval', options: [], title: 'Ship the release?' }), lost: { why: 'the hub is away', ok: () => undefined } }} onAnswer={async () => undefined} />;
    case 'silent':
      return <Conversation rows={SILENT} onOpenThread={() => undefined} onCopyLink={() => undefined} />;
  }
}

/** One screen, as screens.mjs opens it: `?screen=<name>`. */
export function Screens({ name, touch = false }: { name: ScreenName; touch?: boolean }) {
  const phone = typeof window !== 'undefined' && window.innerWidth < 900;
  return (
    <DistriThemeProvider theme={THEME}>
      <ConversationProvider me={ANA} copy={async () => undefined} touch={touch}>
        <View style={{ backgroundColor: COLORS.bg, padding: 14, width: '100%' }} testID="screen">
          <Screen name={name} phone={phone} />
        </View>
      </ConversationProvider>
    </DistriThemeProvider>
  );
}
