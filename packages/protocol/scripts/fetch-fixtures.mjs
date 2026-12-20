#!/usr/bin/env node
/**
 * The shared fixtures: one set, in distrihub/canopy, read here at a pinned commit.
 *
 * `shared-fixtures.json` is the one file that records the commit. This script
 * fetches `crates/shared/fixtures` at that commit and vendors a copy under
 * `fixtures/shared/`, so the tests run offline; `fixtures/shared/_source.json`
 * is the copy's header: the commit it came from and a digest of its files.
 *
 *   node scripts/fetch-fixtures.mjs                    fetch at the pinned commit, vendor
 *   node scripts/fetch-fixtures.mjs --commit <sha>     pin that commit, then the same
 *   node scripts/fetch-fixtures.mjs --branch <name>    pin that branch's head, then the same
 *   node scripts/fetch-fixtures.mjs --from <checkout>  read the commit from a local clone of canopy, not the network
 *   node scripts/fetch-fixtures.mjs --check            no network: the vendored copy is whole and is the pinned commit's
 *
 * `DISTRI_CANOPY_DIR` is `--from` as an environment variable. The vendored
 * files are never edited by hand: `--check` (and the test suite) fails if they
 * were, or if the pin moved without the copy.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pinFile = join(root, 'shared-fixtures.json');
const vendored = join(root, 'fixtures', 'shared');
const headerFile = join(vendored, '_source.json');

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

/** The names of the vendored fixtures, sorted: every `*.json` but the header. */
function fixtureFiles(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
}

/** One digest over every file's name and bytes, in name order. */
export function digestOf(dir) {
  const hash = createHash('sha256');
  for (const file of fixtureFiles(dir)) {
    hash.update(file);
    hash.update('\0');
    hash.update(readFileSync(join(dir, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function check(pin) {
  if (!existsSync(headerFile)) fail(`no vendored copy at ${vendored}: run pnpm fixtures:fetch`);
  const header = JSON.parse(readFileSync(headerFile, 'utf8'));
  if (header.commit !== pin.commit) fail(`the vendored copy is of ${header.commit}, the pin says ${pin.commit}: run pnpm fixtures:fetch`);
  const files = fixtureFiles(vendored);
  if (files.length !== header.files) fail(`the vendored copy holds ${files.length} files, its header says ${header.files}: run pnpm fixtures:fetch`);
  const digest = digestOf(vendored);
  if (digest !== header.sha256) fail(`the vendored copy was changed by hand (digest ${digest}, header ${header.sha256}): run pnpm fixtures:fetch`);
  console.log(`fetch-fixtures: ${files.length} fixtures of ${pin.repository}@${pin.commit.slice(0, 12)}, whole`);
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
    }
    const names = git(repo, 'ls-tree', '--name-only', `${ref}:${pin.path}`).split('\n').filter((f) => f.endsWith('.json')).sort();
    if (names.length === 0) fail(`${pin.repository}@${commit} has no fixtures at ${pin.path}`);
    rmSync(vendored, { recursive: true, force: true });
    mkdirSync(vendored, { recursive: true });
    for (const name of names) {
      if (name.includes('/') || name.startsWith('_')) fail(`unexpected fixture name ${name}`);
      const bytes = execFileSync('git', ['-C', repo, 'cat-file', 'blob', `${ref}:${pin.path}/${name}`], { maxBuffer: 256 * 1024 * 1024 });
      JSON.parse(bytes.toString('utf8'));
      writeFileSync(join(vendored, name), bytes);
    }
    writeFileSync(headerFile, `${JSON.stringify({
      note: 'A vendored copy of the one fixture set. Never edited by hand: pnpm fixtures:fetch writes it.',
      repository: pin.repository,
      path: pin.path,
      commit,
      files: names.length,
      sha256: digestOf(vendored),
    }, null, 2)}\n`);
    if (commit !== pin.commit) writeFileSync(pinFile, `${JSON.stringify({ ...pin, commit }, null, 2)}\n`);
    console.log(`fetch-fixtures: vendored ${names.length} fixtures of ${pin.repository}@${commit.slice(0, 12)} into fixtures/shared`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
