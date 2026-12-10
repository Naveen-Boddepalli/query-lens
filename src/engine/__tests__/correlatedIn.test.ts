/**
 * plan.md §29.5 V1 — a correlated `[NOT] IN (subquery)`. It cannot run once, first, as an uncorrelated one does, so it
 * is rewritten into the `[NOT] EXISTS` it means and runs as a semi- or anti-join. `IN` is exactly `EXISTS` with one
 * more equality; `NOT IN` is not `NOT EXISTS` — a NULL value or a NULL in the set drops the row — and the anti-join
 * carries that rule as a residual. Every answer here is checked against the same question asked of the raw rows.
 */

import { describe, expect, it } from 'vitest';
import { runQuery } from '../runQuery.ts';
import { DATASETS } from '../datasets.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, EngineOptions, JoinAlgorithm, PlanNode, Row, RunResult, SqlValue } from '../types.ts';

const shop = () => DATASETS.shop.make();
const run = (sql: string, options: EngineOptions = DEFAULT_ENGINE_OPTIONS, db: Database = shop()) => runQuery(sql, db, options);
const ok = (sql: string, options?: EngineOptions, db?: Database): RunResult => {
  const r = run(sql, options, db);
  if (r.error) throw new Error(`${sql}: ${r.error.message}`);
  return r;
};
const ALGORITHMS: readonly JoinAlgorithm[] = ['nested-loop', 'hash', 'sort-merge', 'index-nested-loop'];
const withJoin = (joinStrategy: JoinAlgorithm): EngineOptions => ({ ...DEFAULT_ENGINE_OPTIONS, joinStrategy });
const ids = (r: RunResult) => r.rows.map((row) => Number(Object.values(row)[0])).sort((a, b) => a - b);
function finalPlan(r: RunResult): PlanNode {
  const last = r.events.filter((e) => e.stage === 'plan' || e.stage === 'optimize').at(-1)!;
  return last.stage === 'optimize' ? last.after : last.stage === 'plan' ? last.planTree : (null as never);
}
const labels = (node: PlanNode): string[] => [node.label, ...(node.children ?? []).flatMap(labels)];

/** SQL's own `x [NOT] IN (values)`, three-valued: `true`, `false` or `null` (UNKNOWN). */
function sqlIn(x: SqlValue, values: readonly SqlValue[]): boolean | null {
  if (values.length === 0) return false;
  if (x === null) return null;
  if (values.some((v) => v === x)) return true;
  return values.some((v) => v === null) ? null : false;
}
const keeps = (x: SqlValue, values: readonly SqlValue[], negated: boolean) => {
  const r = sqlIn(x, values);
  return r === null ? false : negated ? !r : r;
};

const orders = (db: Database = shop()): Row[] => db.tables.orders!.rows;

// Orders by a customer with no other order of the same product. The guest orders (customerId NULL) are the trap: the
// value before NOT IN is NULL, and any other order of their product puts the set's NULL in front of everyone else's.
const FIRST_BUY =
  'SELECT o.id FROM orders o WHERE o.customerId NOT IN (SELECT p.customerId FROM orders p WHERE p.productId = o.productId AND p.id <> o.id)';
const FIRST_BUY_EXISTS =
  'SELECT o.id FROM orders o WHERE NOT EXISTS (SELECT * FROM orders p WHERE p.productId = o.productId AND p.id <> o.id AND p.customerId = o.customerId)';
const firstBuyExpected = (negated: boolean) =>
  orders()
    .filter((o) => keeps(o.customerId ?? null, orders().filter((p) => p.productId === o.productId && p.id !== o.id).map((p) => p.customerId ?? null), negated))
    .map((o) => Number(o.id))
    .sort((a, b) => a - b);

// Customers with an order whose quantity is above their own id: the only equality is IN's own.
const BIG_ORDER = 'SELECT c.id FROM customers c WHERE c.id IN (SELECT o.customerId FROM orders o WHERE o.qty > c.id)';

describe('correlated IN is a semi-join (plan.md §29.5 V1)', () => {
  it('returns what IN means, row by row, under every join algorithm', () => {
    const db = shop();
    const expected = db.tables.customers!.rows
      .filter((c) => keeps(c.id ?? null, orders(db).filter((o) => Number(o.qty) > Number(c.id)).map((o) => o.customerId ?? null), false))
      .map((c) => Number(c.id));
    expect(expected.length).toBeGreaterThan(0);
    for (const a of ALGORITHMS) expect(ids(ok(BIG_ORDER, withJoin(a))), a).toEqual(expected);
    expect(ids(ok(BIG_ORDER))).toEqual(expected);
  });

  it('is planned as a semi-join keyed on IN’s own equality, and says it was rewritten', () => {
    const r = ok(BIG_ORDER);
    expect(labels(finalPlan(r)).join(' ')).toMatch(/⋉/);
    const said = r.events.filter((e) => e.stage === 'plan').map((e) => e.label).join('\n');
    expect(said).toContain('id IN (SELECT customerId FROM orders AS o WHERE o.qty > c.id)');
    expect(said).toContain('the IN is rewritten into the EXISTS it means');
  });

  it('with an equality of its own, agrees with the same question written as IN with no correlation', () => {
    const correlated = 'SELECT c.name FROM customers c WHERE c.id IN (SELECT o.customerId FROM orders o WHERE o.customerId = c.id AND o.qty = 4)';
    const plain = 'SELECT c.name FROM customers c WHERE c.id IN (SELECT customerId FROM orders WHERE qty = 4)';
    expect(ok(correlated).rows).toEqual(ok(plain).rows);
  });

  it('NOT around an IN is a NOT IN, and NOT around a NOT IN an IN', () => {
    const notIn = FIRST_BUY.replace('o.customerId NOT IN', 'NOT o.customerId IN');
    expect(ids(ok(notIn))).toEqual(firstBuyExpected(true));
    const doubled = FIRST_BUY.replace('o.customerId NOT IN', 'NOT (o.customerId NOT IN') + ')';
    expect(ids(ok(doubled))).toEqual(firstBuyExpected(false));
  });
});

describe('correlated NOT IN is an anti-join with a NULL rule (plan.md §29.5 V1)', () => {
  it('returns what NOT IN means — the guests’ orders and every order beside a NULL dropped — under every algorithm', () => {
    const expected = firstBuyExpected(true);
    for (const a of ALGORITHMS) expect(ids(ok(FIRST_BUY, withJoin(a))), a).toEqual(expected);
    // The guest orders, 17 and 33, are never kept: their value is NULL and their product has other orders.
    expect(expected).not.toContain(17);
    expect(expected).not.toContain(33);
  });

  it('keeps fewer rows than NOT EXISTS, which never turns UNKNOWN — the difference is the NULLs', () => {
    const notIn = ids(ok(FIRST_BUY));
    const notExists = ids(ok(FIRST_BUY_EXISTS));
    expect(notIn.every((id) => notExists.includes(id))).toBe(true);
    const lost = notExists.filter((id) => !notIn.includes(id));
    expect(lost).toContain(17);
    expect(lost).toContain(33);
    // Every other lost order shares a product with a guest order: the set held a NULL.
    const guestProducts = new Set(orders().filter((o) => o.customerId === null).map((o) => o.productId));
    for (const id of lost.filter((i) => i !== 17 && i !== 33)) expect(guestProducts.has(orders().find((o) => o.id === id)!.productId)).toBe(true);
  });

  it('keeps a row whose set is empty, its NULL value notwithstanding', () => {
    // No other order has a negative quantity: every set is empty, so NOT IN is TRUE for all 40, guests included.
    const empty = 'SELECT o.id FROM orders o WHERE o.customerId NOT IN (SELECT p.customerId FROM orders p WHERE p.productId = o.productId AND p.qty < 0)';
    expect(ids(ok(empty))).toHaveLength(40);
  });

  it('is planned as an anti-join, and the narration gives the NULL rule', () => {
    const r = ok(FIRST_BUY);
    expect(labels(finalPlan(r)).join(' ')).toMatch(/▷/);
    const said = r.events.filter((e) => e.stage === 'plan').map((e) => e.label).join('\n');
    expect(said).toContain('NOT IN (SELECT');
    expect(said).toContain('they differ on NULL');
  });
});

describe('where a correlated IN is refused (plan.md §29.5 V1)', () => {
  const refused = (sql: string, pattern: RegExp) => {
    const r = run(sql);
    expect(r.error?.message, sql).toMatch(pattern);
  };

  it('NOT IN with no equality between the subquery and the outer query', () => {
    refused('SELECT c.name FROM customers c WHERE c.id NOT IN (SELECT o.customerId FROM orders o WHERE o.qty > c.id)', /NOT IN subquery refers to `c` without an equality/);
  });

  it('anywhere but a condition WHERE joins with AND', () => {
    refused('SELECT c.name FROM customers c WHERE c.id = 1 OR c.id IN (SELECT o.customerId FROM orders o WHERE o.qty > c.id)', /has to be one of the conditions WHERE joins with AND/);
    refused('SELECT c.city, COUNT(*) FROM customers c GROUP BY c.city HAVING COUNT(*) IN (SELECT o.qty FROM orders o WHERE o.customerId = c.id)', /not supported in HAVING/);
    refused('DELETE FROM customers WHERE id IN (SELECT o.customerId FROM orders o WHERE o.qty > customers.id)', /not supported in a DELETE/);
    refused('UPDATE customers SET city = NULL WHERE id IN (SELECT o.customerId FROM orders o WHERE o.qty > customers.id)', /not supported in an UPDATE/);
  });

  it('a table neither the subquery nor the query around it has', () => {
    refused('SELECT c.name FROM customers c WHERE c.id IN (SELECT o.customerId FROM orders o WHERE o.qty > x.id)', /no table called `x`/);
  });

  it('an uncorrelated IN still runs once, first, and still names only its own table', () => {
    const r = ok('SELECT name FROM customers WHERE id NOT IN (SELECT customerId FROM orders)');
    expect(r.rows).toEqual([]); // the guests' NULLs
  });
});

describe('a correlated IN in a set operation (plan.md §29.5 V1)', () => {
  it('runs in each SELECT that has one', () => {
    const r = ok(`${BIG_ORDER} UNION SELECT c.id FROM customers c WHERE c.id = 12`);
    expect(ids(r)).toEqual([...new Set([...ids(ok(BIG_ORDER)), 12])].sort((a, b) => a - b));
  });
});
