import type { ReactNode } from 'react';
import type { TaskKind, TaskRow } from '@distri/core';
import { cn } from '@/lib/utils';
import { useState } from 'react';
import { isTaskRowStateTerminal } from '@distri/core';
import { useCreateTasks, useTask, useTaskApi, useTaskKinds } from '@distri/state/react';
import { AskCard } from './AskCard';
import { TaskLine } from './TaskList';
import {
  Chip,
  ErrorLine,
  PartRoot,
  TaskStateMark,
  buttonClass,
  kindTitle,
  shortTime,
  taskNumber,
  taskStateWord,
  startedByLabel,
} from './parts';

export interface TaskPageProps {
  taskId: string;
  /** Opens a smaller task (default: nothing). */
  onOpenTask?: (task: TaskRow) => void;
  /** A back link over the title. */
  onBack?: () => void;
  /** Draws a thread under the task (e.g. distri's chat). Without it, the thread id is shown. */
  renderThread?: (threadId: string, task: TaskRow) => ReactNode;
  kinds?: TaskKind[];
  /** Called with the new task after "Try again" (a failed, canceled or no-reply task started again by the server's retry; with an older TaskApi, a new start with its inputs). */
  onRetried?: (task: TaskRow) => void;
  /** Show Cancel and Try again. Default true. */
  actions?: boolean;
  className?: string;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function Card({ title, children, className }: { title: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('rounded-md border border-border bg-card p-3', className)}>
      <h4 className="mb-2 text-xs font-semibold text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

/**
 * One task, live: its title, number, kind, labels, agent and state; the
 * question the server is asking, answered right there; what it made (files
 * and what it saved into the product); the smaller tasks under it; facts.
 */
export function TaskPage({
  taskId,
  onOpenTask,
  onBack,
  renderThread,
  kinds: kindsProp,
  onRetried,
  actions = true,
  className,
}: TaskPageProps) {
  // Asks for no_reply, so a task that ended with its question unanswered shows as such and can be tried again.
  const { task, loading, error, refetch, answer, cancel, retry } = useTask(taskId, { withNoReply: true });
  const { createTask, creating } = useCreateTasks();
  const api = useTaskApi();
  // The server's retry (POST /v1/tasks/{id}/retry) when the API has it; else, as before, a new start with the inputs.
  const canRetry = !!api?.retryTask;
  const [retrying, setRetrying] = useState(false);
  const [actionError, setActionError] = useState<Error | null>(null);
  const [canceling, setCanceling] = useState(false);
  const { kinds: loadedKinds } = useTaskKinds({ enabled: !kindsProp });
  const kinds = kindsProp ?? loadedKinds;

  if (!task) {
    return (
      <PartRoot className={cn('flex flex-col gap-2', className)} label="Task">
        {onBack && (
          <button type="button" onClick={onBack} className={cn(buttonClass.ghost, 'self-start')}>
            ← Tasks
          </button>
        )}
        {error ? <ErrorLine error={error} onRetry={() => void refetch()} /> : <div className="text-xs text-muted-foreground">{loading ? 'Loading…' : 'No task.'}</div>}
      </PartRoot>
    );
  }

  const kt = kindTitle(task.kind, kinds);
  return (
    <PartRoot className={cn('grid grid-cols-1 gap-3 lg:grid-cols-[1fr_240px]', className)} label={`Task ${taskNumber(task)}`}>
      <div className="flex min-w-0 flex-col gap-3">
        {onBack && (
          <button type="button" onClick={onBack} className={cn(buttonClass.ghost, 'self-start')}>
            ← Tasks
          </button>
        )}
        <div>
          <div className="flex items-start gap-2">
            <TaskStateMark state={task.state} className="mt-1" />
            <h2 className="m-0 text-base sm:text-lg font-semibold leading-snug">{task.title || 'Untitled task'}</h2>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-6 text-xs text-muted-foreground">
            <span className="font-mono text-foreground">{taskNumber(task)}</span>
            {kt && <Chip strong>{kt}</Chip>}
            <span>· {taskStateWord(task)}</span>
            {task.agentId && <span>· {task.agentId}</span>}
            {task.tags.map((t) => (
              <Chip key={t}>{t}</Chip>
            ))}
          </div>
        </div>
        <ErrorLine error={error} onRetry={() => void refetch()} />
        {actions && (
          <div className="flex flex-wrap gap-2">
            {!isTaskRowStateTerminal(task.state) && (
              <button
                type="button"
                disabled={canceling}
                className={buttonClass.secondary}
                onClick={async () => {
                  setCanceling(true);
                  setActionError(null);
                  try {
                    await cancel();
                  } catch (e) {
                    setActionError(e instanceof Error ? e : new Error('Could not cancel'));
                  } finally {
                    setCanceling(false);
                  }
                }}
              >
                {canceling ? 'Canceling…' : task.childTasks.length ? 'Cancel it and the tasks under it' : 'Cancel'}
              </button>
            )}
            {(task.state === 'failed' || task.state === 'canceled' || task.state === 'no_reply') && (canRetry || (task.kind && task.inputs)) && (
              <button
                type="button"
                disabled={creating || retrying}
                className={buttonClass.primary}
                onClick={async () => {
                  setActionError(null);
                  setRetrying(true);
                  try {
                    const again = canRetry
                      ? (await retry()).task
                      : await createTask({ kind: task.kind!, title: task.title || undefined, inputs: task.inputs!, tags: task.tags });
                    onRetried?.(again);
                  } catch (e) {
                    setActionError(e instanceof Error ? e : new Error('Could not start it again'));
                  } finally {
                    setRetrying(false);
                  }
                }}
              >
                {creating || retrying ? 'Starting…' : 'Try again'}
              </button>
            )}
          </div>
        )}
        <ErrorLine error={actionError} />

        {task.question && (
          <div>
            <div className="mb-1 text-xs text-wait">
              <b>The server asks</b>, at {shortTime(task.question.askedAt)}
            </div>
            <AskCard key={task.question.callId} question={task.question} onAnswer={answer} />
            <p className="mt-1 text-[11px] text-muted-foreground">
              The answer goes to the server and the task carries on, whether this page stays open or not.
            </p>
          </div>
        )}

        {(task.state === 'done' && task.result) || (task.state === 'failed' && task.error) ? (
          <Card title={task.state === 'failed' ? 'Why it failed' : 'Result'}>
            <div className={cn('whitespace-pre-wrap text-sm', task.state === 'failed' && 'text-destructive')}>
              {task.state === 'failed' ? task.error : task.result}
            </div>
          </Card>
        ) : null}

        {task.outputs.length > 0 && (
          <Card title="Saved into the product">
            <ul className="m-0 list-none space-y-1 p-0">
              {task.outputs.map((o) => (
                <li key={`${o.kind}:${o.id}`} className="flex items-center gap-2 text-sm">
                  <Chip>{o.kind}</Chip>
                  {o.url ? (
                    <a href={o.url} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                      {o.title}
                    </a>
                  ) : (
                    <span>{o.title}</span>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )}

        {task.files.length > 0 && (
          <Card title="Files it made · kept on this task">
            <ul className="m-0 list-none space-y-1 p-0">
              {task.files.map((f) => (
                <li key={f.url} className="text-sm">
                  <a href={f.url} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                    {f.name}
                  </a>{' '}
                  <span className="text-xs text-muted-foreground">· {formatSize(f.size)}</span>
                </li>
              ))}
            </ul>
          </Card>
        )}

        {task.childTasks.length > 0 && (
          <section>
            <h4 className="mb-1 text-xs font-semibold text-muted-foreground">
              Smaller tasks under it · {task.children.done}/{task.children.total} done
            </h4>
            <div className="overflow-hidden rounded-md border border-border bg-card">
              {task.childTasks.map((c) => (
                <TaskLine key={c.id} task={c} kinds={kinds} onOpen={onOpenTask} answerInline onAnswered={() => void refetch()} />
              ))}
            </div>
          </section>
        )}

        {renderThread && task.threadId && <section>{renderThread(task.threadId, task)}</section>}
      </div>

      <aside className="h-fit rounded-md border border-border bg-card p-3">
        <h4 className="mb-2 text-xs font-semibold text-muted-foreground">Facts</h4>
        <dl className="m-0 grid grid-cols-[80px_1fr] gap-x-2 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Kind</dt>
          <dd className="m-0">{kt ?? '—'}</dd>
          <dt className="text-muted-foreground">Agent</dt>
          <dd className="m-0">{task.agentId ?? '—'}</dd>
          <dt className="text-muted-foreground">For</dt>
          <dd className="m-0">{task.startedBy ? startedByLabel(task.startedBy) : '—'}</dd>
          <dt className="text-muted-foreground">State</dt>
          <dd className="m-0">{taskStateWord(task)}</dd>
          <dt className="text-muted-foreground">Started</dt>
          <dd className="m-0">{shortTime(task.createdAt)}</dd>
          {task.endedAt && (
            <>
              <dt className="text-muted-foreground">Ended</dt>
              <dd className="m-0">{shortTime(task.endedAt)}</dd>
            </>
          )}
          <dt className="text-muted-foreground">Labels</dt>
          <dd className="m-0">{task.tags.length ? task.tags.join(' ') : '—'}</dd>
          <dt className="text-muted-foreground">Under</dt>
          <dd className="m-0">{task.parentTaskId ? task.parentTaskId.slice(0, 8) : 'none'}</dd>
          <dt className="text-muted-foreground">Thread</dt>
          <dd className="m-0 truncate font-mono">{task.threadId || '—'}</dd>
        </dl>
      </aside>
    </PartRoot>
  );
}
