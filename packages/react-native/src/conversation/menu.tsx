// The one menu: beside its button, or at the pointer of a right click; on a phone a sheet from the foot of the screen.
import { useRef, useState, type ReactNode } from 'react';
import {
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  useWindowDimensions,
  View,
  type View as ViewType,
  type ViewStyle,
} from 'react-native';
import { IconButton, type Hover } from './bits';
import { useHost, useLook, Words } from './host';
import { Icon, type IconName } from './icons';
import { Modal, Pressable, Text } from './text';

export interface MenuItem {
  icon?: IconName;
  label: string;
  /** Faint words at the row's end. */ end?: string;
  onPress?(): void;
  testID?: string;
}
export interface Anchor {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where a button stands in the window, measured when its menu opens. Undefined while a phone measures: the menu is drawn unseen until
 *  then, so it never shows in the middle and then jumps. */
export function useAnchor() {
  const ref = useRef<ViewType>(null);
  const [at, setAt] = useState<Anchor | null | undefined>(null);
  const measure = () => {
    const el = ref.current;
    if (!el) return setAt(null);
    // Android measures below the status bar, and draws the menu from the top of the screen.
    const top = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;
    setAt(undefined);
    let done = false;
    el.measureInWindow((x, y, w, h) => {
      done = true;
      setAt({ x, y: y + top, w, h });
    });
    // No answer (a view not laid out): open where it can rather than not at all.
    setTimeout(() => {
      if (!done) setAt((a) => (a === undefined ? null : a));
    }, 400);
  };
  return { ref, at, measure };
}

/** Where a menu is placed: under its button, over it when there is more room there, always inside the window. */
export function dropAt(a: Anchor | null, win: { width: number; height: number }, width: number, height?: number): ViewStyle {
  const w = Math.min(width, win.width - 16);
  if (!a) return { position: 'absolute', top: 56, left: Math.max(8, (win.width - w) / 2), width: w, maxHeight: win.height - 72 };
  const right = a.x + a.w / 2 > win.width / 2;
  const left = Math.min(Math.max(8, right ? a.x + a.w - w : a.x), win.width - w - 8);
  const below = win.height - (a.y + a.h) - 12,
    above = a.y - 12;
  if (height != null && height > 0) {
    if (height <= below) return { position: 'absolute', left, width: w, top: a.y + a.h + 4, maxHeight: below };
    if (height <= above) return { position: 'absolute', left, width: w, bottom: win.height - a.y + 4, maxHeight: above };
    const max = win.height - 16;
    return { position: 'absolute', left, width: w, top: Math.max(8, win.height - 8 - Math.min(height, max)), maxHeight: max };
  }
  return below < 220 && above > below
    ? { position: 'absolute', left, width: w, bottom: win.height - a.y + 4, maxHeight: above }
    : { position: 'absolute', left, width: w, top: a.y + a.h + 4, maxHeight: below };
}

/** The widest window the menu is a sheet in. */
const SHEET = 744;

export function Menu({
  items,
  head,
  at,
  width = 240,
  onClose,
  testID,
}: {
  items: readonly MenuItem[];
  head?: string;
  at: Anchor | null | undefined;
  width?: number;
  onClose(): void;
  testID: string;
}) {
  const { c, sans } = useLook();
  const { words } = useHost();
  const win = useWindowDimensions();
  const [high, setHigh] = useState(0);
  const rows = (
    <>
      {head ? (
        <Text numberOfLines={1} style={{ ...sans('700'), fontSize: 11, color: c.text, paddingVertical: 6, paddingHorizontal: 8 }}>
          {head}
        </Text>
      ) : null}
      {items.map((i) => (
        <Pressable
          key={i.testID ?? i.label}
          disabled={!i.onPress}
          onPress={() => {
            onClose();
            i.onPress?.();
          }}
          accessibilityRole="menuitem"
          accessibilityLabel={i.label}
          testID={i.testID}
          style={({ pressed, hovered }: Hover) => [
            {
              flexDirection: 'row',
              alignItems: 'center',
              gap: 9,
              paddingVertical: 6,
              paddingHorizontal: 8,
              borderRadius: 7,
              // Items touch each other: each is pressed in its own height, as in canopy.
              minHeight: 29,
            },
            (pressed || hovered) && !!i.onPress && { backgroundColor: c.press },
          ]}
        >
          {i.icon ? (
            <View style={{ width: 14, alignItems: 'center' }}>
              <Icon name={i.icon} size={14} />
            </View>
          ) : null}
          <Text numberOfLines={i.end ? 1 : 2} style={{ flex: 1, minWidth: 0, fontSize: 13, color: c.text, ...sans('400') }}>
            {i.label}
          </Text>
          {i.end ? (
            <Words numberOfLines={1} style={{ fontSize: 12, color: c.muted, flexShrink: 0 }}>
              {i.end}
            </Words>
          ) : null}
        </Pressable>
      ))}
    </>
  );
  if (win.width < SHEET) {
    return (
      <Modal visible transparent statusBarTranslucent navigationBarTranslucent animationType="slide" onRequestClose={onClose}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: '#0006' }]}
          onPress={onClose}
          accessibilityLabel={words.closeMenu}
          testID={`${testID}-scrim`}
        />
        <View
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            bottom: 0,
            maxHeight: Math.round(win.height * 0.7),
            backgroundColor: c.raised,
            borderRadius: 10,
            borderTopLeftRadius: 16,
            borderTopRightRadius: 16,
            borderWidth: 1,
            borderBottomWidth: 0,
            borderColor: c.border,
            paddingTop: 6,
            paddingBottom: 24,
          }}
          testID={`${testID}-menu`}
        >
          <View style={{ alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: c.border, marginBottom: 6 }} />
          <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
            {rows}
          </ScrollView>
        </View>
      </Modal>
    );
  }
  const place = dropAt(at ?? null, win, width, high || undefined);
  return (
    <Modal visible transparent statusBarTranslucent navigationBarTranslucent animationType="none" onRequestClose={onClose}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel={words.closeMenu} testID={`${testID}-scrim`} />
      <View
        testID={`${testID}-menu`}
        style={[
          {
            backgroundColor: c.raised,
            borderWidth: 1,
            borderColor: c.border,
            borderRadius: 10,
            padding: 6,
            shadowColor: '#000',
            shadowOpacity: 0.45,
            shadowRadius: 18,
            shadowOffset: { width: 0, height: 8 },
            elevation: 12,
          },
          place,
          at === undefined && { opacity: 0 },
        ]}
      >
        <ScrollView
          showsVerticalScrollIndicator={false}
          style={{ maxHeight: typeof place.maxHeight === 'number' ? place.maxHeight : undefined }}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={(_w, h) => setHigh(Math.ceil(h) + 14)}
        >
          {rows}
        </ScrollView>
      </View>
    </Modal>
  );
}

/** Wraps a thing: a right click on it opens its menu at the pointer. A phone has no right click; there its button does the same. */
export function RightClick({ items, head, children, testID }: { items(): MenuItem[]; head?: string; children: ReactNode; testID: string }) {
  const [at, setAt] = useState<Anchor | null>(null);
  // react-native-web hands this on to the page; a phone's View knows no such prop and leaves it.
  const on: object = {
    onContextMenu: (e: { preventDefault?(): void; stopPropagation?(): void; nativeEvent: { clientX: number; clientY: number } }) => {
      e.preventDefault?.();
      e.stopPropagation?.();
      setAt({ x: e.nativeEvent.clientX, y: e.nativeEvent.clientY, w: 0, h: 0 });
    },
  };
  return (
    <View testID={testID} collapsable={false} {...on}>
      {children}
      {at ? <Menu items={items()} head={head} at={at} onClose={() => setAt(null)} testID={testID} /> : null}
    </View>
  );
}

/** The ⋯ of a row: the same menu as its right click. */
export function MoreButton({ items, head, testID }: { items(): MenuItem[]; head?: string; testID: string }) {
  const { words } = useHost();
  const a = useAnchor();
  const [shown, setShown] = useState(false);
  return (
    <>
      <IconButton
        icon="more"
        label={head ? words.moreFor(head) : words.more}
        anchor={a.ref}
        onPress={() => {
          a.measure();
          setShown(true);
        }}
        width={20}
        height={18}
        testID={testID}
      />
      {shown ? <Menu items={items()} head={head} at={a.at} onClose={() => setShown(false)} testID={testID} /> : null}
    </>
  );
}
