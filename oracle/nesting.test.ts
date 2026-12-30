// @vitest-environment node
/**
 * Conditions nested in ways the general differential does not write, against SQLite.
 *
 * `generate.ts` builds each query shape on purpose, one subquery form at a time. This suite mixes them: a correlated
 * value beside an ordinary subquery under an `OR`, either one under `SELECT *`, an outer join under a derived table.
 * The first run found two bugs no other suite could reach — `SELECT *` returned a correlated subquery's answer as an
 * extra column, and an ordinary subquery sharing an `OR` with a correlated one was never run, so an `IN` there read as
 * an empty list.
 *
 * The two tables are fixed and only the text varies, so a case is one number, the seed of a small random source: it
 * cannot shrink, but the message carries the SQL. A query QueryLens refuses is not compared, and must be refused with
 * an error, not a crash. Mixed-type comparisons (`ledger.ts`, `mixed-type-comparison`) are never written.
 */

import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { runQuery } from '../src/engine/runQuery.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../src/engine/types.ts';
import type { EngineOptions } from '../src/engine/types.ts';
import { cell, multisetDiff } from './compare.ts';
import { ORACLE_TIMEOUT, oracleParams } from './config.ts';
import { Disagreement, toDatabase } from './harness.ts';
import type { TableSpec } from './model.ts';
import { sqliteRead, sqliteWith } from './sqlite.ts';

vi.setConfig({ testTimeout: ORACLE_TIMEOUT });

/** 0–5 with a NULL every fifth row. */
const spread = (i: number, shift: number) => (i % 5 === 4 ? null : (i * 7 + shift) % 6);
const TABLES: TableSpec[] = [
  {
    name: 'a',
    columns: [{ name: 'id', type: 'int' }, { name: 'n', type: 'int' }, { name: 'g', type: 'int' }, { name: 's', type: 'text' }, { name: 'c', type: 'text' }],
    rows: Array.from({ length: 14 }, (_, i) => ({ id: i, n: spread(i, 1), g: i % 3, s: i % 6 === 2 ? null : ['x', 'y', 'z', 'xy'][i % 4], c: ['x', '', 'y'][i % 3] })),
    indexed: ['id', 'n'],
  },
  {
    name: 'b',
    columns: [{ name: 'bid', type: 'int' }, { name: 'aid', type: 'int' }, { name: 'm', type: 'int' }, { name: 't', type: 'text' }],
    rows: Array.from({ length: 11 }, (_, i) => ({ bid: i, aid: i % 4 === 3 ? null : (i * 5) % 16, m: spread(i, 3), t: i % 5 === 1 ? null : ['y', 'x', 'w'][i % 3] })),
    indexed: ['bid', 'aid'],
  },
];

const OPTIONS: Partial<EngineOptions>[] = [
  {},
  { rowsPerPage: 2 },
  { joinStrategy: 'hash' },
  { joinStrategy: 'sort-merge' },
  { joinStrategy: 'index-nested-loop' },
  { subqueryStrategy: 'unnest' },
  { aggregateStrategy: 'sort' },
];

/** The columns a condition may name, by type. */
interface Scope {
  int: string[];
  text: string[];
}

function scopeOf(table: 'a' | 'b', name = ''): Scope {
  const of = (type: 'int' | 'text') =>
    TABLES.find((t) => t.name === table)!.columns.filter((c) => c.type === type).map((c) => (name ? `${name}.${c.name}` : c.name));
  return { int: of('int'), text: of('text') };
}
const both = (x: Scope, y: Scope): Scope => ({ int: [...x.int, ...y.int], text: [...x.text, ...y.text] });

/** Mulberry32: a query is a pure function of its seed, so a failure replays from the number alone. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const INTS = ['0', '1', '2', '3', '5', '7'];

function writeQuery(rnd: () => number): { sql: string; options: Partial<EngineOptions> } {
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)];
  const chance = (p: number) => rnd() < p;
  const some = (n: number, make: () => string) => [...new Set(Array.from({ length: n }, make))];
  let subqueries = 0;

  const number = (s: Scope, depth = 2): string => {
    const r = rnd();
    if (depth === 0 || r < 0.55) return pick(s.int);
    if (r < 0.7) return pick(INTS);
    return `${pick(s.int)} ${pick(['+', '-', '*'])} ${chance(0.5) ? pick(INTS) : `(${number(s, depth - 1)})`}`;
  };

  const subquery = (outer: Scope, value: boolean): string => {
    const table = pick(['a', 'b'] as const);
    const name = `q${String(++subqueries)}`;
    const own = scopeOf(table, name);
    const list = value ? `${pick(['MAX', 'MIN', 'SUM', 'COUNT'])}(${pick(own.int)})` : pick(own.int);
    const first = chance(0.5) ? `${pick(own.int)} = ${pick(outer.int)}` : condition(own, 1, false);
    const where = chance(0.75) ? ` WHERE ${first}${chance(0.3) ? ` AND ${condition(own, 0, false)}` : ''}` : '';
    return `(SELECT ${list} FROM ${table} ${name}${where})`;
  };

  const condition = (s: Scope, depth = 2, nest = true): string => {
    const r = rnd();
    if (depth > 0 && r < 0.3) return `(${condition(s, depth - 1, nest)} ${pick(['AND', 'OR'])} ${condition(s, depth - 1, nest)})`;
    if (depth > 0 && r < 0.4) return `NOT (${condition(s, depth - 1, nest)})`;
    if (r < 0.55) return `${number(s)} ${pick(['=', '<', '>', '<=', '>=', '<>'])} ${number(s, 1)}`;
    if (r < 0.62) return `${pick(s.text)} ${pick(['=', '<', '>', '<>'])} ${chance(0.5) ? pick(["'x'", "'y'", "''", "'xy'"]) : pick(s.text)}`;
    if (r < 0.68) return `${pick([...s.int, ...s.text])} IS ${pick(['', 'NOT '])}NULL`;
    if (r < 0.74) return `${pick(s.int)} ${pick(['', 'NOT '])}IN (${[pick(INTS), pick(INTS), ...(chance(0.2) ? ['NULL'] : [])].join(', ')})`;
    if (r < 0.78) return `${pick(s.text)} ${pick(['', 'NOT '])}LIKE ${pick(["'x%'", "'%y'", "'_'", "'%'", "''"])}`;
    if (!nest || r < 0.82) return `${pick(s.int)} ${pick(['', 'NOT '])}BETWEEN ${pick(INTS)} AND ${pick(INTS)}`;
    if (r < 0.88) return `${pick(s.int)} ${pick(['', 'NOT '])}IN ${subquery(s, false)}`;
    if (r < 0.92) return `${pick(['', 'NOT '])}EXISTS ${subquery(s, false)}`;
    return `${pick(s.int)} ${pick(['=', '<', '>'])} ${subquery(s, true)}`;
  };

  const from = (): [string, Scope] => {
    const r = rnd();
    if (r < 0.35) return ['a', scopeOf('a', 'a')];
    if (r < 0.5) return ['b x', scopeOf('b', 'x')];
    if (r < 0.8) {
      const kind = pick(['JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN']);
      return [`a ${kind} b ON ${pick(['a.id = b.aid', 'a.n = b.m', 'a.id = b.bid'])}`, both(scopeOf('a', 'a'), scopeOf('b', 'b'))];
    }
    if (r < 0.9) return [`a p JOIN a q ON ${pick(['p.id = q.n', 'p.g = q.id'])}`, both(scopeOf('a', 'p'), scopeOf('a', 'q'))];
    return [`(SELECT * FROM a WHERE ${condition(scopeOf('a'), 1, false)}) d`, scopeOf('a', 'd')];
  };

  const [source, s] = from();
  const where = chance(0.85) ? ` WHERE ${condition(s)}` : '';
  const options = pick(OPTIONS);
  if (chance(0.3)) {
    const groups = some(chance(0.3) ? 2 : 1, () => pick([...s.int, ...s.text]));
    // The first is always numeric, since HAVING compares it with a number.
    const aggregates = [
      ...new Set([
        pick(['COUNT(*)', `COUNT(${pick(s.text)})`, `SUM(${pick(s.int)})`, `AVG(${pick(s.int)})`, `COUNT(DISTINCT ${pick(s.int)})`]),
        ...(chance(0.5) ? [`${pick(['MIN', 'MAX'])}(${pick([...s.int, ...s.text])})`] : []),
      ]),
    ];
    const having = chance(0.4) ? ` HAVING ${aggregates[0]} ${pick(['>', '=', '<>'])} ${pick(INTS)}` : '';
    return { sql: `SELECT ${[...groups, ...aggregates].join(', ')} FROM ${source}${where} GROUP BY ${groups.join(', ')}${having}`, options };
  }
  const list = chance(0.35) ? '*' : some(1 + Math.floor(rnd() * 3), () => pick([...s.int, ...s.text])).join(', ');
  return { sql: `SELECT ${list !== '*' && chance(0.2) ? 'DISTINCT ' : ''}${list} FROM ${source}${where}`, options };
}

it('conditions and subqueries nested at random return SQLite’s rows, or are refused with an error', () => {
  const db = toDatabase(TABLES);
  const lite = sqliteWith(TABLES);
  let compared = 0;
  let total = 0;
  const seen = { correlatedUnderStar: 0, mixedUnderOr: 0 };
  fc.assert(
    fc.property(fc.noShrink(fc.integer({ min: 0, max: 0x7fffffff })), (seed) => {
      const { sql, options } = writeQuery(random(seed));
      const expected = sqliteRead(lite, sql);
      const result = runQuery(sql, db, { ...DEFAULT_ENGINE_OPTIONS, ...options });
      total++;
      if (result.error) return;
      compared++;
      const correlated = result.events.some((e) => e.stage === 'execute' && (e.op === 'Apply' || e.op === 'GroupJoin'));
      if (correlated && sql.startsWith('SELECT *')) seen.correlatedUnderStar++;
      if (correlated && / OR /.test(sql) && (sql.match(/\(SELECT/g)?.length ?? 0) > 1) seen.mixedUnderOr++;
      const diff = multisetDiff(result.rows.map((row) => Object.values(row).map(cell)), expected);
      if (diff) throw new Disagreement(`${sql}  with ${JSON.stringify(options)}`, diff);
    }),
    oracleParams(3),
  );
  // Not vacuous: most queries are ones QueryLens runs, and the two shapes that were wrong still come up.
  if (total >= 3000) {
    expect(compared / total).toBeGreaterThan(0.85);
    expect(seen.correlatedUnderStar).toBeGreaterThan(5);
    expect(seen.mixedUnderOr).toBeGreaterThan(5);
  }
});
