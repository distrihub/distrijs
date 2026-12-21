// The scroll a conversation is read in: at the newest until one goes up, with a way back down. While older ones are read the row one reads
// stays where it is, also when something new comes in at the same time.
import { Children, createContext, isValidElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  ScrollView,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as ScrollViewType,
  type View as ViewType,
} from 'react-native';
import { useHost, useLook, Words } from './host';
import { Pressable, slop } from './text';

/** How long a row a link named stays marked, how much of what is before it stays in sight, how near the foot is the foot, how long one
 *  waits for a row to be measured. */
const LIT_MS = 5_000,
  ABOVE = 90,
  FOOT = 48,
  MEASURE_MS = 150;
const MarkContext = createContext<{ mark: string | null; lit: string | null; found(row: RefObject<ViewType | null>): void } | null>(null);
/** The rows drawn, by key, to keep one in place. It never changes, so a row that takes it is not drawn again. */
type Places = Map<string, RefObject<ViewType | null>>;
const PlacesContext = createContext<Places | null>(null);

/** A row that holds a place: the scroll keeps it where it is while older ones come. */
export function usePlace(key: string): RefObject<ViewType | null> {
  const places = useContext(PlacesContext);
  const ref = useRef<ViewType>(null);
  useEffect(() => {
    if (!places) return;
    places.set(key, ref);
    return () => {
      if (places.get(key) === ref) places.delete(key);
    };
  }, [places, key]);
  return ref;
}

/** A row that may be gone to by its key; it holds its place too. */
export function Marked({ id, children }: { id: string; children: ReactNode }) {
  const m = useContext(MarkContext);
  const { c } = useLook();
  const { testID } = useHost();
  const ref = usePlace(id);
  const here = m?.mark === id,
    found = m?.found,
    lit = m?.lit === id;
  useEffect(() => {
    if (here) found?.(ref);
  }, [here, found, ref]);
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

/** A row given to the scroll as a child with a key: it holds its place as a `Marked` row does. */
function Place({ id, children }: { id: string; children: ReactNode }) {
  const ref = usePlace(id);
  return (
    <View ref={ref} collapsable={false}>
      {children}
    </View>
  );
}

export interface ConversationScrollProps {
  /** A `Conversation`, whose rows hold their places; or rows of the app's own, each with a key, which then hold theirs. With neither,
   *  only how much what scrolls grew is known, and the view moves by all of it. */
  children: ReactNode;
  /** Reads older ones, told when one nears the top. Without it there are none. */
  onEarlier?(): Promise<unknown>;
  /** The room at both sides. */
  pad?: number;
  /** A place to open at, until one scrolls away from it. */
  place?: number | null;
  /** The row to open at, by its key, and to mark for a moment. */
  mark?: string | null;
  /** The newest is in sight: all of it fits where it was opened, or one came down to it (not on the way to `mark`). Opened at the newest,
   *  with no `mark` or `place`, one is there from the start and it is not told: what is shown is read. An app marks a conversation read
   *  here when it was opened at a message. */
  onNewest?(): void;
}

/** A row's top, in what scrolls. */
type Held = { key: string; y: number };

export function ConversationScroll({ children, onEarlier, pad = 12, place: given, mark, onNewest }: ConversationScrollProps) {
  const { c } = useLook();
  const { words, testID: id, touch } = useHost();
  const content = useRef<ViewType>(null),
    marked = useRef<RefObject<ViewType | null> | null>(null);
  const [places] = useState<Places>(() => new Map());
  const [spot, setSpot] = useState<{ mark: string; y: number } | null>(null);
  const [lit, setLit] = useState<string | null>(null);
  const newest = useRef(onNewest);
  newest.current = onNewest;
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
  const at = useRef({
    y: 0,
    h: 0,
    view: 0,
    stick: true,
    busy: false,
    room: 0,
    /** While older ones are read: a row in sight, and how far below the top of the view it was. */
    held: null as { rows: Held[]; off: number } | null,
    /** What scrolls changed and the held row was not measured since: a scroll now is not one's own. */
    moved: false,
    /** Older ones are read and no row is held: what is above grew by this much. */
    keep: null as number | null,
  });
  const [up, setUp] = useState(false);
  const put = useRef<number | null>(null);
  useEffect(() => {
    if (place == null || (put.current != null && Math.abs(at.current.y - put.current) > 60)) return;
    put.current = Math.max(0, place);
    at.current.stick = false;
    // With all of it in sight there is nowhere to go down to.
    const whole = !!at.current.h && at.current.h <= at.current.room + FOOT;
    setUp(!whole);
    if (whole) newest.current?.();
    ref.current?.scrollTo({ y: put.current, animated: false });
  }, [place]);

  /** Where these rows are now; each answers once, or not at all when it is gone. */
  const where = (keys: string[], done: (ys: Map<string, { y: number; h: number }>) => void) => {
    const on = content.current,
      ys = new Map<string, { y: number; h: number }>();
    let left = keys.length,
      over = false;
    const end = () => {
      if (over) return;
      over = true;
      done(ys);
    };
    if (!on || !left) return end();
    for (const key of keys) {
      const row = places.get(key)?.current;
      if (!row) {
        left -= 1;
        continue;
      }
      row.measureLayout(
        on,
        (_x, y, _w, h) => {
          ys.set(key, { y, h });
          if (--left <= 0) end();
        },
        () => {
          if (--left <= 0) end();
        },
      );
    }
    if (left <= 0) end();
    else setTimeout(end, MEASURE_MS);
  };
  /** Holds the rows in sight from the first one down, before older ones are read. */
  const hold = (then: () => void) => {
    where([...places.keys()], (ys) => {
      const a = at.current;
      const rows = [...ys]
        .filter(([, r]) => r.y + r.h > a.y)
        .sort((x, z) => x[1].y - z[1].y)
        .slice(0, 5)
        .map(([key, r]) => ({ key, y: r.y }));
      a.held = rows.length ? { rows, off: rows[0].y - a.y } : null;
      a.keep = rows.length ? null : a.h;
      then();
    });
  };
  /** What scrolls changed: the held row is put back where it was in the view. */
  const settle = () => {
    const a = at.current,
      held = a.held;
    if (!held) return;
    where(
      held.rows.map((r) => r.key),
      (ys) => {
        const first = held.rows.find((r) => ys.has(r.key));
        a.moved = false;
        if (!first || a.held !== held) return;
        const y = ys.get(first.key)!.y,
          to = Math.max(0, y - held.off);
        a.held = { rows: [{ key: first.key, y }], off: held.off };
        if (Math.abs(to - a.y) >= 1) {
          a.y = to;
          ref.current?.scrollTo({ y: to, animated: false });
        }
      },
    );
  };

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
    const a = at.current;
    a.y = contentOffset.y;
    // The room or the rows changed (a pane opened beside it), nobody scrolled: one who was at the newest stays there; one who reads older
    // ones keeps the row in sight where it was.
    if (a.view !== layoutMeasurement.height || a.h !== contentSize.height) {
      const grew = a.h !== contentSize.height;
      a.view = layoutMeasurement.height;
      a.h = contentSize.height;
      if (a.stick) {
        ref.current?.scrollToEnd({ animated: false });
        return;
      }
      if (grew && a.held) {
        a.moved = true;
        settle();
      } else if (grew && a.keep != null && contentSize.height > a.keep) {
        a.y += contentSize.height - a.keep;
        a.keep = null;
        ref.current?.scrollTo({ y: a.y, animated: false });
        return;
      }
    }
    // One's own scroll moves where the held row is in the view.
    if (a.held && !a.moved) a.held.off = a.held.rows[0].y - a.y;
    a.stick = contentOffset.y + layoutMeasurement.height >= contentSize.height - FOOT;
    if (up === a.stick) setUp(!a.stick);
    // On the way to a marked row it is at the foot for a moment, and nobody has read what is there.
    if (a.stick && (!mark || put.current != null)) newest.current?.();
    if (onEarlier && contentOffset.y < 80 && !a.busy && contentSize.height > layoutMeasurement.height) {
      a.busy = true;
      hold(() =>
        void onEarlier()
          .catch(() => undefined)
          .finally(() =>
            setTimeout(() => {
              a.busy = false;
              a.held = null;
              a.keep = null;
            }, 400),
          ),
      );
    }
  };
  const onSize = (_w: number, h: number) => {
    const a = at.current;
    if (a.stick) ref.current?.scrollToEnd({ animated: false });
    else if (a.held) {
      a.moved = true;
      settle();
    } else if (a.keep != null && h > a.keep) {
      a.y += h - a.keep;
      a.keep = null;
      ref.current?.scrollTo({ y: a.y, animated: false });
    }
    a.h = h;
  };
  const list = Children.toArray(children);
  const rows =
    list.length > 1
      ? list.map((x) => (isValidElement(x) && x.key != null ? <Place key={x.key} id={`child:${String(x.key)}`}>{x}</Place> : x))
      : children;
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
        <PlacesContext.Provider value={places}>
          <MarkContext.Provider value={marks}>
            <View ref={content} collapsable={false} onLayout={measure}>
              {rows}
            </View>
          </MarkContext.Provider>
        </PlacesContext.Provider>
      </ScrollView>
      {up ? (
        <Pressable
          onPress={() => {
            at.current.stick = true;
            setUp(false);
            ref.current?.scrollToEnd({ animated: true });
            newest.current?.();
          }}
          accessibilityRole="button"
          testID={id('newest')}
          hitSlop={slop(touch, 26)}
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
