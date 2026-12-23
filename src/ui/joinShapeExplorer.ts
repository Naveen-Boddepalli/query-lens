import { searchJoinShapes } from '../engine/planner/joinShapes.ts';
import type { ShapeSearch } from '../engine/planner/joinShapes.ts';
import type { Database, JoinOrderEdge, JoinOrderNode, JoinTree, Row } from '../engine/index.ts';

/**
 * plan.md §27.5 T4: four tables joined by foreign keys in a shape you choose, for the join-order page to search both
 * ways — and every graph its menus can make, searched at once, to say where a bushy plan wins and by how much.
 *
 * Each predicate is a foreign key from the bigger table to the smaller, every one of whose rows is referenced, so its
 * column has as many distinct values as the smaller table has rows on both sides, and the join keeps one row in that
 * many: a join of a 600-row table with a 5-row one it references has 600 rows.
 */

export type GraphShape = 'chain' | 'star';
export const GRAPH_SHAPES: readonly GraphShape[] = ['chain', 'star'];
export const SHAPE_LABELS: Record<GraphShape, string> = { chain: 'Chain A–B–C–D', star: 'Star around A' };
const SHAPE_EDGES: Record<GraphShape, readonly (readonly [number, number])[]> = {
  chain: [[0, 1], [1, 2], [2, 3]],
  star: [[0, 1], [0, 2], [0, 3]],
};
export const EXPLORER_TABLES = ['A', 'B', 'C', 'D'] as const;
export const EXPLORER_SIZES = [5, 20, 60, 200, 600, 2000] as const;

/** The join graph for `shape` with these four table sizes. */
export function fkGraph(shape: GraphShape, sizes: readonly number[], rowsPerPage: number): { nodes: JoinOrderNode[]; edges: JoinOrderEdge[] } {
  const nodes = EXPLORER_TABLES.map((name, i) => {
    const rows = sizes[i] ?? 1;
    return { name, rows, pages: Math.max(1, Math.ceil(rows / rowsPerPage)) };
  });
  const edges = SHAPE_EDGES[shape].map(([x, y]) => {
    const distinct = Math.min(nodes[x]!.rows, nodes[y]!.rows);
    return { a: nodes[x]!.name, aColumn: 'fk', aNdistinct: distinct, b: nodes[y]!.name, bColumn: 'fk', bNdistinct: distinct };
  });
  return { nodes, edges };
}

/**
 * How the search prices a join (plan.md §29.5 V4): as a nested loop, T4's model, or as a hash join whose build side has
 * `memPages` pages of memory, a bigger one partitioned first. Under the engine's default hash join, which holds any build
 * side, every shape costs the same, so it is not offered.
 */
export type ShapePricing = { algorithm: 'nested-loop' } | { algorithm: 'hash'; memPages: number };
export const NESTED_LOOP_PRICING: ShapePricing = { algorithm: 'nested-loop' };

/** The search under `pricing`. A hash join needs a key to hash on, so under hash joins no plan crosses two tables. */
export function searchPriced(nodes: readonly JoinOrderNode[], edges: readonly JoinOrderEdge[], rowsPerPage: number, pricing: ShapePricing): ShapeSearch {
  return searchJoinShapes(nodes, edges, rowsPerPage, pricing.algorithm === 'hash' ? { ...pricing, connectedOnly: true } : {});
}

/**
 * The tables of a graph, with rows: each key column takes the values 1 to the smaller table's size in turn, so both
 * sides have exactly that many distinct values and the join keeps as many rows as `fkGraph` says.
 */
export function fkDatabase(shape: GraphShape, sizes: readonly number[]): Database {
  const pairs = SHAPE_EDGES[shape];
  const tables: Database['tables'] = {};
  EXPLORER_TABLES.forEach((name, i) => {
    const mine = pairs.filter(([x, y]) => x === i || y === i);
    const keyOf = ([x, y]: readonly [number, number]) => `${EXPLORER_TABLES[x]!}${EXPLORER_TABLES[y]!}`.toLowerCase();
    const rows: Row[] = Array.from({ length: sizes[i] ?? 1 }, (_, k) => ({
      id: k + 1,
      ...Object.fromEntries(mine.map((pair) => [keyOf(pair), (k % Math.min(sizes[pair[0]] ?? 1, sizes[pair[1]] ?? 1)) + 1])),
    }));
    tables[name] = { name, columns: ['id', ...mine.map(keyOf)], rows };
  });
  return { tables };
}

/** A query joining `fkDatabase`'s four tables along the graph's keys, written in table order. */
export function fkSql(shape: GraphShape): string {
  const keys = SHAPE_EDGES[shape].map(([x, y]) => {
    const [a, b] = [EXPLORER_TABLES[x]!, EXPLORER_TABLES[y]!];
    const key = `${a}${b}`.toLowerCase();
    return `JOIN ${b} ON ${a}.${key} = ${b}.${key}`;
  });
  return `SELECT A.id, B.id, C.id, D.id FROM A ${keys.join(' ')}`;
}

export interface SweepResult {
  graphs: number;
  /** Graphs where the cheapest plan of any shape is cheaper than the cheapest left-deep one. */
  bushyCheaper: number;
  byShape: Record<GraphShape, { graphs: number; bushyCheaper: number }>;
  /** The graph where bushy wins by the most: how much (left-deep pages over bushy pages), and its plan. */
  best: { shape: GraphShape; sizes: number[]; ratio: number; tree: JoinTree } | null;
  /** How many of the bushy wins split all four tables into two pairs, `(X ⋈ Y) ⋈ (Z ⋈ W)`. */
  twoPairs: number;
}

/** Every graph the explorer's menus can make, searched both ways. */
export function sweepShapes(rowsPerPage: number, pricing: ShapePricing = NESTED_LOOP_PRICING): SweepResult {
  const result: SweepResult = {
    graphs: 0,
    bushyCheaper: 0,
    byShape: { chain: { graphs: 0, bushyCheaper: 0 }, star: { graphs: 0, bushyCheaper: 0 } },
    best: null,
    twoPairs: 0,
  };
  const choices = EXPLORER_SIZES;
  for (const shape of GRAPH_SHAPES) {
    for (const a of choices) for (const b of choices) for (const c of choices) for (const d of choices) {
      const sizes = [a, b, c, d];
      const { nodes, edges } = fkGraph(shape, sizes, rowsPerPage);
      const search = searchPriced(nodes, edges, rowsPerPage, pricing);
      const left = search.leftDeep.get(search.fullMask)!;
      const any = search.bushy.get(search.fullMask)!;
      result.graphs += 1;
      result.byShape[shape].graphs += 1;
      if (any.pages >= left.pages) continue;
      result.bushyCheaper += 1;
      result.byShape[shape].bushyCheaper += 1;
      const tree = any.tree;
      if (tree.kind === 'join' && tree.outer.kind === 'join' && tree.inner.kind === 'join') result.twoPairs += 1;
      const ratio = left.pages / any.pages;
      if (!result.best || ratio > result.best.ratio) result.best = { shape, sizes, ratio, tree };
    }
  }
  return result;
}
