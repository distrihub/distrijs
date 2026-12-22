import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isKnownChangeType } from '../index';
import { readFixture } from '../mock';
import { digestOf, fixtureNames, loadLocal, loadShared, PIN_FILE, readJson, SCHEMA_DIR, SHARED_DIR, type FixtureSource } from './helpers';

/**
 * The one fixture set. `crates/shared/fixtures` of distrihub/canopy is the
 * source of truth for both halves of the protocol; this package keeps a copy
 * of it at the commit `shared-fixtures.json` records (`pnpm fixtures:fetch`
 * writes the copy) and reads every file of it with its own types.
 *
 * Never skipped: there is no switch, no environment variable and no network
 * here. A missing or stale copy fails; so does a copy edited by hand.
 */
const pin = readJson<FixtureSource>(PIN_FILE);

/**
 * What the reader says of the one set, exactly. The one fixture that does not
 * fit does so on purpose: a send with keys only the hub writes, which a client
 * never sends and the hub drops. It is read like the rest, and canopy's own
 * schema test expects the same of it.
 */
const DELIVERY = 'https://distri.dev/a2a/extensions/delivery/v1';
const FORGED = ['state', 'counts'].map((key) => `forged.hub-set-keys: the key value.metadata[${DELIVERY}].${key} is not in the TypeScript type (SendMessageRequest)`);

function disagreements(): string[] {
  const found: string[] = [];
  for (const [name, value] of Object.entries(loadShared())) {
    try {
      const report = readFixture(name, value);
      for (const path of report.unknown) found.push(`${name}: the key ${path} is not in the TypeScript type (${report.kind})`);
    } catch (error) {
      found.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return found;
}

/** The types of change in a set of fixtures that this version does not know: wherever an event of a thread is, as a value or on a stream. */
function unknownChanges(fixtures: Record<string, unknown>): string[] {
  const found: string[] = [];
  const walk = (name: string, value: unknown) => {
    if (typeof value !== 'object' || value === null) return;
    const { type, change } = value as { type?: unknown; change?: { type?: unknown } };
    if (type === 'Change') found.push(...unknownIn(name, (value as { value?: { type?: unknown } }).value));
    found.push(...unknownIn(name, change));
    for (const inner of Object.values(value)) walk(name, inner);
  };
  for (const [name, value] of Object.entries(fixtures)) walk(name, value);
  return found;
}
function unknownIn(name: string, change: { type?: unknown } | undefined): string[] {
  return typeof change?.type === 'string' && !isKnownChangeType(change.type) ? [`${name}: ${change.type}`] : [];
}

describe('the one fixture set, at the pinned commit', () => {
  it('has no change of a type this version does not know: a reader lets one through, so a new one must be noticed here', () => {
    expect(unknownChanges(loadShared())).toEqual([]);
    // The local case of such a change shows that this finds one; so does a bare Change, and one on a stream.
    expect(unknownChanges(loadLocal())).toHaveLength(1);
    const change = { type: 'message_starred' };
    expect(unknownChanges({ a: { type: 'Change', value: change }, b: { response: { events: [{ data: { result: { change } } }] } } })).toEqual(['a: message_starred', 'b: message_starred']);
  });

  it.each([[SHARED_DIR, pin.path, 108], [SCHEMA_DIR, pin.schemaPath, 79]])('the copy in %s is the pinned commit\'s, whole and not edited by hand', (dir, path, atLeast) => {
    expect(pin.repository).toBe('distrihub/canopy');
    expect([pin.path, pin.schemaPath]).toEqual(['crates/shared/fixtures', 'crates/shared/schema']);
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(dir, '_source.json')), 'the copy is missing: run pnpm fixtures:fetch').toBe(true);
    const header = readJson<FixtureSource>(join(dir, '_source.json'));
    expect(header.path).toBe(path);
    expect(header.commit, 'the pin moved without the copy: run pnpm fixtures:fetch').toBe(pin.commit);
    expect(fixtureNames(dir).length).toBe(header.files);
    expect(header.files).toBeGreaterThanOrEqual(atLeast);
    expect(digestOf(dir), 'a vendored file was changed by hand: run pnpm fixtures:fetch').toBe(header.sha256);
  });

  it('every file fits these types, extensions and all, with no key they do not name', () => {
    expect(disagreements()).toEqual(FORGED);
  });

  it.each(Object.keys(loadShared()))('%s serialises back to the same JSON', (name) => {
    const text = JSON.stringify(loadShared()[name]);
    const value: unknown = JSON.parse(text);
    readFixture(name, value);
    expect(JSON.stringify(value)).toBe(text);
  });
});

describe('the cases the one set does not have yet', () => {
  const local = loadLocal();

  it('are named <area>.<case>, and none has the name of a shared one', () => {
    const shared = new Set(Object.keys(loadShared()));
    for (const name of Object.keys(local)) {
      expect(name).toMatch(/^[a-z0-9-]+\.[a-z0-9-]+$/);
      expect(shared.has(name), `${name} is in the shared set now: delete the local copy`).toBe(false);
    }
  });

  it.each(Object.keys(local))('%s is in the shared format, fits its type whole, and serialises back the same', (name) => {
    const text = JSON.stringify(local[name]);
    const value: unknown = JSON.parse(text);
    if (name === 'control.thread-set-null-refused') {
      // Its params are wrong on purpose: the types refuse what the hub refuses, by the same field.
      expect(() => readFixture(name, value)).toThrow(/request\.body\.params\.name: expected a string, got null/);
      return;
    }
    expect(readFixture(name, value).unknown).toEqual([]);
    expect(JSON.stringify(value)).toBe(text);
  });
});
