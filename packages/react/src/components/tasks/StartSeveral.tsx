import { useEffect, useState } from 'react';
import type { NewTask, TaskInputProperty, TaskKind, TaskRow } from '@distri/core';
import { uuidv4 } from '@distri/core';
import { cn } from '@/lib/utils';
import { useCreateTasks, useTaskKinds } from '../../tasks/useTasks';
import { Chip, ErrorLine, PartRoot, buttonClass, inputClass } from './parts';

/** One line of the sheet: a kind, its form values and its labels. */
export interface StartLine {
  kind: string;
  inputs: Record<string, unknown>;
  tags: string[];
}

export interface StartSeveralProps {
  /** Override the kinds (default: `useTaskKinds`, already filtered by the server). */
  kinds?: TaskKind[];
  /** Lines to start with (default: one empty line of the first kind). */
  initialLines?: StartLine[];
  /** Labels every line starts with (e.g. the class and subject of the page). */
  defaultTags?: string[];
  /** Called with the started tasks. */
  onStarted?: (tasks: TaskRow[]) => void;
  /** Who the tasks are for, shown over the sheet. */
  forLabel?: string;
  /** Hide the kind cards (the lines still pick a kind). */
  hideKindCards?: boolean;
  className?: string;
}

type KeyedLine = StartLine & { key: string };
let lineSeq = 0;
/** A line's key is also its `clientRef`: the same on a retry of that line, new for a new line. */
const keyed = (l: StartLine): KeyedLine => ({ ...l, key: `${uuidv4()}-${++lineSeq}` });

const PROMPT: Record<string, TaskInputProperty> = {
  prompt: { type: 'string', title: 'What should it do?', format: 'textarea' },
};

function fieldsOf(kind: TaskKind | undefined): [string, TaskInputProperty][] {
  const props = kind?.inputs?.properties;
  return Object.entries(props && Object.keys(props).length ? props : PROMPT);
}

function requiredOf(kind: TaskKind | undefined): string[] {
  return kind?.inputs?.properties && Object.keys(kind.inputs.properties).length ? kind.inputs.required ?? [] : ['prompt'];
}

function defaultsOf(kind: TaskKind | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, p] of fieldsOf(kind)) if (p.default !== undefined) out[k] = p.default;
  return out;
}

/** The labels a person types: "class:1A, subject:english". */
function parseTags(text: string): string[] {
  return [...new Set(text.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean))];
}

/** Which required fields of a line are empty. */
export function missingFields(line: StartLine, kind: TaskKind | undefined): string[] {
  return requiredOf(kind).filter((k) => {
    const v = line.inputs[k];
    return v === undefined || v === null || (typeof v === 'string' && !v.trim());
  });
}

/**
 * Start several at once: pick a kind, fill its short form, add another
 * line; one Start makes them all, or none if a line is wrong. Each becomes
 * a task with its labels.
 */
export function StartSeveral({
  kinds: kindsProp,
  initialLines,
  defaultTags = [],
  onStarted,
  forLabel,
  hideKindCards,
  className,
}: StartSeveralProps) {
  const { kinds: loaded, loading, error: kindsError } = useTaskKinds({ enabled: !kindsProp });
  const kinds = kindsProp ?? loaded;
  const { createTasks, creating, error } = useCreateTasks();
  const [lines, setLinesRaw] = useState<KeyedLine[]>(() => (initialLines ?? []).map(keyed));
  const setLines = (f: KeyedLine[] | ((ls: KeyedLine[]) => KeyedLine[])) => setLinesRaw(f);
  const [tried, setTried] = useState(false);
  const [started, setStarted] = useState<TaskRow[] | null>(null);

  // One empty line once the kinds are known.
  useEffect(() => {
    if (lines.length === 0 && kinds.length > 0 && !initialLines) {
      setLines([keyed({ kind: kinds[0].kind, inputs: defaultsOf(kinds[0]), tags: defaultTags })]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kinds]);

  const kindOf = (k: string) => kinds.find((x) => x.kind === k);
  const setLine = (i: number, patch: Partial<StartLine>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const addLine = (kind?: string) => {
    const k = kind ?? lines[lines.length - 1]?.kind ?? kinds[0]?.kind ?? '';
    const last = lines[lines.length - 1];
    setLines((ls) => [...ls, keyed({ kind: k, inputs: defaultsOf(kindOf(k)), tags: last?.tags ?? defaultTags })]);
  };

  const problems = lines.map((l) => missingFields(l, kindOf(l.kind)));
  const valid = lines.length > 0 && problems.every((p) => p.length === 0);

  const start = async () => {
    setTried(true);
    if (!valid) return;
    const batch: NewTask[] = lines.map((l) => ({
      kind: l.kind,
      inputs: l.inputs,
      tags: l.tags,
      clientRef: l.key,
    }));
    try {
      const rows = await createTasks(batch);
      setStarted(rows);
      setTried(false);
      onStarted?.(rows);
    } catch {
      // shown from the hook's error
    }
  };

  if (started) {
    return (
      <PartRoot className={cn('flex flex-col gap-2', className)} label="Start several">
        <div className="rounded-md border border-border bg-card p-3 text-sm">
          Started {started.length} {started.length === 1 ? 'task' : 'tasks'}.
        </div>
        <button
          type="button"
          className={cn(buttonClass.secondary, 'self-start')}
          onClick={() => {
            setStarted(null);
            setLines(kinds[0] ? [keyed({ kind: kinds[0].kind, inputs: defaultsOf(kinds[0]), tags: defaultTags })] : []);
          }}
        >
          Start more
        </button>
      </PartRoot>
    );
  }

  return (
    <PartRoot className={cn('flex flex-col gap-3', className)} label="Start several">
      {forLabel && <p className="m-0 text-xs text-muted-foreground">For: {forLabel}</p>}
      <ErrorLine error={kindsError} />
      {loading && !kindsProp && kinds.length === 0 && <div className="text-xs text-muted-foreground">Loading kinds…</div>}
      {!loading && kinds.length === 0 && !kindsError && (
        <div className="text-xs text-muted-foreground">There is nothing you may start here.</div>
      )}

      {!hideKindCards && kinds.length > 0 && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {kinds.map((k) => (
            <button
              key={k.kind}
              type="button"
              onClick={() => addLine(k.kind)}
              className="rounded-md border border-border bg-card p-3 text-left hover:bg-muted"
            >
              <b className="block text-sm font-medium text-foreground">{k.title}</b>
              {k.description && <small className="block text-xs leading-snug text-muted-foreground">{k.description}</small>}
              <span className="mt-1 block text-[11px] text-muted-foreground">
                {k.agentId}
                {k.access.length > 0 && ` · ${k.access.join(', ')}`}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {lines.map((line, i) => {
          const kind = kindOf(line.kind);
          const missing = tried ? problems[i] : [];
          return (
            <div key={line.key} data-line={i + 1} className="grid grid-cols-1 gap-2 rounded-md border border-border bg-card p-2 sm:grid-cols-[150px_1fr_200px_24px] sm:items-start">
              <select
                aria-label={`Kind of line ${i + 1}`}
                className={inputClass}
                value={line.kind}
                onChange={(e) => setLine(i, { kind: e.target.value, inputs: defaultsOf(kindOf(e.target.value)) })}
              >
                {kinds.map((k) => (
                  <option key={k.kind} value={k.kind}>
                    {k.title}
                  </option>
                ))}
              </select>
              <div className="flex flex-col gap-1.5">
                {fieldsOf(kind).map(([name, p]) => (
                  <Field
                    key={name}
                    name={name}
                    prop={p}
                    line={i + 1}
                    value={line.inputs[name]}
                    invalid={missing.includes(name)}
                    onChange={(v) => setLine(i, { inputs: { ...line.inputs, [name]: v } })}
                  />
                ))}
              </div>
              <div className="flex flex-col gap-1">
                <input
                  aria-label={`Labels of line ${i + 1}`}
                  className={inputClass}
                  placeholder="class:1A subject:english"
                  defaultValue={line.tags.join(' ')}
                  onBlur={(e) => setLine(i, { tags: parseTags(e.target.value) })}
                />
                <div className="flex flex-wrap gap-1">
                  {line.tags.map((t) => (
                    <Chip key={t}>{t}</Chip>
                  ))}
                </div>
              </div>
              <button
                type="button"
                aria-label={`Remove line ${i + 1}`}
                className={buttonClass.ghost}
                onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}
              >
                ×
              </button>
            </div>
          );
        })}
        {kinds.length > 0 && (
          <button type="button" onClick={() => addLine()} className={cn(buttonClass.ghost, 'self-start')}>
            + another
          </button>
        )}
      </div>

      {tried && !valid && lines.length > 0 && (
        <div role="alert" className="text-xs text-destructive">
          Fill in the marked fields; nothing starts until every line is right.
        </div>
      )}
      <ErrorLine error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={buttonClass.primary} disabled={creating || lines.length === 0} onClick={() => void start()}>
          {creating ? 'Starting…' : `Start ${lines.length} ${lines.length === 1 ? 'task' : 'tasks'}`}
        </button>
        <span className="text-xs text-muted-foreground">All are checked first; none starts if one is wrong.</span>
      </div>
    </PartRoot>
  );
}

function Field({
  name,
  prop,
  line,
  value,
  invalid,
  onChange,
}: {
  name: string;
  prop: TaskInputProperty;
  line: number;
  value: unknown;
  invalid: boolean;
  onChange: (v: unknown) => void;
}) {
  const label = prop.title ?? name;
  const cls = cn(inputClass, invalid && 'border-destructive');
  const aria = { 'aria-label': `${label} (line ${line})`, 'aria-invalid': invalid || undefined };
  if (prop.enum) {
    return (
      <select {...aria} className={cls} value={value == null ? '' : String(value)} onChange={(e) => onChange(e.target.value)}>
        <option value="">{label}…</option>
        {prop.enum.map((o) => (
          <option key={String(o)} value={String(o)}>
            {String(o)}
          </option>
        ))}
      </select>
    );
  }
  if (prop.type === 'boolean') {
    return (
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} /> {label}
      </label>
    );
  }
  if (prop.type === 'number' || prop.type === 'integer') {
    return (
      <input
        {...aria}
        type="number"
        className={cls}
        placeholder={label}
        value={value == null ? '' : String(value)}
        onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      />
    );
  }
  if (prop.format === 'textarea') {
    return (
      <textarea {...aria} rows={2} className={cls} placeholder={prop.description ?? label} value={(value as string) ?? ''} onChange={(e) => onChange(e.target.value)} />
    );
  }
  return <input {...aria} className={cls} placeholder={prop.description ?? label} value={(value as string) ?? ''} onChange={(e) => onChange(e.target.value)} />;
}
