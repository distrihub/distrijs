import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFixture } from '../mock';
import { digestOf, fixtureNames, loadLocal, loadShared, PIN_FILE, readJson, SHARED_DIR, type FixtureSource } from './helpers';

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
 * Places where the one set, at the pinned commit, is wrong by CONTRACT.md
 * revision 2 and this package is right: each is `<file>: <what the reader
 * says>`, exactly as the check below words it. The package is not bent to
 * fit; the entry goes when the pin moves to a commit that fixes it. Empty is
 * the state to be in.
 */
const WRONG_BY_REVISION_2: string[] = [];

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

describe('the one fixture set, at the pinned commit', () => {
  it('the pin names a commit, and the vendored copy is that commit\'s, whole and not edited by hand', () => {
    expect(pin.repository).toBe('distrihub/canopy');
    expect(pin.path).toBe('crates/shared/fixtures');
    expect(pin.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(SHARED_DIR, '_source.json')), 'fixtures/shared is missing: run pnpm fixtures:fetch').toBe(true);
    const header = readJson<FixtureSource>(join(SHARED_DIR, '_source.json'));
    expect(header.commit, 'the pin moved without the copy: run pnpm fixtures:fetch').toBe(pin.commit);
    expect(fixtureNames(SHARED_DIR).length).toBe(header.files);
    expect(header.files).toBeGreaterThan(80);
    expect(digestOf(SHARED_DIR), 'a vendored fixture was changed by hand: run pnpm fixtures:fetch').toBe(header.sha256);
  });

  it('every file fits these types, with no key they do not name', () => {
    expect(disagreements()).toEqual(WRONG_BY_REVISION_2);
  });

  it.each(Object.keys(loadShared()))('%s serialises back to the same JSON', (name) => {
    const text = JSON.stringify(loadShared()[name]);
    const value: unknown = JSON.parse(text);
    try {
      readFixture(name, value);
    } catch {
      // Whether it fits is the test above; here, that reading changes nothing.
    }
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
    expect(readFixture(name, value).unknown).toEqual([]);
    expect(JSON.stringify(value)).toBe(text);
  });
});
