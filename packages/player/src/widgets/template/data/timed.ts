/**
 * Time-phased data (`data.$at`).
 *
 * An integration can send values that change at known instants, so the
 * screen switches on time without a refetch (e.g. day and night at sunrise):
 *
 * ```json
 * { "is_day": 0,
 *   "$at": [
 *     { "from": 1765697700000, "set": { "is_day": 1, "hours[0].glyph": "…" } },
 *     { "from": 1765726200000, "set": { "is_day": 0 } }
 *   ] }
 * ```
 *
 * `from` is an instant in epoch milliseconds. The entry with the latest
 * `from` that has passed is applied over the payload (entries do not stack);
 * before the first one the payload is used as sent. `set` maps paths relative
 * to `data` (dots and `[n]` indexes, which must already exist) to values; a
 * value `{ "key": "data.…" }` copies another value of the payload. Only the
 * touched objects are copied, and the result is cached until the entry
 * changes. Players without this support ignore `$at` and show the payload.
 */
import { Model } from './model';

interface TimedEntry {
  from: number;
  set: { [path: string]: any };
}

interface Cached {
  data: any;
  index: number;
  config: any;
}

// Chrome 38 has WeakMap; the fallback only skips the cache.
const cache: WeakMap<object, Cached> | undefined =
  typeof WeakMap === 'function' ? new WeakMap() : undefined;

/** Index of the entry in force at `time`, or -1. */
export const activeEntry = (entries: any[], time: number): number => {
  let index = -1;
  let latest = -Infinity;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (
      entry &&
      typeof entry.from === 'number' &&
      entry.from <= time &&
      entry.from >= latest &&
      entry.set &&
      typeof entry.set === 'object'
    ) {
      index = i;
      latest = entry.from;
    }
  }
  return index;
};

const isReference = (value: any) =>
  typeof value === 'object' &&
  value !== null &&
  typeof value.key === 'string' &&
  Object.keys(value).length === 1;

const shallowCopy = (value: any): any => {
  if (Array.isArray(value)) return value.slice();
  const copy: { [key: string]: any } = {};
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      copy[key] = value[key];
    }
  }
  return copy;
};

// Sets `path` in `root` (already a copy), copying each object on the way
// once (`copies` holds the copies made); missing parents skip the path.
const setPath = (root: any, path: string, value: any, copies: any[]) => {
  const tokens = path.match(/[^.[\]]+/g);
  if (!tokens) return;
  let node = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const child = node[tokens[i]];
    if (typeof child !== 'object' || child === null) return;
    if (copies.indexOf(child) === -1) {
      const copy = shallowCopy(child);
      copies.push(copy);
      node[tokens[i]] = copy;
      node = copy;
    } else {
      node = child;
    }
  }
  node[tokens[tokens.length - 1]] = value;
};

const build = (config: any, entry: TimedEntry) => {
  const data = shallowCopy(config.data);
  const copies: any[] = [];
  const set = entry.set;
  for (const path in set) {
    if (!Object.prototype.hasOwnProperty.call(set, path)) continue;
    let value = set[path];
    if (isReference(value)) {
      const [resolved, error] = Model.get(config, value.key);
      if (error) continue;
      value = resolved;
    }
    setPath(data, path, value, copies);
  }
  const result = shallowCopy(config);
  result.data = data;
  return result;
};

/**
 * The config with the `data.$at` entry in force at `time` applied, or the
 * config itself when there is none.
 */
export const timedConfig = <T extends { data?: any }>(
  config: T,
  time: number
): T => {
  const data = config.data;
  const entries = data.$at as any[];
  const index = activeEntry(entries, time);
  if (index < 0) return config;

  const cached = cache && cache.get(config);
  if (cached && cached.data === data && cached.index === index) {
    return cached.config;
  }
  const result = build(config, entries[index] as TimedEntry);
  if (cache) cache.set(config, { data, index, config: result });
  return result;
};

/** True when `config.data.$at` holds entries. */
export const hasTimedData = (config: any): boolean =>
  !!config &&
  typeof config.data === 'object' &&
  config.data !== null &&
  Array.isArray(config.data.$at) &&
  config.data.$at.length > 0;
