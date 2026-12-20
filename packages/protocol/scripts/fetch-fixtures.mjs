#!/usr/bin/env node
/**
 * The contract's files: the one set of fixtures and the JSON Schema of every
 * type, both in distrihub/canopy, read here at one pinned commit.
 *
 * `shared-fixtures.json` is the one file that records the commit. This script
 * fetches both folders at that commit and vendors a copy of each, so the tests
 * and the generator run offline: the fixtures under `fixtures/shared/`, the
 * schema under `schema/`. Each copy has a header, `_source.json`: the commit it
 * came from and a digest of its files. After a fetch the types are generated
 * again (`scripts/generate-types.mjs`).
 *
 *   node scripts/fetch-fixtures.mjs                    fetch at the pinned commit, vendor, generate
 *   node scripts/fetch-fixtures.mjs --commit <sha>     pin that commit, then the same
 *   node scripts/fetch-fixtures.mjs --branch <name>    pin that branch's head, then the same
 *   node scripts/fetch-fixtures.mjs --from <checkout>  read the commit from a local clone of canopy, not the network
 *   node scripts/fetch-fixtures.mjs --check            no network: both copies are whole and are the pinned commit's
 *
 * `DISTRI_CANOPY_DIR` is `--from` as an environment variable. The vendored
 * files are never edited by hand: `--check` (and the test suite) fails if they
 * were, or if the pin moved without the copies.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pinFile = join(root, 'shared-fixtures.json');

/** What is fetched: its folder in canopy (a key of the pin) and where the copy goes. */
const COPIES = [
  { what: 'fixtures', key: 'path', dir: join(root, 'fixtures', 'shared') },
  { what: 'schema files', key: 'schemaPath', dir: join(root, 'schema') },
];

function fail(message) {
  console.error(`fetch-fixtures: ${message}`);
  process.exit(1);
}

function args() {
  const out = { check: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') out.check = true;
    else if (arg === '--commit' || arg === '--branch' || arg === '--from') {
      const value = argv[i + 1];
      if (!value) fail(`${arg} needs a value`);
      out[arg.slice(2)] = value;
      i += 1;
    } else fail(`unknown argument ${arg}`);
  }
  out.from ??= process.env.DISTRI_CANOPY_DIR;
  return out;
}

const git = (cwd, ...rest) => execFileSync('git', ['-C', cwd, ...rest], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });

/** The names of a copy's files, sorted: every `*.json` but the header. */
function filesOf(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
}

/** One digest over every file's name and bytes, in name order. */
export function digestOf(dir) {
  const hash = createHash('sha256');
  for (const file of filesOf(dir)) {
    hash.update(file);
    hash.update('\0');
    hash.update(readFileSync(join(dir, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function check(pin) {
  for (const { what, dir } of COPIES) {
    const headerFile = join(dir, '_source.json');
    if (!existsSync(headerFile)) fail(`no vendored copy at ${dir}: run pnpm fixtures:fetch`);
    const header = JSON.parse(readFileSync(headerFile, 'utf8'));
    if (header.commit !== pin.commit) fail(`the vendored ${what} are of ${header.commit}, the pin says ${pin.commit}: run pnpm fixtures:fetch`);
    const files = filesOf(dir);
    if (files.length !== header.files) fail(`the vendored copy holds ${files.length} ${what}, its header says ${header.files}: run pnpm fixtures:fetch`);
    const digest = digestOf(dir);
    if (digest !== header.sha256) fail(`the vendored ${what} were changed by hand (digest ${digest}, header ${header.sha256}): run pnpm fixtures:fetch`);
    console.log(`fetch-fixtures: ${files.length} ${what} of ${pin.repository}@${pin.commit.slice(0, 12)}, whole`);
  }
}

function vendor(repo, ref, pin, commit, { what, key, dir }) {
  const path = pin[key];
  const names = git(repo, 'ls-tree', '--name-only', `${ref}:${path}`).split('\n').filter((f) => f.endsWith('.json')).sort();
  if (names.length === 0) fail(`${pin.repository}@${commit} has no ${what} at ${path}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const name of names) {
    if (name.includes('/') || name.startsWith('_')) fail(`unexpected file name ${name}`);
    const bytes = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${ref}:${path}/${name}`], { maxBuffer: 256 * 1024 * 1024 });
    JSON.parse(bytes.toString('utf8'));
    writeFileSync(join(dir, name), bytes);
  }
  writeFileSync(join(dir, '_source.json'), `${JSON.stringify({
    note: `A vendored copy of canopy's ${what}. Never edited by hand: pnpm fixtures:fetch writes it.`,
    repository: pin.repository,
    path,
    commit,
    files: names.length,
    sha256: digestOf(dir),
  }, null, 2)}\n`);
  console.log(`fetch-fixtures: vendored ${names.length} ${what} of ${pin.repository}@${commit.slice(0, 12)}`);
}

function main() {
  const options = args();
  const pin = JSON.parse(readFileSync(pinFile, 'utf8'));
  if (options.check) return check(pin);

  const url = `https://github.com/${pin.repository}.git`;
  let commit = options.commit ?? pin.commit;
  if (options.branch) {
    commit = options.from
      ? git(options.from, 'rev-parse', `origin/${options.branch}^{commit}`).trim()
      : (execFileSync('git', ['ls-remote', url, `refs/heads/${options.branch}`], { encoding: 'utf8' }).split(/\s/)[0] ?? '');
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) fail(`"${commit}" is not a full commit id`);

  const work = mkdtempSync(join(tmpdir(), 'distri-fixtures-'));
  try {
    let repo = options.from;
    let ref = commit;
    if (!repo) {
      // The one commit, without its history and without the rest of the tree's blobs.
      repo = join(work, 'repo');
      mkdirSync(repo);
      git(repo, 'init', '-q');
      git(repo, 'fetch', '-q', '--depth', '1', '--filter=blob:none', url, commit);
      ref = 'FETCH_HEAD';
      // The two folders' blobs in one request, not one request a file.
      git(repo, 'checkout', '-q', ref, '--', ...COPIES.map((c) => pin[c.key]));
    }
    for (const copy of COPIES) vendor(repo, ref, pin, commit, copy);
    if (commit !== pin.commit) writeFileSync(pinFile, `${JSON.stringify({ ...pin, commit }, null, 2)}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  execFileSync(process.execPath, [join(root, 'scripts', 'generate-types.mjs')], { stdio: 'inherit' });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
