// The scroll a conversation is read in: at the newest until one goes up, with a way back down; the place is kept when older ones come.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  Pressable,
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as ScrollViewType,
  type View as ViewType,
} from 'react-native';
import { useHost, useLook, Words } from './host';

/** How long a row a link named stays marked, how much of what is before it stays in sight, how near the foot is the foot. */
const LIT_MS = 5_000,
  ABOVE = 90,
  FOOT = 48;
const MarkContext = createContext<{ mark: string | null; lit: string | null; found(row: RefObject<ViewType | null>): void } | null>(null);

/** A row that may be gone to by its key. */
export function Marked({ id, children }: { id: string; children: ReactNode }) {
  const m = useContext(MarkContext);
  const { c } = useLook();
  const { testID } = useHost();
  const ref = useRef<ViewType>(null);
  const here = m?.mark === id,
    found = m?.found,
    lit = m?.lit === id;
  useEffect(() => {
    if (here) found?.(ref);
  }, [here, found]);
  return (
    <View
      ref={ref}
      collapsable={false}
      onLayout={here ? () => found?.(ref) : undefined}
      testID={lit ? testID('marked') : undefined}
      style={lit ? { backgroundColor: c.accentSoft, borderRadius: 7, marginHorizontal: -6, paddingHorizontal: 6 } : null}
    >
      {children}
    </View>
  );
}

export interface ConversationScrollProps {
  children: ReactNode;
  /** Reads older ones, told when one nears the top. Without it there are none. */
  onEarlier?(): Promise<unknown>;
  /** The room at both sides. */
  pad?: number;
  /** A place to open at, until one scrolls away from it. */
  place?: number | null;
  /** The row to open at, by its key, and to mark for a moment. */
  mark?: string | null;
}

export function ConversationScroll({ children, onEarlier, pad = 12, place: given, mark }: ConversationScrollProps) {
  const { c } = useLook();
  const { words, testID: id } = useHost();
  const content = useRef<ViewType>(null),
    marked = useRef<RefObject<ViewType | null> | null>(null);
  const [spot, setSpot] = useState<{ mark: string; y: number } | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  // Measured again whenever what is above it grows (older ones, a picture that came in): it stays where it was put.
  const measure = useCallback(() => {
    const on = content.current;
    if (mark && on)
      marked.current?.current?.measureLayout(on, (_x, y) => setSpot((was) => (was?.mark === mark && was.y === y ? was : { mark, y })));
  }, [mark]);
  const found = useCallback(
    (row: RefObject<ViewType | null>) => {
      marked.current = row;
      measure();
    },
    [measure],
  );
  useEffect(() => {
    setLit(mark ?? null);
    if (!mark) return;
    const timer = setTimeout(() => setLit(null), LIT_MS);
    return () => clearTimeout(timer);
  }, [mark]);
  const marks = useMemo(() => ({ mark: mark ?? null, lit, found }), [mark, lit, found]);
  const place = given ?? (spot && spot.mark === mark ? Math.max(0, spot.y - ABOVE) : null);
  const ref = useRef<ScrollViewType>(null);
  const at = useRef({ y: 0, h: 0, view: 0, stick: true, busy: false, keep: null as number | null, room: 0 });
  const [up, setUp] = useState(false);
  const put = useRef<number | null>(null);
  useEffect(() => {
    if (place == null || (put.current != null && Math.abs(at.current.y - put.current) > 60)) return;
    put.current = Math.max(0, place);
    at.current.stick = false;
    // With all of it in sight there is nowhere to go down to.
    setUp(!at.current.h || at.current.h > at.current.room + FOOT);
    ref.current?.scrollTo({ y: put.current, animated: false });
  }, [place]);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
    const a = at.current;
    a.y = contentOffset.y;
    // The room or the rows changed (a pane opened beside it), nobody scrolled: one who was at the newest stays there.
    if (a.view !== layoutMeasurement.height || a.h !== contentSize.height) {
      a.view = layoutMeasurement.height;
      a.h = contentSize.height;
      if (a.stick) {
        ref.current?.scrollToEnd({ animated: false });
        return;
      }
    }
    a.stick = contentOffset.y + layoutMeasurement.height >= contentSize.height - FOOT;
    if (up === a.stick) setUp(!a.stick);
    if (onEarlier && contentOffset.y < 80 && !a.busy && contentSize.height > layoutMeasurement.height) {
      a.busy = true;
      a.keep = a.h;
      void onEarlier()
        .catch(() => undefined)
        .finally(() =>
          setTimeout(() => {
            a.busy = false;
            a.keep = null;
          }, 400),
        );
    }
  };
  const onSize = (_w: number, h: number) => {
    const a = at.current;
    if (a.keep != null && h > a.keep) {
      ref.current?.scrollTo({ y: a.y + (h - a.keep), animated: false });
      a.keep = null;
    } else if (a.stick) ref.current?.scrollToEnd({ animated: false });
    a.h = h;
  };
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView
        ref={ref}
        onLayout={(e) => {
          at.current.room = e.nativeEvent.layout.height;
        }}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingVertical: 16, paddingHorizontal: pad }}
        onScroll={onScroll}
        scrollEventThrottle={48}
        onContentSizeChange={onSize}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        testID={id('scroll')}
      >
        <MarkContext.Provider value={marks}>
          <View ref={content} collapsable={false} onLayout={measure}>
            {children}
          </View>
        </MarkContext.Provider>
      </ScrollView>
      {up ? (
        <Pressable
          onPress={() => {
            at.current.stick = true;
            setUp(false);
            ref.current?.scrollToEnd({ animated: true });
          }}
          accessibilityRole="button"
          testID={id('newest')}
          style={{
            position: 'absolute',
            bottom: 8,
            alignSelf: 'center',
            height: 26,
            justifyContent: 'center',
            paddingHorizontal: 12,
            borderRadius: 13,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: c.raised,
          }}
        >
          <Words style={{ fontSize: 12, color: c.text }}>{words.newest}</Words>
        </Pressable>
      ) : null}
    </View>
  );
}
