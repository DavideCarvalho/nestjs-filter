import { sortCompare } from './evaluate.js';
import type { MemoryOrderTerm } from './memory-query.js';

/** Largest page kept while scanning; beyond it a full sort is as good. */
const MAX_TOP = 200;

/** What a sort key is, when plain `<` orders it as {@link sortCompare} does. */
type KeyKind = 'null' | 'number' | 'string' | 'boolean' | 'date' | 'other';

function kindOf(value: unknown): KeyKind {
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'boolean':
      return 'boolean';
    case 'number':
      return Number.isNaN(value) ? 'other' : 'number';
    default:
      return value instanceof Date && !Number.isNaN(value.getTime()) ? 'date' : 'other';
  }
}

type Key = string | number | boolean | null;

/** A row with the sort keys read so far. */
interface Entry<T> {
  row: T;
  /** Position in the source: rows tied on every term keep their order. */
  index: number;
  /** `keys[0]`, on its own because most comparisons end there. */
  first: Key;
  /** As read, for {@link sortCompare}. */
  raw: unknown[];
  /** `null`, or a primitive ordered by `<`. */
  keys: Key[];
}

/**
 * `rows` ordered by `terms` (stable), or just the first `end` of them.
 *
 * Each key is read at most once per row, and a later term only for rows tied on the terms before it.
 * A short page is selected in one scan instead of sorting everything.
 *
 * Both shortcuts need a true total order. A column mixing types has none (`2 < 10`, but `'10' < '2'`
 * as text), so the first key of a second type sends the whole sort back to {@link sortCompare} over
 * the original order: the result is what a plain sort gives. Selecting a page can leave later keys
 * unread, but only of rows that tie with no row of the page, and those cannot change it.
 */
export function orderRows<T>(rows: T[], terms: readonly MemoryOrderTerm<T>[], end?: number): T[] {
  if (rows.length < 2 || terms.length === 0) return rows;
  const kinds: Array<KeyKind | undefined> = [];
  let mixed = false;

  const read = (entry: Entry<T>, t: number): Key => {
    if (t < entry.keys.length) return entry.keys[t] as Key;
    const value = (terms[t] as MemoryOrderTerm<T>).value(entry.row);
    const kind = kindOf(value);
    if (kind !== 'null') {
      kinds[t] ??= kind;
      if (kind === 'other' || kinds[t] !== kind) mixed = true;
    }
    const key =
      kind === 'null'
        ? null
        : kind === 'date'
          ? (value as Date).getTime()
          : kind === 'other'
            ? 0 // never decides anything: `mixed` discards this ordering
            : (value as string | number | boolean);
    entry.raw.push(value);
    entry.keys.push(key);
    return key;
  };
  /** `x` against `y`, which differ. Nulls are larger than everything (Postgres). */
  const directed = (x: Key, y: Key, t: number): number => {
    const order = x === null ? 1 : y === null ? -1 : x < y ? -1 : 1;
    return (terms[t] as MemoryOrderTerm<T>).direction === 'desc' ? -order : order;
  };
  const byKeys = (a: Entry<T>, b: Entry<T>): number => {
    if (a.first !== b.first) return directed(a.first, b.first, 0);
    for (let t = 1; t < terms.length; t++) {
      const x = read(a, t);
      const y = read(b, t);
      if (x !== y) return directed(x, y, t);
    }
    return a.index - b.index;
  };
  const byValues = (a: Entry<T>, b: Entry<T>): number => {
    for (let t = 0; t < terms.length; t++) {
      read(a, t);
      read(b, t);
      const order = sortCompare(a.raw[t], b.raw[t]);
      if (order !== 0) {
        return (terms[t] as MemoryOrderTerm<T>).direction === 'desc' ? -order : order;
      }
    }
    return 0;
  };

  const entries = rows.map((row, index) => {
    const entry: Entry<T> = { row, index, first: null, raw: [], keys: [] };
    entry.first = read(entry, 0);
    return entry;
  });
  const selecting = end !== undefined && end > 0 && end <= MAX_TOP && end < rows.length / 4;
  const ordered = selecting ? firstOf(entries, end, byKeys) : [...entries].sort(byKeys);
  return (mixed ? entries.sort(byValues) : ordered).map((entry) => entry.row);
}

/** The first `end` of `entries` under a strict total order, sorted. */
function firstOf<E>(entries: E[], end: number, compare: (a: E, b: E) => number): E[] {
  const top: E[] = [];
  for (const entry of entries) {
    if (top.length === end && compare(entry, top[end - 1] as E) > 0) continue;
    let low = 0;
    let high = top.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (compare(entry, top[middle] as E) < 0) high = middle;
      else low = middle + 1;
    }
    if (top.length === end) top.pop();
    top.splice(low, 0, entry);
  }
  return top;
}
