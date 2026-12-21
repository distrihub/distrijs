// What no-dom.test.ts runs in a realm with no page: each piece drawn by React's test renderer, and pressed.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { ReactElement } from 'react';
import { opened, pressBack, scrolled } from './react-native';
import { Conversation, ConversationProvider, ConversationScroll, describeCall, messageOf, ThreadPane, WorkingBar, type MessageRow, type OpenAsk, type Row } from '../../index';

const AT = 1_797_588_000;
const SCOUT = { id: 'm_scout', kind: 'agent' as const, name: 'Scout' }, ANA = { id: 'm_ana', kind: 'person' as const, name: 'Ana' };
const said = (id: string, from: typeof SCOUT | typeof ANA, text: string, o: Partial<MessageRow> = {}): MessageRow => ({ kind: 'message', key: id, at: AT, message: messageOf({ id, from, at: AT, text, mine: from === ANA }), ...o });
const call = describeCall({ key: 'k', at: AT, name: 'Bash', input: { command: 'make' }, result: { text: 'ok', at: AT + 2 } });
const agent = { key: 'a', at: AT, kind: 'Explore', about: 'Look', state: 'running' as const, background: true, took: null, call };
const ask: OpenAsk = { ask: { key: 'a1', elicitationId: 'a1', taskId: 't', state: 'ELICITATION_STATE_BLOCKED', open: true, blocking: true, prompt: 'Where?', form: { type: 'object', required: ['region'], properties: { region: { type: 'string' } } }, mayAnswer: [], peopleOnly: true, mine: true, answeredByMe: false, elicitation: { elicitationId: 'a1', state: 'ELICITATION_STATE_BLOCKED' } } };
const MD = '# T\n\n[out](https://example.com) `x`\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] y\n\n```json\n{"a": 1}\n```\n\n![p](https://example.com/p.png)';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const draw = async (el: ReactElement): Promise<ReactTestRenderer> => { let r!: ReactTestRenderer; await act(async () => { r = create(<ConversationProvider me={ANA} copy={async () => undefined}>{el}</ConversationProvider>); }); return r; };
const at = (r: ReactTestRenderer, id: string): ReactTestInstance[] => r.root.findAll((n) => typeof n.type === 'string' && n.props.testID === `conversation-${id}`);
const press = async (n: ReactTestInstance) => { await act(async () => { await n.props.onPress(); }); };
const words = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(words).join(''));
type Style = Record<string, number | string | undefined>;
const flat = (s: unknown): Style => (Array.isArray(s) ? Object.assign({}, ...s.map(flat)) : s && typeof s === 'object' ? (s as Style) : {});
const num = (v: unknown) => (typeof v === 'number' ? v : 0);
/** How high a press reaches, as near as one can tell without a layout: its height, else its padding and its tallest line, and its slop. */
function reach(n: ReactTestInstance): number {
  const s = flat(n.props.style), slop = n.props.hitSlop as { top?: number; bottom?: number } | number | undefined;
  const lines = n.findAll((x) => x.type === 'Text').map((t) => { const f = flat(t.props.style); return num(f.lineHeight) || Math.round((num(f.fontSize) || 14) * 1.3); });
  const inner = n.findAll((x) => x !== n && (x.type === 'View' || x.type === 'Pressable')).map((x) => { const f = flat(x.props.style); return num(f.height) || num(f.minHeight); });
  const pad = (num(s.paddingTop) || num(s.paddingVertical) || num(s.padding)) + (num(s.paddingBottom) || num(s.paddingVertical) || num(s.padding));
  const high = num(s.height) || Math.max(num(s.minHeight), pad + Math.max(0, ...lines, ...inner));
  return high + (typeof slop === 'number' ? 2 * slop : num(slop?.top) + num(slop?.bottom));
}

export async function run() {
  let answered = '', closed = 0;
  const rows: Row[] = [said('1', ANA, 'Go'), { kind: 'calls', key: 'c', at: AT, calls: [call, { ...call, key: 'k2' }] }, { kind: 'agent', key: 'g', at: AT, agent }, { kind: 'activity', key: 's', at: AT, text: 'read it' }, said('2', SCOUT, MD, { ask, replies: [messageOf({ id: '3', from: ANA, at: AT, text: 'Yes' })] }), { kind: 'note', key: 'n', at: AT, text: 'Interrupted' }];
  const talk = await draw(<ConversationScroll mark="2" onEarlier={async () => undefined}><Conversation rows={rows} self={SCOUT} typing={['Ana']} queued={['more']} onOpenThread={() => undefined} onCopyLink={() => undefined} onAnswer={async (_a, x) => { answered = JSON.stringify(x); }} /></ConversationScroll>);
  await press(at(talk, 'tools')[0]);
  const calls = at(talk, 'call').length, turns = at(talk, 'turn').length;
  await press(at(talk, 'call')[0].findAll((n) => n.type === 'Pressable')[0]);
  await act(async () => { at(talk, 'ask-field-a1-region')[0].props.onChangeText('eu'); });
  await press(at(talk, 'ask-fields-send-a1')[0]);
  await press(talk.root.findAll((n) => n.type === 'Text' && n.props.accessibilityRole === 'link' && words(n) === 'out')[0]);
  // A right click is a browser's; its handler asks nothing of the page either.
  await act(async () => { at(talk, 'message-2')[0].props.onContextMenu({ nativeEvent: { clientX: 1, clientY: 2 } }); });
  const menu = talk.root.findAll((n) => n.type === 'Pressable' && n.props.accessibilityRole === 'menuitem').map(words);
  const transcript = await draw(<Conversation rows={[...rows, said('5', ANA, 'Elsewhere', { place: '#app' }), said('6', SCOUT, 'From there', { place: '#app' })]} look="transcript" days unreadAfter={0} />);
  const thread = await draw(<ThreadPane root={said('1', ANA, 'Go')} replies={[said('2', SCOUT, 'Yes')]} full onClose={() => { closed += 1; }} onCopyLink={() => undefined} />);
  await act(async () => { pressBack(); });
  // At the newest, a row that comes at the foot keeps the view at the newest; scrolled up, it does not move it.
  const foot = (n: number) => <ConversationScroll><Conversation rows={Array.from({ length: n }, (_, i) => said(`f${i}`, SCOUT, `Row ${i}`))} /></ConversationScroll>;
  const scroll = await draw(foot(3));
  const view = () => scroll.root.findAll((n) => n.type === 'ScrollView')[0];
  const size = async (h: number) => { await act(async () => { view().props.onContentSizeChange(390, h); }); };
  scrolled.length = 0;
  await size(1000);
  await act(async () => { scroll.update(<ConversationProvider me={ANA} copy={async () => undefined}>{foot(4)}</ConversationProvider>); });
  await size(1100);
  const atNewest = [...scrolled];
  const at_ = async (y: number) => { await act(async () => { view().props.onScroll({ nativeEvent: { contentOffset: { y }, layoutMeasurement: { height: 400 }, contentSize: { height: 1100 } } }); }); };
  await at_(700);
  await at_(0);
  scrolled.length = 0;
  await act(async () => { scroll.update(<ConversationProvider me={ANA} copy={async () => undefined}>{foot(5)}</ConversationProvider>); });
  await size(1200);
  const up = [...scrolled];
  await act(async () => scroll.unmount());
  const header = words(thread.root.findAll((n) => n.type === 'Text' && n.props.accessibilityRole === 'header')[0]);
  await act(async () => thread.unmount());
  // Behind another page, Back is that page's.
  const behind = await draw(<ThreadPane root={said('1', ANA, 'Go')} replies={[]} full inFront={false} onClose={() => { closed += 10; }} />);
  let caught: boolean | undefined;
  await act(async () => { caught = pressBack(); });
  await act(async () => behind.unmount());
  const bar = await draw(<WorkingBar working since={AT} agents={[agent]} name="Scout" onInterrupt={() => undefined} />);
  await press(at(bar, 'agents')[0]);
  // On Android: words one may copy are selectable, words kept to some lines are not (Android draws no "…" then), nor the words of a press.
  const texts = talk.root.findAll((n) => n.type === 'Text');
  const inPress = (n: ReactTestInstance) => { for (let p = n.parent; p; p = p.parent) if (p.type === 'Pressable') return true; return false; };
  const selectable = {
    said: [...new Set(texts.filter((n) => words(n) === 'Go').map((n) => n.props.selectable))],
    name: [...new Set(texts.filter((n) => words(n) === 'Scout' && !inPress(n)).map((n) => n.props.selectable))],
    cut: texts.filter((n) => n.props.numberOfLines && n.props.selectable).map(words),
    pressed: texts.filter((n) => inPress(n) && n.props.selectable).map(words),
  };
  // Every press on a phone reaches 40 high with its slop, canopy's heights kept; a menu's backdrop is the whole screen. Presses that stand
  // in a stack (menu items and calls with no room between, lines 4 apart) reach only to the middle of the room between them, so that two
  // never take the same touch.
  const v = (n: ReactTestInstance) => { const h = n.props.hitSlop as { top?: number; bottom?: number } | number | undefined; return typeof h === 'number' ? h : Math.max(num(h?.top), num(h?.bottom)); };
  const host = (n: ReactTestInstance) => { let p = n.parent; while (p && typeof p.type !== 'string') p = p.parent; return p; };
  const line = (n: ReactTestInstance) => flat(n.props.style).marginTop === 4;
  const stacked = (n: ReactTestInstance): number | null =>
    n.props.accessibilityRole === 'menuitem' || host(n)?.props.testID === 'conversation-call' ? 0
      : line(n) ? 2
        : n.props.testID === 'conversation-tools' || host(n)?.props.testID === 'conversation-agent' ? 5
          : null;
  const presses = [talk, transcript, bar].flatMap((r) => r.root.findAll((n) => n.type === 'Pressable' && !!n.props.onPress && !n.props.disabled && !String(n.props.testID).endsWith('-scrim')));
  const name = (n: ReactTestInstance) => `${n.props.testID ?? n.props.accessibilityLabel ?? words(n).slice(0, 30)}`;
  const short = presses.filter((n) => stacked(n) == null && reach(n) < 40).map((n) => `${name(n)}: ${reach(n)}`);
  const overlap = presses.filter((n) => stacked(n) != null && v(n) > stacked(n)!).map((n) => `${name(n)}: ${v(n)}`);
  const kinds = { menu: presses.filter((n) => n.props.accessibilityRole === 'menuitem').length > 0, calls: presses.filter((n) => host(n)?.props.testID === 'conversation-call').length > 0, lines: presses.filter(line).length > 0 };
  const seen = { turns, calls, transcript: at(transcript, 'transcript').length === 1, thread: header, answered, menu, opened: [...opened], working: at(bar, 'working').length === 1, back: closed, caught: caught ?? null, selectable, short, overlap, kinds, foot: { atNewest, up } };
  await act(async () => { for (const r of [talk, transcript, bar]) r.unmount(); });
  return seen;
}
