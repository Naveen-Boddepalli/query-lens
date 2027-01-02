/**
 * The scalar functions (plan.md §30 E5): one value out for the values in, whatever row they came from. Pure, and free of
 * the parser and the executor, as `value.ts` is, so the parser can work one out in an INSERT, the optimizer can fold one
 * over constants, and the executor can run one per row.
 *
 * NULL in, NULL out, except for the two whose whole point is NULL: `COALESCE` and `NULLIF`. The rules are SQLite's, where
 * PostgreSQL agrees or refuses; where the two part, each choice is an entry in `oracle/ledger.ts`.
 */

import type { SqlValue } from './types.ts';
import { toNumber } from './value.ts';

interface ScalarFunction {
  min: number;
  max: number;
  /** How it is written, for the error that says an argument is missing. */
  usage: string;
  run: (args: readonly SqlValue[]) => SqlValue;
}

/** A value as text: a boolean is `'1'` or `'0'`, as everywhere a value is compared as text. */
export function toText(value: Exclude<SqlValue, null>): string {
  return typeof value === 'boolean' ? String(Number(value)) : String(value);
}

/** `a || b`. NULL on either side is NULL, in SQLite and PostgreSQL alike. */
export function concat(left: SqlValue, right: SqlValue): string | null {
  return left === null || right === null ? null : toText(left) + toText(right);
}

/** A function of text, which NULL passes straight through. */
const ofText = (f: (text: string) => SqlValue) => ([x]: readonly SqlValue[]): SqlValue => (x === null || x === undefined ? null : f(toText(x)));

/**
 * The characters of `text` from `start`, counted from 1, or from the end when negative; `length` of them, or all the rest.
 * A negative `length` takes the characters *before* `start`. Position 0 is the one before the first, so it uses up one of
 * `length`: `SUBSTR('hello', 0, 3)` is `'he'`. All SQLite's rules.
 */
function substring(text: string, start: number, length: number | undefined): string {
  const chars = [...text]; // characters, not UTF-16 units
  let from = Math.trunc(start);
  let count = length === undefined ? Infinity : Math.abs(Math.trunc(length));
  const before = length !== undefined && length < 0;
  if (from < 0) {
    from += chars.length;
    if (from < 0) {
      count = Math.max(0, count + from);
      from = 0;
    }
  } else if (from > 0) from -= 1;
  else if (count > 0) count -= 1;
  if (before) {
    from -= count;
    if (from < 0) {
      count += from;
      from = 0;
    }
  }
  return chars.slice(from, from + Math.max(0, count)).join('');
}

/**
 * `x` to `places` decimals, a half going away from zero: `ROUND(2.5)` is 3, `ROUND(-2.5)` is -3. Rounds the number as it
 * is written, so `ROUND(1.005, 2)` is 1.01, though the nearest double to 1.005 lies just below it.
 */
function round(x: number, places: number): number {
  const n = Math.min(30, Math.max(0, Math.trunc(places)));
  const shift = (v: number, by: number): number => {
    const [digits, exponent = '0'] = String(v).split('e');
    return Number(`${digits!}e${String(Number(exponent) + by)}`);
  };
  const rounded = shift(Math.round(shift(Math.abs(x), n)), -n);
  return rounded === 0 ? 0 : x < 0 ? -rounded : rounded;
}

function substr([x, start, length]: readonly SqlValue[]): SqlValue {
  if (x === null || x === undefined) return null;
  const from = toNumber(start ?? null);
  const count = length === undefined ? undefined : toNumber(length);
  return from === null || count === null ? null : substring(toText(x), from, count);
}

export const SCALAR_FUNCTIONS = {
  UPPER: { min: 1, max: 1, usage: 'UPPER(text)', run: ofText((s) => s.toUpperCase()) },
  LOWER: { min: 1, max: 1, usage: 'LOWER(text)', run: ofText((s) => s.toLowerCase()) },
  LENGTH: { min: 1, max: 1, usage: 'LENGTH(text)', run: ofText((s) => [...s].length) },
  TRIM: { min: 1, max: 1, usage: 'TRIM(text)', run: ofText((s) => s.replace(/^ +/, '').replace(/(?<! ) +$/, '')) },
  SUBSTR: { min: 2, max: 3, usage: 'SUBSTR(text, start, length)', run: substr },
  SUBSTRING: { min: 2, max: 3, usage: 'SUBSTRING(text, start, length)', run: substr },
  REPLACE: {
    min: 3,
    max: 3,
    usage: 'REPLACE(text, from, to)',
    run: ([x = null, from = null, to = null]) => {
      if (x === null || from === null || to === null) return null;
      return toText(from) === '' ? toText(x) : toText(x).split(toText(from)).join(toText(to));
    },
  },
  COALESCE: { min: 2, max: Infinity, usage: 'COALESCE(a, b, …)', run: (args) => args.find((a) => a !== null) ?? null },
  NULLIF: {
    min: 2,
    max: 2,
    usage: 'NULLIF(a, b)',
    // Equal as `=` has it: two numbers by value, anything else as text.
    run: ([a = null, b = null]) => (a !== null && b !== null && (a === b || toText(a) === toText(b)) ? null : a),
  },
  ABS: {
    min: 1,
    max: 1,
    usage: 'ABS(number)',
    run: ([x = null]) => {
      const n = toNumber(x);
      return n === null ? null : Math.abs(n);
    },
  },
  ROUND: {
    min: 1,
    max: 2,
    usage: 'ROUND(number, decimals)',
    run: ([x = null, places = 0]) => {
      const n = toNumber(x);
      const p = toNumber(places);
      return n === null || p === null ? null : round(n, p);
    },
  },
} satisfies Record<string, ScalarFunction>;

export type ScalarFn = keyof typeof SCALAR_FUNCTIONS;

export const isScalarFn = (name: string): name is ScalarFn => Object.hasOwn(SCALAR_FUNCTIONS, name);

export function callScalar(fn: ScalarFn, args: readonly SqlValue[]): SqlValue {
  return SCALAR_FUNCTIONS[fn].run(args);
}
