// What the app around a conversation gives every piece of it: who the members are, how a face is drawn, where a link goes, the words.
// All of it may be left out; the pieces then draw by themselves.
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { Platform, type TextProps, type TextStyle } from 'react-native';
import type { Member, SenderData } from '@distri/protocol';
import { useDistriTheme, type FontWeight } from '../theme';
import { conversationColors, type ConversationColors } from './colors';
import { DraftsProvider } from './drafts';
import { Text } from './text';
import { defaultWords, type ConversationWords } from './words';

/** Who is drawn: a message's sender, a member, or an agent that has only a name. `id` is '' for one that is no member. */
export type Who = Pick<SenderData, 'id' | 'kind' | 'name'> & Partial<Pick<SenderData, 'handle'>>;

export interface ConversationHost {
  /** Who I am: the writer of a message the hub has not stamped yet. */
  me?: Who;
  /** A member by id: its name as it is now. Without it a message shows the name its sender had. */
  member?(id: string): Member | undefined;
  /** Draws a face in a square of `size`. Default: the first letter on a colour made from the name. */
  renderFace?(who: Who, size: number): ReactNode;
  /** How one is called in a list of messages, when not by its name (an agent's address). */
  callName?(who: Who): string;
  /** A press on a writer's name. */
  onMember?(who: Who): void;
  /** A press on a link in the words. Default: the platform opens it. */
  onLink?(href: string): void;
  /** Load a resolved HTTP(S) image inline only when the host explicitly approves it. Otherwise show a link. */
  allowImage?(href: string): boolean;
  /** Puts text on the clipboard. Without it no Copy is shown. */
  copy?(text: string): Promise<void>;
  /** Props that show words while a pointer rests on a thing, where the app has a way to (`title` on the web). */
  hint?(words: string): object;
  /** Whether a finger is the pointer: bigger targets, and no buttons that wait for a hover. Default: every phone, no browser. */
  touch: boolean;
  words: ConversationWords;
  /** The test id of a piece from its name in here. Default: `conversation-<name>`. */
  testID(name: string): string;
}

const HOST: ConversationHost = { touch: Platform.OS !== 'web', words: defaultWords, testID: (name) => `conversation-${name}` };
const HostContext = createContext<ConversationHost>(HOST);

export interface ConversationProviderProps extends Partial<Omit<ConversationHost, 'words'>> {
  words?: Partial<ConversationWords>;
  children?: ReactNode;
}

/** Give these to the pieces under it. Keep the functions, `me` and `words` the same between renders (`useCallback`, `useMemo`, or outside
 *  the component): a new one draws every row again. What is half written in a question is kept here, so it stays while the pieces under it
 *  come and go. */
export function ConversationProvider({
  children,
  words,
  me,
  member,
  renderFace,
  callName,
  onMember,
  onLink,
  allowImage,
  copy,
  hint,
  touch = HOST.touch,
  testID = HOST.testID,
}: ConversationProviderProps) {
  const value = useMemo(
    (): ConversationHost => ({
      me,
      member,
      renderFace,
      callName,
      onMember,
      onLink,
      allowImage,
      copy,
      hint,
      touch,
      testID,
      words: words ? { ...defaultWords, ...words } : defaultWords,
    }),
    [me, member, renderFace, callName, onMember, onLink, allowImage, copy, hint, touch, testID, words],
  );
  return (
    <HostContext.Provider value={value}>
      <DraftsProvider>{children}</DraftsProvider>
    </HostContext.Provider>
  );
}

export const useHost = (): ConversationHost => useContext(HostContext);

export interface ConversationLook {
  c: ConversationColors;
  mono: string;
  sans(weight: FontWeight): TextStyle;
}

/** The theme as the pieces read it: the one theme of `DistriThemeProvider`. */
export function useLook(): ConversationLook {
  const theme = useDistriTheme();
  return useMemo(() => {
    const { body, mono, weight } = theme.fonts;
    return { c: conversationColors(theme), mono, sans: weight ?? ((w) => ({ ...(body ? { fontFamily: body } : null), fontWeight: w })) };
  }, [theme]);
}

/** A line of words in the body font, when the theme names one; else the platform's. It can be selected and copied (`./text`). */
export function Words({ style, ...rest }: TextProps) {
  const body = useDistriTheme().fonts.body;
  return <Text {...rest} style={body ? [{ fontFamily: body }, style] : style} />;
}
