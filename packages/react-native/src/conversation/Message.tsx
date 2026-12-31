// A message as it stands in a conversation: its words and files, what became of it, its ask, who replied, and what may be done with it.
import { createContext, useContext, useState, type ReactNode } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';
import { deliveryStep, textOf, type DeliveryTrail, type MessageView, type Part } from '@distri/protocol';
import type { AskAnswer } from './asks';
import { card, Chip, Face, IconButton, Time, type Hover } from './bits';
import { useHost, useLook, Words, type Who } from './host';
import { Icon } from './icons';
import { MarkdownView, Picture, useFollow } from './markdown/MarkdownView';
import { safeHref } from './markdown/parse';
import { MoreButton, RightClick, type MenuItem } from './menu';
import { Question } from './Question';
import { filesOf, isAsk, sentAt, whoOf, type Arrived, type AskEnded, type AskRow, type MessageRow, type OpenAsk } from './rows';
import { ActivityLine } from './steps';
import { Pressable, slop, Text } from './text';
import { clock, type At } from './time';
import type { ConversationWords } from './words';

/** What one may do with what is drawn. What is left out has no button. */
export interface ConversationActs {
  /** Open the thread of a message, by the message's id. */
  onOpenThread?(message: string): void;
  /** Copy the address of a message. */
  onCopyLink?(message: string): void;
  onAnswer?(ask: OpenAsk, answer: AskAnswer): Promise<unknown>;
  onPutAside?(ask: OpenAsk): void;
  /** Send again a message that was not sent. */
  onSendAgain?(message: MessageView): void;
}
export const ActsContext = createContext<ConversationActs>({});

const Md = ({ text }: { text: string }) => <MarkdownView text={text} selectable />;

/** What the writer of a message sees of it: how far it has got, when, and why it stopped. Null when there is nothing to say. */
export function deliveryWords(
  m: Pick<MessageView, 'status' | 'error'>,
  trail: DeliveryTrail | null | undefined,
  w: ConversationWords,
): string | null {
  if (m.status === 'sending') return w.sending;
  if (m.status === 'failed') return w.notSent(m.error?.reason ?? '');
  if (!trail) return null;
  const step = deliveryStep(trail.state);
  if (step === 'failed') return w.rejected(trail.reason ?? '');
  if (step === 'accepted') {
    // Handed over once and taken back, since nobody confirmed it: it waits again, and the hub says why.
    const again = trail.steps.some((s) => deliveryStep(s) === 'handed');
    return again ? w.acceptedAgain(trail.receivers.find((r) => r.state === 'queued' && r.reason)?.reason ?? '') : w.accepted;
  }
  // The last one of them to get there says when all had it.
  const at = trail.receivers
    .filter((r) => r.state !== 'rejected')
    .map((r) => r.at)
    .sort()
    .pop();
  return (step === 'read' ? w.read : w.handed)(clock(at));
}

/** How a question ended, when it was not answered. */
export function endedWords(e: AskEnded, w: ConversationWords): string {
  return e.how === 'declined' ? w.declinedBy(e.who ?? '', e.words ?? '') : e.how === 'withdrawn' ? w.withdrawn(e.who ?? '') : w.timedOut;
}

/** A few words that are pressed, in a row of their own: a finger has room round them. */
export function Link({
  words,
  onPress,
  color,
  size = 12,
  top = 2,
  testID,
}: {
  words: string;
  onPress(): void;
  color?: string;
  size?: number;
  top?: number;
  testID?: string;
}) {
  const { c } = useLook();
  const { touch } = useHost();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      hitSlop={slop(touch, Math.round(size * 1.3))}
      testID={testID}
      style={{ alignSelf: 'flex-start', marginTop: top }}
    >
      <Words style={{ fontSize: size, color: color ?? c.accentInk }}>{words}</Words>
    </Pressable>
  );
}

/** What a message has beside its words: each file by its name, a picture drawn, and a press opens what has an address. */
export function Files({ parts }: { parts: readonly Part[] }) {
  const { c } = useLook();
  const { words: w, testID: id, touch } = useHost();
  const follow = useFollow();
  if (!parts.length) return null;
  return (
    <View style={{ gap: 6, marginTop: 4 }} testID={id('files')}>
      {parts.map((p, i) => {
        const name = p.filename || p.mediaType || (p.data !== undefined ? w.data : w.file);
        const href = typeof p.url === 'string' ? safeHref(p.url) : null;
        if (href && p.mediaType?.startsWith('image/')) return <Picture key={i} src={href} alt={name} />;
        return (
          <Pressable
            key={i}
            onPress={href ? () => follow(href) : undefined}
            disabled={!href}
            accessibilityRole={href ? 'link' : 'text'}
            hitSlop={href ? slop(touch, 28) : undefined}
            testID={id('file')}
            style={({ hovered }: Hover) => [
              {
                flexDirection: 'row',
                alignItems: 'center',
                alignSelf: 'flex-start',
                maxWidth: '100%',
                gap: 7,
                minHeight: 28,
                paddingHorizontal: 9,
                borderWidth: 1,
                borderColor: hovered && href ? c.faint : c.hair,
                borderRadius: 7,
                backgroundColor: c.surface,
              },
            ]}
          >
            <Icon name="file" size={14} />
            <Words numberOfLines={1} style={{ flexShrink: 1, fontSize: 12.5, color: href ? c.accentInk : c.body }}>
              {name}
            </Words>
            {p.filename && p.mediaType ? <Words style={{ fontSize: 11.5, color: c.muted }}>{p.mediaType}</Words> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

/** A message's words and files. */
export function Body({ message: m }: { message: MessageView }) {
  const text = textOf(m.message),
    files = filesOf(m);
  return (
    <>
      {text || !files.length ? <Md text={text} /> : null}
      <Files parts={files} />
    </>
  );
}

/** A message's line about its thread: who replied, how many, when the last did. */
export function Replies({ replies, onPress, testID }: { replies: readonly MessageView[]; onPress?(): void; testID: string }) {
  const { c, sans } = useLook();
  const { touch, words: w, me, member } = useHost();
  const from = (m: MessageView): Who => {
    const who = whoOf(m, me);
    return { ...who, name: member?.(who.id)?.name ?? who.name };
  };
  const who = [
    ...new Map(
      replies.map((r) => {
        const x = from(r);
        return [x.id || x.name, x];
      }),
    ).values(),
  ];
  const names = w.names(who.map((x) => x.name)),
    n = w.replies(replies.length);
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole="button"
      accessibilityLabel={w.threadOf(n, names)}
      testID={testID}
      hitSlop={onPress ? slop(touch, 26) : undefined}
      style={({ pressed, hovered }: Hover) => [
        {
          flexDirection: 'row',
          alignItems: 'center',
          alignSelf: 'flex-start',
          maxWidth: '100%',
          gap: 6,
          minHeight: 26,
          marginTop: 2,
          paddingHorizontal: 6,
          marginLeft: -6,
          borderRadius: 7,
        },
        (pressed || hovered) && !!onPress && { backgroundColor: c.raised },
      ]}
    >
      <View style={{ flexDirection: 'row', gap: 3 }}>
        {who.slice(0, 3).map((x) => (
          <Face key={x.id || x.name} who={x} size={16} />
        ))}
      </View>
      <Text style={{ ...sans('600'), fontSize: 12, color: c.accentInk, flexShrink: 0 }}>{n}</Text>
      <Words numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: 12, color: c.muted }}>
        {names}
      </Words>
      <Words style={{ fontSize: 12, color: c.muted, flexShrink: 0 }}>{`· ${clock(sentAt(replies[replies.length - 1]))}`}</Words>
    </Pressable>
  );
}

/** A message with what may be done with it: where there is a pointer its buttons show while it is on the message, and a right click has the
 *  same; where there is none, or little room, the one to reply is always there. */
function Doable({ row: r, name, children }: { row: MessageRow; name: string; children: ReactNode }) {
  const { onOpenThread, onCopyLink } = useContext(ActsContext);
  const { c } = useLook();
  const { touch, words: w, testID: id } = useHost();
  const narrow = useWindowDimensions().width < 900;
  const [over, setOver] = useState(false);
  const m = r.message;
  // Not placed yet, there is nothing to reply to and no address to copy.
  if (r.loose || m.status !== 'sent' || (!onOpenThread && !onCopyLink)) return <>{children}</>;
  const open = onOpenThread && (!m.deleted || r.replies?.length) ? () => onOpenThread(r.under ?? m.id) : undefined;
  const items = (): MenuItem[] => [
    ...(open ? [{ icon: 'chat' as const, label: w.replyInThread, onPress: open, testID: id(`reply-${m.id}-item`) }] : []),
    ...(onCopyLink ? [{ icon: 'file' as const, label: w.copyLink, onPress: () => onCopyLink(m.id), testID: id(`link-${m.id}`) }] : []),
  ];
  const reply = open ? <IconButton icon="chat" label={w.replyInThread} onPress={open} size={24} testID={id(`reply-${m.id}`)} /> : null;
  const small = narrow || touch;
  // react-native-web hands these on to the page; a phone's View knows no such props and leaves them.
  const pointer: object = { onMouseEnter: () => setOver(true), onMouseLeave: () => setOver(false) };
  return (
    <RightClick items={items} head={`${name}, ${clock(r.at)}`} testID={id(`message-${m.id}`)}>
      <View style={small ? { flexDirection: 'row', gap: 6 } : null} {...pointer}>
        <View style={small ? { flex: 1, minWidth: 0 } : null}>{children}</View>
        {small ? (
          reply ? (
            <View style={{ marginVertical: -3 }}>{reply}</View>
          ) : null
        ) : over ? (
          <View
            style={{
              position: 'absolute',
              right: 0,
              top: -8,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 2,
              paddingHorizontal: 3,
              borderWidth: 1,
              borderColor: c.border,
              borderRadius: 8,
              backgroundColor: c.raised,
            }}
          >
            {reply}
            <MoreButton items={items} head={name} testID={id(`more-${m.id}`)} />
          </View>
        ) : null}
      </View>
    </RightClick>
  );
}

/** A question in its place among the rows, answered there. Where no answer can be given, it says so. */
export function AskHere({ ask }: { ask: OpenAsk }) {
  const { onAnswer, onPutAside } = useContext(ActsContext);
  const { c } = useLook();
  const { words: w, testID: id } = useHost();
  if (!onAnswer)
    return (
      <Words style={{ fontSize: 12.5, color: c.muted }} testID={id(`ask-elsewhere-${ask.ask.key}`)}>
        {w.notAnsweredHere}
      </Words>
    );
  return (
    <Question key={ask.ask.key} ask={ask} onAnswer={(x) => onAnswer(ask, x)} onPutAside={onPutAside ? () => onPutAside(ask) : undefined} />
  );
}

/** A question that stands at no message here: what is asked, where it was asked, and its answer. */
export function AskCard({ row }: { row: Pick<AskRow, 'ask' | 'under' | 'unplaced'> }) {
  const { c, sans } = useLook();
  const { words: w, testID: id } = useHost();
  const { onOpenThread } = useContext(ActsContext);
  const { ask, under, unplaced } = row;
  return (
    <View
      style={[card, { paddingVertical: 10, paddingHorizontal: 12, gap: 8, borderColor: c.amberLine, backgroundColor: c.amberBg }]}
      testID={id('ask-card')}
    >
      <Text style={{ ...sans('700'), fontSize: 13, color: c.amber }}>{`◆ ${ask.ask.prompt ?? ''}`}</Text>
      {under && onOpenThread ? (
        <Link words={w.askedInThread} onPress={() => onOpenThread(under)} testID={id(`ask-thread-${ask.ask.key}`)} />
      ) : null}
      {unplaced ? (
        <Words style={{ fontSize: 12, color: c.muted }} testID={id(`ask-unplaced-${ask.ask.key}`)}>
          {w.unplaced}
        </Words>
      ) : null}
      <AskHere ask={ask} />
    </View>
  );
}

/** What it quotes: two lines. On Android a text kept to some lines cannot be selected; a press there shows it whole, to be copied. */
function Quote({ text, testID }: { text: string; testID: string }) {
  const { c } = useLook();
  const [whole, setWhole] = useState(false);
  const cut = !whole && Platform.OS === 'android';
  return (
    <Words
      numberOfLines={whole ? undefined : 2}
      onPress={cut ? () => setWhole(true) : undefined}
      style={{ fontSize: 12, color: c.muted, borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 8, marginTop: 2 }}
      testID={testID}
    >
      {text}
    </Words>
  );
}

/** A message's words and all that belongs to them, under its writer's name. `time`: its own, when it was not said at the time beside the
 *  name. `unsent`: a reply of mine in its thread was not sent. */
export function Message({ row: r, name, time, unsent }: { row: MessageRow; name: string; time?: boolean; unsent?: boolean }) {
  const { c } = useLook();
  const { words: w, testID: id } = useHost();
  const { onOpenThread: open, onSendAgain } = useContext(ActsContext);
  const m = r.message;
  const trail = m.mine ? deliveryWords(m, r.trail, w) : null;
  const under = r.under && !r.answered && !r.answers;
  return (
    <Doable row={r} name={name}>
      <View style={{ gap: 2 }}>
        {under && open ? <Link words={w.underEarlier} onPress={() => open(r.under!)} testID={id(`under-${r.key}`)} /> : null}
        {r.quote ? <Quote text={r.quote} testID={id('quote')} /> : null}
        {r.note ? (
          <Words style={{ fontSize: 12, color: c.muted, marginTop: 4 }} testID={id('aside')}>
            {r.note}
          </Words>
        ) : null}
        {m.deleted ? (
          <Words style={{ fontSize: 13, fontStyle: 'italic', color: c.faint }}>{w.deleted}</Words>
        ) : time ? (
          <View style={{ flexDirection: 'row', gap: 10 }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Body message={m} />
            </View>
            <View style={{ paddingTop: 4, paddingRight: 10 }}>
              <Time at={r.at} size={10.5} />
            </View>
          </View>
        ) : (
          <Body message={m} />
        )}
        {m.editedAt && !m.deleted ? <Words style={{ fontSize: 11, color: c.faint }}>{w.edited}</Words> : null}
        {r.ask ? (
          <View style={[card, { padding: 10, marginTop: 4, maxWidth: 560, borderColor: c.amberLine, backgroundColor: c.amberBg }]}>
            <AskHere ask={r.ask} />
          </View>
        ) : null}
        {r.answered ? (
          <Words style={{ fontSize: 12, color: c.muted }} testID={id('answered')}>
            {w.answeredBy(r.answered)}
          </Words>
        ) : r.ended ? (
          <Words style={{ fontSize: 12, color: c.muted }} testID={id('ended')}>
            {endedWords(r.ended, w)}
          </Words>
        ) : null}
        {r.replies?.length ? (
          <Replies replies={r.replies} onPress={open && !r.loose ? () => open(m.id) : undefined} testID={id(`replies-${r.key}`)} />
        ) : null}
        {unsent && open ? (
          <Link words={w.unsent} color={c.red} onPress={() => open(under ? r.under! : m.id)} testID={id(`unsent-${r.key}`)} />
        ) : null}
        {trail ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 }}>
            <Words style={{ fontSize: 11, color: m.status === 'failed' ? c.red : c.muted }} testID={id('delivery')}>
              {trail}
            </Words>
            {m.status === 'failed' && onSendAgain ? (
              <Link words={w.sendAgain} size={11} top={0} onPress={() => onSendAgain(m)} testID={id(`again-${m.id}`)} />
            ) : null}
          </View>
        ) : null}
      </View>
    </Doable>
  );
}

/** My words at the right in a tinted box, as a transcript has them. `note`: under them, where they stand. */
export function Mine({ text, message, at, note, testID }: { text: string; message?: MessageView; at?: At; note?: string | null; testID?: string }) {
  const { c } = useLook();
  return (
    <View style={{ alignSelf: 'flex-end', maxWidth: '78%' }} testID={testID}>
      <View
        style={{
          flexDirection: 'row',
          gap: 10,
          backgroundColor: c.blueBg,
          borderRadius: 12,
          borderBottomRightRadius: 3,
          paddingVertical: 8,
          paddingHorizontal: 12,
          opacity: at ? 1 : 0.7,
        }}
      >
        <View style={{ flexShrink: 1, minWidth: 0 }}>{message ? <Body message={message} /> : <Md text={text} />}</View>
        {at ? <Time at={at} size={10.5} /> : null}
      </View>
      {note ? <Words style={{ alignSelf: 'flex-end', fontSize: 11, color: c.muted, marginTop: 2 }}>{note}</Words> : null}
    </View>
  );
}

/** The messages handed to an agent together at one turn: how many, from how many places; a press opens them. */
export function ArrivedTogether({ arrived: a, thin }: { arrived: Arrived; thin?: boolean }) {
  const { c, sans } = useLook();
  const { words: w, testID: id, callName, member, touch } = useHost();
  const [open, setOpen] = useState(false);
  const nameOf = (r: MessageRow) => {
    const who = whoOf(r.message);
    return r.name ?? member?.(who.id)?.name ?? who.name;
  };
  const n = a.messages.length,
    first = a.messages[0],
    places = new Set(a.messages.map((r) => r.place)).size;
  const turn = () => setOpen(!open);
  const list = open
    ? a.messages.map((r) => (
        <View
          key={r.key}
          style={{ paddingVertical: 5, paddingLeft: 30, paddingRight: 10, borderTopWidth: 1, borderTopColor: c.hair, gap: 2 }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
            <Chip small tone={isAsk(r) ? 'amber' : 'plain'} words={isAsk(r) ? w.ask : r.answers ? w.answer : w.message} />
            <Face who={{ ...whoOf(r.message), name: nameOf(r) }} size={14} />
            <Text style={{ ...sans('600'), fontSize: 12, color: c.text }}>
              {r.message.sender?.kind === 'agent' && callName ? callName(r.message.sender) : nameOf(r)}
            </Text>
            <Words style={{ fontSize: 12, color: c.muted }}>{r.place}</Words>
          </View>
          <Body message={r.message} />
        </View>
      ))
    : null;
  if (thin)
    return (
      <View>
        <ActivityLine icon="play" open={open} onPress={turn} end={w.details} testID={id('arrived')}>
          {w.readTogether(n, places, nameOf(first))}
        </ActivityLine>
        {open ? <View style={{ borderWidth: 1, borderTopWidth: 0, borderColor: c.hair }}>{list}</View> : null}
      </View>
    );
  return (
    <View
      style={{ borderWidth: 1, borderColor: c.blueLine, borderRadius: 8, backgroundColor: c.surface, overflow: 'hidden' }}
      testID={id('arrived-box')}
    >
      <Pressable
        onPress={turn}
        accessibilityRole="button"
        aria-expanded={open}
        testID={id('arrived')}
        hitSlop={slop(touch, 26)}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 10 }}
      >
        <Icon name="chat" size={14} color={c.accentInk} />
        <Text style={{ ...sans('700'), fontSize: 12, color: c.body }}>{w.newMessages(n)}</Text>
        <Words numberOfLines={2} style={{ flex: 1, minWidth: 0, fontSize: 12, color: c.muted }}>
          {n === 1 ? w.newFrom(nameOf(first), first.place ?? '') : w.newFromPlaces(places, a.messages.some(isAsk))}
        </Words>
        <Time at={a.at} size={10.5} />
      </Pressable>
      {list}
    </View>
  );
}
