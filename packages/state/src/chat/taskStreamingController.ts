import { Agent, DistriChatMessage } from '@distri/core';
import { ChatStore } from './chatStore';

const MAX_RECONNECTS = 3;
/** A `stream_closed` sooner than this is a failed attempt, not the server's idle limit. */
const MIN_IDLE_CLOSE_MS = 10_000;
/** Wait after a clean close before following again. */
const CLOSED_REOPEN_MS = 1000;

/**
 * Seed the fork task-tree from persisted history (render-only — never pumped
 * into the store as messages). Exported standalone since callers re-hydrate
 * both before the first connect and after every reconnect-triggered clear.
 */
export function hydrateFromHistory(store: ChatStore, initialMessages?: DistriChatMessage[]): void {
  if (!initialMessages || initialMessages.length === 0) return;
  const links = initialMessages
    .map((m) => ({
      taskId: (m as { taskId?: string }).taskId as string,
      parentTaskId: (m as { parentTaskId?: string }).parentTaskId,
    }))
    .filter((l) => Boolean(l.taskId));
  if (links.length > 0) store.getState().hydrateTaskTree(links);
}

export interface TaskStreamingStartOptions {
  agent: Agent;
  taskId: string;
  initialMessages?: DistriChatMessage[];
  onError?: (error: Error) => void;
  onTerminalChange?: (isTerminal: boolean) => void;
}

/**
 * Read-only follow of an existing task, extracted from `@distri/react`'s
 * `useTaskStreaming` hook. The observational twin of `ChatController`: drives
 * a chat-state store from `agent.resubscribe(taskId)` (A2A
 * `tasks/resubscribe`) instead of a `sendMessage` turn.
 *
 * (Re)connect is idempotent: `tasks/resubscribe` always replays the full
 * event log from position 0, so every connect first clears the store and
 * replays — guaranteeing consistent state with no doubled text deltas.
 */
export class TaskStreamingController {
  private abortController: AbortController | null = null;
  private cancelled = false;

  constructor(private readonly store: ChatStore) {}

  start(options: TaskStreamingStartOptions): void {
    // A fresh start supersedes anything in flight.
    this.stop();

    const { agent, taskId, initialMessages, onError, onTerminalChange } = options;
    const ac = new AbortController();
    this.abortController = ac;
    this.cancelled = false;
    onTerminalChange?.(false);

    const run = async () => {
      let attempt = 0;
      // Each pass replays the whole log: a pass that saw more events than any
      // before it made progress.
      let mostSeen = 0;
      while (!this.cancelled && !ac.signal.aborted) {
        // Fresh (re)connect: resubscribe replays the full log from position 0,
        // so wipe the store first and rebuild — avoids doubled text deltas.
        this.store.getState().clearAllStates();
        hydrateFromHistory(this.store, initialMessages);

        let sawTransientError = false;
        let sawTerminal = false;
        let sawClosed = false;
        let seen = 0;
        const passStartedAt = Date.now();
        try {
          const stream: AsyncGenerator<DistriChatMessage> = agent.resubscribe(taskId, { signal: ac.signal });
          for await (const evt of stream) {
            if (this.cancelled || ac.signal.aborted) break;
            if ((evt as { type?: string }).type === 'stream_closed') {
              // The server ended the stream at its idle limit; the run goes on.
              sawClosed = true;
              continue;
            }
            seen += 1;
            // A follow is observational: its tool calls are replays and never
            // run here (`isFromStream` false). A durable run's waits are
            // answered through the pending-calls list by the owning chat.
            this.store.getState().processMessage(evt, false);
            const type = (evt as { type?: string }).type;
            const evtTaskId = (evt as { taskId?: string }).taskId;
            const code = (evt as { data?: { code?: string } }).data?.code;
            if (type === 'run_error' && code === 'STREAM_ERROR') {
              sawTransientError = true;
              const msg = (evt as { data?: { message?: string } }).data?.message ?? 'Stream error';
              const e = new Error(msg);
              onError?.(e);
            } else if ((type === 'run_finished' || type === 'run_error') && evtTaskId === taskId) {
              sawTerminal = true;
            }
          }
        } catch (e) {
          sawTransientError = true;
          const err = e instanceof Error ? e : new Error(String(e));
          onError?.(err);
        }

        if (this.cancelled || ac.signal.aborted) return;
        if (!sawTerminal && sawClosed) {
          // A clean close at the server's idle limit: follow again after a
          // second. A close that showed nothing new and came sooner than an
          // idle limit could (a proxy, a short setting) counts as a failed
          // attempt, so it cannot loop.
          const progressed = seen > mostSeen;
          mostSeen = Math.max(mostSeen, seen);
          if (!progressed && Date.now() - passStartedAt < MIN_IDLE_CLOSE_MS) {
            attempt += 1;
            if (attempt > MAX_RECONNECTS) {
              onTerminalChange?.(true);
              return;
            }
          } else {
            attempt = 0;
          }
          await new Promise((r) => setTimeout(r, CLOSED_REOPEN_MS));
          continue;
        }
        if (sawTerminal || !sawTransientError) {
          // Terminal frame seen, or the server closed the stream cleanly
          // (it only closes on the task's own terminal — `until_own_terminal`).
          onTerminalChange?.(true);
          return;
        }
        // Transient error → reconnect with capped linear backoff.
        attempt += 1;
        if (attempt > MAX_RECONNECTS) {
          onTerminalChange?.(true);
          return;
        }
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    };

    void run();
  }

  stop(): void {
    this.cancelled = true;
    this.abortController?.abort();
    this.abortController = null;
  }
}
