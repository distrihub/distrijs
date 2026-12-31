import { useState } from 'react';
import type { BackgroundCard } from '@distri/core';
import { cn } from '@/lib/utils';
import { ErrorLine, buttonClass, inputClass, shortTime } from '../components/tasks/parts';
import { useBackgroundCalls, type UseBackgroundCallsOptions } from './BackgroundToolsProvider';

export interface BackgroundCallCardProps {
  card: BackgroundCard;
  /** Shown over the card (e.g. the ticket or task it is for). */
  title?: string;
  className?: string;
}

type Input = Record<string, unknown>;

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/**
 * A background call that waits on this person. A tool with its own `render`
 * draws it; otherwise an approval shows Approve / Decline and a question its
 * choices and a written answer. The answer is the tool's result
 * (`{approved}`, `{choice}` or `{text}`), sent to `/pending-calls/{id}/complete`. The first
 * answer wins: when someone else answers first the card says who.
 */
export function BackgroundCallCard({ card, title, className }: BackgroundCallCardProps) {
  const { respond, answer, toolFor } = useBackgroundCalls();
  const [writing, setWriting] = useState('');
  const [sendError, setSendError] = useState<Error | null>(null);
  const { call, status } = card;
  const tool = toolFor(call.tool);
  const input = (call.input && typeof call.input === 'object' ? call.input : {}) as Input;
  const send = (v: unknown) => {
    setSendError(null);
    respond(call.callId, v).catch((e: unknown) => setSendError(e instanceof Error ? e : new Error(String(e))));
  };
  const busy = status === 'sending';
  const error = sendError ?? card.error ?? null;

  const statusLine =
    status === 'answered' ? (
      <div className="mt-2 text-xs text-run">Answered here.</div>
    ) : status === 'closed' ? (
      <div className="mt-2 text-xs text-muted-foreground">
        {card.answeredBy ? `${card.answeredBy} answered.` : 'Answered elsewhere, or no longer waiting.'}
      </div>
    ) : null;

  if (tool?.render) {
    return (
      <div data-distri="" data-background-call={call.callId} className={cn('distri-root', className)}>
        {tool.render({
          call,
          input: call.input,
          respond: (v) => respond(call.callId, v),
          answer: (a) => answer(call.callId, a),
          status,
          answeredBy: card.answeredBy,
          error: card.error,
        })}
        {statusLine}
      </div>
    );
  }

  const isApproval = call.waitsOnPerson === 'approval';
  const heading =
    text(input.summary) ?? text(input.question) ?? text(input.text) ?? text(input.title) ?? (isApproval ? `Approve ${call.tool}?` : call.tool);
  const details = text(input.details) ?? text(input.description);
  const choices = stringList(input.choices ?? input.options);

  return (
    <div
      data-distri=""
      data-background-call={call.callId}
      data-question-kind={call.waitsOnPerson}
      className={cn('distri-root rounded-md border border-wait/40 bg-wait/5 p-3 text-sm text-foreground', className)}
    >
      {title && <div className="mb-1 text-xs text-muted-foreground">{title}</div>}
      <div className="flex items-start gap-2">
        <span className="mt-0.5 text-[11px] text-wait">◆</span>
        <div className="min-w-0 flex-1">
          <div className="font-medium">{heading}</div>
          {details && <div className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{details}</div>}
          <div className="mt-0.5 text-[11px] text-muted-foreground">
            Asked {shortTime(call.askedAt)}
            {call.deadlineAt ? ` · until ${shortTime(call.deadlineAt)}` : ''}
          </div>
        </div>
      </div>
      {statusLine ?? (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {isApproval ? (
              <>
                <button type="button" disabled={busy} className={buttonClass.primary} onClick={() => send({ approved: true })}>
                  Approve
                </button>
                <button type="button" disabled={busy} className={buttonClass.secondary} onClick={() => send({ approved: false })}>
                  Decline
                </button>
              </>
            ) : (
              choices.map((c) => (
                <button key={c} type="button" disabled={busy} className={buttonClass.secondary} onClick={() => send({ choice: c })}>
                  {c}
                </button>
              ))
            )}
          </div>
          {!isApproval && (
            <form
              className="flex gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (writing.trim()) send({ text: writing.trim() });
              }}
            >
              <input
                aria-label="Your answer"
                className={inputClass}
                value={writing}
                onChange={(e) => setWriting(e.target.value)}
                placeholder="Your answer"
              />
              <button type="submit" disabled={busy || !writing.trim()} className={buttonClass.primary}>
                Send
              </button>
            </form>
          )}
        </div>
      )}
      {error && <ErrorLine error={error} />}
    </div>
  );
}

export interface BackgroundCallsProps extends UseBackgroundCallsOptions {
  /** Shown when nothing waits (default: nothing). */
  empty?: React.ReactNode;
  className?: string;
}

/** Every background call waiting on this person (or one task's), as cards. */
export function BackgroundCalls({ empty = null, className, ...options }: BackgroundCallsProps) {
  const { cards } = useBackgroundCalls(options);
  if (cards.length === 0) return <>{empty}</>;
  return (
    <div className={cn('space-y-2', className)}>
      {cards.map((card) => (
        <BackgroundCallCard key={card.call.callId} card={card} />
      ))}
    </div>
  );
}
