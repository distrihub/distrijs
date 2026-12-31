// What is half written in a question, held by the question's key above the rows: it stays when its row is drawn anew, moves (a card at the
// foot that finds its message, a turn that is cut in two by the line of what is new), or is shown in two places at once (a conversation and
// its thread). A question that leaves every place takes its "sent" with it; one left half written keeps its words for when it is back.
import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

export interface Draft {
  /** Words being written: why not, or an answer. */
  writing: 'decline' | 'words' | null;
  words: string;
  /** A form's fields as typed. */
  values: Readonly<Record<string, string>>;
  /** Sent, and not refused: it waits to leave. */
  busy: boolean;
  /** Why the last answer was refused. */
  error: string | null;
  /** The box or field that had the keys: it has them again where it is drawn next. */
  focus: string | null;
}
export const EMPTY_DRAFT: Draft = { writing: null, words: '', values: {}, busy: false, error: null, focus: null };

export interface Drafts {
  get(key: string): Draft;
  set(key: string, patch: Partial<Draft> | ((was: Draft) => Partial<Draft>)): void;
  /** One more place shows it; the answer is called when that place goes. */
  hold(key: string): () => void;
  subscribe(key: string, on: () => void): () => void;
}

const kept = (d: Draft) => !!(d.writing || d.words || Object.keys(d.values).length || d.error);

export function createDrafts(): Drafts {
  const of = new Map<string, Draft>(),
    held = new Map<string, number>(),
    on = new Map<string, Set<() => void>>();
  const tell = (key: string) => on.get(key)?.forEach((f) => f());
  return {
    get: (key) => of.get(key) ?? EMPTY_DRAFT,
    set(key, patch) {
      const was = of.get(key) ?? EMPTY_DRAFT;
      of.set(key, { ...was, ...(typeof patch === 'function' ? patch(was) : patch) });
      tell(key);
    },
    hold(key) {
      held.set(key, (held.get(key) ?? 0) + 1);
      return () => {
        held.set(key, (held.get(key) ?? 1) - 1);
        // A move unmounts one place and mounts the next in one commit: look once that is over.
        setTimeout(() => {
          if (held.get(key)) return;
          held.delete(key);
          const d = of.get(key);
          if (!d) return;
          // Gone: what was sent is over; what was written stays, without the keys.
          if (d.busy || !kept(d)) of.delete(key);
          else of.set(key, { ...d, focus: null });
        }, 0);
      };
    },
    subscribe(key, f) {
      const s = on.get(key) ?? new Set();
      on.set(key, s);
      s.add(f);
      return () => {
        s.delete(f);
        if (!s.size) on.delete(key);
      };
    },
  };
}

const DraftsContext = createContext<Drafts | null>(null);

/** Gives the drafts to what is under it. `ConversationProvider` has one; a `Conversation` or `Question` without one keeps its own. */
export function DraftsProvider({ children }: { children?: ReactNode }) {
  const given = useContext(DraftsContext);
  const [own] = useState(createDrafts);
  return <DraftsContext.Provider value={given ?? own}>{children}</DraftsContext.Provider>;
}

/** The draft of one question, and its setter; this place holds it while it is drawn. */
export function useDraft(key: string): [Draft, (patch: Partial<Draft> | ((was: Draft) => Partial<Draft>)) => void] {
  const given = useContext(DraftsContext);
  const [own] = useState(createDrafts);
  const drafts = given ?? own;
  useEffect(() => drafts.hold(key), [drafts, key]);
  const draft = useSyncExternalStore(
    useCallback((f: () => void) => drafts.subscribe(key, f), [drafts, key]),
    () => drafts.get(key),
    () => drafts.get(key),
  );
  const set = useCallback((patch: Partial<Draft> | ((was: Draft) => Partial<Draft>)) => drafts.set(key, patch), [drafts, key]);
  return [draft, set];
}
