// One message's thread: the message, every reply in order, and a box whose words go to this thread alone. At the right of its conversation
// where there is room, the whole screen where there is not, and there Back closes it.
import { useEffect, type ReactNode } from 'react';
import { BackHandler, Platform, Text, View } from 'react-native';
import { IconButton, Rule } from './bits';
import { Conversation, type ConversationProps } from './Conversation';
import { useHost, useLook, Words } from './host';
import type { ConversationActs } from './Message';
import type { MessageRow } from './rows';
import { ConversationScroll } from './Scroll';

export interface ThreadPaneProps extends Omit<ConversationActs, 'onOpenThread'> {
  /** The message it is under; null while it is looked for. */
  root: MessageRow | null;
  /** Its replies, oldest first. */
  replies: readonly MessageRow[];
  /** The message was looked for and is not there. */
  gone?: boolean;
  /** The conversation it is in, as it is called. */
  where?: string;
  self?: ConversationProps['self'];
  /** The reply a link named. */
  mark?: string | null;
  /** The whole screen, over what is under it. */
  full?: boolean;
  width?: number;
  onClose(): void;
  /** Reads older replies. */
  onEarlier?(): Promise<unknown>;
  /** The app's box to write in. */
  children?: ReactNode;
}

export function ThreadPane({
  root,
  replies,
  gone,
  where,
  self,
  mark,
  full,
  width = 400,
  onClose,
  onEarlier,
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
    if (!full || Platform.OS === 'web') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => back.remove();
  }, [full, onClose]);
  const n = replies.length ? w.replies(replies.length) : null,
    link = onCopyLink;
  // Never a way to open a thread from inside it, also when an app hands over all it has.
  const acts = { onCopyLink, onAnswer, onPutAside, onSendAgain };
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
        {link && root ? (
          <IconButton icon="file" label={w.copyLink} onPress={() => link(root.message.id)} size={30} testID={id('thread-link')} />
        ) : null}
        {full ? null : <IconButton icon="x" label={w.close} onPress={onClose} size={30} testID={id('thread-close')} />}
      </View>
      <ConversationScroll pad={full ? 12 : 14} mark={mark} onEarlier={onEarlier}>
        {root ? (
          <View style={{ gap: 12 }}>
            <Conversation rows={[{ ...root, replies: [] }]} self={self} {...acts} />
            <Rule testID={id('thread-count')}>{n ?? w.noReplies}</Rule>
            {replies.length ? <Conversation rows={replies} self={self} {...acts} /> : null}
          </View>
        ) : (
          <Words style={{ fontSize: 13, color: c.muted }} testID={id('thread-none')}>
            {gone ? w.threadGone : w.readingThread}
          </Words>
        )}
      </ConversationScroll>
      {root && children ? <View style={{ paddingBottom: full ? 12 : 6 }}>{children}</View> : null}
    </View>
  );
}
