import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ThreadEvent } from '../events';
import type { Fixture } from '../mock';
import type { Timers } from '../transport';

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures');

/** Every fixture file, by `<area>.<case>`. */
export function loadFixtures(dir: string = FIXTURE_DIR): Record<string, Fixture> {
  const all: Record<string, Fixture> = {};
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    all[file.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  }
  return all;
}

export function fixture(name: string): Fixture {
  const found = loadFixtures()[name];
  if (!found) throw new Error(`no fixture ${name}`);
  return found;
}

/** The events of a streaming fixture. */
export function eventsOf(name: string): ThreadEvent[] {
  const response = fixture(name).response as { stream: { result: ThreadEvent }[] };
  return response.stream.map((frame) => frame.result);
}

/** Timers that fire at once (on the next turn) and remember what they were asked to wait. */
export function instantTimers(): Timers & { waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    setTimeout(fn, ms) {
      waits.push(ms);
      void Promise.resolve().then(fn);
      return waits.length;
    },
    clearTimeout() { /* fired or dropped already */ },
  };
}

export async function until(check: () => boolean, turns = 500): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('until: the condition never held');
}
