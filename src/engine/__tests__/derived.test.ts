/**
 * plan.md §28.5 Q3 — subqueries in `FROM` and a non-recursive `WITH`. Each is inlined into the query that reads it, so
 * a predicate pushes down into it, or materialized — run first into a table of its own, which a predicate cannot
 * reach inside. The same answer either way; a different plan.
 */

import { describe, expect, it } from 'vitest';
import { parseStatement } from '../parser/parser.ts';
import { toDisplayTree } from '../parser/index.ts';
import { runQuery } from '../runQuery.ts';
import { DATASETS } from '../datasets.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { ASTNode, Database, PlanNode, Row, RunResult } from '../types.ts';

const shop = () => DATASETS.shop.make();
const run = (sql: string, db: Database = shop()) => runQuery(sql, db, DEFAULT_ENGINE_OPTIONS);
const ok = (sql: string): RunResult => {
  const r = run(sql);
  if (r.error) throw new Error(`${sql}: ${r.error.message}`);
  return r;
};
const sorted = (rows: readonly Row[]) => rows.map((r) => JSON.stringify(r)).sort();
const notes = (r: RunResult) => r.events.filter((e) => e.stage === 'parse' && / is (inlined|materialized|never read)/.test(e.label)).map((e) => e.label);
/** The plan that ran: the last tree the plan and optimize stages showed. */
function finalPlan(r: RunResult): PlanNode {
  const last = r.events.filter((e) => e.stage === 'plan' || e.stage === 'optimize').at(-1)!;
  return last.stage === 'optimize' ? last.after : last.stage === 'plan' ? last.planTree : (null as never);
}
const labels = (node: PlanNode): string[] => [node.label, ...(node.children ?? []).flatMap(labels)];
const kinds = (node: ASTNode): string[] => [node.kind, ...(node.children ?? []).flatMap(kinds)];

describe('parsing (plan.md §28.5 Q3)', () => {
  it('reads a subquery in FROM and in a JOIN, under its name, with column names after it', () => {
    const out = parseStatement('SELECT b.id FROM customers c JOIN (SELECT id, customerId FROM orders) AS b (oid, cid) ON b.cid = c.id');
    expect(out.ok).toBe(true);
    if (!out.ok || out.ast.kind !== 'select') return;
    const ref = out.ast.joins![0]!.table;
    expect(ref.name).toBe('b');
    expect(ref.derived?.sql).toBe('SELECT id, customerId FROM orders');
    expect(ref.derived?.columnNames).toEqual(['oid', 'cid']);
  });

  it('reads WITH, several queries, each MATERIALIZED, NOT MATERIALIZED or neither, with column names', () => {
    const out = parseStatement(
      'WITH a AS (SELECT * FROM orders), b (k, n) AS MATERIALIZED (SELECT customerId, COUNT(*) FROM a GROUP BY customerId), c AS NOT MATERIALIZED (SELECT * FROM customers) SELECT * FROM c',
    );
    expect(out.ok).toBe(true);
    if (!out.ok || out.ast.kind !== 'select') return;
    expect(out.ast.with!.map((x) => [x.name, x.materialized, x.columnNames])).toEqual([
      ['a', undefined, undefined],
      ['b', true, ['k', 'n']],
      ['c', false, undefined],
    ]);
    expect(out.ast.span.from).toBe(0);
    const tree = toDisplayTree(out.ast);
    expect(tree.children![0]!.kind).toBe('With');
    expect(tree.children![0]!.children!.map((c) => [c.label, c.detail])).toEqual([
      ['a', undefined],
      ['b', '(k, n) AS MATERIALIZED'],
      ['c', 'AS NOT MATERIALIZED'],
    ]);
  });

  it('draws a subquery in FROM as its own SELECT under the FROM node', () => {
    const out = parseStatement('SELECT * FROM (SELECT id FROM orders WHERE qty > 2) AS big');
    if (!out.ok || out.ast.kind !== 'select') throw new Error('parse');
    expect(kinds(toDisplayTree(out.ast)).filter((k) => k === 'SelectStatement')).toHaveLength(2);
  });

  it.each([
    ['SELECT * FROM (SELECT * FROM orders)', 'A subquery in FROM needs a name.'],
    ['WITH RECURSIVE t AS (SELECT * FROM orders) SELECT * FROM t', '`WITH RECURSIVE` is not supported.'],
    ['WITH t AS (SELECT * FROM orders) SELECT id FROM t UNION SELECT id FROM t', 'WITH before a UNION is not supported yet.'],
    ['WITH t AS (SELECT * FROM orders), t AS (SELECT * FROM customers) SELECT * FROM t', '`t` is named twice in this WITH.'],
    ['WITH t AS (SELECT id FROM orders UNION SELECT id FROM customers) SELECT * FROM t', '`UNION` is not supported inside a WITH query.'],
    ['WITH t AS orders SELECT * FROM t', 'Expected `(SELECT` after AS, found `orders`.'],
    ['WITH t AS (SELECT * FROM orders) DELETE FROM orders', 'WITH before DELETE is not supported.'],
    ['SELECT * FROM (SELECT * FROM orders) AS o (a, a)', '`o` names the column `a` twice.'],
    ['SELECT * FROM customers c WHERE EXISTS (SELECT * FROM (SELECT * FROM orders) o WHERE o.customerId = c.id)', 'A subquery in FROM is not supported inside a subquery.'],
  ])('refuses %s', (sql, message) => {
    const out = parseStatement(sql);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error.message).toBe(message);
  });
});

describe('inlined or materialized: the same rows, a different plan (plan.md §28.5 Q3)', () => {
  const body = 'SELECT * FROM orders WHERE qty > 1';
  const inlined = ok(`WITH big AS (${body}) SELECT * FROM big WHERE id = 3`);
  const materialized = ok(`WITH big AS MATERIALIZED (${body}) SELECT * FROM big WHERE id = 3`);
  const derived = ok(`SELECT * FROM (${body}) AS big WHERE big.id = 3`);
  const direct = ok('SELECT * FROM orders WHERE qty > 1 AND id = 3');

  it('returns what the query written out by hand returns', () => {
    for (const r of [inlined, materialized, derived]) expect(sorted(r.rows)).toEqual(sorted(direct.rows));
    expect(direct.rows).toHaveLength(1);
  });

  it('inlined, the outer `id = 3` pushes down to the index on orders.id, and the inner `qty > 1` rides along as a recheck', () => {
    for (const r of [inlined, derived]) {
      expect(labels(finalPlan(r))).toContain('IndexScan big.id');
      expect(notes(r)).toEqual([expect.stringMatching(/^`big` is inlined: .*`orders`, read under the name `big`, with its WHERE joining the outer one/)]);
    }
  });

  it('materialized, the query ran first into 30 rows with no index, and `id = 3` filters them in a full scan', () => {
    expect(labels(finalPlan(materialized))).toContain('SeqScan big');
    expect(labels(finalPlan(materialized))).not.toContain('IndexScan big.id');
    expect(notes(materialized)).toEqual([expect.stringMatching(/^`big` is materialized: .* a temporary table of 30 rows — because it is written AS MATERIALIZED\./)]);
    expect(shop().tables.orders!.rows.filter((r) => Number(r.qty) > 1)).toHaveLength(30);
  });

  it('NOT MATERIALIZED inlines a query read twice, which is otherwise run once for both', () => {
    const q = (m: string) => `WITH big AS ${m}(SELECT * FROM orders WHERE qty > 3) SELECT a.id, b.id FROM big a JOIN big b ON a.customerId = b.customerId`;
    const once = ok(q(''));
    const twice = ok(q('NOT MATERIALIZED '));
    expect(sorted(once.rows)).toEqual(sorted(twice.rows));
    expect(notes(once)[0]).toMatch(/materialized: .* because it is read 2 times, and runs once for all of them/);
    expect(notes(twice)[0]).toMatch(/^`big` is inlined/);
  });
});

describe('when it cannot be inlined, and says why (plan.md §28.5 Q3)', () => {
  it.each([
    ['SELECT * FROM (SELECT customerId, COUNT(*) FROM orders GROUP BY customerId) AS g', 'its query groups rows'],
    ['SELECT * FROM (SELECT * FROM orders ORDER BY qty DESC LIMIT 3) AS top', 'its query has a LIMIT'],
    ['SELECT * FROM (SELECT DISTINCT qty FROM orders) AS q', 'its query has DISTINCT'],
    ['SELECT x.n FROM (SELECT qty AS n FROM orders) AS x', 'its query computes a column'],
    ['SELECT * FROM (SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customerId) AS oc', 'its query joins tables'],
    ['WITH big (k) AS (SELECT id FROM orders) SELECT * FROM big', 'its query renames its columns'],
    ['WITH big AS (SELECT * FROM orders WHERE qty > 2) SELECT name FROM customers WHERE id IN (SELECT customerId FROM big)', 'a subquery or another WITH query reads it'],
    ['SELECT c.name, o.qty FROM customers c LEFT JOIN (SELECT customerId, qty FROM orders WHERE qty > 3) AS o ON o.customerId = c.id', 'it is on the side of an outer join padded with NULLs'],
  ])('%s — because %s', (sql, why) => {
    expect(notes(ok(sql)).join(' ')).toContain(`because ${why}`);
  });

  it('a LEFT JOIN keeps a customer with no big order, NULL-padded — what moving `qty > 3` to WHERE would lose', () => {
    const r = ok('SELECT c.name, o.qty FROM customers c LEFT JOIN (SELECT customerId, qty FROM orders WHERE qty > 3) AS o ON o.customerId = c.id');
    const wrong = ok('SELECT c.name, o.qty FROM customers c LEFT JOIN orders o ON o.customerId = c.id WHERE o.qty > 3');
    expect(r.rows.some((row) => row['o.qty'] === null)).toBe(true);
    expect(r.rows.length).toBeGreaterThan(wrong.rows.length);
  });

  it('a subquery on the preserved side of a LEFT JOIN is still inlined', () => {
    const r = ok('SELECT b.id, c.name FROM (SELECT * FROM orders WHERE qty > 3) AS b LEFT JOIN customers c ON c.id = b.customerId');
    expect(notes(r)[0]).toMatch(/^`b` is inlined/);
    expect(r.rows).toHaveLength(10);
  });

  it('a WITH query nothing reads never runs — not even to fail', () => {
    const r = ok('WITH x AS (SELECT nope FROM orders) SELECT * FROM customers');
    expect(notes(r)).toEqual(['`x` is never read, so it never runs.']);
    expect(r.rows).toHaveLength(12);
  });
});

describe('what a derived table holds (plan.md §28.5 Q3)', () => {
  it('a grouped WITH query, renamed by its column list, joins like a table', () => {
    const r = ok(
      'WITH n (cid, c) AS (SELECT customerId, COUNT(*) FROM orders GROUP BY customerId) SELECT customers.name, n.c FROM customers JOIN n ON customers.id = n.cid ORDER BY n.c DESC LIMIT 1',
    );
    expect(r.rows).toEqual([{ 'customers.name': 'alice', 'n.c': 7 }]);
  });

  it('a WITH query reads the ones before it; a subquery in FROM may read one', () => {
    const want = sorted(ok('SELECT * FROM orders WHERE qty > 2 AND id < 20').rows);
    expect(sorted(ok('WITH a AS (SELECT * FROM orders WHERE qty > 2), b AS (SELECT * FROM a WHERE id < 20) SELECT * FROM b').rows)).toEqual(want);
    expect(sorted(ok('WITH a AS (SELECT * FROM orders WHERE qty > 2) SELECT * FROM (SELECT * FROM a WHERE id < 20) AS b').rows)).toEqual(want);
    expect(sorted(ok('SELECT * FROM (SELECT * FROM (SELECT * FROM orders WHERE qty > 2) AS a WHERE id < 20) AS b').rows)).toEqual(want);
  });

  it('a WITH query is read by a scalar subquery, and a subquery in FROM sits inside one', () => {
    expect(ok('WITH big AS (SELECT * FROM orders WHERE qty > 3) SELECT name FROM customers WHERE id = (SELECT MAX(customerId) FROM big)').rows).toHaveLength(1);
    expect(ok('SELECT name FROM customers WHERE id = (SELECT MAX(customerId) FROM (SELECT * FROM orders WHERE qty > 3) AS x)').rows).toHaveLength(1);
  });

  it('an outer `*` over some of its columns returns just those; a column it lacks is an error naming them', () => {
    expect(Object.keys(ok('SELECT * FROM (SELECT id, qty FROM orders WHERE qty > 3) AS o').rows[0]!)).toEqual(['id', 'qty']);
    const r = run('SELECT * FROM (SELECT id FROM orders) AS o WHERE qty > 1');
    expect(r.error?.message).toBe('`o` has no column called `qty`.');
    expect(r.error?.hint).toBe('Its columns: id.');
  });

  it('may share a stored table’s name, unless the query reads that table too', () => {
    expect(ok('SELECT * FROM (SELECT * FROM orders LIMIT 2) AS orders').rows).toHaveLength(2);
    const r = run('SELECT * FROM (SELECT * FROM orders LIMIT 2) AS customers JOIN customers c2 ON c2.id = customers.customerId');
    expect(r.error?.message).toBe("The subquery's name `customers` is also a table this query reads.");
  });

  it.each([
    ['WITH n (a, b, c) AS (SELECT customerId, COUNT(*) FROM orders GROUP BY customerId) SELECT * FROM n', '`n` names 3 columns, but its query returns 2 columns.'],
    ['SELECT * FROM (SELECT * FROM orders o JOIN customers c ON c.id = o.customerId LIMIT 1) AS x', 'The subquery `x`: `*` over a JOIN is not supported in a subquery in FROM or a WITH query.'],
    ['SELECT * FROM (SELECT o.id, c.id FROM orders o JOIN customers c ON c.id = o.customerId) AS x', 'The subquery `x`: Two of its columns are called `id`.'],
    ['SELECT id FROM orders UNION SELECT * FROM (SELECT id FROM customers) AS x', 'A subquery in FROM is not supported in a UNION, INTERSECT or EXCEPT yet.'],
  ])('refuses %s', (sql, message) => {
    expect(run(sql).error?.message).toBe(message);
  });

  it('an error inside one points at its own text in the query', () => {
    const sql = 'SELECT * FROM (SELECT nope FROM orders LIMIT 1) AS x';
    const r = run(sql);
    expect(r.error?.message).toMatch(/^The subquery `x` failed: /);
    expect(sql.slice(r.error!.from, r.error!.to)).toBe('nope');
  });

  it('EXPLAIN shows the plan the inlined query gets', () => {
    const r = ok('EXPLAIN WITH big AS (SELECT * FROM orders WHERE qty > 3) SELECT * FROM big WHERE id = 3');
    expect(r.rows.map((row) => String(row['QUERY PLAN']))).toContainEqual(expect.stringContaining('IndexScan big.id'));
  });

  it('leaves the database it was given alone', () => {
    const db = shop();
    run('WITH big AS MATERIALIZED (SELECT * FROM orders) SELECT * FROM big', db);
    expect(Object.keys(db.tables).sort()).toEqual(['customers', 'orders', 'products']);
  });
});
