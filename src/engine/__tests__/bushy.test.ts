/**
 * Bushy plans that run, and the `Materialize` node (plan.md §28.5 I4): when every join of a chain is a nested loop and
 * T4's bushy search prices a bushy tree below every left-deep one, the engine runs that tree, reading each inner side
 * that is itself a join through a `Materialize` — computed once, written to pages of its own through the buffer pool,
 * and rescanned from there. `oracle/bushy.test.ts` holds the answers to SQLite's and the choice to the search.
 */

import { describe, expect, it } from 'vitest';
import { runQuery } from '../runQuery.ts';
import { DATASETS } from '../datasets.ts';
import { createJoinOrderDemoDatabase } from '../seed.ts';
import { parse } from '../parser/index.ts';
import { costOfOrder, joinGraphFromAst, runJoinOrderDP, searchJoinShapes, treeText } from '../planner/index.ts';
import type { Database, EngineOptions, PlanNode, Row, RunResult, Table } from '../types.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import { planToLatex, planToRelationalAlgebra } from '../../export/index.ts';

/** The explorer's two-pairs chain, small: `a` (4) — `b` (40) — `c` (4) — `d` (12), each key covering the smaller side. */
function chainDb(): Database {
  const table = (name: string, columns: string[], rows: Row[]): Table => ({ name, columns, rows });
  const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  return {
    tables: {
      a: table('a', ['id', 'ab', 'x'], range(4).map((id) => ({ id, ab: id, x: id % 3 }))),
      b: table('b', ['id', 'ab', 'bc', 'x'], range(40).map((id) => ({ id, ab: (id % 4) + 1, bc: ((id + 1) % 4) + 1, x: id % 5 }))),
      c: table('c', ['id', 'bc', 'cd', 'x'], range(4).map((id) => ({ id, bc: id, cd: id, x: id % 2 }))),
      d: table('d', ['id', 'cd', 'x'], range(12).map((id) => ({ id, cd: (id % 4) + 1, x: id % 4 }))),
    },
  };
}

const CHAIN_SQL = 'SELECT a.id, b.id, c.id, d.id FROM a JOIN b ON a.ab = b.ab JOIN c ON b.bc = c.bc JOIN d ON c.cd = d.cd';
const NL: EngineOptions = { ...DEFAULT_ENGINE_OPTIONS, joinStrategy: 'nested-loop' };

const bushyStep = (r: RunResult) => r.events.find((e) => e.stage === 'optimize' && e.rule === 'bushy-join');
const finalPlan = (r: RunResult): PlanNode => {
  const steps = r.events.filter((e) => e.stage === 'optimize');
  const last = steps.at(-1);
  if (!last || last.stage !== 'optimize') throw new Error('no optimize step');
  return last.after;
};
const ops = (n: PlanNode): string[] => [n.op, ...(n.children ?? []).flatMap(ops)];
const sorted = (rows: readonly Row[]) => rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]))).sort();

describe('bushy plans run (plan.md §28.5 I4)', () => {
  it('runs the two-pairs tree under nested loops, with the same rows as the left-deep plan', () => {
    const db = chainDb();
    const bushy = runQuery(CHAIN_SQL, db, NL);
    expect(bushy.error).toBeUndefined();
    const step = bushyStep(bushy);
    expect(step?.label).toMatch(/^The cheapest plan for these 4 tables is bushy: `\(\w ⋈ \w\) ⋈ \(\w ⋈ \w\)`/);
    expect(ops(finalPlan(bushy))).toContain('Materialize');

    // With hash joins it never goes bushy: the bushy search prices nested loops.
    const hash = runQuery(CHAIN_SQL, db, { ...DEFAULT_ENGINE_OPTIONS, joinStrategy: 'hash' });
    expect(bushyStep(hash)).toBeUndefined();
    expect(ops(finalPlan(hash))).not.toContain('Materialize');
    expect(sorted(bushy.rows)).toEqual(sorted(hash.rows));
    expect(bushy.rows.length).toBeGreaterThan(0);
  });

  it('prices the tree as the bushy search does, and names the left-deep runner-up (§28.6 rule 11)', () => {
    const db = chainDb();
    const parsed = parse(CHAIN_SQL);
    if (!parsed.ok || parsed.ast.kind !== 'select') throw new Error('parse');
    const { nodes, edges } = joinGraphFromAst(parsed.ast, db.tables, NL.rowsPerPage);
    const search = searchJoinShapes(nodes, edges, NL.rowsPerPage, { connectedOnly: true });
    const best = search.bushy.get(search.fullMask)!;
    const left = search.leftDeep.get(search.fullMask)!;
    expect(best.pages).toBeLessThan(left.pages);

    const step = bushyStep(runQuery(CHAIN_SQL, db, NL));
    if (!step || step.stage !== 'optimize') throw new Error('bushy-join did not fire');
    // The prices are the search's; which of two equally cheap trees is named follows the order it meets the tables in.
    expect(step.whyNot?.chosen).toEqual({ label: `bushy: ${treeText(best.tree)}`, estPages: best.pages });
    expect(step.whyNot?.runnerUp.estPages).toBe(left.pages);
    expect(step.whyNot?.runnerUp.label).toMatch(/^left-deep: \(\(\w ⋈ \w\) ⋈ \w\) ⋈ \w$/);
  });

  it('computes the materialized join once, writes it through the pool, and rescans its pages', () => {
    const r = runQuery(CHAIN_SQL, chainDb(), NL);
    const filled = r.events.filter((e) => e.stage === 'execute' && e.op === 'Materialize' && e.label.startsWith('Materialize has computed'));
    expect(filled).toHaveLength(1);
    const m = /written to pages (\d+)–(\d+)/.exec(filled[0]!.label) ?? /written to page (\d+)/.exec(filled[0]!.label);
    expect(m).not.toBeNull();
    const first = Number(m![1]);
    const last = Number(m![2] ?? m![1]);
    // Each stored page is written once, through the pool …
    const pageOf = (e: RunResult['events'][number]): number => (e.stage === 'buffer' && 'pageId' in e ? e.pageId : -1);
    const inBlock = (e: RunResult['events'][number]) => pageOf(e) >= first && pageOf(e) <= last;
    const writes = r.events.filter((e) => e.stage === 'buffer' && e.action === 'write' && inBlock(e));
    expect(writes.map(pageOf)).toEqual(Array.from({ length: last - first + 1 }, (_, i) => first + i));
    // … then read back on every pass of the outer side: far more reads of those pages than there are pages.
    const reads = r.events.filter((e) => e.stage === 'buffer' && (e.action === 'hit' || e.action === 'miss') && inBlock(e));
    expect(reads.length).toBeGreaterThan(last - first + 1);
    // The join under the Materialize ran once: its rows were stored, not recomputed per outer row.
    const stored = r.events.filter((e) => e.stage === 'execute' && e.op === 'Materialize' && e.label.startsWith('Materialize returns'));
    expect(stored.length).toBeGreaterThan(0);
  });

  it('needs no more frames than the left-deep plan: the inner is computed before the outer is read', () => {
    // Four tables in a nested loop hold a page each at once; four frames run the left-deep plan, and the bushy one.
    const r = runQuery(CHAIN_SQL, chainDb(), { ...NL, bufferFrames: 4 });
    expect(r.error).toBeUndefined();
    expect(bushyStep(r)).toBeDefined();
  });

  it('reads the FROM table on an inner side when the tree puts it there', () => {
    // Written from `b`, the big one: the bushy tree joins it inside a pair.
    const sql = 'SELECT a.id, b.id, c.id, d.id FROM b JOIN a ON a.ab = b.ab JOIN c ON b.bc = c.bc JOIN d ON c.cd = d.cd';
    const db = chainDb();
    const r = runQuery(sql, db, NL);
    expect(r.error).toBeUndefined();
    expect(bushyStep(r)).toBeDefined();
    expect(sorted(r.rows)).toEqual(sorted(runQuery(CHAIN_SQL, db, { ...DEFAULT_ENGINE_OPTIONS, joinStrategy: 'hash' }).rows));
  });

  it('shows the Materialize in the plan and EXPLAIN ANALYZE, and the algebra reads through it', () => {
    const r = runQuery(`EXPLAIN ANALYZE ${CHAIN_SQL}`, chainDb(), NL);
    expect(r.error).toBeUndefined();
    const text = r.rows.map((row) => String(Object.values(row)[0])).join('\n');
    expect(text).toMatch(/Materialize \w ⋈ \w.*actual \d+ rows/);

    const plan = finalPlan(runQuery(CHAIN_SQL, chainDb(), NL));
    const algebra = planToRelationalAlgebra(plan, 400);
    expect(algebra).not.toMatch(/Materialize/);
    expect(algebra).toMatch(/\(\w ⋈_\{[^}]+\} \w\) ⋈_\{[^}]+\} \(\w ⋈_\{[^}]+\} \w\)/);
    expect(planToLatex(plan)).not.toMatch(/Materialize/);
  });

  it('runs the same chain left-deep with bushyJoins off', () => {
    const db = chainDb();
    const bushy = runQuery(CHAIN_SQL, db, NL);
    const left = runQuery(CHAIN_SQL, db, { ...NL, bushyJoins: false });
    expect(bushyStep(left)).toBeUndefined();
    expect(ops(finalPlan(left))).not.toContain('Materialize');
    expect(sorted(left.rows)).toEqual(sorted(bushy.rows));
  });

  it('leaves every chain a cost-chosen algorithm runs as it was', () => {
    const db = chainDb();
    const r = runQuery(CHAIN_SQL, db);
    expect(bushyStep(r)).toBeUndefined();
    expect(ops(finalPlan(r))).not.toContain('Materialize');
  });

  it('runs bushy inside a compound query, each member with its own pages', () => {
    const db = chainDb();
    const r = runQuery(`${CHAIN_SQL} UNION ALL ${CHAIN_SQL}`, db, NL);
    expect(r.error).toBeUndefined();
    const single = runQuery(CHAIN_SQL, db, NL).rows.length;
    expect(r.rows).toHaveLength(2 * single);
    const fills = r.events.filter((e) => e.stage === 'execute' && e.op === 'Materialize' && e.label.startsWith('Materialize has computed'));
    expect(fills).toHaveLength(2);
    expect(new Set(fills.map((e) => /pages? (\d+)/.exec(e.label)![1])).size).toBe(2);
  });

  // 1.7 s alone; under the whole suite's load it has run past vitest's 5 s default.
  it('on the join-order demo runs (departments ⋈ projects) ⋈ (employees ⋈ timesheets), its I/O the price exactly', { timeout: 15_000 }, () => {
    const sql =
      'SELECT * FROM departments JOIN projects ON departments.id = projects.deptId JOIN employees ON departments.id = employees.deptId JOIN timesheets ON employees.id = timesheets.employeeId';
    const db = createJoinOrderDemoDatabase();
    const io = (r: RunResult) => {
      const end = r.events.at(-1);
      if (end?.stage !== 'result' || !end.cut) throw new Error('expected a cut trace');
      return end.cut.bufferStats;
    };
    const bushy = runQuery(sql, db, NL, { traceBudget: 500 });
    expect(bushyStep(bushy)?.label).toContain('`(departments ⋈ projects) ⋈ (employees ⋈ timesheets)`, an estimated 288842 pages against the best left-deep plan’s 290252');
    expect(bushy.rows).toHaveLength(30000);
    // Eight frames keep nothing between rescans of 1,250 timesheet pages, so every page the price counts is read or
    // written: 287,592 reads and the 1,250 pages the Materialize writes, against left-deep's 290,252 reads.
    expect(io(bushy)).toMatchObject({ misses: 287592, writes: 1250, hits: 0 });
    expect(io(bushy).misses + io(bushy).writes).toBe(288842);
    const left = runQuery(sql, db, { ...NL, bushyJoins: false }, { traceBudget: 500 });
    expect(io(left)).toMatchObject({ misses: 290252, writes: 0, hits: 0 });
    expect(left.rows).toHaveLength(30000);
  });
});

describe('the join-order search’s per-subset estimate is an option (plan.md §28.5 I4)', () => {
  const SHOP_SQL = 'SELECT customers.name, products.name, orders.qty FROM orders JOIN customers ON orders.customerId = customers.id JOIN products ON orders.productId = products.id';
  const graph = () => {
    const parsed = parse(SHOP_SQL);
    if (!parsed.ok || parsed.ast.kind !== 'select') throw new Error('parse');
    return joinGraphFromAst(parsed.ast, DATASETS.shop.make().tables, DEFAULT_ENGINE_OPTIONS.rowsPerPage);
  };

  it('changes the order of shop’s three-table join, which is why it is not the default', () => {
    const { nodes, edges } = graph();
    expect(runJoinOrderDP(nodes, edges).winner.tables).toEqual(['customers', 'orders', 'products']);
    expect(runJoinOrderDP(nodes, edges, 'subset').winner.tables).toEqual(['products', 'orders', 'customers']);
  });

  it('gives each set of tables the bushy search’s size, whatever order joins it', () => {
    const { nodes, edges } = graph();
    const sizes = searchJoinShapes(nodes, edges, DEFAULT_ENGINE_OPTIONS.rowsPerPage).rows;
    const full = sizes.get((1 << nodes.length) - 1);
    for (const order of [['customers', 'orders', 'products'], ['products', 'orders', 'customers'], ['orders', 'products', 'customers']]) {
      expect(costOfOrder(nodes, edges, order, 'subset').rows).toBe(full);
    }
  });

  it('reorders the Playground’s join only when asked', () => {
    const db = DATASETS.shop.make();
    const plain = runQuery(SHOP_SQL, db, NL);
    const subset = runQuery(SHOP_SQL, db, { ...NL, joinOrderEstimate: 'subset' });
    const note = (r: RunResult) => r.events.find((e) => e.stage === 'plan' && e.label.startsWith("This query's JOINs run in a different order"))?.label ?? '';
    expect(note(plain)).toContain('`customers → orders → products`');
    expect(note(subset)).toContain('`products → orders → customers`');
    expect(sorted(subset.rows)).toEqual(sorted(plain.rows));
  });
});
