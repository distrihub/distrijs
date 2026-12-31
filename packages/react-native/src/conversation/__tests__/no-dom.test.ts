// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'tsup';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The claim: the pieces run where there is no DOM, as on a phone. Two proofs:
 *
 * 1. They are bundled with React, React's test renderer and a React Native whose host pieces are plain names, then drawn and pressed in a
 *    fresh JavaScript realm that has the language, timers, a console and MessageChannel (React's own `act` asks for it), and no window, document, navigator or anything else of a page.
 * 2. Every name they take from `react-native` is one that both React Native and react-native-web have, and they import nothing else that
 *    touches a platform.
 *
 * `tsconfig.conversation.json` is the third: with no DOM types `document.x` does not compile. What none of them proves is a device.
 */
const here = dirname(fileURLToPath(import.meta.url)), source = join(here, '..'), root = join(here, '..', '..', '..');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name === '__tests__' ? [] : e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
let out = '';

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'distri-conversation-'));
  const fake = (name: string) => join(here, 'bare', name);
  await build({
    config: false, entry: { scene: join(here, 'bare', 'scene.tsx') }, format: ['cjs'], outDir: out, dts: false, splitting: false, clean: false, silent: true, target: 'es2020', noExternal: [/.*/], platform: 'neutral',
    env: { NODE_ENV: 'development' },
    esbuildOptions(options) { options.alias = { 'react-native': fake('react-native.ts'), 'react-native-svg': fake('react-native-svg.ts') }; options.mainFields = ['module', 'main']; options.conditions = ['import', 'require', 'default']; options.jsx = 'automatic'; options.define = { ...options.define, global: 'globalThis' }; },
  });
}, 120_000);
afterAll(() => { if (out) rmSync(out, { recursive: true, force: true }); });

describe('with no DOM', () => {
  it('a conversation, a transcript, a thread, a form, a menu and a working bar are drawn and pressed', async () => {
    const errors: string[] = [];
    const context = vm.createContext({ console: { log: () => undefined, warn: () => undefined, info: () => undefined, error: (...a: unknown[]) => { const said = a.map(String).join(' '); if (!said.startsWith('react-test-renderer is deprecated')) errors.push(said); } }, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, MessageChannel });
    expect(vm.runInContext("['window','document','navigator','location','HTMLElement','localStorage','getComputedStyle','matchMedia','requestAnimationFrame','fetch','URL','process','require'].filter((n) => typeof globalThis[n] !== 'undefined').join()", context)).toBe('');
    const module: { exports: Record<string, unknown> } = { exports: {} };
    const wrapper = vm.runInContext(`(function (module, exports, require) {${readFileSync(join(out, 'scene.cjs'), 'utf8')}\n})`, context, { filename: 'scene.cjs' }) as (m: unknown, e: unknown, r: (name: string) => never) => void;
    wrapper(module, module.exports, (name) => { throw new Error(`nothing is there to require, it asked for ${name}`); });
    const seen = await (module.exports.run as () => Promise<Record<string, unknown>>)();
    expect(errors).toEqual([]);
    expect(seen).toMatchObject({ turns: 2, calls: 2, transcript: true, thread: 'Thread', answered: '{"kind":"fields","values":{"region":"eu"},"content":{"region":"eu"}}', menu: ['Reply in a thread', 'Copy link'], opened: ['https://example.com'], working: true, back: 1, caught: null, selectable: { said: [true], name: [true], cut: [], pressed: [] }, short: [], overlap: [], kinds: { menu: true, calls: true, lines: true }, foot: { atNewest: ['end', 'end'], up: [] } });
  });

  it('takes from react-native only what React Native and react-native-web both have', () => {
    const require = createRequire(join(root, 'package.json'));
    const native = readFileSync(require.resolve('react-native/index.js'), 'utf8'), web = readFileSync(join(dirname(require.resolve('react-native-web/package.json')), 'dist', 'index.js'), 'utf8');
    const modules = new Set<string>(), names = new Set<string>();
    for (const file of files(source)) {
      for (const m of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+'([^']+)'/gm)) {
        if (m[3].startsWith('.')) continue;
        modules.add(m[3]);
        if (m[3] === 'react-native' && !m[1]) for (const n of m[2].replace(/[{}]/g, '').split(',')) if (n.trim() && !n.trim().startsWith('type ')) names.add(n.trim().split(/\s+as\s+/)[0]);
      }
    }
    expect([...modules].sort()).toEqual(['@distri/protocol', 'react', 'react-native', 'react-native-svg']);
    expect(names.size).toBeGreaterThan(8);
    expect([...names].filter((n) => !new RegExp(`get ${n}\\(`).test(native))).toEqual([]);
    expect([...names].filter((n) => !new RegExp(`\\b${n}\\b`).test(web))).toEqual([]);
  });
});
