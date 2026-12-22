// One way to say a time in a conversation. Everything takes what the protocol sends (RFC 3339) and what an app may hold (unix seconds,
// milliseconds), and says it in the reader's time.

/** A time: an RFC 3339 string, unix seconds, or milliseconds (a number from 1e12 on). */
export type At = string | number;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Milliseconds; null for nothing, or for a time that does not parse. */
export function toMs(at: At | null | undefined): number | null {
  if (at == null || at === '') return null;
  const ms = typeof at === 'number' ? (at < 1e12 ? at * 1000 : at) : Date.parse(at);
  return Number.isFinite(ms) ? ms : null;
}

const two = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${two(d.getHours())}:${two(d.getMinutes())}`;
const dayStart = (d: Date, off = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + off).getTime();
const date = (d: Date, now: number) =>
  `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === new Date(now).getFullYear() ? '' : ` ${d.getFullYear()}`}`;

/** The time a conversation stamps its turns with: "09:21" today, "Thu 09:21" this week, "12 Oct 09:21" older, "12 Oct 2025 09:21" in
 *  another year; '' for nothing. */
export function clock(at: At | null | undefined, now: number = Date.now()): string {
  const t = toMs(at);
  if (t == null) return '';
  const d = new Date(t),
    n = new Date(now);
  if (t >= dayStart(n) && t < dayStart(n, 1)) return hm(d);
  if (t >= dayStart(n, -6) && t < dayStart(n)) return `${DAYS[d.getDay()]} ${hm(d)}`;
  return `${date(d, now)} ${hm(d)}`;
}

/** The full time, for a hover: "Thu 31 Oct 2026, 22:30:15". */
export function exact(at: At | null | undefined): string {
  const t = toMs(at);
  if (t == null) return '';
  const d = new Date(t);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${hm(d)}:${two(d.getSeconds())}`;
}

/** A day as a line between two days says it: which of the last two it is, else "Thu 12 Oct". */
export function day(at: At, words: { today: string; yesterday: string }, now: number = Date.now()): string {
  const t = toMs(at);
  if (t == null) return '';
  const d = new Date(t),
    n = new Date(now);
  if (t >= dayStart(n)) return words.today;
  if (t >= dayStart(n, -1)) return words.yesterday;
  return `${DAYS[d.getDay()]} ${date(d, now)}`;
}

/** Whether two times are on one day of the reader's. */
export function sameDay(a: At, b: At): boolean {
  const x = toMs(a),
    y = toMs(b);
  return x != null && y != null && dayStart(new Date(x)) === dayStart(new Date(y));
}

/** How long something has run or took: "48s", "2m 14s", "1h 02m". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return s < 60
    ? `${s}s`
    : s < 3600
      ? `${Math.floor(s / 60)}m ${two(s % 60)}s`
      : `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}
