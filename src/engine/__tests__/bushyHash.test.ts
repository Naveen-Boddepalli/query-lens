/**
 * Bushy plans under hash joins (plan.md §29.5 V4). With the engine's default hash join — any build side held in memory
 * — every join shape over the same tables reads each table once, so a bushy plan can never be cheaper and nothing
 * changes. With `hashJoinMemory: 'pool'` a hash join's build side has the pool's frames, and a bigger one is
 * partitioned first, Grace's way, both sides written to pages and read back. Then a small join result is a better build
 * side than a big table, and only a bushy plan can build on one. `oracle/bushy.test.ts` holds the answers to SQLite's
 * and the choice to the search; this holds the price, the partitions and the defaults.
 */

import { describe, expect, it } from 'vitest';
import { runQuery } from '../runQuery.ts';
import { parse } from '../parser/index.ts';
import { joinGraphFromAst, runJoinOrderDP, searchJoinShapes, treeText } from '../planner/index.ts';
import { GRACE_MAX_LEVELS, gracePrice, graceLevels } from '../planner/hashMemory.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, EngineOptions, Row, RunResult, Table } from '../types.ts';
import { planHashJoin } from '../../ui/hashJoin.ts';

const table = (name: string, columns: string[], rows: Row[]): Table => ({ name, columns, rows });
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** A chain with a small table at each end of a big pair: `vip` (4) — `orders` (200) — `lineitems` (400) — `promo` (4). */
function shopDb(): Database {
  return {
    tables: {
      vip: table('vip', ['id'], range(4).map((id) => ({ id }))),
      orders: table('orders', ['id', 'customerId'], range(200).map((id) => ({ id, customerId: (id % 50) + 1 }))),
      lineitems: table('lineitems', ['id', 'orderId', 'productId'], range(400).map((id) => ({ id, orderId: (id % 200) + 1, productId: ((id * 7) % 100) + 1 }))),
      promo: table('promo', ['id'], range(4).map((id) => ({ id }))),
    },
  };
}

const SQL =
  'SELECT vip.id, orders.id, lineitems.id, promo.id FROM vip JOIN orders ON vip.id = orders.customerId JOIN lineitems ON orders.id = lineitems.orderId JOIN promo ON lineitems.productId = promo.id';
const HASH: EngineOptions = { ...DEFAULT_ENGINE_OPTIONS, joinStrategy: 'hash' };
const BOUNDED: EngineOptions = { ...HASH, hashJoinMemory: 'pool' };

const bushyStep = (r: RunResult) => r.events.find((e) => e.stage === 'optimize' && e.rule === 'bushy-join');
const sorted = (rows: readonly Row[]) => rows.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k]]))).sort();
const io = (r: RunResult) => {
  const end = r.events.at(-1);
  if (end?.stage !== 'result' || !end.cut) throw new Error('expected a cut trace');
  return end.cut.bufferStats;
};
const graph = (db: Database) => {
  const parsed = parse(SQL);
  if (!parsed.ok || parsed.ast.kind !== 'select') throw new Error('parse');
  return joinGraphFromAst(parsed.ast, db.tables, DEFAULT_ENGINE_OPTIONS.rowsPerPage);
};

describe('the price of a hash join with a memory budget (plan.md §29.5 V4)', () => {
  it('partitions only a build side bigger than memory, as many passes as an even split needs', () => {
    expect(graceLevels(8, 8)).toBe(0);
    expect(graceLevels(9, 8)).toBe(1);
    expect(graceLevels(50, 8)).toBe(1); // 50 / 7 → 8 pages a partition: fits
    expect(graceLevels(100, 8)).toBe(2); // 100 / 7 → 15, / 7 → 3
    expect(graceLevels(1_000_000, 4)).toBe(GRACE_MAX_LEVELS);
    expect(graceLevels(1_000_000, Number.POSITIVE_INFINITY)).toBe(0);
    // Each pass writes both sides and reads them back: the textbook's 3(M + N), less the first read of each side.
    expect(gracePrice(200, 16, 4, 8)).toEqual({ levels: 1, pages: 2 * (50 + 4) });
    expect(gracePrice(200, 16, 4, undefined)).toEqual({ levels: 0, pages: 0 });
  });

  it('agrees with /tools/hash-join’s model on one partitioning pass', () => {
    for (const [build, probe, pageSize, memPages] of [[24, 32, 4, 5], [20, 30, 3, 6], [18, 24, 2, 6]] as const) {
      const tool = planHashJoin(range(build), range(probe), { pageSize, memPages });
      expect(tool.maxDepth, `${String(build)} build keys`).toBe(1);
      expect(gracePrice(build, probe, pageSize, memPages)).toEqual({ levels: 1, pages: tool.partitionIO });
    }
  });
});

describe('bushy plans under hash joins (plan.md §29.5 V4)', () => {
  it('ties every shape with the default hash join, so nothing goes bushy', () => {
    const { nodes, edges } = graph(shopDb());
    const search = searchJoinShapes(nodes, edges, HASH.rowsPerPage, { connectedOnly: true, algorithm: 'hash' });
    const sum = nodes.reduce((total, t) => total + t.pages, 0);
    expect(search.bushy.get(search.fullMask)!.pages).toBe(sum);
    expect(search.leftDeep.get(search.fullMask)!.pages).toBe(sum);
    const r = runQuery(SQL, shopDb(), HASH);
    expect(bushyStep(r)).toBeUndefined();
    expect(r.events.some((e) => e.stage === 'execute' && e.label.includes('Grace'))).toBe(false);
  });

  it('with memory, builds on a small join result where every left-deep plan must partition a big table', () => {
    const db = shopDb();
    const { nodes, edges } = graph(db);
    const search = searchJoinShapes(nodes, edges, BOUNDED.rowsPerPage, { connectedOnly: true, algorithm: 'hash', memPages: BOUNDED.bufferFrames });
    const best = search.bushy.get(search.fullMask)!;
    const left = search.leftDeep.get(search.fullMask)!;
    expect([best.pages, left.pages]).toEqual([152, 260]);

    const r = runQuery(SQL, db, BOUNDED, { traceBudget: 50 });
    expect(r.error).toBeUndefined();
    const step = bushyStep(r);
    if (!step || step.stage !== 'optimize') throw new Error('bushy-join did not fire');
    // The prices are the search's; which of two equally cheap trees is named follows the order it meets the tables in.
    expect(step.whyNot?.chosen.estPages).toBe(152);
    expect(step.whyNot?.chosen.label).toMatch(/^bushy: \(\w+ ⋈ \(\w+ ⋈ \w+\)\) ⋈ \w+$/);
    expect(step.whyNot?.runnerUp).toEqual({ label: `left-deep: ${treeText(left.tree)}`, estPages: 260 });
    expect(step.label).toContain('runs once into the hash table: with 8 pages of memory');
    // Every build side fits, so nothing is partitioned: each table read once, exactly the price.
    expect(io(r)).toMatchObject({ misses: 152, writes: 0, hits: 0 });
    expect(sorted(r.rows)).toEqual(sorted(runQuery(SQL, db, HASH).rows));
    expect(r.rows).toHaveLength(4);
  });

  it('runs the best left-deep order when bushy is off, partitioning the table it must build on', () => {
    const db = shopDb();
    const { nodes, edges } = graph(db);
    const pricing = { memPages: BOUNDED.bufferFrames, rowsPerPage: BOUNDED.rowsPerPage };
    // The join-order search orders a forced hash chain by hash prices, so the plan that runs is the search's left-deep.
    expect(runJoinOrderDP(nodes, edges, 'step', pricing).winner.tables).toEqual(['lineitems', 'promo', 'orders', 'vip']);
    const r = runQuery(SQL, db, { ...BOUNDED, bushyJoins: false });
    expect(bushyStep(r)).toBeUndefined();
    const said = r.events.filter((e) => e.stage === 'execute' && e.op === 'Join' && e.rowsProduced === 0).map((e) => e.label);
    expect(said.some((l) => /^Join's build side, orders, is 50 pages, more than the 8 pages of memory a hash join has, so it is a Grace hash join/.test(l))).toBe(true);
    expect(said.some((l) => /^Pass 1: 200 build rows and 16 probe rows hashed into 7 partitions/.test(l))).toBe(true);
    // The price, 260, counts each pass as full pages; a partition's last page may be part full, one per partition and
    // side a pass, so the real I/O is the price plus at most that, written and read back.
    const { misses, writes, hits } = io(runQuery(SQL, db, { ...BOUNDED, bushyJoins: false }, { traceBudget: 50 }));
    expect(hits).toBe(0);
    expect(misses - 152).toBe(writes); // every partition page written is read back once
    expect(misses + writes).toBeGreaterThanOrEqual(260);
    expect(misses + writes).toBeLessThanOrEqual(260 + 2 * 2 * 7);
    expect(sorted(r.rows)).toEqual(sorted(runQuery(SQL, db, HASH).rows));
  });

  it('partitions again using the next hash digit when a partition still does not fit', () => {
    // Built on lineitems — 100 pages, 15 a partition after one pass — so each partition is split again.
    const sql = 'SELECT promo.id, lineitems.id FROM promo JOIN lineitems ON promo.id = lineitems.productId';
    const db = shopDb();
    const r = runQuery(sql, db, BOUNDED);
    const said = r.events.filter((e) => e.stage === 'execute' && e.op === 'Join' && e.rowsProduced === 0).map((e) => e.label);
    expect(said.filter((l) => l.startsWith('Pass 2 over partition ')).length).toBeGreaterThan(0);
    expect(sorted(r.rows)).toEqual(sorted(runQuery(sql, db, HASH).rows));
  });

  it.each([3, 5])('splits distinct keys again with %i frames and a power-of-two fan-out', (bufferFrames) => {
    const ids = range(bufferFrames === 3 ? 12 : 32);
    const side = (name: string) => table(name, ['id'], ids.map((id) => ({ id })));
    const db = { tables: { a: side('a'), b: side('b') } };
    const sql = 'SELECT a.id, b.id FROM a JOIN b ON a.id = b.id';
    const result = runQuery(sql, db, { ...BOUNDED, bufferFrames, rowsPerPage: 1 });
    expect(result.error).toBeUndefined();
    expect(result.rows).toHaveLength(ids.length);
    expect(sorted(result.rows)).toEqual(sorted(runQuery(sql, db, HASH).rows));
    const labels = result.events.map((event) => event.label);
    expect(labels.some((label) => label.startsWith('Pass 2 over partition'))).toBe(true);
    // Moving whole partitions between buckets would rewrite both inputs on every pass.
    const writes = result.events.filter((event) => event.stage === 'buffer' && event.action === 'write').length;
    expect(writes).toBeGreaterThan(2 * ids.length);
    expect(writes).toBeLessThan(2 * ids.length * GRACE_MAX_LEVELS);
    expect(labels.filter((label) => label.includes('still do not fit'))).toEqual([]);
  });

  it('keeps an outer join’s hash table in memory, and changes nothing without the option', () => {
    const db = shopDb();
    const left = 'SELECT promo.id, lineitems.id FROM promo LEFT JOIN lineitems ON promo.id = lineitems.productId';
    const bounded = runQuery(left, db, BOUNDED);
    expect(bounded.events.some((e) => e.stage === 'execute' && e.label.includes('Grace'))).toBe(false);
    expect(sorted(bounded.rows)).toEqual(sorted(runQuery(left, db, HASH).rows));
    // Without the option, the hash join says what it always said.
    const plain = runQuery('SELECT promo.id, lineitems.id FROM promo JOIN lineitems ON promo.id = lineitems.productId', db, HASH);
    expect(plain.events.some((e) => e.stage === 'execute' && e.label === 'Join builds an in-memory hash table over lineitems, keyed on productId (100 distinct keys).')).toBe(true);
  });
});
