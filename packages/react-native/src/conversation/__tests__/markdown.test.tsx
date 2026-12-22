// The Markdown reader and the colour of code, as they were tested in the app they come from; then what is drawn.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Image, Linking } from 'react-native';
import { fenceStructured, highlight, linkify, looksYaml, sniff, trimUrl } from '../markdown/highlight';
import { CodeBlock, columnWidths, MarkdownView, resolveHref } from '../markdown/MarkdownView';
import { parseInline, parseMarkdown, plainText } from '../markdown/parse';
import { ConversationProvider } from '../host';
import { Files } from '../Message';

vi.mock('react-native', async () => await import('react-native-web'));
vi.mock('react-native-svg', async () => await import('./svg.mock'));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('links in text', () => {
  it("makes a bare URL a link and leaves the sentence's punctuation out of it", () => {
    expect(parseInline('see https://example.com/pull/628.')).toEqual([
      { t: 'text', text: 'see ' }, { t: 'link', text: 'https://example.com/pull/628', href: 'https://example.com/pull/628' }, { t: 'text', text: '.' },
    ]);
    expect(trimUrl('https://a.dev/x),')).toBe('https://a.dev/x');
    expect(trimUrl('https://en.wikipedia.org/wiki/Foo_(bar)')).toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
    expect(trimUrl('https://a.dev/x?y=1;')).toBe('https://a.dev/x?y=1');
  });
  it('keeps [text](url) and `code` as they were', () => {
    expect(parseInline('[the PR](https://a.dev/1)')).toEqual([{ t: 'link', text: 'the PR', href: 'https://a.dev/1' }]);
    expect(parseInline('`https://a.dev`')).toEqual([{ t: 'code', text: 'https://a.dev' }]);
  });
  it('splits plain output into words and links', () => {
    expect(linkify('PR: https://a.dev/1 done')).toEqual([{ text: 'PR: ' }, { text: 'https://a.dev/1', href: 'https://a.dev/1' }, { text: ' done' }]);
  });
  it('never makes a link of a script', () => {
    expect(parseInline('[press](javascript:alert(1)) and ![x](javascript:alert(1))').some((x) => x.t === 'link' || x.t === 'image')).toBe(false);
    expect(parseInline('[press](data:text/html,x)')).toEqual([{ t: 'text', text: 'press' }]);
  });
});

describe('YAML and JSON nobody fenced', () => {
  const yaml = 'name: build\nserver:\n  port: 7373\n  hosts:\n    - one\n    - two';
  it('finds YAML and fences it', () => {
    expect(looksYaml(yaml.split('\n'))).toBe(true);
    expect(fenceStructured(`Here is the config:\n\n${yaml}\n\nThat is all.`)).toBe(`Here is the config:\n\n\`\`\`yaml\n${yaml}\n\`\`\`\n\nThat is all.`);
    expect(parseMarkdown(yaml)).toEqual([{ kind: 'code', text: yaml, lang: 'yaml' }]);
  });
  it('leaves prose, bullet lists and tables alone', () => {
    expect(looksYaml(['Cause: the page has no check', 'Fix: add one'])).toBe(false);
    expect(looksYaml(['- one: two', '- three: four'])).toBe(false);
    expect(looksYaml(['| a | b |', '| c: d | e: f |'])).toBe(false);
    expect(looksYaml(['Note: this is a long sentence that explains a good deal of things about the build and its steps.', 'Next: more words'])).toBe(false);
    expect(fenceStructured('Just a sentence: with a colon.')).toBe('Just a sentence: with a colon.');
  });
  it('does not touch a fence that is already there, or front matter', () => {
    const fenced = '```yaml\na: 1\nb: 2\nc: 3\n```', front = '---\nname: x\ndescription: y\n---\n\nBody';
    expect(fenceStructured(fenced)).toBe(fenced);
    expect(fenceStructured(front)).toBe(front);
  });
  it('finds JSON, and pretty-prints it when it is output', () => {
    expect(fenceStructured('{\n  "a": 1,\n  "b": [1, 2]\n}')).toBe('```json\n{\n  "a": 1,\n  "b": [1, 2]\n}\n```');
    expect(fenceStructured('use {} here')).toBe('use {} here');
    expect(sniff('{"a":1,"b":[1,2]}')).toEqual({ lang: 'json', text: '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}' });
    expect([sniff('{not json}'), sniff('plain words'), sniff('42')]).toEqual([null, null, null]);
  });
});

describe('colour', () => {
  const kinds = (text: string, lang: string) => highlight(text, lang).map((l) => l.filter((t) => t.kind !== 'plain').map((t) => `${t.kind}:${t.text}`));
  it('YAML: keys, strings, numbers, literals, comments, list dashes', () => {
    expect(kinds('port: 7373 # the hub\nname: "app"\nok: true\n- item', 'yml')).toEqual([['key:port', 'punct::', 'number:7373', 'comment: # the hub'], ['key:name', 'punct::', 'string:"app"'], ['key:ok', 'punct::', 'literal:true'], ['punct:- ']]);
  });
  it('JSON: keys apart from strings', () => {
    expect(kinds('{"a": "b", "n": 1, "t": null}', 'json')[0]).toEqual(['punct:{', 'key:"a"', 'punct::', 'string:"b"', 'punct:,', 'key:"n"', 'punct::', 'number:1', 'punct:,', 'key:"t"', 'punct::', 'literal:null', 'punct:}']);
  });
  it('shell: comments, strings, variables, flags; a # in a word is not a comment', () => {
    expect(kinds('git push --force "$X" # why', 'bash')[0]).toEqual(['flag:--force', 'string:"$X"', 'comment:# why']);
    expect(kinds('open https://a.dev/p#frag', 'sh')[0]).toEqual([]);
  });
  it('diff: added, removed and header lines; an unknown language stays plain', () => {
    expect(kinds('@@ -1 +1 @@\n-old\n+new\n same', 'diff')).toEqual([['head:@@ -1 +1 @@'], ['del:-old'], ['add:+new'], []]);
    expect(kinds('whatever: 1', 'rust')).toEqual([[]]);
  });
});

describe('blocks', () => {
  it('a list opens a level for a deeper indent and closes it for a shallower one, whatever the indent width', () => {
    const md = '- a\n  - b\n    - c\n- d\n1. one\n   - under one\n2. two\n    - four spaces\n';
    expect(parseMarkdown(md).map((b) => (b.kind === 'item' ? `${b.depth}:${b.text}` : b.kind))).toEqual(['0:a', '1:b', '2:c', '0:d', '0:one', '1:under one', '0:two', '1:four spaces']);
  });
  it('a list after a paragraph starts at the top again; task items nest too', () => {
    expect(parseMarkdown('- a\n  - b\n\nWords.\n\n  - c\n').flatMap((b) => (b.kind === 'item' ? [b.depth] : []))).toEqual([0, 1, 0]);
    expect(parseMarkdown('- [ ] top\n  - [x] done under it')[1]).toMatchObject({ kind: 'item', depth: 1, done: true, text: 'done under it' });
  });
  it('a table carries the alignment its separator names, keeps an escaped pipe, and needs no outer pipes', () => {
    expect(parseMarkdown('| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |')[0]).toEqual({ kind: 'table', head: ['a', 'b', 'c'], rows: [['1', '2', '3']], align: ['left', 'center', 'right'] });
    expect(parseMarkdown('| a | b |\n|---|---|\n| 1 | 2 |')[0]).toEqual({ kind: 'table', head: ['a', 'b'], rows: [['1', '2']] });
    expect(parseMarkdown('a | b\n--|--\n`x \\| y` | 2')[0]).toEqual({ kind: 'table', head: ['a', 'b'], rows: [['`x | y`', '2']] });
  });
  it('a column is as wide as its longest cell, within limits', () => {
    const w = columnWidths(['Case', 'Result'], [['a', 'a much longer cell than the heading']]);
    expect(w[0]).toBe(Math.round(5 * 8.4 + 28));
    expect(w[1]).toBeGreaterThan(w[0]);
    expect(columnWidths(['x'], [['y'.repeat(400)]])[0]).toBe(340);
  });
  it('reads ![alt](src) as a picture and ~~x~~ as struck', () => {
    expect(parseInline('see ![the home](shots/home.png) and ~~old~~ new')).toEqual([
      { t: 'text', text: 'see ' }, { t: 'image', alt: 'the home', src: 'shots/home.png' }, { t: 'text', text: ' and ' }, { t: 'strike', children: [{ t: 'text', text: 'old' }] }, { t: 'text', text: ' new' },
    ]);
    expect(plainText('![alt](x.png) ~~gone~~')).toBe('alt gone');
  });
  it('makes a relative link whole against the file it is in, as the platform would', () => {
    const base = 'http://hub:80/f/run/report.md?key=1';
    for (const href of ['shots/a.png', './a.png', '../b/c.png?x=1#y', '/top/a.png', '../../../a.png', 'dir/']) expect(resolveHref(href, base)).toBe(new URL(href, base).toString().replace('http://hub/', 'http://hub:80/'));
    expect([resolveHref('https://x.y/z', base), resolveHref('#top', base), resolveHref('a.png')]).toEqual(['https://x.y/z', '#top', 'a.png']);
  });
});

describe('what is drawn', () => {
  const md = '# Report\n\nIntro with `code` and a [link](https://x.y).\n\n## Results\n\n| Case | Result |\n|:-----|-------:|\n| late | 12 |\n\n- one\n  - nested\n- [x] checked\n\n> quoted words\n\n```ts\nconst a = 1\n```\n\n![shot](shot.png)\n';
  it('a document: headings, a bordered table, nested items, a quote, a code block and a picture', () => {
    vi.spyOn(Image, 'getSize').mockImplementation(((_u: string, ok: (w: number, h: number) => void) => ok(800, 500)) as never);
    render(<ConversationProvider allowImage={url => url === 'http://hub/f/run/shot.png'}><MarkdownView text={md} doc base="http://hub/f/run/report.md" /></ConversationProvider>);
    expect(screen.getByTestId('md-h1').textContent).toBe('Report');
    expect(screen.getByTestId('md-h2').textContent).toBe('Results');
    expect(screen.getByTestId('md-cell-1-1').textContent).toBe('12');
    expect(getComputedStyle(screen.getByTestId('md-cell-1-1')).textAlign).toBe('right');
    expect(screen.getAllByTestId('md-item-1')).toHaveLength(1);
    expect(screen.getByTestId('md-quote').textContent).toBe('quoted words');
    expect(screen.getByTestId('code-block').textContent).toContain('const a = 1');
    expect(screen.getByTestId('md-image')).toBeTruthy();
  });
  it('keeps file and Markdown images off the network until the host approves each URL', () => {
    const probe = vi.spyOn(Image, 'getSize').mockImplementation(() => undefined as never);
    const open = vi.fn();
    const source = 'https://media.example/report.png';
    const body = <>
      <Files parts={[{ url: source, filename: 'report.png', mediaType: 'image/png' }]} />
      <MarkdownView text="![avatar](https://elsewhere.example/photo.png)" />
    </>;
    const view = render(<ConversationProvider onLink={open}>{body}</ConversationProvider>);
    expect(probe).not.toHaveBeenCalled();
    expect(screen.queryByTestId('md-image')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('report.png'));
    expect(open.mock.calls).toEqual([[source]]);
    view.rerender(<ConversationProvider allowImage={url => url === source}>{body}</ConversationProvider>);
    expect(probe.mock.calls.map(([url]) => url)).toEqual([source]);
    expect(screen.getAllByTestId('md-image')).toHaveLength(1);
    expect(screen.getByText('avatar')).toBeTruthy();
    view.rerender(<ConversationProvider>{body}</ConversationProvider>);
    expect(screen.queryByTestId('md-image')).toBeNull();
  });
  it('leaves unsafe file addresses as labels even with an image policy', () => {
    const open = vi.fn(), approve = vi.fn(() => true);
    const probe = vi.spyOn(Image, 'getSize').mockImplementation(() => undefined as never);
    const platform = vi.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
    const urls = ['file:///report', 'data:,text', 'javascript:void(0)', 'custom:setting', '//other.example/a', 'http://user@host/x', 'a\tb:foo'];
    const files = <Files parts={urls.map((url, i) => ({ url, filename: 'file-' + i, mediaType: i % 2 ? 'image/png' : 'text/plain' }))} />;
    const view = render(<ConversationProvider allowImage={approve} onLink={open}>{files}</ConversationProvider>);
    for (const file of screen.getAllByTestId('conversation-file')) fireEvent.click(file);
    expect(screen.queryByRole('link')).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    view.rerender(<ConversationProvider>{files}</ConversationProvider>);
    for (const file of screen.getAllByTestId('conversation-file')) fireEvent.click(file);
    expect(platform).not.toHaveBeenCalled();
  });
  it('a picture that does not load is its words, as a link', () => {
    vi.spyOn(Image, 'getSize').mockImplementation(((_u: string, _ok: unknown, no: () => void) => no()) as never);
    const open = vi.fn();
    render(<ConversationProvider allowImage={() => true} onLink={open}><MarkdownView text="![the home](https://x.y/a.png)" /></ConversationProvider>);
    fireEvent.click(screen.getByText('the home'));
    expect(open).toHaveBeenCalledWith('https://x.y/a.png');
  });
  it('a link is the app\'s to open, else the platform opens it; an anchor opens nothing', () => {
    const open = vi.fn(), platform = vi.spyOn(Linking, 'openURL').mockResolvedValue(undefined as never);
    render(<ConversationProvider onLink={open}><MarkdownView text="[here](/c/1) [top](#top)" /></ConversationProvider>);
    fireEvent.click(screen.getByText('here'));
    fireEvent.click(screen.getByText('top'));
    expect(open.mock.calls).toEqual([['/c/1']]);
    expect(platform).not.toHaveBeenCalled();
    cleanup();
    render(<MarkdownView text="[out](https://x.y)" />);
    fireEvent.click(screen.getByText('out'));
    expect(platform).toHaveBeenCalledWith('https://x.y');
  });
  it('code has a Copy only where the app gave a way to copy, and says when it was', async () => {
    render(<CodeBlock text="a: 1" lang="yml" />);
    expect(screen.queryByTestId('code-copy')).toBeNull();
    expect(screen.getByTestId('code-block').textContent).toContain('yaml');
    cleanup();
    const copy = vi.fn(async () => undefined);
    render(<ConversationProvider copy={copy}><CodeBlock text="a: 1" lang="yml" /></ConversationProvider>);
    fireEvent.click(screen.getByTestId('code-copy'));
    expect(copy).toHaveBeenCalledWith('a: 1');
    await waitFor(() => expect(within(screen.getByTestId('code-copy')).getByText('copied')).toBeTruthy());
  });
});
