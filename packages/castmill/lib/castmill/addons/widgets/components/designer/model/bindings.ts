import { resolvePath } from '@castmill/player/lint';
import { setAt } from './node-ops';
import { valueAt } from './tree';
import type { Draft, DraftDocument, DraftOp, Fixture } from './types';

/**
 * Where a node property's value comes from, in the designer's simple terms:
 * a fixed value, a widget option, sample/integration data, or a binding only
 * the expert editor handles.
 */
export type ValueSource =
  | { kind: 'fixed'; value: string | number | boolean | undefined }
  | { kind: 'option'; key: string }
  | { kind: 'data'; key: string; format: string | null }
  | { kind: 'advanced' };

const isMap = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const FMT_SINGLE = /^\{\s*data\.([\w.[\]-]+)\s*(?:\|\s*([^{}]+?))?\s*\}$/;

export function valueSource(value: unknown): ValueSource {
  if (value === undefined || value === null)
    return { kind: 'fixed', value: undefined };
  if (typeof value !== 'object') return { kind: 'fixed', value: value as any };
  if (
    isMap(value) &&
    typeof value.key === 'string' &&
    Object.keys(value).every((k) => k === 'key' || k === 'default')
  ) {
    if (value.key.indexOf('options.') === 0)
      return { kind: 'option', key: value.key.slice(8) };
    if (value.key.indexOf('data.') === 0)
      return { kind: 'data', key: value.key.slice(5), format: null };
  }
  if (
    isMap(value) &&
    typeof value.fmt === 'string' &&
    Object.keys(value).length === 1
  ) {
    const match = value.fmt.match(FMT_SINGLE);
    if (match)
      return {
        kind: 'data',
        key: match[1],
        format: match[2] ? match[2].trim() : null,
      };
  }
  return { kind: 'advanced' };
}

/** The value a fixed source shows for any value (an option's default, …). */
export function fallbackValue(
  value: unknown
): string | number | boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return value as any;
  if (isMap(value) && 'default' in value && typeof value.default !== 'object')
    return value.default;
  return undefined;
}

export const optionBinding = (key: string, fallback?: unknown) =>
  fallback === undefined
    ? { key: `options.${key}` }
    : { key: `options.${key}`, default: fallback };

export const dataBinding = (key: string, format: string | null) =>
  format ? { fmt: `{data.${key} | ${format}}` } : { key: `data.${key}` };

/** Formatters (the fmt grammar) offered when binding text to data. */
export const DATA_FORMATS: { id: string; format: string | null }[] = [
  { id: 'none', format: null },
  { id: 'number', format: 'number' },
  { id: 'number1', format: 'number:1' },
  { id: 'number2', format: 'number:2' },
  { id: 'date', format: "date:'D MMM YYYY'" },
  { id: 'time', format: "date:'HH:mm'" },
  { id: 'weekday', format: "date:'dddd'" },
  { id: 'upper', format: 'upper' },
  { id: 'lower', format: 'lower' },
  { id: 'capitalize', format: 'capitalize' },
];

export type OptionType = 'string' | 'number' | 'boolean' | 'color' | 'url';

/** A schema key from a name: lower snake case, unique in the options schema. */
export function optionKey(
  schema: Record<string, unknown>,
  name: string
): string {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'option';
  let key = /^\d/.test(base) ? `o_${base}` : base;
  for (let n = 2; key in (schema || {}); n++) key = `${base}_${n}`;
  return key;
}

/**
 * "Make it an option": adds an options schema field (the current value as its
 * default) and binds the property to it. One undo step.
 */
export function makeOption(
  doc: DraftDocument,
  path: string,
  key: string,
  type: OptionType
): DraftOp[] {
  const draft = doc as Draft;
  const current = fallbackValue(readPath(doc, path));
  const schema = draft.options_schema || {};
  const order =
    Object.keys(schema).reduce(
      (max, k) => Math.max(max, Number(schema[k]?.order) || 0),
      0
    ) + 1;
  const field: Record<string, unknown> = { type, order };
  if (current !== undefined && current !== '') field.default = current;
  return [
    ...setAt(doc, `/options_schema/${escape(key)}`, field),
    ...setAt(doc, path, optionBinding(key, field.default)),
  ];
}

/** The value at a path (node address or pointer). */
export function readPath(doc: DraftDocument, path: string): unknown {
  const segs = resolvePath(doc, path);
  return segs ? valueAt(doc, segs) : undefined;
}

export interface DataKey {
  key: string;
  sample?: unknown;
}

/**
 * Data keys a node can bind: the data schema's fields and the active
 * fixture's values (nested objects flattened to dotted paths).
 */
export function dataKeys(draft: Draft): DataKey[] {
  const out = new Map<string, DataKey>();
  const walkSchema = (schema: Record<string, any>, prefix: string) => {
    for (const key of Object.keys(schema || {})) {
      const field = schema[key];
      const path = prefix + key;
      if (isMap(field) && field.type === 'map' && isMap(field.schema)) {
        walkSchema(field.schema, `${path}.`);
      } else {
        out.set(path, { key: path });
      }
    }
  };
  walkSchema(draft.data_schema, '');
  const fixture = activeFixture(draft);
  const walkData = (
    data: Record<string, any>,
    prefix: string,
    depth: number
  ) => {
    for (const key of Object.keys(data || {})) {
      const value = data[key];
      const path = prefix + key;
      if (isMap(value) && depth < 3) walkData(value, `${path}.`, depth + 1);
      else out.set(path, { key: path, sample: value });
    }
  };
  if (fixture && isMap(fixture.data)) walkData(fixture.data, '', 0);
  return Array.from(out.values()).sort((a, b) => a.key.localeCompare(b.key));
}

export function activeFixture(draft: Draft): Fixture | undefined {
  const fixtures = draft.fixtures || [];
  return fixtures.find((f) => f.name === draft.active_fixture) || fixtures[0];
}

const escape = (seg: string) => seg.replace(/~/g, '~0').replace(/\//g, '~1');
