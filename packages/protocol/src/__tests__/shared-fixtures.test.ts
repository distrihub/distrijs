import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readFixture } from '../index';
import { loadFixtures } from './helpers';

/**
 * The other half's fixtures. The Rust core keeps the same kind of files
 * (`crates/shared/fixtures/<area>.<case>.json`). Point this at a checkout of
 * them and every file is read with these types; each one that does not fit, or
 * that carries a key these types do not name, is listed.
 *
 *   DISTRI_SHARED_FIXTURES=/path/to/crates/shared/fixtures pnpm test
 */
const dir = process.env.DISTRI_SHARED_FIXTURES;

describe.skipIf(!dir)('the shared fixtures of the Rust core', () => {
  it('every file fits these types, with no key they do not name', () => {
    expect(existsSync(dir ?? '')).toBe(true);
    const disagreements: string[] = [];
    const all = loadFixtures(dir);
    for (const [name, value] of Object.entries(all)) {
      try {
        const report = readFixture(name, value);
        for (const path of report.unknown) disagreements.push(`${name}: the key ${path} is not in the TypeScript type (${report.kind})`);
      } catch (error) {
        disagreements.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    expect(Object.keys(all).length).toBeGreaterThan(0);
    expect(disagreements).toEqual([]);
  });
});
