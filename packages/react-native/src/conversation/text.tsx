// Text people can copy, and things that are pressed with a finger. React Native's own `Text` cannot be selected unless told, and an app's
// wrapper of it does not reach a package's pieces: here every piece's text may be selected by default, except
//   · under something pressed, or with a press of its own: on Android a selectable text takes the press of its row;
//   · on Android, when it is kept to some lines: a selectable TextView there draws no "…", it wraps and cuts its last line in half.
// An explicit `selectable` wins, but for that last one. A browser lets one select anyway: there the props go through untouched.
import { createContext, createElement, forwardRef, useContext, type ComponentType, type ReactNode } from 'react';
import {
  Modal as RNModal,
  Platform,
  Pressable as RNPressable,
  Text as RNText,
  type Insets,
  type ModalProps,
  type PressableProps,
  type TextProps,
} from 'react-native';

/** True under a pressable, or in a text with a press of its own. */
const InPress = createContext(false);

const web = () => Platform.OS === 'web';

/** Whether a text may be selected, by the rules above. */
export function selectableOf(props: Pick<TextProps, 'selectable' | 'numberOfLines' | 'onPress' | 'onLongPress'>, inPress: boolean): boolean | undefined {
  if (web()) return props.selectable;
  if (Platform.OS === 'android' && props.numberOfLines) return false;
  return props.selectable ?? (!inPress && !props.onPress && !props.onLongPress);
}

const SelectableText = forwardRef<unknown, TextProps>(function Text(props, ref) {
  const inPress = useContext(InPress);
  const pressing = !!(props.onPress || props.onLongPress);
  const text = createElement(RNText as ComponentType<TextProps & { ref?: unknown }>, { ...props, selectable: selectableOf(props, inPress), ref });
  return pressing && !inPress ? createElement(InPress.Provider, { value: true }, text) : text;
});
/** React Native's `Text`, with its props and its ref. */
export const Text = SelectableText as unknown as typeof RNText;

const PressableIn = forwardRef<unknown, PressableProps>(function Pressable(props, ref) {
  return createElement(
    InPress.Provider,
    { value: !!(props.onPress || props.onLongPress) },
    createElement(RNPressable as ComponentType<PressableProps & { ref?: unknown }>, { ...props, ref }),
  );
});
/** React Native's `Pressable`; the text in it is not selectable. */
export const Pressable = PressableIn as unknown as typeof RNPressable;

/** A modal is a page of its own: what is in it is selectable again. */
export function Modal(props: ModalProps & { children?: ReactNode }) {
  return createElement(InPress.Provider, { value: false }, createElement(RNModal, props));
}

/** The least a finger is given to press, each way. */
export const TOUCH = 40;

/** What is added round a thing `high` high (and `wide` wide, when known) so that a finger has `TOUCH` each way. `room`: no more than this
 *  at the sides, where another one stands next to it. Nothing for a pointer. */
export function slop(touch: boolean, high: number, wide?: number, room = 8): Insets | undefined {
  if (!touch) return undefined;
  const v = Math.max(0, Math.ceil((TOUCH - high) / 2)),
    h = wide === undefined ? room : Math.min(room, Math.max(0, Math.ceil((TOUCH - wide) / 2)));
  return v || h ? { top: v, bottom: v, left: h, right: h } : undefined;
}
