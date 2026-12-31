// What an agent did between its words, as it is drawn: a call of a tool, and an agent it started inside its own work. The protocol has no
// type for either (what runs inside an agent is the product's own), so these are the pieces' own plain shapes; `describeCall` makes one
// from what any engine records of a call: the tool, its input, its result.
import { duration, toMs, type At } from './time';

export interface DiffLine {
  sign: '+' | '-' | ' ';
  text: string;
}

export interface ToolCall {
  key: string;
  at: At;
  /** The tool. */
  name: string;
  /** What it was run on, one line: a file, a command, a pattern. */
  about: string;
  state: 'running' | 'ok' | 'failed';
  /** What came back, in a few words: "12 lines", "+4 −1". */
  stat: string;
  input: string;
  output: string | null;
  /** An edit as its lines; null for a call that changes nothing. */
  diff: readonly DiffLine[] | null;
  /** When it came back. */
  endedAt?: At;
}

/** An agent another one started inside its own work. */
export interface SubAgent {
  key: string;
  at: At;
  kind: string;
  /** What it was asked. */
  about: string;
  state: 'running' | 'done' | 'failed';
  /** It runs on while the one that started it goes on. */
  background: boolean;
  took: string | null;
  call: ToolCall;
}

export interface RawCall {
  key: string;
  at: At;
  name: string;
  input: unknown;
  /** What came back; null or left out while it runs. */
  result?: { text: string; failed?: boolean; at?: At } | null;
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A tool's input in one line: its path, its command or its pattern when it has one, else its JSON. */
export function inputLine(input: unknown): string {
  const o = obj(input);
  const line =
    str(o.file_path) ??
    str(o.path) ??
    str(o.command) ??
    str(o.pattern) ??
    str(o.url) ??
    str(o.query) ??
    str(o.description) ??
    JSON.stringify(input ?? {});
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
}

/** Output, cut to its last `max` lines. */
export function tail(text: string, max = 40): string {
  const lines = text.replace(/\s+$/, '').split('\n');
  return lines.length > max ? [`… ${lines.length - max} lines before`, ...lines.slice(-max)].join('\n') : lines.join('\n');
}

const count = (text: string) => (text ? text.replace(/\n+$/, '').split('\n').length : 0);
/** The text an edit takes out and the text it puts in; null for a call that writes no file. */
function edit(call: RawCall): { old: string | null; now: string | null } | null {
  const o = obj(call.input),
    old = str(o.old_string),
    now = str(o.new_string) ?? (call.name === 'Write' ? str(o.content) : null);
  return old == null && now == null ? null : { old, now };
}

/** A call's result in a few words: an edit's lines added and taken, a read's lines, a search's matches, "failed", or "running". */
export function callStat(call: RawCall): string {
  if (call.result?.failed) return 'failed';
  const e = edit(call);
  if (e) return `+${count(e.now ?? '')} −${count(e.old ?? '')}`;
  if (!call.result) return 'running';
  const n = count(call.result.text);
  if (!n) return 'done';
  return /^(grep|glob|search)/i.test(call.name) ? `${n} ${n === 1 ? 'match' : 'matches'}` : `${n} ${n === 1 ? 'line' : 'lines'}`;
}

/** An edit as its diff: the lines taken, then the lines added; null for a call that changes no file. */
export function callDiff(call: RawCall): DiffLine[] | null {
  const e = edit(call);
  if (!e) return null;
  const side = (t: string | null, sign: '-' | '+'): DiffLine[] =>
    t
      ? t
          .replace(/\n+$/, '')
          .split('\n')
          .map((text) => ({ sign, text }))
      : [];
  const rows = [...side(e.old, '-'), ...side(e.now, '+')];
  return rows.length > 80 ? [...rows.slice(0, 80), { sign: ' ', text: `… ${rows.length - 80} more lines` }] : rows;
}

/** A call as it is drawn, from what an engine recorded of it. */
export function describeCall(call: RawCall): ToolCall {
  const command = str(obj(call.input).command);
  return {
    key: call.key,
    at: call.at,
    name: call.name,
    about: inputLine(call.input),
    state: call.result?.failed ? 'failed' : call.result ? 'ok' : 'running',
    stat: callStat(call),
    input: command != null ? `$ ${command}` : JSON.stringify(call.input ?? {}, null, 2),
    output: call.result?.text ? tail(call.result.text) : null,
    diff: callDiff(call),
    ...(call.result?.at != null ? { endedAt: call.result.at } : null),
  };
}

/** Each tool and how many times: "Read 6 · Grep 3". */
export function tally(calls: readonly ToolCall[]): string {
  const n = new Map<string, number>();
  for (const c of calls) n.set(c.name, (n.get(c.name) ?? 0) + 1);
  return [...n].map(([name, times]) => `${name} ${times}`).join(' · ');
}

/** How long a run of calls took, from its first call to the last thing back; null while one runs or where no time is said. */
export function took(calls: readonly ToolCall[]): string | null {
  if (!calls.length || calls.some((c) => c.state === 'running')) return null;
  const end = Math.max(...calls.map((c) => toMs(c.endedAt) ?? 0)),
    from = toMs(calls[0].at);
  return !end || from == null || end < from ? null : duration((end - from) / 1000);
}
