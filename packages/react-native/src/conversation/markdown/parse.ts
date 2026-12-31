// A small, safe Markdown reader for what people and agents write. It makes blocks and inline pieces as data; nothing is turned into
// HTML, so a message cannot inject markup. Links keep only http(s), mailto, #anchors and relative paths.

import { fenceStructured, trimUrl } from './highlight';

export type Inline =
  | { t: 'text'; text: string }
  | { t: 'code'; text: string }
  | { t: 'bold'; children: Inline[] }
  | { t: 'italic'; children: Inline[] }
  | { t: 'link'; text: string; href: string }
  | { t: 'image'; alt: string; src: string }
  | { t: 'strike'; children: Inline[] };

export type MdBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'para'; text: string }
  | { kind: 'item'; text: string; depth: number; n?: string; done?: boolean }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; text: string; lang: string }
  /** `align`: only when the separator row names one (`:--`, `:-:`, `--:`), a column's alignment. */
  | { kind: 'table'; head: string[]; rows: string[][]; align?: Align[] }
  | { kind: 'rule' };

export type Align = 'left' | 'center' | 'right' | null;

// A cell may hold a pipe written `\|`.
const cells = (line: string) => {
  const t = line.trim().replace(/^\|/, '');
  const out: string[] = [];
  let cur = '';
  for (let k = 0; k < t.length; k++) {
    if (t[k] === '\\' && t[k + 1] === '|') {
      cur += '|';
      k++;
    } else if (t[k] === '|') {
      out.push(cur.trim());
      cur = '';
    } else cur += t[k];
  }
  if (cur.trim() || !t.endsWith('|')) out.push(cur.trim());
  return out;
};
const alignOf = (c: string): Align => (/^:-+:$/.test(c) ? 'center' : /^-+:$/.test(c) ? 'right' : /^:-+$/.test(c) ? 'left' : null);
const isTableSep = (line: string) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.includes('-') && line.includes('|');

/** Markdown as blocks: headings, paragraphs, bullet and numbered lists, `- [ ]` / `- [x]` issue
 *  items, block quotes, fenced code, tables, rules. Front matter and HTML comments are skipped. */
export function parseMarkdown(md: string): MdBlock[] {
  const out: MdBlock[] = [];
  const lines = fenceStructured(md).split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: 'para', text: para.join(' ').replace(/\s+/g, ' ').trim() });
    para = [];
  };
  // The indents of the open list's levels: an item deeper than the last one opens a level, a shallower one closes levels
  // (so `1.` with its sublist under three spaces, or four, is one level down either way).
  let indents: number[] = [];
  const depthOf = (indent: string) => {
    const n = indent.replace(/\t/g, '    ').length;
    while (indents.length && indents[indents.length - 1] > n) indents.pop();
    if (!indents.length || indents[indents.length - 1] < n) indents.push(n);
    return indents.length - 1;
  };
  let i = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((l, j) => j > 0 && l.trim() === '---');
    if (end > 0) i = end + 1;
  }
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```\s*([\w+-]*)/.exec(line);
    if (fence) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      out.push({ kind: 'code', text: code.join('\n'), lang: fence[1] });
      indents = [];
      continue;
    }
    if (/^\s*<!--.*-->\s*$/.test(line)) continue;
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      indents = [];
      out.push({ kind: 'heading', level: h[1].length, text: h[2].trim() });
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      indents = [];
      out.push({ kind: 'rule' });
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]) && !isTableSep(line)) {
      flush();
      indents = [];
      const head = cells(line);
      const align = cells(lines[i + 1]).map(alignOf);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(cells(lines[i]));
      i--;
      out.push(align.some(Boolean) ? { kind: 'table', head, rows, align } : { kind: 'table', head, rows });
      continue;
    }
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      flush();
      indents = [];
      const last = out[out.length - 1];
      if (last?.kind === 'quote') last.text += ` ${q[1].trim()}`;
      else out.push({ kind: 'quote', text: q[1].trim() });
      continue;
    }
    const c = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (c) {
      flush();
      out.push({ kind: 'item', text: c[3].trim(), done: c[2] !== ' ', depth: depthOf(c[1]) });
      continue;
    }
    const b = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (b) {
      flush();
      out.push({ kind: 'item', text: b[3].trim(), depth: depthOf(b[1]), n: /\d/.test(b[2]) ? b[2] : undefined });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const last = out[out.length - 1];
    if (!para.length && last?.kind === 'item' && /^\s{2,}\S/.test(line)) {
      last.text += ` ${line.trim()}`;
      continue;
    }
    if (!para.length) indents = [];
    para.push(line.trim());
  }
  flush();
  return out;
}

/** A link target that is safe to open: http(s), mailto, an #anchor or a relative path. Never javascript: or data:. */
export function safeHref(href: string): string | null {
  const h = href.trim();
  // Keep this usable without a browser URL implementation. Reject controls,
  // backslashes, network paths and embedded credentials before dispatch.
  if (!h || /[\u0000-\u001f\u007f\\]/.test(h) || h.startsWith('//')) return null;
  if (/^https?:\/\/[^\s/?#@]+(?:[/?#]|$)/i.test(h) || /^mailto:/i.test(h)) return h;
  return /^[^/?#]*:/.test(h) ? null : h;
}

const TOKEN =
  /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(\[[^\]]*\]\((?:[^()\s]|\([^()\s]*\))*\))|(\*[^*\s](?:[^*]*[^*\s])?\*)|((?:^|\s)_[^_\s](?:[^_]*[^_\s])?_(?=[\s.,;:!?)]|$))|(https?:\/\/[^\s<>"'`]+)|(!\[[^\]]*\]\([^()\s]+(?:\s+"[^"]*")?\))|(~~[^~]+~~)/g;

/** Inline marks: `code`, **bold**, *italic* / _italic_, ~~struck~~, [text](link), ![alt](picture). Everything else is text. */
export function parseInline(text: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  const push = (t: string) => {
    if (t) out.push({ t: 'text', text: t });
  };
  for (const m of text.matchAll(TOKEN)) {
    let i = m.index ?? 0;
    if (m[5] && /^\s/.test(m[5])) i += 1;
    push(text.slice(at, i));
    at = (m.index ?? 0) + m[0].length;
    if (m[6]) {
      // A bare URL is a link; the sentence's own punctuation after it is not part of it.
      const url = trimUrl(m[6]);
      const href = safeHref(url);
      if (href) out.push({ t: 'link', text: url, href });
      else push(url);
      at = (m.index ?? 0) + url.length;
    } else if (m[7]) {
      const im = /^!\[([^\]]*)\]\(([^()\s]+)/.exec(m[7])!;
      const src = safeHref(im[2]);
      if (src) out.push({ t: 'image', alt: im[1], src });
      else push(im[1]);
    } else if (m[8])
      out.push({ t: 'strike', children: depth < 2 ? parseInline(m[8].slice(2, -2), depth + 1) : [{ t: 'text', text: m[8].slice(2, -2) }] });
    else if (m[1]) out.push({ t: 'code', text: m[1].slice(1, -1) });
    else if (m[2])
      out.push({ t: 'bold', children: depth < 2 ? parseInline(m[2].slice(2, -2), depth + 1) : [{ t: 'text', text: m[2].slice(2, -2) }] });
    else if (m[3]) {
      const lm = /^\[([^\]]*)\]\((.*)\)$/.exec(m[3])!;
      const href = safeHref(lm[2]);
      if (href) out.push({ t: 'link', text: lm[1] || lm[2], href });
      else push(lm[1]);
    } else {
      const inner = m[4] ? m[4].slice(1, -1) : m[5].trim().slice(1, -1);
      out.push({ t: 'italic', children: depth < 2 ? parseInline(inner, depth + 1) : [{ t: 'text', text: inner }] });
    }
  }
  push(text.slice(at));
  return out;
}

/** The inline pieces as plain words (a title, the width of a column). */
export function plainText(text: string): string {
  const flat = (xs: Inline[]): string =>
    xs.map((x) => (x.t === 'bold' || x.t === 'italic' || x.t === 'strike' ? flat(x.children) : x.t === 'image' ? x.alt : x.text)).join('');
  return flat(parseInline(text));
}
