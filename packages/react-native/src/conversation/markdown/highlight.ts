// Colour for code a conversation shows, with no library: a small line-by-line tokenizer for what agents print
// (YAML, JSON, TOML, shell, diffs), and a sniffer that finds YAML or JSON in text nobody fenced. Pure data,
// so it works the same on the phone and the web, and is easy to test.

export type Kind = 'plain' | 'key' | 'string' | 'number' | 'literal' | 'comment' | 'punct' | 'var' | 'flag' | 'add' | 'del' | 'head';
export interface Tok {
  text: string;
  kind: Kind;
}

const ALIAS: Record<string, string> = {
  yml: 'yaml',
  jsonc: 'json',
  json5: 'json',
  ini: 'toml',
  sh: 'sh',
  bash: 'sh',
  zsh: 'sh',
  shell: 'sh',
  console: 'sh',
  patch: 'diff',
};
export const langOf = (lang: string): string => {
  const l = lang.trim().toLowerCase();
  return ALIAS[l] ?? l;
};

const LITERAL = /^(true|false|null|~|yes|no|on|off)$/i;
const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/** A YAML/TOML scalar after its key: a quoted string, a number, a literal, or plain words (with a trailing comment). */
function value(v: string): Tok[] {
  if (!v) return [];
  const lead = /^\s*/.exec(v)![0];
  let rest = v.slice(lead.length);
  let comment = '';
  const quoted = /^("(?:[^"\\]|\\.)*"|'[^']*')/.exec(rest);
  if (quoted) {
    const after = rest.slice(quoted[0].length);
    return [...(lead ? [{ text: lead, kind: 'plain' as Kind }] : []), { text: quoted[0], kind: 'string' }, ...value(after)];
  }
  const hash = rest.search(/\s#/);
  if (hash >= 0) {
    comment = rest.slice(hash);
    rest = rest.slice(0, hash);
  }
  const body = rest.trimEnd();
  const gap = rest.slice(body.length);
  const kind: Kind = NUMBER.test(body) ? 'number' : LITERAL.test(body) ? 'literal' : /^[[{]/.test(body) ? 'punct' : 'plain';
  const out: Tok[] = [];
  if (lead) out.push({ text: lead, kind: 'plain' });
  if (body) out.push({ text: body, kind: kind === 'punct' ? 'plain' : kind });
  if (gap || comment) out.push({ text: gap + comment.slice(0, comment.length), kind: 'comment' });
  return out;
}

function yamlLine(line: string): Tok[] {
  if (/^\s*#/.test(line)) return [{ text: line, kind: 'comment' }];
  if (/^\s*---\s*$/.test(line)) return [{ text: line, kind: 'punct' }];
  const section = /^(\s*)(\[\[?[^\]]+\]\]?)(\s*)$/.exec(line);
  if (section)
    return [
      { text: section[1], kind: 'plain' },
      { text: section[2], kind: 'head' },
    ];
  const kv = /^(\s*)((?:-\s+)*)("[^"]+"|'[^']+'|[A-Za-z_][\w.\-/ ]*?)(\s*)(:|=)(\s.*|$)/.exec(line);
  if (kv && !/^[A-Za-z]+:\/\//.test(line.trim())) {
    return [
      { text: kv[1], kind: 'plain' },
      ...(kv[2] ? [{ text: kv[2], kind: 'punct' as Kind }] : []),
      { text: kv[3], kind: 'key' },
      { text: kv[4] + kv[5], kind: 'punct' },
      ...value(kv[6]),
    ];
  }
  const dash = /^(\s*)(-\s+)(.*)$/.exec(line);
  if (dash) return [{ text: dash[1], kind: 'plain' }, { text: dash[2], kind: 'punct' }, ...value(dash[3])];
  return [{ text: line, kind: 'plain' }];
}

const JSON_TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],])/g;
function jsonLine(line: string): Tok[] {
  const out: Tok[] = [];
  let at = 0;
  for (const m of line.matchAll(JSON_TOKEN)) {
    const i = m.index ?? 0;
    if (i > at) out.push({ text: line.slice(at, i), kind: 'plain' });
    if (m[1] !== undefined) {
      if (m[2]) {
        out.push({ text: m[1], kind: 'key' }, { text: m[2], kind: 'punct' });
      } else out.push({ text: m[1], kind: 'string' });
    } else if (m[3] !== undefined) out.push({ text: m[3], kind: 'number' });
    else if (m[4] !== undefined) out.push({ text: m[4], kind: 'literal' });
    else out.push({ text: m[5], kind: 'punct' });
    at = i + m[0].length;
  }
  if (at < line.length) out.push({ text: line.slice(at), kind: 'plain' });
  return out;
}

const SH_TOKEN = /(#.*$)|("(?:[^"\\]|\\.)*"|'[^']*')|(\$\{[^}]*\}|\$[A-Za-z_]\w*)|((?:^|\s)--?[A-Za-z][\w-]*)/g;
function shLine(line: string): Tok[] {
  const out: Tok[] = [];
  let at = 0;
  for (const m of line.matchAll(SH_TOKEN)) {
    let i = m.index ?? 0;
    // A `#` inside a word (a URL fragment, `foo#1`) is not a comment.
    if (m[1] && i > 0 && !/\s/.test(line[i - 1])) continue;
    if (m[4] && /^\s/.test(m[4])) i += 1;
    if (i > at) out.push({ text: line.slice(at, i), kind: 'plain' });
    const text = m[4] ? m[4].trimStart() : m[0];
    out.push({ text, kind: m[1] ? 'comment' : m[2] ? 'string' : m[3] ? 'var' : 'flag' });
    at = i + text.length;
  }
  if (at < line.length) out.push({ text: line.slice(at), kind: 'plain' });
  return out;
}

function diffLine(line: string): Tok[] {
  if (/^(\+\+\+|---|@@|diff |index )/.test(line)) return [{ text: line, kind: 'head' }];
  if (line.startsWith('+')) return [{ text: line, kind: 'add' }];
  if (line.startsWith('-')) return [{ text: line, kind: 'del' }];
  return [{ text: line, kind: 'plain' }];
}

/** The tokens of `text` per line, for `lang` (any alias; unknown languages stay plain). */
export function highlight(text: string, lang: string): Tok[][] {
  const l = langOf(lang);
  const line = l === 'yaml' || l === 'toml' ? yamlLine : l === 'json' ? jsonLine : l === 'sh' ? shLine : l === 'diff' ? diffLine : null;
  return text.split('\n').map((s) => (line ? line(s) : [{ text: s, kind: 'plain' as Kind }]));
}

const KEY_LINE = /^\s*[A-Za-z_][\w.\-/]*:(\s+.*)?$/;
const FRAMEWORK = /^\s*(#{1,6}\s|>|\||```|\*\*)/;

/** Whether these lines (one block, no blank line) are YAML nobody fenced: several `key: value` lines, every
 *  other line a list item, an indented line or a comment, short values, and some structure (three keys, a
 *  nested block, a list, or a key with no value). Prose with a "Label: words" line or two stays prose. */
export function looksYaml(lines: string[]): boolean {
  if (lines.length < 2 || lines.some((l) => FRAMEWORK.test(l))) return false;
  const keys = lines.filter((l) => KEY_LINE.test(l) && !/^\s*-\s/.test(l));
  if (keys.length < 2) return false;
  const fits = lines.every((l) => KEY_LINE.test(l) || /^\s*-(\s|$)/.test(l) || /^\s+\S/.test(l) || /^\s*#/.test(l));
  if (!fits) return false;
  const long = keys.some((l) => {
    const v = l.slice(l.indexOf(':') + 1).trim();
    return v.length > 80 && !/^["']/.test(v);
  });
  if (long) return false;
  const structure = keys.length >= 3 || lines.some((l) => /^\s+\S/.test(l) || /^\s*-(\s|$)/.test(l)) || keys.some((l) => /:\s*$/.test(l));
  return structure;
}

/** The JSON in `text` if all of it is one object or array, else null. */
export function parseJson(text: string): unknown | null {
  const t = text.trim();
  if (!/^[{[]/.test(t) || !/[}\]]$/.test(t)) return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** What a block of output is, if it is structured: JSON (pretty-printed) or YAML. */
export function sniff(text: string): { lang: 'json' | 'yaml'; text: string } | null {
  const j = parseJson(text);
  if (j !== null) return { lang: 'json', text: JSON.stringify(j, null, 2) };
  const lines = text.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
  return looksYaml(lines) ? { lang: 'yaml', text: lines.join('\n') } : null;
}

/** Fence the YAML and JSON that agents print without a fence, so they read as code: block by block,
 *  never inside a fence that is already there. */
export function fenceStructured(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let chunk: string[] = [];
  let fenced = false;
  const flush = () => {
    if (!chunk.length) return;
    const s = sniff(chunk.join('\n'));
    if (s && (s.lang === 'yaml' || chunk.length > 1 || chunk[0].length > 60)) out.push('```' + s.lang, ...chunk, '```');
    else out.push(...chunk);
    chunk = [];
  };
  for (const l of lines) {
    if (/^\s*```/.test(l)) {
      if (!fenced) flush();
      fenced = !fenced;
      out.push(l);
      continue;
    }
    if (fenced) {
      out.push(l);
      continue;
    }
    if (!l.trim()) {
      flush();
      out.push(l);
      continue;
    }
    chunk.push(l);
  }
  flush();
  return out.join('\n');
}

/** A URL in plain text, up to where the sentence around it takes over. */
export const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
export function trimUrl(u: string): string {
  let s = u;
  for (;;) {
    const t = s.replace(/[.,;:!?'"\]]+$/, '');
    if (t.endsWith(')') && (t.match(/\)/g)?.length ?? 0) > (t.match(/\(/g)?.length ?? 0)) {
      s = t.slice(0, -1);
      continue;
    }
    if (t === s) return s;
    s = t;
  }
}
/** Text split into plain pieces and links. */
export function linkify(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  let at = 0;
  for (const m of text.matchAll(URL_RE)) {
    const i = m.index ?? 0;
    const url = trimUrl(m[0]);
    if (i > at) out.push({ text: text.slice(at, i) });
    out.push({ text: url, href: url });
    at = i + url.length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
