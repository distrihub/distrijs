import type { TaskKind } from '@distri/core';
import { cn } from '@/lib/utils';
import { useTaskKinds } from '../../tasks/useTasks';
import { ErrorLine, PartRoot, buttonClass } from './parts';

export interface AgentListProps {
  /** Override the kinds (default: `useTaskKinds`, already filtered for the caller). */
  kinds?: TaskKind[];
  /** A Start button per kind. */
  onStartKind?: (kind: TaskKind) => void;
  className?: string;
}

/**
 * The Agents a person may start: each with the kinds it runs and who may
 * start them. Built from the task kinds, so a person sees only what the
 * server lets them start.
 */
export function AgentList({ kinds: kindsProp, onStartKind, className }: AgentListProps) {
  const { kinds: loaded, loading, error, refetch } = useTaskKinds({ enabled: !kindsProp });
  const kinds = kindsProp ?? loaded;
  const byAgent = new Map<string, TaskKind[]>();
  for (const k of kinds) {
    const list = byAgent.get(k.agentId) ?? [];
    list.push(k);
    byAgent.set(k.agentId, list);
  }

  return (
    <PartRoot className={cn('flex flex-col gap-2', className)} label="Agents">
      <ErrorLine error={error} onRetry={() => void refetch()} />
      <div className="overflow-hidden rounded-md border border-border bg-card">
        <div className="hidden grid-cols-[1.1fr_1.6fr_1fr] gap-2 border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground sm:grid">
          <div>Agent</div>
          <div>Kinds it runs</div>
          <div>Who may start it</div>
        </div>
        {loading && kinds.length === 0 && <div className="p-3 text-xs text-muted-foreground">Loading…</div>}
        {!loading && kinds.length === 0 && <div className="p-3 text-xs text-muted-foreground">No agents you may start.</div>}
        {[...byAgent.entries()].map(([agent, ks]) => (
          <div key={agent} data-agent={agent} className="grid grid-cols-1 gap-1 border-b border-border px-3 py-2 last:border-b-0 sm:grid-cols-[1.1fr_1.6fr_1fr] sm:gap-2">
            <div className="font-medium">{agent || '—'}</div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              {ks.map((k) =>
                onStartKind ? (
                  <button key={k.kind} type="button" className={buttonClass.secondary} onClick={() => onStartKind(k)} title={k.description}>
                    {k.title}
                  </button>
                ) : (
                  <span key={k.kind} title={k.description}>
                    {k.title}
                  </span>
                ),
              )}
            </div>
            <div className="text-xs text-muted-foreground">
              {[...new Set(ks.flatMap((k) => k.access))].join(', ') || 'everyone'}
            </div>
          </div>
        ))}
      </div>
    </PartRoot>
  );
}
