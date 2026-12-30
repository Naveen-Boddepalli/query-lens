/**
 * A parallel external sort (plan.md §28.5 I5), in `parallel.ts`'s shape: a table's heap pages cut into
 * morsels and handed to *N* workers by the same dispatchers, at the speeds you script. Each worker sorts the rows of
 * each morsel it takes into a **run** of its own; when the last morsel is done, one worker **merges** the runs, all at
 * once, into the answer — the gather, and the one step no amount of workers shortens.
 *
 * The same rules as `parallel.ts` (plan.md §27.6 rule 9): nothing runs concurrently, time is ticks, and a run is a pure
 * function of its inputs. The ticks:
 *
 * - Reading a page costs one tick (two from another worker's memory), as in `parallel.ts`.
 * - Sorting a run of `r` rows costs `r ⌈log₂ r⌉` ticks: the comparisons a merge sort makes.
 * - The k-way merge costs `⌈log₂ k⌉` ticks for each row it hands out, at least one — a heap of `k` runs, `k` being the
 *   runs with a row in them — and it hands out only as many rows as a `LIMIT` (and its `OFFSET`) asks for.
 * - The merge waits for the last run and goes to the fastest worker (the lowest-numbered of equals): a slow worker
 *   that happens to be free first would take several times as long over it.
 * - One worker alone sorts every row in one run, with nothing to merge: what the speedup is measured against.
 *
 * So the comparisons are conserved — `Σ rᵢ log rᵢ + R log k ≈ R log R` — and cutting the table finer only moves them
 * from the workers, who share them, into the merge, which one worker does alone. Small morsels balance the workers
 * and lengthen the merge; big ones shorten the merge and leave a worker holding the last one.
 *
 * Ties keep page order: each run is sorted stably and the merge takes the lower-numbered run first, so the answer is
 * row for row the serial engine's, whose external merge sort is stable too (`exec/sort.ts`).
 */

import { compareAsc } from './exec/sort.ts';
import { passes } from './exec/evaluate.ts';
import { parse } from './parser/index.ts';
import type { Expr } from './parser/index.ts';
import { columnKey } from './parser/index.ts';
import { cutMorsels, scheduleMorsels, workersOf } from './parallel.ts';
import type { Morsel, MorselRun, ParallelError, ParallelOptions } from './parallel.ts';
import { buildHeap } from './storage/index.ts';
import type { Database, Row } from './types.ts';

export interface SortRun extends MorselRun {
  /** Ticks of it, at full speed, spent sorting its rows into a run. */
  sortWork: number;
}

export interface ParallelSortResult {
  ok: true;
  table: string;
  column: string;
  direction: 'asc' | 'desc';
  pages: number;
  morsels: Morsel[];
  runs: SortRun[];
  /** The k-way merge at the gather: one worker, after every morsel, `⌈log₂ k⌉` ticks for each row handed out. */
  merge: { worker: number; start: number; end: number; runs: number; perRow: number; rowsOut: number };
  ticks: number;
  /** One full-speed worker: read every page, sort every passing row in one run, nothing to merge. */
  serialTicks: number;
  speedup: number;
  busy: number[];
  idle: number[];
  steals: number;
  /** The comparisons the workers made sorting their runs, and the merge's: together about `R log₂ R`. */
  comparisons: { runs: number; merge: number };
  columns: string[];
  rows: Row[];
}

interface SortShape {
  table: string;
  where: Expr | undefined;
  column: string;
  direction: 'asc' | 'desc';
  /** Output key and source column, in the serial engine's column order. */
  outputs: { key: string; column: string }[];
  limit: number | null;
  offset: number;
}

/** `r ⌈log₂ r⌉`: the comparisons a merge sort of `r` rows makes, as the ticks count them. */
export const sortCost = (r: number): number => (r <= 1 ? 0 : r * Math.ceil(Math.log2(r)));
/** `⌈log₂ k⌉`, at least one: ticks per row a k-way merge hands out. */
export const mergePerRow = (k: number): number => Math.max(1, Math.ceil(Math.log2(Math.max(1, k))));

function sortShapeOf(sql: string, db: Database): SortShape | string {
  const parsed = parse(sql, db);
  if (!parsed.ok) return parsed.error.message;
  const ast = parsed.ast;
  const refuse = 'The parallel sort takes a scan, a filter and a sort: SELECT * or columns FROM one table [WHERE …] ORDER BY a column [LIMIT …].';
  if (!ast.orderBy || ast.joins || ast.groupBy || ast.having || ast.distinct || ast.semiJoins || ast.orderBy.aggregate || ast.orderBy.output || ast.orderBy.thenBy) return refuse;
  const table = db.tables[ast.from.source ?? ast.from.name];
  if (!table) return `There is no table named ${ast.from.name}.`;
  const column = ast.orderBy.column;
  if (!table.columns.includes(column)) return `There is no column ${column} in ${table.name}.`;
  const outputs: SortShape['outputs'] = [];
  if (ast.select.kind === 'star') outputs.push(...table.columns.map((c) => ({ key: c, column: c })));
  else {
    for (const item of ast.select.items) {
      if (item.kind !== 'column') return refuse;
      if (!table.columns.includes(item.name)) return `There is no column ${item.name} in ${table.name}.`;
      outputs.push({ key: columnKey(item), column: item.name });
    }
  }
  return {
    table: table.name,
    where: ast.where,
    column,
    direction: ast.orderBy.direction,
    outputs,
    limit: ast.limit ? ast.limit.value : null,
    offset: ast.limit?.offset ?? 0,
  };
}

/**
 * Runs `sql` — a scan, a filter and an `ORDER BY` — over `db`'s table with *N* workers: each sorts the morsels it takes
 * into runs, and one merges them. An error names what the parallel sort cannot take.
 */
export function runParallelSort(sql: string, db: Database, options: ParallelOptions): ParallelSortResult | ParallelError {
  const shape = sortShapeOf(sql, db);
  if (typeof shape === 'string') return { ok: false, error: shape };
  const { n, speed } = workersOf(options);
  const heap = buildHeap(db.tables[shape.table]!, options.rowsPerPage);
  const pages = heap.pages.length;
  const passing = heap.pages.map((page) => page.rows.filter((row) => passes(shape.where, row)));
  const homeSize = Math.max(1, Math.ceil(pages / n));
  const homeOf = (page: number) => Math.min(n - 1, Math.floor(page / homeSize));

  // A morsel's work is its pages and the sort of its rows, which depends on the whole morsel, not on page by page: the
  // sort's ticks go on its first page.
  const rowsIn = (first: number, last: number) => {
    let r = 0;
    for (let p = first; p <= last; p++) r += passing[p]!.length;
    return r;
  };
  const base = cutMorsels(pages, options, homeSize, () => 1);
  const morsels: Morsel[] = base.map((m) => ({ ...m, work: m.work + sortCost(rowsIn(m.firstPage, m.lastPage)) }));
  const { runs: scheduled, busy, steals } = scheduleMorsels(morsels, passing, n, options.dispatch, speed, homeOf);
  const runs: SortRun[] = scheduled.map((r) => ({ ...r, sortWork: sortCost(r.rows) }));

  // Each morsel's run, sorted stably, in morsel (so page) order.
  const ascending = (a: Row, b: Row) => compareAsc(a[shape.column] ?? null, b[shape.column] ?? null);
  const cmp = shape.direction === 'desc' ? (a: Row, b: Row) => -ascending(a, b) : ascending;
  const sortedRuns = morsels.map((m) => {
    const rows: Row[] = [];
    for (let p = m.firstPage; p <= m.lastPage; p++) rows.push(...passing[p]!);
    return rows.sort(cmp);
  });

  // The k-way merge: the lowest head wins, a tie going to the lower-numbered run; it stops once the LIMIT has its rows.
  const total = sortedRuns.reduce((s, r) => s + r.length, 0);
  const wanted = shape.limit === null ? total : Math.min(total, shape.offset + shape.limit);
  const nonEmpty = sortedRuns.filter((r) => r.length > 0);
  const heads = nonEmpty.map(() => 0);
  const merged: Row[] = [];
  while (merged.length < wanted) {
    let pick = -1;
    for (let i = 0; i < nonEmpty.length; i++) {
      if (heads[i]! >= nonEmpty[i]!.length) continue;
      if (pick < 0 || cmp(nonEmpty[i]![heads[i]!]!, nonEmpty[pick]![heads[pick]!]!) < 0) pick = i;
    }
    if (pick < 0) break;
    merged.push(nonEmpty[pick]![heads[pick]!]!);
    heads[pick]! += 1;
  }

  // The merge starts when the last run is done, on the worker that would finish it first: a slow worker free early
  // does not get it (the aggregate's merge, a tick per group, goes to whoever is free first — here it is most of the run).
  const last = Math.max(0, ...runs.map((r) => r.end));
  const perRow = mergePerRow(nonEmpty.length);
  const mergeWork = Math.max(1, merged.length * perRow);
  let mergeWorker = 0;
  for (let w = 1; w < n; w++) if (speed(w) < speed(mergeWorker)) mergeWorker = w;
  const mergeTicks = mergeWork * speed(mergeWorker);
  const ticks = last + mergeTicks;
  busy[mergeWorker]! += mergeTicks;
  const serialTicks = pages + sortCost(total);
  const rows = merged.slice(shape.offset).map((row) => Object.fromEntries(shape.outputs.map((o) => [o.key, row[o.column] ?? null])));

  return {
    ok: true,
    table: shape.table,
    column: shape.column,
    direction: shape.direction,
    pages,
    morsels,
    runs,
    merge: { worker: mergeWorker, start: last, end: ticks, runs: nonEmpty.length, perRow, rowsOut: merged.length },
    ticks,
    serialTicks,
    speedup: ticks === 0 ? 1 : serialTicks / ticks,
    busy,
    idle: busy.map((b) => ticks - b),
    steals,
    comparisons: { runs: runs.reduce((s, r) => s + r.sortWork, 0), merge: merged.length * perRow },
    columns: shape.outputs.map((o) => o.key),
    rows,
  };
}
