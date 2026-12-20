// What no-dom.test.ts runs in a realm with no page: each piece drawn by React's test renderer, and pressed.
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import type { ReactElement } from 'react';
import { opened, pressBack } from './react-native';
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
  const bar = await draw(<WorkingBar working since={AT} agents={[agent]} name="Scout" onInterrupt={() => undefined} />);
  await press(at(bar, 'agents')[0]);
  const seen = { turns, calls, transcript: at(transcript, 'transcript').length === 1, thread: words(thread.root.findAll((n) => n.type === 'Text' && n.props.accessibilityRole === 'header')[0]), answered, menu, opened: [...opened], working: at(bar, 'working').length === 1, back: closed };
  await act(async () => { for (const r of [talk, transcript, thread, bar]) r.unmount(); });
  return seen;
}
