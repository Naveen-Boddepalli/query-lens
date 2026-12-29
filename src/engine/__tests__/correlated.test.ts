/**
 * plan.md §28.5 Q4 — correlated scalar subqueries, decorrelated. One runs as an apply, the subquery again for every
 * outer row, or unnested into a LEFT JOIN onto its table grouped once — and the naive rewrite turns a COUNT's zero into
 * NULL: the COUNT bug. Two rows for one outer row are an error, as S6.
 */

import { describe, expect, it } from 'vitest';
import { createTraceProjector } from '../viewState.ts';
import { parseStatement } from '../parser/parser.ts';
import { runQuery } from '../runQuery.ts';
import { DATASETS } from '../datasets.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, PlanNode, RunResult, SubqueryStrategy } from '../types.ts';

const shop = () => DATASETS.shop.make();
const run = (sql: string, subqueryStrategy?: SubqueryStrategy, db: Database = shop()) =>
  runQuery(sql, db, { ...DEFAULT_ENGINE_OPTIONS, ...(subqueryStrategy ? { subqueryStrategy } : {}) });
const ok = (sql: string, strategy?: SubqueryStrategy): RunResult => {
  const r = run(sql, strategy);
  if (r.error) throw new Error(`${sql}: ${r.error.message}`);
  return r;
};
const values = (r: RunResult) => r.rows.map((row) => Object.values(row));
function finalPlan(r: RunResult): PlanNode {
  const last = r.events.filter((e) => e.stage === 'plan' || e.stage === 'optimize').at(-1)!;
  return last.stage === 'optimize' ? last.after : last.stage === 'plan' ? last.planTree : (null as never);
}
const labels = (node: PlanNode): string[] => [node.label, ...(node.children ?? []).flatMap(labels)];
const diskReads = (r: RunResult) => createTraceProjector(r.events, DEFAULT_ENGINE_OPTIONS).at(r.events.length).bufferStats.misses;

const COUNTS = 'SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) FROM customers c';
const NONE = 'SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) = 0';
const STRATEGIES: SubqueryStrategy[] = ['apply', 'unnest'];

describe('the two ways, and the COUNT bug (plan.md §28.5 Q4)', () => {
  it('an apply and the unnested join return the same counts — 0 for the three customers with no orders', () => {
    const expected = [
      ['alice', 7], ['bruno', 5], ['carmen', 5], ['dmitri', 0], ['esme', 4], ['farid', 4],
      ['greta', 4], ['hugo', 3], ['ines', 0], ['jonas', 3], ['keiko', 3], ['lars', 0],
    ];
    for (const s of STRATEGIES) expect(values(ok(COUNTS, s)), s).toEqual(expected);
    expect(values(ok(COUNTS))).toEqual(expected); // apply is the default
  });

  it('the naive rewrite turns those zeros into NULL, and `= 0` then finds nobody', () => {
    const naive = values(ok(COUNTS, 'naive-unnest'));
    expect(naive.filter(([, n]) => n === null).map(([name]) => name)).toEqual(['dmitri', 'ines', 'lars']);
    expect(values(ok(NONE, 'apply'))).toEqual([['dmitri'], ['ines'], ['lars']]);
    expect(values(ok(NONE, 'unnest'))).toEqual([['dmitri'], ['ines'], ['lars']]);
    expect(values(ok(NONE, 'naive-unnest'))).toEqual([]);
  });

  it('the trace names the bug where it happens, and the fix where it is made', () => {
    expect(ok(COUNTS, 'naive-unnest').events.some((e) => /the COUNT bug/.test(e.label) && e.stage === 'execute')).toBe(true);
    expect(ok(COUNTS, 'unnest').events.some((e) => e.stage === 'execute' && /the zero a missing group means/.test(e.label))).toBe(true);
  });

  it('SUM, MIN, MAX and AVG over no rows are NULL anyway, so the naive rewrite is right for them', () => {
    const sql = 'SELECT p.name, (SELECT SUM(o.qty) FROM orders o WHERE o.productId = p.id) FROM products p';
    const a = values(ok(sql, 'apply'));
    expect(a.at(-1)).toEqual(['vase', null]);
    expect(values(ok(sql, 'naive-unnest'))).toEqual(a);
  });

  it('COUNT(column) skips NULLs, and a COUNT over no rows is 0 either way', () => {
    const sql = 'SELECT name, (SELECT COUNT(o.qty) FROM orders o WHERE o.customerId = c.id AND o.qty > 2) FROM customers c';
    expect(values(ok(sql, 'unnest'))).toEqual(values(ok(sql, 'apply')));
  });

  it('the price: the apply reads orders once per customer, the join once in all', () => {
    const apply = ok(COUNTS, 'apply');
    const unnest = ok(COUNTS, 'unnest');
    expect(labels(finalPlan(apply))).toContain('Apply c ⟕ o');
    expect(labels(finalPlan(unnest))).toEqual(expect.arrayContaining(['Left join (grouped) c ⟕ o', 'HashAggregate']));
    expect(apply.events.filter((e) => e.stage === 'execute' && e.op === 'Apply')).toHaveLength(12);
    expect(diskReads(apply)).toBeGreaterThan(3 * diskReads(unnest));
  });

  it('in WHERE, the conjuncts that need no answer filter first, below the Apply', () => {
    const r = ok("SELECT name FROM customers c WHERE city = 'Lisbon' AND (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) > 4", 'apply');
    const applies = r.events.filter((e) => e.stage === 'execute' && e.op === 'Apply').length;
    const lisbon = shop().tables.customers!.rows.filter((row) => row.city === 'Lisbon').length;
    expect(applies).toBe(lisbon);
    expect(labels(finalPlan(r))[1]).toBe('Filter');
  });

  it('two in one query, one in the list and one in WHERE, agree both ways', () => {
    const sql = 'SELECT name, (SELECT MAX(o.qty) FROM orders o WHERE c.id = o.customerId) FROM customers c WHERE (SELECT MIN(o2.qty) FROM orders o2 WHERE o2.customerId = c.id) > 1';
    expect(values(ok(sql, 'unnest'))).toEqual(values(ok(sql, 'apply')));
    expect(values(ok(sql, 'apply')).length).toBeGreaterThan(0);
  });

  it('over a JOIN, the subquery reads the joined row', () => {
    const sql = 'SELECT c.name, o.id FROM customers c JOIN orders o ON o.customerId = c.id WHERE (SELECT MAX(p.price) FROM products p WHERE p.id = o.productId) > 20';
    const a = ok(sql, 'apply');
    expect(values(ok(sql, 'unnest'))).toEqual(values(a));
    const db = shop();
    const price = new Map(db.tables.products!.rows.map((p) => [p.id, p.price as number]));
    const customers = new Set(db.tables.customers!.rows.map((c) => c.id));
    const want = db.tables.orders!.rows.filter((o) => customers.has(o.customerId) && (price.get(o.productId) ?? 0) > 20).length;
    expect(a.rows).toHaveLength(want);
  });

  it('`*` keeps the tables’ columns and drops the answer WHERE read', () => {
    const sql = 'SELECT * FROM orders WHERE qty < (SELECT MAX(p.price) FROM products p WHERE p.id = orders.productId)';
    for (const s of STRATEGIES) expect(Object.keys(ok(sql, s).rows[0]!), s).toEqual(['id', 'customerId', 'productId', 'qty']);
    // So a query over it cannot see the answer either.
    expect(Object.keys(ok(`SELECT * FROM (${sql}) d`).rows[0]!)).toEqual(['id', 'customerId', 'productId', 'qty']);
  });

  it('an ordinary subquery beside a correlated one under an OR is run', () => {
    const correlated = 'id > (SELECT MIN(p.price) FROM products p WHERE p.id = orders.productId)';
    const ids = (where: string) => ok(`SELECT id FROM orders WHERE ${where}`).rows.map((r) => r.id as number);
    const either = (x: number[], y: number[]) => [...new Set([...x, ...y])].sort((m, n) => m - n);
    const listed = 'id IN (SELECT id FROM products)';
    expect(ids(listed)).toHaveLength(8);
    expect(ids(`${correlated} OR ${listed}`)).toEqual(either(ids(correlated), ids(listed)));
    const above = 'qty > (SELECT MIN(id) FROM products)';
    expect(ids(`${correlated} OR ${above}`)).toEqual(either(ids(correlated), ids(above)));
  });

  it('EXPLAIN shows each shape', () => {
    expect(values(ok(`EXPLAIN ${COUNTS}`, 'apply')).flat().join('\n')).toMatch(/Apply c ⟕ o/);
    expect(values(ok(`EXPLAIN ${COUNTS}`, 'unnest')).flat().join('\n')).toMatch(/Left join \(grouped\) c ⟕ o .*no group: 0/);
    expect(values(ok(`EXPLAIN ${COUNTS}`, 'naive-unnest')).flat().join('\n')).toMatch(/no group: NULL \(the naive rewrite\)/);
  });

  it('a table correlated with itself: under an alias its own name is the outer query’s', () => {
    // Each order and how many orders its customer placed — `orders` read twice, the inner one as `o2`.
    const SELF = 'SELECT id, (SELECT COUNT(*) FROM orders AS o2 WHERE o2.customerId = orders.customerId) FROM orders WHERE id < 4';
    for (const s of STRATEGIES) expect(values(ok(SELF, s)), s).toEqual([[1, 7], [2, 5], [3, 7]]);
    const p = parseStatement('SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE orders.customerId = c.id) = 0');
    expect(p.ok ? '' : p.error.hint).toBe('In this subquery `orders` is called `o` — write `o.customerId`.');
  });

  it('leaves the database it was given untouched', () => {
    const db = shop();
    const before = JSON.stringify(db);
    run(COUNTS, 'unnest', db);
    run(COUNTS, 'apply', db);
    expect(JSON.stringify(db)).toBe(before);
  });
});

describe('a column, not an aggregate: two rows are still an error (plan.md §28.5 Q4, as S6)', () => {
  const ONE = 'SELECT id, (SELECT p.name FROM products p WHERE p.id = o.productId) FROM orders o WHERE id < 4';
  const MANY = 'SELECT name, (SELECT o.qty FROM orders o WHERE o.customerId = c.id) FROM customers c';

  it('one matching row gives its value; none gives NULL', () => {
    expect(values(ok(ONE)).map(([id, name]) => [id, typeof name])).toEqual([[1, 'string'], [2, 'string'], [3, 'string']]);
    const none = ok("SELECT name, (SELECT o.qty FROM orders o WHERE o.customerId = c.id AND o.qty > 100) FROM customers c WHERE name = 'dmitri'");
    expect(values(none)).toEqual([['dmitri', null]]);
  });

  it('two stop the query, whichever way was asked for — unnesting it would duplicate the row instead', () => {
    for (const s of ['apply', 'unnest', 'naive-unnest'] as const) {
      const r = run(MANY, s);
      expect(r.error?.message, s).toMatch(/returned 7 rows for the row with c\.id = 1, but a subquery used as a value must return at most one/);
      expect(r.rows).toEqual([]);
    }
    expect(ok(ONE, 'unnest').events.some((e) => e.stage === 'plan' && /Unnesting was asked for, but this subquery returns a column/.test(e.label))).toBe(true);
  });
});

describe('what is refused, and where it says so (plan.md §28.5 Q4)', () => {
  const refused = (sql: string) => run(sql).error?.message ?? '(ran)';
  it('a correlation that is not one equality', () => {
    expect(refused('SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.qty > c.id) = 0')).toMatch(/without an equality/);
    expect(refused('SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id AND o.qty > c.id) = 0')).toMatch(/more than one condition/);
  });
  it('a subquery shape outside what both strategies run', () => {
    expect(refused('SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id GROUP BY o.productId) FROM customers c')).toMatch(/has a GROUP BY/);
    expect(refused('SELECT name, (SELECT o.qty * 2 FROM orders o WHERE o.customerId = c.id) FROM customers c')).toMatch(/computes its value/);
    expect(refused('SELECT name, (SELECT MAX(o.qty) FROM orders o WHERE o.customerId = c.id LIMIT 1) FROM customers c')).toMatch(/has a LIMIT/);
  });
  it('an outer query that groups, or a compound', () => {
    expect(refused('SELECT city, COUNT(*) FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) > 0 GROUP BY city')).toMatch(/query that groups/);
    expect(refused('SELECT name, (SELECT COUNT(o.qty) FROM orders o WHERE o.customerId = c.id) FROM customers c UNION SELECT name, 1 FROM products')).toMatch(/UNION, INTERSECT or EXCEPT/);
  });
  it('the subquery reusing an outer name', () => {
    expect(refused('SELECT c.name FROM customers c JOIN orders o ON o.customerId = c.id WHERE (SELECT COUNT(*) FROM orders o WHERE o.productId = c.id) > 0')).toMatch(/already in the outer query/);
  });
  it('the parser: a table neither scope has, a correlated one where only a constant runs, or one that joins', () => {
    const parseError = (sql: string) => {
      const p = parseStatement(sql);
      return p.ok ? '(parsed)' : p.error.message;
    };
    expect(parseError('SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = x.id) = 0')).toBe('There is no table called `x` in this subquery or the query around it.');
    expect(parseError('UPDATE customers SET city = (SELECT MAX(o.qty) FROM orders o WHERE o.customerId = customers.id)')).toMatch(/not supported in an UPDATE/);
    expect(parseError('DELETE FROM customers WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = customers.id) = 0')).toMatch(/not supported in a DELETE/);
    expect(parseError('SELECT city, COUNT(*) FROM customers GROUP BY city HAVING (SELECT COUNT(*) FROM orders o WHERE o.customerId = customers.id) > 0')).toMatch(/not supported in HAVING/);
    expect(parseError('SELECT name, (SELECT COUNT(*) FROM orders o JOIN products p ON p.id = o.productId WHERE o.customerId = c.id) FROM customers c')).toMatch(/There is no table called `c`/);
  });
  it('a subquery that names nothing outside itself still runs once, first (S6)', () => {
    const r = ok('SELECT name, (SELECT MAX(qty) FROM orders) FROM customers c LIMIT 2');
    expect(values(r)).toEqual([['alice', 4], ['bruno', 4]]);
    expect(r.events.some((e) => e.stage === 'execute' && (e.op === 'Apply' || e.op === 'GroupJoin'))).toBe(false);
  });
});
