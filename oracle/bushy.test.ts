// @vitest-environment node
/**
 * Bushy plans that run (plan.md §28.5 I4, §29.5 V4), against SQLite and against T4's bushy search.
 *
 * The general differential joins at most three tables, and over three a bushy plan almost never beats the best
 * left-deep one: the two-pairs shape that wins, `(A ⋈ B) ⋈ (C ⋈ D)`, needs four. So this suite makes its own: four
 * tables joined by foreign keys in a chain or a star, sized so that a small table sits at both ends of a big one —
 * the explorer's winning shape — about as often as not, and written in a random order of `JOIN`s. Each query runs with
 * nested loops, or (plan.md §29.5 V4) with hash joins whose build side has the pool's frames of memory — the two
 * algorithms the bushy search prices — and must:
 *
 * - return SQLite's rows, whichever shape ran;
 * - run bushy exactly when the search (`searchJoinShapes`, the explorer's model — §28.6 rule 11) prices a bushy tree
 *   below every left-deep one, at the price the search gives it, and name the left-deep runner-up at its price.
 */

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { runQuery } from '../src/engine/runQuery.ts';
import { searchJoinShapes, isLeftDeep } from '../src/engine/planner/joinShapes.ts';
import { ndistinct } from '../src/engine/planner/cost.ts';
import type { EngineOptions, ReplacementPolicyName, Row } from '../src/engine/types.ts';
import { multisetDiff } from './compare.ts';
import { ORACLE_TIMEOUT, oracleParams } from './config.ts';
import { Disagreement, toDatabase } from './harness.ts';
import type { TableSpec } from './model.ts';
import { sqliteRead, sqliteWith, tupleOf } from './sqlite.ts';

vi.setConfig({ testTimeout: ORACLE_TIMEOUT });

const NAMES = ['a', 'b', 'c', 'd'] as const;
type Name = (typeof NAMES)[number];
/** The pairs of tables a key joins; each pair has a column of its own on both sides, named for the pair (`ab`). */
const SHAPES: Record<'chain' | 'star', readonly (readonly [Name, Name])[]> = {
  chain: [['a', 'b'], ['b', 'c'], ['c', 'd']],
  star: [['a', 'b'], ['a', 'c'], ['a', 'd']],
};
const keyOf = ([x, y]: readonly [Name, Name]): string => `${x}${y}`;

const small = fc.integer({ min: 1, max: 4 });
const middling = fc.integer({ min: 5, max: 14 });
const big = fc.integer({ min: 20, max: 48 });
/**
 * Four sizes: any mix of small, middling and big (an empty table now and then), or the explorer's two-pairs chain —
 * small, big, small, middling, either way round — where a bushy plan wins.
 */
const sizesArb = fc.oneof(
  { weight: 2, arbitrary: fc.tuple(...[0, 1, 2, 3].map(() => fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 6, arbitrary: small }, { weight: 5, arbitrary: middling }, { weight: 5, arbitrary: big }))) },
  { weight: 3, arbitrary: fc.tuple(small, big, small, middling, fc.boolean()).map(([w, x, y, z, flip]) => (flip ? [z, y, x, w] : [w, x, y, z])) },
);

interface Case {
  shape: 'chain' | 'star';
  tables: TableSpec[];
  /** The tables in written order; `on[i]` joins `order[i + 1]`. */
  order: Name[];
  on: string[];
  where: { table: Name; op: '=' | '>'; value: number } | null;
  options: EngineOptions;
}

/**
 * The explorer's foreign keys (`joinShapeExplorer.ts`): a pair's key takes the values 1 to the smaller table's size on
 * both sides, each at least once where it fits — so both columns have about that many distinct values, and the join
 * keeps about as many rows as the bigger table. Now and then a NULL, which matches nothing.
 */
function keyColumn(rows: number, distinct: number): fc.Arbitrary<(number | null)[]> {
  if (rows === 0) return fc.constant([]);
  const value = fc.oneof({ weight: 9, arbitrary: fc.integer({ min: 1, max: Math.max(1, distinct) }) }, { weight: 1, arbitrary: fc.constant(null) });
  return fc
    .tuple(fc.array(value, { minLength: rows, maxLength: rows }), fc.shuffledSubarray(Array.from({ length: rows }, (_, i) => i), { minLength: rows, maxLength: rows }))
    .map(([values, slots]) => {
      const out = [...values];
      // Every key value once, in random rows, as far as the rows go.
      for (let v = 1; v <= Math.min(distinct, rows); v++) out[slots[v - 1]] = v;
      return out;
    });
}

const caseArb: fc.Arbitrary<Case> = fc
  .record({ shape: fc.constantFrom<'chain' | 'star'>('chain', 'chain', 'star'), sizes: sizesArb })
  .chain(({ shape, sizes }) => {
    const pairs = SHAPES[shape];
    const sizeOf = (n: Name) => sizes[NAMES.indexOf(n)];
    const tableArb = (name: Name): fc.Arbitrary<TableSpec> => {
      const mine = pairs.filter((pair) => pair.includes(name));
      const rows = sizeOf(name);
      return fc
        .tuple(
          fc.tuple(...mine.map((pair) => keyColumn(rows, Math.min(sizeOf(pair[0]), sizeOf(pair[1]))))),
          fc.array(fc.integer({ min: 0, max: 5 }), { minLength: rows, maxLength: rows }),
        )
        .map(([keys, xs]): TableSpec => ({
          name,
          columns: [{ name: 'id', type: 'int' }, ...mine.map((pair) => ({ name: keyOf(pair), type: 'int' as const })), { name: 'x', type: 'int' }],
          rows: Array.from({ length: rows }, (_, k): Row => ({
            id: k + 1,
            ...Object.fromEntries(mine.map((pair, j) => [keyOf(pair), keys[j][k]!])),
            x: xs[k],
          })),
          indexed: [],
        }));
    };
    return fc.record({
      shape: fc.constant(shape),
      tables: fc.tuple(...NAMES.map((n) => tableArb(n))),
      // A written order: any table first, then each next one joined to a table already there.
      order: fc.tuple(fc.integer({ min: 0, max: 3 }), fc.array(fc.nat(), { minLength: 3, maxLength: 3 })).map(([start, picks]) => {
        const order: Name[] = [NAMES[start]];
        const on: string[] = [];
        for (const pick of picks) {
          const next = pairs.filter(([x, y]) => order.includes(x) !== order.includes(y));
          const pair = next[pick % next.length];
          order.push(order.includes(pair[0]) ? pair[1] : pair[0]);
          const [x, y] = pick % 2 === 0 ? pair : [pair[1], pair[0]];
          on.push(`${x}.${keyOf(pair)} = ${y}.${keyOf(pair)}`);
        }
        return { order, on };
      }),
      where: fc.option(fc.record({ table: fc.constantFrom(...NAMES), op: fc.constantFrom<'=' | '>'>('=', '>'), value: fc.integer({ min: 0, max: 5 }) }), { nil: null, freq: 3 }),
      options: fc.record({
        bufferFrames: fc.integer({ min: 4, max: 12 }),
        rowsPerPage: fc.integer({ min: 1, max: 6 }),
        policy: fc.constantFrom<ReplacementPolicyName>('lru', 'clock'),
        joinStrategy: fc.constantFrom<'nested-loop' | 'hash'>('nested-loop', 'hash'),
      }).map((o) => (o.joinStrategy === 'hash' ? { ...o, hashJoinMemory: 'pool' as const } : o)),
    });
  })
  .map(({ shape, tables, order, where, options }) => ({ shape, tables: [...tables], order: order.order, on: order.on, where, options }));

const COLUMNS = NAMES.flatMap((n) => [`${n}.id`, `${n}.x`]);

function sqlOf(c: Case): string {
  const joins = c.order.slice(1).map((t, i) => `JOIN ${t} ON ${c.on[i]}`).join(' ');
  const where = c.where ? ` WHERE ${c.where.table}.x ${c.where.op} ${String(c.where.value)}` : '';
  return `SELECT ${COLUMNS.join(', ')} FROM ${c.order[0]} ${joins}${where}`;
}

const seen = { bushy: 0, leftDeep: 0, twoPairs: 0, withRows: 0, bushyWithWhere: 0, hashBushy: 0, hashLeftDeep: 0 };

function check(c: Case): void {
  const sql = sqlOf(c);
  const db = toDatabase(c.tables, false);
  const result = runQuery(sql, db, c.options, { traceBudget: 4000 });
  if (result.error) throw new Disagreement(sql, `QueryLens refused it: ${result.error.message}`);
  const lite = sqliteWith(c.tables);
  try {
    const diff = multisetDiff(result.rows.map((r) => tupleOf(r, COLUMNS)), sqliteRead(lite, sql));
    if (diff) throw new Disagreement(sql, diff);
  } finally {
    lite.close();
  }
  if (result.rows.length > 0) seen.withRows += 1;

  // The model, given the same tables and foreign keys.
  const rpp = c.options.rowsPerPage;
  const byName = new Map(Object.values(db.tables).map((t) => [t.name, t]));
  const nodes = NAMES.map((n) => {
    const rows = byName.get(n)!.rows.length;
    return { name: n, rows, pages: Math.max(1, Math.ceil(rows / rpp)) };
  });
  const keys = SHAPES[c.shape];
  const edges = keys.map((pair) => ({
    a: pair[0],
    aColumn: keyOf(pair),
    aNdistinct: ndistinct(byName.get(pair[0])!, keyOf(pair)),
    b: pair[1],
    bColumn: keyOf(pair),
    bNdistinct: ndistinct(byName.get(pair[1])!, keyOf(pair)),
  }));
  const hash = c.options.joinStrategy === 'hash';
  const search = searchJoinShapes(nodes, edges, rpp, { connectedOnly: true, ...(hash ? { algorithm: 'hash' as const, memPages: c.options.bufferFrames } : {}) });
  const best = search.bushy.get(search.fullMask)!;
  const left = search.leftDeep.get(search.fullMask)!;
  const shouldRunBushy = !isLeftDeep(best.tree) && best.pages < left.pages;

  const fired = result.events.find((e) => e.stage === 'optimize' && e.rule === 'bushy-join');
  if (Boolean(fired) !== shouldRunBushy) {
    throw new Disagreement(sql, `the bushy search prices bushy at ${String(best.pages)} and left-deep at ${String(left.pages)}, but the engine ${fired ? 'ran bushy' : 'did not'}`);
  }
  if (fired && fired.stage === 'optimize') {
    if (fired.whyNot?.chosen.estPages !== best.pages || fired.whyNot.runnerUp.estPages !== left.pages) {
      throw new Disagreement(sql, `the engine priced bushy at ${String(fired.whyNot?.chosen.estPages)} and left-deep at ${String(fired.whyNot?.runnerUp.estPages)}; the search says ${String(best.pages)} and ${String(left.pages)}`);
    }
    seen.bushy += 1;
    if (hash) seen.hashBushy += 1;
    if (c.where) seen.bushyWithWhere += 1;
    if (best.tree.kind === 'join' && best.tree.outer.kind === 'join' && best.tree.inner.kind === 'join') seen.twoPairs += 1;
  } else {
    seen.leftDeep += 1;
    if (hash) seen.hashLeftDeep += 1;
  }
}

describe('bushy plans that run (plan.md §28.5 I4, §29.5 V4)', () => {
  it('return SQLite’s rows, and run bushy exactly when the bushy search prices it cheaper, under nested loops and hash joins', () => {
    fc.assert(fc.property(caseArb, check), oracleParams());
    // Measured at 1,000 cases on seeds 1–3, about half of them hash joins with a memory budget (plan.md §29.5 V4):
    // 221–240 bushy (51–67 of them hash, 131–133 two pairs, 149–158 under a WHERE), 760–779 left-deep (423–479 hash),
    // 712–730 with rows.
    expect(seen.bushy).toBeGreaterThan(180);
    expect(seen.leftDeep).toBeGreaterThan(650);
    expect(seen.twoPairs).toBeGreaterThan(100);
    expect(seen.bushyWithWhere).toBeGreaterThan(120);
    expect(seen.withRows).toBeGreaterThan(600);
    expect(seen.hashBushy).toBeGreaterThan(35);
    expect(seen.hashLeftDeep).toBeGreaterThan(350);
  });
});
