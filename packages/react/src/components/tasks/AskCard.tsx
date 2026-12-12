import { useState } from 'react';
import { ToolCallClosedError, type Question, type QuestionAnswer } from '@distri/core';
import { cn } from '@/lib/utils';
import { useTaskApi } from '../../tasks/TaskApiContext';
import { ErrorLine, buttonClass, inputClass, shortTime } from './parts';

export interface AskCardProps {
  question: Question;
  /** Answers through this; default: `answerQuestion` of the task API in scope. */
  onAnswer?: (callId: string, answer: QuestionAnswer) => Promise<void>;
  /** Called after the server took the answer. */
  onAnswered?: (callId: string, answer: QuestionAnswer) => void;
  /** The task's title, shown over the question (lists of questions). */
  taskTitle?: string;
  /** Opens the task (the title becomes a link). */
  onOpenTask?: (taskId: string) => void;
  /** Mark one choice as recommended. */
  recommended?: string;
  className?: string;
}

function answerWords(a: QuestionAnswer): string {
  if ('approved' in a) return a.approved ? 'Approved' : 'Declined';
  if ('choice' in a) return a.choice;
  return a.text;
}

/**
 * A question the server asked, answered in place: choices as buttons and an
 * optional written answer (`ask_user`), or Approve / Decline (`approval`).
 * The answer goes to the server; the task carries on whether this page
 * stays open or not.
 */
export function AskCard({ question, onAnswer, onAnswered, taskTitle, onOpenTask, recommended, className }: AskCardProps) {
  const api = useTaskApi();
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [answered, setAnswered] = useState<QuestionAnswer | null>(null);
  const [closed, setClosed] = useState(false);

  const send = async (a: QuestionAnswer) => {
    setSending(true);
    setError(null);
    try {
      if (onAnswer) await onAnswer(question.callId, a);
      else if (api) await api.answerQuestion(question.callId, a);
      else throw new Error('Distri client not ready');
      setAnswered(a);
      onAnswered?.(question.callId, a);
    } catch (e) {
      if (e instanceof ToolCallClosedError) {
        // Someone answered it first (another screen, a member for her).
        setClosed(true);
        onAnswered?.(question.callId, a);
        return;
      }
      setError(e instanceof Error ? e : new Error('Could not send the answer'));
    } finally {
      setSending(false);
    }
  };

  const isApproval = question.kind === 'approval';
  const allowText = !isApproval && question.allowText !== false;
  const choices = question.choices ?? [];

  return (
    <div
      data-distri=""
      data-question-kind={question.kind}
      className={cn('distri-root rounded-md border border-wait/40 bg-wait/5 p-3 text-sm text-foreground', className)}
    >
      {taskTitle && (
        <div className="mb-1 text-xs text-muted-foreground">
          {onOpenTask ? (
            <button type="button" className="hover:underline" onClick={() => onOpenTask(question.taskId)}>
              {taskTitle}
            </button>
          ) : (
            taskTitle
          )}
        </div>
      )}
      <div className="flex items-start gap-2">
        <span className="mt-0.5 text-[11px] text-wait">◆</span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{isApproval ? question.summary ?? 'Approve?' : question.question}</div>
          {isApproval && question.details && (
            <div className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{question.details}</div>
          )}
          <div className="mt-0.5 text-[11px] text-muted-foreground">Asked {shortTime(question.askedAt)}</div>
        </div>
      </div>

      {answered ? (
        <div className="mt-2 text-xs text-run">Answered: {answerWords(answered)}</div>
      ) : closed ? (
        <div className="mt-2 text-xs text-muted-foreground">Already answered elsewhere.</div>
      ) : (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {isApproval ? (
              <>
                <button type="button" disabled={sending} className={buttonClass.primary} onClick={() => send({ approved: true })}>
                  Approve
                </button>
                <button type="button" disabled={sending} className={buttonClass.secondary} onClick={() => send({ approved: false })}>
                  Decline
                </button>
              </>
            ) : (
              <>
                {choices.map((c) => (
                  <button
                    key={c}
                    type="button"
                    disabled={sending}
                    className={cn(buttonClass.secondary, c === recommended && 'border-primary')}
                    onClick={() => send({ choice: c })}
                  >
                    {c}
                    {c === recommended && <span className="text-[11px] text-muted-foreground"> · recommended</span>}
                  </button>
                ))}
                {allowText && !writing && (
                  <button type="button" disabled={sending} className={buttonClass.ghost} onClick={() => setWriting(true)}>
                    Write an answer…
                  </button>
                )}
              </>
            )}
          </div>
          {allowText && (writing || choices.length === 0) && (
            <form
              className="flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim()) void send({ text: text.trim() });
              }}
            >
              <input
                aria-label="Your answer"
                autoFocus={writing}
                className={inputClass}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Your answer"
              />
              <button type="submit" disabled={sending || !text.trim()} className={buttonClass.primary}>
                Send
              </button>
            </form>
          )}
          <ErrorLine error={error} />
        </div>
      )}
    </div>
  );
}
