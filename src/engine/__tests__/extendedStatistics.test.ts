/**
 * plan.md §28.5 Q1 — `CREATE STATISTICS`: a statistics object over two columns, PostgreSQL's statement. It parses
 * and refuses the way PostgreSQL's does where QueryLens covers it, computes a functional-dependency degree and a pair's
 * distinct count, and moves the planner's estimate for an `AND` of both columns and a `GROUP BY` or `DISTINCT` of both,
 * with the estimate it replaced kept beside it on the plan.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DATASETS } from '../datasets.ts';
import { finalPlan, qError } from '../explain.ts';
import { parseStatement } from '../parser/parser.ts';
import { runQuery } from '../runQuery.ts';
import { analyzeTable, computeExtended, dependencyDegree, pairNdistinct } from '../stats.ts';
import type { Database, ExtendedStatisticsDef, PlanNode, Row, Table } from '../types.ts';

const CORRELATED = "SELECT * FROM employees WHERE department = 'engineering' AND office = 'building-1'";
const BOTH: ExtendedStatisticsDef = { name: 'dept_office', columns: ['department', 'office'], kinds: ['dependencies', 'ndistinct'] };

/** The employees preset, its table given these definitions (and, when asked, analyzed afterwards). */
function employees(defs: ExtendedStatisticsDef[] = [], analyzed = false): Database {
  const db = DATASETS.employees.make();
  const table = db.tables['employees']!;
  table.statistics = defs;
  if (analyzed) table.stats = analyzeTable(table);
  return db;
}

/** The node extended statistics priced, if any did; otherwise the topmost node with an estimate. */
function priced(sql: string, db: Database): PlanNode {
  const r = runQuery(sql, db);
  expect(r.error, sql).toBeUndefined();
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => {
    nodes.push(n);
    for (const c of n.children ?? []) walk(c);
  };
  walk(finalPlan(r.events)!);
  const node = nodes.find((n) => n.estWithout) ?? nodes.find((n) => n.estRows !== undefined);
  if (!node) throw new Error(`no priced node for ${sql}`);
  return node;
}

const explain = (sql: string, db: Database) => runQuery(`EXPLAIN ANALYZE ${sql}`, db).rows.map((r) => r['QUERY PLAN'] as string);

describe('parsing CREATE STATISTICS', () => {
  it.each([
    ['CREATE STATISTICS s ON a, b FROM t', ['dependencies', 'ndistinct', 'mcv']],
    ['create statistics s (dependencies) on a, b from t;', ['dependencies']],
    ['CREATE STATISTICS s (NDISTINCT) ON a, b FROM t', ['ndistinct']],
    ['CREATE STATISTICS s (ndistinct, dependencies, ndistinct) ON a, b FROM t', ['dependencies', 'ndistinct']],
  ])('reads %s', (sql, kinds) => {
    const out = parseStatement(sql);
    expect(out.ok && out.ast).toMatchObject({ kind: 'createStatistics', name: 's', kinds, columns: [{ name: 'a' }, { name: 'b' }], table: { name: 't' } });
  });

  it.each([
    ['CREATE STATISTICS s (histogram) ON a, b FROM t', /Expected dependencies, ndistinct or mcv/],
    ['CREATE STATISTICS s ON a FROM t', /exactly two columns, not 1/],
    ['CREATE STATISTICS s ON a, b, c FROM t', /exactly two columns, not 3/],
    ['CREATE STATISTICS s ON a, a FROM t', /must be different/],
    ['CREATE STATISTICS ON a, b FROM t', /Expected a name/],
    ['CREATE STATISTICS s ON a, b', /FROM/],
  ])('refuses %s, and says why', (sql, message) => {
    const out = parseStatement(sql);
    expect(out.ok).toBe(false);
    expect(!out.ok && out.error.message).toMatch(message);
  });
});

it('any other CREATE is refused with a pointer to the one that runs', () => {
  const out = parseStatement('CREATE TABLE t (a int)');
  expect(!out.ok && out.error.hint).toMatch(/The one CREATE QueryLens runs is CREATE STATISTICS/);
});

describe('running CREATE STATISTICS', () => {
  it('hands back the definition and what it would hold, and changes no rows', () => {
    const db = employees();
    const before = db.tables['employees']!.rows;
    const r = runQuery('CREATE STATISTICS dept_office (dependencies, ndistinct) ON department, office FROM employees', db);
    expect(r.error).toBeUndefined();
    expect(r.statistics).toEqual({ table: 'employees', definition: BOTH });
    expect(r.rows).toEqual([
      { statistics: 'dept_office', kind: 'dependencies', columns: 'department → office', value: 1 },
      { statistics: 'dept_office', kind: 'dependencies', columns: 'office → department', value: 1 },
      { statistics: 'dept_office', kind: 'ndistinct', columns: 'department, office', value: 25 },
    ]);
    expect(db.tables['employees']!.rows).toBe(before);
    expect(db.tables['employees']!.statistics).toEqual([]);
    const said = r.events.find((e) => e.stage === 'result')!.label;
    expect(said).toMatch(/`department` fixes `office` outright \(degree 1\)/);
    expect(said).toMatch(/has not been analyzed, so the planner reads its live rows/);
  });

  it('says an analyzed table ignores it until ANALYZE runs again', () => {
    const r = runQuery('CREATE STATISTICS d (dependencies) ON department, salary FROM employees', employees([], true));
    const said = r.events.find((e) => e.stage === 'result')!.label;
    expect(said).toMatch(/was analyzed before these existed/);
    expect(said).toMatch(/fixes `salary` in \d+% of rows/);
  });

  it.each([
    ['CREATE STATISTICS s ON a, b FROM nowhere', /no table called `nowhere`/],
    ['CREATE STATISTICS s ON department, floor FROM employees', /`employees` has no column `floor`/],
  ])('refuses %s', (sql, message) => {
    const r = runQuery(sql, employees());
    expect(r.error?.message).toMatch(message);
    expect(r.statistics).toBeUndefined();
  });

  it('refuses a name already used, on any table', () => {
    const r = runQuery('CREATE STATISTICS dept_office (ndistinct) ON id, salary FROM employees', employees([BOTH]));
    expect(r.error?.message).toMatch(/`dept_office` already exist, on `employees`/);
  });
});

describe('the dependency degree and the pair’s distinct count', () => {
  const rows = (pairs: [unknown, unknown][]): Row[] => pairs.map(([a, b]) => ({ a, b }) as Row);

  it('is 1 when the first column decides the second, and the share of rows in deciding groups otherwise', () => {
    expect(dependencyDegree(rows([[1, 'x'], [1, 'x'], [2, 'y']]), 'a', 'b')).toBe(1);
    // a=1 has two values of b; a=2 has one: one row of four supports it.
    expect(dependencyDegree(rows([[1, 'x'], [1, 'y'], [1, 'x'], [2, 'y']]), 'a', 'b')).toBe(0.25);
    // b decides a here though a does not decide b.
    expect(dependencyDegree(rows([[1, 'x'], [1, 'y'], [2, 'z']]), 'b', 'a')).toBe(1);
    expect(dependencyDegree([], 'a', 'b')).toBe(0);
  });

  it('counts NULL as a value, in both', () => {
    expect(dependencyDegree(rows([[null, 'x'], [null, 'x'], [1, null]]), 'a', 'b')).toBe(1);
    expect(pairNdistinct(rows([[null, null], [null, null], [1, null], [null, 1]]), 'a', 'b')).toBe(3);
  });

  it('a degree lies in [0, 1]; the pairs are at least each column’s distinct values and at most their product and the rows', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 5 }), fc.constantFrom('p', 'q', 'r', null)), { minLength: 1, maxLength: 60 }), (pairs) => {
        const rs = rows(pairs);
        for (const [f, t] of [['a', 'b'], ['b', 'a']] as const) {
          const d = dependencyDegree(rs, f, t);
          expect(d).toBeGreaterThanOrEqual(0);
          expect(d).toBeLessThanOrEqual(1);
        }
        const distinct = (c: 'a' | 'b') => new Set(rs.map((r) => JSON.stringify(r[c]))).size;
        const n = pairNdistinct(rs, 'a', 'b');
        expect(n).toBeGreaterThanOrEqual(Math.max(distinct('a'), distinct('b')));
        expect(n).toBeLessThanOrEqual(Math.min(rs.length, distinct('a') * distinct('b')));
        expect(n).toBe(runQuery('SELECT a, b FROM t GROUP BY a, b', { tables: { t: { name: 't', columns: ['a', 'b'], rows: rs } } }).rows.length);
      }),
      { numRuns: 100, seed: 28 },
    );
  });

  it('builds only the kinds asked for', () => {
    const table = employees().tables['employees']!;
    expect(computeExtended(table.rows, { ...BOTH, kinds: ['ndistinct'] })).toEqual({ name: 'dept_office', columns: ['department', 'office'], ndistinct: 25 });
    expect(computeExtended(table.rows, { ...BOTH, kinds: ['dependencies'] }).ndistinct).toBeUndefined();
  });
});

describe('the planner reading it', () => {
  it('the correlated AND: 0 rows estimated without (11.0×), 10 with — the real count', () => {
    const without = priced(CORRELATED, employees());
    expect(without.estRows).toBe(0);
    expect(without.estWithout).toBeUndefined();
    const node = priced(CORRELATED, employees([BOTH]));
    expect(node.estRows).toBe(10);
    expect(node.estWithout).toEqual({ rows: 0, statistics: 'dept_office' });
    expect(node.estBasis).toMatch(/department → office in dept_office/);
    expect(qError(node.estRows!, 10)).toBeLessThan(1.5);
  });

  it('EXPLAIN ANALYZE prints both estimates and no q-error once it is right', () => {
    const before = explain(CORRELATED, employees()).find((l) => l.includes('SeqScan'))!;
    expect(before).toMatch(/q-error 11\.0×/);
    const after = explain(CORRELATED, employees([BOTH])).find((l) => l.includes('SeqScan'))!;
    expect(after).toMatch(/est ~10 rows, ~0 without dept_office; actual 10 rows/);
    expect(after).not.toMatch(/q-error/);
  });

  it('GROUP BY and DISTINCT of both: 250 groups without, 25 with ndistinct; dependencies alone leave them', () => {
    for (const sql of ['SELECT department, office, COUNT(*) FROM employees GROUP BY department, office', 'SELECT DISTINCT department, office FROM employees']) {
      expect(priced(sql, employees()).estRows, sql).toBe(250);
      const node = priced(sql, employees([BOTH]));
      expect(node.estRows, sql).toBe(25);
      expect(node.estWithout, sql).toEqual({ rows: 250, statistics: 'dept_office' });
      expect(priced(sql, employees([{ ...BOTH, kinds: ['dependencies'] }])).estRows, sql).toBe(250);
    }
  });

  it('ndistinct alone leaves the AND where it was', () => {
    expect(priced(CORRELATED, employees([{ ...BOTH, kinds: ['ndistinct'] }])).estRows).toBe(0);
  });

  it('keeps the other conjuncts’ selectivities, multiplied in', () => {
    const sql = `${CORRELATED} AND salary > 0`;
    const node = priced(sql, employees([BOTH]));
    expect(node.estWithout?.statistics).toBe('dept_office');
    expect(node.estRows).toBeGreaterThan(0);
  });

  it('assumes the values asked for go together: an office the department never uses still gets ten rows', () => {
    const sql = "SELECT * FROM employees WHERE department = 'engineering' AND office = 'building-2'";
    const db = employees([BOTH]);
    expect(runQuery(sql, db).rows).toHaveLength(0);
    expect(priced(sql, db).estRows).toBe(10);
  });

  it('an analyzed table reads its snapshot: a definition made after ANALYZE counts only once ANALYZE runs again', () => {
    const db = employees([], true);
    const table: Table = db.tables['employees']!;
    table.statistics = [BOTH];
    expect(priced(CORRELATED, db).estRows).toBe(0);
    const analyzed = runQuery('ANALYZE employees', db);
    expect(analyzed.analyze?.stats.extended).toEqual([computeExtended(table.rows, BOTH)]);
    table.stats = analyzed.analyze!.stats;
    expect(priced(CORRELATED, db).estRows).toBe(10);
  });
});

describe('most-common pairs', () => {
  const mcv: ExtendedStatisticsDef = { ...BOTH, name: 'pairs', kinds: ['mcv'] };
  const wrong = CORRELATED.replace('building-1', 'building-2');

  it('prints the five most frequent pairs, breaking ties in scan order', () => {
    const result = runQuery('CREATE STATISTICS pairs (MCV, mcv) ON department, office FROM employees', employees());
    expect(result.statistics?.definition).toEqual(mcv);
    expect(result.rows).toHaveLength(5);
    expect(result.rows[0]).toEqual({ statistics: 'pairs', kind: 'mcv', columns: '["engineering","building-1"]', value: 10 });
  });

  it.each([false, true])('compares all estimates and prefers mcv over an earlier dependency (analyzed %s)', (analyzed) => {
    const db = employees([BOTH, mcv], analyzed);
    expect(priced(CORRELATED, db).estBasis).toContain('10/250');
    expect(explain(CORRELATED, db).join(' ')).toContain('est ~10 rows (mcv pairs), ~10 dependencies, ~0 without; actual 10 rows');
    expect(explain(wrong, db).join(' ')).toContain('est ~0 rows (mcv pairs), ~10 dependencies, ~0 without) Result: 0 rows');
    const rare = "SELECT * FROM employees WHERE 'building-6' = office AND department = 'legal'";
    expect(runQuery(rare, db).rows).toHaveLength(10);
    const fallback = priced(rare, db);
    expect(fallback.estRows).toBe(0);
    expect(fallback.estBasis).toContain('200/250 remaining');
  });

  it('caps an unlisted estimate at the remaining row count and keeps the snapshot until refreshed', () => {
    const db = employees([mcv]);
    const t = db.tables.employees!;
    t.rows = t.rows.slice(0, 51);
    t.stats = analyzeTable(t);
    expect(priced(wrong, db).estRows).toBe(1);
    t.rows.push(...t.rows.slice(0, 10));
    // The scan scales the old 10/51 frequency by the current 61 rows.
    const stale = priced(CORRELATED, db);
    expect(stale.estRows).toBe(12);
    expect(stale.estBasis).toContain('10/51');
    t.stats = analyzeTable(t);
    expect(priced(CORRELATED, db).estRows).toBe(20);
  });
});
