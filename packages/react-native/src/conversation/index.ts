/**
 * `@distri/react-native/conversation`: a conversation between people and agents, and an agent's transcript, as plain components. They take
 * `@distri/protocol`'s types and callbacks, read the one theme of `DistriThemeProvider`, and hold no store, no network and no words of a
 * product. React Native and react-native-web; `react-native-svg` draws the icons.
 */
export { DistriThemeProvider, createNativeTheme } from '../theme';
export type { DistriNativeTheme, DistriNativeThemeInput, FontWeight } from '../theme';
export type { ConversationColors } from './colors';
export { ConversationProvider } from './host';
export type { ConversationHost, ConversationProviderProps, Who } from './host';
export { defaultWords } from './words';
export type { ConversationWords } from './words';

export { Conversation } from './Conversation';
export type { ConversationProps } from './Conversation';
export { ConversationScroll } from './Scroll';
export type { ConversationScrollProps } from './Scroll';
export { ThreadPane } from './ThreadPane';
export type { ThreadFound, ThreadPaneProps } from './ThreadPane';
export { usePlace } from './Scroll';
export { WorkingBar, RunningFor } from './WorkingBar';
export type { WorkingBarProps } from './WorkingBar';
export { Question } from './Question';
export type { QuestionProps } from './Question';
export { deliveryWords, endedWords, Files } from './Message';
export type { ConversationActs } from './Message';
export { ActivityLine, Call, SubAgentLine, ToolCalls } from './steps';
export { Icon, RunningMark } from './icons';
export type { IconName } from './icons';

export { arrivals, conversationRows, filesOf, messageOf, stillQueued, threadRows, turnsOf, withLines } from './rows';
export type {
  ActivityRow,
  Arrived,
  AskEnded,
  AskField,
  AskRow,
  CallsRow,
  ConversationParts,
  LineRow,
  MessageRow,
  NoteRow,
  OpenAsk,
  OwnRow,
  Row,
  SubAgentRow,
  Turn,
} from './rows';
export { contentOf, fieldsOf } from './asks';
export type { AskAnswer } from './asks';
export { callDiff, callStat, describeCall, inputLine, tail, tally, took } from './calls';
export type { DiffLine, RawCall, SubAgent, ToolCall } from './calls';
export { clock, day, duration, exact } from './time';
export type { At } from './time';

export { CodeBlock, MarkdownView, Picture, columnWidths, resolveHref } from './markdown/MarkdownView';
export { selectableOf, slop, TOUCH } from './text';
export type { MarkdownViewProps } from './markdown/MarkdownView';
export { parseInline, parseMarkdown, plainText, safeHref } from './markdown/parse';
export type { Align, Inline, MdBlock } from './markdown/parse';
export { highlight, langOf, linkify } from './markdown/highlight';
