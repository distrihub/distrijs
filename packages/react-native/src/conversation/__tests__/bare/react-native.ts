// React Native as far as the pieces see it, with its host pieces as plain names: what is drawn is a tree of them, and there is no page.
import { createElement, forwardRef, useImperativeHandle, type ReactNode } from 'react';

type Props = { children?: ReactNode | ((state: object) => ReactNode); style?: unknown; [key: string]: unknown };
/** Where a scroll was sent, in order. */
export const scrolled: string[] = [];
const HOST = { measureLayout: (_on: unknown, ok: (x: number, y: number) => void) => ok(0, 700), measureInWindow: (ok: (x: number, y: number, w: number, h: number) => void) => ok(10, 20, 30, 40), scrollTo: ({ y }: { y: number }) => { scrolled.push(`to ${y}`); }, scrollToEnd: () => { scrolled.push('end'); } };
const host = (name: string) => forwardRef<typeof HOST, Props>(function Host({ children, style, ...rest }, ref) {
  useImperativeHandle(ref, () => HOST);
  const state = { pressed: false, hovered: false };
  return createElement(name, { ...rest, style: typeof style === 'function' ? (style as (s: object) => unknown)(state) : style }, typeof children === 'function' ? children(state) : children);
});
export const View = host('View'), Text = host('Text'), Pressable = host('Pressable'), ScrollView = host('ScrollView'), TextInput = host('TextInput'), Modal = host('Modal');
export const Image = Object.assign(host('Image'), { getSize: (_u: string, ok: (w: number, h: number) => void) => ok(10, 10) });
export const opened: string[] = [];
export const Linking = { openURL: async (url: string) => { opened.push(url); } };
let back: (() => boolean) | null = null;
export const pressBack = () => back?.();
export const BackHandler = { addEventListener: (_n: string, on: () => boolean) => { back = on; return { remove: () => { back = null; } }; } };
export const Platform = { OS: 'android', select: <T,>(x: { android?: T; default?: T }) => x.android ?? x.default };
export const StatusBar = { currentHeight: 24 };
export const StyleSheet = { absoluteFill: {}, create: <T,>(x: T) => x };
export const useWindowDimensions = () => ({ width: 390, height: 800, scale: 2, fontScale: 1 });
