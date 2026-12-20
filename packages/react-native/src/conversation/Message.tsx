// A message as it stands in a conversation: its words, what became of it, its ask, who replied, and what may be done with it.
import { createContext, useContext, useState, type ReactNode } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import { deliveryStep, textOf, type DeliveryTrail, type MessageView } from '@distri/protocol';
import type { AskAnswer } from './asks';
import { card, Chip, Face, IconButton, Time, type Hover } from './bits';
import { useHost, useLook, Words, type Who } from './host';
import { Icon } from './icons';
import { MarkdownView } from './markdown/MarkdownView';
import { MoreButton, RightClick, type MenuItem } from './menu';
import { Question } from './Question';
import { isAsk, sentAt, whoOf, type Arrived, type MessageRow, type OpenAsk } from './rows';
import { ActivityLine } from './steps';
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
      hitSlop={touch ? 6 : 0}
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

/** A question in its place among the rows, answered there. */
export function AskHere({ ask }: { ask: OpenAsk }) {
  const { onAnswer, onPutAside } = useContext(ActsContext);
  if (!onAnswer) return null;
  return <Question ask={ask} onAnswer={(x) => onAnswer(ask, x)} onPutAside={onPutAside ? () => onPutAside(ask) : undefined} />;
}

/** A question that stands at no message here: what is asked, and its answer. */
export function AskCard({ ask }: { ask: OpenAsk }) {
  const { c, sans } = useLook();
  const { testID: id } = useHost();
  return (
    <View
      style={[card, { paddingVertical: 10, paddingHorizontal: 12, gap: 8, borderColor: c.amberLine, backgroundColor: c.amberBg }]}
      testID={id('ask-card')}
    >
      <Text style={{ ...sans('700'), fontSize: 13, color: c.amber }}>{`◆ ${ask.ask.prompt ?? ''}`}</Text>
      <AskHere ask={ask} />
    </View>
  );
}

/** A message's words and all that belongs to them, under its writer's name. `time`: its own, when it was not said at the time beside the
 *  name. */
export function Message({ row: r, name, time }: { row: MessageRow; name: string; time?: boolean }) {
  const { c } = useLook();
  const { words: w, testID: id } = useHost();
  const { onOpenThread: open, onSendAgain } = useContext(ActsContext);
  const m = r.message,
    text = textOf(m.message);
  const trail = m.mine ? deliveryWords(m, r.trail, w) : null;
  return (
    <Doable row={r} name={name}>
      <View style={{ gap: 2 }}>
        {r.under && open && !r.answered && !r.answers ? (
          <Words
            onPress={() => open(r.under!)}
            accessibilityRole="button"
            style={{ alignSelf: 'flex-start', fontSize: 12, color: c.accentInk, marginTop: 2 }}
            testID={id(`under-${r.key}`)}
          >
            {w.underEarlier}
          </Words>
        ) : null}
        {r.quote ? (
          <Words
            numberOfLines={2}
            style={{ fontSize: 12, color: c.muted, borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 8, marginTop: 2 }}
            testID={id('quote')}
          >
            {r.quote}
          </Words>
        ) : null}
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
              <Md text={text} />
            </View>
            <View style={{ paddingTop: 4, paddingRight: 10 }}>
              <Time at={r.at} size={10.5} />
            </View>
          </View>
        ) : (
          <Md text={text} />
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
        ) : null}
        {r.replies?.length ? (
          <Replies replies={r.replies} onPress={open && !r.loose ? () => open(m.id) : undefined} testID={id(`replies-${r.key}`)} />
        ) : null}
        {trail ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 }}>
            <Words style={{ fontSize: 11, color: m.status === 'failed' ? c.red : c.muted }} testID={id('delivery')}>
              {trail}
            </Words>
            {m.status === 'failed' && onSendAgain ? (
              <Words
                onPress={() => onSendAgain(m)}
                accessibilityRole="button"
                style={{ fontSize: 11, color: c.accentInk }}
                testID={id(`again-${m.id}`)}
              >
                {w.sendAgain}
              </Words>
            ) : null}
          </View>
        ) : null}
      </View>
    </Doable>
  );
}

/** My words at the right in a tinted box, as a transcript has them. `note`: under them, where they stand. */
export function Mine({ text, at, note, testID }: { text: string; at?: At; note?: string | null; testID?: string }) {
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
        <View style={{ flexShrink: 1, minWidth: 0 }}>
          <Md text={text} />
        </View>
        {at ? <Time at={at} size={10.5} /> : null}
      </View>
      {note ? <Words style={{ alignSelf: 'flex-end', fontSize: 11, color: c.muted, marginTop: 2 }}>{note}</Words> : null}
    </View>
  );
}

/** The messages handed to an agent together at one turn: how many, from how many places; a press opens them. */
export function ArrivedTogether({ arrived: a, thin }: { arrived: Arrived; thin?: boolean }) {
  const { c, sans } = useLook();
  const { words: w, testID: id, callName, member } = useHost();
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
          <Md text={textOf(r.message.message)} />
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
