import type { ReactNode } from 'react';
import type { TaskKind, TaskRow, TaskRowState, TaskStartedBy } from '@distri/core';
import { cn } from '@/lib/utils';

/**
 * Small shared pieces of the task parts. Colours come from the theme tokens
 * (`--distri-*` / shadcn variables, plus `--distri-wait` and `--distri-run`
 * for the two task colours), so a host restyles every part at once.
 */

export const TASK_STATE_WORDS: Record<TaskRowState, string> = {
  queued: 'Queued',
  working: 'Working…',
  needs_input: 'Needs an answer',
  done: 'Done',
  failed: 'Failed',
  canceled: 'Canceled',
  no_reply: 'No reply',
  unknown: 'Unknown state',
};

/** The state line: the step in plain words while working, else the state word. */
export function taskStateWord(task: Pick<TaskRow, 'state' | 'step'>): string {
  if (task.state === 'working' && task.step) return task.step;
  return TASK_STATE_WORDS[task.state];
}

/** "Ms Tan · end user", "jun@… · member". */
export function startedByLabel(by: TaskStartedBy): string {
  return `${by.label ?? by.id} · ${by.kind === 'end_user' ? 'end user' : 'member'}`;
}

/** `T44` when the server gave a number, else a short id. */
export function taskNumber(task: Pick<TaskRow, 'n' | 'id'>): string {
  return task.n != null ? `T${task.n}` : task.id.slice(0, 8);
}

/** The kind's title from the kinds list, else the raw kind. */
export function kindTitle(kind: string | null, kinds: TaskKind[]): string | null {
  if (!kind) return null;
  return kinds.find((k) => k.kind === kind)?.title ?? kind;
}

/** "10:41", "yesterday 10:41" or "12 Dec". */
export function shortTime(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `yesterday ${hm}`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** The state mark: a dot (working pulses), a diamond for a question, a tick, a cross. */
export function TaskStateMark({ state, className }: { state: TaskRowState; className?: string }) {
  const base = 'inline-flex h-4 w-4 shrink-0 items-center justify-center text-[11px] leading-none';
  switch (state) {
    case 'needs_input':
      return <span aria-label="Needs an answer" className={cn(base, 'text-wait', className)}>◆</span>;
    case 'done':
      return <span aria-label="Done" className={cn(base, 'text-run', className)}>✓</span>;
    case 'failed':
      return <span aria-label="Failed" className={cn(base, 'text-destructive', className)}>✕</span>;
    case 'canceled':
      return <span aria-label="Canceled" className={cn(base, 'text-muted-foreground', className)}>–</span>;
    case 'no_reply':
      return <span aria-label="No reply" className={cn(base, 'text-muted-foreground', className)}>◇</span>;
    case 'unknown':
      return <span aria-label="Unknown state" className={cn(base, 'text-muted-foreground', className)}>?</span>;
    case 'queued':
      return (
        <span aria-label="Queued" className={cn(base, className)}>
          <span className="h-2 w-2 rounded-full border border-muted-foreground" />
        </span>
      );
    default:
      return (
        <span aria-label="Working" className={cn(base, className)}>
          <span className="h-2 w-2 animate-pulse rounded-full bg-run" />
        </span>
      );
  }
}

export function Chip({ children, strong, className }: { children: ReactNode; strong?: boolean; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded border border-border bg-muted/60 px-1.5 py-px text-[11px] leading-4 text-muted-foreground',
        strong && 'font-medium text-foreground',
        className,
      )}
    >
      {children}
    </span>
  );
}

/** The outer box of every part: the Distri root (theme scope) plus the host's class. */
export function PartRoot({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return (
    <div data-distri="" aria-label={label} className={cn('distri-root text-sm text-foreground', className)}>
      {children}
    </div>
  );
}

export function ErrorLine({ error, onRetry }: { error: Error | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <span className="flex-1">{error.message}</span>
      {onRetry && (
        <button type="button" onClick={onRetry} className="underline">
          Try again
        </button>
      )}
    </div>
  );
}

/**
 * A segmented control (Needs an answer · Open · All, Mine · All mine). The
 * colours fall back to distri's light theme when the host sets no theme
 * variables, so the selected segment still shows; a themed host is unchanged.
 */
export const segmentClass = {
  group:
    'inline-flex overflow-hidden rounded-md border border-border p-0.5 bg-[color:var(--distri-surface,hsl(var(--muted,210_40%_96%)))]',
  item: 'px-2.5 py-1 text-xs',
  on: 'font-medium text-foreground shadow-sm ring-1 ring-inset ring-[color:var(--distri-border,hsl(var(--border,215_16%_47%)))] bg-[color:var(--distri-bg,hsl(var(--background,0_0%_100%)))]',
  off: 'text-muted-foreground hover:text-foreground',
};

export const buttonClass = {
  primary:
    'inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs sm:text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50',
  secondary:
    'inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs sm:text-sm text-foreground hover:bg-muted disabled:opacity-50',
  ghost: 'inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground',
};

export const inputClass =
  'w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-xs sm:text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring';
