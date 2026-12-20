// A conversation as the rows it is drawn from, oldest first. A row of words is the protocol's own message (`MessageView`, its ask, its
// trail, its replies); what else stands between words is a row of its own. Pure: an app makes the rows from its store and the pieces draw.
import { sender as senderOf, SENDER_URI, textOf, type AskView, type DeliveryTrail, type MessageView } from '@distri/protocol';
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
/** The line before a new day, and the one before what is new to the reader. */
export interface LineRow {
  kind: 'line';
  key: string;
  at: At;
  line: 'day' | 'unread';
}
export type Row = MessageRow | CallsRow | SubAgentRow | ActivityRow | NoteRow | OwnRow | LineRow;

/** The messages of elsewhere handed to an agent together. */
export interface Arrived {
  kind: 'arrived';
  key: string;
  at: At;
  messages: MessageRow[];
}

/** One writer's turn: what they did and said, one after another. A note, a row of the app's and a line are nobody's. */
export interface Turn {
  key: string;
  by: 'member' | 'note' | 'own' | 'line';
  who: Who;
  name: string;
  at: At;
  brief: boolean;
  rows: (Row | Arrived)[];
}

export const isAsk = (r: MessageRow): boolean => r.message.kind === 'ask';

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
  /** What an app knows of an open ask beside the protocol. */
  open?(ask: AskView): OpenAsk | null;
  nowMs?: number;
}

/** The rows of a conversation from the protocol's store: each message with its ask, its trail and its thread. */
export function conversationRows(
  messages: readonly MessageView[],
  { asks = [], trails = {}, name, threads = true, open = (ask) => ({ ask }), nowMs = Date.now() }: ConversationParts = {},
): MessageRow[] {
  const here = new Map(messages.map((m) => [m.id, m])),
    askOf = new Map(asks.flatMap((a) => (a.messageId ? [[a.messageId, a] as const] : [])));
  // The message a reply's thread is under: the first one up the chain that replies to nothing. A ring of replies ends where it began.
  const root = (m: MessageView): string | null => {
    const been = new Set([m.id]);
    let at = m.replyTo ?? null;
    for (let up = at ? here.get(at) : undefined; up?.replyTo && !been.has(up.id); up = here.get(up.replyTo)) {
      been.add(up.id);
      at = up.replyTo;
    }
    return at;
  };
  const replies = new Map<string, MessageView[]>(),
    rows: MessageRow[] = [];
  for (const m of messages) {
    const to = m.replyTo != null ? root(m) : null;
    if (threads && to != null && to !== m.id && here.has(to)) {
      replies.set(to, [...(replies.get(to) ?? []), m]);
      continue;
    }
    const ask = askOf.get(m.id),
      by = ask?.outcome?.by;
    const takes = ask && ask.mine && ask.open && (ask.expiresAt === undefined || nowMs < Date.parse(ask.expiresAt)) ? open(ask) : null;
    const said =
      ask?.outcome?.outcome === 'accept' && by ? `${name?.(by) ?? by}${ask.outcome.choice ? `: ${ask.outcome.choice}` : ''}` : null;
    rows.push({
      kind: 'message',
      key: m.id,
      at: sentAt(m, nowMs),
      message: m,
      ask: takes,
      answered: said,
      trail: m.mine ? (trails[m.id] ?? null) : null,
      ...(threads && to != null && to !== m.id ? { under: to } : null),
    });
  }
  return rows.map((r) => ({ ...r, replies: replies.get(r.key) ?? [] }));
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
  // Whose the doing is: the agent whose words are in this talk and come from nowhere else.
  const own = rows.find(
    (r): r is MessageRow => r.kind === 'message' && r.place == null && !r.message.mine && !r.brief && !!r.message.sender?.id,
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
    const by = r.kind === 'note' || r.kind === 'own' || r.kind === 'line' ? r.kind : 'member';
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
    else out.push({ key: `t-${r.key}`, by, who, name, at: r.at, brief, rows: [r] });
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
