// The small pieces the rest is made of: a time, a button, a chip, a dot, a face, a line between two parts.
import type { ReactNode, Ref } from 'react';
import { View, type View as ViewType } from 'react-native';
import { useHost, useLook, Words, type Who } from './host';
import { Icon, type IconName } from './icons';
import { Pressable, slop, Text } from './text';
import { clock, exact, type At } from './time';

export type Hover = { pressed: boolean; hovered?: boolean };

/** When: the clock's time, the whole of it on a hover. */
export function Time({ at, size = 11 }: { at: At; size?: number }) {
  const { c } = useLook();
  const { hint } = useHost();
  return (
    <Words {...hint?.(exact(at))} style={{ fontSize: size, color: size < 11 ? c.faint : c.muted, flexShrink: 0 }}>
      {clock(at)}
    </Words>
  );
}

export function Button({
  label,
  onPress,
  primary,
  amber,
  danger,
  disabled,
  testID,
}: {
  label: string;
  onPress(): void;
  primary?: boolean;
  amber?: boolean;
  danger?: boolean;
  disabled?: boolean;
  testID?: string;
}) {
  const { c, sans } = useLook();
  const { touch } = useHost();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      aria-disabled={disabled}
      testID={testID}
      hitSlop={slop(touch, 24, undefined, 3)}
      style={({ pressed, hovered }: Hover) => [
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 5,
          height: 24,
          paddingHorizontal: 9,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: primary ? c.accent : amber ? c.amber : danger ? c.redLine : c.border,
          backgroundColor: primary ? c.accent : amber ? 'transparent' : c.raised,
          flexShrink: 0,
        },
        (pressed || hovered) && { opacity: 0.85 },
        disabled && { opacity: 0.5 },
      ]}
    >
      <Text
        numberOfLines={1}
        style={{ ...sans('600'), fontSize: 12, color: primary ? c.onAccent : amber ? c.amber : danger ? c.red : c.text }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/** A small square button of one icon. */
export function IconButton({
  icon,
  label,
  onPress,
  size = 28,
  testID,
  anchor,
  width,
  height,
}: {
  icon: IconName;
  label: string;
  onPress(): void;
  size?: number;
  testID?: string;
  anchor?: Ref<ViewType>;
  width?: number;
  height?: number;
}) {
  const { c } = useLook();
  const { touch, hint } = useHost();
  return (
    <View ref={anchor} collapsable={false}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={label}
        {...hint?.(label)}
        testID={testID}
        hitSlop={slop(touch, height ?? size, width ?? size)}
        style={({ pressed, hovered }: Hover) => [
          {
            width: width ?? size,
            height: height ?? size,
            borderRadius: width ? 5 : 7,
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          },
          (pressed || hovered) && { backgroundColor: width ? c.press : c.raised },
        ]}
      >
        <Icon name={icon} size={width ? 14 : Math.min(17, Math.round(size * 0.6))} color={c.body} />
      </Pressable>
    </View>
  );
}

export type Tone = 'amber' | 'green' | 'blue' | 'red' | 'plain';

/** A few words in their colour on a tint of it. */
export function Chip({
  tone,
  words,
  onPress,
  small,
  testID,
}: {
  tone: Tone;
  words: string;
  onPress?(): void;
  small?: boolean;
  testID?: string;
}) {
  const { c } = useLook();
  const { touch } = useHost();
  const color = tone === 'amber' ? c.amber : tone === 'green' ? c.green : tone === 'blue' ? c.accentInk : tone === 'red' ? c.red : c.muted;
  const h = small ? 19 : 22;
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      accessibilityRole={onPress ? 'button' : 'text'}
      accessibilityLabel={words}
      testID={testID}
      hitSlop={onPress ? slop(touch, h, undefined, 4) : undefined}
      style={({ pressed }: Hover) => [
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          height: h,
          paddingHorizontal: small ? 6 : 8,
          borderRadius: h / 2,
          overflow: 'hidden',
          flexShrink: 0,
        },
        pressed && { opacity: 0.8 },
      ]}
    >
      {({ hovered }: Hover) => (
        <>
          {/* A colour may be a CSS variable, which no string can mix: the tint and the line are layers of it. */}
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              backgroundColor: color,
              opacity: hovered && onPress ? 0.22 : tone === 'plain' ? 0 : 0.12,
            }}
          />
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: 0,
              bottom: 0,
              borderRadius: h / 2,
              borderWidth: 1,
              borderColor: tone === 'plain' ? c.border : color,
              opacity: tone === 'plain' ? 1 : 0.42,
            }}
          />
          <Words numberOfLines={1} style={{ color: tone === 'plain' ? c.body : color, fontSize: small ? 11 : 11.5 }}>
            {words}
          </Words>
        </>
      )}
    </Pressable>
  );
}

/** What works now: a dot with a ring. */
export function WorkingDot({ size = 8 }: { size?: number }) {
  const { c } = useLook();
  return (
    <View style={{ width: size, height: size, flexShrink: 0 }}>
      <View
        style={{
          position: 'absolute',
          left: -3,
          top: -3,
          width: size + 6,
          height: size + 6,
          borderRadius: size,
          backgroundColor: c.running,
          opacity: 0.14,
        }}
      />
      <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.running }} />
    </View>
  );
}

/** A colour from a name: the same name, the same hue. */
export const hue = (name: string): number => [...name].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 360, 7);

/** A face: the app's own, else the name's first letter on its colour, round for a person. */
export function Face({ who, size = 16 }: { who: Who; size?: number }) {
  const { renderFace } = useHost();
  if (renderFace) return <>{renderFace(who, size)}</>;
  const name = who.name || who.handle || '?';
  return (
    <View
      accessibilityLabel={name}
      style={{
        width: size,
        height: size,
        borderRadius: who.kind === 'person' ? size / 2 : Math.round(size * 0.3),
        backgroundColor: `hsl(${hue(name)}, 55%, 38%)`,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <Text style={{ color: '#fff', fontSize: Math.round(size * 0.5), lineHeight: size, fontWeight: '700' }}>
        {[...name][0].toUpperCase()}
      </Text>
    </View>
  );
}

/** Words with a line after them, and before them when they stand between two parts. */
export function Rule({ children, color, both, testID }: { children: ReactNode; color?: string; both?: boolean; testID?: string }) {
  const { c } = useLook();
  const line = <View style={{ flex: 1, height: 1, backgroundColor: color ?? c.hair }} />;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      {both ? line : null}
      <Words style={{ fontSize: 12, color: color ?? c.muted }} testID={testID}>
        {children}
      </Words>
      {line}
    </View>
  );
}

/** A card: the surface, a hairline, round corners. */
export const card = { borderWidth: 1, borderRadius: 11, overflow: 'hidden' } as const;
