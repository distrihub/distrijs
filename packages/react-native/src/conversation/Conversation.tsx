// What is said, drawn from its rows. Two looks of the same rows:
//   · a conversation: each writer's face, name and time, then the words; what an agent did between its words (its calls, its agents, the
//     messages it read) as one-line boxes under its name; a question answered in place;
//   · a transcript: my words at the right in a tinted box, the agent's plain with the time at the right, its calls folded, the messages
//     handed over together at a turn in one box.
// Every row is drawn by its own key, also in a turn: when an older one joins a turn, a line cuts it in two or a question finds its message,
// nothing in the rows is drawn anew, and what was opened or half written in them stays. A row that is the same data as before is not drawn
// again, whatever else changed.
import { memo, useMemo, useRef, type ReactNode } from 'react';
import { View } from 'react-native';
import { textOf } from '@distri/protocol';
import { Face, Rule, Time } from './bits';
import { DraftsProvider } from './drafts';
import { useHost, useLook, Words, type Who } from './host';
import { MarkdownView } from './markdown/MarkdownView';
import { ActsContext, ArrivedTogether, AskCard, AskHere, Body, Message, Mine, type ConversationActs } from './Message';
import { arrivals, turnsOf, withLines, type Arrived, type LineRow, type MessageRow, type Row, type Turn } from './rows';
import { sameProps } from './same';
import { Marked } from './Scroll';
import { Activity, SubAgentLine, ToolCalls } from './steps';
import { Text } from './text';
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
  /** The messages whose thread has a reply of mine that was not sent: each says so, and leads to its thread. */
  unsent?: ReadonlySet<string>;
  /** A transcript opened at a moment: its first row from then on says so, and `onFrom` is told where it stands each time that moves. */
  from?: At;
  onFrom?(y: number): void;
  /** After the last row: an open question, a card. */
  children?: ReactNode;
}

/** The callbacks as one value that stays the same while which of them are given does: a new function each time draws nothing again. */
function useActs(given: ConversationActs): ConversationActs {
  const latest = useRef(given);
  latest.current = given;
  const { onOpenThread, onCopyLink, onAnswer, onPutAside, onSendAgain } = given;
  const has = [!!onOpenThread, !!onCopyLink, !!onAnswer, !!onPutAside, !!onSendAgain];
  return useMemo(
    () => ({
      onOpenThread: has[0] ? (m) => latest.current.onOpenThread?.(m) : undefined,
      onCopyLink: has[1] ? (m) => latest.current.onCopyLink?.(m) : undefined,
      onAnswer: has[2] ? (a, x) => latest.current.onAnswer?.(a, x) ?? Promise.resolve() : undefined,
      onPutAside: has[3] ? (a) => latest.current.onPutAside?.(a) : undefined,
      onSendAgain: has[4] ? (m) => latest.current.onSendAgain?.(m) : undefined,
    }),
    has, // eslint-disable-line react-hooks/exhaustive-deps
  );
}

/** The thread a reply of mine to this row would be in. */
const threadOf = (r: MessageRow): string => (r.under && !r.answered && !r.answers ? r.under : r.message.id);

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
  unsent,
  from,
  onFrom,
  children,
  ...given
}: ConversationProps) {
  const { c } = useLook();
  const { words: w, testID: id, me, member } = useHost();
  const transcript = look === 'transcript',
    selfId = self?.id,
    selfName = self?.name;
  const acts = useActs(given);
  const told = useRef(onFrom);
  told.current = onFrom;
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
  // The words of a time change at midnight: every row is drawn again then.
  const today = day(Date.now(), w);
  const start = toMs(from),
    oldest = rows?.length ? (toMs(rows[0].at) ?? Infinity) : Infinity;
  const first = start != null && rows && (!more || oldest <= start) ? said.find((r) => (toMs(r.at) ?? 0) >= start - 1000) : undefined;
  const faint = { fontSize: 13, color: c.muted };
  const pieces = turns.flatMap((t, i) => piecesOf(t, i === 0, unsent, today));
  return (
    <DraftsProvider>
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
          {said.map((r) => (
            <TranscriptRow key={r.key} row={r} from={r === first} onFrom={told} today={today} />
          ))}
          {pieces.length ? <View>{pieces.map((p) => <Piece key={p.row.key} {...p} />)}</View> : null}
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
    </DraftsProvider>
  );
}

/** What a turn's first row has over it: the face, the name and the time. */
interface Head {
  who: Who;
  name: string;
  at: At;
  brief: boolean;
}
/** One row of a turn as it is drawn. `top`: a turn begins here, or a row stands alone, and there is one before it. `today` is not read:
 *  a new day draws it again. */
interface PieceProps {
  row: Row | Arrived;
  kind: Turn['by'];
  head: Head | null;
  /** The turn's writer, as called. */
  name: string;
  /** Its own time is said: not the one beside the name. */
  time: boolean;
  top: boolean;
  /** The notes of a turn of notes, said on one line. */
  notes?: string;
  unsent: boolean;
  today: string;
}

function piecesOf(t: Turn, first: boolean, unsent: ReadonlySet<string> | undefined, today: string): PieceProps[] {
  const turnTime = clock(t.at);
  const of = (r: Row | Arrived, i: number): PieceProps => ({
    row: r,
    kind: t.by,
    head: t.by === 'member' && i === 0 ? { who: t.who, name: t.name, at: t.at, brief: t.brief } : null,
    name: t.name,
    time: r.kind === 'message' && !r.message.mine && clock(r.at) !== turnTime,
    top: !(first && i === 0) && (i === 0 || t.by === 'own'),
    unsent: r.kind === 'message' && !!unsent?.has(threadOf(r)),
    today,
  });
  if (t.by === 'note') return [{ ...of(t.rows[0], 0), notes: t.rows.map((r) => (r.kind === 'note' ? r.text : '')).join(' · ') }];
  return t.rows.map(of);
}

const Piece = memo(function Piece({ row: r, kind, head, name, time, top, notes, unsent }: PieceProps) {
  const { c, sans } = useLook();
  const { words: w, testID: id, onMember } = useHost();
  const space = top ? { marginTop: 12 } : null;
  if (r.kind === 'line') return <View style={space}><Line row={r} /></View>;
  if (kind === 'note')
    return (
      <Words style={[{ fontSize: 12, color: c.faint, paddingLeft: 38 }, space]} testID={id('note')}>
        {notes} · <Time at={r.at} />
      </Words>
    );
  if (kind === 'own')
    return r.kind === 'ask' ? (
      <View style={[{ paddingLeft: 38, maxWidth: 598 }, space]}>
        <Marked id={r.key}>
          <AskCard row={r} />
        </Marked>
      </View>
    ) : (
      <View style={space}>
        <Marked id={r.key}>
          <TurnRow row={r} name={name} time={time} unsent={unsent} />
        </Marked>
      </View>
    );
  const shown = head ? head.name || w.someone : name;
  return (
    <View style={[{ flexDirection: 'row', gap: 10 }, space]} testID={head ? id('turn') : undefined}>
      <View style={{ width: 28, alignItems: 'center' }}>{head ? <Face who={{ ...head.who, name: shown }} size={28} /> : null}</View>
      <View style={{ flex: 1, minWidth: 0 }}>
        {head ? (
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
            <Text style={{ ...sans('700'), fontSize: 13, color: c.text }} onPress={onMember && head.who.id ? () => onMember(head.who) : undefined}>
              {shown}
            </Text>
            {head.brief ? <Words style={{ fontSize: 11, color: c.muted }}>{w.startedWith}</Words> : null}
            <Time at={head.at} />
          </View>
        ) : null}
        <Marked id={r.key}>
          <TurnRow row={r} name={name || w.someone} time={time} unsent={unsent} />
        </Marked>
      </View>
    </View>
  );
}, sameProps);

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

function TurnRow({ row: r, name, time, unsent }: { row: Row | Arrived; name: string; time: boolean; unsent: boolean }) {
  const { c } = useLook();
  switch (r.kind) {
    case 'message':
      return <Message row={r} name={name} time={time} unsent={unsent} />;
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
      return <>{r.render()}</>;
    case 'ask':
      return <AskCard row={r} />;
    case 'line':
      return null;
  }
}

/** `today` is not read: a new day draws it again. */
const TranscriptRow = memo(function TranscriptRow({
  row: r,
  from,
  onFrom,
}: {
  row: Row | Arrived;
  from: boolean;
  onFrom: { current?: (y: number) => void };
  today: string;
}) {
  const { c } = useLook();
  const { words: w, testID: id } = useHost();
  const body = (
    <Marked id={r.key}>
      <TranscriptBody row={r} />
    </Marked>
  );
  if (!from) return body;
  return (
    <View onLayout={(e) => onFrom.current?.(e.nativeEvent.layout.y)} style={{ gap: 6 }} testID={id('from')}>
      <Words style={{ fontSize: 12, color: c.accentInk }}>{w.from(clock(r.at))}</Words>
      {body}
    </View>
  );
}, sameProps);

function TranscriptBody({ row: r }: { row: Row | Arrived }) {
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
      return <>{r.render()}</>;
    case 'ask':
      return <AskCard row={r} />;
    case 'line':
      return <Line row={r} />;
    case 'message': {
      if (r.message.mine || r.brief)
        return <Mine text={textOf(r.message.message)} message={r.message} at={r.at} testID={id('mine')} />;
      return (
        <View style={{ flexDirection: 'row', gap: 10, maxWidth: '96%' }} testID={id('said')}>
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Body message={r.message} />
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
