// What a question takes as its answer: the fields of its form, and what was typed made into the values the form asks for. Pure.
import type { JsonObject, JsonValue } from '@distri/protocol';
import type { AskField, OpenAsk } from './rows';

/** An answer as it was given. How it is sent is the app's: with `ProtocolSession.answer`, a choice is its words, and a form's `content`
 *  its data. */
export type AskAnswer =
  | { kind: 'approve' }
  | { kind: 'decline'; words: string }
  | { kind: 'option'; id: string; label: string }
  | { kind: 'words'; words: string }
  /** `values`: as typed. `content`: as the form's schema has them, numbers and yes or no included, those left empty out. */
  | { kind: 'fields'; values: Record<string, string>; content: JsonObject };

type Shape = { [key: string]: JsonValue | undefined };
const shape = (v: JsonValue | undefined): Shape => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const text = (v: JsonValue | undefined): string | undefined =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
const typeOf = (s: Shape): string | undefined => (Array.isArray(s.type) ? text(s.type.find((t) => t !== 'null')) : text(s.type));

/** The fields of a form, from its JSON Schema: an object's own properties, in the schema's order. */
export function fieldsOf(form: JsonValue | undefined): AskField[] {
  const schema = shape(form),
    required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(shape(schema.properties)).map(([key, value]) => {
    const s = shape(value),
      type = typeOf(s);
    const choices = Array.isArray(s.enum) ? s.enum.flatMap((x) => text(x) ?? []) : type === 'boolean' ? ['true', 'false'] : undefined;
    const filled = text(s.const) ?? text(s.default);
    return {
      key,
      label: text(s.title) ?? key,
      required: required.includes(key),
      kind: choices
        ? ('choice' as const)
        : type === 'string' && (typeof s.maxLength === 'number' ? s.maxLength > 200 : s.format === 'textarea')
          ? ('long' as const)
          : ('text' as const),
      ...(choices ? { choices } : null),
      ...(filled !== undefined ? { value: filled } : null),
      ...(s.const !== undefined || s.readOnly === true ? { fixed: true } : null),
    };
  });
}

/** The values of a form as its schema has them: what was typed, a number as a number, yes or no as that; what is empty is left out.
 *  Words that are no number stay words, so whoever checks the answer says what is wrong with it. */
export function contentOf(form: JsonValue | undefined, values: Readonly<Record<string, string>>): JsonObject {
  const properties = shape(shape(form).properties),
    out: JsonObject = {};
  for (const [key, typed] of Object.entries(values)) {
    const s = shape(properties[key]),
      type = typeOf(s),
      value = type === 'string' || type === undefined ? typed : typed.trim();
    if (!value.trim()) continue;
    const listed = Array.isArray(s.enum) ? s.enum.find((x) => text(x) === value) : undefined;
    const n = (type === 'number' || type === 'integer') && Number.isFinite(Number(value)) ? Number(value) : undefined;
    out[key] =
      listed !== undefined ? listed : type === 'boolean' ? (value === 'true' ? true : value === 'false' ? false : value) : (n ?? value);
  }
  return out;
}

/** A question as it is drawn: its kind, its options, its fields. */
export function readAsk(a: OpenAsk): {
  kind: 'approval' | 'form' | 'question';
  options: readonly { id: string; label: string }[];
  fields: readonly AskField[];
} {
  const fields = a.fields ?? fieldsOf(a.ask.form);
  return {
    kind: a.kind ?? (fields.length ? 'form' : 'question'),
    options: a.options ?? (a.ask.choices ?? []).map((x) => ({ id: x, label: x })),
    fields,
  };
}
