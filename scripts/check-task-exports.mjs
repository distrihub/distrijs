// After `pnpm build`: the task hooks must be in the ESM export list of
// @distri/react and @distri/react-native (a star re-export of the external
// @distri/state/react once vanished from it). Run: node scripts/check-task-exports.mjs
import { readFileSync } from 'node:fs';

const want = ['useTasks', 'useTask', 'useCreateTasks', 'useTaskCounts', 'useTaskKinds', 'useQuestions',
  'createMockTaskApi', 'mockTaskRow', 'TaskApiProvider', 'DefaultTaskApiProvider', 'useTaskApi', 'TaskEventHub', 'useTaskLive'];
let failed = false;
for (const pkg of ['react', 'react-native']) {
  const src = readFileSync(new URL(`../packages/${pkg}/dist/index.js`, import.meta.url), 'utf8');
  const names = new Set();
  for (const [, block] of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of block.split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) names.add(name);
    }
  }
  const missing = want.filter((w) => !names.has(w));
  console.log(`@distri/${pkg}: ${missing.length ? 'MISSING ' + missing.join(', ') : 'all task hooks exported'}`);
  if (missing.length) failed = true;
}
process.exit(failed ? 1 : 0);
