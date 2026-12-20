/**
 * A small runtime description of a JSON shape.
 *
 * Each type of the protocol has a hand-written interface and a `Schema` of it,
 * and the compiler holds the two to the same keys. `parse` checks a JSON value
 * against the schema and returns the same value typed: nothing is renamed,
 * dropped or defaulted, so `JSON.stringify(parse(schema, v))` is `v` again.
 * Keys the schema does not name are kept, and listed for a caller that asks.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export class ShapeError extends Error {
  readonly path: string;
  constructor(path: string, problem: string) {
    super(`${path || '$'}: ${problem}`);
    this.name = 'ShapeError';
    this.path = path || '$';
  }
}

export interface ParseContext {
  /** Paths of keys the schema does not name, in the order met. */
  unknown: string[];
}

export interface Schema<T> {
  readonly name: string;
  read(value: unknown, path: string, ctx: ParseContext): T;
}

export interface OptionalField<T> {
  readonly optional: Schema<T>;
}

type FieldOf<T, K extends keyof T> = Record<string, never> extends Pick<T, K>
  ? OptionalField<Exclude<T[K], undefined>>
  : Schema<T[K]>;

export type Fields<T> = { [K in keyof T]-?: FieldOf<T, K> };

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const str: Schema<string> = {
  name: 'string',
  read(value, path) {
    if (typeof value !== 'string') throw new ShapeError(path, `expected a string, got ${describe(value)}`);
    return value;
  },
};

export const num: Schema<number> = {
  name: 'number',
  read(value, path) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ShapeError(path, `expected a number, got ${describe(value)}`);
    }
    return value;
  },
};

/** A whole number a double holds exactly: every `seq`, `rev` and count. */
export const int: Schema<number> = {
  name: 'integer',
  read(value, path) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
      throw new ShapeError(path, `expected a whole number below 2^53, got ${describe(value)}`);
    }
    return value;
  },
};

export const bool: Schema<boolean> = {
  name: 'boolean',
  read(value, path) {
    if (typeof value !== 'boolean') throw new ShapeError(path, `expected a boolean, got ${describe(value)}`);
    return value;
  },
};

/** Any JSON value (`google.protobuf.Value`). */
export const json: Schema<JsonValue> = {
  name: 'json',
  read(value, path) {
    if (value === undefined) throw new ShapeError(path, 'expected a JSON value, got undefined');
    // The value came out of JSON.parse; `undefined` is the one thing it cannot be.
    return value as JsonValue; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};

/** A JSON object with any keys (`google.protobuf.Struct`). */
export const struct: Schema<JsonObject> = {
  name: 'object',
  read(value, path) {
    if (!isRecord(value)) throw new ShapeError(path, `expected an object, got ${describe(value)}`);
    return value as JsonObject; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  },
};

export function oneOf<const T extends string>(name: string, values: readonly T[]): Schema<T> {
  return {
    name,
    read(value, path) {
      const found = values.find((v) => v === value);
      if (found === undefined) {
        throw new ShapeError(path, `expected ${name} (${values.join(', ')}), got ${JSON.stringify(value) ?? 'undefined'}`);
      }
      return found;
    },
  };
}

export function arr<T>(item: Schema<T>): Schema<T[]> {
  return {
    name: `${item.name}[]`,
    read(value, path, ctx) {
      if (!Array.isArray(value)) throw new ShapeError(path, `expected an array, got ${describe(value)}`);
      // Checked in place: the array that came in is the array that goes out.
      value.forEach((v, i) => item.read(v, `${path}[${i}]`, ctx));
      return value;
    },
  };
}

/** A JSON object whose every value is of one type (a proto `map<string, T>`). */
export function record<T>(name: string, item: Schema<T>): Schema<{ [key: string]: T }> {
  return {
    name,
    read(value, path, ctx) {
      if (!isRecord(value)) throw new ShapeError(path, `expected ${name}, got ${describe(value)}`);
      for (const [key, v] of Object.entries(value)) item.read(v, path ? `${path}.${key}` : key, ctx);
      return value as { [key: string]: T }; // eslint-disable-line @typescript-eslint/consistent-type-assertions
    },
  };
}

export function opt<T>(schema: Schema<T>): OptionalField<T> {
  return { optional: schema };
}

/** A schema named before it is defined, for a type that contains itself. */
export function lazy<T>(name: string, get: () => Schema<T>): Schema<T> {
  return { name, read: (value, path, ctx) => get().read(value, path, ctx) };
}

export interface ObjectOptions {
  /** Groups of keys of which exactly one must be present (a proto `oneof`). */
  exactlyOne?: readonly (readonly string[])[];
  /** Groups of keys of which at most one may be present. */
  atMostOne?: readonly (readonly string[])[];
}

export function obj<T>(name: string, fields: Fields<T>, options: ObjectOptions = {}): Schema<T> {
  const entries = Object.entries(fields) as [string, Schema<unknown> | OptionalField<unknown>][]; // eslint-disable-line @typescript-eslint/consistent-type-assertions
  return {
    name,
    read(value, path, ctx) {
      if (!isRecord(value)) throw new ShapeError(path, `expected ${name}, got ${describe(value)}`);
      for (const [key, field] of entries) {
        const at = path ? `${path}.${key}` : key;
        const present = value[key] !== undefined;
        if ('optional' in field) {
          if (present) field.optional.read(value[key], at, ctx);
        } else if (!present) {
          throw new ShapeError(at, `${name} has no "${key}"`);
        } else {
          field.read(value[key], at, ctx);
        }
      }
      for (const key of Object.keys(value)) {
        if (!(key in fields)) ctx.unknown.push(path ? `${path}.${key}` : key);
      }
      for (const group of options.exactlyOne ?? []) {
        const set = group.filter((k) => value[k] !== undefined);
        if (set.length !== 1) {
          throw new ShapeError(path, `${name} needs exactly one of ${group.join(', ')}; it has ${set.length ? set.join(', ') : 'none'}`);
        }
      }
      for (const group of options.atMostOne ?? []) {
        const set = group.filter((k) => value[k] !== undefined);
        if (set.length > 1) throw new ShapeError(path, `${name} has more than one of ${group.join(', ')}: ${set.join(', ')}`);
      }
      return value as T; // eslint-disable-line @typescript-eslint/consistent-type-assertions
    },
  };
}

/** The first schema that accepts the value; the last one's complaint if none does. */
export function either<A, B>(a: Schema<A>, b: Schema<B>): Schema<A | B> {
  return {
    name: `${a.name} | ${b.name}`,
    read(value, path, ctx) {
      const mark = ctx.unknown.length;
      try {
        return a.read(value, path, ctx);
      } catch {
        ctx.unknown.length = mark;
        return b.read(value, path, ctx);
      }
    },
  };
}

export interface Parsed<T> {
  value: T;
  /** Paths of keys the schema does not name. Empty when the type covers the value whole. */
  unknown: string[];
}

/** Check a JSON value against a schema. Throws a `ShapeError` that names the path. */
export function parse<T>(schema: Schema<T>, value: unknown): T {
  return schema.read(value, '', { unknown: [] });
}

/** As `parse`, and also says which keys the type does not know. */
export function inspect<T>(schema: Schema<T>, value: unknown): Parsed<T> {
  const ctx: ParseContext = { unknown: [] };
  return { value: schema.read(value, '', ctx), unknown: ctx.unknown };
}

export function accepts<T>(schema: Schema<T>, value: unknown): value is T {
  try {
    parse(schema, value);
    return true;
  } catch {
    return false;
  }
}
