// One message's thread: the message, every reply in order, and a box whose words go to this thread alone. At the right of its conversation
// where there is room, the whole screen where there is not, and there Back closes it while its page is the one in front. Its replies are
// always drawn, also when its message is not: under a thing that is no message (a run's update the app draws), or one still looked for.
import { useEffect, type ReactNode } from 'react';
import { BackHandler, Platform, View } from 'react-native';
import { Button, IconButton, Rule } from './bits';
import { Conversation, type ConversationProps } from './Conversation';
import { useHost, useLook, Words } from './host';
import type { ConversationActs } from './Message';
import type { MessageRow, OwnRow } from './rows';
import { ConversationScroll } from './Scroll';
import { Text } from './text';

/** How the looking for the message it is under stands, while it is not drawn: `there` once it was found (it may be no message);
 *  `further`: more is to be read before it; `failed`: a read failed, and why. */
export type ThreadFound = { state: 'reading' | 'there' | 'gone' | 'further' } | { state: 'failed'; why: string };

export interface ThreadPaneProps extends Omit<ConversationActs, 'onOpenThread'> {
  /** What it is under: a message, or a row the app draws (a run's update); null while it is looked for, or when it is not shown. */
  root: MessageRow | OwnRow | null;
  /** The id of the message it is under: its link is copied by it, also while it is looked for. Default: the root's. */
  message?: string;
  /** Its replies, oldest first. Drawn whether or not the root is. */
  replies: readonly MessageRow[];
  /** While there is no root. Default: reading. */
  found?: ThreadFound;
  /** Reads on, or tries again, when `found` is further or failed. Without it there is no such button. */
  onAgain?(): void;
  /** Whether a reply can be written here. Default: with a root, or once it was found. */
  canWrite?: boolean;
  /** The conversation it is in, as it is called. */
  where?: string;
  self?: ConversationProps['self'];
  /** The reply a link named. */
  mark?: string | null;
  /** The whole screen, over what is under it. */
  full?: boolean;
  /** Its page is the one in front: Back is caught only then. False while another page is over it. Default true. */
  inFront?: boolean;
  width?: number;
  onClose(): void;
  /** Reads older replies. */
  onEarlier?(): Promise<unknown>;
  /** The newest reply is in sight (`ConversationScroll`). */
  onNewest?(): void;
  /** The app's box to write in. */
  children?: ReactNode;
}

export function ThreadPane({
  root,
  message,
  replies,
  found = { state: 'reading' },
  onAgain,
  canWrite,
  where,
  self,
  mark,
  full,
  inFront = true,
  width = 400,
  onClose,
  onEarlier,
  onNewest,
  children,
  onCopyLink,
  onAnswer,
  onPutAside,
  onSendAgain,
}: ThreadPaneProps) {
  const { c, sans } = useLook();
  const { words: w, testID: id } = useHost();
  useEffect(() => {
    // A browser's Back is the app's own: it goes by its addresses.
    if (!full || !inFront || Platform.OS === 'web') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => back.remove();
  }, [full, inFront, onClose]);
  const n = replies.length ? w.replies(replies.length) : null,
    link = onCopyLink,
    at = message ?? (root?.kind === 'message' ? root.message.id : undefined);
  const writable = canWrite ?? (!!root || found.state === 'there');
  // Never a way to open a thread from inside it, also when an app hands over all it has.
  const acts = { onCopyLink, onAnswer, onPutAside, onSendAgain };
  const none =
    found.state === 'failed'
      ? w.threadFailed(found.why)
      : found.state === 'gone'
        ? w.threadGone
        : found.state === 'further'
          ? w.threadFurther
          : found.state === 'there'
            ? w.threadUnshown
            : w.readingThread;
  return (
    <View
      style={
        full
          ? { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, zIndex: 30, backgroundColor: c.bg }
          : { width, flexShrink: 0, borderLeftWidth: 1, borderLeftColor: c.hair, backgroundColor: c.bg }
      }
      testID={id('thread')}
    >
      <View
        style={{
          height: 50,
          flexShrink: 0,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingHorizontal: full ? 8 : 14,
          borderBottomWidth: 1,
          borderBottomColor: c.hair,
        }}
      >
        {full ? <IconButton icon="back" label={w.back} onPress={onClose} size={30} testID={id('thread-back')} /> : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text accessibilityRole="header" style={{ ...sans('700'), fontSize: 15, lineHeight: 20, color: c.text }}>
            {w.thread}
          </Text>
          <Words numberOfLines={1} style={{ fontSize: 11.5, lineHeight: 15, color: c.muted }} testID={id('thread-sub')}>
            {[where, n].filter(Boolean).join(' · ')}
          </Words>
        </View>
        {link && at ? (
          <IconButton icon="file" label={w.copyLink} onPress={() => link(at)} size={30} testID={id('thread-link')} />
        ) : null}
        {full ? null : <IconButton icon="x" label={w.close} onPress={onClose} size={30} testID={id('thread-close')} />}
      </View>
      <ConversationScroll pad={full ? 12 : 14} mark={mark} onEarlier={onEarlier} onNewest={onNewest}>
        <View style={{ gap: 12 }}>
          {root?.kind === 'message' ? (
            <Conversation rows={[{ ...root, replies: [] }]} self={self} {...acts} />
          ) : root ? (
            <Conversation rows={[root]} self={self} {...acts} />
          ) : (
            <View style={{ gap: 8, alignItems: 'flex-start' }}>
              <Words style={{ fontSize: 13, lineHeight: 18, color: c.muted }} testID={id('thread-none')}>
                {none}
              </Words>
              {onAgain && (found.state === 'further' || found.state === 'failed') ? (
                <Button label={found.state === 'further' ? w.readOn : w.tryAgain} onPress={onAgain} testID={id('thread-again')} />
              ) : null}
            </View>
          )}
          <Rule testID={id('thread-count')}>{n ?? w.noReplies}</Rule>
          {replies.length ? <Conversation rows={replies} self={self} {...acts} /> : null}
        </View>
      </ConversationScroll>
      {writable && children ? <View style={{ paddingBottom: full ? 12 : 6 }}>{children}</View> : null}
    </View>
  );
}
