import { useMemo, useState, type ReactNode } from 'react';
import { isTaskRowStateTerminal, type QuestionAnswer, type TaskKind, type TaskListQuery, type TaskRow } from '@distri/core';
import { cn } from '@/lib/utils';
import { useTaskCounts, useTaskKinds, useTasks } from '@distri/state/react';
import { AskCard } from './AskCard';
import {
  Chip,
  ErrorLine,
  PartRoot,
  TaskStateMark,
  buttonClass,
  segmentClass,
  kindTitle,
  shortTime,
  taskNumber,
  taskStateWord,
  startedByLabel,
} from './parts';

export type TaskListShow = 'needs_input' | 'open' | 'all';

export interface TaskListProps {
  /** Server filters (kind, tags, agent…). Top-level tasks unless it names a parent. */
  query?: TaskListQuery;
  /** Which tasks the segment starts on (default `open`). */
  initialShow?: TaskListShow;
  /** Opens a task (a row press). */
  onOpenTask?: (task: TaskRow) => void;
  /** A "Start tasks" button in the filter bar. */
  onStart?: () => void;
  /** The filter bar (segment, kind, labels). Default true. */
  showFilters?: boolean;
  /** The count line over the list. Default true. */
  showCounts?: boolean;
  /** Answer a row's question in the row. Default true. */
  answerInline?: boolean;
  /**
   * A Mine · All mine segment (a member's console; an end user sees only
   * their own anyway) and "For <who>" on each row. Mine: the tasks the caller
   * started. All mine: all of the caller's tasks, including those its end
   * users started (not other members'). Default false.
   */
  showStartedBy?: boolean;
  /** Start on Mine (with `showStartedBy`). Default false: All mine. */
  initialMine?: boolean;
  /**
   * List only tasks someone started (`startedOnly`), with an "All activity"
   * toggle that also shows the runs agents and chats made. Default true.
   */
  startedOnly?: boolean;
  /** Override the kinds used for kind titles (default: `useTaskKinds`). */
  kinds?: TaskKind[];
  emptyText?: ReactNode;
  className?: string;
}

/**
 * The live list of the caller's tasks, one line each: the state, the
 * title, the number, the kind, the labels, the step or the question, the
 * clock. Filters: Needs an answer · Open · All, kind, label.
 */
export function TaskList({
  query,
  initialShow = 'open',
  onOpenTask,
  onStart,
  showFilters = true,
  showCounts = true,
  answerInline = true,
  showStartedBy = false,
  initialMine = false,
  startedOnly: startedOnlyDefault = true,
  kinds: kindsProp,
  emptyText = 'No tasks yet.',
  className,
}: TaskListProps) {
  const [show, setShow] = useState<TaskListShow>(initialShow);
  const [kind, setKind] = useState<string>('');
  const [tags, setTags] = useState<string[]>([]);
  const [mine, setMine] = useState(initialMine);
  const [allActivity, setAllActivity] = useState(!startedOnlyDefault);
  const serverQuery = useMemo<TaskListQuery>(
    () => ({
      ...query,
      ...(kind ? { kind } : {}),
      ...(tags.length ? { tags: [...(query?.tags ?? []), ...tags] } : {}),
      ...(showStartedBy && mine ? { startedBy: 'me' as const } : {}),
      ...(!allActivity && query?.startedOnly === undefined ? { startedOnly: true } : {}),
    }),
    [query, kind, tags, showStartedBy, mine, allActivity],
  );
  const { tasks, loading, error, refetch, live } = useTasks(serverQuery);
  const { kinds: loadedKinds } = useTaskKinds({ enabled: !kindsProp });
  const kinds = kindsProp ?? loadedKinds;
  const { counts } = useTaskCounts({
    enabled: showCounts,
    startedOnly: !!serverQuery.startedOnly,
    ...(serverQuery.startedBy ? { startedBy: serverQuery.startedBy } : {}),
  });

  const shown = tasks.filter((t) =>
    show === 'needs_input' ? t.needsInput : show === 'open' ? !isTaskRowStateTerminal(t.state) || t.needsInput : true,
  );
  const kindOptions = useMemo(() => {
    const ids = new Set([...kinds.map((k) => k.kind), ...tasks.map((t) => t.kind).filter((k): k is string => !!k)]);
    return [...ids];
  }, [kinds, tasks]);
  const tagOptions = useMemo(() => [...new Set(tasks.flatMap((t) => t.tags))].sort(), [tasks]);

  const seg = (value: TaskListShow, label: ReactNode) => (
    <button
      type="button"
      aria-pressed={show === value}
      onClick={() => setShow(value)}
      className={cn(segmentClass.item, show === value ? segmentClass.on : segmentClass.off, value === 'needs_input' && 'text-wait')}
    >
      {label}
    </button>
  );

  return (
    <PartRoot className={cn('flex flex-col gap-2', className)} label="Tasks">
      {showFilters && (
        <div className="flex flex-wrap items-center gap-2">
          <span className={segmentClass.group}>
            {seg('needs_input', '◆ Needs an answer')}
            {seg('open', 'Open')}
            {seg('all', 'All')}
          </span>
          {showStartedBy && (
            <span className={segmentClass.group}>
              {[true, false].map((m) => (
                <button
                  key={String(m)}
                  type="button"
                  aria-pressed={mine === m}
                  onClick={() => setMine(m)}
                  title={m ? 'Tasks you started' : 'All your tasks, including those your end users started'}
                  className={cn(segmentClass.item, mine === m ? segmentClass.on : segmentClass.off)}
                >
                  {m ? 'Mine' : 'All mine'}
                </button>
              ))}
            </span>
          )}
          {kindOptions.length > 0 && (
            <select
              aria-label="Kind"
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              <option value="">kind: any</option>
              {kindOptions.map((k) => (
                <option key={k} value={k}>
                  {kindTitle(k, kinds)}
                </option>
              ))}
            </select>
          )}
          {tagOptions.length > 0 && (
            <select
              aria-label="Label"
              value=""
              onChange={(e) => e.target.value && setTags((t) => (t.includes(e.target.value) ? t : [...t, e.target.value]))}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              <option value="">label: add…</option>
              {tagOptions.filter((t) => !tags.includes(t)).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          )}
          {tags.map((t) => (
            <button key={t} type="button" onClick={() => setTags((x) => x.filter((y) => y !== t))} className={buttonClass.ghost} aria-label={`Remove label ${t}`}>
              <Chip>{t} ×</Chip>
            </button>
          ))}
          {/* A host that fixes query.startedOnly decides it; the toggle would do nothing. */}
          {query?.startedOnly === undefined && (
            <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <input type="checkbox" checked={allActivity} onChange={(e) => setAllActivity(e.target.checked)} />
              All activity
            </label>
          )}
          <span className="flex-1" />
          {onStart && (
            <button type="button" onClick={onStart} className={buttonClass.primary}>
              + Start tasks
            </button>
          )}
        </div>
      )}
      {showCounts && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          <span>
            {counts.working} working · {counts.queued} queued ·{' '}
            <span className={counts.needsInput ? 'text-wait' : undefined}>
              {counts.needsInput} {counts.needsInput === 1 ? 'needs' : 'need'} an answer
            </span>{' '}
            · {counts.done} done
            {counts.failed > 0 && <span className="text-[color:hsl(var(--destructive,0_84%_60%))]"> · {counts.failed} failed</span>}
          </span>
          <span className="flex-1" />
          <span title={live === 'live' ? 'Updates live' : live === 'polling' ? 'Live updates are down; checking every few seconds' : 'Connecting'}>
            {live === 'live' ? '● live' : live === 'polling' ? '○ checking' : '…'}
          </span>
        </div>
      )}
      <ErrorLine error={error} onRetry={() => void refetch()} />
      <div className="overflow-hidden rounded-md border border-border bg-card">
        {loading && tasks.length === 0 ? (
          <div className="p-4 text-xs text-muted-foreground">Loading…</div>
        ) : shown.length === 0 ? (
          <div className="p-4 text-xs text-muted-foreground">{error ? 'Tasks could not be loaded.' : emptyText}</div>
        ) : (
          shown.map((t) => (
            <TaskLine
              key={t.id}
              task={t}
              kinds={kinds}
              onOpen={onOpenTask}
              answerInline={answerInline}
              showStartedBy={showStartedBy}
              onAnswered={() => void refetch()}
            />
          ))
        )}
      </div>
    </PartRoot>
  );
}

export interface TaskLineProps {
  task: TaskRow;
  kinds?: TaskKind[];
  onOpen?: (task: TaskRow) => void;
  answerInline?: boolean;
  /** "For <who>" on the line. */
  showStartedBy?: boolean;
  onAnswered?: (callId: string, answer: QuestionAnswer) => void;
}

/** One task line (also used for smaller tasks on the task page). */
export function TaskLine({ task: t, kinds = [], onOpen, answerInline = false, showStartedBy = false, onAnswered }: TaskLineProps) {
  const kt = kindTitle(t.kind, kinds);
  const open = onOpen ? () => onOpen(t) : undefined;
  return (
    <div className="border-b border-border px-3 py-2 last:border-b-0" data-task-id={t.id} data-state={t.state}>
      <div
        role={open ? 'button' : undefined}
        tabIndex={open ? 0 : undefined}
        onClick={open}
        onKeyDown={open ? (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), open()) : undefined}
        className={cn('flex flex-col gap-0.5', open && 'cursor-pointer')}
      >
        <div className="flex items-center gap-2">
          <TaskStateMark state={t.needsInput && t.state === 'working' ? 'needs_input' : t.state} />
          <span className="min-w-0 flex-1 truncate font-medium">{t.title || 'Untitled task'}</span>
          <span className="shrink-0 text-[11px] text-muted-foreground">{shortTime(t.updatedAt)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1 pl-6">
          <span className="font-mono text-[11px] text-muted-foreground">{taskNumber(t)}</span>
          {kt && <Chip strong>{kt}</Chip>}
          {t.tags.map((tag) => (
            <Chip key={tag} className="hidden sm:inline-flex">
              {tag}
            </Chip>
          ))}
          {showStartedBy && t.startedBy && (
            <span className="text-[11px] text-muted-foreground">· for {startedByLabel(t.startedBy)}</span>
          )}
          {t.children.total > 0 && (
            <span className="text-[11px] text-muted-foreground">
              · {t.children.done}/{t.children.total} done
              {t.children.needsInput > 0 && <span className="text-wait"> · {t.children.needsInput} waiting</span>}
            </span>
          )}
        </div>
        {!t.question && (
          <div className={cn('pl-6 text-xs', t.state === 'failed' ? 'text-destructive' : 'text-muted-foreground')}>
            {t.state === 'failed' && t.error ? t.error : t.state === 'done' && t.result ? t.result : taskStateWord(t)}
          </div>
        )}
      </div>
      {t.question &&
        (answerInline ? (
          <div className="mt-1.5 pl-6">
            <AskCard key={t.question.callId} question={t.question} onAnswered={onAnswered} />
          </div>
        ) : (
          <div className="pl-6 text-xs text-wait">◆ {t.question.question ?? t.question.summary}</div>
        ))}
    </div>
  );
}
