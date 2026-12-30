/**
 * Volcano-style execution: every operator exposes `open` / `next` / `close`,
 * and rows are *pulled* from the root downward. One `next()` is one natural
 * visualization tick (plan.md §7.4).
 *
 * Operators emit through a trace buffer — the `emit` callback threaded down in
 * the context — rather than returning events, so the shape of the operator
 * tree is unaffected by the fact that it is being watched.
 */

import type { StatementLog } from '../recovery/engineLog.ts';
import type { VersionWriter } from './versions.ts';
import type { Emit } from '../trace.ts';
import type { EngineOptions, Row, SqlValue, Table } from '../types.ts';
import { sortKeysOf } from '../parser/index.ts';
import type { Expr, SortKey } from '../parser/index.ts';
import { distinctSortColumn, joinIdentity, joinTablesOf, lookupKeysOf } from '../planner/index.ts';
import type { AggregateSpec, Plan, ProjectList, RangeBound } from '../planner/index.ts';
import type { BufferPool, Heap, ScanRing } from '../storage/index.ts';
import { PoolExhausted, scanUsesRing } from '../storage/index.ts';
import type { LockManager } from '../locks/index.ts';
import type { BPlusTree, RowPointer } from '../index/index.ts';
import { columnsOfIndex, emitIndexLookup, emitRangeStart, nextInRange, pageCountFor, resolveClustered } from '../index/index.ts';
import { compare, equalityKeyOf, evaluateValue, passes } from './evaluate.ts';
import { GRACE_MAX_LEVELS, graceFanOut, pagesFor } from '../planner/hashMemory.ts';
import { hiddenBecause, sees, txnName } from '../mvcc.ts';
import type { Page } from '../storage/page.ts';
import type { TupleHeader } from '../types.ts';
import { externalMergeSort } from './sort.ts';

export interface Operator {
  readonly name: string;
  open: () => void;
  next: () => Row | null;
  close: () => void;
}

export interface ExecContext {
  emit: Emit;
  /** A logged write's hold on the write-ahead log (plan.md §28.5 I2): each row it changes is logged before it is made. */
  log?: StatementLog;
  /** A write to a table kept as versions (plan.md §29.5 N2): it stamps and adds versions instead of changing rows. */
  versions?: VersionWriter;
  pool: BufferPool;
  locks: LockManager;
  /** The `FROM` table — or a `Join`'s left side, when the plan has one. */
  heap: Heap;
  /** Every index this table declares, keyed by column — empty if it has none. */
  trees: Record<string, BPlusTree>;
  table: Table;
  options: EngineOptions;
  /**
   * Every table a `Join` in this query's chain introduces (plan.md §22.2, plural since §25.4 C3 slice b), keyed by
   * table name — each one's own heap, page ids numbered right after whatever came before, so all of them share the
   * one real buffer pool. `trees` is empty unless that table's own join step runs `index-nested-loop` (plan.md
   * §25.4 B4); no algorithm ever consults any other index a joined table might have. A `Join` node looks up its own
   * `rightTable` here to find its partner — `undefined` for every query without a `JOIN` at all, which is every
   * operator here except the four join operators themselves.
   */
  joinPartners?: Record<string, { table: Table; heap: Heap; trees: Record<string, BPlusTree> }>;
  /**
   * Each `sort-merge` `Join` in the chain's own two spill-block page ids (plan.md §25.4 C3 slice b), keyed by that
   * `Join`'s own plan node identity — `runQuery.ts` computes these up front, in chain order, since a later join's
   * own worst-case row count depends on every earlier one's. `undefined` unless the plan has at least one.
   */
  sortMergeBases?: Map<Plan, { leftBase: number; rightBase: number }>;
  /**
   * First page id of each sort's own spill block — a `SortAggregate`'s, ORDER BY's `Sort`'s (plan.md §26 Feature 1)
   * and a `SortDistinct`'s (plan.md §25.4 B2) — laid out one after another past every heap, index and sort-merge
   * block, so two sorts never share scratch pages. Set by `runQuery.ts`, which sized the buffer pool for them.
   */
  aggregateSortBase?: number;
  sortBase?: number;
  distinctBase?: number;
  /**
   * A compound query's own contexts (plan.md §27.5 S3), keyed by plan node: each member SELECT's root, with its own
   * table, heap, partners and sort blocks — every member shares the one buffer pool — and a `DISTINCT` inside a chain,
   * with its own sort block. A `SetOp` builds each input with the context named here, or its own.
   */
  members?: Map<Plan, ExecContext>;
  /**
   * Each `Materialize`'s first page id (plan.md §28.5 I4), keyed by plan node: a block of its own past every other,
   * sized for the most rows its join could make. Set by `runQuery.ts` when the plan is bushy, which then also lists
   * the `FROM` table in `joinPartners`, since a bushy plan may read it on an inner side.
   */
  materializeBases?: Map<Plan, number>;
  /**
   * Each hash join with a memory budget's first page id for its partitions (plan.md §29.5 V4), keyed by plan node: a
   * block of its own, sized for every pass it could make.
   */
  graceBases?: Map<Plan, number>;
}

/**
 * The context a subtree runs in: its leftmost table's. A left-deep chain's is always the `FROM` table's, `ctx` itself;
 * a bushy plan's inner side (plan.md §28.5 I4), and its outer side when the `FROM` table is not first, start elsewhere.
 */
function sideContext(plan: Plan, ctx: ExecContext): ExecContext {
  const first = joinTablesOf(plan)[0];
  if (first === undefined || first === ctx.table.name) return ctx;
  const partner = ctx.joinPartners?.[first];
  return partner ? { ...ctx, table: partner.table, heap: partner.heap, trees: partner.trees } : ctx;
}

/**
 * Counts rows an operator has produced, so `execute` events stay cumulative. `table` disambiguates this specific
 * node from another one with the same `name` elsewhere in the plan — a multi-join chain's several `SeqScan`s or
 * `Join`s — so EXPLAIN ANALYZE's actual-row lookup (`explain.ts`) does not mix up two nodes that share an `op`;
 * see `StepEventBody`'s own doc comment. Omitted for operators that can only appear once per query.
 */
function counter(ctx: ExecContext, name: string, table?: string) {
  let produced = 0;
  return (label: string) => {
    produced += 1;
    ctx.emit(label, { stage: 'execute', op: name, rowsProduced: produced, ...(table === undefined ? {} : { table }) });
  };
}

/* -------------------------------------------------------------------------- */

function seqScan(plan: Extract<Plan, { op: 'SeqScan' }>, ctx: ExecContext): Operator {
  let pageIndex = 0;
  let rowIndex = 0;
  let pinnedFrame: number | null = null;
  let lockedPage: number | null = null;
  let skipped = 0;
  let returned = 0;
  // The scan's own claim on the pool (plan.md §25.4 F7). Made on the first `open` and kept across a nested-loop join's
  // rescans, as PostgreSQL keeps its strategy across a rescan, so every pass reuses the same few frames.
  let ring: ScanRing | undefined;
  const lastHeapPage = ctx.heap.pages[ctx.heap.pages.length - 1]?.pageId ?? -1;
  const produced = counter(ctx, 'SeqScan', plan.table);

  function releasePage(): void {
    if (pinnedFrame !== null) {
      ctx.pool.unpin(pinnedFrame);
      pinnedFrame = null;
    }
    if (lockedPage !== null) {
      ctx.locks.release(lockedPage, 'shared');
      lockedPage = null;
    }
  }

  return {
    name: 'SeqScan',
    open() {
      pageIndex = 0;
      rowIndex = 0;
      if (ring === undefined && scanUsesRing(ctx.heap.pages.length, ctx.options)) {
        ring = ctx.pool.beginScan(ctx.options.scanRing ?? 0);
      }
    },
    next() {
      for (;;) {
        const page = ctx.heap.pages[pageIndex];
        if (!page) {
          releasePage();
          return null;
        }

        if (rowIndex === 0) {
          releasePage();
          ctx.locks.acquire(
            page.pageId,
            'shared',
            `Take a shared lock on page ${String(page.pageId)} before reading its rows.`,
          );
          lockedPage = page.pageId;
          // The heap's pages end where this table's last page does: that is the scan's extent for read-ahead.
          const fetched = ctx.pool.fetch(page.pageId, ring, lastHeapPage + 1);
          // Never the end of the table: a page it cannot read is an error (plan.md §27.5 S7).
          if (!fetched) throw new PoolExhausted(page.pageId, ctx.options.bufferFrames);
          // Held while its rows are read; released when we move on. Only an
          // unpinned frame can be evicted.
          pinnedFrame = fetched.frameId;
        }

        const row = page.rows[rowIndex];
        if (!row) {
          pageIndex += 1;
          rowIndex = 0;
          continue;
        }
        rowIndex += 1;

        // A version this statement's snapshot cannot see is still on the page, and the scan reads it to find out
        // (plan.md §29.5 N2): its cost is the page it takes up.
        const hidden = hiddenVersion(ctx.heap, page, rowIndex - 1);
        if (hidden) {
          ctx.emit(`SeqScan reads ${hidden.where} and skips it: ${hidden.why}.`, { stage: 'execute', op: 'SeqScan', rowsProduced: returned, table: plan.table });
          continue;
        }

        if (!passes(plan.filter, row)) {
          skipped += 1;
          continue;
        }

        returned += 1;
        produced(
          `SeqScan returns a row from page ${page.pageId}${
            skipped > 0 ? ` (${skipped} row${skipped === 1 ? '' : 's'} rejected so far)` : ''
          }.`,
        );
        return row;
      }
    },
    close() {
      releasePage();
      if (ring) {
        ctx.pool.endScan(ring);
        ring = undefined;
      }
    },
  };
}

/**
 * Follows one index entry to its row's heap page: a shared lock, a pool fetch, a release — the real price of an
 * index scan, paid once per match. Exported for the write paths, which read every page they may modify.
 */
export function fetchHeapPage(ctx: ExecContext, pointer: RowPointer): void {
  ctx.locks.acquire(
    pointer.pageId,
    'shared',
    `Lock heap page ${String(pointer.pageId)}, where the matching row lives.`,
  );
  const fetched = ctx.pool.fetch(pointer.pageId);
  if (fetched) ctx.pool.unpin(fetched.frameId);
  ctx.locks.release(pointer.pageId, 'shared');
}

/**
 * Does `row` satisfy the range `plan` scans? The walk already stays inside it, so this is a second, independent
 * check on the row itself — with `compare`'s own rules, not the index's. It matters inside a composite index, where a
 * NULL in the range column sorts among the entries but never satisfies a range, and it means a mixed-type
 * comparison the index orders one way and SQL another can only ever lose a row, never invent one.
 */
export function rangeHolds(row: Row, plan: { column: string; prefix?: SqlValue[]; low?: RangeBound; high?: RangeBound }): boolean {
  const column = columnsOfIndex(plan.column)[plan.prefix?.length ?? 0];
  if (column === undefined) return true;
  const value = row[column] ?? null;
  if (plan.low && compare(plan.low.inclusive ? '>=' : '>', value, plan.low.value) !== true) return false;
  if (plan.high && compare(plan.high.inclusive ? '<=' : '<', value, plan.high.value) !== true) return false;
  return true;
}

/** The row an index entry points at, read out of `heap` — this query's own, unless a join's other side is meant. */
/** The fixed slot of the row at `pointer`, on a logged heap (plan.md §28.5 I2); elsewhere, its place on the page. */
export function ridOf(ctx: ExecContext, pointer: RowPointer): number {
  const page = ctx.heap.pages.find((p) => p.pageId === pointer.pageId);
  return page?.rids?.[pointer.slot] ?? pointer.slot;
}

export function rowAt(ctx: ExecContext, pointer: RowPointer, heap: Heap = ctx.heap): Row | null {
  const page = heap.pages.find((p) => p.pageId === pointer.pageId);
  return page?.rows[pointer.slot] ?? null;
}

/** The version header of the row at `pointer`, on a versioned table's heap (plan.md §29.5 N2). */
export function headerAt(heap: Heap, pointer: RowPointer): TupleHeader | undefined {
  return heap.pages.find((p) => p.pageId === pointer.pageId)?.versions?.[pointer.slot];
}

/** A version on `page` the heap's snapshot does not see: where it is and why, in words — or null when it is seen. */
export function hiddenVersion(heap: Heap, page: Page, at: number): { where: string; why: string } | null {
  const header = page.versions?.[at];
  if (!header || !heap.snapshot || sees(header, heap.snapshot)) return null;
  const slot = page.rids?.[at] ?? at;
  return {
    where: `the version in slot ${String(slot)} of page ${String(page.pageId)} (made by ${txnName(header.xmin)}${header.xmax === null ? '' : `, removed by ${txnName(header.xmax)}`})`,
    why: hiddenBecause(header, heap.snapshot),
  };
}

/**
 * The row an index entry points at, if this statement's snapshot sees it (plan.md §29.5 N2). An index keeps an entry
 * for every version and knows nothing of who sees which, so the heap page is fetched either way, and a version the
 * snapshot cannot see is found there and skipped.
 */
export function visibleRowAt(ctx: ExecContext, pointer: RowPointer, op: string, heap: Heap = ctx.heap): Row | null {
  const page = heap.pages.find((p) => p.pageId === pointer.pageId);
  const hidden = page ? hiddenVersion(heap, page, pointer.slot) : null;
  if (hidden) {
    ctx.emit(`The index entry leads to ${hidden.where}, which this snapshot does not see: ${hidden.why}. The heap page was read for nothing, and the entry is skipped.`, {
      stage: 'execute',
      op,
      rowsProduced: 0,
    });
    return null;
  }
  return rowAt(ctx, pointer, heap);
}

/**
 * An equality lookup. The index may hold several entries for the value (a
 * non-unique column, plan.md §25.4 B3), so this pulls one row per entry: the
 * lookup itself fetched the first match's heap page, and each later one is
 * fetched here as its row is asked for.
 */
function indexScan(plan: Extract<Plan, { op: 'IndexScan' }>, ctx: ExecContext): Operator {
  let pointers: RowPointer[] = [];
  let clusterKeys: (readonly SqlValue[])[] | undefined;
  let clusteredTree: BPlusTree | undefined;
  let clusteringColumn = '';
  let cursor = 0;
  const produced = counter(ctx, 'IndexScan', plan.table);

  return {
    name: 'IndexScan',
    open() {
      const tree = ctx.trees[plan.column];
      if (!tree) return;
      const outcome = emitIndexLookup(ctx.emit, tree, lookupKeysOf(plan), ctx.pool, plan.column, ctx.locks);
      pointers = outcome.pointers;
      clusterKeys = outcome.clusterKeys;
      if (tree.clusteredVia !== undefined) {
        clusteringColumn = tree.clusteredVia;
        clusteredTree = ctx.trees[tree.clusteredVia];
      }
    },
    next() {
      for (;;) {
        const at = cursor;
        cursor += 1;
        const pointer = pointers[at];
        if (!pointer) return null;

        // A clustered table's secondary entry has no address (plan.md §25.4 B3e): every match, the first included,
        // costs a real second descent through the clustered index. Otherwise the lookup already fetched the first
        // match's own heap page, and each later one is fetched here, lazily, as it is pulled.
        let resolved: RowPointer | null = pointer;
        const clusterKey = clusterKeys?.[at];
        if (clusterKey && clusteredTree) {
          resolved = resolveClustered(ctx.emit, clusteredTree, clusteringColumn, clusterKey, ctx.pool, ctx.locks);
        } else if (at > 0) {
          fetchHeapPage(ctx, pointer);
        }
        if (!resolved) continue;

        const row = visibleRowAt(ctx, resolved, 'IndexScan');
        if (!row) continue;

        if (!passes(plan.residual, row)) {
          ctx.emit(
            'The row the index found fails the rest of the predicate, so it is discarded. The index narrowed the search; it did not verify the whole condition.',
            { stage: 'execute', op: 'IndexScan', rowsProduced: 0, table: plan.table },
          );
          continue;
        }

        produced(
          pointers.length === 1
            ? 'IndexScan returns the single row the lookup pointed at.'
            : `IndexScan returns entry ${String(at + 1)} of the ${String(pointers.length)} the lookup found.`,
        );
        return row;
      }
    },
    close() {
      pointers = [];
      clusterKeys = undefined;
      clusteredTree = undefined;
      cursor = 0;
    },
  };
}

/**
 * Same equality lookup as `IndexScan`, but the query needs nothing the leaf
 * doesn't already hold — `column`'s own value, which is the key it was
 * found by. `emitIndexLookup`'s `touchHeap: false` skips the heap fetch and
 * lock entirely, so the row this returns is built from the key alone, never
 * from a page read (plan.md §22.2). One row per entry the index holds for the value.
 */
function indexOnlyScan(plan: Extract<Plan, { op: 'IndexOnlyScan' }>, ctx: ExecContext): Operator {
  let entries: SqlValue[][] = [];
  let cursor = 0;
  const produced = counter(ctx, 'IndexOnlyScan', plan.table);
  const columns = columnsOfIndex(plan.column);

  return {
    name: 'IndexOnlyScan',
    open() {
      const tree = ctx.trees[plan.column];
      if (!tree) return;
      entries = emitIndexLookup(ctx.emit, tree, lookupKeysOf(plan), ctx.pool, plan.column, ctx.locks, false).entries;
    },
    next() {
      const entry = entries[cursor];
      if (!entry) return null;
      cursor += 1;
      produced(
        columns.length > 1
          ? `IndexOnlyScan returns ${columns.map((c) => `\`${c}\``).join(' and ')} straight from the entry — the index covers the query, so the heap is never touched.`
          : 'IndexOnlyScan returns the key itself — the heap is never touched.',
      );
      // The leaf's own values, one per indexed column — a row with exactly the columns the index holds.
      const row: Row = {};
      columns.forEach((column, i) => { row[column] = entry[i] ?? null; });
      return row;
    },
    close() {
      entries = [];
      cursor = 0;
    },
  };
}

/**
 * `<`, `>`, `<=`, `>=` (or a `BETWEEN`) on an indexed column (plan.md
 * §23.1): descend once to the leaf the lower bound starts at, then pull
 * matching rows one at a time by walking the leaf chain — `nextInRange`
 * crosses a `next` sibling pointer exactly when the current leaf runs out,
 * so this stays as lazy as `SeqScan` rather than materialising the whole
 * range in `open()`. Always touches the heap, one page per matching row,
 * the same granularity `IndexScan`'s single row already costs — no
 * index-only variant yet.
 */
function indexRangeScan(plan: Extract<Plan, { op: 'IndexRangeScan' }>, ctx: ExecContext): Operator {
  let leafId: string | null = null;
  let cursorIndex = 0;
  let started = false;
  const produced = counter(ctx, 'IndexRangeScan', plan.table);

  return {
    name: 'IndexRangeScan',
    open() {
      const tree = ctx.trees[plan.column];
      if (!tree) return;
      const start = emitRangeStart(ctx.emit, tree, plan.column, plan.low, ctx.pool, ctx.locks, plan.prefix);
      leafId = start.leafId;
      cursorIndex = start.startIndex;
      started = true;
    },
    next() {
      if (!started) return null;
      const tree = ctx.trees[plan.column];
      if (!tree) return null;

      for (;;) {
        if (leafId === null) return null;
        const found = nextInRange(ctx.emit, tree, leafId, cursorIndex, plan.high, { pool: ctx.pool, locks: ctx.locks }, plan.prefix);
        if (!found) {
          leafId = null;
          return null;
        }
        leafId = found.leafId;
        cursorIndex = found.nextIndex;

        fetchHeapPage(ctx, found.pointer);
        const row = visibleRowAt(ctx, found.pointer, 'IndexRangeScan');
        if (!row) continue;

        if (!rangeHolds(row, plan) || !passes(plan.residual, row)) continue;

        produced(`IndexRangeScan returns a row via leaf ${found.leafId}.`);
        return row;
      }
    },
    close() {
      leafId = null;
      started = false;
    },
  };
}

/**
 * `Filter` and — with `name: 'Having'` — HAVING (plan.md §25.4 B2): the same
 * per-row predicate, but what flows through a `Having` is a *group* the
 * aggregate below produced, and its aggregate operands read the values that
 * aggregate already computed.
 */
function filter(predicate: Expr, child: Operator, ctx: ExecContext, name: 'Filter' | 'Having' = 'Filter'): Operator {
  const produced = counter(ctx, name);
  let rejected = 0;

  return {
    name,
    open: child.open,
    next() {
      for (;;) {
        const row = child.next();
        if (!row) return null;
        if (!passes(predicate, row)) {
          rejected += 1;
          continue;
        }
        produced(
          name === 'Having'
            ? `Having passes a group through${rejected > 0 ? `, having rejected ${rejected}` : ''} — its aggregates satisfy the predicate.`
            : `Filter passes a row through${rejected > 0 ? `, having rejected ${rejected}` : ''}.`,
        );
        return row;
      }
    },
    close: child.close,
  };
}

function project(columns: ProjectList, child: Operator, ctx: ExecContext): Operator {
  const produced = counter(ctx, 'Project');

  return {
    name: 'Project',
    open: child.open,
    next() {
      const row = child.next();
      if (!row) return null;

      if (columns.kind === 'star' && columns.drop) {
        const { drop } = columns;
        produced("Project keeps every column of the tables in FROM, and drops the subquery's answer.");
        return Object.fromEntries(Object.entries(row).filter(([name]) => !drop.includes(name)));
      }

      if (columns.kind === 'star') {
        produced('Project passes the row through unchanged — `*` keeps every column.');
        return row;
      }

      if (columns.kind === 'expressions') {
        // Computed columns (plan.md §25.4 B1b): each item is evaluated against the row.
        const computed: Row = {};
        for (const { key, expr } of columns.items) computed[key] = evaluateValue(expr, row);
        produced(`Project computes ${columns.items.map((i) => i.key).join(', ')} for this row.`);
        return computed;
      }

      const narrowed: Row = {};
      for (const name of columns.names) narrowed[name] = row[name] ?? (null as SqlValue);
      produced(`Project keeps ${columns.names.join(', ')} and drops the rest.`);
      return narrowed;
    },
    close: child.close,
  };
}

/** A NULL-safe composite key for a group — collision-free via JSON, unlike joining with a separator. */
function groupKeyOf(row: Row, groupBy: readonly string[]): string {
  return JSON.stringify(groupBy.map((col) => row[col] ?? null));
}

/**
 * The non-NULL values `spec` reads from `rows` — each distinct one once, for a DISTINCT aggregate (plan.md §27.5 S5).
 * `adjacent` says the rows are sorted on the column, so a repeat sits right after the value it repeats and comparing
 * with the one before finds it (the sort strategy); otherwise a set remembers every value seen (the hash strategy).
 */
function aggregateValues(spec: AggregateSpec, rows: readonly Row[], adjacent: boolean): SqlValue[] {
  const values = rows.map((r) => r[spec.column!] ?? null).filter((v) => v !== null);
  if (!spec.distinct) return values;
  // Two values are one exactly when `SELECT DISTINCT` would say so — the same key its hash set and its sort compare.
  const keys = values.map((v) => equalityKeyOf(v));
  if (adjacent) return values.filter((_, i) => i === 0 || keys[i] !== keys[i - 1]);
  const seen = new Set<string>();
  return values.filter((_, i) => {
    const key = keys[i]!;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function computeAggregate(spec: AggregateSpec, rows: readonly Row[], adjacent = false): SqlValue {
  if (spec.fn === 'COUNT' && spec.column === null) return rows.length;
  const values = aggregateValues(spec, rows, adjacent);
  if (spec.fn === 'COUNT') return values.length;
  if (values.length === 0) return null;

  switch (spec.fn) {
    case 'SUM': {
      const nums = values.filter((v): v is number => typeof v === 'number');
      return nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0);
    }
    case 'AVG': {
      const nums = values.filter((v): v is number => typeof v === 'number');
      return nums.length === 0 ? null : nums.reduce((a, b) => a + b, 0) / nums.length;
    }
    case 'MIN':
      return values.reduce((min, v) => (compare('<', v, min) === true ? v : min));
    case 'MAX':
      return values.reduce((max, v) => (compare('>', v, max) === true ? v : max));
  }
}

/**
 * What a DISTINCT aggregate did, for the narration (plan.md §27.5 S5) — `COUNT(DISTINCT customerId) read 38 values
 * and kept 9`, summed over the groups — or `null` when no aggregate is DISTINCT.
 */
function distinctNote(rows: readonly Row[], groupBy: readonly string[], aggregates: readonly AggregateSpec[]): string | null {
  const specs = aggregates.filter((a) => a.distinct);
  if (specs.length === 0) return null;
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = groupKeyOf(row, groupBy);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return specs
    .map((spec) => {
      let read = 0;
      let kept = 0;
      for (const group of groups.values()) {
        read += aggregateValues({ ...spec, distinct: false }, group, false).length;
        kept += aggregateValues(spec, group, false).length;
      }
      return `${spec.key} read ${String(read)} value${read === 1 ? '' : 's'} and kept ${String(kept)}${groups.size > 1 ? ` across ${String(groups.size)} groups` : ''}`;
    })
    .join('; ');
}

/** Groups `rows` by `groupBy` (or one group over everything, if empty) and computes each aggregate per group. */
function runHashAggregate(rows: readonly Row[], groupBy: readonly string[], aggregates: readonly AggregateSpec[]): Row[] {
  if (groupBy.length === 0) {
    const groupRow: Row = {};
    for (const spec of aggregates) groupRow[spec.key] = computeAggregate(spec, rows);
    return [groupRow];
  }

  const groups = new Map<string, { key: Row; rows: Row[] }>();
  for (const row of rows) {
    const groupKey = groupKeyOf(row, groupBy);
    let bucket = groups.get(groupKey);
    if (!bucket) {
      bucket = { key: Object.fromEntries(groupBy.map((col) => [col, row[col] ?? null])), rows: [] };
      groups.set(groupKey, bucket);
    }
    bucket.rows.push(row);
  }

  return [...groups.values()].map(({ key, rows: groupRows }) => {
    const groupRow: Row = { ...key };
    for (const spec of aggregates) groupRow[spec.key] = computeAggregate(spec, groupRows);
    return groupRow;
  });
}

/**
 * `GROUP BY` / aggregate functions, computed with a hash table — the other
 * operator here that cannot stream, for the same reason `Sort` cannot: a
 * group is not known to be complete until the whole input has been seen, so
 * the first `next()` call materialises the child, builds one hash-table
 * bucket per distinct `groupBy` combination (a single bucket, if there is no
 * `GROUP BY`), and every later call just streams the finished groups
 * (plan.md §22.2 — `sortAggregate` below is the second strategy this is
 * compared against).
 */
function hashAggregate(plan: Extract<Plan, { op: 'HashAggregate' }>, child: Operator, ctx: ExecContext): Operator {
  let rows: Row[] | null = null;
  let index = 0;
  const produced = counter(ctx, 'HashAggregate');

  return {
    name: 'HashAggregate',
    open() {
      child.open();
      rows = null;
      index = 0;
    },
    next() {
      if (rows === null) {
        const materialised: Row[] = [];
        for (;;) {
          const row = child.next();
          if (!row) break;
          materialised.push(row);
        }
        child.close();
        rows = runHashAggregate(materialised, plan.groupBy, plan.aggregates);
        const distinct = distinctNote(materialised, plan.groupBy, plan.aggregates);
        if (distinct) {
          ctx.emit(
            `HashAggregate kept a set of the values ${plan.groupBy.length > 0 ? 'each group had' : 'it had'} seen, so ${distinct} — a value counts the first time only, and a NULL never.`,
            { stage: 'execute', op: 'HashAggregate', rowsProduced: 0 },
          );
        }
      }

      const row = rows[index];
      if (!row) return null;
      index += 1;
      produced(
        plan.groupBy.length > 0
          ? `HashAggregate returns group ${index} of ${rows.length} (${plan.groupBy
              .map((col) => `${col} = ${JSON.stringify(row[col] ?? null)}`)
              .join(', ')}).`
          : 'HashAggregate returns the one row the whole table collapses into.',
      );
      return row;
    },
    close() {
      if (rows === null) child.close();
    },
  };
}

/**
 * One streaming pass over rows already sorted by `groupBy` — and by `sortedOn` within each group, when a DISTINCT
 * aggregate reads it (plan.md §27.5 S5): each run of equal keys collapses into one group.
 */
function collapseSortedGroups(
  sorted: readonly Row[],
  groupBy: readonly string[],
  aggregates: readonly AggregateSpec[],
  sortedOn: string | null = null,
): Row[] {
  const compute = (spec: AggregateSpec, rows: readonly Row[]) => computeAggregate(spec, rows, spec.column === sortedOn);
  if (groupBy.length === 0) {
    const groupRow: Row = {};
    for (const spec of aggregates) groupRow[spec.key] = compute(spec, sorted);
    return [groupRow];
  }

  const finishBucket = (bucket: readonly Row[]): Row => {
    const groupRow: Row = {};
    for (const col of groupBy) groupRow[col] = bucket[0]![col] ?? null;
    for (const spec of aggregates) groupRow[spec.key] = compute(spec, bucket);
    return groupRow;
  };

  const result: Row[] = [];
  let bucket: Row[] = [];
  let bucketKey: string | null = null;
  for (const row of sorted) {
    const key = groupKeyOf(row, groupBy);
    if (bucketKey !== null && key !== bucketKey) {
      result.push(finishBucket(bucket));
      bucket = [];
    }
    bucketKey = key;
    bucket.push(row);
  }
  if (bucket.length > 0) result.push(finishBucket(bucket));
  return result;
}

/**
 * The second aggregate strategy (plan.md §22.2): rather than a hash table,
 * sort the input on `groupBy` first — the exact same `externalMergeSort`
 * `Sort` uses below, so its spill genuinely competes for the same buffer
 * frames a heap scan does — then one streaming pass collapses each run of
 * equal keys into a group with `collapseSortedGroups`, computing every
 * aggregate with the same `computeAggregate` `hashAggregate` uses. Same
 * output, same row count as a `HashAggregate` over the same query; the only
 * difference is *how* it gets there, which is the whole point of naming two
 * strategies and putting them side by side in `/compare`.
 */
function sortAggregate(
  plan: Extract<Plan, { op: 'SortAggregate' }>,
  child: Operator,
  ctx: ExecContext,
): Operator {
  let rows: Row[] | null = null;
  let index = 0;
  const produced = counter(ctx, 'SortAggregate');

  return {
    name: 'SortAggregate',
    open() {
      child.open();
      rows = null;
      index = 0;
    },
    next() {
      if (rows === null) {
        const materialised: Row[] = [];
        for (;;) {
          const row = child.next();
          if (!row) break;
          materialised.push(row);
        }
        child.close();

        // A DISTINCT aggregate's column joins the sort key (plan.md §27.5 S5): sorted on (group, value), a repeat sits
        // right after the value it repeats.
        const sortedOn = distinctSortColumn(plan.aggregates);
        const sortKey = sortedOn === null ? plan.groupBy : [...plan.groupBy, sortedOn];
        const sorted = externalMergeSort(
          materialised,
          (r) => sortKey.map((col) => r[col] ?? null),
          'asc',
          {
            pool: ctx.pool,
            emit: ctx.emit,
            base: ctx.aggregateSortBase ?? pageCountFor(ctx.heap, ctx.trees),
            memPages: ctx.options.bufferFrames,
            rowsPerPage: ctx.options.rowsPerPage,
          },
          'SortAggregate',
          'SortAggregate',
        );
        rows = collapseSortedGroups(sorted, plan.groupBy, plan.aggregates, sortedOn);
        const distinct = distinctNote(materialised, plan.groupBy, plan.aggregates);
        if (distinct) {
          ctx.emit(
            sortedOn === null
              ? `SortAggregate sorted on the groups alone: its DISTINCT aggregates read different columns, and one sort cannot order both, so each kept a set of the values seen, as a hash aggregate does — ${distinct}.`
              : `SortAggregate sorted on (${sortKey.join(', ')}), so within each group equal ${sortedOn} values sit side by side: a value counts only where it differs from the one before — no set to keep — and ${distinct}.`,
            { stage: 'execute', op: 'SortAggregate', rowsProduced: 0 },
          );
        }
      }

      const row = rows[index];
      if (!row) return null;
      index += 1;
      produced(
        plan.groupBy.length > 0
          ? `SortAggregate returns group ${index} of ${rows.length} (${plan.groupBy
              .map((col) => `${col} = ${JSON.stringify(row[col] ?? null)}`)
              .join(', ')}).`
          : 'SortAggregate returns the one row the whole table collapses into.',
      );
      return row;
    },
    close() {
      if (rows === null) child.close();
    },
  };
}

/**
 * `ORDER BY` — the one operator here that cannot stream. Volcano pulls a row
 * at a time, but a sort cannot hand back its first row until it has seen
 * every one, so the first `next()` call materialises the whole child, runs
 * `externalMergeSort` (its own driver, plan.md §22.2 — real page I/O through
 * `ctx.pool`, not `Array.prototype.sort`), and every later call just streams
 * the already-sorted result. A `LIMIT` above an `ORDER BY` therefore caps the
 * *output*, not the scan: the sort has already read everything by the time
 * `Limit` sees a row.
 */
function sort(plan: Extract<Plan, { op: 'Sort' }>, child: Operator, ctx: ExecContext): Operator {
  let rows: Row[] | null = null;
  let index = 0;
  const keys = sortKeysOf<SortKey>(plan);
  const order = keys.map((k) => `${k.direction === 'asc' ? 'ascending' : 'descending'} ${k.column}`).join(', then ');
  const produced = counter(ctx, 'Sort');

  return {
    name: 'Sort',
    open() {
      child.open();
      rows = null;
      index = 0;
    },
    next() {
      if (rows === null) {
        const materialised: Row[] = [];
        for (;;) {
          const row = child.next();
          if (!row) break;
          materialised.push(row);
        }
        child.close();
        rows = externalMergeSort(materialised, (r) => keys.map((k) => (k.expr ? evaluateValue(k.expr, r) : (r[k.column] ?? null))), keys.map((k) => k.direction), {
          pool: ctx.pool,
          emit: ctx.emit,
          base: ctx.sortBase ?? pageCountFor(ctx.heap, ctx.trees),
          memPages: ctx.options.bufferFrames,
          rowsPerPage: ctx.options.rowsPerPage,
        });
      }

      const row = rows[index];
      if (!row) return null;
      index += 1;
      produced(
        `Sort returns row ${index} of ${rows.length}, in ${order} order.`,
      );
      return row;
    },
    close() {
      if (rows === null) child.close();
    },
  };
}

/**
 * Stops pulling from the child once `count` rows have been produced — the
 * visible Volcano short-circuit (plan.md §22.2). Everything below a `Limit`
 * that has not been pulled yet is simply never asked: a `SeqScan` beneath one
 * can leave most of the table unread, which `close()` on the child makes
 * final rather than merely paused.
 *
 * `offset` (plan.md §25.4 B1c) is the part that is *not* free: the first
 * `offset` rows have to be produced by everything beneath before they can be
 * thrown away, so `LIMIT 10 OFFSET 1000` reads a thousand rows to return
 * ten — the reason deep OFFSET pagination gets slower the further you page.
 */
function limit(count: number, offset: number, child: Operator, ctx: ExecContext): Operator {
  const produced = counter(ctx, 'Limit');
  let taken = 0;
  let skipped = 0;
  let stopped = false;

  return {
    name: 'Limit',
    open: child.open,
    next() {
      if (stopped || taken >= count) return null;

      if (skipped < offset) {
        while (skipped < offset) {
          const discarded = child.next();
          if (!discarded) {
            ctx.emit(
              `Limit discards ${String(skipped)} row${skipped === 1 ? '' : 's'} and then the input runs out — fewer than the OFFSET of ${String(offset)}, so nothing is left to return.`,
              { stage: 'execute', op: 'Limit', rowsProduced: 0 },
            );
            return null;
          }
          skipped += 1;
        }
        ctx.emit(
          `Limit discards the first ${String(offset)} row${offset === 1 ? '' : 's'}: everything beneath still produced each one, and Limit threw it away. That is the cost of OFFSET.`,
          { stage: 'execute', op: 'Limit', rowsProduced: 0 },
        );
      }

      const row = child.next();
      if (!row) return null;
      taken += 1;
      const capped = taken >= count;
      if (capped) stopped = true;
      produced(
        `Limit passes row ${taken} of ${count} through${
          capped ? ' — the cap is reached, so the rows beneath it are never pulled again' : ''
        }.`,
      );
      if (capped) child.close();
      return row;
    },
    close() {
      if (!stopped) child.close();
    },
  };
}

/**
 * A stable text key for a whole row: two rows collide exactly when every column is
 * *equal* — NULL equal to NULL (as DISTINCT and GROUP BY define it), and any other
 * pair equal under `=`'s own coercion (`equalityKeyOf`, the same one the hash and
 * sort-merge joins use). The coercion matters for consistency: the sort orders `1`,
 * `'1'` and `true` as equal, so a hash key that told them apart would let the two
 * DISTINCT strategies disagree on a column that mixes types.
 */
function rowKey(row: Row): string {
  return JSON.stringify(
    Object.keys(row).sort().map((k) => {
      const v = row[k] ?? null;
      return [k, v === null ? null : equalityKeyOf(v)];
    }),
  );
}

/**
 * `SELECT DISTINCT` by hashing (plan.md §25.4 B2). A row is passed on the first
 * time it is seen and dropped every time after — one hash-set lookup per row,
 * no I/O of its own, and *streaming*: the first new row leaves immediately, so
 * a `Limit` above it can stop the whole scan early. The price is memory
 * proportional to the number of distinct rows.
 */
function hashDistinct(child: Operator, ctx: ExecContext): Operator {
  const produced = counter(ctx, 'HashDistinct');
  let seen = new Set<string>();
  let dropped = 0;

  return {
    name: 'HashDistinct',
    open() {
      child.open();
      seen = new Set();
      dropped = 0;
    },
    next() {
      for (;;) {
        const row = child.next();
        if (!row) return null;
        const key = rowKey(row);
        if (seen.has(key)) {
          dropped += 1;
          continue;
        }
        seen.add(key);
        produced(
          `HashDistinct passes a row it has not seen before (${String(seen.size)} distinct so far${
            dropped > 0 ? `, ${String(dropped)} repeat${dropped === 1 ? '' : 's'} dropped` : ''
          }).`,
        );
        return row;
      }
    },
    close: child.close,
  };
}

/**
 * `SELECT DISTINCT` by sorting (plan.md §25.4 B2) — the other half of the hash-vs-
 * sort contrast `GROUP BY` already has. It cannot stream: it pulls *every* row,
 * runs them through `externalMergeSort` (real spill I/O through the buffer pool,
 * in its own reserved block of pages), and only then keeps one row of each run
 * of equals. The sort key is the `ORDER BY`'s first (so the caller's order
 * survives) and then every column, which is what makes equal rows adjacent.
 */
function sortDistinct(plan: Extract<Plan, { op: 'SortDistinct' }>, child: Operator, ctx: ExecContext): Operator {
  const produced = counter(ctx, 'SortDistinct');
  let rows: Row[] | null = null;
  let index = 0;

  return {
    name: 'SortDistinct',
    open() {
      child.open();
      rows = null;
      index = 0;
    },
    next() {
      if (rows === null) {
        const materialised: Row[] = [];
        for (;;) {
          const row = child.next();
          if (!row) break;
          materialised.push(row);
        }
        child.close();

        const keys = plan.sortKey ? sortKeysOf<SortKey>(plan.sortKey) : [];
        const keyOf = (r: Row): SqlValue[] => {
          const columns = Object.keys(r).sort();
          return [...keys.map((k) => k.column), ...columns].map((c) => r[c] ?? null);
        };
        const sorted = externalMergeSort(
          materialised,
          keyOf,
          keys.length > 0 ? keys.map((k) => k.direction) : 'asc',
          {
            pool: ctx.pool,
            emit: ctx.emit,
            base: ctx.distinctBase ?? pageCountFor(ctx.heap, ctx.trees),
            memPages: ctx.options.bufferFrames,
            rowsPerPage: ctx.options.rowsPerPage,
          },
          'SortDistinct',
          'SortDistinct',
        );

        const kept: Row[] = [];
        let last: string | null = null;
        for (const row of sorted) {
          const key = rowKey(row);
          if (key !== last) kept.push(row);
          last = key;
        }
        rows = kept;
      }

      const row = rows[index];
      if (!row) return null;
      index += 1;
      produced(`SortDistinct returns distinct row ${String(index)} of ${String(rows.length)}.`);
      return row;
    },
    close() {
      if (rows === null) child.close();
    },
  };
}

/**
 * Merges a left and right row into one, qualifying every key `table.column` so the two can never collide. `leftRow`
 * came straight off a base-table scan the *first* time a query joins anything, so its own keys are still bare — but
 * a later `Join` in a chain (plan.md §25.4 C3 slice b) receives, as its `left`, the *previous* Join's already-merged
 * row, whose keys are already `table.column`-qualified for every table in the chain so far. Re-qualifying an
 * already-qualified key would nest a table name inside another (`b.a.id`), so a key that already has a `.` in it is
 * kept exactly as it is — column names themselves never contain one (the tokenizer's `.` is only ever the qualifier
 * separator), so this can never mistake a real column for an already-merged one.
 */
function mergeJoinedRow(leftTable: string, leftRow: Row, rightTable: string, rightRow: Row): Row {
  const merged: Row = {};
  for (const [key, value] of Object.entries(leftRow)) merged[key.includes('.') ? key : `${leftTable}.${key}`] = value;
  // A bushy join's inner rows (plan.md §28.5 I4) come out of another join, already qualified.
  for (const [key, value] of Object.entries(rightRow)) merged[key.includes('.') ? key : `${rightTable}.${key}`] = value;
  return merged;
}

/** A `LEFT JOIN`'s own row for a `left` row that matched nothing on `right` (plan.md §25.4 C3): every one of
 *  `right`'s declared columns comes back NULL, qualified the same way `mergeJoinedRow` qualifies a real match —
 *  the row is still there, it just has nothing real to report on that side. */
function nullPaddedRow(leftTable: string, leftRow: Row, rightTable: string, rightColumns: readonly string[]): Row {
  const merged: Row = {};
  for (const [key, value] of Object.entries(leftRow)) merged[key.includes('.') ? key : `${leftTable}.${key}`] = value;
  for (const column of rightColumns) merged[`${rightTable}.${column}`] = null;
  return merged;
}

/**
 * The tables whose columns a plan's rows carry, in the order a joined row holds them — its scan's table, then each
 * joined table; a semi- or anti-join adds none, since only its left side's columns come out. What a RIGHT or FULL
 * join (plan.md §27.5 S4) pads with NULLs for a right row nothing on the left matched.
 */
function tablesOf(plan: Plan): string[] {
  switch (plan.op) {
    case 'SeqScan':
    case 'IndexScan':
    case 'IndexOnlyScan':
    case 'IndexRangeScan':
    case 'IndexProbe':
      return [plan.table];
    case 'Join':
      return plan.joinType === 'semi' || plan.joinType === 'anti' ? tablesOf(plan.left) : [...tablesOf(plan.left), ...tablesOf(plan.right)];
    case 'SetOp':
      return tablesOf(plan.left);
    default:
      return tablesOf(plan.child);
  }
}

/** Every column of `plan.left`'s tables, qualified — the keys a RIGHT or FULL join's padded row sets to NULL. */
function leftColumnsOf(plan: Extract<Plan, { op: 'Join' }>, ctx: ExecContext): string[] {
  return tablesOf(plan.left).flatMap((name) => {
    const table = name === ctx.table.name ? ctx.table : ctx.joinPartners?.[name]?.table;
    return (table?.columns ?? []).map((c) => `${name}.${c}`);
  });
}

/** A RIGHT or FULL join's row for a `right` row nothing on the left matched (plan.md §27.5 S4): the left side all NULL. */
function rightPaddedRow(leftColumns: readonly string[], rightTable: string, rightRow: Row): Row {
  const merged: Row = {};
  for (const key of leftColumns) merged[key] = null;
  for (const [key, value] of Object.entries(rightRow)) merged[`${rightTable}.${key}`] = value;
  return merged;
}

/** A RIGHT or FULL join's narration for that row, in its own words. */
const keptRight = (plan: Extract<Plan, { op: 'Join' }>): string =>
  `${plan.joinType === 'full' ? 'FULL' : 'RIGHT'} JOIN keeps it, with every column on the ${plan.leftTable} side NULL`;

/**
 * Reads a `Join`'s own left-hand join-key value off `row` — `column` bare if `row` came straight off a base-table
 * scan (a query's first `JOIN`), or `table.column` if an earlier `Join` in the chain already merged and qualified it
 * (plan.md §25.4 C3 slice b). Only ever needed for the *left* side: a left-deep chain's `right` side is always a
 * fresh, unqualified base-table scan or probe, so every plain `row[plan.rightColumn]` elsewhere is still correct
 * exactly as written.
 */
function leftJoinValue(row: Row, table: string, column: string): SqlValue {
  return (column in row ? row[column] : row[`${table}.${column}`]) ?? null;
}

/** `leftJoinValue`, coerced for equality the same way `joinKeyOf` coerces a right-side value — so sort-merge's two
 *  sides, sorted independently, still agree on which keys are equal. */
function leftJoinKeyOf(row: Row, table: string, column: string): string | null {
  const value = leftJoinValue(row, table, column);
  return value === null ? null : equalityKeyOf(value);
}

/** Which of the two subquery joins a `Join` is (plan.md §27.5 S1), or `null` for an inner or LEFT join. */
function semiKindOf(plan: Extract<Plan, { op: 'Join' }>): 'semi' | 'anti' | null {
  return plan.joinType === 'semi' || plan.joinType === 'anti' ? plan.joinType : null;
}

/**
 * A join's own test of a pair whose keys already matched: the rest of its ON (plan.md §30 E4), or of a semi- or
 * anti-join's subquery's `WHERE` (§27.5 S1) — `residual`, qualified — must hold too, read off the two rows merged the
 * way an inner join would merge them. With no residual, a key match is the whole test.
 */
function residualHolds(plan: Extract<Plan, { op: 'Join' }>, leftRow: Row, rightRow: Row): boolean {
  return plan.residual === undefined || passes(plan.residual, mergeJoinedRow(plan.leftTable, leftRow, plan.rightTable, rightRow));
}

/** How a semi- or anti-join's decision reads in the trace: the subquery's answer for this row, and what follows from it. */
function semiVerdict(kind: 'semi' | 'anti', found: boolean): string {
  if (kind === 'semi') return found ? 'EXISTS is TRUE, so the row is kept — once' : 'EXISTS is FALSE, so the row is dropped';
  return found ? 'NOT EXISTS is FALSE, so the row is dropped' : 'NOT EXISTS is TRUE, so the row is kept';
}

/**
 * Nested-loop join — the simplest algorithm, and the first one v1 had
 * (plan.md §22.2; `hashJoin` below is the second). For every row the left
 * (outer) side produces, the right (inner) side is rescanned from scratch
 * looking for a match: `right`'s operator is only ever built once and
 * re-opened per outer row, exactly the reset `open()` already means for
 * every other operator here. `ctx.joinPartners[plan.rightTable]` carries the right table's own heap (built by
 * `runQuery.ts`, its pages numbered right after whatever came before it), so `right`'s `SeqScan` reads through a
 * genuinely different table than
 * `left`'s — the one thing an `ExecContext` never had to represent before a
 * query could name two tables at once. `left` may itself be another `Join`
 * (plan.md §25.4 C3 slice b's chain) — `buildOperator`'s own recursion
 * handles that with no special case here at all.
 */
function join(plan: Extract<Plan, { op: 'Join' }>, ctx: ExecContext): Operator {
  const joinRight = ctx.joinPartners?.[plan.rightTable];
  if (!joinRight) throw new Error("unreachable: a Join plan implies ExecContext.joinPartners has this Join's rightTable");
  // A bushy join (plan.md §28.5 I4) rescans a materialized join, not a table: said as what it holds.
  const inner = plan.right.op === 'Materialize' ? `(${joinTablesOf(plan.right).join(' ⋈ ')})` : plan.rightTable;
  const isLeft = plan.joinType === 'left' || plan.joinType === 'full';
  // A semi- or anti-join (plan.md §27.5 S1) is this same loop with one change: the rescan of `right` stops at the first
  // match, because one is all EXISTS asks for. That is exactly what running the subquery again for every outer row does.
  const semi = semiKindOf(plan);
  // RIGHT and FULL (plan.md §27.5 S4) remember every inner row that matched, then read the inner table once more for
  // the rest. A cross join keeps every pair, with no key to compare.
  const keepsRight = plan.joinType === 'right' || plan.joinType === 'full';
  const cross = plan.joinType === 'cross';
  const leftColumns = keepsRight ? leftColumnsOf(plan, ctx) : [];
  let matchedRight = new Set<Row>();
  let sweeping = false;

  const left = buildOperator(plan.left, sideContext(plan.left, ctx));
  const right = buildOperator(plan.right, {
    ...ctx,
    table: joinRight.table,
    heap: joinRight.heap,
    trees: joinRight.trees,
  });

  const produced = counter(ctx, 'Join', joinIdentity(plan));
  let leftRow: Row | null = null;
  let rightOpen = false;
  let checked = 0;
  // LEFT JOIN only (plan.md §25.4 C3): whether the current left row has matched anything yet.
  let matched = false;
  // Semi- and anti-joins only: how many inner rows this outer row's rescan has read.
  let readThisRow = 0;

  return {
    name: 'Join',
    open() {
      // A materialized inner (plan.md §28.5 I4) is computed before the outer side is read, as a hash join builds
      // first: the join under it then never holds its pages while the outer's are pinned, so a bushy plan needs no
      // more frames than the left-deep one would.
      if (plan.right.op === 'Materialize') right.open();
      left.open();
      leftRow = null;
      rightOpen = false;
      checked = 0;
      matched = false;
      readThisRow = 0;
      matchedRight = new Set();
      sweeping = false;
    },
    next() {
      for (;;) {
        // The last pass of a RIGHT or FULL join: every inner row no outer row matched, padded on the left.
        if (sweeping) {
          const rightRow = right.next();
          if (!rightRow) return null;
          if (matchedRight.has(rightRow)) continue;
          produced(`Join's last pass finds a row of ${plan.rightTable} no row of ${plan.leftTable} matched — ${keptRight(plan)}.`);
          return rightPaddedRow(leftColumns, plan.rightTable, rightRow);
        }
        if (!rightOpen) {
          leftRow = left.next();
          if (!leftRow) {
            if (!keepsRight) return null;
            ctx.emit(
              `Join has paired every row of ${plan.leftTable}; it reads ${plan.rightTable} once more, for the rows no pairing used.`,
              { stage: 'execute', op: 'Join', rowsProduced: matchedRight.size, table: plan.rightTable },
            );
            sweeping = true;
            right.open();
            continue;
          }
          matched = false;
          readThisRow = 0;
          right.open();
          rightOpen = true;
        }

        const rightRow = right.next();
        if (!rightRow) {
          rightOpen = false;
          // The whole inner table was read and nothing matched: NOT EXISTS keeps the row; EXISTS has already moved on.
          if (semi === 'anti') {
            produced(`Join reads all ${String(readThisRow)} row${readThisRow === 1 ? '' : 's'} of ${plan.rightTable} and finds no match for a row from ${plan.leftTable} — ${semiVerdict('anti', false)}.`);
            return leftRow;
          }
          if (semi === 'semi') continue;
          // The whole inner table was rescanned and nothing matched this left row — a LEFT (or FULL) JOIN keeps it anyway.
          if (isLeft && !matched) {
            produced(`Join finds no match in ${plan.rightTable} for a row from ${plan.leftTable} — ${plan.joinType === 'full' ? 'FULL' : 'LEFT'} JOIN keeps it, with ${plan.rightTable}'s columns NULL.`);
            return nullPaddedRow(plan.leftTable, leftRow!, plan.rightTable, joinRight.table.columns);
          }
          continue;
        }
        checked += 1;
        readThisRow += 1;

        // NULL never matches NULL — the same three-valued rule an ordinary
        // `=` predicate follows, so a NULL join key simply finds no partner.
        if (!cross && compare('=', leftJoinValue(leftRow!, plan.leftTable, plan.leftColumn), leftJoinValue(rightRow, plan.rightTable, plan.rightColumn)) !== true) {
          continue;
        }

        if (cross) {
          produced(`Join pairs a row from ${plan.leftTable} with one from ${plan.rightTable} — a cross join keeps every pair (${String(checked)} so far).`);
          return mergeJoinedRow(plan.leftTable, leftRow!, plan.rightTable, rightRow);
        }

        if (semi) {
          if (!residualHolds(plan, leftRow!, rightRow)) continue;
          // One match settles it either way: the rest of the inner table is never read for this row. The next outer
          // row reopens the scan from its first page.
          rightOpen = false;
          if (semi === 'anti') continue;
          produced(
            `Join finds a match in ${plan.rightTable} for a row from ${plan.leftTable} after reading ${String(readThisRow)} of its rows — ${semiVerdict('semi', true)}, and the rest of ${plan.rightTable} is not read for it.`,
          );
          return leftRow;
        }

        // The rest of ON decides whether a pair is a match at all (plan.md §30 E4).
        if (!residualHolds(plan, leftRow!, rightRow)) continue;
        matched = true;
        if (keepsRight) matchedRight.add(rightRow);
        produced(
          `Join matches a row from ${plan.leftTable} with one from ${inner} (${checked} candidate${
            checked === 1 ? '' : 's'
          } checked so far).`,
        );
        return mergeJoinedRow(plan.leftTable, leftRow!, plan.rightTable, rightRow);
      }
    },
    close() {
      left.close();
      right.close();
    },
  };
}

/**
 * Hash join — the second algorithm (plan.md §22.2). The build phase drains
 * the right side once into an in-memory hash table keyed by
 * `equalityKeyOf(rightColumn)` — a NULL key is never inserted, mirroring the
 * "NULL never matches NULL" rule nested-loop's `compare('=', ...)` already
 * enforces — reading every one of its pages exactly once through the real
 * buffer pool; the probe phase then streams the left side one row at a
 * time, looking each one up instead of rescanning. `equalityKeyOf` is used
 * on both sides specifically so a hash join agrees with nested-loop even
 * when the two columns hold mixed types (a number and a numeric string, say)
 * — the two algorithms must never disagree on which rows match. No
 * partitioning or spill: the table itself lives in a plain JS `Map`, the
 * same simplification `HashAggregate` already makes for `GROUP BY`; a build
 * side too large for memory needs partition spill (Grace hash join),
 * `/tools/hash-join`'s own deferred future work.
 */
function hashJoin(plan: Extract<Plan, { op: 'Join' }>, ctx: ExecContext): Operator {
  const joinRight = ctx.joinPartners?.[plan.rightTable];
  if (!joinRight) throw new Error("unreachable: a Join plan implies ExecContext.joinPartners has this Join's rightTable");
  const isLeft = plan.joinType === 'left' || plan.joinType === 'full';
  // A semi- or anti-join (plan.md §27.5 S1) builds the same table and probes it the same way, but an outer row comes out
  // at most once: kept if any row in its bucket passes the residual (semi), or if none does (anti).
  const semi = semiKindOf(plan);
  // RIGHT and FULL (plan.md §27.5 S4) mark each built row a probe matches; once the probe side runs out, every unmarked
  // one — a NULL key included, which was never in a bucket — comes out padded on the left.
  const keepsRight = plan.joinType === 'right' || plan.joinType === 'full';
  const leftColumns = keepsRight ? leftColumnsOf(plan, ctx) : [];
  let builtRows: Row[] = [];
  let matchedRight = new Set<Row>();
  let unmatched: Row[] | null = null;

  // A bushy plan (plan.md §28.5 I4, §29.5 V4) may start either side at a table other than the FROM table.
  const left = buildOperator(plan.left, sideContext(plan.left, ctx));
  const right = buildOperator(
    plan.right,
    plan.right.op === 'Join' ? sideContext(plan.right, ctx) : { ...ctx, table: joinRight.table, heap: joinRight.heap, trees: joinRight.trees },
  );
  // A joined build side (plan.md §29.5 V4) is said as what it holds.
  const builds = plan.right.op === 'Join' ? `(${joinTablesOf(plan.right).join(' ⋈ ')})` : plan.rightTable;
  // Only a plain inner join with a memory budget may partition: its output is every matching pair, in any order.
  const budget = plan.joinType === undefined ? plan.hashMemory : undefined;
  let partitioned: { row: Row; partition: string }[] | null = null;
  let partitionedAt = 0;

  const produced = counter(ctx, 'Join', joinIdentity(plan));
  let built: Map<string, Row[]> | null = null;
  let leftRow: Row | null = null;
  let bucket: Row[] = [];
  let bucketIndex = 0;
  let matched = 0;

  return {
    name: 'Join',
    open() {
      left.open();
      right.open();
      built = null;
      leftRow = null;
      bucket = [];
      bucketIndex = 0;
      matched = 0;
      builtRows = [];
      matchedRight = new Set();
      unmatched = null;
      partitioned = null;
      partitionedAt = 0;
    },
    next() {
      if (!built && budget !== undefined) {
        // With a memory budget (plan.md §29.5 V4) the build side is read whole first, to see whether it fits.
        const rows: Row[] = [];
        for (let row = right.next(); row; row = right.next()) rows.push(row);
        right.close();
        const pages = pagesFor(rows.length, ctx.options.rowsPerPage);
        if (pages > budget) {
          const base = ctx.graceBases?.get(plan);
          if (base === undefined) throw new Error('unreachable: runQuery reserves a block for every hash join with a memory budget');
          partitioned = graceJoin(plan, rows, left, base, builds, ctx);
          built = new Map();
        } else {
          const table = new Map<string, Row[]>();
          for (const row of rows) {
            // A joined build side (plan.md §29.5 V4) has its columns qualified, as a left side's are.
            const value = leftJoinValue(row, plan.rightTable, plan.rightColumn);
            if (value === null) continue;
            const key = equalityKeyOf(value);
            const existing = table.get(key);
            if (existing) existing.push(row);
            else table.set(key, [row]);
          }
          built = table;
          ctx.emit(
            `Join builds an in-memory hash table over ${builds}, keyed on ${plan.rightColumn} (${String(table.size)} distinct key${table.size === 1 ? '' : 's'}): ${String(pages)} page${pages === 1 ? '' : 's'} of rows, within the ${String(budget)} pages of memory a hash join has.`,
            { stage: 'execute', op: 'Join', rowsProduced: 0, table: plan.rightTable },
          );
        }
      }
      if (partitioned) {
        const out = partitioned[partitionedAt];
        if (!out) return null;
        partitionedAt += 1;
        matched += 1;
        produced(`Join probes partition ${out.partition}'s hash table with a row from ${plan.leftTable} and finds a match in ${builds} (${matched} match${matched === 1 ? '' : 'es'} so far).`);
        return out.row;
      }
      if (!built) {
        const table = new Map<string, Row[]>();
        for (;;) {
          const row = right.next();
          if (!row) break;
          if (keepsRight) builtRows.push(row);
          const value = row[plan.rightColumn] ?? null;
          if (value === null) continue;
          const key = equalityKeyOf(value);
          const existing = table.get(key);
          if (existing) existing.push(row);
          else table.set(key, [row]);
        }
        right.close();
        built = table;
        ctx.emit(
          `Join builds an in-memory hash table over ${plan.rightTable}, keyed on ${plan.rightColumn} (${String(table.size)} distinct key${table.size === 1 ? '' : 's'}).`,
          { stage: 'execute', op: 'Join', rowsProduced: 0, table: plan.rightTable },
        );
      }

      if (semi) {
        for (;;) {
          const row = left.next();
          if (!row) return null;
          const value = leftJoinValue(row, plan.leftTable, plan.leftColumn);
          const candidates = value === null ? [] : (built.get(equalityKeyOf(value)) ?? []);
          const found = candidates.some((candidate) => residualHolds(plan, row, candidate));
          if (found !== (semi === 'semi')) continue;
          produced(
            found
              ? `Join probes the hash table with a row from ${plan.leftTable} and finds ${candidates.length === 1 ? 'a match' : `${String(candidates.length)} rows with its key`} in ${plan.rightTable} — ${semiVerdict('semi', true)}, however many rows share its key.`
              : `Join probes the hash table with a row from ${plan.leftTable} and finds nothing in ${plan.rightTable} — ${semiVerdict('anti', false)}.`,
          );
          return row;
        }
      }

      for (;;) {
        if (unmatched) {
          const rightRow = unmatched.shift();
          if (!rightRow) return null;
          produced(`Join finds a row of ${plan.rightTable} no probe matched — ${keptRight(plan)}.`);
          return rightPaddedRow(leftColumns, plan.rightTable, rightRow);
        }
        if (bucketIndex >= bucket.length) {
          leftRow = left.next();
          if (!leftRow) {
            if (!keepsRight) return null;
            unmatched = builtRows.filter((r) => !matchedRight.has(r));
            ctx.emit(
              `Join has probed with every row of ${plan.leftTable}; ${String(unmatched.length)} row${unmatched.length === 1 ? '' : 's'} of ${plan.rightTable} matched nothing, and come out next.`,
              { stage: 'execute', op: 'Join', rowsProduced: matched, table: plan.rightTable },
            );
            continue;
          }
          const value = leftJoinValue(leftRow, plan.leftTable, plan.leftColumn);
          // A row with its key is a match only if the rest of ON holds too (plan.md §30 E4).
          const probing = leftRow;
          bucket = value === null ? [] : (built.get(equalityKeyOf(value)) ?? []).filter((row) => residualHolds(plan, probing, row));
          bucketIndex = 0;
          // Empty bucket, or a NULL key that was never even looked up — nothing matched this left row at all.
          if (isLeft && bucket.length === 0) {
            produced(`Join probes the hash table with a row from ${plan.leftTable} and finds nothing in ${plan.rightTable} — ${plan.joinType === 'full' ? 'FULL' : 'LEFT'} JOIN keeps it, with ${plan.rightTable}'s columns NULL.`);
            return nullPaddedRow(plan.leftTable, leftRow, plan.rightTable, joinRight.table.columns);
          }
          continue;
        }

        const rightRow = bucket[bucketIndex]!;
        bucketIndex += 1;
        matched += 1;
        if (keepsRight) matchedRight.add(rightRow);
        produced(
          `Join probes the hash table with a row from ${plan.leftTable} and finds a match in ${plan.rightTable} (${matched} match${matched === 1 ? '' : 'es'} so far).`,
        );
        return mergeJoinedRow(plan.leftTable, leftRow!, plan.rightTable, rightRow);
      }
    },
    close() {
      left.close();
      if (!built) right.close();
    },
  };
}

/** FNV-1a with the original first-pass seed. Each pass consumes another base-fanOut digit of this hash. */
function partitionHash(key: string): number {
  let h = (2166136261 ^ 16777619) >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * Grace hash join (plan.md §29.5 V4; Ramakrishnan & Gehrke §14.4.3, `/tools/hash-join`): the build side `build` is
 * more pages than the `hashMemory` a hash join has, so both sides are partitioned first. The probe side is read whole;
 * each row of either side is hashed on its join key into one of `memPages − 1` partitions, and each partition is
 * written to pages of its own from `base` on, through the pool. Then each partition is read back: if its build side
 * fits in memory it becomes a hash table and its probe side is probed against it, and if not — and fewer than
 * `GRACE_MAX_LEVELS` passes have run — the next hash digit partitions it again. A NULL key matches nothing, so it is
 * never written. Returns every joined row, partition by partition, and which partition made it.
 */
function graceJoin(
  plan: Extract<Plan, { op: 'Join' }>,
  build: Row[],
  probeSide: Operator,
  base: number,
  builds: string,
  ctx: ExecContext,
): { row: Row; partition: string }[] {
  const memPages = plan.hashMemory!;
  const per = ctx.options.rowsPerPage;
  const fanOut = graceFanOut(memPages);
  const probe: Row[] = [];
  for (let row = probeSide.next(); row; row = probeSide.next()) probe.push(row);
  let next = base;
  const write = (rows: readonly Row[]): number[] =>
    Array.from({ length: pagesFor(rows.length, per) }, () => {
      const pageId = next;
      next += 1;
      const written = ctx.pool.write(pageId);
      if (!written) throw new PoolExhausted(pageId, ctx.options.bufferFrames);
      ctx.pool.unpin(written.frameId);
      return pageId;
    });
  const read = (pageIds: readonly number[]): void => {
    for (const pageId of pageIds) {
      const fetched = ctx.pool.fetch(pageId);
      if (!fetched) throw new PoolExhausted(pageId, ctx.options.bufferFrames);
      ctx.pool.unpin(fetched.frameId);
    }
  };
  const buildKey = (row: Row): SqlValue => leftJoinValue(row, plan.rightTable, plan.rightColumn);
  const probeKey = (row: Row): SqlValue => leftJoinValue(row, plan.leftTable, plan.leftColumn);
  const split = (rows: readonly Row[], keyOf: (row: Row) => SqlValue, level: number): Row[][] => {
    const parts: Row[][] = Array.from({ length: fanOut }, () => []);
    // Skip the digits already used. Reseeding FNV alone can flip every low bit together at fan-out two.
    const divisor = fanOut ** (level - 1);
    for (const row of rows) {
      const value = keyOf(row);
      if (value === null) continue;
      const bucket = Math.floor(partitionHash(equalityKeyOf(value)) / divisor) % fanOut;
      parts[bucket]!.push(row);
    }
    return parts;
  };
  const span = (ids: readonly number[]) => (ids.length === 0 ? 'no page' : ids.length === 1 ? `page ${String(ids[0])}` : `pages ${String(ids[0])}–${String(ids.at(-1))}`);
  const out: { row: Row; partition: string }[] = [];

  ctx.emit(
    `Join's build side, ${builds}, is ${String(pagesFor(build.length, per))} pages, more than the ${String(memPages)} pages of memory a hash join has, so it is a Grace hash join: ${plan.leftTable}'s side is read whole too (${String(probe.length)} row${probe.length === 1 ? '' : 's'}), and both are partitioned on the join key, ${String(fanOut)} partitions a pass — one page of memory reads, each of the others fills a partition.`,
    { stage: 'execute', op: 'Join', rowsProduced: 0, table: plan.rightTable },
  );

  const pass = (b: readonly Row[], p: readonly Row[], level: number, path: string): void => {
    const bParts = split(b, buildKey, level);
    const pParts = split(p, probeKey, level);
    const bIds = bParts.map(write);
    const pIds = pParts.map(write);
    const all = [...bIds.flat(), ...pIds.flat()];
    ctx.emit(
      `Pass ${String(level)}${path === '' ? '' : ` over partition ${path}`}: ${String(b.length)} build row${b.length === 1 ? '' : 's'} and ${String(p.length)} probe row${p.length === 1 ? '' : 's'} hashed into ${String(fanOut)} partitions and written to ${span(all)} — ${String(all.length)} page${all.length === 1 ? '' : 's'}, each read back once below.`,
      { stage: 'execute', op: 'Join', rowsProduced: 0, table: plan.rightTable },
    );
    bParts.forEach((bPart, i) => {
      const name = path === '' ? String(i) : `${path}.${String(i)}`;
      const pPart = pParts[i]!;
      read(bIds[i]!);
      read(pIds[i]!);
      if (pagesFor(bPart.length, per) > memPages && level < GRACE_MAX_LEVELS) {
        pass(bPart, pPart, level + 1, name);
        return;
      }
      const table = new Map<string, Row[]>();
      for (const row of bPart) {
        const key = equalityKeyOf(buildKey(row)!);
        const existing = table.get(key);
        if (existing) existing.push(row);
        else table.set(key, [row]);
      }
      // A partition no probe row reached is read back all the same, but matches nothing: it is not said.
      if (pPart.length > 0) {
        const fits = pagesFor(bPart.length, per) <= memPages;
        ctx.emit(
          `Partition ${name}: its ${String(bPart.length)} build row${bPart.length === 1 ? '' : 's'} (${span(bIds[i]!)}) ${fits ? 'fit in memory' : `still do not fit after ${String(GRACE_MAX_LEVELS)} passes — their keys hash alike — and are held anyway`} and become a hash table; its ${String(pPart.length)} probe row${pPart.length === 1 ? '' : 's'} (${span(pIds[i]!)}) probe it.`,
          { stage: 'execute', op: 'Join', rowsProduced: 0, table: plan.rightTable },
        );
      }
      for (const row of pPart) {
        for (const match of table.get(equalityKeyOf(probeKey(row)!)) ?? []) {
          if (residualHolds(plan, row, match)) out.push({ row: mergeJoinedRow(plan.leftTable, row, plan.rightTable, match), partition: name });
        }
      }
    });
  };
  pass(build, probe, 1, '');
  return out;
}

/**
 * Index nested-loop join — the fourth algorithm (plan.md §25.4 B4). The
 * nested-loop join's shape (an outer loop over `left`, an inner lookup per
 * row), but the inner lookup is a descent of `right`'s own B+Tree on the join
 * column instead of a rescan of its whole heap: each outer row costs the
 * tree's few levels plus a heap page per matching row, whatever the inner
 * table's size. That is why "a small outer over a big indexed inner" is where
 * this algorithm wins — and why it is the *worst* of the four when the outer is
 * large and the inner is small enough that one scan of it would have done.
 *
 * The inner index may repeat a value (a foreign key: several posts per
 * author), so a probe returns *every* entry for the key — the first entry's
 * heap page is fetched by the lookup itself and each later one as its row is
 * pulled, so a `LIMIT` above the join stops the probing early. A NULL join key
 * is never probed: `= NULL` is never true and an index holds no NULLs.
 * Every candidate is rechecked against the ON equality, so this can never
 * return a row the other three would not.
 */
function indexNestedLoopJoin(plan: Extract<Plan, { op: 'Join' }>, ctx: ExecContext): Operator {
  const joinRight = ctx.joinPartners?.[plan.rightTable];
  if (!joinRight) throw new Error("unreachable: a Join plan implies ExecContext.joinPartners has this Join's rightTable");
  const inner = plan.right;
  if (inner.op !== 'IndexProbe') throw new Error('unreachable: an index nested-loop Join has an IndexProbe as its inner side');
  const tree = joinRight.trees[inner.column];
  if (!tree) throw new Error('unreachable: an index nested-loop Join implies its inner index was built');
  // A probe never visits the inner rows nothing matched, so RIGHT, FULL and CROSS never run here (plan.md §27.5 S4).
  if (plan.joinType === 'right' || plan.joinType === 'full' || plan.joinType === 'cross') {
    throw new Error('unreachable: effectiveJoinAlgorithm runs RIGHT, FULL and CROSS joins by another algorithm');
  }
  const isLeft = plan.joinType === 'left';
  // A semi- or anti-join (plan.md §27.5 S1) probes once per outer row like the inner join, but stops fetching the
  // probe's entries at the first that passes: one is all EXISTS needs.
  const semi = semiKindOf(plan);

  const left = buildOperator(plan.left, ctx);
  const produced = counter(ctx, 'Join', plan.rightTable);
  let leftRow: Row | null = null;
  let pointers: RowPointer[] = [];
  let cursor = 0;
  let probes = 0;
  let matched = 0;
  // LEFT JOIN only (plan.md §25.4 C3): whether the current left row has matched anything yet.
  let matchedThisRow = false;

  return {
    name: 'Join',
    open() {
      left.open();
      leftRow = null;
      pointers = [];
      cursor = 0;
      probes = 0;
      matched = 0;
      matchedThisRow = false;
    },
    next() {
      if (semi) {
        for (;;) {
          const row = left.next();
          if (!row) return null;
          const key = leftJoinValue(row, plan.leftTable, plan.leftColumn);
          let found = false;
          let fetched = 0;
          // A NULL key matches nothing, so there is nothing to probe — EXISTS is FALSE and NOT EXISTS TRUE for it.
          if (key !== null) {
            probes += 1;
            ctx.emit(
              `Join takes a row from ${plan.leftTable} whose ${plan.leftColumn} is ${typeof key === 'string' ? `'${key}'` : String(key)} and probes ${plan.rightTable}'s B+Tree on ${plan.rightColumn} for it (probe ${String(probes)}).`,
              { stage: 'execute', op: 'Join', rowsProduced: matched, table: plan.rightTable },
            );
            const entries = emitIndexLookup(ctx.emit, tree, [key], ctx.pool, inner.column, ctx.locks).pointers;
            for (let at = 0; at < entries.length && !found; at++) {
              const pointer = entries[at]!;
              // The lookup itself fetched the first entry's heap page; each later one is fetched only if it is needed.
              if (at > 0) fetchHeapPage(ctx, pointer);
              fetched = at + 1;
              const rightRow = visibleRowAt(ctx, pointer, 'Join', joinRight.heap);
              if (!rightRow) continue;
              if (compare('=', key, rightRow[plan.rightColumn] ?? null) !== true) continue;
              found = residualHolds(plan, row, rightRow);
            }
            if (found && entries.length > fetched) {
              ctx.emit(
                `Join stops after ${String(fetched)} of the ${String(entries.length)} entries the probe found — one match settles it.`,
                { stage: 'execute', op: 'Join', rowsProduced: matched, table: plan.rightTable },
              );
            }
          }
          if (found !== (semi === 'semi')) continue;
          matched += 1;
          produced(
            found
              ? `Join's probe of ${plan.rightTable} finds a match for a row from ${plan.leftTable} — ${semiVerdict('semi', true)}.`
              : `Join's probe of ${plan.rightTable} finds nothing for a row from ${plan.leftTable} — ${semiVerdict('anti', false)}.`,
          );
          return row;
        }
      }

      for (;;) {
        const pointer = pointers[cursor];
        if (pointer === undefined) {
          // Every candidate the probe found (a NULL key never even probed counts too) has been checked and rejected
          // — LEFT JOIN keeps this left row anyway, before moving on to the next one.
          if (leftRow && isLeft && !matchedThisRow) {
            const unmatched = leftRow;
            leftRow = null;
            produced(`Join's probe of ${plan.rightTable} finds nothing for a row from ${plan.leftTable} — LEFT JOIN keeps it, with ${plan.rightTable}'s columns NULL.`);
            return nullPaddedRow(plan.leftTable, unmatched, plan.rightTable, joinRight.table.columns);
          }

          leftRow = left.next();
          if (!leftRow) return null;
          pointers = [];
          cursor = 0;
          matchedThisRow = false;

          const key = leftJoinValue(leftRow, plan.leftTable, plan.leftColumn);
          if (key === null) continue; // NULL joins nothing, so there is nothing to look up
          probes += 1;
          ctx.emit(
            `Join takes a row from ${plan.leftTable} whose ${plan.leftColumn} is ${typeof key === 'string' ? `'${key}'` : String(key)} and probes ${plan.rightTable}'s B+Tree on ${plan.rightColumn} for it (probe ${String(probes)}).`,
            { stage: 'execute', op: 'Join', rowsProduced: matched, table: plan.rightTable },
          );
          pointers = emitIndexLookup(ctx.emit, tree, [key], ctx.pool, inner.column, ctx.locks).pointers;
          continue;
        }

        const at = cursor;
        cursor += 1;
        // The lookup itself fetched the first match's heap page; each later one is fetched as its row is pulled.
        if (at > 0) fetchHeapPage(ctx, pointer);
        const rightRow = visibleRowAt(ctx, pointer, 'Join', joinRight.heap);
        if (!rightRow) continue;
        if (compare('=', leftJoinValue(leftRow!, plan.leftTable, plan.leftColumn), rightRow[plan.rightColumn] ?? null) !== true) continue;
        if (!residualHolds(plan, leftRow!, rightRow)) continue;

        matchedThisRow = true;
        matched += 1;
        produced(
          `Join pairs a row from ${plan.leftTable} with entry ${String(at + 1)} of ${String(pointers.length)} its probe found in ${plan.rightTable} (${String(matched)} match${matched === 1 ? '' : 'es'} so far).`,
        );
        return mergeJoinedRow(plan.leftTable, leftRow!, plan.rightTable, rightRow);
      }
    },
    close() {
      left.close();
      pointers = [];
    },
  };
}

/**
 * A join key, coerced the exact way `equalityKeyOf` already does for hash
 * join — so a value that hash join and nested-loop's `compare('=', ...)`
 * would call equal (a number and a numeric string, say) sorts to the *same*
 * key here too. Without that, the sort could scatter two "equal" rows apart
 * instead of adjacent, and the merge below would silently miss the match —
 * sort-merge join must never disagree with the other two on which rows
 * match, the same property hash join's own mixed-type test defends.
 */
function joinKeyOf(row: Row, column: string): string | null {
  const value = row[column] ?? null;
  return value === null ? null : equalityKeyOf(value);
}

/**
 * The merge phase, as a generator: `left`/`right` are already fully sorted
 * on their own join key (ascending, NULLs last — `externalMergeSort`'s own
 * rule). NULL never matches, so once either pointer reaches the NULL tail it
 * only ever advances, never matches. A key can repeat on either side (the
 * join column need not be unique), so a matching key advances through the
 * *entire* run on both sides — every left row in the run paired with every
 * right row in it — before either pointer moves past the run, the textbook
 * refinement a plain two-pointer merge misses.
 *
 * `isLeft` (plan.md §25.4 C3): a plain merge only ever needs to look as far as
 * whichever side runs out first — once one is exhausted, nothing further can
 * match. A `LEFT JOIN` cannot stop there: every remaining `left` row, and any
 * `left` row the walk passes with no run of equal keys on `right` at all, must
 * still be yielded — paired with `null` rather than dropped — so the loop
 * keeps going until `left` itself is exhausted, not `right`.
 *
 * `leftTable` (plan.md §25.4 C3 slice b): `left`'s own rows may already carry qualified keys from an earlier `Join`
 * in a chain, so every left-side key read goes through `leftJoinKeyOf` rather than `joinKeyOf` directly — `right` is
 * always a fresh base-table scan, so its own reads are unaffected.
 */
function* sortMergeMatches(
  left: readonly Row[],
  right: readonly Row[],
  leftTable: string,
  leftColumn: string,
  rightColumn: string,
  isLeft: boolean,
  /** RIGHT or FULL (plan.md §27.5 S4): after the merge, every right row no run of equal keys paired, as `[null, row]`. */
  keepRight = false,
  /** Whether a pair whose keys match passes the rest of ON (plan.md §30 E4); a left row no pair of which does is unmatched. */
  test: (leftRow: Row, rightRow: Row) => boolean = () => true,
): Generator<readonly [Row | null, Row | null]> {
  let i = 0;
  let j = 0;
  const paired = new Set<Row>();
  while (i < left.length) {
    const leftKey = leftJoinKeyOf(left[i]!, leftTable, leftColumn);
    if (leftKey === null) {
      if (isLeft) yield [left[i]!, null];
      i += 1;
      continue;
    }

    // Advance past whatever this key can never match: a NULL key, or one sorted strictly behind it.
    while (j < right.length) {
      const aheadKey = joinKeyOf(right[j]!, rightColumn);
      if (aheadKey !== null && aheadKey >= leftKey) break;
      j += 1;
    }
    const rightKey = j < right.length ? joinKeyOf(right[j]!, rightColumn) : null;
    if (rightKey !== leftKey) {
      // Either the right side is exhausted, or its next key is already past this one — nothing here matches.
      if (isLeft) yield [left[i]!, null];
      i += 1;
      continue;
    }

    const runStart = j;
    while (i < left.length && leftJoinKeyOf(left[i]!, leftTable, leftColumn) === leftKey) {
      let found = false;
      for (let k = runStart; k < right.length && joinKeyOf(right[k]!, rightColumn) === leftKey; k++) {
        if (!test(left[i]!, right[k]!)) continue;
        found = true;
        if (keepRight) paired.add(right[k]!);
        yield [left[i]!, right[k]!];
      }
      if (isLeft && !found) yield [left[i]!, null];
      i += 1;
    }
    j = runStart;
    while (j < right.length && joinKeyOf(right[j]!, rightColumn) === leftKey) j += 1;
  }
  if (keepRight) {
    for (const row of right) if (!paired.has(row)) yield [null, row];
  }
}

/**
 * The merge phase of a sort-merge semi- or anti-join (plan.md §27.5 S1), as a generator of the `left` rows that
 * survive: each left row is checked against the run of equal keys on `right` — the same walk `sortMergeMatches`
 * makes — and comes out once if a row in that run passes `test` (semi), or if none does (anti). A NULL left key has
 * no run at all, so an anti-join keeps it and a semi-join drops it.
 */
function* sortMergeSemi(
  left: readonly Row[],
  right: readonly Row[],
  leftTable: string,
  leftColumn: string,
  rightColumn: string,
  kind: 'semi' | 'anti',
  test: (leftRow: Row, rightRow: Row) => boolean,
): Generator<Row> {
  let j = 0;
  for (const row of left) {
    const leftKey = leftJoinKeyOf(row, leftTable, leftColumn);
    let found = false;
    if (leftKey !== null) {
      while (j < right.length) {
        const aheadKey = joinKeyOf(right[j]!, rightColumn);
        if (aheadKey !== null && aheadKey >= leftKey) break;
        j += 1;
      }
      for (let k = j; k < right.length && joinKeyOf(right[k]!, rightColumn) === leftKey && !found; k++) {
        found = test(row, right[k]!);
      }
    }
    if (found === (kind === 'semi')) yield row;
  }
}

/**
 * Sort-merge join — the third algorithm (plan.md §22.2). Sorts both sides on
 * the join key, each its own `externalMergeSort` call (the same driver
 * `Sort` uses, real spill I/O through `ctx.pool`), then merges the two
 * sorted lists in a single pass — the classic trade against the other two:
 * no per-row rescan (nested-loop's cost) and no in-memory table sized to one
 * side (hash join's), at the price of sorting both sides first even when
 * neither would otherwise need to be. Like `Sort`, this cannot produce a row
 * until *both* sides are fully sorted, so a `LIMIT` above it caps only the
 * merge's output — the sorting has already happened by the time any row
 * comes out, the same honest gap `Sort`'s own doc comment names.
 *
 * `left`'s sort scratch starts right after every page id already spoken for; `right`'s starts right after `left`'s
 * own reservation. For a chain of several `JOIN`s (plan.md §25.4 C3 slice b), each sort-merge step's own pair of
 * bases depends on how much scratch space every *earlier* step already claimed — genuinely sequential bookkeeping,
 * not something this operator alone can work out from its own two children — so `runQuery.ts` computes every
 * sort-merge `Join`'s bases up front, in chain order, and hands them back keyed by that `Join`'s own plan-node
 * identity (`ctx.sortMergeBases`); this operator just looks its own up rather than deriving it.
 */
function sortMergeJoin(plan: Extract<Plan, { op: 'Join' }>, ctx: ExecContext): Operator {
  const joinRight = ctx.joinPartners?.[plan.rightTable];
  if (!joinRight) throw new Error("unreachable: a Join plan implies ExecContext.joinPartners has this Join's rightTable");
  const bases = ctx.sortMergeBases?.get(plan);
  if (!bases) throw new Error('unreachable: a sort-merge Join plan implies runQuery.ts reserved its scratch bases');
  const isLeft = plan.joinType === 'left' || plan.joinType === 'full';
  const semi = semiKindOf(plan);
  const keepsRight = plan.joinType === 'right' || plan.joinType === 'full';
  const leftColumns = keepsRight ? leftColumnsOf(plan, ctx) : [];

  const left = buildOperator(plan.left, ctx);
  const right = buildOperator(plan.right, {
    ...ctx,
    table: joinRight.table,
    heap: joinRight.heap,
    trees: joinRight.trees,
  });

  const produced = counter(ctx, 'Join', plan.rightTable);
  let matches: Generator<readonly [Row | null, Row | null]> | null = null;
  // A semi- or anti-join's survivors (plan.md §27.5 S1), in place of `matches`' pairs.
  let survivors: Generator<Row> | null = null;
  let matched = 0;

  return {
    name: 'Join',
    open() {
      left.open();
      right.open();
      matches = null;
      survivors = null;
      matched = 0;
    },
    next() {
      if (!matches) {
        const leftRows: Row[] = [];
        for (;;) {
          const row = left.next();
          if (!row) break;
          leftRows.push(row);
        }
        left.close();

        const rightRows: Row[] = [];
        for (;;) {
          const row = right.next();
          if (!row) break;
          rightRows.push(row);
        }
        right.close();

        const leftSorted = externalMergeSort(
          leftRows,
          (r) => [leftJoinKeyOf(r, plan.leftTable, plan.leftColumn)],
          'asc',
          {
            pool: ctx.pool,
            emit: ctx.emit,
            base: bases.leftBase,
            memPages: ctx.options.bufferFrames,
            rowsPerPage: ctx.options.rowsPerPage,
          },
          plan.leftTable,
          'Join',
          plan.rightTable,
        );
        const rightSorted = externalMergeSort(
          rightRows,
          (r) => [joinKeyOf(r, plan.rightColumn)],
          'asc',
          {
            pool: ctx.pool,
            emit: ctx.emit,
            base: bases.rightBase,
            memPages: ctx.options.bufferFrames,
            rowsPerPage: ctx.options.rowsPerPage,
          },
          plan.rightTable,
          'Join',
          plan.rightTable,
        );

        ctx.emit(
          `Join sorts ${plan.leftTable} and ${plan.rightTable} on the join key, then merges the two sorted lists in one pass.`,
          { stage: 'execute', op: 'Join', rowsProduced: 0, table: plan.rightTable },
        );

        if (semi) {
          survivors = sortMergeSemi(leftSorted, rightSorted, plan.leftTable, plan.leftColumn, plan.rightColumn, semi, (l, r) => residualHolds(plan, l, r));
        }
        matches = sortMergeMatches(leftSorted, rightSorted, plan.leftTable, plan.leftColumn, plan.rightColumn, isLeft, keepsRight, (l, r) => residualHolds(plan, l, r));
      }

      if (survivors) {
        const kept = survivors.next();
        if (kept.done) return null;
        matched += 1;
        produced(
          semi === 'semi'
            ? `Join's merge finds a run of matching keys on ${plan.rightTable} for a row from ${plan.leftTable} — ${semiVerdict('semi', true)}.`
            : `Join's merge finds no run of matching keys on ${plan.rightTable} for a row from ${plan.leftTable} — ${semiVerdict('anti', false)}.`,
        );
        return kept.value;
      }

      const step = matches.next();
      if (step.done) return null;
      const [leftRow, rightRow] = step.value;
      if (leftRow === null) {
        produced(`Join's merge leaves a row of ${plan.rightTable} that no run of keys paired — ${keptRight(plan)}.`);
        return rightPaddedRow(leftColumns, plan.rightTable, rightRow!);
      }
      if (rightRow === null) {
        produced(`Join's merge passes a row from ${plan.leftTable} with no run of matching keys on ${plan.rightTable} — ${plan.joinType === 'full' ? 'FULL' : 'LEFT'} JOIN keeps it, with ${plan.rightTable}'s columns NULL.`);
        return nullPaddedRow(plan.leftTable, leftRow, plan.rightTable, joinRight.table.columns);
      }
      matched += 1;
      produced(
        `Join merges a row from ${plan.leftTable} with one from ${plan.rightTable} — both sides already sorted on the join key (${matched} match${matched === 1 ? '' : 'es'} so far).`,
      );
      return mergeJoinedRow(plan.leftTable, leftRow, plan.rightTable, rightRow);
    },
    close() {
      if (!matches) {
        left.close();
        right.close();
      }
    },
  };
}

/**
 * A set operator over two inputs (plan.md §27.5 S3). `UNION ALL` streams `left`, then `right` — renaming `right`'s
 * columns to the result's, by position. `INTERSECT` and `EXCEPT` first read all of `right` into a hash set of whole
 * rows (`rowKey`: NULLs equal, a number and its numeric string equal, as `DISTINCT` counts them), then stream `left`,
 * passing each distinct row that is in the set (INTERSECT) or not (EXCEPT). Each input runs in its own context — its
 * member's table and pages — looked up in `ctx.members`.
 */
function setOp(plan: Extract<Plan, { op: 'SetOp' }>, ctx: ExecContext): Operator {
  const contextOf = (child: Plan): ExecContext => ctx.members?.get(child) ?? ctx;
  const left = buildOperator(plan.left, contextOf(plan.left));
  const right = buildOperator(plan.right, contextOf(plan.right));
  const produced = counter(ctx, 'SetOp', `SELECT ${String(plan.position)}`);
  const name = plan.kind === 'union' ? 'Union all' : plan.kind === 'intersect' ? 'Intersect' : 'Except';
  const fromLeft = (row: Row): Row => Object.fromEntries(plan.columns.map((c) => [c, row[c] ?? null]));
  const fromRight = (row: Row): Row => Object.fromEntries(plan.columns.map((c, i) => [c, row[plan.rightColumns[i]!] ?? null]));
  let onRight = false;
  let built: Set<string> | null = null;
  let passed = new Set<string>();

  return {
    name: 'SetOp',
    open() {
      left.open();
      onRight = false;
      built = null;
      passed = new Set();
    },
    next() {
      if (plan.kind === 'union') {
        if (!onRight) {
          const row = left.next();
          if (row) {
            produced(`${name} passes on a row from the SELECTs before SELECT ${String(plan.position)}.`);
            return fromLeft(row);
          }
          left.close();
          right.open();
          onRight = true;
        }
        const row = right.next();
        if (!row) return null;
        produced(`${name} passes on a row from SELECT ${String(plan.position)}${plan.rightColumns.some((c, i) => c !== plan.columns[i]) ? ', its columns renamed to the first SELECT’s' : ''}.`);
        return fromRight(row);
      }

      if (!built) {
        const set = new Set<string>();
        right.open();
        for (;;) {
          const row = right.next();
          if (!row) break;
          set.add(rowKey(fromRight(row)));
        }
        right.close();
        built = set;
        ctx.emit(
          `${name} reads every row SELECT ${String(plan.position)} returns into an in-memory hash set (${String(set.size)} distinct), then checks each row before it against the set.`,
          { stage: 'execute', op: 'SetOp', rowsProduced: 0, table: `SELECT ${String(plan.position)}` },
        );
      }
      for (;;) {
        const raw = left.next();
        if (!raw) return null;
        const row = fromLeft(raw);
        const key = rowKey(row);
        if (passed.has(key)) continue;
        const inRight = built.has(key);
        if (inRight !== (plan.kind === 'intersect')) continue;
        passed.add(key);
        produced(
          plan.kind === 'intersect'
            ? `${name} finds this row in SELECT ${String(plan.position)}'s set too — it comes out, once.`
            : `${name} does not find this row in SELECT ${String(plan.position)}'s set — it comes out, once.`,
        );
        return row;
      }
    },
    close() {
      if (!onRight) left.close();
      else right.close();
    },
  };
}

/**
 * A bushy join's inner side, computed once (plan.md §28.5 I4). The first `open` pulls every row of the join beneath it
 * and writes them out, `rowsPerPage` to a page, to the block `runQuery.ts` reserved — through the buffer pool, so the
 * writes take frames and evict as a sort's spill does. Every `open` after that only rewinds: `next` reads the stored
 * pages back in order, each fetched and pinned while its rows are read, so a nested loop rescanning it pays a page read
 * per page (or a hit, while the page stays in the pool) instead of running the join again.
 */
function materialize(plan: Extract<Plan, { op: 'Materialize' }>, ctx: ExecContext): Operator {
  const reserved = ctx.materializeBases?.get(plan);
  if (reserved === undefined) throw new Error('unreachable: runQuery reserves a block for every Materialize in the plan');
  const base: number = reserved;
  const tables = joinTablesOf(plan.child);
  const name = tables.join(' ⋈ ');
  const child = buildOperator(plan.child, sideContext(plan.child, ctx));
  const produced = counter(ctx, 'Materialize', tables[0]);
  const pages: Row[][] = [];
  let stored = 0;
  let filled = false;
  let pageIndex = 0;
  let rowIndex = 0;
  let pinnedFrame: number | null = null;

  function releasePage(): void {
    if (pinnedFrame !== null) {
      ctx.pool.unpin(pinnedFrame);
      pinnedFrame = null;
    }
  }

  function fill(): void {
    let page: Row[] = [];
    const writeOut = () => {
      const pageId = base + pages.length;
      const written = ctx.pool.write(pageId);
      if (!written) throw new PoolExhausted(pageId, ctx.options.bufferFrames);
      ctx.pool.unpin(written.frameId);
      pages.push(page);
      page = [];
    };
    child.open();
    for (let row = child.next(); row; row = child.next()) {
      page.push(row);
      stored += 1;
      if (page.length === ctx.options.rowsPerPage) writeOut();
    }
    child.close();
    if (page.length > 0 || pages.length === 0) writeOut();
    filled = true;
    const last = base + pages.length - 1;
    ctx.emit(
      `Materialize has computed ${name} once: ${String(stored)} row${stored === 1 ? '' : 's'}, written to ${
        pages.length === 1 ? `page ${String(base)}` : `pages ${String(base)}–${String(last)}`
      }. Every pass of the join above reads ${pages.length === 1 ? 'that page' : `those ${String(pages.length)} pages`}, not the join beneath.`,
      { stage: 'execute', op: 'Materialize', rowsProduced: 0, table: tables[0]! },
    );
  }

  return {
    name: 'Materialize',
    open() {
      if (!filled) fill();
      releasePage();
      pageIndex = 0;
      rowIndex = 0;
    },
    next() {
      for (;;) {
        const page = pages[pageIndex];
        if (!page) {
          releasePage();
          return null;
        }
        if (rowIndex === 0) {
          releasePage();
          const pageId = base + pageIndex;
          const fetched = ctx.pool.fetch(pageId);
          if (!fetched) throw new PoolExhausted(pageId, ctx.options.bufferFrames);
          pinnedFrame = fetched.frameId;
        }
        const row = page[rowIndex];
        if (!row) {
          pageIndex += 1;
          rowIndex = 0;
          continue;
        }
        rowIndex += 1;
        produced(`Materialize returns a stored row of ${name} from page ${String(base + pageIndex)}.`);
        return row;
      }
    },
    close() {
      releasePage();
    },
  };
}

/**
 * A correlated subquery used as a value found more than one row for one outer row (plan.md §28.5 Q4) — an error, as an
 * uncorrelated one's is (S6). Caught by `runQuery.ts`, which reports it and stops the query.
 */
export class SubqueryRows extends Error {
  readonly sql: string;
  readonly rows: number;
  readonly outer: string;
  constructor(sql: string, rows: number, outer: string) {
    super(`The subquery returned ${String(rows)} rows for ${outer}`);
    this.sql = sql;
    this.rows = rows;
    this.outer = outer;
  }
}

const sqlText = (v: SqlValue): string => (v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : String(v));

/**
 * A correlated scalar subquery, either way (plan.md §28.5 Q4). Each outer row comes out once, with the subquery's
 * answer for it stored under `plan.key`.
 *
 * - `Apply` opens `inner` — a scan of the subquery's table — again for every outer row and reads it whole: the
 *   subquery run once per row, as written, each time through the one buffer pool.
 * - `GroupJoin` runs `inner` — that scan grouped by the correlation column — once, keeps the groups in memory, and looks
 *   each outer row's group up: a LEFT JOIN onto the grouped table. A row with no group gets the subquery's answer over
 *   no rows (0 for a COUNT), unless `countBug` leaves the NULL a LEFT JOIN pads with.
 */
function subqueryJoin(plan: Extract<Plan, { op: 'Apply' }> | Extract<Plan, { op: 'GroupJoin' }>, ctx: ExecContext): Operator {
  const partner = ctx.joinPartners?.[plan.innerTable];
  if (!partner) throw new Error("unreachable: a subquery's table is one of ExecContext.joinPartners");
  const outer = buildOperator(plan.child, ctx);
  const inner = buildOperator(plan.inner, { ...ctx, table: partner.table, heap: partner.heap, trees: partner.trees });
  const produced = counter(ctx, plan.op, plan.innerTable);
  const what = plan.aggregate ? plan.aggregate.key : plan.column!;
  const none: SqlValue = plan.aggregate?.fn === 'COUNT' ? 0 : null;
  const filtered = plan.inner.op === 'SeqScan' ? plan.inner.filter !== undefined : plan.inner.op === 'HashAggregate' && plan.inner.child.op === 'SeqScan' && plan.inner.child.filter !== undefined;
  let groups: Map<string, SqlValue> | null = null;

  /** The subquery's answer for the outer row whose key is `key`, read off `inner` from scratch, and how it went. */
  function runFor(key: SqlValue, keyText: string): { value: SqlValue; text: string } {
    inner.open();
    const matches: Row[] = [];
    let read = 0;
    for (let r = inner.next(); r; r = inner.next()) {
      read += 1;
      if (compare('=', r[plan.innerColumn] ?? null, key) === true) matches.push(r);
    }
    inner.close();
    if (!plan.aggregate && matches.length > 1) throw new SubqueryRows(plan.sql, matches.length, keyText);
    const value = plan.aggregate ? computeAggregate(plan.aggregate, matches) : (matches[0]?.[plan.column!] ?? null);
    const rows = `${String(read)} row${read === 1 ? '' : 's'} of ${plan.innerTable}${filtered ? ' that pass its own condition' : ''}`;
    return {
      value,
      text: `Apply runs the subquery again for the row with ${keyText}: it reads ${rows}, ${String(matches.length)} of them match${matches.length === 1 ? 'es' : ''}, so ${what} is ${sqlText(value)}.`,
    };
  }

  /** The same answer looked up in the groups `inner` made once — or the answer over no rows, when there is no group. */
  function lookUp(key: SqlValue, keyText: string): { value: SqlValue; text: string } {
    if (groups === null) {
      groups = new Map();
      inner.open();
      for (let r = inner.next(); r; r = inner.next()) {
        const k = r[plan.innerColumn] ?? null;
        if (k !== null) groups.set(equalityKeyOf(k), r[what] ?? null);
      }
      inner.close();
      ctx.emit(
        `GroupJoin has grouped ${plan.innerTable} by ${plan.innerColumn} once: ${String(groups.size)} group${groups.size === 1 ? '' : 's'}, held in memory. Each ${plan.outerTable} row now looks its group up instead of reading ${plan.innerTable} again.`,
        { stage: 'execute', op: 'GroupJoin', rowsProduced: 0, table: plan.innerTable },
      );
    }
    const k = key === null ? null : equalityKeyOf(key);
    if (k !== null && groups.has(k)) {
      const value = groups.get(k) ?? null;
      return { value, text: `GroupJoin finds the group for the row with ${keyText}: ${what} is ${sqlText(value)}.` };
    }
    if (plan.op === 'GroupJoin' && plan.countBug && plan.aggregate?.fn === 'COUNT') {
      return {
        value: null,
        text: `GroupJoin finds no group for the row with ${keyText}, so the LEFT JOIN pads it with NULL — ${what} comes out NULL, where the subquery itself says 0: the COUNT bug.`,
      };
    }
    return {
      value: none,
      text: `GroupJoin finds no group for the row with ${keyText}: no row of ${plan.innerTable} matches it, so ${what} is ${sqlText(none)}${
        plan.aggregate?.fn === 'COUNT' ? ' — the zero a missing group means, filled in where a LEFT JOIN would have put NULL' : ''
      }.`,
    };
  }

  return {
    name: plan.op,
    open() {
      outer.open();
      groups = null;
    },
    next() {
      const row = outer.next();
      if (!row) return null;
      const key = leftJoinValue(row, plan.outerTable, plan.outerColumn);
      const keyText = `${plan.outerTable}.${plan.outerColumn} = ${sqlText(key)}`;
      const { value, text } = plan.op === 'Apply' ? runFor(key, keyText) : lookUp(key, keyText);
      produced(text);
      return { ...row, [plan.key]: value };
    },
    close() {
      outer.close();
    },
  };
}

/** Dispatches a `Join` node to its own algorithm's operator. */
function buildJoinOperator(plan: Extract<Plan, { op: 'Join' }>, ctx: ExecContext): Operator {
  switch (plan.algorithm) {
    case 'hash':
      return hashJoin(plan, ctx);
    case 'sort-merge':
      return sortMergeJoin(plan, ctx);
    case 'nested-loop':
      return join(plan, ctx);
    case 'index-nested-loop':
      return indexNestedLoopJoin(plan, ctx);
  }
}

/** Turns a plan tree into an operator tree of the same shape. */
export function buildOperator(plan: Plan, ctx: ExecContext): Operator {
  switch (plan.op) {
    case 'SeqScan':
      return seqScan(plan, ctx);
    case 'IndexScan':
      return indexScan(plan, ctx);
    case 'IndexOnlyScan':
      return indexOnlyScan(plan, ctx);
    case 'IndexRangeScan':
      return indexRangeScan(plan, ctx);
    case 'IndexProbe':
      // Only ever the inner side of an index nested-loop `Join`, which probes it itself, once per outer row.
      throw new Error('unreachable: an IndexProbe is driven by its Join, never built on its own');
    case 'Join':
      return buildJoinOperator(plan, ctx);
    case 'SetOp':
      return setOp(plan, ctx);
    case 'Filter':
      return filter(plan.predicate, buildOperator(plan.child, ctx), ctx);
    case 'Having':
      return filter(plan.predicate, buildOperator(plan.child, ctx), ctx, 'Having');
    case 'HashAggregate':
      return hashAggregate(plan, buildOperator(plan.child, ctx), ctx);
    case 'SortAggregate':
      return sortAggregate(plan, buildOperator(plan.child, ctx), ctx);
    case 'Sort':
      return sort(plan, buildOperator(plan.child, ctx), ctx);
    case 'Project':
      return project(plan.columns, buildOperator(plan.child, ctx), ctx);
    case 'HashDistinct':
      return hashDistinct(buildOperator(plan.child, ctx), ctx);
    case 'SortDistinct':
      return sortDistinct(plan, buildOperator(plan.child, ctx), ctx);
    case 'Limit':
      return limit(plan.count, plan.offset ?? 0, buildOperator(plan.child, ctx), ctx);
    case 'Materialize':
      return materialize(plan, ctx);
    case 'Apply':
    case 'GroupJoin':
      return subqueryJoin(plan, ctx);
  }
}
