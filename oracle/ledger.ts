/**
 * The divergence ledger (plan.md §25.4 A1).
 *
 * Where QueryLens and SQLite legitimately answer differently, the difference is
 * written down *here*, as a runnable entry, instead of being `skip`ped in a
 * test. `ledger.test.ts` runs every entry against both engines and asserts:
 *
 *   1. QueryLens still returns the recorded answer,
 *   2. SQLite still returns the recorded answer,
 *   3. and they still differ.
 *
 * (3) is the point. When someone closes a gap the test fails and says "this
 * entry is stale — delete it", so the ledger can only ever list differences
 * that are real, and `src/pages/DocsContent/reference/answers.mdx` (checked for
 * drift against this list) never claims one that has been fixed.
 *
 * `kind` says why the difference exists:
 *   'design'  deliberate — QueryLens chose a PostgreSQL-shaped or simpler rule
 *   'gap'     a known limitation the plan intends to close
 */

import type { SqlValue } from '../src/engine/types.ts';
import type { TableSpec } from './model.ts';

/** Raw JS values, *not* normalised — a ledger entry may be exactly about `true` vs `1`. */
export type Raw = SqlValue;

export type Outcome = { rows: Raw[][] } | { error: string };

export interface Divergence {
  /** Stable slug; the docs page carries the same id. */
  id: string;
  title: string;
  kind: 'design' | 'gap';
  /** One sentence each — the docs page shows these. */
  querylens: string;
  sqlite: string;
  /** Tables both engines start from. */
  tables: TableSpec[];
  /** Statements run in order; the last one is a read whose answer is compared. */
  steps: string[];
  /** The names to read QueryLens's result columns by, in order. Ignored when it is an error. */
  columns: string[];
  expect: { querylens: Outcome; sqlite: Outcome };
}

const t = (columns: TableSpec['columns'], rows: TableSpec['rows']): TableSpec[] => [
  { name: 't', columns, rows, indexed: [] },
];

export const LEDGER: Divergence[] = [
  {
    id: 'order-by-null-placement',
    title: 'Where NULLs sort',
    kind: 'design',
    querylens: 'NULLs sort last ascending and first descending — PostgreSQL’s default.',
    sqlite: 'NULLs sort first ascending and last descending.',
    tables: t([{ name: 'n', type: 'int' }], [{ n: 2 }, { n: null }, { n: 1 }]),
    steps: ['SELECT n FROM t ORDER BY n'],
    columns: ['n'],
    expect: { querylens: { rows: [[1], [2], [null]] }, sqlite: { rows: [[null], [1], [2]] } },
  },
  {
    id: 'mixed-type-comparison',
    title: 'Comparing a number with a string',
    kind: 'gap',
    querylens: 'If either side is not a number, both are compared as text — so `n < \'50\'` puts 100 before 50.',
    sqlite: 'A numeric column applies numeric affinity to the string, so `n < \'50\'` compares as numbers.',
    tables: t([{ name: 'n', type: 'int' }], [{ n: 9 }, { n: 10 }, { n: 100 }]),
    steps: ["SELECT n FROM t WHERE n < '50'"],
    columns: ['n'],
    expect: { querylens: { rows: [[10], [100]] }, sqlite: { rows: [[9], [10]] } },
  },
  {
    id: 'column-types-not-enforced',
    title: 'Columns have no declared type',
    kind: 'gap',
    querylens: 'A value is stored exactly as written: inserting the string `\'5\'` into a number column keeps a string.',
    sqlite: 'The column’s INTEGER affinity converts `\'5\'` to the number 5 on the way in.',
    tables: t([{ name: 'n', type: 'int' }], []),
    steps: ["INSERT INTO t (n) VALUES ('5')", 'SELECT n FROM t'],
    columns: ['n'],
    expect: { querylens: { rows: [['5']] }, sqlite: { rows: [[5]] } },
  },
  {
    id: 'sum-avg-over-text',
    title: 'SUM and AVG over a text column',
    kind: 'design',
    querylens: 'There is nothing numeric to add, so the result is NULL.',
    sqlite: 'Text is coerced to 0, so the result is 0 — silently.',
    tables: t([{ name: 's', type: 'text' }], [{ s: 'a' }, { s: 'b' }]),
    steps: ['SELECT SUM(s), AVG(s) FROM t'],
    columns: ['SUM(s)', 'AVG(s)'],
    expect: { querylens: { rows: [[null, null]] }, sqlite: { rows: [[0, 0]] } },
  },
  {
    id: 'boolean-values',
    title: 'TRUE and FALSE',
    kind: 'design',
    querylens: 'A boolean stays a boolean: `TRUE` comes back as `true`.',
    sqlite: 'There is no boolean type; `TRUE` is the integer 1.',
    tables: t([{ name: 'b', type: 'int' }], []),
    steps: ['INSERT INTO t (b) VALUES (TRUE)', 'SELECT b FROM t'],
    columns: ['b'],
    expect: { querylens: { rows: [[true]] }, sqlite: { rows: [[1]] } },
  },
  {
    id: 'text-order-above-the-bmp',
    title: 'Ordering text beyond the Basic Multilingual Plane',
    kind: 'design',
    querylens: 'Strings compare by UTF-16 code unit (JavaScript’s rule), so an emoji sorts *before* U+FFFD.',
    sqlite: 'BINARY collation compares UTF-8 bytes, so the emoji sorts *after* U+FFFD.',
    tables: t([{ name: 's', type: 'text' }], [{ s: '�' }, { s: '😀' }]),
    steps: ['SELECT s FROM t ORDER BY s'],
    columns: ['s'],
    expect: { querylens: { rows: [['😀'], ['�']] }, sqlite: { rows: [['�'], ['😀']] } },
  },
  {
    id: 'like-case-sensitivity',
    title: 'Is LIKE case-sensitive?',
    kind: 'design',
    querylens: 'Yes — `LIKE \'z%\'` matches `zz` but not `Z`, as in PostgreSQL. (There is no `ILIKE`.)',
    sqlite: 'No, by default — for ASCII letters `LIKE` ignores case, so it matches both. (`PRAGMA case_sensitive_like` turns it off; the oracle does, so `LIKE` itself is compared.)',
    tables: t([{ name: 's', type: 'text' }], [{ s: 'Z' }, { s: 'zz' }, { s: 'a' }]),
    steps: ["SELECT s FROM t WHERE s LIKE 'z%'"],
    columns: ['s'],
    expect: { querylens: { rows: [['zz']] }, sqlite: { rows: [['Z'], ['zz']] } },
  },
  {
    id: 'arithmetic-on-text',
    title: 'Arithmetic on text',
    kind: 'design',
    querylens: '`\'abc\' + 1` is NULL: text that is not a number has no arithmetic value. (Text that *is* a number, like `\'5\'`, is read as one.)',
    sqlite: 'Text that is not a number is read as 0, silently, so `\'abc\' + 1` is 1.',
    tables: t([{ name: 's', type: 'text' }], [{ s: 'abc' }]),
    steps: ['SELECT s + 1 AS x FROM t'],
    columns: ['x'],
    expect: { querylens: { rows: [[null]] }, sqlite: { rows: [[1]] } },
  },
  {
    id: 'division-of-whole-reals',
    title: 'Dividing a REAL that holds a whole number',
    kind: 'gap',
    querylens: 'Numbers carry no integer/real distinction, so a REAL column holding `3.0` is just 3 — and `3 / 2` is whole-number division, 1.',
    sqlite: 'The column really is REAL, so `3.0 / 2` divides exactly: 1.5.',
    tables: t([{ name: 'r', type: 'real' }], [{ r: 3 }]),
    steps: ['SELECT r / 2 AS x FROM t'],
    columns: ['x'],
    expect: { querylens: { rows: [[1]] }, sqlite: { rows: [[1.5]] } },
  },
  {
    id: 'identifier-case',
    title: 'Are column names case-sensitive?',
    kind: 'design',
    querylens: 'Yes — `N` is not `n`, and the error says which columns exist.',
    sqlite: 'No — identifiers match without regard to case.',
    tables: t([{ name: 'n', type: 'int' }], [{ n: 1 }]),
    steps: ['SELECT N FROM t'],
    columns: ['N'],
    expect: { querylens: { error: 'no column called `N`' }, sqlite: { rows: [[1]] } },
  },
  {
    // plan.md §27.5 S3: found by the oracle's first compound queries, where the lost column compared the wrong values.
    id: 'column-selected-twice',
    title: 'Can a SELECT list name one column twice?',
    kind: 'design',
    querylens: 'No — a result row is keyed by column name, so the second would overwrite the first; the error says to alias one.',
    sqlite: 'Yes — both columns come back, with the same name.',
    tables: t([{ name: 'n', type: 'int' }], [{ n: 1 }]),
    steps: ['SELECT n, n FROM t'],
    columns: ['n', 'n'],
    expect: { querylens: { error: 'is selected twice' }, sqlite: { rows: [[1, 1]] } },
  },
  {
    // plan.md §27.5 S6: why the oracle only generates scalar subqueries that return one row at most — and why a
    // correlated one that returns a column (§28.5 Q4) is keyed on `sq.id`, with no UPDATE before it that sets `id`.
    id: 'scalar-subquery-many-rows',
    title: 'A subquery used as a value returns two rows',
    kind: 'design',
    querylens: 'An error: a value is one row at most, as PostgreSQL says.',
    sqlite: 'The first row the subquery happens to return, silently.',
    tables: t([{ name: 'n', type: 'int' }], [{ n: 1 }, { n: 2 }]),
    steps: ['SELECT n FROM t WHERE n = (SELECT n FROM t)'],
    columns: ['n'],
    expect: { querylens: { error: 'returned 2 rows' }, sqlite: { rows: [[1]] } },
  },
  {
    // plan.md §28.5 Q3: why every generated subquery in FROM is named.
    id: 'derived-table-name',
    title: 'A subquery in FROM with no name',
    kind: 'design',
    querylens: 'An error: the outer query needs a name to call its columns by, as PostgreSQL says.',
    sqlite: 'Runs, the subquery unnamed.',
    tables: t([{ name: 'n', type: 'int' }], [{ n: 1 }, { n: 2 }]),
    steps: ['SELECT n FROM (SELECT n FROM t WHERE n > 1)'],
    columns: ['n'],
    expect: { querylens: { error: 'needs a name' }, sqlite: { rows: [[2]] } },
  },
  {
    // These four came with the functions (plan.md §30 E5).
    id: 'upper-beyond-ascii',
    title: 'UPPER and LOWER of accented letters',
    kind: 'design',
    querylens: '`UPPER(\'été\')` is `ÉTÉ`, as in PostgreSQL.',
    sqlite: 'Only the letters A to Z change, so it is `éTé`.',
    tables: t([{ name: 's', type: 'text' }], [{ s: 'été' }]),
    steps: ['SELECT UPPER(s) AS x FROM t'],
    columns: ['x'],
    expect: { querylens: { rows: [['ÉTÉ']] }, sqlite: { rows: [['éTé']] } },
  },
  {
    id: 'round-decimal-half',
    title: 'Rounding 1.005 to two decimals',
    kind: 'design',
    querylens: 'Rounds the number as it is written: `ROUND(1.005, 2)` is 1.01, as for PostgreSQL’s `numeric`.',
    sqlite: 'Rounds the nearest binary fraction, which is just below 1.005, to 1.0.',
    tables: t([{ name: 'r', type: 'real' }], [{ r: 1.005 }]),
    steps: ['SELECT ROUND(r, 2) AS x FROM t'],
    columns: ['x'],
    expect: { querylens: { rows: [[1.01]] }, sqlite: { rows: [[1]] } },
  },
  {
    id: 'text-of-whole-reals',
    title: 'A REAL that holds a whole number, as text',
    kind: 'gap',
    querylens: 'Numbers carry no integer/real distinction, so a REAL column holding `3.0` joins to text as `3`.',
    sqlite: 'The column really is REAL, so it is `3.0`.',
    tables: t([{ name: 'r', type: 'real' }], [{ r: 3 }]),
    steps: ["SELECT r || 'x' AS x FROM t"],
    columns: ['x'],
    expect: { querylens: { rows: [['3x']] }, sqlite: { rows: [['3.0x']] } },
  },
  {
    id: 'replace-nothing-with-null',
    title: 'REPLACE with nothing to look for, and NULL to put in',
    kind: 'design',
    querylens: '`REPLACE(s, \'\', NULL)` is NULL, like every function of a NULL here and in PostgreSQL.',
    sqlite: 'With an empty string to look for, the NULL is never read and the text comes back as it was.',
    tables: t([{ name: 's', type: 'text' }], [{ s: 'a' }]),
    steps: ["SELECT REPLACE(s, '', NULL) AS x FROM t"],
    columns: ['x'],
    expect: { querylens: { rows: [[null]] }, sqlite: { rows: [['a']] } },
  },
];
