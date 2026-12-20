// What is said, drawn from its rows. Two looks of the same rows:
//   · a conversation: each writer's face, name and time, then the words; what an agent did between its words (its calls, its agents, the
//     messages it read) as one-line boxes under its name; a question answered in place;
//   · a transcript: my words at the right in a tinted box, the agent's plain with the time at the right, its calls folded, the messages
//     handed over together at a turn in one box.
import { Fragment, useMemo, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { textOf } from '@distri/protocol';
import { Face, Rule, Time } from './bits';
import { useHost, useLook, Words } from './host';
import { MarkdownView } from './markdown/MarkdownView';
import { ActsContext, ArrivedTogether, AskCard, AskHere, Message, Mine, type ConversationActs } from './Message';
import { arrivals, turnsOf, withLines, type Arrived, type LineRow, type Row, type Turn } from './rows';
import { Marked } from './Scroll';
import { Activity, SubAgentLine, ToolCalls } from './steps';
import { clock, day, toMs, type At } from './time';

export interface ConversationProps extends ConversationActs {
  /** Oldest first; null while they are read. */
  rows: readonly Row[] | null;
  look?: 'conversation' | 'transcript';
  /** What an empty one says. */
  empty?: string;
  /** Why they could not be read. */
  error?: string | null;
  /** A part of them could not be read, in words; the rest is shown. */
  partly?: string | null;
  /** The stream fell behind and what is here is being read again (`StreamState.lagged` or `.stale`): said at the foot until it is over. */
  behind?: boolean;
  /** There are older ones, read as one scrolls up. */
  more?: boolean;
  /** The agent whose talk it is, as it is called here. */
  self?: { id: string; name: string };
  /** The names of who is writing now. */
  typing?: readonly string[];
  /** Words of mine that were sent and are not among the rows yet, and what is said under each. */
  queued?: readonly string[];
  queuedNote?: string | null;
  /** A line before each new day. */
  days?: boolean;
  /** The place (`seq`) of the last message I have read: a line stands before the first one after it. */
  unreadAfter?: number | null;
  /** A transcript opened at a moment: its first row from then on says so, and `onFrom` is told where it stands each time that moves. */
  from?: At;
  onFrom?(y: number): void;
  /** After the last row: an open question, a card. */
  children?: ReactNode;
}

export function Conversation({
  rows,
  look = 'conversation',
  empty,
  error,
  partly,
  behind,
  more,
  self,
  typing = [],
  queued = [],
  queuedNote,
  days,
  unreadAfter,
  from,
  onFrom,
  children,
  onOpenThread,
  onCopyLink,
  onAnswer,
  onPutAside,
  onSendAgain,
}: ConversationProps) {
  const { c } = useLook();
  const { words: w, testID: id, me, member } = useHost();
  const transcript = look === 'transcript',
    selfId = self?.id,
    selfName = self?.name;
  const acts = useMemo(
    () => ({ onOpenThread, onCopyLink, onAnswer, onPutAside, onSendAgain }),
    [onOpenThread, onCopyLink, onAnswer, onPutAside, onSendAgain],
  );
  const lined = useMemo(() => withLines(rows ?? [], { days, unreadAfter }), [rows, days, unreadAfter]);
  const said = useMemo(() => (transcript ? arrivals(lined) : []), [transcript, lined]);
  const turns = useMemo(
    () =>
      transcript
        ? []
        : turnsOf(lined, {
            self: selfId != null && selfName != null ? { id: selfId, name: selfName } : undefined,
            doing: w.agent,
            me,
            nameOf: (who) => (who.id ? member?.(who.id)?.name : undefined),
          }),
    [transcript, lined, selfId, selfName, w.agent, me, member],
  );
  const start = toMs(from),
    oldest = rows?.length ? (toMs(rows[0].at) ?? Infinity) : Infinity;
  const first = start != null && rows && (!more || oldest <= start) ? said.find((r) => (toMs(r.at) ?? 0) >= start - 1000) : undefined;
  const faint = { fontSize: 13, color: c.muted };
  return (
    <ActsContext.Provider value={acts}>
      <View style={{ gap: transcript ? 10 : 12 }} testID={id(look)}>
        {error ? (
          <Words accessibilityRole="alert" style={{ fontSize: 13, color: c.red }} testID={id('error')}>
            {error}
          </Words>
        ) : null}
        {!rows && !error ? <Words style={faint}>{w.reading}</Words> : null}
        {partly ? (
          <Words style={{ fontSize: 13, color: c.red }} testID={id('partly')}>
            {partly}
          </Words>
        ) : null}
        {more ? (
          <Words style={{ alignSelf: 'center', fontSize: 12, color: c.faint }} testID={id('earlier')}>
            {w.earlier}
          </Words>
        ) : null}
        {rows && !rows.length && !partly && !behind && !queued.length && empty ? (
          <Words style={faint} testID={id('empty')}>
            {empty}
          </Words>
        ) : null}
        {said.map((r) =>
          r === first ? (
            <View key={r.key} onLayout={(e) => onFrom?.(e.nativeEvent.layout.y)} style={{ gap: 6 }} testID={id('from')}>
              <Words style={{ fontSize: 12, color: c.accentInk }}>{w.from(clock(r.at))}</Words>
              <TranscriptRow row={r} />
            </View>
          ) : (
            <TranscriptRow key={r.key} row={r} />
          ),
        )}
        {turns.map((t) => (
          <TurnOf key={t.key} turn={t} />
        ))}
        {queued.map((q, i) =>
          transcript ? (
            <Mine key={`q${i}`} text={q} note={queuedNote} testID={id('queued')} />
          ) : (
            <View key={`q${i}`} style={{ paddingLeft: 38, opacity: 0.75 }} testID={id('queued')}>
              <MarkdownView text={q} selectable />
              {queuedNote ? <Words style={{ fontSize: 11, color: c.muted, marginTop: 2 }}>{queuedNote}</Words> : null}
            </View>
          ),
        )}
        {behind ? (
          <Words accessibilityRole="alert" style={{ fontSize: 12, color: c.amber }} testID={id('behind')}>
            {w.behind}
          </Words>
        ) : null}
        {typing.length ? (
          <Words style={{ fontSize: 12, color: c.muted, paddingLeft: 38 }} testID={id('typing')}>
            {w.typing(typing)}
          </Words>
        ) : null}
        {children}
      </View>
    </ActsContext.Provider>
  );
}

/** The line before a new day, or before what is new to the reader. */
function Line({ row: r }: { row: LineRow }) {
  const { c } = useLook();
  const { words: w, testID: id } = useHost();
  return r.line === 'unread' ? (
    <Rule both color={c.accentInk} testID={id('unread')}>
      {w.unread}
    </Rule>
  ) : (
    <Rule both testID={id('day')}>
      {day(r.at, w)}
    </Rule>
  );
}

/** One writer's turn: the face, the name and time once, then what they did and said. */
function TurnOf({ turn: t }: { turn: Turn }) {
  const { c, sans } = useLook();
  const { words: w, testID: id, onMember } = useHost();
  const first = t.rows[0];
  if (first.kind === 'line') return <Line row={first} />;
  if (t.by === 'note')
    return (
      <Words style={{ fontSize: 12, color: c.faint, paddingLeft: 38 }} testID={id('note')}>
        {t.rows.map((r) => (r.kind === 'note' ? r.text : '')).join(' · ')} · <Time at={t.at} />
      </Words>
    );
  if (t.by === 'own')
    return (
      <>
        {t.rows.map((r) =>
          r.kind === 'ask' ? (
            <View key={r.key} style={{ paddingLeft: 38, maxWidth: 598 }}>
              <AskCard ask={r.ask} />
            </View>
          ) : r.kind === 'own' ? (
            <Marked key={r.key} id={r.key}>
              {r.render()}
            </Marked>
          ) : null,
        )}
      </>
    );
  const name = t.name || w.someone;
  return (
    <View style={{ flexDirection: 'row', gap: 10 }} testID={id('turn')}>
      <View style={{ width: 28, alignItems: 'center' }}>
        <Face who={{ ...t.who, name }} size={28} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
          <Text style={{ ...sans('700'), fontSize: 13, color: c.text }} onPress={onMember && t.who.id ? () => onMember(t.who) : undefined}>
            {name}
          </Text>
          {t.brief ? <Words style={{ fontSize: 11, color: c.muted }}>{w.startedWith}</Words> : null}
          <Time at={t.at} />
        </View>
        {t.rows.map((r) => (
          <TurnRow key={r.key} row={r} turn={t} name={name} />
        ))}
      </View>
    </View>
  );
}

function TurnRow({ row: r, turn: t, name }: { row: Row | Arrived; turn: Turn; name: string }) {
  const { c } = useLook();
  switch (r.kind) {
    case 'message':
      return (
        <Marked id={r.key}>
          <Message row={r} name={name} time={!r.message.mine && clock(r.at) !== clock(t.at)} />
        </Marked>
      );
    case 'arrived':
      return <ArrivedTogether arrived={r} thin />;
    case 'calls':
      return <ToolCalls calls={r.calls} at={r.at} thin />;
    case 'agent':
      return <SubAgentLine agent={r.agent} thin />;
    case 'activity':
      return <Activity row={r} />;
    case 'note':
      return (
        <Words style={{ fontSize: 12, color: c.faint, marginTop: 4 }}>
          {r.text} · <Time at={r.at} />
        </Words>
      );
    case 'own':
      return <Fragment>{r.render()}</Fragment>;
    case 'ask':
      return <AskCard ask={r.ask} />;
    case 'line':
      return null;
  }
}

function TranscriptRow({ row: r }: { row: Row | Arrived }) {
  const { c } = useLook();
  const { testID: id } = useHost();
  switch (r.kind) {
    case 'arrived':
      return <ArrivedTogether arrived={r} />;
    case 'calls':
      return <ToolCalls calls={r.calls} at={r.at} />;
    case 'agent':
      return <SubAgentLine agent={r.agent} />;
    case 'activity':
      return <Activity row={r} />;
    case 'note':
      return (
        <Words style={{ fontSize: 12, color: c.muted }} testID={id('note')}>
          {r.text} · <Time at={r.at} size={10.5} />
        </Words>
      );
    case 'own':
      return <Fragment>{r.render()}</Fragment>;
    case 'ask':
      return <AskCard ask={r.ask} />;
    case 'line':
      return <Line row={r} />;
    case 'message': {
      const text = textOf(r.message.message);
      if (r.message.mine || r.brief) return <Mine text={text} at={r.at} testID={id('mine')} />;
      return (
        <View style={{ flexDirection: 'row', gap: 10, maxWidth: '96%' }} testID={id('said')}>
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <MarkdownView text={text} selectable />
            {r.ask ? <AskHere ask={r.ask} /> : null}
          </View>
          <View style={{ paddingTop: 2 }}>
            <Time at={r.at} size={10.5} />
          </View>
        </View>
      );
    }
  }
}
