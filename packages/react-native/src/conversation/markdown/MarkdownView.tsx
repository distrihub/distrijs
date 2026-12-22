// Markdown as native pieces, for words in a conversation and for a document read on its own (`doc`).
import { memo, useEffect, useMemo, useState } from 'react';
import { Image, Linking, Platform, ScrollView, View } from 'react-native';
import { useHost, useLook, Words } from '../host';
import { Icon } from '../icons';
import { Pressable, slop, Text } from '../text';
import type { ConversationColors } from '../colors';
import { highlight, langOf, linkify, type Kind } from './highlight';
import { parseInline, parseMarkdown, plainText, safeHref, type Align, type Inline, type MdBlock } from './parse';

/** A relative link or picture made whole against the file it is in (`base`, the file's address); whole ones stay. */
export function resolveHref(href: string, base?: string): string {
  if (!base || /^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(href)) return href;
  const m = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)([^?#]*)/i.exec(base);
  if (!m) return href;
  const [, origin, at] = m;
  if (href.startsWith('/')) return origin + href;
  const [, path, rest] = /^([^?#]*)([\s\S]*)$/.exec(href)!;
  const out: string[] = [];
  for (const s of `${at.slice(0, at.lastIndexOf('/') + 1) || '/'}${path}`.split('/').slice(1)) {
    if (s === '..') out.pop();
    else if (s !== '.') out.push(s);
  }
  return `${origin}/${out.join('/')}${rest}`;
}

/** Where a link goes: an #anchor stays on the page, the rest is the app's to open, else the platform's. */
export function useFollow(): (href: string) => void {
  const { onLink } = useHost();
  return (target) => {
    const href = safeHref(target);
    if (!href || href.startsWith('#')) return;
    if (onLink) onLink(href);
    else void Promise.resolve(Linking.openURL(href)).catch(() => undefined);
  };
}

function Inlines({ xs, base, link }: { xs: readonly Inline[]; base?: string; link?: string }) {
  const { c, mono } = useLook();
  const { words } = useHost();
  const follow = useFollow();
  const ink = link ?? c.accent;
  return (
    <>
      {xs.map((x, i) => {
        if (x.t === 'text') return <Text key={i}>{x.text}</Text>;
        // Padding shows on the web (a span); a phone draws the tint alone.
        if (x.t === 'code')
          return (
            <Text
              key={i}
              style={{ fontFamily: mono, fontSize: 12, backgroundColor: c.raised, color: c.text, paddingHorizontal: 4, paddingVertical: 1 }}
            >
              {x.text}
            </Text>
          );
        if (x.t === 'bold')
          return (
            <Text key={i} style={{ fontWeight: '700', color: c.text }}>
              <Inlines xs={x.children} base={base} link={link} />
            </Text>
          );
        if (x.t === 'italic')
          return (
            <Text key={i} style={{ fontStyle: 'italic' }}>
              <Inlines xs={x.children} base={base} link={link} />
            </Text>
          );
        if (x.t === 'strike')
          return (
            <Text key={i} style={{ textDecorationLine: 'line-through', color: c.muted }}>
              <Inlines xs={x.children} base={base} link={link} />
            </Text>
          );
        // A picture inside a sentence: its words as a link to it (a paragraph of pictures alone draws them).
        if (x.t === 'image')
          return (
            <Text key={i} style={{ color: ink }} accessibilityRole="link" onPress={() => follow(resolveHref(x.src, base))}>
              {x.alt || words.picture}
            </Text>
          );
        return (
          <Text
            key={i}
            style={{ color: ink, textDecorationLine: 'underline' }}
            accessibilityRole="link"
            onPress={() => follow(resolveHref(x.href, base))}
          >
            {x.text}
          </Text>
        );
      })}
    </>
  );
}

export interface MarkdownViewProps {
  text: string;
  /** A document read on its own, with a document's headings and spacing. Default: a conversation's compact look. */
  doc?: boolean;
  /** The document's address, so its relative links and pictures load. */
  base?: string;
  /** False: words that cannot be selected. They can be by default, on a phone too; a browser always lets one. */
  selectable?: boolean;
}

export const MarkdownView = memo(function MarkdownView({ text, doc = false, base, selectable }: MarkdownViewProps) {
  // Read once per text: a conversation's rows are drawn again on every event of its stream, with the same words.
  const list = useMemo(() => parseMarkdown(text), [text]);
  const gap = doc ? 12 : 4;
  return (
    <View style={{ gap }} testID="markdown-view">
      {list.map((b, i) => (
        // An item follows the one before it closely, as a list does.
        <View key={i} style={b.kind === 'item' && list[i - 1]?.kind === 'item' ? { marginTop: doc ? 4 - gap : 0 } : null}>
          <Block b={b} first={i === 0} doc={doc} base={base} selectable={selectable} />
        </View>
      ))}
    </View>
  );
});

const HEADING = [26, 21, 17.5, 15.5, 14, 13];
const BULLET = ['•', '◦', '▪'];

function Block({ b, first, doc, base, selectable }: { b: MdBlock; first: boolean; doc: boolean; base?: string; selectable?: boolean }) {
  const { c } = useLook();
  const body = { fontSize: doc ? 15 : 13, lineHeight: doc ? 24 : 19, color: c.body } as const;
  const link = doc ? c.blue : undefined;
  if (b.kind === 'heading') {
    const size = doc ? HEADING[b.level - 1] : b.level === 1 ? 22 : b.level === 2 ? 18 : 15;
    return (
      <Words
        accessibilityRole="header"
        testID={`md-h${b.level}`}
        selectable={selectable}
        style={[
          {
            color: doc && b.level === 6 ? c.muted : c.text,
            fontWeight: '700',
            fontSize: size,
            lineHeight: Math.round(size * 1.3),
            marginTop: first ? 0 : doc ? 12 : 10,
          },
          doc && b.level <= 2 && { paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: c.border },
        ]}
      >
        <Inlines xs={parseInline(b.text)} base={base} link={link} />
      </Words>
    );
  }
  if (b.kind === 'para') {
    const xs = parseInline(b.text);
    if (xs.some((x) => x.t === 'image') && xs.every((x) => x.t === 'image' || (x.t === 'text' && !x.text.trim()))) {
      return (
        <View style={{ gap: 8 }}>
          {xs.map((x, i) => (x.t === 'image' ? <Picture key={i} src={resolveHref(x.src, base)} alt={x.alt} /> : null))}
        </View>
      );
    }
    return (
      <Words style={body} selectable={selectable}>
        <Inlines xs={xs} base={base} link={link} />
      </Words>
    );
  }
  if (b.kind === 'quote') {
    return (
      <View style={{ borderLeftWidth: 4, borderLeftColor: c.border, paddingLeft: 12, paddingVertical: 2 }} testID="md-quote">
        <Words style={[body, { color: c.muted }]} selectable={selectable}>
          <Inlines xs={parseInline(b.text)} base={base} link={link} />
        </Words>
      </View>
    );
  }
  if (b.kind === 'code') return <CodeBlock text={b.text} lang={b.lang} />;
  if (b.kind === 'item') {
    return (
      <View
        style={{ flexDirection: 'row', gap: 6, paddingLeft: b.depth * (doc ? 22 : 16), alignItems: 'flex-start' }}
        testID={`md-item-${b.depth}`}
      >
        {b.done !== undefined ? (
          <View style={{ paddingTop: doc ? 5 : 3 }}>
            <Icon name={b.done ? 'boxed' : 'box'} size={15} stroke={2} color={b.done ? c.green : c.muted} />
          </View>
        ) : (
          <Words style={[body, { color: c.muted, minWidth: b.n ? 22 : 12, textAlign: b.n ? 'right' : 'left', paddingRight: b.n ? 2 : 0 }]}>
            {b.n ?? BULLET[b.depth % BULLET.length]}
          </Words>
        )}
        <Words style={[body, { flex: 1 }, b.done && { color: c.muted }]} selectable={selectable}>
          <Inlines xs={parseInline(b.text)} base={base} link={link} />
        </Words>
      </View>
    );
  }
  if (b.kind === 'table') return <Table head={b.head} rows={b.rows} align={b.align} doc={doc} base={base} />;
  return <View style={{ height: doc ? 2 : 1, backgroundColor: c.border, marginVertical: doc ? 8 : 6 }} />;
}

/** Each column's width from its longest cell: wide enough for short words, wrapping past 340. */
export function columnWidths(head: readonly string[], rows: readonly (readonly string[])[], charW = 8.4): number[] {
  return head.map((h, i) =>
    Math.round(
      Math.max(64, Math.min(340, Math.max(plainText(h).length + 1, ...rows.map((r) => plainText(r[i] ?? '').length)) * charW + 28)),
    ),
  );
}

/** A table: every cell bordered, the header raised and bold, every other row shaded; wider than the page, it scrolls sideways. */
function Table({ head, rows, align, doc, base }: { head: string[]; rows: string[][]; align?: Align[]; doc: boolean; base?: string }) {
  const { c } = useLook();
  const size = doc ? 14 : 13;
  const widths = columnWidths(head, rows, size * 0.6);
  return (
    <ScrollView overScrollMode="never" horizontal showsHorizontalScrollIndicator={false} testID="md-table">
      <View style={{ borderTopWidth: 1, borderLeftWidth: 1, borderColor: c.border }}>
        {[head, ...rows].map((r, ri) => (
          <View key={ri} style={{ flexDirection: 'row', backgroundColor: ri === 0 ? c.raised : ri % 2 === 0 ? c.surface : c.bg }}>
            {head.map((_, ci) => (
              <View
                key={ci}
                style={{
                  width: widths[ci],
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRightWidth: 1,
                  borderBottomWidth: 1,
                  borderColor: c.border,
                }}
              >
                <Words
                  selectable={Platform.OS === 'web'}
                  testID={`md-cell-${ri}-${ci}`}
                  style={{
                    fontSize: size,
                    lineHeight: Math.round(size * 1.5),
                    color: ri === 0 ? c.text : c.body,
                    fontWeight: ri === 0 ? '700' : 'normal',
                    textAlign: align?.[ci] ?? 'left',
                  }}
                >
                  <Inlines xs={parseInline(r[ci] ?? '')} base={base} link={doc ? c.blue : undefined} />
                </Words>
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

/** Merely reading a message must not contact an image host. Gate both the size probe and the image itself. */
export function Picture({ src, alt }: { src: string; alt: string }) {
  const { allowImage, words } = useHost();
  const href = safeHref(src);
  if (!href) return <Words>{alt || words.picture}</Words>;
  if (!/^https?:\/\//i.test(href) || allowImage?.(href) !== true)
    return <PictureLink src={href} alt={alt || words.picture} />;
  return <ApprovedPicture key={href} src={href} alt={alt} />;
}

function PictureLink({ src, alt }: { src: string; alt: string }) {
  const { c } = useLook();
  const follow = useFollow();
  return (
    <Words style={{ color: c.blue }} accessibilityRole="link" onPress={() => follow(src)}>
      {alt || src}
    </Words>
  );
}

function ApprovedPicture({ src, alt }: { src: string; alt: string }) {
  const { c } = useLook();
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let here = true;
    Image.getSize(
      src,
      (w, h) => {
        if (here) setSize({ w, h });
      },
      () => {
        if (here) setFailed(true);
      },
    );
    return () => {
      here = false;
    };
  }, [src]);
  if (failed) return <PictureLink src={src} alt={alt} />;
  return (
    <View
      style={{
        width: size ? size.w : '100%',
        maxWidth: '100%',
        aspectRatio: size && size.h ? size.w / size.h : 16 / 10,
        backgroundColor: c.bg,
      }}
      testID="md-image"
    >
      <Image source={{ uri: src }} style={{ width: '100%', height: '100%' }} resizeMode="contain" accessibilityLabel={alt} />
    </View>
  );
}

const toneOf = (c: ConversationColors, kind: Kind): string =>
  ({
    plain: c.body,
    key: c.blue,
    string: c.green,
    number: c.amber,
    literal: c.purple,
    comment: c.faint,
    punct: c.muted,
    var: c.purple,
    flag: c.amber,
    add: c.green,
    del: c.red,
    head: c.blue,
  })[kind];

/** Code: coloured for YAML, JSON, TOML, shell and diffs, the addresses in it pressable, scrolling sideways, its language named, with a
 *  Copy where the app gave a way to copy. */
export function CodeBlock({ text, lang = '', maxHeight }: { text: string; lang?: string; maxHeight?: number }) {
  const { c, mono } = useLook();
  const { copy, words, touch } = useHost();
  const follow = useFollow();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const l = langOf(lang);
  const lines = useMemo(() => highlight(text, l), [text, l]);
  return (
    <View testID="code-block" style={{ backgroundColor: c.code, borderWidth: 1, borderColor: c.border }}>
      <View
        style={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
        }}
      >
        <Text style={{ color: c.faint, fontSize: 12, fontFamily: mono }}>{l || 'text'}</Text>
        {copy ? (
          <Pressable
            onPress={() =>
              void copy(text).then(
                () => setCopied(true),
                () => undefined,
              )
            }
            accessibilityRole="button"
            accessibilityLabel={words.copy}
            testID="code-copy"
            hitSlop={slop(touch, 16, undefined, 12) ?? 8}
          >
            <Text style={{ color: copied ? c.green : c.muted, fontSize: 12, fontFamily: mono }}>{copied ? words.copied : words.copy}</Text>
          </Pressable>
        ) : null}
      </View>
      <ScrollView showsVerticalScrollIndicator={false} style={maxHeight ? { maxHeight } : undefined} nestedScrollEnabled>
        <ScrollView overScrollMode="never" horizontal showsHorizontalScrollIndicator={false} testID="code-scroll">
          <Text selectable style={{ fontFamily: mono, fontSize: 12, lineHeight: 18, padding: 8, color: c.body }}>
            {lines.map((tokens, i) => (
              <Text key={i}>
                {tokens.map((t, j) =>
                  linkify(t.text).map((p, k) =>
                    p.href ? (
                      <Text
                        key={`${j}.${k}`}
                        style={{ color: c.accent, textDecorationLine: 'underline' }}
                        accessibilityRole="link"
                        onPress={() => follow(p.href!)}
                      >
                        {p.text}
                      </Text>
                    ) : (
                      <Text key={`${j}.${k}`} style={{ color: toneOf(c, t.kind) }}>
                        {p.text}
                      </Text>
                    ),
                  ),
                )}
                {i < lines.length - 1 ? '\n' : ''}
              </Text>
            ))}
          </Text>
        </ScrollView>
      </ScrollView>
    </View>
  );
}
