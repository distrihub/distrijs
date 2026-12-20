// A conversation as the rows it is drawn from, oldest first. A row of words is the protocol's own message (`MessageView`, its ask, its
// trail, its replies); what else stands between words is a row of its own. Pure: an app makes the rows from its store and the pieces draw.
import {
  askTakesAnswer,
  sender as senderOf,
  SENDER_URI,
  textOf,
  type AskView,
  type DeliveryTrail,
  type MessageView,
  type Part,
} from '@distri/protocol';
import type { ReactNode } from 'react';
import type { SubAgent, ToolCall } from './calls';
import type { Who } from './host';
import type { IconName } from './icons';
import { sameDay, toMs, type At } from './time';

/** One field of a question's form. */
export interface AskField {
  key: string;
  label: string;
  required?: boolean;
  /** Default: one line of text. */
  kind?: 'text' | 'long' | 'choice';
  choices?: readonly string[];
  /** Filled in already. */
  value?: string;
  /** Shown, not changed. */
  fixed?: boolean;
}

/** A question that takes an answer where it stands, with what an app knows beside the protocol's `AskView`. */
export interface OpenAsk {
  ask: AskView;
  /** `approval`: a yes or a no. Default: `form` when it has fields, else `question`. */
  kind?: 'approval' | 'form' | 'question';
  /** What is picked from, when an option has an id of its own. Default: the ask's choices, each its own id. */
  options?: readonly { id: string; label: string }[];
  /** Default: read from the ask's form (`fieldsOf`). */
  fields?: readonly AskField[];
  /** One line to know before answering, in amber. */
  notice?: string | null;
  /** Why the last answer or putting aside was refused. */
  refused?: string | null;
  /** Put aside: what that means, and the way back while there is one. */
  aside?: { words: string; back?(): void } | null;
  /** Whether it can be put aside at all. */
  canPutAside?: boolean;
  /** Putting it aside was refused and it is closed now all the same: it waits for nobody. `ok` takes the words away. */
  lost?: { why: string; ok(): void } | null;
}

/** How a question raised by a message ended, when that was no answer: declined (with the words why, when there are some), withdrawn, or
 *  left until its time was over. */
export interface AskEnded {
  how: 'declined' | 'withdrawn' | 'timed out';
  /** Who, as they are called. */
  who?: string;
  words?: string;
}

export interface MessageRow {
  kind: 'message';
  key: string;
  at: At;
  message: MessageView;
  /** What its writer is called here, when not by the name it was sent with. */
  name?: string;
  /** An ask it raised that I may answer now. */
  ask?: OpenAsk | null;
  /** How an ask it raised was answered: "Ana: Ship". */
  answered?: string | null;
  /** How an ask it raised ended otherwise. */
  ended?: AskEnded | null;
  /** It answers an ask; `quote`: what was asked. */
  answers?: boolean;
  quote?: string | null;
  trail?: DeliveryTrail | null;
  /** The messages of its thread. */
  replies?: readonly MessageView[];
  /** A reply in a row of its own: the message whose thread it is in, which is not among the rows. */
  under?: string;
  /** The conversation it came from, when that is not this one: several handed over at one turn are drawn as one row. */
  place?: string | null;
  /** What an agent was started with. */
  brief?: boolean;
  /** A line over it. */
  note?: string | null;
  /** What an agent said in its own work, no message of the conversation: there is nothing to reply to or to link. */
  loose?: boolean;
}

export interface CallsRow {
  kind: 'calls';
  key: string;
  at: At;
  calls: readonly ToolCall[];
}
export interface SubAgentRow {
  kind: 'agent';
  key: string;
  at: At;
  agent: SubAgent;
}
/** One line of what was done. */
export interface ActivityRow {
  kind: 'activity';
  key: string;
  at: At;
  icon?: IconName;
  /** The first words, stronger. */
  lead?: string;
  text: string;
  /** Its time is said at the row's end. */
  timed?: boolean;
  end?: string | null;
  onPress?(): void;
  /** Never cut short. */
  whole?: boolean;
  /** Faint words with no box. */
  bare?: boolean;
  /** It belongs to the turn before it, whoever's that is. */
  follows?: boolean;
}
export interface NoteRow {
  kind: 'note';
  key: string;
  at: At;
  text: string;
}
/** A row the app draws itself (a run it started, a card of its own). In turns it stands alone, under nobody's name. */
export interface OwnRow {
  kind: 'own';
  key: string;
  at: At;
  render(): ReactNode;
}
/** A question that stands at no message among the rows: its message is not known or not read, or it is in a thread (`under`, the message
 *  the thread is under). `unplaced`: nothing says which conversation it is of. */
export interface AskRow {
  kind: 'ask';
  key: string;
  at: At;
  ask: OpenAsk;
  under?: string;
  unplaced?: boolean;
}
/** The line before a new day, and the one before what is new to the reader. */
export interface LineRow {
  kind: 'line';
  key: string;
  at: At;
  line: 'day' | 'unread';
}
export type Row = MessageRow | CallsRow | SubAgentRow | ActivityRow | NoteRow | OwnRow | AskRow | LineRow;

/** The messages of elsewhere handed to an agent together. */
export interface Arrived {
  kind: 'arrived';
  key: string;
  at: At;
  messages: MessageRow[];
}

/** One writer's turn: what they did and said, one after another. A note, a row of the app's and a line are nobody's. A turn has no key of
 *  its own: its rows are drawn by theirs, so that nothing in them is drawn anew when an older one joins it or a line cuts it in two. */
export interface Turn {
  by: 'member' | 'note' | 'own' | 'line';
  who: Who;
  name: string;
  at: At;
  brief: boolean;
  rows: (Row | Arrived)[];
}

export const isAsk = (r: MessageRow): boolean => r.message.kind === 'ask';

/** What a message has beside its words: files, pictures, data. */
export const filesOf = (m: MessageView): Part[] => (m.deleted ? [] : m.message.parts.filter((p) => p.text === undefined));

const NOBODY: Who = { id: '', kind: 'system', name: '' };

/** Who wrote a message, as it is drawn: what the hub stamped, me while it has not yet, else nobody known. */
export const whoOf = (m: MessageView, me?: Who): Who => m.sender ?? (m.mine && me ? me : NOBODY);

/** A message from plain values, for what did not come from the protocol's store: an agent's own words, an older hub's events. */
export function messageOf(m: {
  id: string;
  at: At;
  text: string;
  from: Who;
  mine?: boolean;
  thread?: string;
  kind?: MessageView['kind'];
  seq?: number;
  edited?: boolean;
  deleted?: boolean;
  replyTo?: string;
}): MessageView {
  const sentAt = new Date(toMs(m.at) ?? 0).toISOString(),
    contextId = m.thread ?? '';
  const sender = {
    id: m.from.id,
    kind: m.from.kind,
    name: m.from.name,
    handle: m.from.handle ?? '',
    standing: m.from.kind === 'system' ? ('engine' as const) : ('member' as const),
    sentAt,
  };
  return {
    id: m.id,
    contextId,
    sender,
    mine: !!m.mine,
    kind: m.kind ?? 'note',
    status: 'sent',
    rev: m.edited ? 1 : 0,
    deleted: !!m.deleted,
    reactions: [],
    pinned: false,
    message: {
      messageId: m.id,
      contextId,
      role: m.from.kind === 'agent' ? 'ROLE_AGENT' : 'ROLE_USER',
      parts: m.deleted ? [] : [{ text: m.text }],
      extensions: [SENDER_URI],
      metadata: { [SENDER_URI]: sender },
    },
    ...(m.seq != null ? { seq: m.seq } : null),
    ...(m.edited ? { editedAt: sentAt } : null),
    ...(m.replyTo != null ? { replyTo: m.replyTo } : null),
  };
}

/** When a message was said; one the hub has not stamped yet is said `now`. */
export const sentAt = (m: MessageView, now: At = Date.now()): At => m.sender?.sentAt ?? senderOf.peek(m.message)?.sentAt ?? now;

export interface ConversationParts {
  /** The asks of the conversation (the values of `ProtocolState.asks`). */
  asks?: readonly AskView[];
  /** The trails of what I sent, by message id (`ProtocolState.deliveries`). */
  trails?: { readonly [messageId: string]: DeliveryTrail | undefined };
  /** A member's name, for who answered an ask. */
  name?(id: string): string | undefined;
  /** Replies stand under the message they reply to, as a channel has them. False: every message is a row, as between two. Default true. */
  threads?: boolean;
  /** The conversation's id, so that an ask of another is not taken for one of this. Default: the messages' own. */
  thread?: string;
  /** What an app knows of an open ask beside the protocol. */
  open?(ask: AskView): OpenAsk | null;
  nowMs?: number;
}

/** Makes the row of a message, with what the store has of it: its ask while it takes an answer, how that ended, its trail. */
function rowMaker({ asks = [], trails = {}, name, open = (ask) => ({ ask }), nowMs = Date.now() }: ConversationParts) {
  const askOf = new Map(asks.flatMap((a) => (a.messageId ? [[a.messageId, a] as const] : [])));
  // A question whose message was deleted has no words left: there is nothing to answer.
  const takes = (ask: AskView | undefined): OpenAsk | null =>
    ask && ask.mine && ask.prompt !== '' && askTakesAnswer(ask, nowMs) ? open(ask) : null;
  const who = (id: string | undefined) => (id ? (name?.(id) ?? id) : undefined);
  const endOf = (ask: AskView | undefined): AskEnded | null => {
    if (!ask) return null;
    const o = ask.outcome;
    if (o?.outcome === 'decline') return { how: 'declined', who: who(o.by), words: o.choice };
    if (o?.outcome === 'cancel') return { how: 'withdrawn', who: who(o.by) };
    if (o?.outcome === 'timed_out' || (!o && ask.open && !askTakesAnswer(ask, nowMs))) return { how: 'timed out' };
    return null;
  };
  const rowOf = (m: MessageView): MessageRow => {
    const ask = askOf.get(m.id),
      by = ask?.outcome?.by;
    const answered =
      ask?.outcome?.outcome === 'accept' && by ? `${name?.(by) ?? by}${ask.outcome.choice ? `: ${ask.outcome.choice}` : ''}` : null;
    return {
      kind: 'message',
      key: m.id,
      at: sentAt(m, nowMs),
      message: m,
      ask: m.deleted ? null : takes(ask),
      answered,
      ended: m.deleted ? null : endOf(ask),
      trail: m.mine ? (trails[m.id] ?? null) : null,
    };
  };
  return { rowOf, takes };
}

/** Each reply under the message its thread is under: the first one up the chain that replies to nothing. A ring of replies ends where it
 *  began. */
function rootsOf(messages: readonly MessageView[]): (m: MessageView) => string | null {
  const here = new Map(messages.map((m) => [m.id, m]));
  return (m) => {
    const been = new Set([m.id]);
    let at = m.replyTo ?? null;
    for (let up = at ? here.get(at) : undefined; up?.replyTo && !been.has(up.id); up = here.get(up.replyTo)) {
      been.add(up.id);
      at = up.replyTo;
    }
    return at === m.id ? null : at;
  };
}

/** The rows of a conversation from the protocol's store: each message with its ask, its trail and its thread. An ask that waits on me and
 *  stands at no row here comes after them all as a row of its own: the store cannot always tell which message asked, the message may be
 *  further back, or a reply in a thread (said with `under`), and an ask may not say which conversation it is of (`unplaced`; also all of them
 *  when the conversation's id is not known). It is never left out. Make them again when `useOpenAsks` changes: one leaves it as its time
 *  ends. */
export function conversationRows(messages: readonly MessageView[], parts: ConversationParts = {}): (MessageRow | AskRow)[] {
  const { asks = [], threads = true, thread = messages[0]?.contextId || undefined, nowMs = Date.now() } = parts;
  const { rowOf, takes } = rowMaker({ ...parts, nowMs });
  const here = new Set(messages.map((m) => m.id)),
    root = rootsOf(messages);
  const replies = new Map<string, MessageView[]>(),
    rows: MessageRow[] = [];
  for (const m of messages) {
    const to = threads ? root(m) : null;
    if (to != null && here.has(to)) replies.set(to, [...(replies.get(to) ?? []), m]);
    else rows.push({ ...rowOf(m), ...(to != null ? { under: to } : null) });
  }
  const foot = rows[rows.length - 1]?.at ?? nowMs,
    drawn = new Set(rows.map((r) => r.key));
  const unplaced = (a: AskView) => thread === undefined || !a.contextId;
  const loose = asks.filter((a) => (unplaced(a) || a.contextId === thread) && (a.messageId === undefined || !drawn.has(a.messageId)));
  return [
    ...rows.map((r) => ({ ...r, replies: replies.get(r.key) ?? [] })),
    ...loose.flatMap((a): AskRow[] => {
      const ask = a.prompt ? takes(a) : null,
        to = a.messageId !== undefined && here.has(a.messageId) ? root(messages.find((m) => m.id === a.messageId)!) : null;
      if (!ask) return [];
      return [{ kind: 'ask', key: `ask-${a.key}`, at: foot, ask, ...(to != null ? { under: to } : null), ...(unplaced(a) ? { unplaced: true } : null) }];
    }),
  ];
}

/** One message's thread from the same messages: the message and its replies, each with its own ask and trail, for `ThreadPane`. */
export function threadRows(
  messages: readonly MessageView[],
  message: string,
  parts: ConversationParts = {},
): { root: MessageRow | null; replies: MessageRow[] } {
  const { rowOf } = rowMaker(parts),
    root = rootsOf(messages),
    top = messages.find((m) => m.id === message);
  return { root: top ? rowOf(top) : null, replies: messages.filter((m) => m.id !== message && root(m) === message).map(rowOf) };
}

/** The rows with a line before each new day, and one before the first message that is new to the reader. `unreadAfter`: the place of the last
 *  one read (`ThreadView.lastReadSeq`); my own messages are never new to me. */
export function withLines(rows: readonly Row[], { days, unreadAfter }: { days?: boolean; unreadAfter?: number | null }): Row[] {
  const out: Row[] = [];
  let marked = unreadAfter == null;
  rows.forEach((r, i) => {
    if (days && (i === 0 || !sameDay(rows[i - 1].at, r.at))) out.push({ kind: 'line', key: `day-${r.key}`, at: r.at, line: 'day' });
    if (!marked && r.kind === 'message' && !r.message.mine && (r.message.seq ?? 0) > unreadAfter!) {
      marked = true;
      out.push({ kind: 'line', key: `unread-${r.key}`, at: r.at, line: 'unread' });
    }
    out.push(r);
  });
  return out;
}

/** The messages of elsewhere that came at one turn as one row; asks before the rest of them. */
export function arrivals(rows: readonly Row[]): (Row | Arrived)[] {
  const out: (Row | Arrived)[] = [];
  for (const r of rows) {
    if (r.kind !== 'message' || r.message.mine || r.place == null) {
      out.push(r);
      continue;
    }
    const last = out[out.length - 1];
    if (last?.kind === 'arrived') last.messages.push(r);
    else out.push({ kind: 'arrived', key: `in-${r.key}`, at: r.at, messages: [r] });
  }
  return out.map((r) =>
    r.kind === 'arrived' ? { ...r, messages: [...r.messages].sort((a, b) => Number(isAsk(b)) - Number(isAsk(a))) } : r,
  );
}

/** A conversation as turns: a name is said once for what one writer says and does in a row. What an agent did (its calls, its agents, the
 *  messages it read) is under its own name. `self`: the agent whose talk it is, as it is called here. `doing`: what one is called whose
 *  doing it is when no word of its own says it. `me`: who I am, for what the hub has not stamped yet. `nameOf`: a member's name as it is
 *  now. `gap`: seconds after which a name is said again. */
export function turnsOf(
  rows: readonly Row[],
  {
    self,
    doing = 'its agent',
    me,
    nameOf,
    gap = 15 * 60,
  }: { self?: { id: string; name: string }; doing?: string; me?: Who; nameOf?(who: Who): string | undefined; gap?: number } = {},
): Turn[] {
  const called = (r: MessageRow, who: Who): string => (who.id && who.id === self?.id ? self.name : (r.name ?? nameOf?.(who) ?? who.name));
  // Whose the doing is: the agent whose words are in this talk and come from nowhere else. Never a person.
  const own = rows.find(
    (r): r is MessageRow => r.kind === 'message' && r.place == null && !r.message.mine && !r.brief && r.message.sender?.kind === 'agent',
  );
  const doer: Who | null = self
    ? { id: self.id, kind: 'agent', name: self.name }
    : own
      ? { ...whoOf(own.message), name: called(own, whoOf(own.message)) }
      : null;
  const out: Turn[] = [];
  for (const r of arrivals(rows)) {
    // A note in a talk of one agent's is under the turn it is about.
    if (self && (r.kind === 'note' || (r.kind === 'activity' && r.follows)) && out.length && out[out.length - 1].by !== 'line') {
      out[out.length - 1].rows.push(r);
      continue;
    }
    const by = r.kind === 'ask' ? 'own' : r.kind === 'note' || r.kind === 'own' || r.kind === 'line' ? r.kind : 'member';
    const who = r.kind === 'message' ? whoOf(r.message, me) : by === 'member' ? (doer ?? { id: '', kind: 'agent', name: doing }) : NOBODY;
    const name = r.kind === 'message' ? called(r, who) : who.name;
    const brief = r.kind === 'message' && !!r.brief;
    const last = out[out.length - 1];
    const end = last ? (toMs(last.rows[last.rows.length - 1].at) ?? 0) : 0;
    if (
      last &&
      by !== 'line' &&
      last.by === by &&
      last.who.id === who.id &&
      last.name === name &&
      last.brief === brief &&
      (toMs(r.at) ?? 0) - end < gap * 1000
    )
      last.rows.push(r);
    else out.push({ by, who, name, at: r.at, brief, rows: [r] });
  }
  return out;
}

/** The words of mine that were sent and are not among the rows yet. */
export function stillQueued<T extends { text: string; at: At }>(queued: readonly T[], rows: readonly Row[]): T[] {
  return queued.filter(
    (q) =>
      !rows.some(
        (r) =>
          r.kind === 'message' &&
          r.message.mine &&
          (toMs(r.at) ?? 0) >= (toMs(q.at) ?? 0) - 60_000 &&
          textOf(r.message.message).trim() === q.text.trim(),
      ),
  );
}
