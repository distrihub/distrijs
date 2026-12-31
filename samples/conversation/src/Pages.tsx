// The example's pages, in React Native's pieces alone: main.tsx shows them in a browser, and the on-device Storybook of
// samples/react-native-chat shows the same ones on a phone.
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native';
import {
  Conversation, ConversationProvider, ConversationScroll, DistriThemeProvider, MarkdownView, ThreadPane, WorkingBar, messageOf,
  type ConversationColors, type MessageRow, type Row,
} from '@distri/react-native/conversation';
import { AGENTS, ANA, CHANNEL, DIRECT, MEMBERS, NOW, SCOUT, TRANSCRIPT } from './recorded';

const DARK: ConversationColors = {
  bg: '#0c0f0d', surface: '#121713', raised: '#1a201b', press: '#1c231d', hair: '#1f2621', border: '#2a322c', text: '#efeadf', body: '#cfc9bc', muted: '#8f968d', faint: '#6f776f',
  accent: '#3b82f6', accentInk: '#8cb8f5', accentSoft: 'rgba(59,130,246,.14)', onAccent: '#ffffff', green: '#c6f135', amber: '#f5b13d', red: '#ff5a4f', blue: '#86b8ff', purple: '#a78bfa',
  running: '#c6f135', idle: '#6b746c', log: '#0a0c0b', code: '#080a09', greenBg: '#1b230c', greenLine: '#4d6512', redLine: '#6a2723', blueBg: '#111b29', blueLine: '#2c4a72', amberBg: '#241b0c', amberLine: '#6a4a14',
};
const LIGHT = { background: '#f7f7f8', surface: '#ffffff', text: '#17181c', mutedText: '#6f717b', border: '#dcdce2', assistantBorder: '#e8e8ec', codeBackground: '#f0f0f2', primary: '#2f66c8', accent: '#2f66c8' };

export type PageName = 'channel' | 'direct' | 'transcript' | 'states' | 'markdown';
export const PAGES: PageName[] = ['channel', 'direct', 'transcript', 'states', 'markdown'];

function Head({ title, sub }: { title: string; sub: string }) {
  return <Text style={{ paddingVertical: 14, paddingHorizontal: 14, fontSize: 15, fontWeight: '700', color: '#8f968d' }}>{title}<Text style={{ fontWeight: '400', fontSize: 12 }}>{`  ${sub}`}</Text></Text>;
}
function Box({ hint, onSend }: { hint: string; onSend(text: string): void }) {
  const [text, setText] = useState('');
  return <TextInput value={text} onChangeText={setText} placeholder={hint} placeholderTextColor="#8f968d" accessibilityLabel={hint} testID="box" onSubmitEditing={() => { if (text.trim()) { onSend(text.trim()); setText(''); } }}
    style={{ height: 38, marginHorizontal: 12, marginVertical: 8, paddingHorizontal: 12, borderWidth: 1, borderColor: '#8f968d66', borderRadius: 10, fontSize: 13, color: '#8f968d' }} />;
}

/** A channel: days, what is new, threads, questions answered in place. What is answered or written shows at once, with no hub behind it. */
function Channel({ wide, pad }: { wide: boolean; pad: number }) {
  const [rows, setRows] = useState<Row[]>(CHANNEL);
  const [older, setOlder] = useState(1);
  const [under, setUnder] = useState<string | null>(null);
  const root = rows.find((r): r is MessageRow => r.kind === 'message' && r.message.id === under) ?? null;
  const now = () => NOW / 1000;
  const serial = useRef(0);
  const write = (text: string): MessageRow => { const message = messageOf({ id: `w${++serial.current}`, from: ANA, at: now(), text, mine: true }); return { kind: 'message', key: message.id, at: now(), message }; };
  const setAside = (key: string, away: boolean) => {
    const aside = away ? { words: 'Put aside, unanswered.', back: () => setAside(key, false) } : null;
    setRows((was) => was.map((r): Row =>
      (r.kind === 'message' || r.kind === 'ask') && r.ask?.ask.key === key ? { ...r, ask: { ...r.ask, aside } } : r,
    ));
  };
  const acts = {
    onAnswer: async (ask: { ask: { key: string; messageId?: string } }, answer: object) => { const words = 'label' in answer ? answer.label : 'values' in answer ? 'the form' : 'kind' in answer ? answer.kind : ''; setRows((was) => was.flatMap((r): Row[] => (r.kind === 'ask' && r.ask.ask.key === ask.ask.key ? [] : [r.kind === 'message' && r.key === ask.ask.messageId ? { ...r, ask: null, answered: `${ANA.name}: ${String(words)}` } : r]))); },
    onPutAside: ({ ask }: { ask: { key: string } }) => setAside(ask.key, true),
  };
  const reply = (text: string) => {
    const { message } = write(text);
    setRows((was) => was.map((r) => r.kind === 'message' && r.message.id === under ? { ...r, replies: [...(r.replies ?? []), message] } : r));
  };
  const pane = under ? (
    <ThreadPane key={under} root={root} replies={(root?.replies ?? []).map((m): MessageRow => ({ kind: 'message', key: m.id, at: m.sender?.sentAt ?? now(), message: m }))} where="# app" full={!wide} onClose={() => setUnder(null)} {...acts}>
      <Box hint="Reply in this thread…" onSend={reply} />
    </ThreadPane>
  ) : null;
  return (
    <View style={{ flex: 1, flexDirection: 'row', minHeight: 0 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Head title="# app" sub="5 members" />
        <ConversationScroll pad={pad} onEarlier={async () => { if (older) { setOlder(0); setRows((was) => [...olderPage(), ...was]); } }}>
          <Conversation rows={rows} days unreadAfter={7} more={older > 0} typing={['Mason']} onOpenThread={setUnder} {...acts} />
        </ConversationScroll>
        <Box hint="Message #app…" onSend={(text) => { const next = write(text); setRows((was) => [...was, next]); }} />
      </View>
      {pane}
    </View>
  );
}
/** An older page, as a hub would send it. */
const olderPage = (): MessageRow[] => Array.from({ length: 12 }, (_, i) => { const at = NOW / 1000 - (30 * 60 - i) * 60, message = messageOf({ id: `o${i}`, from: MEMBERS[(i >> 1) % 3], at, text: `An older message, ${i + 1}`, seq: 0 }); return { kind: 'message', key: message.id, at, message }; });

function Direct({ pad }: { pad: number }) {
  const [queued, setQueued] = useState(['And the search, please']);
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <Head title="Scout" sub="agent" />
      <ConversationScroll pad={pad}><Conversation rows={DIRECT} self={SCOUT} queued={queued} queuedNote="✓ accepted · it is read at its next turn" /></ConversationScroll>
      <Box hint="Write to Scout…" onSend={(text) => setQueued((was) => [...was, text])} />
    </View>
  );
}
function Transcript({ wide, pad }: { wide: boolean; pad: number }) {
  const [queued, setQueued] = useState(['Then the search, please']);
  const [since] = useState(() => Date.now() / 1000 - 134);
  const [working, setWorking] = useState(true);
  // The background reviewer keeps working after the foreground build stops.
  const rows = useMemo(() => working ? TRANSCRIPT : TRANSCRIPT.map((row): Row => row.kind !== 'calls' ? row : {
    ...row, calls: row.calls.map(call => call.state === 'running'
      ? { ...call, state: 'failed', stat: 'Interrupted', output: 'Build interrupted' } : call),
  }), [working]);
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <Head title="Fix the list that jumps" sub={working ? 'Scout · working' : 'Scout · interrupted'} />
      <ConversationScroll pad={pad}><Conversation rows={rows} look="transcript" queued={queued} queuedNote="✓ accepted · it is read at its next turn" /></ConversationScroll>
      <WorkingBar working={working} since={working ? since : null} now={working ? "Bash · pnpm build" : null} onInterrupt={() => setWorking(false)} agents={AGENTS} name="Scout, this work" compact={!wide} pad={pad} />
      <Box hint="Write to it…" onSend={(text) => setQueued((was) => [...was, text])} />
    </View>
  );
}

/** What a conversation says when there is nothing to draw, or it could not be read or sent. */
function States({ pad }: { pad: number }) {
  const mine = (id: string, o: object): Row => { const message = { ...messageOf({ id, from: ANA, at: NOW / 1000, text: 'On my way.', mine: true }), ...o }; return { kind: 'message', key: id, at: NOW / 1000, message }; };
  const part = (title: string, what: ReactNode) => <View style={{ gap: 8 }}><Text style={{ fontSize: 11, color: '#8f968d' }}>{title}</Text>{what}</View>;
  return (
    <ScrollView contentContainerStyle={{ paddingVertical: 16, paddingHorizontal: pad, gap: 22 }}>
      {part('being read', <Conversation rows={null} />)}
      {part('nothing said', <Conversation rows={[]} empty="Nothing was said here yet. Write to Scout." />)}
      {part('not read', <Conversation rows={null} error="The hub is away." />)}
      {part('being read again', <Conversation rows={DIRECT.slice(0, 1)} behind />)}
      {part('a part not read', <Conversation rows={DIRECT.slice(0, 1)} partly="A part of this conversation could not be read: the hub is away." />)}
      {part('on its way, not sent, refused, taken back', <Conversation rows={[mine('w1', { status: 'sending', sender: undefined }), mine('w2', { status: 'failed', error: { word: 'network', reason: 'no connection', try: '' } }), { ...mine('w3', {}), trail: { messageId: 'w3', state: 'rejected', reason: 'the thread is closed', steps: ['rejected'], receivers: [] } } as Row, { ...mine('w4', {}), trail: { messageId: 'w4', state: 'queued', steps: ['queued', 'delivered', 'queued'], receivers: [{ receiver: 'm_scout', state: 'queued', at: '2026-12-18T15:00:00Z', reason: 'nobody confirmed it' }] } } as Row]} onSendAgain={() => undefined} />)}
      {part('its message is further back', <Conversation rows={[{ ...(CHANNEL[0] as MessageRow), under: 'm0' }]} onOpenThread={() => undefined} />)}
      {part('a row of the app’s own', <Conversation rows={[DIRECT[0], { kind: 'own', key: 'own', at: NOW / 1000, render: () => <Text style={{ color: '#8f968d', fontSize: 13, paddingLeft: 38 }}>drawn by the app</Text> }]} />)}
      {part('works in the background', <WorkingBar working={false} agents={AGENTS} />)}
    </ScrollView>
  );
}

const DOC = '# Report\n\nIntro with `code`, a [link](https://example.com), ~~struck~~ and *leaning* words.\n\n## Results\n\n| Case | Result |\n|:--|--:|\n| late | 12 |\n| early | 3 |\n\n- one\n  - nested\n- [x] checked\n- [ ] not yet\n\n> quoted words\n\n```yaml\nname: build\nsteps:\n  - run: pnpm test # the fast ones\n```\n\n```diff\n@@ -1 +1 @@\n-old\n+new\n```\n';

export function Page({ name, dark = true }: { name: PageName; dark?: boolean }) {
  const wide = useWindowDimensions().width >= 900, pad = wide ? 22 : 12;
  const theme = useMemo(() => (dark ? { conversation: DARK } : { colors: LIGHT }), [dark]);
  return (
    <DistriThemeProvider theme={theme}>
      <ConversationProvider me={ANA}>
        <View style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: dark ? DARK.bg : LIGHT.background }} testID={`page-${name}`}>
          {name === 'channel' ? <Channel wide={wide} pad={pad} /> : name === 'direct' ? <Direct pad={pad} /> : name === 'transcript' ? <Transcript wide={wide} pad={pad} /> : name === 'states' ? <States pad={pad} />
            : <ScrollView contentContainerStyle={{ padding: pad, maxWidth: 860 }}><MarkdownView text={DOC} doc /></ScrollView>}
        </View>
      </ConversationProvider>
    </DistriThemeProvider>
  );
}
