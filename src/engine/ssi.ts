/**
 * Serializable snapshot isolation (plan.md §28.5 Q2), PostgreSQL's `SERIALIZABLE`: snapshot isolation, plus a watch
 * for the one pattern every non-serializable snapshot history contains (Fekete et al.; Cahill, Röhm and Fekete;
 * Ports and Grittner).
 *
 * - **SIREAD marks.** Every read of a serializable transaction leaves a mark: its table and its `WHERE` (every row, for
 *   a read this engine cannot narrow down — a join, a subquery). A mark outlives its transaction for as long as anything
 *   that ran beside it might still write; here, for the whole schedule, which is never long.
 * - **rw-antidependencies.** `R →rw W` when a version `W` wrote is one `R`'s read *missed* because it ran beside it: `W`
 *   made a version matching the mark that `R`'s snapshot cannot see, or removed one that `R`'s snapshot can. In any
 *   serial order equivalent to the run, `R` comes before `W` — `R` read the world as it was without `W`'s change.
 * - **The dangerous structure.** Every cycle in a snapshot history passes through two consecutive rw edges,
 *   `IN →rw PIVOT →rw OUT`, with the transactions on each side running beside each other; and in any such cycle `OUT`
 *   commits first. So a transaction that would become the pivot of two consecutive rw edges, `OUT` having committed
 *   first, is aborted: and it is aborted whether or not a cycle ever forms — the false positive the scheme accepts
 *   in exchange for never tracking anything but rw edges. `IN` may be `OUT` (write skew: two rw edges in a loop).
 *
 * Who is aborted is PostgreSQL's choice: the pivot, while it is still running; and `IN`, if the pivot has committed
 * already. Nothing else is: a transaction whose rw edges do not meet a committed `OUT` first goes through.
 *
 * Pure functions over the version store (`mvcc.ts`): `schedule.ts` keeps the marks and asks.
 */

import { passes } from './exec/evaluate.ts';
import { baseTableOf, parseStatement, walkExpr } from './parser/index.ts';
import type { Expr } from './parser/index.ts';
import { exprToSql } from './planner/index.ts';
import type { Version } from './mvcc.ts';
import type { Database, Row } from './types.ts';

/** One SIREAD mark: a predicate over one table, `where` undefined for every row. */
export interface SireadMark {
  table: string;
  where: Expr | undefined;
  /** True when the predicate cannot be evaluated on its own (a subquery in it): every row counts. */
  any: boolean;
  /** Where in the run the read was made. */
  step: number;
}

/**
 * A serializable transaction as SSI sees it. `id` is its xid; a statement run on its own (autocommit) is a transaction
 * of its own, numbered as its write is, or with a negative id when it only reads (it has no xid to stamp anything with).
 */
export interface SsiTxn {
  id: number;
  session: string;
  /** `T3`, or `A (on its own)` for a statement outside a transaction that only read. */
  label: string;
  /** The transactions its snapshot counts as committed. */
  snapshot: ReadonlySet<number>;
  /** On a clock that ticks at every snapshot and every commit: when it took its snapshot, and when it committed. */
  snapAt: number;
  commitAt: number | null;
  aborted: boolean;
  marks: SireadMark[];
}

export interface RwEdge {
  from: number;
  to: number;
  /** The row the read missed, as `accounts (id = 2)`. */
  item: string;
  /** What happened to it: `W`'s new version is invisible to `R`, or `W` removed a version `R` can see. */
  how: 'created' | 'removed';
}

/** The marks one statement leaves: a predicate over each table it reads, every row of every table when it cannot narrow it down. */
export function marksOf(sql: string, saw: Database, step: number): SireadMark[] {
  const parsed = parseStatement(sql, saw);
  if (!parsed.ok) return [];
  const ast = parsed.ast;
  const everything = (): SireadMark[] => Object.keys(saw.tables).map((table) => ({ table, where: undefined, any: true, step }));
  if (ast.kind === 'insert' || ast.kind === 'createStatistics') return [];
  if (ast.kind === 'analyze') return [{ table: ast.table.name, where: undefined, any: true, step }];
  let opaque = false;
  const where = ast.kind === 'update' || ast.kind === 'delete' || ast.kind === 'select' ? ast.where : undefined;
  if (where) {
    walkExpr(where, (e) => {
      if (e.kind === 'exists' || e.kind === 'scalar' || (e.kind === 'in' && e.subquery)) opaque = true;
    });
  }
  if (opaque) return everything();
  if (ast.kind === 'update') return [{ table: baseTableOf(ast.table), where: ast.where, any: ast.where === undefined, step }];
  if (ast.kind === 'delete') return [{ table: baseTableOf(ast.from), where: ast.where, any: ast.where === undefined, step }];
  if (ast.kind === 'select' && (ast.joins?.length ?? 0) === 0 && !ast.semiJoins) {
    return [{ table: baseTableOf(ast.from), where: ast.where, any: ast.where === undefined, step }];
  }
  return everything();
}

/** A mark in words: `accounts where balance > 4`, `every row of accounts`. */
export function markText(mark: SireadMark): string {
  return mark.where === undefined || mark.any ? `every row of ${mark.table}` : `${mark.table} where ${exprToSql(mark.where)}`;
}

const covers = (mark: SireadMark, v: Version): boolean => v.table === mark.table && (mark.any || passes(mark.where, v.row));

/** Ran beside each other: neither committed before the other took its snapshot. */
export function concurrent(a: SsiTxn, b: SsiTxn): boolean {
  if (a.commitAt !== null && a.commitAt < b.snapAt) return false;
  if (b.commitAt !== null && b.commitAt < a.snapAt) return false;
  return true;
}

function itemOf(row: Row, table: string): string {
  const [first] = Object.keys(row);
  return first === undefined ? table : `${table} (${first} = ${String(row[first] ?? 'NULL')})`;
}

/** Every rw-antidependency among `txns` the version store shows now, one per (reader, writer) pair — the first row found. */
export function rwEdges(txns: readonly SsiTxn[], store: readonly Version[]): RwEdge[] {
  const live = txns.filter((t) => !t.aborted);
  const edges: RwEdge[] = [];
  for (const r of live) {
    if (r.marks.length === 0) continue;
    for (const w of live) {
      if (w === r || w.id <= 0 || !concurrent(r, w)) continue;
      let found: RwEdge | null = null;
      for (const v of store) {
        if (v.xmin !== w.id && v.xmax !== w.id) continue;
        if (!r.marks.some((m) => covers(m, v))) continue;
        // W's version, still there at W's end, that R's snapshot does not include.
        if (v.xmin === w.id && v.xmax !== w.id && !r.snapshot.has(w.id)) {
          found = { from: r.id, to: w.id, item: itemOf(v.row, v.table), how: 'created' };
          break;
        }
        // A version R's snapshot holds, which W removed or replaced.
        if (v.xmax === w.id && v.xmin !== w.id && v.xmin !== r.id && r.snapshot.has(v.xmin) && !r.snapshot.has(w.id)) {
          found = { from: r.id, to: w.id, item: itemOf(v.row, v.table), how: 'removed' };
          break;
        }
      }
      if (found) edges.push(found);
    }
  }
  return edges;
}

export interface DangerousStructure {
  in: SsiTxn;
  pivot: SsiTxn;
  out: SsiTxn;
}

const INFINITY = Number.POSITIVE_INFINITY;
const doneAt = (t: SsiTxn): number => t.commitAt ?? INFINITY;

/**
 * Whether `x` must be aborted now: it is the pivot of `IN →rw x →rw OUT` with `OUT` committed before both, or it is
 * `IN` of a structure whose pivot has committed already, `OUT` before it. The structure that dooms it, or null.
 */
export function doomed(x: SsiTxn, txns: readonly SsiTxn[], edges: readonly RwEdge[]): DangerousStructure | null {
  const byId = new Map(txns.filter((t) => !t.aborted).map((t) => [t.id, t] as const));
  const into = (id: number) => edges.filter((e) => e.to === id).map((e) => byId.get(e.from)).filter((t): t is SsiTxn => t !== undefined);
  const outOf = (id: number) => edges.filter((e) => e.from === id).map((e) => byId.get(e.to)).filter((t): t is SsiTxn => t !== undefined);
  const firstOut = (pivot: SsiTxn, inTxn: SsiTxn): SsiTxn | null => {
    for (const out of outOf(pivot.id)) {
      if (out.commitAt === null) continue;
      if (out.commitAt < doneAt(pivot) && (out === inTxn || out.commitAt < doneAt(inTxn))) return out;
    }
    return null;
  };
  // x as the pivot, while it runs.
  if (x.commitAt === null) {
    for (const inTxn of into(x.id)) {
      const out = firstOut(x, inTxn);
      if (out) return { in: inTxn, pivot: x, out };
    }
  }
  // x as IN, its pivot committed already.
  for (const pivot of outOf(x.id)) {
    if (pivot.commitAt === null) continue;
    const out = firstOut(pivot, x);
    if (out) return { in: x, pivot, out };
  }
  return null;
}

/** The structure in words, for the abort's message. */
export function structureText(s: DangerousStructure): string {
  const loop = s.in === s.out;
  return loop
    ? `${s.pivot.label} and ${s.out.label} each read what the other wrote (${s.out.label} →rw ${s.pivot.label} →rw ${s.out.label}), and ${s.out.label} committed first`
    : `${s.in.label} →rw ${s.pivot.label} →rw ${s.out.label}: ${s.pivot.label} read what ${s.out.label} wrote and wrote what ${s.in.label} read, and ${s.out.label} committed first`;
}
