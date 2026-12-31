import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JsonRpcError } from '../errors';
import type { ThreadEvent } from '../events';
import { eventsOfFixture, isExchangeFixture, isValueFixture, type ExchangeFixture, type Fixture } from '../mock';
import type { StreamTransport, Timers } from '../transport';

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** The one fixture set (distrihub/canopy, `crates/shared/fixtures`), vendored at the pinned commit. */
export const SHARED_DIR = join(PACKAGE, 'fixtures', 'shared');
/** Cases the one set does not have yet, in the same format. */
export const LOCAL_DIR = join(PACKAGE, 'fixtures', 'local');
/** The JSON Schema of every type (distrihub/canopy, `crates/shared/schema`), vendored at the same commit. */
export const SCHEMA_DIR = join(PACKAGE, 'schema');
export const PIN_FILE = join(PACKAGE, 'shared-fixtures.json');

export interface FixtureSource {
  repository: string;
  path: string;
  schemaPath?: string;
  commit: string;
  files?: number;
  sha256?: string;
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** The names of a folder's fixtures: every `*.json` but a header (`_source.json`). */
export function fixtureNames(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort().map((f) => f.replace(/\.json$/, ''));
}

/** The digest `scripts/fetch-fixtures.mjs` writes in the vendored copy's header. */
export function digestOf(dir: string): string {
  const hash = createHash('sha256');
  for (const name of fixtureNames(dir)) {
    hash.update(`${name}.json`);
    hash.update('\0');
    hash.update(readFileSync(join(dir, `${name}.json`)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** Every fixture file of a folder, by `<area>.<case>`. */
export function loadDir(dir: string): Record<string, Fixture> {
  const all: Record<string, Fixture> = {};
  for (const name of fixtureNames(dir)) all[name] = readJson<Fixture>(join(dir, `${name}.json`));
  return all;
}

export const loadShared = (): Record<string, Fixture> => loadDir(SHARED_DIR);
export const loadLocal = (): Record<string, Fixture> => loadDir(LOCAL_DIR);

/** Both sets. A name is in one of them only (the fixture test holds that). */
export function loadFixtures(): Record<string, Fixture> {
  return { ...loadLocal(), ...loadShared() };
}

const all = loadFixtures();

export function fixture(name: string): Fixture {
  const found = all[name];
  if (!found) throw new Error(`no fixture ${name}`);
  return found;
}

export function exchange(name: string): ExchangeFixture {
  const found = fixture(name);
  if (!isExchangeFixture(found)) throw new Error(`${name} is not an exchange`);
  return found;
}

/** The value of a `{ about, type, value }` fixture. */
export function valueOf<T>(name: string): T {
  const found = fixture(name);
  if (!isValueFixture(found)) throw new Error(`${name} is not a value fixture`);
  return found.value as T;
}

/** The params of an exchange's request. */
export function paramsOf<T>(name: string): T {
  return exchange(name).request.body.params as T;
}

/** The result of an exchange's response. */
export function resultOf<T>(name: string): T {
  const body = exchange(name).response.body;
  if (!body || body.result === undefined) throw new Error(`${name} answers no result`);
  return body.result as T;
}

/** The error of an exchange's response. */
export function errorOf(name: string): JsonRpcError {
  const body = exchange(name).response.body;
  if (!body || body.error === undefined) throw new Error(`${name} answers no error`);
  return body.error;
}

/** The events of a thread stream's fixture. */
export function eventsOf(name: string): ThreadEvent[] {
  return eventsOfFixture<ThreadEvent>(fixture(name));
}

/** A copy, so a test may change it. */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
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

export interface Script {
  frames: unknown[];
  then: 'drop' | 'stay';
}

/**
 * A stream transport that plays a script per connection: `scripts[i]` says
 * what the i-th connection sends, given the cursor it was opened with. Each
 * frame is sent as a thread event (its `cursor` is the SSE id), whatever it is.
 */
export function scripted(scripts: ((cursor: string | undefined) => Script)[]): { stream: StreamTransport; opened: (string | undefined)[] } {
  const opened: (string | undefined)[] = [];
  const stream: StreamTransport = (request, sink) => {
    const body = JSON.parse(request.body) as { params?: { cursor?: string } };
    const cursor = body.params?.cursor;
    const script = scripts[opened.length];
    opened.push(cursor);
    let closed = false;
    void Promise.resolve().then(() => {
      if (closed) return;
      sink.onOpen?.({ status: 200 });
      const { frames, then }: Script = script ? script(cursor) : { frames: [], then: 'stay' };
      for (const frame of frames) {
        if (closed) return;
        const id = (frame as { cursor?: unknown }).cursor;
        sink.onFrame({ ...(typeof id === 'string' ? { id } : {}), data: JSON.stringify({ jsonrpc: '2.0', id: 1, result: frame }) });
      }
      if (then === 'drop' && !closed) sink.onClose();
    });
    return { close() { closed = true; } };
  };
  return { stream, opened };
}
