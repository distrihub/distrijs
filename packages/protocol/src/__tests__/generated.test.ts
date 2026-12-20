import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { accepts, CONTROL_SCHEMAS, inspect, METHOD_SCHEMAS, parse, parseExtensionsHeader, taskSchema, messageSchema, type Message } from '../index';
import { TYPE_SCHEMAS } from '../mock';
import { fixtureNames, readJson, SCHEMA_DIR, valueOf } from './helpers';

/**
 * The wire types are what canopy's JSON Schema says, at the pinned commit. The
 * generator is run as it ships; nothing here is skipped.
 */
const script = join(SCHEMA_DIR, '..', 'scripts', 'generate-types.mjs');
const generated = join(SCHEMA_DIR, '..', 'src', 'generated');
const work = mkdtempSync(join(tmpdir(), 'distri-generated-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

/** A copy of the schema with one file changed. */
function changed(name: string, file: string, change: (schema: Record<string, never>) => void): string {
  const dir = join(work, name);
  cpSync(SCHEMA_DIR, dir, { recursive: true });
  const schema = readJson<Record<string, never>>(join(dir, file));
  change(schema);
  writeFileSync(join(dir, file), JSON.stringify(schema));
  return dir;
}

describe('the generated types', { timeout: 30_000 }, () => {
  it('are what the schema says now', () => {
    expect(execFileSync(process.execPath, [script, '--check'], { encoding: 'utf8' })).toMatch(/are what the schema says/);
  });

  it('are found stale when one was edited by hand, and when the schema moved without them', () => {
    const edited = join(work, 'edited');
    cpSync(generated, edited, { recursive: true });
    appendFileSync(join(edited, 'wire.ts'), '// by hand\n');
    const byHand = run('--check', '--out', edited);
    expect([byHand.status, byHand.stderr]).toEqual([1, expect.stringMatching(/stale: wire\.ts\./)]);

    const schema = changed('moved', 'MarkReadResponse.json', (answer) => { (answer.properties as Record<string, unknown>).colour = { type: 'string' }; });
    const moved = run('--check', '--schema', schema);
    expect([moved.status, moved.stderr]).toEqual([1, expect.stringMatching(/stale: wire\.ts\./)]);
    expect(run('--schema', schema, '--out', join(work, 'out')).stderr).toBe('');
    expect(readFileSync(join(work, 'out', 'wire.ts'), 'utf8')).toMatch(/interface MarkReadResult \{[^}]*colour\?: string;/);
  });

  it('a form of schema the generator does not know stops it, so nothing of the contract is lost in silence', () => {
    const odd = run('--schema', changed('odd', 'Team.json', (team) => { (team.properties as Record<string, unknown>).name = { type: 'string', pattern: '^a' }; }), '--out', join(work, 'never'));
    expect([odd.status, odd.stderr]).toEqual([1, 'generate-types: Team.name: the keyword "pattern" is not known here\n']);
    // Two files that say two things of one type.
    const two = run('--schema', changed('two', 'Team.json', (team) => { (team as unknown as { required: string[] }).required = ['id']; }), '--out', join(work, 'never'));
    expect([two.status, two.stderr]).toEqual([1, expect.stringMatching(/Team is one thing in its own file and another in methods\.json/)]);
    // An exception for A2A that the schema no longer needs.
    const needless = run('--schema', changed('needless', 'AgentExtension.json', (e) => { (e as unknown as { required: string[] }).required = []; }), '--out', join(work, 'never'));
    expect([needless.status, needless.stderr]).toEqual([1, expect.stringMatching(/AgentExtension\.uri/)]);
  });

  it('stops the day the schema has what is written by hand here', () => {
    const run1 = (name: string, file: string, change: (schema: Record<string, never>) => void) => {
      const { status, stderr } = run('--schema', changed(name, file, change), '--out', join(work, 'never'));
      return [status, stderr];
    };
    const add = (key: string, value: unknown) => (schema: Record<string, never>) => { (schema.properties as Record<string, unknown>)[key] = value; };
    expect(run1('card', 'AgentCard.json', add('skills', { items: { type: 'string' }, type: 'array' }))).toEqual([1, expect.stringMatching(/AgentCard: the schema has more or less of it than capabilities, name/)]);
    expect(run1('capabilities', 'AgentCard.json', (card) => { (card as unknown as { $defs: { AgentCapabilities: { properties: Record<string, unknown> } } }).$defs.AgentCapabilities.properties.streaming = { type: 'boolean' }; }))
      .toEqual([1, expect.stringMatching(/AgentCapabilities: the schema has more or less/)]);
    expect(run1('configuration', 'SendMessageRequest.json', (request) => {
      add('configuration', { $ref: '#/$defs/Configuration' })(request);
      (request.$defs as Record<string, unknown>).Configuration = { type: 'object', properties: { historyLength: { type: 'integer' } } };
    })).toEqual([1, expect.stringMatching(/SendMessageRequest\.configuration: the schema types it now/)]);
    const dir = changed('cancel', 'Team.json', () => undefined);
    writeFileSync(join(dir, 'CancelTaskRequest.json'), JSON.stringify({ title: 'CancelTaskRequest', type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }));
    expect(run('--schema', dir, '--out', join(work, 'never')).stderr).toMatch(/CancelTaskRequest: the schema has it now/);
  });

  it('every file of the schema has its type here, and every control method its params and result', () => {
    const files = fixtureNames(SCHEMA_DIR).filter((name) => name !== 'methods');
    expect(files).toHaveLength(78);
    expect(files.filter((name) => TYPE_SCHEMAS[name] === undefined)).toEqual([]);
    const listed = readJson<{ methods: { name: string }[] }>(join(SCHEMA_DIR, 'methods.json')).methods.map((m) => m.name);
    expect(Object.keys(CONTROL_SCHEMAS).sort()).toEqual(listed.sort());
    // Each request the schema has is a method's here, and is that method's params.
    const named = files.filter((name) => name.endsWith('Request') && !['AskRequest', 'DeliveryRequest'].includes(name)).map((name) => name.replace(/Request$/, ''));
    expect(named.filter((name) => !(name in METHOD_SCHEMAS))).toEqual([]);
  });
});

describe('what the types hold a value to', () => {
  it('a number the contract has from 0 is refused below it, and a word it does not have is refused', () => {
    const thread = { id: 't', kind: 'channel', name: 'x', lastSeq: 1, closed: false };
    expect(accepts(TYPE_SCHEMAS.Thread, thread)).toBe(true);
    expect(() => parse(TYPE_SCHEMAS.Thread, { ...thread, lastSeq: -1 })).toThrow(/lastSeq: expected a whole number from 0, got -1/);
    expect(accepts(TYPE_SCHEMAS.Elicitation, { elicitationId: 'e', state: 'ELICITATION_STATE_UNSPECIFIED' })).toBe(false);
  });

  it('a plain A2A agent may leave out a task\'s context, as a2a.proto says, though canopy\'s schema does not', () => {
    expect(accepts(taskSchema, { id: 't', status: { state: 'TASK_STATE_COMPLETED' } })).toBe(true);
  });

  it('an extension\'s data in metadata is read when asked, and never costs a client the message', () => {
    const uri = parseExtensionsHeader('https://distri.dev/a2a/extensions/sender/v1')[0];
    const broken: Message = { ...valueOf<Message>('ext-sender.present'), metadata: { [uri]: { id: 7 } } };
    expect(parse(messageSchema, broken)).toBe(broken);
    expect(() => inspect(messageSchema, broken)).toThrow(/metadata\[https:\/\/distri\.dev\/a2a\/extensions\/sender\/v1\]/);
  });
});
