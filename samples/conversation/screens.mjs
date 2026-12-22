// The reference pictures: every screen of src/screens.tsx, at a desk's width and a phone's, opened and pressed as a person would, checked
// pixel for pixel against screens/*.png (two levels of a colour apart is the same: rounded edges come out so). A picture that is no longer the same fails it, and is written beside it as screens/<name>.new.png
// with what changed in screens/<name>.diff.png.
//
//   pnpm --filter "@distri/conversation-sample^..." build && pnpm --filter @distri/conversation-sample screens          # check
//   pnpm --filter @distri/conversation-sample screens -- --update                                                       # take them anew
//
// The font is the package's (dejavu-fonts-ttf), the clock and the time zone are fixed, and Chromium is told not to hint or smooth text by
// the screen, so a picture is the same on every Linux machine with Playwright's Chromium (`npx playwright-core install chromium-headless-shell`).
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { chromium } from 'playwright-core';

const here = new URL('.', import.meta.url).pathname, update = process.argv.includes('--update'), only = process.argv.find((a) => a.startsWith('--only='))?.slice(7);
const dir = join(here, 'screens'), out = join(here, 'dist-screens');
mkdirSync(dir, { recursive: true });
if (!process.argv.includes('--no-build')) execFileSync('pnpm', ['exec', 'vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], { cwd: here, stdio: 'inherit' });

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = createServer((q, r) => {
  const f = join(out, decodeURIComponent(new URL(q.url, 'http://x').pathname));
  if (!f.startsWith(out) || !existsSync(f) || statSync(f).isDirectory()) return void r.writeHead(404).end();
  r.writeHead(200, { 'content-type': types[extname(f)] ?? 'application/octet-stream' });
  createReadStream(f).pipe(r);
}).listen(0, '127.0.0.1');
await new Promise((k) => server.once('listening', k));
const base = `http://127.0.0.1:${server.address().port}/index.html`;

const id = (n) => `[data-testid="conversation-${n}"]`;
const each = async (p, sel, f) => { for (const x of await p.locator(sel).all()) await f(x); };
const openAll = async (p) => {
  await each(p, `${id('tools')}, ${id('arrived')}`, (x) => x.click());
  await each(p, `${id('agent')} [role=button]`, (x) => x.click());
  const calls = p.locator(id('call'));
  for (let i = 0; i < (await calls.count()); i += 1) await calls.nth(i).locator('[role=button]').first().click();
};
/** Each screen and what is done on it before its picture; '' is as it opens. A name ending in `-touch` is drawn as on a phone (`touch`). */
const SCREENS = {
  conversation: {
    '': null, open: openAll,
    writing: async (p) => { await p.getByText('Reject…').first().click(); await p.getByText('Answer…').first().click(); await p.evaluate(() => document.activeElement?.blur()); },
    hover: async (p) => { await p.locator(id('message-2')).hover(); },
    menu: async (p) => { await p.locator(id('message-1')).click({ button: 'right', position: { x: 60, y: 10 } }); await p.waitForTimeout(350); },
  },
  direct: { '': null, open: async (p) => { await p.locator(id('arrived')).click(); } },
  session: { '': null, open: openAll },
  states: { '': null }, markdown: { '': null }, document: { '': null }, thread: { '': null }, 'thread-run': { '': null }, 'thread-further': { '': null },
  working: { '': null, menu: async (p) => { await p.locator(id('agents')).first().click(); await p.waitForTimeout(600); } },
  unsent: { '': null }, lost: { '': null }, silent: { '': null },
};
// As on a phone, at a phone's width: canopy's heights, with the presses reaching further than they are drawn.
const TOUCH = { 'conversation-open': ['conversation', 'open'], 'conversation-writing': ['conversation', 'writing'], 'session-open': ['session', 'open'], 'working-menu': ['working', 'menu'], 'direct-open': ['direct', 'open'] };
const jobs = [1280, 390].flatMap((w) => Object.entries(SCREENS).flatMap(([screen, acts]) => Object.keys(acts).filter((a) => !(w === 390 && a === 'hover')).map((act) => ({ w, screen, act, name: `${screen}${act && '-' + act}-${w}` }))))
  .concat(Object.entries(TOUCH).map(([name, [screen, act]]) => ({ w: 390, screen, act, touch: true, name: `${name}-touch-390` })))
  .filter((j) => !only || j.name.includes(only));

const browser = await chromium.launch({ args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb', '--disable-skia-runtime-opts', '--disable-gpu'] });
const errors = [];
async function shoot({ w, screen, act, touch }) {
  const c = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: 1, timezoneId: 'UTC', locale: 'en-GB', reducedMotion: 'reduce' });
  const p = await c.newPage();
  p.on('pageerror', (e) => errors.push(`${screen}: ${e.message}`));
  await p.clock.setFixedTime(new Date(Date.UTC(2026, 11, 18, 15, 42, 20)));
  await p.goto(`${base}?screen=${screen}${touch ? '&touch=1' : ''}`);
  await p.waitForSelector('[data-testid=screen]', { timeout: 10_000 });
  await p.evaluate(() => document.fonts.ready);
  if (SCREENS[screen][act]) await SCREENS[screen][act](p);
  await p.waitForTimeout(120);
  if (act !== 'hover') await p.mouse.move(0, 0);
  const png = await p.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide' });
  await c.close();
  return png;
}
/** How two pictures differ, worked out in the browser: no image library is needed. */
async function differ(a, z) {
  const p = await (await browser.newContext()).newPage();
  const r = await p.evaluate(async ([a, z]) => {
    const im = async (s) => { const i = new Image(); i.src = `data:image/png;base64,${s}`; await i.decode(); return i; };
    const [x, y] = [await im(a), await im(z)], W = Math.max(x.width, y.width), H = Math.max(x.height, y.height);
    const px = (i) => { const c = new OffscreenCanvas(W, H).getContext('2d'); c.drawImage(i, 0, 0); return c.getImageData(0, 0, W, H); };
    const A = px(x), Z = px(y), D = new OffscreenCanvas(W, H), d = D.getContext('2d'), out = d.createImageData(W, H);
    let n = 0;
    for (let i = 0; i < A.data.length; i += 4) {
      // Rounded edges come out a level or two apart from one run to the next; anything more is a change.
      const off = [0, 1, 2, 3].some((k) => Math.abs(A.data[i + k] - Z.data[i + k]) > 2);
      n += off ? 1 : 0;
      out.data.set(off ? [255, 0, 80, 255] : [A.data[i] / 4, A.data[i + 1] / 4, A.data[i + 2] / 4, 255], i);
    }
    d.putImageData(out, 0, 0);
    const blob = await D.convertToBlob({ type: 'image/png' });
    // In pieces: a whole picture's bytes at once are more arguments than a call takes.
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
    const diff = btoa(bin);
    return { n, size: `${x.width}x${x.height}`, was: `${y.width}x${y.height}`, diff };
  }, [a.toString('base64'), z.toString('base64')]);
  await p.context().close();
  return r;
}

let failed = 0, i = 0;
const work = async () => {
  while (i < jobs.length) {
    const j = jobs[i++], file = join(dir, `${j.name}.png`);
    for (const extra of ['new', 'diff']) rmSync(join(dir, `${j.name}.${extra}.png`), { force: true });
    const png = await shoot(j);
    if (update || !existsSync(file)) { writeFileSync(file, png); console.log(`taken ${j.name}`); continue; }
    const was = readFileSync(file);
    if (png.equals(was)) { console.log(`same  ${j.name}`); continue; }
    const d = await differ(png, was);
    if (!d.n && d.size === d.was) { console.log(`same  ${j.name}`); continue; }
    failed += 1;
    writeFileSync(join(dir, `${j.name}.new.png`), png);
    writeFileSync(join(dir, `${j.name}.diff.png`), Buffer.from(d.diff, 'base64'));
    console.log(`DIFF  ${j.name}: ${d.n} pixels${d.size !== d.was ? `, ${d.size} was ${d.was}` : ''}`);
  }
};
await Promise.all([work(), work(), work(), work()]);
await browser.close();
server.close();
if (errors.length) console.log(`errors on the page:\n${[...new Set(errors)].join('\n')}`);
console.log(`${jobs.length} pictures, ${failed} not the same`);
process.exit(failed || errors.length ? 1 : 0);
