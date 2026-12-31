import type { DistriNativeTheme } from '../theme';

/**
 * What a conversation is drawn with. An app that has a palette of its own hands it whole
 * (`theme.conversation`); whatever is left out is worked out from the theme's base colours, so an app
 * that only named its `primary` and `text` gets a conversation that fits them.
 *
 * A value may be a CSS variable on the web: none is ever mixed or parsed here.
 */
export interface ConversationColors {
  bg: string;
  surface: string;
  raised: string;
  press: string;
  hair: string;
  border: string;
  text: string;
  body: string;
  muted: string;
  faint: string;
  /** The one accent: the primary button. `accentInk` is the accent as text, `accentSoft` its tint. */
  accent: string;
  accentInk: string;
  accentSoft: string;
  onAccent: string;
  green: string;
  amber: string;
  red: string;
  blue: string;
  purple: string;
  /** A dot of what works now, and of what is quiet. */
  running: string;
  idle: string;
  /** The ground of a tool's input and output, and of a fenced block of code. */
  log: string;
  code: string;
  greenBg: string;
  greenLine: string;
  redLine: string;
  blueBg: string;
  blueLine: string;
  amberBg: string;
  amberLine: string;
}

export function conversationColors(theme: DistriNativeTheme): ConversationColors {
  const c = theme.colors;
  return {
    bg: c.background,
    surface: c.surface,
    raised: c.codeBackground,
    press: c.border,
    hair: c.assistantBorder,
    border: c.border,
    text: c.text,
    body: c.text,
    muted: c.mutedText,
    faint: c.mutedText,
    accent: c.primary,
    accentInk: c.accent,
    accentSoft: 'rgba(29,78,216,.1)',
    onAccent: c.onPrimary,
    green: '#15803d',
    amber: '#a15c07',
    red: c.danger,
    blue: c.accent,
    purple: '#7a52cf',
    running: '#16a34a',
    idle: '#94a3b8',
    log: c.codeBackground,
    code: c.codeBackground,
    greenBg: '#ecfdf3',
    greenLine: '#a6dfb9',
    redLine: '#f0b4b4',
    blueBg: '#eaf1fe',
    blueLine: '#b3ccf7',
    amberBg: '#fdf4e3',
    amberLine: '#ecd09a',
    ...theme.conversation,
  };
}
