// Recorded conversations, with every name, place and file changed: a channel with threads and questions, a talk with one agent, and an
// agent's own transcript. The channel goes through the protocol's types as a store would hold them; `NOW` is fixed so a picture of it is
// the same every time.
import type { AskView, DeliveryTrail, Elicitation, ElicitationState } from '@distri/protocol';
import { conversationRows, describeCall, messageOf, type MessageRow, type Row, type SubAgent, type Who } from '@distri/react-native/conversation';

export const NOW = new Date(2026, 11, 18, 15, 42, 20).getTime();
const ago = (minutes: number) => NOW / 1000 - minutes * 60;

export const ANA: Who = { id: 'm_ana', kind: 'person', name: 'Ana Duarte', handle: 'ana' };
export const RAVI: Who = { id: 'm_ravi', kind: 'person', name: 'Ravi Shah', handle: 'ravi' };
export const MIRA: Who = { id: 'm_mira', kind: 'person', name: 'Mira Okafor', handle: 'mira' };
export const SCOUT: Who = { id: 'm_scout', kind: 'agent', name: 'Scout', handle: 'scout' };
export const MASON: Who = { id: 'm_mason', kind: 'agent', name: 'Mason', handle: 'mason' };
export const HUB: Who = { id: 'hub', kind: 'system', name: 'Hub' };
export const MEMBERS = [ANA, RAVI, MIRA, SCOUT, MASON];

const THREAD = 'th_app';
const say = (id: string, from: Who, minutes: number, text: string, o: Partial<Parameters<typeof messageOf>[0]> = {}) =>
  messageOf({ id, from, at: ago(minutes), text, thread: THREAD, mine: from === ANA, seq: Number(id.slice(1)), ...o });

function askOf(message: string, prompt: string, o: Partial<AskView> = {}): AskView {
  const state: ElicitationState = o.outcome ? 'ELICITATION_STATE_RESOLVED' : 'ELICITATION_STATE_BLOCKED';
  const elicitation: Elicitation = { elicitationId: `e-${message}`, state, data: { prompt } };
  return {
    key: `t-${message}:e-${message}`, elicitationId: `e-${message}`, taskId: `t-${message}`, contextId: THREAD, messageId: message, state, open: !o.outcome, blocking: true,
    prompt, mayAnswer: [{ kind: 'member', id: ANA.id }], peopleOnly: true, mine: true, answeredByMe: false, elicitation, ...o,
  };
}
const trail = (messageId: string, state: DeliveryTrail['state'], minutes = 59, o: Partial<DeliveryTrail> = {}): DeliveryTrail =>
  ({ messageId, state, steps: ['queued', state], receivers: [{ receiver: SCOUT.id, state, at: new Date(NOW - minutes * 60_000).toISOString() }], ...o });

// ── a channel ──

const messages = [
  say('m1', RAVI, 26 * 60, 'The list on the phone jumps when an older page comes in. I can see it on **two** devices.'),
  say('m2', SCOUT, 26 * 60 - 4, 'Found it: the place is kept by the *first* row, and the first row changes. The fix is in `list.tsx`, about ten lines.'),
  say('m3', MIRA, 26 * 60 - 9, 'Nice, thank you.', { replyTo: 'm2' }),
  say('m4', RAVI, 26 * 60 - 12, 'Can it go out with the next build?', { replyTo: 'm2' }),
  say('m5', SCOUT, 26 * 60 - 13, 'Yes. It is in the branch `fix/list-place` and its tests are green.', { replyTo: 'm3' }),
  say('m6', ANA, 60, 'What is left before we can ship?'),
  say('m7', SCOUT, 58, [
    'Three things:', '', '1. the list fix, reviewed', '2. the new empty state', '   - on a phone', '   - on a wide screen', '3. the [notes](https://example.com/notes)', '',
    '| Check | Phone | Web |', '|:--|:-:|--:|', '| Type check | ok | ok |', '| Tests | 212 | 318 |', '| Size | 1.9 MB | 640 kB |', '', '- [x] translations', '- [ ] store pictures',
  ].join('\n')),
  say('m8', MIRA, 35, 'I would rather wait for the pictures.', { edited: true }),
  say('m9', RAVI, 34, '', { deleted: true }),
  say('m10', SCOUT, 12, 'Map or list on the first screen? Both are built.', { kind: 'ask' }),
  say('m11', MASON, 9, 'May I release **build 48** to the testers?', { kind: 'ask' }),
  say('m12', MASON, 6, 'The store wants a few words about this build.', { kind: 'ask' }),
  say('m13', RAVI, 4, 'Dark or light for the pictures?', { kind: 'ask' }),
  say('m14', ANA, 1, 'I will look at all three now.'),
];
const form = { type: 'object', required: ['title', 'track'], properties: { title: { type: 'string', title: 'Title', default: 'Build 48' }, track: { type: 'string', title: 'Track', enum: ['internal', 'testers', 'everyone'], default: 'testers' }, share: { type: 'integer', title: 'Share, %' }, notes: { type: 'string', title: 'What is new', maxLength: 500 } } };

export const CHANNEL_ASKS = [
  askOf('m10', 'Map or list on the first screen?', { choices: ['Map', 'List'] }),
  askOf('m11', 'May I release build 48 to the testers?'),
  askOf('m12', 'A few words about this build', { form }),
  // Which message asked this one is not plain (its task holds two asks), so it stands after them all.
  askOf('m15', 'Shall I also tidy the old build?', { messageId: undefined, choices: ['Yes, tidy it', 'Leave it'] }),
  askOf('m13', 'Dark or light for the pictures?', { choices: ['Dark', 'Light'], outcome: { outcome: 'accept', by: MIRA.id, choice: 'Dark', at: new Date(NOW - 120_000).toISOString() } }),
];
export const CHANNEL: Row[] = conversationRows(messages, {
  asks: CHANNEL_ASKS, trails: { m6: trail('m6', 'delivered'), m14: trail('m14', 'queued') }, name: (id) => MEMBERS.find((m) => m.id === id)?.name, nowMs: NOW,
  open: (ask) => (ask.messageId === 'm11' ? { ask, kind: 'approval', notice: 'No phone was told of it.' } : { ask }),
});

// ── what an agent did ──

const call = (key: string, minutes: number, name: string, input: unknown, text?: string, o: { failed?: boolean; seconds?: number } = {}) =>
  describeCall({ key, at: ago(minutes), name, input, result: text === undefined ? null : { text, failed: o.failed, at: ago(minutes) + (o.seconds ?? 4) } });
const reading = [
  call('c1', 48, 'Read', { file_path: 'src/list/List.tsx' }, Array.from({ length: 180 }, (_, i) => `line ${i + 1}`).join('\n')),
  call('c2', 47.8, 'Grep', { pattern: 'scrollTo' }, 'src/list/List.tsx:41\nsrc/list/List.tsx:96'),
  call('c3', 47.5, 'Edit', { file_path: 'src/list/List.tsx', old_string: 'const place = rows[0].y\nscrollTo(place)', new_string: 'const place = rows.find((r) => r.key === kept)?.y\nif (place != null) scrollTo(place)' }, 'ok', { seconds: 14 }),
];
const checking = [
  call('c4', 46, 'Bash', { command: 'pnpm test list' }, 'FAIL src/list/List.test.tsx\n  keeps the place when older ones come\n  expected 640, got 0', { failed: true, seconds: 31 }),
  call('c5', 44, 'Edit', { file_path: 'src/list/List.tsx', old_string: 'if (place != null) scrollTo(place)', new_string: 'if (place != null) scrollTo(place + above)' }, 'ok'),
  call('c6', 43.5, 'Bash', { command: 'pnpm test list' }, 'Tests 18 passed', { seconds: 29 }),
];
export const AGENTS: SubAgent[] = [
  { key: 'a1', at: ago(47), kind: 'Explore', about: 'Find every list that keeps a place', state: 'done', background: false, took: '1m 12s', call: call('a1c', 47, 'Agent', { description: 'Find every list that keeps a place', subagent_type: 'Explore' }, 'Four lists, all through List.tsx.', { seconds: 72 }) },
  { key: 'a2', at: ago(8), kind: 'Reviewer', about: 'Read the change with fresh eyes', state: 'running', background: true, took: null, call: call('a2c', 8, 'Agent', { description: 'Read the change with fresh eyes', subagent_type: 'Reviewer' }, 'Started.') },
];

// ── a talk with one agent: what is written between the two, and under an answer what it did ──

const row = (r: { key: string; at: MessageRow['at'] } & Omit<MessageRow, 'kind' | 'key' | 'at'>): MessageRow => ({ kind: 'message', ...r });
const own = (id: string, from: Who, minutes: number, text: string, o: Partial<MessageRow> = {}) => row({ key: id, at: ago(minutes), message: say(id, from, minutes, text), ...o });
export const DIRECT: Row[] = [
  own('m20', ANA, 50, 'Please fix the list that jumps, and tell me when it is in a build.', { trail: trail('m20', 'delivered', 49.9) }),
  { kind: 'activity', key: 's1', at: ago(49.9), icon: 'play', text: 'read your message with 2 others in one turn' },
  { kind: 'calls', key: 't1', at: ago(48), calls: reading },
  { kind: 'agent', key: 'a1', at: ago(47), agent: AGENTS[0] },
  { kind: 'calls', key: 't2', at: ago(46), calls: checking },
  { kind: 'activity', key: 's2', at: ago(44), icon: 'term', lead: 'asked another agent', text: ': read the change with fresh eyes', timed: true, end: 'details ›', onPress: () => undefined },
  own('m21', SCOUT, 42, 'Fixed. The place is now kept by the row you were reading:\n\n```ts\nconst place = rows.find((r) => r.key === kept)?.y\nif (place != null) scrollTo(place + above) // the room over it\n```\n\nIt goes out with **build 48**.', { loose: true }),
  { kind: 'note', key: 'n1', at: ago(20), text: 'Interrupted' },
  own('m22', SCOUT, 18, 'This is for Ravi too: the same fix covers the search list.', { loose: true, note: 'It had read messages of others in this turn' }),
  own('m23', ANA, 2, 'Great. Is the web one the same?', { trail: trail('m23', 'queued') }),
];

// ── an agent's transcript ──

export const TRANSCRIPT: Row[] = [
  own('m30', HUB, 50, 'Fix the list that jumps when an older page comes in. Work in a branch, with a test.', { brief: true }),
  own('m31', SCOUT, 49, 'I will read the list first, then write the test that shows the jump.', { loose: true }),
  { kind: 'calls', key: 'x1', at: ago(48), calls: reading },
  { kind: 'agent', key: 'x2', at: ago(47), agent: AGENTS[0] },
  own('m32', RAVI, 46.5, 'It also happens in the search.', { place: '#app' }),
  own('m33', MIRA, 46.4, 'Should the pictures wait for this?', { place: 'Store pictures', message: say('m33', MIRA, 46.4, 'Should the pictures wait for this?', { kind: 'ask' }) }),
  { kind: 'calls', key: 'x3', at: ago(46), calls: checking },
  own('m34', SCOUT, 42, 'The test is green. What changed:\n\n- the place is kept by the row that was read, not by the first one\n- the room over it is counted', { loose: true }),
  own('m35', ANA, 30, 'Good. Open the pull request, please.'),
  { kind: 'note', key: 'x4', at: ago(20), text: 'Interrupted' },
  { kind: 'agent', key: 'x5', at: ago(8), agent: AGENTS[1] },
  { kind: 'calls', key: 'x6', at: ago(2), calls: [call('c9', 2, 'Bash', { command: 'pnpm build' })] },
];
