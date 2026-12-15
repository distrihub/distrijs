// The task hooks come from @distri/state/react and are re-exported by name. This reads the built ESM bundle
// (dist/index.js, so run the package's build first) and checks that its final `export {…}` lists every value
// @distri/state/react exports: an `export *` from an external package is a runtime copy that never reaches it,
// and `import { useTasks } from '<this package>'` then fails in an app.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const pkgDir = join(__dirname, '..', '..');
const bundle = join(pkgDir, 'dist', 'index.js');
const stateReact = join(pkgDir, '..', 'state', 'src', 'react');

/** The value names @distri/state/react exports (functions, classes, consts). */
function stateValues(): string[] {
  const names = new Set<string>();
  for (const f of readdirSync(stateReact).filter((x) => /\.tsx?$/.test(x) && x !== 'index.ts')) {
    const src = readFileSync(join(stateReact, f), 'utf8');
    for (const m of src.matchAll(/^export (?:async )?(?:function|class|const|let) ([A-Za-z0-9_]+)/gm)) names.add(m[1]);
  }
  return [...names].sort();
}

/** The names in the bundle's last `export {…}` statement (`a as b` exports b). */
function bundleExports(code: string): Set<string> {
  const blocks = [...code.matchAll(/export\s*\{([^}]*)\}/g)];
  const last = blocks[blocks.length - 1]?.[1] ?? '';
  return new Set(last.split(',').map((s) => s.trim().split(/\s+as\s+/).pop()!.trim()).filter(Boolean));
}

describe('task hooks in the built ESM bundle', () => {
  it('exports every value of @distri/state/react by name', () => {
    expect(existsSync(bundle), `${bundle} is missing: run the package's build first`).toBe(true);
    const exported = bundleExports(readFileSync(bundle, 'utf8'));
    const wanted = stateValues();
    expect(wanted).toEqual(expect.arrayContaining(['useTasks', 'useTask', 'useCreateTasks', 'useTaskCounts', 'useTaskKinds', 'useQuestions', 'createMockTaskApi', 'TaskApiProvider']));
    expect(wanted.filter((n) => !exported.has(n))).toEqual([]);
  });
});

describe('task parts in the built ESM bundle', () => {
  it('exports the parts, not their internals (the rc.2 release review, finding 3)', () => {
    expect(existsSync(bundle), `${bundle} is missing: run the package's build first`).toBe(true);
    const exported = bundleExports(readFileSync(bundle, 'utf8'));
    for (const name of ['TaskList', 'TaskPage', 'StartSeveral', 'AskCard', 'AgentList', 'QuestionList']) {
      expect(exported.has(name), name).toBe(true);
    }
    for (const name of ['missingFields', 'TaskLine']) {
      expect(exported.has(name), name).toBe(false);
    }
  });
});
