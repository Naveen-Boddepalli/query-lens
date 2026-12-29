/**
 * The engine entry point, and the whole of the engine's public surface.
 *
 *   pure · synchronous · no DOM · no React · fully serializable output
 *
 * Kept worker-ready on purpose (plan.md §5) but deliberately run on the main
 * thread in v0: step-back needs the full event history regardless, so once the
 * UI holds the whole array a worker boundary buys nothing.
 */

import {
  emitAnalyzeParseEvents,
  emitCompoundParseEvents,
  emitDeleteParseEvents,
  emitInsertParseEvents,
  emitParseEvents,
  emitUpdateParseEvents,
  parseStatement,
  sortKeysOf,
  toDisplayTree,
} from './parser/index.ts';
import type { CompoundStatement, InsertStatement, InsertValues, OrderKey, SelectStatement, Statement, TableRef } from './parser/index.ts';
import { analyzeTable, statsToRows } from './stats.ts';
import { runCreateStatistics } from './createStatistics.ts';
import {
  emitCompoundPlanEvents,
  emitDeletePlanEvents,
  emitPlanEvents,
  emitUpdatePlanEvents,
  findIndexNestedLoopJoins,
  findSort,
  findSortAggregate,
  findSortDistinct,
  isReorderableChain,
  joinsIn,
  joinTablesOf,
  materializesIn,
  projectListFor,
  reorderJoinsIfCheaper,
} from './planner/index.ts';
import type { CompoundMember, Plan } from './planner/index.ts';
import { GRACE_MAX_LEVELS, graceFanOut, pagesFor } from './planner/hashMemory.ts';
import type { HashPricing } from './planner/joinOrder.ts';
import { VersionWriter, nextRowOf } from './exec/versions.ts';
import { buildHeap, createBufferPool, PoolExhausted } from './storage/index.ts';
import type { LogRefusal, StatementLog } from './recovery/engineLog.ts';
import type { LoggedRun } from './recovery/engineLogOps.ts';
import { controlKindOf, isolationLevelOf } from './transactionControl.ts';
import { buildIndexes, describeUniqueKey, findIndexSpec, indexNameOf, indexSpecsOf, pageCountFor } from './index/index.ts';
import type { BPlusTree } from './index/index.ts';
import type { Heap } from './storage/index.ts';
import { baseTableOf, insertRowsOf } from './parser/index.ts';
import { execute } from './exec/index.ts';
import { SubqueryRows } from './exec/operators.ts';
import type { ExecContext } from './exec/operators.ts';
import { executeDelete } from './exec/delete.ts';
import { executeInsert } from './exec/insert.ts';
import type { InsertOutcome } from './exec/insert.ts';
import { executeUpdate } from './exec/update.ts';
import { UniqueViolation } from './exec/unique.ts';
import { sortTempPageCount } from './exec/sort.ts';
import { createLockManager } from './locks/index.ts';
import { explainResult } from './explain.ts';
import { resolveStatementSubqueries } from './subquery.ts';
import { existsNodesIn, resolveExists } from './exists.ts';
import { scopedDatabase, storedTable } from './scope.ts';
import { referencedColumns } from './columnRefs.ts';
import { hasCorrelated, resolveCorrelated } from './correlated.ts';
import { hasCorrelatedIn, rewriteCorrelatedIn } from './correlatedIn.ts';
import { hasDerived, resolveDerived } from './derived.ts';
import type { DerivedNote } from './derived.ts';
import { createTracer } from './trace.ts';
import { DEFAULT_ENGINE_OPTIONS } from './types.ts';
import type { Database, EngineOptions, QueryError, Row, RunResult, StepEventBody, Table, VersionedHeap } from './types.ts';

/** The error a rejected `INSERT` or `UPDATE` reports: which key is taken, by which row, and that nothing changed. */
function uniqueError(violation: UniqueViolation, heap: Heap, span: { from: number; to: number }, placed: readonly InsertOutcome[] = []): QueryError {
  // The holder may be a row this very INSERT gave before (plan.md §30 E3).
  const own = placed.find((p) => p.pointer.pageId === violation.holder.pageId && p.pointer.slot === violation.holder.slot);
  const holder = own?.row ?? heap.pages.find((p) => p.pageId === violation.holder.pageId)?.rows[violation.holder.slot];
  return {
    message: `Duplicate key — the UNIQUE index on \`${violation.index}\` already holds ${describeUniqueKey(violation.columns, violation.values)}.`,
    hint: `A UNIQUE index allows one row per key (NULLs excepted: NULL is not equal to NULL).${
      holder ? ` The row that has it: ${JSON.stringify(holder)}${own ? ', given earlier in this INSERT' : ''}.` : ''
    } Use a different value, or change or delete that row first. Nothing was changed.`,
    from: span.from,
    to: span.to,
  };
}

/**
 * A look inside a run that the trace does not give. `afterWrite` receives the indexes a write left behind — the
 * trees `INSERT`/`UPDATE`/`DELETE` just maintained — so a test can check them against the rows (plan.md §25.4 B3):
 * every statement builds its indexes afresh, so nothing later would ever notice one that was maintained wrongly.
 */
export interface RunHooks {
  afterWrite?: (indexes: Record<string, BPlusTree>) => void;
  /**
   * The pages this statement reads, in order — the future the `optimal` policy evicts by. `runQuery` records it
   * itself, by running the statement once first; a caller never needs to pass it.
   */
  rehearsedReferences?: readonly number[];
  /** The most steps the trace keeps (`trace.ts`'s `TRACE_BUDGET` when absent, plan.md §28.5 I1). */
  traceBudget?: number;
  /** Sees every step as it is emitted, kept or not — how the `optimal` rehearsal reads a run it does not keep. */
  observe?: (body: StepEventBody) => void;
  /**
   * A write-ahead log to run a write on (plan.md §28.5 I2): the engine's pool starts with the frames it left, each
   * changed row is logged before it is made, and the result carries the log the write leaves (`RunResult.engineLog`).
   * A `SELECT` ignores it. Off unless a caller attaches one, so no other run's counters move. With one, `BEGIN`,
   * `COMMIT` and `ROLLBACK` run on it too (plan.md §28.5 I3).
   */
  engineLog?: LoggedRun;
}

/** A logged write refused (plan.md §28.5 I2): nothing changed, and the log stays as it was. */
function logRefused(e: LogRefusal, emit: ReturnType<typeof createTracer>['emit'], drain: () => RunResult['events']): RunResult {
  emit(`The write is refused — ${e.message} Nothing was changed.`, { stage: 'result', rows: [] });
  return { events: drain(), rows: [], error: { message: e.message, ...(e.hint === undefined ? {} : { hint: e.hint }) } };
}

/**
 * `ast`, with its `JOIN`s reordered to the cheapest sequence `reorderJoinsIfCheaper` finds, alongside the order it
 * was actually *typed* in (`writtenOrder`) — present only when reordering genuinely changed something, which is
 * also the signal `emitPlanEvents` uses to narrate it. Otherwise `ast` comes back completely unchanged. Tolerant
 * of a table that turns out not to exist: resolving `db.tables` here is a *look*, not the real validation (that
 * happens right after, against whichever `ast` this returns), so a missing name just means "nothing to reorder,"
 * never a different error than the query would have gotten anyway.
 */
function applyCostOrder(
  ast: SelectStatement,
  db: Database,
  rowsPerPage: number,
  estimate: EngineOptions['joinOrderEstimate'],
  hash?: HashPricing,
): { ast: SelectStatement; writtenOrder?: readonly string[] } {
  if (!isReorderableChain(ast)) return { ast };
  const names = [ast.from.name, ...(ast.joins ?? []).map((j) => j.table.name)];
  const tables: Record<string, Table> = {};
  for (const name of names) {
    const t = db.tables[name];
    if (!t) return { ast };
    tables[name] = t;
  }
  const reordered = reorderJoinsIfCheaper(ast, tables, rowsPerPage, estimate, hash);
  return reordered ? { ast: { ...ast, from: reordered.from, joins: reordered.joins }, writtenOrder: names } : { ast };
}

/** "There is no table called X", pointing at the reference that named it — the stored table, not an alias for it. */
function noSuchTable(ref: TableRef, db: Database): QueryError {
  const known = Object.keys(db.tables).filter((name) => db.tables[name]!.source === undefined);
  return {
    message: `There is no table called \`${baseTableOf(ref)}\`.`,
    hint: known.length === 1 ? `The only table is \`${known[0]}\`.` : `Tables: ${known.join(', ')}.`,
    from: ref.span.from,
    to: ref.span.to,
  };
}


/**
 * Every table a SELECT reads besides its `FROM` table, by name — each `JOIN`'s (plan.md §25.4 C3 slice b) and each
 * `EXISTS` subquery's (§27.5 S1), since a correlated one is joined like the rest — or the first that does not exist.
 */
function partnerTablesOf(ast: SelectStatement, db: Database): { ok: true; tables: Record<string, Table> } | { ok: false; error: QueryError } {
  const tables: Record<string, Table> = {};
  const refs = [...(ast.joins ?? []).map((j) => j.table), ...existsNodesIn(ast.where).map((e) => e.subquery.from), ...(ast.applies ?? []).map((a) => a.table)];
  for (const ref of refs) {
    const t = db.tables[ref.name];
    if (!t) return { ok: false, error: noSuchTable(ref, db) };
    tables[ref.name] = t;
  }
  return { ok: true, tables };
}

/** The first column a statement names that its table does not have, as the error to report — or `null`. */
function unknownColumnError(ast: Exclude<Statement, { kind: 'explain' | 'compound' }>, db: Database, table: Table): QueryError | null {
  const unknownColumn = referencedColumns(ast).find((c) => {
    const named = c.table ? db.tables[c.table] : table;
    return !named || !named.columns.includes(c.name);
  });
  if (!unknownColumn) return null;
  const named = (unknownColumn.table ? db.tables[unknownColumn.table] : table)!;
  return {
    // The stored table, which is what lacks the column, whatever the query calls it (plan.md §27.5 S7).
    message: `\`${named.source ?? named.name}\` has no column called \`${unknownColumn.name}\`.`,
    hint: `Columns: ${named.columns.join(', ')}.`,
    from: unknownColumn.span.from,
    to: unknownColumn.span.to,
  };
}

/**
 * Each `sort-merge` Join's own two-block scratch reservation (one per side, since each sorts independently), in chain
 * order from `pageBase`. A join's worst-case left input is the FROM table itself; a later step's is the product of every
 * earlier table's row count, counting an empty table as one row (a LEFT JOIN onto it still passes every left row
 * through, NULL-padded). A semi- or anti-join (plan.md §27.5 S1) passes each left row at most once, so it never grows
 * what comes next. Returns the reservations and the first page id past them.
 */
function reserveSortMergeBases(
  plan: Plan,
  fromRows: number,
  joinTables: Record<string, Table>,
  options: EngineOptions,
  pageBase: number,
): { bases: Map<Plan, { leftBase: number; rightBase: number }>; end: number } {
  const bases = new Map<Plan, { leftBase: number; rightBase: number }>();
  let next = pageBase;
  let worstCaseLeftRows = fromRows;
  for (const j of joinsIn(plan)) {
    const jTable = joinTables[j.rightTable]!;
    if (j.algorithm === 'sort-merge') {
      const leftBase = next;
      next += sortTempPageCount(worstCaseLeftRows, options.rowsPerPage, options.bufferFrames);
      const rightBase = next;
      next += sortTempPageCount(jTable.rows.length, options.rowsPerPage, options.bufferFrames);
      bases.set(j, { leftBase, rightBase });
    }
    if (j.joinType !== 'semi' && j.joinType !== 'anti') worstCaseLeftRows *= Math.max(1, jTable.rows.length);
  }
  return { bases, end: next };
}

/**
 * A bushy plan's materialized inner sides (plan.md §28.5 I4), innermost first, each a block from `pageBase` sized for
 * every row its join could make — the product of its tables' rows, an empty one counted as one — at `rowsPerPage` to a
 * page. `tables` names every table the plan reads, its FROM table included.
 */
function reserveMaterializeBases(plan: Plan, tables: Record<string, Table>, rowsPerPage: number, pageBase: number): { bases: Map<Plan, number>; end: number } {
  const bases = new Map<Plan, number>();
  let next = pageBase;
  for (const m of materializesIn(plan)) {
    bases.set(m, next);
    const most = joinTablesOf(m.child).reduce((product, name) => product * Math.max(1, tables[name]!.rows.length), 1);
    next += Math.max(1, Math.ceil(most / rowsPerPage));
  }
  return { bases, end: next };
}

/**
 * Each hash join that may partition (plan.md §29.5 V4) — a plain inner hash join with a memory budget — gets a block of
 * page ids from `pageBase` for its partitions: every pass, at most `GRACE_MAX_LEVELS`, writes both sides once, each
 * side at most the product of its tables' rows (an empty one counted as one), and each partition may leave a last page
 * part full. Only a range of ids: the pool counts the pages written, not the ones reserved.
 */
function reserveGraceBases(plan: Plan, tables: Record<string, Table>, options: EngineOptions, pageBase: number): { bases: Map<Plan, number>; end: number } {
  const bases = new Map<Plan, number>();
  let next = pageBase;
  const most = (side: Plan) => joinTablesOf(side).reduce((product, name) => product * Math.max(1, tables[name]!.rows.length), 1);
  for (const j of joinsIn(plan)) {
    if (j.algorithm !== 'hash' || j.joinType !== undefined || j.hashMemory === undefined) continue;
    bases.set(j, next);
    const partials = 2 * graceFanOut(j.hashMemory) ** GRACE_MAX_LEVELS;
    next += GRACE_MAX_LEVELS * (pagesFor(most(j.right), options.rowsPerPage) + pagesFor(most(j.left), options.rowsPerPage) + partials);
  }
  return { bases, end: next };
}

/** Forced hash joins with a memory budget (plan.md §29.5 V4): the join-order search prices them, not nested loops. */
const hashPricingOf = (options: EngineOptions): HashPricing | undefined =>
  options.joinStrategy === 'hash' && options.hashJoinMemory === 'pool' ? { memPages: options.bufferFrames, rowsPerPage: options.rowsPerPage } : undefined;

/** Whether a join's inner side is itself a join — materialized under nested loops, built under hash joins. */
const isBushy = (plan: Plan): boolean => joinsIn(plan).some((j) => j.right.op === 'Join' || j.right.op === 'Materialize');

/** The most rows a SELECT's own sorts can meet: its table's, times every joined table's (an empty one counted as one). */
function worstCaseRowsOf(ast: SelectStatement, table: Table, joinTables: Record<string, Table>): number {
  return (ast.joins ?? []).reduce((product, j) => product * Math.max(1, joinTables[j.table.name]!.rows.length), table.rows.length);
}

/** A hash join's build-side budget in pages (plan.md §29.5 V4): the pool's frames, when the option asks for one. */
const hashMemoryOf = (options: EngineOptions): number | undefined => (options.hashJoinMemory === 'pool' ? options.bufferFrames : undefined);

/** A disk read is a miss, or a page read ahead of the request (plan.md §25.4 F7) — both cost the same I/O. */
function diskReads(pool: { stats: { misses: number; prefetches: number } }): number {
  return pool.stats.misses + pool.stats.prefetches;
}

export function runQuery(
  sql: string,
  db: Database,
  options: EngineOptions = DEFAULT_ENGINE_OPTIONS,
  hooks: RunHooks = {},
): RunResult {
  // Bélády's optimal policy (plan.md §26 Feature 2) evicts the page whose next use is farthest away, so it needs the
  // future. A query's page reads are decided by its plan, not by the pool — the same query reads the same pages in
  // the same order under any policy — so run it once (as FIFO) to record them, then run it for real with that record
  // as the future. Without it `optimal` would quietly act as FIFO while its narration claimed otherwise. Nothing here
  // changes `db` (a write's new rows are returned, not stored), so the rehearsal leaves nothing behind.
  if (options.policy === 'optimal' && hooks.rehearsedReferences === undefined) {
    // Its page reads are watched as they happen rather than read back from its trace, which keeps nothing: a trace
    // past its ceiling (plan.md §28.5 I1) would no longer hold them all.
    const references: number[] = [];
    runQuery(sql, db, { ...options, policy: 'fifo' }, {
      traceBudget: 0,
      observe: (e) => {
        if (e.stage === 'buffer' && (e.action === 'hit' || e.action === 'miss')) references.push(e.pageId);
      },
      // A logged write reads its pages again to change them, so its rehearsal runs logged too, on a copy.
      ...(hooks.engineLog ? { engineLog: hooks.engineLog } : {}),
    });
    return runQuery(sql, db, options, { ...hooks, rehearsedReferences: references });
  }

  const { emit, drain } = createTracer({
    ...(hooks.traceBudget === undefined ? {} : { budget: hooks.traceBudget }),
    ...(hooks.observe ? { observe: hooks.observe } : {}),
  });
  const poolFor = (pageCount: number) =>
    createBufferPool(pageCount, options, emit, hooks.rehearsedReferences, 'query');

  // `BEGIN`, `COMMIT` and `ROLLBACK` (plan.md §25.4 D1) run on the write-ahead log, when there is one (§28.5 I3): it is
  // what keeps a transaction's changes and undoes them. Without one, say where they do run.
  const control = controlKindOf(sql);
  if (control !== null) {
    if (control !== 'malformed' && isolationLevelOf(sql) === null && hooks.engineLog) {
      const done = hooks.engineLog.kit.control(control, hooks.engineLog.log, options, emit);
      if (done.error) return { events: drain(), rows: [], error: done.error };
      emit(done.label, { stage: 'result', rows: [] });
      return {
        events: drain(),
        rows: [],
        engineLog: done.log,
        transaction: { kind: control, txn: done.txn, ...(done.database ? { database: done.database } : {}) },
      };
    }
    return {
      events: drain(),
      rows: [],
      error: {
        message:
          control === 'malformed'
            ? 'This engine runs `BEGIN`, `COMMIT` and `ROLLBACK` alone: no savepoints, no `END`.'
            : isolationLevelOf(sql) !== null
              ? 'An isolation level is chosen in the Playground’s Two sessions dialog, not typed: one session has no other transaction to isolate it from.'
              : '`BEGIN`, `COMMIT` and `ROLLBACK` run on the write-ahead log, and none is on for this database.',
        hint: 'Turn the log on (or start it again) in the Playground’s Durability dialog. Two sessions sharing a table are in its Two sessions dialog and in Transaction schedules (/tools/schedule).',
      },
    };
  }

  // VACUUM (plan.md §29.5 N2) has versions to take away only where there are versions: the Two sessions dialog.
  if (/^\s*VACUUM\b/i.test(sql)) {
    return {
      events: drain(),
      rows: [],
      error: {
        message: '`VACUUM` runs in the Playground’s Two sessions dialog, kept as Versions: one session overwrites its rows in place and leaves no old version to take away.',
        hint: 'Open Two sessions, choose Kept as: Versions, and run VACUUM in either box.',
      },
    };
  }

  const parsed = parseStatement(sql);
  if (!parsed.ok) {
    return { events: drain(), rows: [], error: parsed.error };
  }
  const parsedAst = parsed.ast;
  // EXPLAIN [ANALYZE] SELECT (plan.md §25.4 B6): the inner query, run and then reported as a plan.
  if (parsedAst.kind === 'explain') {
    return explainResult(sql, parsedAst, (inner) => runQuery(inner, db, options, hooks));
  }
  // UNION / INTERSECT / EXCEPT (plan.md §27.5 S3): several SELECTs, each run as one, combined above them.
  if (parsedAst.kind === 'compound') {
    const derived = parsedAst.members.flatMap((m) => [m.from, ...(m.joins ?? []).map((j) => j.table)]).find((r) => r.derived);
    if (derived) {
      return {
        events: drain(),
        rows: [],
        error: {
          message: 'A subquery in FROM is not supported in a UNION, INTERSECT or EXCEPT yet.',
          hint: 'Run each SELECT on its own, or name a stored table in each.',
          from: derived.span.from,
          to: derived.span.to,
        },
      };
    }
    return runCompound(sql, parsedAst, db, options, { emit, drain, poolFor });
  }
  // CREATE STATISTICS (plan.md §28.5 Q1): a definition handed back to the caller, nothing to plan or run.
  if (parsedAst.kind === 'createStatistics') return runCreateStatistics(parsedAst, db, emit, drain);
  // Subqueries in FROM and WITH queries (plan.md §28.5 Q3), before anything else reads the query: each is merged into
  // it, or run first into a table of its own, which `db` holds from here on — for this query and its subqueries.
  let derivedNotes: DerivedNote[] = [];
  let unnested = parsedAst;
  if (parsedAst.kind === 'select' && hasDerived(parsedAst)) {
    const resolved = resolveDerived(parsedAst, sql, db, (s, d) => runQuery(s, d, options));
    if (!resolved.ok) return { events: drain(), rows: [], error: resolved.error };
    db = resolved.db;
    derivedNotes = resolved.notes;
    unnested = resolved.ast;
  }
  // Correlated scalar subqueries (plan.md §28.5 Q4): each becomes a clause the plan answers per row — before the tables
  // are looked up, since each reads a table of its own.
  if (unnested.kind === 'select' && hasCorrelated(unnested)) {
    const correlated = resolveCorrelated(unnested);
    if (!correlated.ok) return { events: drain(), rows: [], error: correlated.error };
    unnested = correlated.value;
  }
  // A correlated `[NOT] IN (subquery)` (plan.md §29.5 V1) becomes the `[NOT] EXISTS` it means — a semi- or anti-join,
  // resolved with the others below.
  if (unnested.kind === 'select' && hasCorrelatedIn(unnested)) {
    const rewritten = rewriteCorrelatedIn(unnested, db);
    if (!rewritten.ok) return { events: drain(), rows: [], error: rewritten.error };
    unnested = rewritten.value;
  }
  // A SELECT's aliases (plan.md §27.5 S7) name copies of their tables in `scoped`; the real `db` stays for subqueries
  // and for laying out pages.
  const scoped = unnested.kind === 'select' ? scopedDatabase(unnested, db) : db;
  // A chain of 2+ plain inner JOINs may cost less in a different order (plan.md §25.4 C5 slice 3) — resolved here,
  // before any table is looked up for real, so every later step (table/column validation, the heap, the plan
  // itself) already sees whichever order will actually run. Left exactly as written when it is not eligible (a
  // LEFT JOIN anywhere, fewer than two JOINs), already optimal, or names a table that turns out not to exist —
  // the ordinary "no table called X" error just below is exactly as useful either way. `writtenJoinOrder` is only
  // ever set alongside a real change, and is threaded through to `emitPlanEvents` so the trace can say so.
  const { ast, writtenOrder: writtenJoinOrder } =
    unnested.kind === 'select'
      ? applyCostOrder(unnested, scoped, options.rowsPerPage, options.joinOrderEstimate, hashPricingOf(options))
      : { ast: unnested, writtenOrder: undefined };
  const tableRef = ast.kind === 'insert' ? ast.into : ast.kind === 'update' || ast.kind === 'analyze' ? ast.table : ast.from;

  const table = scoped.tables[tableRef.name];
  if (!table) return { events: drain(), rows: [], error: noSuchTable(tableRef, db) };

  // ANALYZE (plan.md §25.4 C1): a real scan, nothing to plan or optimize, and no join/column checks below apply.
  if (ast.kind === 'analyze') {
    emitAnalyzeParseEvents(emit, ast);
    const stats = analyzeTable(table, ast.buckets);
    const rows = statsToRows(stats);
    emit(
      `ANALYZE scanned all ${String(table.rows.length)} row${table.rows.length === 1 ? '' : 's'} of \`${table.name}\` and built statistics for ${String(table.columns.length)} column${table.columns.length === 1 ? '' : 's'}${
        ast.buckets === undefined ? '' : `, each histogram in up to ${String(ast.buckets)} bucket${ast.buckets === 1 ? '' : 's'}`
      }. The next query against \`${table.name}\` reads these instead of scanning the live rows to estimate a plan.`,
      { stage: 'result', rows },
    );
    return { events: drain(), rows, analyze: { table: table.name, stats } };
  }

  // Every JOIN's own table (plan.md §25.4 C3 slice b: 0 or more, left-deep) — resolved here, alongside the
  // FROM/INTO table above, so all of them go through the same "no table called X" shape. So is every EXISTS
  // subquery's table (plan.md §27.5 S1): a correlated one is joined like the rest.
  const joins = ast.kind === 'select' ? (ast.joins ?? []) : [];
  const partners = ast.kind === 'select' ? partnerTablesOf(ast, scoped) : { ok: true as const, tables: {} };
  if (!partners.ok) return { events: drain(), rows: [], error: partners.error };
  const joinTables: Record<string, Table> = partners.tables;

  const unknownColumn = unknownColumnError(ast, scoped, table);
  if (unknownColumn) return { events: drain(), rows: [], error: unknownColumn };

  const given = ast.kind === 'insert' ? insertRowsOf(ast) : [];
  const misfit = ast.kind === 'insert' && !ast.columns ? given.find((row) => row.items.length !== table.columns.length) : undefined;
  if (misfit) {
    return {
      events: drain(),
      rows: [],
      error: {
        message: `\`${table.name}\` has ${table.columns.length} column${
          table.columns.length === 1 ? '' : 's'
        }, but ${given.length === 1 ? 'this INSERT' : `row ${String(given.indexOf(misfit) + 1)} of this INSERT`} gives ${misfit.items.length} value${misfit.items.length === 1 ? '' : 's'}.`,
        hint: `Columns: ${table.columns.join(', ')}. Name the columns you're setting if you don't want to supply all of them, e.g. INSERT INTO ${table.name} (${table.columns[0]}) VALUES (...).`,
        from: misfit.span.from,
        to: misfit.span.to,
      },
    };
  }

  // A logged write (plan.md §28.5 I2) reads the log's own heap, whose rows keep their slots, on the pool the log kept.
  let logged: StatementLog | undefined;
  if (hooks.engineLog && (ast.kind === 'insert' || ast.kind === 'update' || ast.kind === 'delete')) {
    try {
      logged = new hooks.engineLog.kit.StatementLog(hooks.engineLog.log, storedTable(table, db), emit, options, Math.max(1, given.length));
    } catch (e) {
      if (hooks.engineLog.kit.isRefusal(e)) return logRefused(e, emit, drain);
      throw e;
    }
  }
  // Laid out as the stored table: an alias reads that table's own pages (plan.md §27.5 S7).
  const heap = logged ? logged.heap() : buildHeap(storedTable(table, db), options.rowsPerPage, 0, db.snapshot);
  // A write to a table kept as versions (plan.md §29.5 N2) adds and stamps versions. When the heap runs out it grows
  // onto new pages right after its last one — as many as the table's rows could need — so a new page keeps the number
  // the next statement's heap gives it, and this statement's index pages start past them.
  const versionedWrite = !logged && heap.snapshot !== undefined && (ast.kind === 'insert' || ast.kind === 'update' || ast.kind === 'delete');
  const newPages = versionedWrite
    ? Math.ceil(table.rows.length / options.rowsPerPage) + Math.ceil(Math.max(1, given.length) / options.rowsPerPage)
    : ast.kind === 'insert' && !logged
      ? Math.max(0, Math.ceil((given.length - (options.rowsPerPage - heap.pages.at(-1)!.rows.length)) / options.rowsPerPage)) // the same for an INSERT its last page has no room for
      : 0;
  const heapRoom = heap.pages.length + newPages;
  // With the log on, a write runs on the trees the log kept from the last one (plan.md §29.5 K1).
  const trees = logged
    ? logged.indexes(heap, options.indexBuild)
    : buildIndexes(heap, indexSpecsOf(table), undefined, heapRoom, options.indexBuild, table.clusteredKey);
  const locks = createLockManager(emit);
  const writer = versionedWrite
    ? new VersionWriter(heap, heap.snapshot!, options.rowsPerPage, nextRowOf(storedTable(table, db).versions ?? []))
    : undefined;
  const vers = writer ? { versions: writer } : {};
  /** What a versioned write leaves: the rows its transaction now sees, and the whole heap. */
  const versionedRows = (fallback: Row[]): { rows: Row[]; versioned?: VersionedHeap } => {
    if (!writer) return { rows: fallback };
    const versioned = writer.result(heap.snapshot!);
    return { rows: versioned.rows, versioned };
  };
  /** A write's pool: on a logged write, the log's own, warm, over every heap page the log has and this table's index. */
  const writePool = (pageCount: number) => {
    if (!logged) return poolFor(Math.max(pageCount, heapRoom));
    const count = Math.max(logged.firstIndexPage(), ...Object.values(trees).map((t) => t.nextPageId));
    const pool = createBufferPool(count, options, emit, hooks.rehearsedReferences, 'query', logged.machine.attachment());
    logged.bind(pool);
    return pool;
  };
  const log = logged ? { log: logged } : {};
  /** The log a successful logged write leaves, and what its result step says of it. */
  const leave = (kind: 'insert' | 'update' | 'delete', rows: Row[]) =>
    logged && hooks.engineLog ? { note: hooks.engineLog.kit.loggedNote(logged), engineLog: logged.finish(sql, kind, rows) } : { note: '', engineLog: undefined };

  if (ast.kind === 'insert') {
    emitInsertParseEvents(emit, ast);
    const pool = writePool(pageCountFor(heap, trees));
    const placed: InsertOutcome[] = [];
    try {
      for (const [i, values] of given.entries()) {
        // The Insert operator's row count runs over the whole statement, not one row of it.
        const counted: typeof emit = (label, body, extra) => emit(label, body.stage === 'execute' && body.op === 'Insert' ? { ...body, rowsProduced: body.rowsProduced + i } : body, extra);
        if (given.length > 1) counted(`Row ${String(i + 1)} of ${String(given.length)}:${i === 0 ? ' each row is checked, written and indexed before the next.' : ' the same steps again.'}`, { stage: 'execute', op: 'Insert', rowsProduced: 0 });
        placed.push(executeInsert(buildInsertRow(ast, values, table), { emit: counted, pool, locks, heap, trees, table, options, ...log, ...vers }));
      }
    } catch (e) {
      if (hooks.engineLog?.kit.isRefusal(e)) return logRefused(e, emit, drain);
      if (e instanceof UniqueViolation) {
        const error = uniqueError(e, heap, given[placed.length]!.span, placed);
        emit(`INSERT is rejected — ${error.message} ${placed.length === 0 ? '' : `All its rows go in or none do, so the ${placed.length === 1 ? 'one before it is' : `${String(placed.length)} before it are`} dropped too. `}Nothing was changed.`, { stage: 'result', rows: [] });
        return { events: drain(), rows: [], error };
      }
      throw e;
    }
    hooks.afterWrite?.(trees);
    const inserted = placed.map((p) => p.row);
    // A logged insert may take a slot the free-space map gave it before the last row (plan.md §29.5 K3): the table's
    // rows are in slot order, as a scan reads them.
    const { rows, versioned } = versionedRows(logged ? logged.inSlotOrder([...table.rows, ...inserted]) : [...table.rows, ...inserted]);
    const left = leave('insert', rows);

    emit(
      `${String(inserted.length)} row${inserted.length === 1 ? '' : 's'} inserted, from ${diskReads(pool)} disk read${diskReads(pool) === 1 ? '' : 's'} and ${
        pool.stats.writes
      } write${pool.stats.writes === 1 ? '' : 's'}. ${table.name} now has ${rows.length} row${
        rows.length === 1 ? '' : 's'
      }.${left.note}`,
      { stage: 'result', rows: inserted },
    );

    return {
      events: drain(),
      rows: inserted,
      write: { kind: 'insert', table: table.name, insertedCount: inserted.length, rows },
      ...(versioned ? { versioned } : {}),
      ...(left.engineLog ? { engineLog: left.engineLog } : {}),
    };
  }

  if (ast.kind === 'delete') {
    emitDeleteParseEvents(emit, ast);
    // Any `IN (subquery)` (plan.md §25.4 C3 slice c) runs exactly once here, before planning — the parse-stage
    // narration above already showed the query exactly as written.
    const resolved = resolveStatementSubqueries(ast, sql, (s) => runQuery(s, db, options));
    if (!resolved.ok) return { events: drain(), rows: [], error: resolved.error };
    const deleteAst = resolved.value;
    const plan = emitDeletePlanEvents(emit, deleteAst, table, options.rowsPerPage);
    const pool = writePool(pageCountFor(heap, trees));

    let deleted: Row[];
    try {
      deleted = executeDelete(plan, { emit, pool, locks, heap, trees, table, options, ...log, ...vers }).deleted;
    } catch (e) {
      if (hooks.engineLog?.kit.isRefusal(e)) return logRefused(e, emit, drain);
      throw e;
    }
    hooks.afterWrite?.(trees);
    const removed = new Set(deleted);
    const { rows, versioned } = versionedRows(table.rows.filter((r) => !removed.has(r)));
    const left = leave('delete', rows);

    emit(
      `${deleted.length} row${deleted.length === 1 ? '' : 's'} deleted, from ${diskReads(pool)} disk read${
        diskReads(pool) === 1 ? '' : 's'
      } and ${pool.stats.evictions} eviction${pool.stats.evictions === 1 ? '' : 's'}. ${table.name} now has ${
        rows.length
      } row${rows.length === 1 ? '' : 's'}.${left.note}`,
      { stage: 'result', rows: deleted },
    );

    return {
      events: drain(),
      rows: deleted,
      write: { kind: 'delete', table: table.name, deletedCount: deleted.length, rows },
      ...(versioned ? { versioned } : {}),
      ...(left.engineLog ? { engineLog: left.engineLog } : {}),
    };
  }

  if (ast.kind === 'update') {
    emitUpdateParseEvents(emit, ast);
    // Any `IN (subquery)` — in the WHERE clause or a SET value (plan.md §25.4 C3 slice c) — runs exactly once here,
    // before planning; the parse-stage narration above already showed the query exactly as written.
    const resolved = resolveStatementSubqueries(ast, sql, (s) => runQuery(s, db, options));
    if (!resolved.ok) return { events: drain(), rows: [], error: resolved.error };
    const updateAst = resolved.value;
    const plan = emitUpdatePlanEvents(emit, updateAst, table, options.rowsPerPage);
    const pool = writePool(pageCountFor(heap, trees));

    let changed: ReturnType<typeof executeUpdate>;
    try {
      changed = executeUpdate(plan, updateAst.set.assignments, { emit, pool, locks, heap, trees, table, options, ...log, ...vers });
    } catch (e) {
      if (hooks.engineLog?.kit.isRefusal(e)) return logRefused(e, emit, drain);
      if (e instanceof UniqueViolation) {
        const error = uniqueError(e, heap, ast.set.span);
        emit(`UPDATE is rejected — ${error.message} Nothing was changed.`, { stage: 'result', rows: [] });
        return { events: drain(), rows: [], error };
      }
      throw e;
    }
    const { before, after } = changed;
    hooks.afterWrite?.(trees);
    const replacements = new Map(before.map((row, i) => [row, after[i]!]));
    const { rows, versioned } = versionedRows(table.rows.map((r) => replacements.get(r) ?? r));
    const left = leave('update', rows);

    emit(
      `${after.length} row${after.length === 1 ? '' : 's'} updated, from ${diskReads(pool)} disk read${
        diskReads(pool) === 1 ? '' : 's'
      } and ${pool.stats.evictions} eviction${pool.stats.evictions === 1 ? '' : 's'}.${left.note}`,
      { stage: 'result', rows: after },
    );

    return {
      events: drain(),
      rows: after,
      write: { kind: 'update', table: table.name, updatedCount: after.length, rows },
      ...(versioned ? { versioned } : {}),
      ...(left.engineLog ? { engineLog: left.engineLog } : {}),
    };
  }

  // Always the query exactly as typed — `ast` may already be the cost-reordered version by this point (plan.md
  // §25.4 C5 slice 3), but the parse stage narrates source text, never a planning decision; `parsedAst` never was.
  emitParseEvents(emit, parsedAst.kind === 'select' ? parsedAst : ast);
  // What became of each subquery in FROM and WITH query (plan.md §28.5 Q3), said before the plan they shaped.
  if (parsedAst.kind === 'select') {
    for (const note of derivedNotes) emit(note.text, { stage: 'parse', ast: toDisplayTree(parsedAst), span: note.span });
  }
  // Any `IN (subquery)` — in WHERE, HAVING or a computed column (plan.md §25.4 C3 slice c) — runs exactly once
  // here, before planning; the parse-stage narration above already showed the query exactly as written.
  const resolvedSubqueries = resolveStatementSubqueries(ast, sql, (s) => runQuery(s, db, options));
  if (!resolvedSubqueries.ok) return { events: drain(), rows: [], error: resolvedSubqueries.error };
  // Then every EXISTS (plan.md §27.5 S1): a correlated one leaves WHERE to become a semi- or anti-join, an
  // uncorrelated one runs once here, like an IN subquery.
  const resolvedExists = resolveExists(resolvedSubqueries.value, (s) => runQuery(s, db, options));
  if (!resolvedExists.ok) return { events: drain(), rows: [], error: resolvedExists.error };
  const selectAst = resolvedExists.value;
  const semiTables = (selectAst.semiJoins ?? []).map((sj) => sj.table.name);
  const plan = emitPlanEvents(
    emit,
    selectAst,
    table,
    options.rowsPerPage,
    options.aggregateStrategy ?? 'hash',
    joinTables,
    options.joinStrategy,
    writtenJoinOrder,
    options.joinOrderEstimate,
    options.bushyJoins ?? true,
    options.subqueryStrategy,
    hashMemoryOf(options),
  );

  // Every joined table gets its own heap, its pages numbered right after whatever came before it — so all of them
  // compete for the same buffer frames, the same way a Sort's spill pages do (plan.md §25.4 C3 slice b generalizes
  // this from one join partner to a whole left-deep chain). Nested-loop, hash and sort-merge never consult any
  // side's own index, so there is no B+Tree to build for a join partner unless that particular step runs
  // index-nested-loop (plan.md §25.4 B4) — each one that does gets its one needed index built next, past every
  // heap and every earlier probe index, so nothing collides.
  const joinHeaps: Record<string, Heap> = {};
  let pageBase = pageCountFor(heap, trees);
  // The partners every Join reads: each JOIN's table, then each semi-joined subquery table (plan.md §27.5 S1). Each
  // stored table is laid out once: a self-join's second name (plan.md §27.5 S7) reads the first one's very pages, so
  // its second scan can find them already in the pool.
  // And each correlated scalar subquery's table (plan.md §28.5 Q4), which its Apply or GroupJoin reads.
  const partnerNames = [...new Set([...joins.map((j) => j.table.name), ...semiTables, ...(selectAst.applies ?? []).map((a) => a.table.name)])];
  const heapsByStore = new Map<string, Heap>([[storedTable(table, db).name, heap]]);
  for (const name of partnerNames) {
    const store = storedTable(joinTables[name]!, db);
    let jHeap = heapsByStore.get(store.name);
    if (!jHeap) {
      jHeap = buildHeap(store, options.rowsPerPage, pageBase, db.snapshot);
      heapsByStore.set(store.name, jHeap);
      pageBase += jHeap.pages.length;
    }
    joinHeaps[name] = jHeap;
  }
  const joinTrees: Record<string, Record<string, BPlusTree>> = {};
  // Indexes too, once per stored table: the FROM table's are all built already, so probing its other name builds none.
  const treesByStore = new Map<string, Record<string, BPlusTree>>([[storedTable(table, db).name, trees]]);
  for (const ij of findIndexNestedLoopJoins(plan)) {
    if (ij.right.op !== 'IndexProbe') continue; // unreachable: an index-nested-loop Join's own inner side is always a probe
    const jTable = joinTables[ij.rightTable]!;
    const probeIndex = findIndexSpec(jTable, ij.right.column);
    if (!probeIndex) continue; // unreachable: effectiveJoinAlgorithm already confirmed this index exists
    const store = storedTable(jTable, db).name;
    const built = treesByStore.get(store);
    if (built?.[indexNameOf(probeIndex.columns)]) {
      joinTrees[ij.rightTable] = built;
      continue;
    }
    const jTrees = buildIndexes(joinHeaps[ij.rightTable]!, [probeIndex], undefined, pageBase, options.indexBuild, jTable.clusteredKey);
    joinTrees[ij.rightTable] = jTrees;
    treesByStore.set(store, { ...built, ...jTrees });
    pageBase = pageCountFor(joinHeaps[ij.rightTable]!, jTrees);
  }

  // Every `sort-merge` Join in the chain needs its own two-block reservation — one per side, since each sorts
  // independently — placed in chain order (the innermost join's scratch first, mirroring the order joins actually
  // execute in) right after every table's heap and any probe index. A single join's worst-case left input is just
  // the FROM table itself (`table.rows.length`, unchanged from before chains existed); a later step's worst case is
  // the product of every earlier table's row count, since no join can ever produce more rows than that — counting an
  // empty table as one row, because a LEFT JOIN onto it still passes every left row through, NULL-padded.
  // The FROM table too: a bushy plan (plan.md §28.5 I4) may join it on an inner side.
  const reserved = reserveSortMergeBases(plan, table.rows.length, { ...joinTables, [table.name]: table }, options, pageBase);
  const sortMergeBases = reserved.bases;
  pageBase = reserved.end;

  // A bushy plan's materialized inner sides (plan.md §28.5 I4), each with a block of its own.
  const materialized = reserveMaterializeBases(plan, { ...joinTables, [table.name]: table }, options.rowsPerPage, pageBase);
  const materializeBases = materialized.bases;
  pageBase = materialized.end;
  // Hash joins with a memory budget (plan.md §29.5 V4), each with a block for the partitions it may write.
  const graced = reserveGraceBases(plan, { ...joinTables, [table.name]: table }, options, pageBase);
  const graceBases = graced.bases;
  pageBase = graced.end;

  // Every other sort the plan runs gets its own block of scratch page ids after those, in the order the sorts run —
  // a SortAggregate's own sort, then ORDER BY's Sort above it (plan.md §26 Feature 1), then a sort-based DISTINCT
  // above the projection (plan.md §25.4 B2) — so no two sorts ever share a page id. Each is sized for the most rows
  // that can reach it: the whole table (a WHERE clause can only shrink it), or after a JOIN every joined table's
  // product (an empty one counted as one row, for a LEFT JOIN's padding). Not capped: a block is only a range of ids,
  // and the pool does not count a read or write past its last page — a cap once let a big join's sort spill there
  // unseen. With one sort and no join this is exactly the block each sort always had, after the heap and indexes.
  const worstCaseRows = worstCaseRowsOf(selectAst, table, joinTables);
  const spillFor = (present: boolean) =>
    present ? sortTempPageCount(worstCaseRows, options.rowsPerPage, options.bufferFrames) : 0;
  const aggregateSortBase = pageBase;
  const sortBase = aggregateSortBase + spillFor(findSortAggregate(plan) !== null);
  const distinctBase = sortBase + spillFor(findSort(plan) !== null);
  const pool = poolFor(distinctBase + spillFor(findSortDistinct(plan) !== null));

  return whilePoolLasts({ emit, drain }, options, () => execute(plan, {
    emit,
    pool,
    locks,
    heap,
    trees,
    table,
    options,
    aggregateSortBase,
    sortBase,
    distinctBase,
    ...(partnerNames.length > 0
      ? {
          joinPartners: Object.fromEntries<{ table: Table; heap: Heap; trees: Record<string, BPlusTree> }>([
            ...partnerNames.map((name) => [
              name,
              { table: joinTables[name]!, heap: joinHeaps[name]!, trees: joinTrees[name] ?? {} },
            ] as const),
            // A bushy plan may read the FROM table on an inner side (plan.md §28.5 I4), where a join finds it here.
            ...(isBushy(plan) ? [[table.name, { table, heap, trees }] as const] : []),
          ]),
        }
      : {}),
    ...(sortMergeBases.size > 0 ? { sortMergeBases } : {}),
    ...(materializeBases.size > 0 ? { materializeBases } : {}),
    ...(graceBases.size > 0 ? { graceBases } : {}),
  }));
}

/**
 * `run`'s rows — or, when a scan found every frame pinned (`PoolExhausted`, plan.md §27.5 S7), the error a real engine
 * stops with, said in the trace and returned, instead of the rows a scan that quietly stopped would have left.
 */
function whilePoolLasts(
  tracer: { emit: ReturnType<typeof createTracer>['emit']; drain: () => RunResult['events'] },
  options: EngineOptions,
  run: () => Row[],
): RunResult {
  try {
    const rows = run();
    return { events: tracer.drain(), rows };
  } catch (e) {
    // A correlated subquery that found two rows for one outer row (plan.md §28.5 Q4): an error, as S6's is.
    if (e instanceof SubqueryRows) {
      const error: QueryError = {
        message: `The subquery \`(${e.sql})\` returned ${String(e.rows)} rows for the row with ${e.outer}, but a subquery used as a value must return at most one.`,
        hint: 'Make it return one row for each outer row: an aggregate such as MAX(…), or a WHERE that matches at most one. (PostgreSQL stops the same way; SQLite would quietly use the first row.)',
      };
      tracer.emit(`The query stops: ${error.message}`, { stage: 'result', rows: [] });
      return { events: tracer.drain(), rows: [], error };
    }
    if (!(e instanceof PoolExhausted)) throw e;
    const error: QueryError = {
      message: `Every one of the buffer pool's ${String(options.bufferFrames)} frames is pinned, so page ${String(e.pageId)} has nowhere to be read into.`,
      hint: 'In a nested loop each scan holds the page it is reading while the scans inside it run, so this plan needs a frame for every table it reads at once. Give the pool more frames, or a join that reads one side whole first (hash, sort-merge). PostgreSQL stops the same way: "no unpinned buffers available".',
    };
    tracer.emit(`The query stops: ${error.message}`, { stage: 'result', rows: [] });
    return { events: tracer.drain(), rows: [], error };
  }
}

/**
 * The columns a SELECT returns, in order — what a compound query matches its members by (plan.md §27.5 S3). A list
 * names its own; `*` is the table's columns, or after a JOIN every table's, qualified, in the order the joined row
 * holds them.
 */
function outputColumnsOf(ast: SelectStatement, table: Table, joinTables: Record<string, Table>): string[] {
  const list = projectListFor(ast);
  if (list.kind === 'columns') return list.names;
  if (list.kind === 'expressions') return list.items.map((i) => i.key);
  if (!ast.joins || ast.joins.length === 0) return [...table.columns];
  return [table, ...ast.joins.map((j) => joinTables[j.table.name]!)].flatMap((t) => t.columns.map((c) => `${t.name}.${c}`));
}

/**
 * `SELECT … UNION [ALL] | INTERSECT | EXCEPT SELECT …` (plan.md §27.5 S3). Each member goes through what a SELECT on its
 * own does — a cheaper join order, the table and column checks, its `IN` and `EXISTS` subqueries resolved, then planned
 * and optimized — and the set operations sit above them. Every table any member reads is laid out once, heap then
 * every index, so two SELECTs over one table read the same pages and the second can find them already in the pool.
 * Each member runs in a context of its own (its table, partners and scratch blocks), all sharing the one buffer pool.
 */
function runCompound(
  sql: string,
  compound: CompoundStatement,
  db: Database,
  options: EngineOptions,
  tracer: { emit: ReturnType<typeof createTracer>['emit']; drain: () => RunResult['events']; poolFor: (pages: number) => ReturnType<typeof createBufferPool> },
): RunResult {
  const { emit, drain, poolFor } = tracer;
  const fail = (error: QueryError): RunResult => ({ events: drain(), rows: [], error });
  const operators = [...new Set(compound.ops.map((o) => o.op.toUpperCase()))].join(' / ');

  const prepared: CompoundMember[] = [];
  for (const written of compound.members) {
    // A correlated IN (plan.md §29.5 V1) is an EXISTS in any SELECT, a member's too.
    const rewritten = rewriteCorrelatedIn(written, db);
    if (!rewritten.ok) return fail(rewritten.error);
    const member = rewritten.value;
    // A correlated scalar subquery (plan.md §28.5 Q4) is answered by a SELECT's own plan; a member's is not built for it.
    if (hasCorrelated(member)) {
      return fail({
        message: 'A correlated subquery is not supported in a UNION, INTERSECT or EXCEPT yet.',
        hint: 'Run that SELECT on its own.',
        from: member.span.from,
        to: member.span.to,
      });
    }
    // Each SELECT scopes its own aliases (plan.md §27.5 S7).
    const scoped = scopedDatabase(member, db);
    const { ast, writtenOrder } = applyCostOrder(member, scoped, options.rowsPerPage, options.joinOrderEstimate, hashPricingOf(options));
    const table = scoped.tables[ast.from.name];
    if (!table) return fail(noSuchTable(ast.from, db));
    const partners = partnerTablesOf(ast, scoped);
    if (!partners.ok) return fail(partners.error);
    const unknownColumn = unknownColumnError(ast, scoped, table);
    if (unknownColumn) return fail(unknownColumn);
    prepared.push({
      ast,
      table,
      joinTables: partners.tables,
      ...(writtenOrder ? { writtenJoinOrder: writtenOrder } : {}),
      columns: outputColumnsOf(ast, table, partners.tables),
    });
  }

  // Rows are matched column by column, by position: every member returns as many columns as the first.
  const width = prepared[0]!.columns.length;
  const odd = prepared.findIndex((m) => m.columns.length !== width);
  if (odd > 0) {
    const span = compound.members[odd]!.span;
    return fail({
      message: `Every SELECT in a ${operators} returns the same number of columns: the first returns ${String(width)}, SELECT ${String(odd + 1)} returns ${String(prepared[odd]!.columns.length)}.`,
      hint: 'Rows are combined column by column, by position — give each SELECT as many columns as the first.',
      from: span.from,
      to: span.to,
    });
  }
  const orderBy = compound.orderBy;
  const missing = orderBy && sortKeysOf<OrderKey>(orderBy).find((k) => !prepared[0]!.columns.includes(k.column));
  if (missing) {
    return fail({
      message: `\`${missing.column}\` is not a column of the combined result.`,
      hint: `After ${operators}, ORDER BY names one of the result's columns — the first SELECT's: ${prepared[0]!.columns.map((c) => `\`${c}\``).join(', ')}.`,
      from: missing.span.from,
      to: missing.span.to,
    });
  }

  emitCompoundParseEvents(emit, compound);

  // Each member's `IN` and `EXISTS` subqueries, resolved as a SELECT on its own resolves them.
  const run = (s: string) => runQuery(s, db, options);
  for (const m of prepared) {
    const inSubqueries = resolveStatementSubqueries(m.ast, sql, run);
    if (!inSubqueries.ok) return fail(inSubqueries.error);
    const exists = resolveExists(inSubqueries.value, run);
    if (!exists.ok) return fail(exists.error);
    m.ast = exists.value;
  }

  const planned = emitCompoundPlanEvents(emit, compound, prepared, options.rowsPerPage, options.aggregateStrategy ?? 'hash', options.joinStrategy, options.joinOrderEstimate, options.bushyJoins ?? true, hashMemoryOf(options));

  // Every stored table once: its heap, then all its indexes — a FROM table needs them, and an index nested-loop probes
  // one. A table read under an alias (plan.md §27.5 S7) reads the stored table's pages; `scopedAs` gives it its name.
  const placed = new Map<string, { table: Table; heap: Heap; trees: Record<string, BPlusTree> }>();
  let pageBase = 0;
  const place = (scopedTable: Table): void => {
    const t = storedTable(scopedTable, db);
    if (placed.has(t.name)) return;
    const heap = buildHeap(t, options.rowsPerPage, pageBase, db.snapshot);
    const heapEnd = pageBase + heap.pages.length;
    const trees = buildIndexes(heap, indexSpecsOf(t), undefined, heapEnd, options.indexBuild, t.clusteredKey);
    pageBase = Math.max(heapEnd, ...Object.values(trees).map((tree) => tree.nextPageId));
    placed.set(t.name, { table: t, heap, trees });
  };
  const scopedAs = (scopedTable: Table) => ({ ...placed.get(storedTable(scopedTable, db).name)!, table: scopedTable });
  for (const m of prepared) {
    place(m.table);
    for (const t of Object.values(m.joinTables)) place(t);
  }

  // Then each member's own scratch blocks — for its sort-merge joins and any sort it runs — sized for its own rows.
  const spill = (rows: number, present: boolean) => (present ? sortTempPageCount(rows, options.rowsPerPage, options.bufferFrames) : 0);
  const memberParts = prepared.map((m, i) => {
    const plan = planned.members[i]!;
    const memberTables = { ...m.joinTables, [m.table.name]: m.table };
    const reserved = reserveSortMergeBases(plan, m.table.rows.length, memberTables, options, pageBase);
    pageBase = reserved.end;
    const materialized = reserveMaterializeBases(plan, memberTables, options.rowsPerPage, pageBase);
    pageBase = materialized.end;
    const graced = reserveGraceBases(plan, memberTables, options, pageBase);
    pageBase = graced.end;
    const worst = worstCaseRowsOf(m.ast, m.table, m.joinTables);
    const aggregateSortBase = pageBase;
    pageBase += spill(worst, findSortAggregate(plan) !== null);
    const sortBase = pageBase;
    pageBase += spill(worst, findSort(plan) !== null);
    const distinctBase = pageBase;
    pageBase += spill(worst, findSortDistinct(plan) !== null);
    const partnerNames = [...(m.ast.joins ?? []).map((j) => j.table.name), ...(m.ast.semiJoins ?? []).map((sj) => sj.table.name)];
    return {
      plan,
      from: scopedAs(m.table),
      aggregateSortBase,
      sortBase,
      distinctBase,
      ...(reserved.bases.size > 0 ? { sortMergeBases: reserved.bases } : {}),
      ...(materialized.bases.size > 0 ? { materializeBases: materialized.bases } : {}),
      ...(graced.bases.size > 0 ? { graceBases: graced.bases } : {}),
      joinPartners: Object.fromEntries([
        ...partnerNames.map((name) => [name, scopedAs(m.joinTables[name]!)] as const),
        // A bushy member may read its FROM table on an inner side (plan.md §28.5 I4, §29.5 V4).
        ...(isBushy(plan) ? [[m.table.name, scopedAs(m.table)] as const] : []),
      ]),
      worst,
    };
  });

  // The combined result's own sorts — each UNION's DISTINCT, and ORDER BY's Sort — sized for every member's rows.
  const total = memberParts.reduce((sum, part) => sum + part.worst, 0);
  const distinctBases = planned.distincts.map((d) => {
    const base = pageBase;
    pageBase += spill(total, d.op === 'SortDistinct');
    return base;
  });
  const topSortBase = pageBase;
  pageBase += spill(total, findSort(planned.plan) !== null);

  const pool = poolFor(pageBase);
  const locks = createLockManager(emit);
  const first = memberParts[0]!;
  const contexts = new Map<Plan, ExecContext>();
  const top: ExecContext = {
    emit,
    pool,
    locks,
    heap: first.from.heap,
    trees: first.from.trees,
    table: first.from.table,
    options,
    sortBase: topSortBase,
    ...(distinctBases.length > 0 ? { distinctBase: distinctBases.at(-1)! } : {}),
    // Every table, for the result's estimate, by every name a member gives it (plan.md §27.5 S7) as well as its own;
    // the members' own partners are in their own contexts.
    joinPartners: Object.fromEntries([
      ...placed,
      ...memberParts.flatMap((part) => [[part.from.table.name, part.from] as const, ...Object.entries(part.joinPartners)]),
    ]),
    members: contexts,
  };
  for (const part of memberParts) {
    contexts.set(part.plan, {
      emit,
      pool,
      locks,
      heap: part.from.heap,
      trees: part.from.trees,
      table: part.from.table,
      options,
      aggregateSortBase: part.aggregateSortBase,
      sortBase: part.sortBase,
      distinctBase: part.distinctBase,
      ...(Object.keys(part.joinPartners).length > 0 ? { joinPartners: part.joinPartners } : {}),
      ...(part.sortMergeBases ? { sortMergeBases: part.sortMergeBases } : {}),
      ...(part.materializeBases ? { materializeBases: part.materializeBases } : {}),
      ...(part.graceBases ? { graceBases: part.graceBases } : {}),
    });
  }
  planned.distincts.forEach((d, i) => contexts.set(d, { ...top, distinctBase: distinctBases[i]! }));

  // No "how many rows" prompt: its options are framed as a share of one table, and a compound reads several.
  return whilePoolLasts({ emit, drain }, options, () => execute(planned.plan, top, null));
}

/** Builds one new row: every table column defaults to `null`, then the given values overwrite it. */
function buildInsertRow(ast: InsertStatement, values: InsertValues, table: Table): Row {
  const row: Row = {};
  for (const column of table.columns) row[column] = null;

  const names = ast.columns ? ast.columns.names.map((c) => c.name) : table.columns;
  names.forEach((name, i) => {
    row[name] = values.items[i]!.value;
  });

  return row;
}
