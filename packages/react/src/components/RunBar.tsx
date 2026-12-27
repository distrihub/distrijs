import React from 'react';
import { Square, Zap, X } from 'lucide-react';
import type { TurnCapabilities, TurnState } from '@distri/core';
import type { QueuedMessage } from '@distri/state';
import { cn } from '../lib/utils';

export interface RunBarProps {
  turnState: TurnState;
  queuedMessages?: QueuedMessage[];
  capabilities?: TurnCapabilities;
  onInterrupt?: () => void;
  onSendQueuedNow?: (item: QueuedMessage) => void;
  onRemoveQueued?: (id: string) => void;
  className?: string;
}

/**
 * Calm run-status and queued-messages strip rendered above the chat composer while
 * an agent turn is working, interrupting, or holding queued follow-up messages.
 */
export const RunBar: React.FC<RunBarProps> = ({
  turnState,
  queuedMessages = [],
  capabilities,
  onInterrupt,
  onSendQueuedNow,
  onRemoveQueued,
  className,
}) => {
  const isWorking = turnState === 'working';
  const isInterrupting = turnState === 'interrupting';
  const hasQueue = queuedMessages.length > 0;

  if (!isWorking && !isInterrupting && !hasQueue) {
    return null;
  }

  const canInterrupt = capabilities?.interrupt !== false && Boolean(onInterrupt);
  const canSendNow = capabilities?.sendNow !== false && Boolean(onSendQueuedNow);

  return (
    <div
      className={cn(
        'flex flex-col gap-1.5 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs',
        className,
      )}
      data-testid="distri-run-bar"
    >
      {(isWorking || isInterrupting) && (
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={cn(
                'h-2 w-2 rounded-full shrink-0',
                isInterrupting ? 'bg-amber-500 animate-pulse' : 'bg-emerald-500 animate-pulse',
              )}
            />
            <span className="font-medium text-foreground/85 truncate">
              {isInterrupting ? 'Interrupting…' : 'Working…'}
            </span>
            {hasQueue && (
              <span className="text-muted-foreground">
                · {queuedMessages.length} queued
              </span>
            )}
          </div>
          {canInterrupt && (
            <button
              type="button"
              onClick={onInterrupt}
              disabled={isInterrupting}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                isInterrupting
                  ? 'border-border bg-muted text-muted-foreground cursor-not-allowed'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300',
              )}
              data-testid="distri-interrupt-button"
            >
              <Square className="h-3 w-3 fill-current" />
              {isInterrupting ? 'Interrupting…' : 'Interrupt'}
            </button>
          )}
        </div>
      )}

      {hasQueue && (
        <div className="flex flex-col gap-1" data-testid="distri-queued-messages">
          {queuedMessages.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 px-2.5 py-1.5"
            >
              <span className="truncate text-foreground/85" title={item.displayText}>
                <span className="mr-1.5 text-muted-foreground">Queued:</span>
                {item.displayText}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                {canSendNow && (
                  <button
                    type="button"
                    onClick={() => onSendQueuedNow?.(item)}
                    disabled={isInterrupting}
                    className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 disabled:opacity-50 transition-colors"
                    title="Interrupt current turn and send now"
                    data-testid={`distri-send-queued-now-${item.id}`}
                  >
                    <Zap className="h-3 w-3" />
                    Send now
                  </button>
                )}
                {onRemoveQueued && (
                  <button
                    type="button"
                    onClick={() => onRemoveQueued(item.id)}
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                    title="Remove from queue"
                    aria-label="Remove queued message"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
