import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { useQuestions, useTasks } from '../../tasks/useTasks';
import { AskCard } from './AskCard';
import { ErrorLine, PartRoot } from './parts';

export interface QuestionListProps {
  /** Opens a question's task (its title becomes a link). */
  onOpenTask?: (taskId: string) => void;
  emptyText?: ReactNode;
  className?: string;
}

/** The open questions across a person's tasks, answered in place, live. */
export function QuestionList({ onOpenTask, emptyText = 'Nothing is waiting on you.', className }: QuestionListProps) {
  const { questions, loading, error, refetch, answer } = useQuestions();
  // Titles of the waiting tasks (smaller tasks included).
  const { tasks } = useTasks({ rootsOnly: false, state: 'needs_input' }, { enabled: questions.length > 0 });
  const title = (taskId: string) => tasks.find((t) => t.id === taskId)?.title;

  return (
    <PartRoot className={cn('flex flex-col gap-2', className)} label="Questions">
      <ErrorLine error={error} onRetry={() => void refetch()} />
      {loading && questions.length === 0 ? (
        <div className="text-xs text-muted-foreground">Loading…</div>
      ) : questions.length === 0 ? (
        <div className="text-xs text-muted-foreground">{emptyText}</div>
      ) : (
        questions.map((q) => (
          <AskCard key={q.callId} question={q} onAnswer={answer} taskTitle={title(q.taskId) ?? 'A task'} onOpenTask={onOpenTask} />
        ))
      )}
    </PartRoot>
  );
}
