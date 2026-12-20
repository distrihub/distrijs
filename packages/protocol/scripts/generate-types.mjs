#!/usr/bin/env node
/**
 * Writes the wire types from the contract's JSON Schema.
 *
 * In: `schema/`, the vendored copy of canopy's `crates/shared/schema` at the
 * commit `shared-fixtures.json` pins: a file per type, and `methods.json`, the
 * control methods with the schemas of their params and results.
 * Out: `src/generated/wire.ts` and `src/generated/control.ts`. For each type an
 * interface, and a runtime `Schema` of it which the compiler holds to the same
 * keys; for each word list a const array, its union and its schema.
 *
 *   node scripts/generate-types.mjs            write them
 *   node scripts/generate-types.mjs --check    fail when what is there is not what would be written
 *   --schema <dir>, --out <dir>                other folders (the tests use them)
 *
 * It understands the JSON Schema that canopy writes and nothing more: a keyword
 * or a form it does not know stops it, so nothing of the contract is lost in
 * silence. The rules:
 *
 * - An optional field is written in the schema as "or null". The contract says
 *   an absent field is not written, never null, so the type is `field?: T`.
 * - An id is an opaque string and has no type of its own; a time is an RFC 3339
 *   string and its form is not checked.
 * - A key the type does not name is kept and reported, not refused
 *   (`src/schema.ts`), as the Rust types read past one.
 * - What sits in an A2A object's `metadata` stays an open JSON object in the
 *   type: the views of `src/extensions.ts` read it. Its schema knows each
 *   payload under its URI, and checks it only when asked (`inspect`).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── What this package calls things ───────────────────────────────────────────

/** The package's name for a type, where it is not the schema's. */
const TYPE_NAMES = {
  Sender: 'SenderData',
  ThreadMeta: 'ThreadMessageData',
  Addressing: 'AddressingData',
  DeliveryRequest: 'DeliveryRequestData',
  TaskDelivery: 'DeliveryTaskData',
  DeliveryParams: 'DeliveryCardParams',
  Mode: 'DeliveryMode',
  Notify: 'NotifyMode',
  Revisions: 'RevisionsData',
  Labels: 'LabelsData',
  ElicitationTaskMetadata: 'ElicitationTaskData',
  ElicitationMessageMetadata: 'ElicitationReplyData',
  StructuredInput: 'StructuredInputData',
  Error: 'ErrorShape',
  // The extension methods' requests and answers.
  ...Object.fromEntries(['ListThreads', 'GetThread', 'ListMembers', 'ListMessages', 'LeaveThread', 'SetTyping', 'SubscribeToThread', 'MarkRead', 'GetReadState', 'ListDeliveries', 'EditMessage', 'DeleteMessage', 'React', 'Pin']
    .flatMap((m) => [[`${m}Request`, `${m}Params`], [`${m}Response`, `${m}Result`]])),
  // Control.
  Show: 'ControlShowParams',
  Rm: 'ControlRemoveParams',
  ThreadMemberParams: 'ThreadAddMember',
  Guard: 'MethodGuard',
  ...Object.fromEntries(['Assistant', 'Effect', 'Key', 'KeyScope', 'LeadRule', 'Need', 'On', 'Org', 'Permission', 'Record', 'Session', 'Unless', 'When'].map((n) => [n, `Guard${n}`])),
};

/** The name of a type's runtime schema, where it is not its type's name with `Schema` after it (a renamed type's without `Data`). */
const SCHEMA_NAMES = { Ask: 'askRowSchema' };

/** The const array of a word list. */
const LIST_NAMES = {
  Role: 'ROLES', TaskState: 'TASK_STATES', SenderKind: 'SENDER_KINDS', Standing: 'STANDINGS', TargetKind: 'TARGET_KINDS',
  MessageKind: 'MESSAGE_KINDS', Mode: 'DELIVERY_MODES', Notify: 'NOTIFY_MODES', DeliveryState: 'DELIVERY_STATES',
  ElicitationState: 'ELICITATION_STATES', Outcome: 'OUTCOMES', StructuredInputType: 'STRUCTURED_INPUT_TYPES',
  MemberKind: 'MEMBER_KINDS', ThreadKind: 'THREAD_KINDS', ThreadRole: 'THREAD_ROLES', Level: 'LEVELS',
};

/** A list whose order means something here; the schema puts the words that have no description first. */
const LIST_ORDER = { DeliveryState: ['queued', 'delivered', 'interrupted', 'read', 'rejected'] };

/**
 * Types the schema holds only a part of, and the keys it has of each. They are
 * written by hand in `src/a2a.ts`, from `a2a.proto`; nothing is generated for
 * them. The day the schema has more of one, the generator stops: the type is
 * canopy's to say then, and the one by hand goes.
 */
const BY_HAND = { AgentCard: ['capabilities', 'name'], AgentCapabilities: ['extensions'] };

/** Types written by hand in `src/a2a.ts` because the schema has none of them. One that turns up there stops the generator too. */
const NOT_IN_SCHEMA = [
  'AgentCardSignature', 'AgentInterface', 'AgentProvider', 'AgentSkill', 'AuthenticationInfo', 'CancelTaskRequest',
  'DeleteTaskPushNotificationConfigRequest', 'GetExtendedAgentCardRequest', 'GetTaskPushNotificationConfigRequest',
  'ListTaskPushNotificationConfigsRequest', 'ListTaskPushNotificationConfigsResponse', 'SecurityRequirement',
  'SendMessageConfiguration', 'SubscribeToTaskRequest', 'TaskPushNotificationConfig',
];

/** Fields the schema has as an open object and `src/a2a.ts` types by hand. The day the schema types one, the generator stops. */
const OPEN_IN_SCHEMA = ['SendMessageRequest.configuration'];

/**
 * Fields the schema requires and `a2a.proto` at v1.0.1, A2A's normative
 * definition (CONTRACT.md, "Layers"), does not: a plain A2A agent may leave
 * them out. One the schema no longer requires stops the generator.
 */
const OPTIONAL_IN_A2A = { Task: ['contextId'], AgentExtension: ['uri'] };

/** The envelopes around the rows of a list: generic in the row. */
const GENERIC = { Paged: 'items', Many: 'items' };

// ── Reading the schema ───────────────────────────────────────────────────────

class Unknown extends Error {}

const KEYWORDS = new Set([
  '$defs', '$ref', '$schema', 'additionalProperties', 'anyOf', 'const', 'contentEncoding', 'default', 'description', 'enum',
  'format', 'items', 'maximum', 'minimum', 'oneOf', 'properties', 'required', 'title', 'type', 'unevaluatedProperties',
]);

function known(schema, at) {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) throw new Unknown(`${at}: not a schema`);
  for (const key of Object.keys(schema)) if (!KEYWORDS.has(key)) throw new Unknown(`${at}: the keyword "${key}" is not known here`);
  return schema;
}

/** `schema` without its "or null", and whether it had one. */
function withoutNull(schema) {
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t) => t !== 'null');
    if (types.length !== 1) return undefined;
    return { schema: { ...schema, type: types[0] }, nullable: types.length < schema.type.length };
  }
  if (schema.anyOf) {
    const rest = schema.anyOf.filter((s) => s.type !== 'null');
    if (rest.length !== 1 || rest.length === schema.anyOf.length) return undefined;
    return { schema: rest[0], nullable: true };
  }
  return { schema, nullable: false };
}

/** The words of a string enum with what each means; `undefined` when it is no word list. */
function wordsOf(schema) {
  if (schema.type === 'string' && schema.enum) return schema.enum.map((word) => ({ word }));
  if (!schema.oneOf || schema.type === 'object') return undefined;
  const words = [];
  for (const branch of schema.oneOf) {
    if (branch.type !== 'string') return undefined;
    if (branch.enum) words.push(...branch.enum.map((word) => ({ word })));
    else if (typeof branch.const === 'string') words.push({ word: branch.const, about: branch.description });
    else return undefined;
  }
  return words;
}

const isAlias = (schema) => schema.type === 'string' && !schema.enum && schema.const === undefined;

const lower = (name) => name[0].toLowerCase() + name.slice(1);
const upperSnake = (name) => name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
const quote = (text) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const key = (name) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name));

function doc(text, indent = '') {
  if (!text) return '';
  const lines = text.replace(/\*\//g, '* /').split('\n').map((l) => l.trimEnd());
  return lines.length === 1 ? `${indent}/** ${lines[0]} */\n` : `${indent}/**\n${lines.map((l) => `${indent} *${l ? ` ${l}` : ''}\n`).join('')}${indent} */\n`;
}

/**
 * One output file. `defs` are the types it may name; a declaration is made
 * once, and a second schema of the same name must say the same.
 */
class Output {
  /** @param {Output} [base] types already written to another file, to import from there */
  constructor(base) {
    this.base = base;
    /** Schema name to `{ deps, code, body }`. */
    this.made = new Map();
    this.imports = new Set();
    this.helpers = new Set();
    this.types = new Set();
    this.relaxed = new Set();
    /** The fields of `OPEN_IN_SCHEMA` met. */
    this.seen = new Set();
  }

  typeName(name) { return TYPE_NAMES[name] ?? name; }
  schemaName(name) {
    const renamed = TYPE_NAMES[name]?.replace(/Data$/, '');
    return SCHEMA_NAMES[name] ?? `${lower(renamed ?? name)}Schema`;
  }

  helper(name) { this.helpers.add(name); return name; }
  jsonType(name) { this.types.add(name); return name; }

  /** The TypeScript type and the runtime schema of a schema that has no name. */
  expr(schema, at, scope) {
    if (schema === true) return { ts: this.jsonType('JsonValue'), rt: this.helper('json'), deps: [] };
    known(schema, at);
    if (schema.$ref) {
      const name = schema.$ref.replace('#/$defs/', '');
      const def = scope[name];
      if (!def) throw new Unknown(`${at}: no definition of ${schema.$ref}`);
      if (isAlias(def)) return { ts: 'string', rt: this.helper('str'), deps: [] };
      this.declare(name, def, scope);
      if (name.endsWith('Metadata') && this.isOpen(def)) return { ts: this.jsonType('Metadata'), rt: this.schemaName(name), deps: [name] };
      return { ts: this.typeName(name), rt: this.schemaName(name), deps: [name] };
    }
    const type = schema.type;
    if (type === undefined && !schema.oneOf && !schema.anyOf) return { ts: this.jsonType('JsonValue'), rt: this.helper('json'), deps: [] };
    if (type === 'string' && !schema.enum) return { ts: 'string', rt: this.helper('str'), deps: [] };
    if (type === 'boolean') return { ts: 'boolean', rt: this.helper('bool'), deps: [] };
    if (type === 'integer') {
      if (schema.maximum !== undefined && schema.maximum !== Number.MAX_SAFE_INTEGER) throw new Unknown(`${at}: maximum ${schema.maximum}`);
      return { ts: 'number', rt: schema.minimum === undefined ? this.helper('int') : `${this.helper('whole')}(${schema.minimum})`, deps: [] };
    }
    if (type === 'array') {
      const item = this.expr(schema.items ?? true, `${at}[]`, scope);
      return { ts: `${item.ts}[]`, rt: `${this.helper('arr')}(${item.rt})`, deps: item.deps };
    }
    if (type === 'object' && !schema.properties && schema.additionalProperties === true) return { ts: this.jsonType('JsonObject'), rt: this.helper('struct'), deps: [] };
    throw new Unknown(`${at}: a form that has no name and is not known here: ${JSON.stringify(schema).slice(0, 200)}`);
  }

  /** An object open to any key: A2A's `metadata`. */
  isOpen(def) { return def.type === 'object' && def.properties !== undefined && def.additionalProperties === true; }

  fields(name, schema, scope, indent = '  ') {
    const required = new Set(schema.required ?? []);
    const loosened = new Set(OPTIONAL_IN_A2A[name] ?? []);
    const out = [];
    for (const [field, raw] of Object.entries(schema.properties ?? {})) {
      const at = `${name}.${field}`;
      const bare = raw === true ? { schema: true, nullable: false } : withoutNull(known(raw, at));
      if (!bare) throw new Unknown(`${at}: a choice of types is not known here`);
      if (bare.nullable && required.has(field)) throw new Unknown(`${at}: required, and may be null`);
      const value = this.expr(bare.schema, at, scope);
      if (OPEN_IN_SCHEMA.includes(at)) {
        if (value.ts !== 'JsonObject') throw new Unknown(`${at}: the schema types it now, so the type by hand goes (OPEN_IN_SCHEMA, src/a2a.ts)`);
        this.seen.add(at);
      }
      let optional = !required.has(field);
      if (loosened.has(field)) {
        if (optional) throw new Unknown(`${at}: the schema no longer requires it, so it needs no exception here (OPTIONAL_IN_A2A)`);
        optional = true;
        this.relaxed.add(at);
      }
      out.push({
        field,
        optional,
        deps: value.deps,
        ts: `${doc(raw.description, indent)}${indent}${key(field)}${optional ? '?' : ''}: ${value.ts};\n`,
        rt: `${indent}${key(field)}: ${optional ? `${this.helper('opt')}(${value.rt})` : value.rt},\n`,
        shape: `${field}${optional ? '?' : ''}:${value.ts}:${value.rt}`,
      });
    }
    // The fields that must be there first, then the rest, each in the schema's order (by name).
    return [...out.filter((f) => !f.optional), ...out.filter((f) => f.optional)];
  }

  declare(name, schema, scope) {
    if (BY_HAND[name]) throw new Unknown(`${name} is written by hand, and a generated type names it`);
    if (NOT_IN_SCHEMA.includes(name)) throw new Unknown(`${name}: the schema has it now, so the type by hand goes (NOT_IN_SCHEMA, src/a2a.ts)`);
    const type = this.typeName(name);
    const value = this.schemaName(name);
    if (this.base?.made.has(name)) {
      const fresh = new Output();
      fresh.declare(name, schema, scope);
      if (fresh.made.get(name).shape !== this.base.made.get(name).shape) throw new Unknown(`${name} is one thing in its own file and another in methods.json`);
      this.imports.add(`type ${type}`);
      this.imports.add(value);
      return;
    }
    const before = this.made.get(name);
    if (before && before.schema === schema) return;
    const made = this.declaration(name, type, value, known(schema, name), scope);
    if (before) {
      if (before.shape !== made.shape) throw new Unknown(`${name} is two things: ${before.shape} and ${made.shape}`);
      return;
    }
    this.made.set(name, { ...made, schema });
  }

  declaration(name, type, value, schema, scope) {
    const about = schema.description;
    const words = wordsOf(schema);
    if (words) {
      const list = LIST_NAMES[name] ?? `${upperSnake(type)}S`;
      let ordered = words;
      if (LIST_ORDER[name]) {
        ordered = LIST_ORDER[name].map((word) => words.find((w) => w.word === word));
        if (ordered.length !== words.length || ordered.includes(undefined)) throw new Unknown(`${name}: its words are not the ones this package orders (LIST_ORDER)`);
      }
      const told = words.some((w) => w.about) ? `${about ? `${about}\n\n` : ''}${ordered.map((w) => `- \`${w.word}\`${w.about ? `: ${w.about.replace(/\n/g, ' ')}` : ''}`).join('\n')}` : about;
      return {
        deps: [],
        shape: ordered.map((w) => w.word).join('|'),
        code: `export const ${list} = [${ordered.map((w) => quote(w.word)).join(', ')}] as const;\n${doc(told)}export type ${type} = (typeof ${list})[number];\nexport const ${value} = /* @__PURE__ */ ${this.helper('oneOf')}(${quote(type)}, ${list});\n`,
      };
    }
    if (schema.oneOf && schema.type !== 'object' && schema.oneOf.every((b) => b.properties?.kind?.const !== undefined)) return this.tagged(type, value, schema, scope);
    if (schema.type !== 'object' && !schema.oneOf) throw new Unknown(`${name}: not a form known here`);

    if (this.isOpen(schema)) {
      const fields = this.fields(name, schema, scope);
      if (fields.some((f) => !f.optional)) throw new Unknown(`${name}: an open object that requires a key`);
      this.jsonType('JsonObject'); this.jsonType('Schema');
      const entries = fields.map((f) => f.rt.replace(/: opt\((.*)\),\n$/, ': $1,\n')).join('');
      return { deps: fields.flatMap((f) => f.deps), shape: fields.map((f) => f.shape).join(';'), code: `${doc(`${about ? `${about}\n\n` : ''}An open object: the schema knows what sits under these keys, and lets every other through.`)}export const ${value}: Schema<JsonObject> = /* @__PURE__ */ ${this.helper('open')}(${quote(name)}, {\n${entries}});\n` };
    }
    if (!schema.properties && !schema.oneOf) {
      this.jsonType('Schema');
      if (typeof schema.additionalProperties === 'object') {
        const item = this.expr(schema.additionalProperties, `${name}{}`, scope);
        return { deps: item.deps, shape: `{}:${item.ts}`, code: `${doc(about)}export type ${type} = { [key: string]: ${item.ts} };\nexport const ${value}: Schema<${type}> = /* @__PURE__ */ ${this.helper('record')}(${quote(type)}, ${item.rt});\n` };
      }
      if (schema.additionalProperties !== false) throw new Unknown(`${name}: an object of which nothing is said`);
      return { deps: [], shape: '{}', code: `${doc(about)}export type ${type} = Record<string, never>;\nexport const ${value}: Schema<${type}> = /* @__PURE__ */ ${this.helper('obj')}<${type}>('{}', {});\n` };
    }

    // Branches that each require one key: a proto `oneof`. All the keys are optional and exactly one is there.
    const fields = this.fields(name, schema, scope);
    let exactlyOne;
    if (schema.oneOf) {
      const group = [];
      for (const branch of schema.oneOf) {
        known(branch, name);
        if (branch.required?.length !== 1) throw new Unknown(`${name}: a branch that does not require exactly one key`);
        group.push(branch.required[0]);
        if (branch.properties) {
          for (const f of this.fields(name, { properties: Object.fromEntries(Object.entries(branch.properties).map(([k, v]) => [k, { ...v, description: v.description ?? branch.description }])) }, scope)) fields.push(f);
        }
      }
      if (group.some((k) => !fields.some((f) => f.field === k && f.optional))) throw new Unknown(`${name}: a branch requires a key that is not there`);
      exactlyOne = group;
    }
    this.jsonType('Schema');
    const told = exactlyOne ? `${about ? `${about}\n\n` : ''}Exactly one of ${exactlyOne.map((k) => `\`${k}\``).join(', ')}.` : about;
    const options = exactlyOne ? `, { exactlyOne: [[${exactlyOne.map(quote).join(', ')}]] }` : '';
    return {
      deps: fields.flatMap((f) => f.deps),
      shape: `${fields.map((f) => f.shape).join(';')}${options}`,
      code: `${doc(told)}export interface ${type} {\n${fields.map((f) => f.ts).join('')}}\nexport const ${value}: Schema<${type}> = /* @__PURE__ */ ${this.helper('obj')}<${type}>(${quote(type)}, {\n${fields.map((f) => f.rt).join('')}}${options});\n`,
    };
  }

  /** Objects told apart by the word under `kind`. */
  tagged(type, value, schema, scope) {
    this.jsonType('Schema');
    const deps = [];
    const ts = [];
    const rt = [];
    for (const branch of schema.oneOf) {
      const tag = branch.properties.kind.const;
      const { kind: _kind, ...rest } = branch.properties;
      const fields = this.fields(`${type}.${tag}`, { properties: rest, required: (branch.required ?? []).filter((r) => r !== 'kind') }, scope);
      deps.push(...fields.flatMap((f) => f.deps));
      ts.push(`${doc(branch.description, '  ')}  | { kind: ${quote(tag)}${fields.map((f) => `; ${f.ts.replace(/^\s*\/\*\*[\s\S]*?\*\/\n/, '').trim().replace(/;$/, '')}`).join('')} }`);
      rt.push(`  ${key(tag)}: ${this.helper('obj')}(${quote(`${type} ${tag}`)}, { kind: ${this.helper('str')}${fields.map((f) => `, ${f.rt.trim().replace(/,$/, '')}`).join('')} }),\n`);
    }
    return { deps, shape: ts.join(''), code: `${doc(schema.description)}export type ${type} =\n${ts.join('\n')};\nexport const ${value}: Schema<${type}> = /* @__PURE__ */ ${this.helper('tagged')}<${type}>(${quote(type)}, {\n${rt.join('')}});\n` };
  }

  /** `Paged` and `Many`: an interface generic in its row, and a schema made for a row's. */
  generic(name, schema) {
    if (this.base?.made.has(name)) { this.imports.add(`type ${this.typeName(name)}`); this.imports.add(lower(name)); return; }
    const type = this.typeName(name);
    const rows = GENERIC[name];
    const bare = { ...schema, properties: { ...schema.properties, [rows]: { ...schema.properties[rows], items: true } } };
    const fields = this.fields(name, bare, {});
    const shape = fields.map((f) => f.shape).join(';');
    const before = this.made.get(name);
    if (before) { if (before.shape !== shape) throw new Unknown(`${name} is two things`); return; }
    this.jsonType('Schema');
    const ts = fields.map((f) => f.ts.replace('JsonValue[]', 'T[]')).join('');
    const rt = fields.map((f) => f.rt.replace('arr(json)', 'arr(row)')).join('');
    this.made.set(name, { deps: [], shape, schema, code: `${doc(schema.description)}export interface ${type}<T = JsonValue> {\n${ts}}\nexport const ${lower(name)} = <T>(row: Schema<T>): Schema<${type}<T>> => obj<${type}<unknown>>(\`${type}<\${row.name}>\`, {\n${rt}}) as Schema<${type}<T>>;\n` });
  }

  /** The declarations, each after what it names. */
  code() {
    const done = new Set();
    const open = new Set();
    const out = [];
    const visit = (name) => {
      if (done.has(name) || !this.made.has(name)) return;
      if (open.has(name)) throw new Unknown(`${name} contains itself`);
      open.add(name);
      for (const dep of [...this.made.get(name).deps].sort()) visit(dep);
      open.delete(name);
      done.add(name);
      out.push(this.made.get(name).code);
    };
    for (const name of [...this.made.keys()].sort()) visit(name);
    return out;
  }
}

// ── The two files ────────────────────────────────────────────────────────────

function header(pin, what) {
  return `/* Generated by scripts/generate-types.mjs from ${pin.repository}@${pin.commit}, ${pin.path}.\n   Never edited by hand: pnpm types:generate writes it, pnpm types:check fails when it is stale. */\n/**\n${what.split('\n').map((l) => ` *${l ? ` ${l}` : ''}`).join('\n')}\n */\n`;
}

function importLine(names, from) {
  const sorted = [...names].sort((a, b) => a.replace(/^type /, '').localeCompare(b.replace(/^type /, '')));
  return sorted.length === 0 ? '' : `import {\n  ${sorted.join(', ')},\n} from ${quote(from)};\n`;
}

function schemaImports(output) {
  return importLine([...output.helpers, ...[...output.types].filter((t) => t !== 'Metadata').map((t) => `type ${t}`)], '../schema');
}

export function generate(schemaDir) {
  const read = (file) => JSON.parse(readFileSync(join(schemaDir, file), 'utf8'));
  const pin = read('_source.json');
  const names = readdirSync(schemaDir).filter((f) => f.endsWith('.json') && !f.startsWith('_') && f !== 'methods.json').map((f) => f.replace(/\.json$/, '')).sort();

  const wire = new Output();
  for (const name of names) {
    const schema = read(`${name}.json`);
    if (schema.title !== name) throw new Unknown(`${name}.json is titled ${schema.title}`);
    const hand = { [name]: schema, ...schema.$defs };
    if (BY_HAND[name]) {
      for (const [part, def] of Object.entries(hand)) {
        const keys = BY_HAND[part];
        if (NOT_IN_SCHEMA.includes(part)) throw new Unknown(`${part}: the schema has it now, so the type by hand goes (NOT_IN_SCHEMA, src/a2a.ts)`);
        if (keys && Object.keys(def.properties ?? {}).sort().join() !== keys.join()) throw new Unknown(`${part}: the schema has more or less of it than ${keys.join(', ')}, so the type by hand is to be looked at (BY_HAND, src/a2a.ts)`);
      }
      continue;
    }
    if (GENERIC[name]) wire.generic(name, schema);
    else wire.declare(name, schema, schema.$defs ?? {});
  }
  for (const [name, fields] of Object.entries(OPTIONAL_IN_A2A)) {
    for (const field of fields) if (!wire.relaxed.has(`${name}.${field}`)) throw new Unknown(`OPTIONAL_IN_A2A names ${name}.${field}, which the schema does not have`);
  }
  for (const at of OPEN_IN_SCHEMA) if (!wire.seen.has(at)) throw new Unknown(`OPEN_IN_SCHEMA names ${at}, which the schema does not have`);
  const generated = names.filter((n) => !BY_HAND[n]);
  const wireCode = `${header(pin, `The wire types of the 3.0 contract: A2A 1.0.1 as canopy's schema mirrors it, the\nextensions' data, the core's records, the thread event, the error and the\nextension methods' params and results.\n\nNot here, and written by hand: ${Object.entries(BY_HAND).map(([n, keys]) => `\`${n}\` (the schema names only ${keys.map((k) => `\`${k}\``).join(' and ')})`).join(', ')}.\nOptional here though the schema requires them, since \`a2a.proto\` does not: ${[...wire.relaxed].map((n) => `\`${n}\``).join(', ')}.`)}${schemaImports(wire)}
/** A2A's \`metadata\`: open. An extension's data sits under its URI; the views of \`../extensions\` read it. */
export type Metadata = JsonObject;

${wire.code().join('\n')}
/** The runtime schema of each type, by the name of its file in \`${pin.path}\`. */
export const WIRE_SCHEMAS: { [type: string]: Schema<unknown> } = {
${generated.map((n) => `  ${n}: ${GENERIC[n] ? `/* @__PURE__ */ ${lower(n)}(json)` : wire.schemaName(n)},\n`).join('')}};
`;

  const control = new Output(wire);
  const lines = { types: '', schemas: '' };
  for (const method of read('methods.json').methods) {
    const params = method.params;
    const result = method.result;
    const side = (schema, where) => {
      // Control's own name for params that are nothing: `{}`, which the types have.
      const name = schema.title === 'NoParams' ? 'Empty' : schema.title;
      if (!name) throw new Unknown(`${method.name} ${where}: no title`);
      if (!GENERIC[name]) {
        control.declare(name, schema, schema.$defs ?? {});
        return { ts: control.typeName(name), rt: control.schemaName(name) };
      }
      const row = control.expr(schema.properties[GENERIC[name]].items, `${method.name} ${where}`, schema.$defs ?? {});
      control.generic(name, schema);
      return { ts: `${control.typeName(name)}<${row.ts}>`, rt: `/* @__PURE__ */ ${lower(name)}(${row.rt})` };
    };
    const p = side(params, 'params');
    const r = side(result, 'result');
    lines.types += `${doc(method.description, '  ')}  ${key(method.name)}: [${p.ts}, ${r.ts}];\n`;
    lines.schemas += `  ${key(method.name)}: { params: ${p.rt}, result: ${r.rt} },\n`;
  }
  control.jsonType('Schema');
  const controlDecls = control.code().join('\n');
  const controlCode = `${header({ ...pin, path: `${pin.path}/methods.json` }, 'The control methods of the shared core: each with the types of its params and its\nresult. Who may call one is the hub\'s guard, which `methods` answers with each.')}${schemaImports(control)}${importLine(control.imports, './wire')}
${controlDecls}
/** Every shared control method: \`[params, result]\`. A product's own are added to \`ControlMethods\` (\`../methods\`). */
export interface SharedControlMethods {
${lines.types}}

/** The same, for values that arrive as JSON. */
export const SHARED_CONTROL_SCHEMAS: { [M in keyof SharedControlMethods]: { params: Schema<SharedControlMethods[M][0]>; result: Schema<SharedControlMethods[M][1]> } } = {
${lines.schemas}};
`;
  return { 'wire.ts': wireCode, 'control.ts': controlCode };
}

function main() {
  const argv = process.argv.slice(2);
  const value = (flag, otherwise) => { const at = argv.indexOf(flag); return at === -1 ? otherwise : argv[at + 1]; };
  const schemaDir = value('--schema', join(root, 'schema'));
  const outDir = value('--out', join(root, 'src', 'generated'));
  const files = generate(schemaDir);
  if (argv.includes('--check')) {
    const stale = Object.entries(files).filter(([name, code]) => !existsSync(join(outDir, name)) || readFileSync(join(outDir, name), 'utf8') !== code).map(([name]) => name);
    const extra = existsSync(outDir) ? readdirSync(outDir).filter((f) => !(f in files)) : [];
    if (stale.length + extra.length > 0) {
      console.error(`generate-types: stale: ${[...stale, ...extra].join(', ')}. Run pnpm types:generate.`);
      process.exit(1);
    }
    console.log(`generate-types: ${Object.keys(files).join(' and ')} are what the schema says`);
    return;
  }
  mkdirSync(outDir, { recursive: true });
  for (const [name, code] of Object.entries(files)) writeFileSync(join(outDir, name), code);
  console.log(`generate-types: wrote ${Object.keys(files).join(' and ')}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof Unknown)) throw error;
    console.error(`generate-types: ${error.message}`);
    process.exit(1);
  }
}
