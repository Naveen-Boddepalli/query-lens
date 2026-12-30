/**
 * Schedules (plan.md §25.4 D1, D2): statements from several sessions, in an order the *caller* chose, run against one
 * shared database. The interleaving is an input, so the engine stays pure — the same schedule always produces the same
 * result, and a schedule is a value that can sit in a URL.
 *
 * **Without `locking`** (D1) there is no concurrency control at all: every statement runs at once against whatever the
 * database holds, including another session's uncommitted writes. `ROLLBACK` is real — each transaction keeps an undo
 * log of the rows it changed and puts them back, newest first — but nothing stops a second session reading a row the
 * first has changed and not committed (a dirty read), or changing it too (a dirty write). The result *names* those
 * when they happen rather than preventing them.
 *
 * **With `locking`** (D2) the same schedule runs under strict two-phase locking, enforced by the engine's lock table
 * (`locks/lockTable.ts`): a statement first takes a lock for what it touches — shared to read, exclusive to change —
 * and holds every lock until `COMMIT` or `ROLLBACK`. A statement that cannot get its lock *blocks*: nothing runs, the
 * session's later steps wait behind it, and it resumes the moment the holder lets go, seeing whatever the holder
 * committed. Two sessions each waiting on the other is a deadlock, and the youngest is rolled back. A session blocked
 * for good is reported as stuck.
 *
 * **Isolation levels** (D3) are lock-duration rules, as in the textbook definition. `READ UNCOMMITTED` takes no read
 * locks; `READ COMMITTED` takes them and gives them back when the statement ends; `REPEATABLE READ` holds them to the
 * end (D2's strict two-phase locking, and the default); `SERIALIZABLE` adds a predicate lock for each read's `WHERE`, so
 * an insert that would match it has to wait — the only level that stops a phantom. Write locks are held to the end at
 * every level. A level is the schedule's default, or one transaction's own through `BEGIN ISOLATION LEVEL …`.
 *
 * **Next-key locks** (plan.md §27.5 T3, `nextKey`, row locks only) are InnoDB's answer to the phantom, in place of the
 * predicate lock: at `REPEATABLE READ` and above a statement locks each index record it reads *and the gap below it*,
 * and an insert must wait for every lock another transaction holds on the gap it goes into. A gap lock is S on the
 * gap, so gap locks never wait for one another; an insert's intention is X on it, held only while the insert runs.
 *
 * **With `mvcc`** (D4) a row is a chain of versions (`mvcc.ts`) and a reader takes no lock at all: it sees the versions
 * its snapshot can see. `READ COMMITTED` takes a fresh snapshot per statement, so a repeated read can change;
 * `REPEATABLE READ` takes one for the transaction, which is snapshot isolation — no dirty, non-repeatable or phantom
 * read, and a write to a row someone else committed since the snapshot fails (first committer wins), but write skew
 * gets through; `SERIALIZABLE` adds a check at `COMMIT` that nothing the transaction read has changed since its
 * snapshot, which stops write skew at the price of more aborts than PostgreSQL's own scheme — or, with `ssi`
 * (plan.md §28.5 Q2), PostgreSQL's own scheme: SIREAD marks, rw-antidependencies and the dangerous structure
 * (`ssi.ts`). Writers still take an
 * exclusive lock on each row they change, so two writers to one row wait for each other, and a deadlock is still a
 * deadlock. `VACUUM` removes the versions no one can see again.
 *
 * A statement outside `BEGIN … COMMIT` is its own transaction (autocommit). A statement that fails changes nothing and
 * leaves the transaction open, as MySQL does; PostgreSQL would instead refuse everything until `ROLLBACK`.
 */

import { passes } from './exec/evaluate.ts';
import { indexNameOf, indexSpecsOf } from './index/spec.ts';
import { finalPlan } from './explain.ts';
import { keyValuesOf } from './index/build.ts';
import { combine, downgrade, emptyTable, forget, heldBy, holds, modePhrase, release, releaseAll, request } from './locks/lockTable.ts';
import type { LockMode, LockTableState } from './locks/lockTable.ts';
import { baseTableOf, insertRowsOf, parseStatement, walkExpr } from './parser/index.ts';
import type { Expr } from './parser/index.ts';
import { conjuncts, equalityOn, exprToSql, indexLabel, lookupText, rangeOn } from './planner/index.ts';
import { runQuery } from './runQuery.ts';
import { buildHeap } from './storage/index.ts';
import { ISOLATION_LABELS } from './isolation.ts';
import { isDead, viewOf } from './mvcc.ts';
import type { Version } from './mvcc.ts';
import { doomed, markText, marksOf, rwEdges, structureText } from './ssi.ts';
import type { RwEdge, SsiTxn } from './ssi.ts';
import { controlKindOf, deferrableBegin, isolationLevelOf } from './transactionControl.ts';
import type { ControlKind, IsolationLevel } from './transactionControl.ts';
import { DEFAULT_ENGINE_OPTIONS } from './types.ts';
import type { Database, EngineOptions, PlanNode, Row, RunResult, SqlValue, Table } from './types.ts';
import { compareValues } from './value.ts';

export interface ScheduleStep {
  session: string;
  sql: string;
}

export type StepKind = ControlKind | 'statement';

/**
 * What the locks cover. A `page` lock covers every row on a heap page, so two sessions touching different rows of one
 * page still collide; a `row` lock covers exactly the rows a statement returns or changes, so they do not.
 */
export interface LockingOptions {
  granularity: 'page' | 'row';
  /** The level a transaction runs at unless its own `BEGIN ISOLATION LEVEL …` says otherwise. Default `repeatable-read`. */
  isolation?: IsolationLevel;
  /**
   * Versions and snapshots instead of read locks (plan.md §25.4 D4). Locks are then taken only by writers, on rows,
   * whatever `granularity` says; `READ UNCOMMITTED` behaves as `READ COMMITTED`, as in PostgreSQL.
   */
  mvcc?: boolean;
  /**
   * Under MVCC, a write works from the **latest committed** version of the row, not from the transaction's snapshot,
   * and a row that changed since the snapshot is not a conflict: the write waits for the row's lock and then goes on
   * top of it. That is InnoDB's `REPEATABLE READ`, which is a snapshot for plain reads and a *current read* for
   * `UPDATE` and `DELETE`, and so — unlike PostgreSQL's — lets a lost update happen. Default off: first committer wins.
   */
  currentWrites?: boolean;
  /**
   * Under MVCC at `SERIALIZABLE`, PostgreSQL's serializable snapshot isolation (plan.md §28.5 Q2) in place of the
   * commit-time read check: each serializable transaction's reads leave SIREAD marks, a write that a concurrent
   * reader's mark covers records an rw-antidependency, and a transaction that would be the pivot of two consecutive rw
   * edges — the far one's transaction committed first — is aborted (`ssi.ts`). Fewer aborts than the check, and still
   * some it did not need. Default off: the check.
   */
  ssi?: boolean;
  /**
   * A protocol that takes no locks at all (plan.md §25.4 D6), for comparing against the two above. `timestamp` is basic
   * timestamp ordering: each transaction gets a timestamp when it begins, each row remembers the newest timestamp
   * that read and wrote it, and an operation that arrives too late for the order the timestamps give is aborted on
   * the spot. `optimistic` is backward-validating optimistic concurrency control: a transaction reads what is
   * committed, writes into a private workspace, and is validated at `COMMIT` against everything that committed since
   * it began. Neither ever waits, so neither can deadlock.
   */
  protocol?: 'timestamp' | 'optimistic';
  /**
   * Lock escalation (plan.md §27.5 T2): once a statement would leave a transaction holding more than this many row (or,
   * at page granularity, page) locks on one table, it asks for one lock on the whole table instead — S if it has only
   * read there, X if it has written — and, once granted, lets the finer ones go. Fewer locks to keep, at the price of
   * locking out every other transaction's intention on that table. Off when absent.
   */
  escalateAt?: number;
  /**
   * Next-key locking (plan.md §27.5 T3), InnoDB's: at `REPEATABLE READ` and `SERIALIZABLE` a statement locks every
   * index record it reads and the gap below it, so a row inserted where it read has to wait — the phantom is stopped at
   * `REPEATABLE READ`, and `SERIALIZABLE` takes no predicate lock. `READ COMMITTED` and below lock no gaps, as in
   * InnoDB, but an insert at any level waits for the gap locks others hold. Row locks only; ignored otherwise.
   */
  nextKey?: boolean;
}

/**
 * One next-key lock, placed on its index for the leaf view (plan.md §27.5 T3): a record — a row, at its key in each
 * index of its table — or the gap below `key` (`null`: the gap above the last key). An index named `''` is a table with
 * none, whose rows go in insert order, so its only gap is the one at the end.
 */
export interface KeyLock {
  table: string;
  index: string;
  key: SqlValue[] | null;
  part: 'record' | 'gap';
  holders: { session: string; mode: LockMode }[];
  waiters: { session: string; mode: LockMode }[];
}

/** What a write did to one row, in the terms needed to put it back. Rows are identified by reference, not by value. */
export type UndoEntry =
  | { kind: 'insert'; table: string; row: Row }
  | { kind: 'delete'; table: string; row: Row; index: number; rid: number }
  | { kind: 'update'; table: string; before: Row; after: Row };

export type AnomalyKind = 'dirty-read' | 'dirty-write' | 'non-repeatable-read' | 'phantom' | 'lost-update';

export interface ScheduleAnomaly {
  kind: AnomalyKind;
  /** The session whose statement exposed it. */
  session: string;
  /** The sessions whose uncommitted changes it touched. */
  against: string[];
  message: string;
}

export interface SessionSnapshot {
  session: string;
  /** The open transaction's number, or null in autocommit. */
  transaction: number | null;
  /** Rows this session has changed and not yet committed. */
  uncommitted: number;
  /** True while a statement of this session is waiting for a lock. */
  waiting: boolean;
  /** Under MVCC, the id its changes are stamped with; null in autocommit. */
  xid: number | null;
}

/** One version of one row, as the version store holds it (MVCC only). */
export interface VersionRow {
  table: string;
  /** The logical row; every version of a row shares it. */
  rid: number;
  row: Row;
  xmin: number;
  xmax: number | null;
  /** `committed` or `in-progress` for the creator, `aborted` once it rolled back. */
  creator: 'committed' | 'in-progress' | 'aborted';
  /** True while it is the newest version of its row and nobody has removed it. */
  live: boolean;
}

/**
 * How a record relates to the step it came from. Under locking one input step can leave several records: it is
 * `queued` when it arrives behind a blocked statement, `blocked` when it cannot get a lock, and `resumed` when it
 * finally runs; `victim` is a statement a deadlock killed. Without locking every record is `ran`.
 */
export type StepPhase = 'ran' | 'queued' | 'blocked' | 'resumed' | 'victim';

export interface LockRow {
  /** The words for the resource, e.g. "page 0". */
  resource: string;
  holders: { session: string; mode: LockMode }[];
  waiters: { session: string; mode: LockMode }[];
}

export interface ScheduleStepResult {
  /** The step's position in the schedule that was given. */
  index: number;
  session: string;
  sql: string;
  kind: StepKind;
  phase: StepPhase;
  /** The engine's own run of a statement — its whole trace. Absent for BEGIN, COMMIT, ROLLBACK, queued and blocked. */
  run?: RunResult;
  /** What the statement returned (a `SELECT`) or wrote. */
  rows: Row[];
  error?: string;
  /** What this record did to the schedule, in words. */
  notes: string[];
  anomalies: ScheduleAnomaly[];
  /** For `blocked`: the sessions holding a lock or delaying snapshot certification. */
  waitingOn?: string[];
  /** A snapshot wait is independent of the lock table. */
  safeSnapshot?: 'waiting' | 'safe' | 'retried';
  /** The shared database after this record, uncommitted changes included. */
  after: Database;
  /**
   * For a statement that ran: the database as *it* saw it — its snapshot under MVCC, its workspace under optimistic
   * control, the shared state otherwise. The precedence graph (plan.md §27.5 T1) reads which version of each row a
   * statement saw from it: row objects are shared, so a version is the same object everywhere it appears.
   */
  saw?: Database;
  /** Every session's state after this record. */
  sessions: SessionSnapshot[];
  /** The lock table after this record. Empty without `locking`. */
  locks: LockRow[];
  /** Under next-key locking, the same locks placed on the index keys and gaps they cover. Absent otherwise. */
  keyLocks?: KeyLock[];
  /** Every version in the store after this record. Empty without `mvcc`. */
  versions: VersionRow[];
}

export interface ScheduleResult {
  /** In the order things *happened*, which under locking is not always the order the steps were given. */
  steps: ScheduleStepResult[];
  /** The database as the last step left it, uncommitted changes included. */
  final: Database;
  /** The database with every still-open transaction undone — what would survive a crash. */
  committed: Database;
  /** Sessions whose transaction was never committed or rolled back. */
  open: string[];
  /** Sessions still waiting for a lock at the end: they never got it, and their later steps never ran. */
  stuck: string[];
  /** Deadlocks the lock table found, and so transactions it rolled back. */
  deadlocks: number;
  /** True when the schedule was longer than `MAX_SCHEDULE_STEPS` and the rest was ignored. */
  truncated: boolean;
  /** Under MVCC, how many dead versions the store holds at the end, and how many pages the heap would need without them. */
  bloat: { dead: number; pages: number; pagesAfterVacuum: number } | null;
  /**
   * Under MVCC, what each session would see if it ran a statement now: the transactions its snapshot counts as
   * committed, and the id it would run as (null in autocommit, which sees only what is committed).
   */
  snapshots: { session: string; xid: number | null; committed: number[] }[];
  /**
   * Under `ssi` (plan.md §28.5 Q2): every SIREAD mark a serializable transaction left, and every rw-antidependency, at
   * the record where it formed. Null otherwise.
   */
  ssi: {
    marks: { txn: string; session: string; text: string; step: number }[];
    edges: { from: string; to: string; item: string; how: RwEdge['how']; step: number }[];
  } | null;
}

/** A hostile or pasted schedule should not hang the tab. Not a security boundary — a size limit. */
export const MAX_SCHEDULE_STEPS = 40;

interface Logged {
  step: number;
  session: string;
  entry: UndoEntry;
}

interface Transaction {
  number: number;
  /** Under MVCC, the id its versions are stamped with (the same as its number). */
  xid: number;
  /** Under MVCC at REPEATABLE READ and above: the transactions that were committed when its first statement ran. */
  snapshot: Set<number> | null;
  /** A deferrable reader pins a candidate until the overlapping writers settle. */
  deferrable?: boolean;
  /** Under MVCC at SERIALIZABLE: every read's predicate, re-checked at COMMIT. */
  readPredicates: { table: string; where: Expr | undefined }[];
  /** Under optimistic control: what the transaction has read and written, privately, until it commits. */
  workspace: {
    /** The committed transactions at the moment it began: anything committed after is what validation looks for. */
    start: Set<number>;
    pending: Version[];
    removed: Set<Version>;
    reads: Set<number>;
    writes: Set<number>;
  } | null;
  log: Logged[];
  isolation: IsolationLevel;
  /** What each distinct `SELECT` returned the last time this transaction ran it, to notice when it changes. */
  reads: Map<string, Row[]>;
  /** The version of each row this transaction last read or wrote, by row identity, to notice a lost update. */
  seen: Map<number, Row>;
}

/** A read's `WHERE`, held as a lock until its transaction ends (SERIALIZABLE only). */
interface PredicateLock {
  key: string;
  session: string;
  table: string;
  where: Expr | undefined;
  text: string;
}

interface Queued {
  index: number;
  session: string;
  sql: string;
}

/** One lock a statement needs, in the order it will ask for them. */
interface Need {
  key: string;
  label: string;
  mode: LockMode;
}

/** A blocked statement waits for a lock or for a candidate snapshot to be certified. */
type Pending = Queued & ({ need: Need } | { writers: SsiTxn[] });

const plural = (n: number, word: string) => `${String(n)} ${word}${n === 1 ? '' : 's'}`;

function rowText(row: Row): string {
  return JSON.stringify(row);
}

function withRows(db: Database, table: string, rows: Row[]): Database {
  const target = db.tables[table];
  if (!target) return db;
  const replaced: Table = { ...target, rows };
  return { tables: { ...db.tables, [table]: replaced } };
}

/** Puts `entries` back, in the order given (newest first). Returns what could not be restored, in words. */
function undo(
  db: Database,
  entries: readonly Logged[],
  slotOf: (row: Row) => number,
): { db: Database; notes: string[]; restored: number } {
  let next = db;
  const notes: string[] = [];
  let restored = 0;
  for (const { entry, session: owner } of entries) {
    const table = next.tables[entry.table];
    if (!table) continue;
    const rows = [...table.rows];
    if (entry.kind === 'insert') {
      const at = rows.indexOf(entry.row);
      if (at < 0) {
        notes.push(`${owner}'s inserted row ${rowText(entry.row)} is already gone from ${entry.table}.`);
        continue;
      }
      rows.splice(at, 1);
    } else if (entry.kind === 'delete') {
      // An earlier slot may have been reused while this row was absent. Restore physical order.
      const at = rows.findIndex((r) => slotOf(r) > slotOf(entry.row));
      rows.splice(at < 0 ? rows.length : at, 0, entry.row);
    } else {
      const at = rows.indexOf(entry.after);
      if (at < 0) {
        notes.push(
          `${owner}'s change to ${rowText(entry.before)} could not be put back: the row has been changed again since, ` +
            `so there is no longer a row to restore.`,
        );
        continue;
      }
      rows[at] = entry.before;
    }
    next = withRows(next, entry.table, rows);
    restored += 1;
  }
  return { db: next, notes, restored };
}

/** Which of `entries` produced `row`, if it is a row some uncommitted write left behind. */
function producedBy(entries: readonly Logged[], row: Row): Logged | undefined {
  return entries.find(
    ({ entry }) => (entry.kind === 'insert' && entry.row === row) || (entry.kind === 'update' && entry.after === row),
  );
}

/** What a successful write did to `table`, as undo entries — found by comparing the rows before and after. */
export function entriesOf(
  kind: 'insert' | 'delete' | 'update',
  table: string,
  before: Row[],
  after: Row[],
  ridOf: (row: Row) => number,
): UndoEntry[] {
  const kept = new Set(after);
  const had = new Set(before);
  if (kind === 'insert') {
    return after.filter((row) => !had.has(row)).map((row) => ({ kind: 'insert', table, row }));
  }
  if (kind === 'delete') {
    const entries: UndoEntry[] = [];
    before.forEach((row, index) => {
      if (kept.has(row)) return;
      entries.push({ kind: 'delete', table, row, index, rid: ridOf(row) });
    });
    return entries;
  }
  const entries: UndoEntry[] = [];
  before.forEach((row, index) => {
    const now = after[index];
    if (now !== undefined && now !== row) entries.push({ kind: 'update', table, before: row, after: now });
  });
  return entries;
}

/** The table a statement reads or changes and what it filters on — enough to decide what it must lock. */
function targetOf(
  sql: string,
  db: Database,
): { table: string; kind: 'select' | 'insert' | 'update' | 'delete'; where: Expr | undefined; lock?: 'update' | 'share'; rows?: number } | null {
  const parsed = parseStatement(sql, db);
  if (!parsed.ok) return null;
  const ast = parsed.ast;
  // The stored table, not an alias for it (plan.md §27.5 S7): a lock is on what is stored.
  if (ast.kind === 'select') {
    return { table: baseTableOf(ast.from), kind: 'select', where: ast.where, ...(ast.lock ? { lock: ast.lock.mode } : {}) };
  }
  if (ast.kind === 'insert') return { table: baseTableOf(ast.into), kind: 'insert', where: undefined, rows: insertRowsOf(ast).length };
  if (ast.kind === 'update') return { table: baseTableOf(ast.table), kind: 'update', where: ast.where };
  if (ast.kind === 'delete') return { table: baseTableOf(ast.from), kind: 'delete', where: ast.where };
  return null;
}

/** Index keys in index order: column by column, a shorter key first when it is a prefix of the longer. */
function compareKeys(a: readonly SqlValue[], b: readonly SqlValue[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const c = compareValues(a[i] ?? null, b[i] ?? null);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

/** An index a gap is in. `name` is `''` for a table with no index at all. */
interface GapIndex {
  name: string;
  columns: string[];
  unique: boolean;
}

/** What a statement's index lookup or range asks of an index: equalities on its leading columns, then bounds on the next. */
interface KeyRange {
  prefix: SqlValue[];
  bounds: { op: '<' | '>' | '<=' | '>='; value: SqlValue }[];
}

const SCAN_OPS = new Set(['SeqScan', 'IndexScan', 'IndexOnlyScan', 'IndexRangeScan']);

/** The scan a statement's plan reads its table with. */
function scanOf(run: RunResult): PlanNode | null {
  const walk = (n: PlanNode | null | undefined): PlanNode | null => {
    if (!n) return null;
    if (SCAN_OPS.has(n.op)) return n;
    for (const child of n.children ?? []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  return walk(finalPlan(run.events));
}

/** The part of `where` an index on `index.columns` answers: the lookup's equalities, and a range scan's bounds. */
function rangeOf(index: GapIndex, where: Expr, ranged: boolean): KeyRange {
  const parts = conjuncts(where);
  const prefix: SqlValue[] = [];
  for (const column of index.columns) {
    const value = parts.map((c) => equalityOn(c, column)).find((v) => v !== undefined);
    if (value === undefined) break;
    prefix.push(value);
  }
  const column = index.columns[prefix.length];
  const bounds = ranged && column !== undefined ? parts.flatMap((c) => rangeOn(c, column) ?? []) : [];
  return { prefix, bounds };
}

/** Where `key` sits against `range`: before it (-1), in it (0), or after it (1). The keys in it are contiguous. */
function positionIn(key: readonly SqlValue[], range: KeyRange): -1 | 0 | 1 {
  for (let i = 0; i < range.prefix.length; i += 1) {
    const c = compareValues(key[i] ?? null, range.prefix[i] ?? null);
    if (c !== 0) return c < 0 ? -1 : 1;
  }
  const v = key[range.prefix.length] ?? null;
  for (const { op, value } of range.bounds) {
    const c = compareValues(v, value);
    if ((op === '>' || op === '>=') && (c < 0 || (c === 0 && op === '>'))) return -1;
  }
  for (const { op, value } of range.bounds) {
    const c = compareValues(v, value);
    if ((op === '<' || op === '<=') && (c > 0 || (c === 0 && op === '<'))) return 1;
  }
  return 0;
}

export function runSchedule(
  schedule: readonly ScheduleStep[],
  db: Database,
  options: EngineOptions = DEFAULT_ENGINE_OPTIONS,
  locking?: LockingOptions,
): ScheduleResult {
  const steps = schedule.slice(0, MAX_SCHEDULE_STEPS);
  const transactions = new Map<string, Transaction>();
  const sessionOrder: string[] = [];
  let nextNumber = 1;
  let current = db;
  const results: ScheduleStepResult[] = [];

  // Locking state. Everything below is inert when `locking` is undefined.
  let locks: LockTableState = emptyTable();
  const labels = new Map<string, string>();
  const labelOf = (resource: string): string => labels.get(resource) ?? resource;
  const blocked = new Map<string, Pending>();
  const queued = new Map<string, Queued[]>();
  let deadlocks = 0;
  const defaultIsolation: IsolationLevel = locking?.isolation ?? 'repeatable-read';
  const predicates: PredicateLock[] = [];
  let nextPredicate = 1;
  // A row keeps one identity through every update, so a row lock outlives the object that was replaced under it.
  const rowIds = new WeakMap<Row, number>();
  let nextRowId = 1;
  const ridOf = (row: Row): number => {
    let id = rowIds.get(row);
    if (id === undefined) {
      id = nextRowId;
      nextRowId += 1;
      rowIds.set(row, id);
    }
    return id;
  };

  // Row identity survives an update. A different row can later occupy the same physical slot.
  const slots = new Map<number, number>();
  const slotOf = (row: Row): number => slots.get(ridOf(row)) ?? ridOf(row);
  // A row also has a home page, the one it was made on: a slotted heap does not slide the rows behind a deleted one
  // forward, and a page lock has to follow the row, not whichever position a later delete pushes it into.
  const homePages = new Map<number, number>();
  for (const table of Object.values(db.tables)) {
    table.rows.forEach((row, at) => {
      slots.set(ridOf(row), at);
      homePages.set(ridOf(row), Math.floor(at / options.rowsPerPage));
    });
  }
  const homeOf = (row: Row): number => homePages.get(ridOf(row)) ?? 0;

  // MVCC state (plan.md §25.4 D4). Inert unless `locking.mvcc`.
  const optimistic = locking?.protocol === 'optimistic';
  const timestamped = locking?.protocol === 'timestamp';
  const mvcc = locking?.mvcc === true || optimistic;
  const currentWrites = mvcc && !optimistic && locking?.currentWrites === true;
  // Serializable snapshot isolation (plan.md §28.5 Q2). Inert unless `locking.ssi`.
  const ssi = mvcc && !optimistic && !currentWrites && locking?.ssi === true;
  const ssiTxns: SsiTxn[] = [];
  /** The open SSI record of each session's transaction. */
  const ssiOpen = new Map<string, SsiTxn>();
  // After an early refusal the rest of that transaction must not run as autocommit.
  const failedPivots = new Set<string>();
  let ssiClock = 0;
  let nextReadOnly = -1;
  /** Every rw edge once, keyed `from>to`, with the record it formed at. */
  const ssiEdges = new Map<string, { edge: RwEdge; step: number }>();
  const ssiLabel = (id: number): string => ssiTxns.find((t) => t.id === id)?.label ?? `T${String(id)}`;
  /** Whether a statement writes: the three that do are the ones a current read applies to. */
  const writesRows = (text: string): boolean => /^\s*(update|delete|insert)\b/i.test(text);
  const rowLevel = mvcc || timestamped || locking?.granularity === 'row';
  // Next-key locking (plan.md §27.5 T3): row locks only, and only where reads take locks.
  // Under versions, only with InnoDB's current-read writes (plan.md §28.5 Q5): its locking statements take them, and
  // its plain reads stay snapshot reads that lock nothing.
  const nextKey =
    locking?.nextKey === true && !timestamped && (mvcc ? currentWrites : locking.granularity === 'row');
  /** Every row image a write has made, per table: with the start, every key an index has ever held (`keysEver`). */
  const writtenRows = new Map<string, Row[]>();
  /** What each gap resource is, for the leaf view: its table, its index, and the key it sits below (null: above the last). */
  const gapInfo = new Map<string, { table: string; index: string; before: SqlValue[] | null }>();
  /** The gaps a session held S on when its insert asked for X there, kept across a wait, to be handed back after. */
  const gapStash = new Map<string, Set<string>>();
  // Timestamp ordering: the newest timestamp that read and that wrote each row, by row identity.
  const stamps = new Map<number, { read: number; write: number }>();
  // Timestamp ordering: what a row looked like before a transaction changed or removed it, and that transaction's
  // timestamp. A row that is gone cannot be stamp-checked, so an older transaction whose WHERE would have matched
  // the old image is refused against this instead.
  const graveyard: { table: string; image: Row; written: number }[] = [];
  // And what each timestamped statement asked of its table, so a row that did not exist then — a phantom — can be
  // refused too: an older transaction may not now add a row that a younger one's WHERE would have picked up.
  const predicateReads: { table: string; where: Expr | undefined; ts: number }[] = [];
  let template = db;
  const committedXids = new Set<number>([0]);
  const abortedXids = new Set<number>();
  const openXids = new Set<number>();
  const store: Version[] = [];
  let nextOrder = 1;
  if (mvcc) {
    for (const [name, table] of Object.entries(db.tables)) {
      for (const row of table.rows) {
        store.push({ rid: ridOf(row), table: name, row, xmin: 0, xmax: null, order: nextOrder });
        nextOrder += 1;
      }
    }
  }
  /** Everything committed or still open: the database as it stands, uncommitted changes included. */
  const latest = (): Database => viewOf(template, store, new Set([...committedXids, ...openXids]), -1);
  /** What a statement of `txn` sees: a fresh snapshot per statement, or the transaction's own from its first statement. */
  const snapshotFor = (txn: Transaction | undefined, level: IsolationLevel): Set<number> => {
    const now = new Set(committedXids);
    if (!txn || level === 'read-committed' || level === 'read-uncommitted') return now;
    txn.snapshot ??= now;
    return txn.snapshot;
  };
  const versionRows = (): VersionRow[] =>
    store.map((v) => ({
      table: v.table,
      rid: v.rid,
      row: v.row,
      xmin: v.xmin,
      xmax: v.xmax,
      creator: committedXids.has(v.xmin) ? 'committed' : abortedXids.has(v.xmin) ? 'aborted' : 'in-progress',
      live: !abortedXids.has(v.xmin) && (v.xmax === null || abortedXids.has(v.xmax)),
    }));
  const openSnapshots = (): Set<number>[] =>
    [...transactions.values()].filter((t) => t.xid > 0).map((t) => t.snapshot ?? new Set(committedXids));
  const deadVersions = (): Version[] =>
    store.filter((v) => isDead(v, committedXids, abortedXids, openSnapshots()));
  const pagesFor = (versions: readonly Version[]): number => {
    const perTable = new Map<string, number>();
    for (const v of versions) perTable.set(v.table, (perTable.get(v.table) ?? 0) + 1);
    let pages = 0;
    for (const count of perTable.values()) pages += Math.ceil(count / options.rowsPerPage);
    return pages;
  };

  const othersOpenLog = (session: string): Logged[] =>
    [...transactions.entries()].filter(([name]) => name !== session).flatMap(([, t]) => t.log);

  const snapshots = (): SessionSnapshot[] =>
    sessionOrder.map((session) => {
      const txn = transactions.get(session);
      return {
        session,
        transaction: txn?.number ?? null,
        uncommitted: txn?.log.length ?? 0,
        waiting: blocked.has(session),
        xid: mvcc ? (txn?.xid ?? null) : null,
      };
    });

  const lockRows = (): LockRow[] => {
    if (!locking) return [];
    const keys = new Set([...Object.keys(locks.holders), ...Object.keys(locks.waiters)]);
    return [...keys]
      .map((key) => ({
        resource: labelOf(key),
        holders: (locks.holders[key] ?? []).map((h) => ({ session: h.transaction, mode: h.mode })),
        waiters: (locks.waiters[key] ?? []).map((w) => ({ session: w.transaction, mode: w.mode })),
      }))
      .filter((row) => row.holders.length > 0 || row.waiters.length > 0);
  };

  function record(
    step: Queued,
    kind: StepKind,
    phase: StepPhase,
    parts: Partial<Pick<ScheduleStepResult, 'run' | 'rows' | 'error' | 'notes' | 'anomalies' | 'waitingOn' | 'safeSnapshot' | 'saw'>> & {
      /** The table as the acting session saw it, when that is not simply the latest state (MVCC). */
      view?: Database;
    },
  ): void {
    results.push({
      index: step.index,
      session: step.session,
      sql: step.sql,
      kind,
      phase,
      ...(parts.run ? { run: parts.run } : {}),
      rows: parts.rows ?? [],
      ...(parts.error === undefined ? {} : { error: parts.error }),
      notes: parts.notes ?? [],
      anomalies: parts.anomalies ?? [],
      ...(parts.safeSnapshot ? { safeSnapshot: parts.safeSnapshot } : {}),
      ...(parts.waitingOn ? { waitingOn: parts.waitingOn } : {}),
      after: parts.view ?? current,
      ...(parts.saw ? { saw: parts.saw } : {}),
      sessions: snapshots(),
      locks: lockRows(),
      ...(nextKey ? { keyLocks: keyLockRows() } : {}),
      versions: mvcc ? versionRows() : [],
    });
  }

  /**
   * The multi-granularity protocol (plan.md §27.5 T2): before a lock on a page or a row, an intention lock on each
   * resource above it, the table first — IS above a shared lock, IX above an exclusive one. A leaf a table lock this
   * transaction already holds covers is not asked for again; and past `escalateAt` leaf locks on one table, the leaves
   * become one lock on the table (`escalated` names it, so the finer locks can be let go once it is granted).
   */
  function hierarchical(session: string, sql: string, leaves: Need[], db: Database): { needs: Need[]; escalated: Need[] } {
    const multi = Object.keys(db.tables).length > 1;
    const tableKey = (table: string) => `${table}/table`;
    const target = targetOf(sql, current);
    const out = new Map<string, Need>();
    const ask = (need: Need): void => {
      const had = out.get(need.key);
      out.set(need.key, had ? { ...had, mode: combine(had.mode, need.mode) } : need);
    };
    const intent = (mode: LockMode): LockMode => (mode === 'exclusive' ? 'intention-exclusive' : 'intention-shared');
    const parse = (key: string) => {
      const m = /^(.+)\/(row|page)\/(\d+)$/.exec(key);
      if (m) return { table: m[1]!, level: m[2] as 'row' | 'page' | 'gap', id: Number(m[3]) };
      // A gap (plan.md §27.5 T3) is in an index, not on a page: its intention goes on the table alone.
      const gap = gapInfo.get(key);
      return gap ? { table: gap.table, level: 'gap' as const, id: -1 } : null;
    };
    const covered = (table: string, mode: LockMode) => holds(locks, session, tableKey(table), mode === 'exclusive' ? 'exclusive' : 'shared');

    // Escalation: how many leaf locks — rows, or pages at page granularity — this transaction would hold on each table,
    // counting what it holds already. The intention locks above them are not leaves.
    const leafLevel = rowLevel ? 'row' : 'page';
    const byTable = new Map<string, { keys: Set<string>; mode: LockMode }>();
    const count = (table: string, key: string, mode: LockMode) => {
      const t = byTable.get(table) ?? { keys: new Set<string>(), mode: 'shared' as LockMode };
      t.keys.add(key);
      t.mode = combine(t.mode, mode);
      byTable.set(table, t);
    };
    for (const leaf of leaves) {
      const at = parse(leaf.key);
      if (at?.level === leafLevel) count(at.table, leaf.key, leaf.mode);
    }
    for (const held of heldBy(locks, session)) {
      const at = parse(held.resource);
      if (at?.level === leafLevel && byTable.has(at.table)) count(at.table, held.resource, held.mode);
    }
    const escalated: Need[] = [];
    if (locking?.escalateAt !== undefined) {
      for (const [table, t] of byTable) {
        if (t.keys.size <= locking?.escalateAt || covered(table, t.mode)) continue;
        escalated.push({ key: tableKey(table), label: `the table ${table}`, mode: t.mode === 'exclusive' ? 'exclusive' : 'shared' });
      }
    }
    const isEscalated = (table: string) => escalated.some((e) => e.key === tableKey(table));

    // An INSERT under row locks says its intention on the table before it writes; its new row is locked once it exists.
    if (target?.kind === 'insert' && rowLevel && !isEscalated(target.table)) {
      ask({ key: tableKey(target.table), label: `the table ${target.table}`, mode: 'intention-exclusive' });
    }
    for (const e of escalated) ask(e);
    const rest: Need[] = [];
    for (const leaf of leaves) {
      const at = parse(leaf.key);
      if (!at) {
        rest.push(leaf);
        continue;
      }
      if (isEscalated(at.table) || covered(at.table, leaf.mode)) continue;
      ask({ key: tableKey(at.table), label: `the table ${at.table}`, mode: intent(leaf.mode) });
      if (at.level === 'row') {
        const page = homePages.get(at.id) ?? 0;
        ask({
          key: `${at.table}/page/${String(page)}`,
          label: multi ? `page ${String(page)} of ${at.table}` : `page ${String(page)}`,
          mode: intent(leaf.mode),
        });
      }
      rest.push(leaf);
    }
    // The table first, then each page, then the leaves — top down, as the protocol asks.
    const tables = [...out.values()].filter((n) => n.key.endsWith('/table'));
    const pages = [...out.values()].filter((n) => !n.key.endsWith('/table'));
    return { needs: [...tables, ...pages, ...rest], escalated };
  }

  /** The locks a statement needs, in the order it will ask: what it reads is shared, what it changes is exclusive. */
  function footprint(sql: string, run: RunResult, db: Database): Need[] {
    const target = targetOf(sql, current);
    if (!target) return [];
    const table = db.tables[target.table];
    if (!table) return [];
    const rowsPerPage = options.rowsPerPage;
    const heapPages = Math.ceil(table.rows.length / rowsPerPage);
    const multi = Object.keys(db.tables).length > 1;
    const pageLabel = (n: number) => (multi ? `page ${String(n)} of ${target.table}` : `page ${String(n)}`);
    // A locking read's FOR UPDATE takes X, as a write would (plan.md §28.5 Q5) — where the protocol takes locks at all.
    const writes = target.kind !== 'select' || (target.lock === 'update' && !optimistic && !timestamped);

    // The pages the statement touched, from the engine's own lock events — the same ones the Locks panel draws. Index
    // pages come after the heap and are latched, not locked; only the data pages are a transaction's to hold.
    const pages = new Map<number, LockMode>();
    for (const event of run.events) {
      if (event.stage !== 'lock' || event.action !== 'acquire') continue;
      if (event.pageId >= heapPages) continue;
      if (pages.get(event.pageId) !== 'exclusive') pages.set(event.pageId, event.mode);
    }
    if (target.kind === 'insert') {
      // The pages the new rows land on: the last one while it has room, then fresh ones.
      pages.clear();
      for (let i = 0; i < (target.rows ?? 1); i += 1) pages.set(Math.floor((table.rows.length + i) / rowsPerPage), 'exclusive');
    }

    // What other open transactions have deleted or re-keyed is gone from the table but not yet from the world: its old
    // image still counts, and still sits where it was, until that transaction ends. Without this a lookup for such a
    // row finds nothing, touches no page, takes no lock, and reads a deletion nobody has committed.
    const tombstones: { row: Row; page: number }[] = [];
    for (const open of transactions.values()) {
      for (const { entry } of open.log) {
        if (entry.table !== target.table) continue;
        if (entry.kind === 'delete') tombstones.push({ row: entry.row, page: Math.floor(entry.index / rowsPerPage) });
        if (entry.kind === 'update') {
          const at = table.rows.indexOf(entry.after);
          if (at >= 0) tombstones.push({ row: entry.before, page: Math.floor(at / rowsPerPage) });
        }
      }
    }

    if (!rowLevel) {
      const all = opaque(target.where);
      // The positions the engine touched, turned into the pages their rows were made on.
      const homes = new Map<number, LockMode>();
      const note = (page: number, mode: LockMode): void => {
        if (homes.get(page) !== 'exclusive') homes.set(page, mode);
      };
      if (target.kind === 'insert') {
        for (const [pageId, mode] of pages) note(pageId, mode);
      } else {
        const heap = buildHeap(table, rowsPerPage);
        for (const [pageId, mode] of pages) {
          const resident = heap.pages[pageId]?.rows ?? [];
          if (resident.length === 0) note(pageId, mode);
          for (const row of resident) note(homeOf(row), mode);
        }
        for (const stone of tombstones) {
          if (!all && !passes(target.where, stone.row)) continue;
          note(homeOf(stone.row), writes ? 'exclusive' : 'shared');
        }
      }
      return [...homes.entries()].map(([pageId, mode]) => ({
        key: `${target.table}/page/${String(pageId)}`,
        label: pageLabel(pageId),
        mode,
      }));
    }

    // Row granularity: the rows the statement *examines*. A scan reads every row on the pages it visits, so every one
    // of them is locked (shared, or exclusive for a row it then changes); an index lookup fetches only the rows that
    // match. An insert has no existing row to lock — it takes its own once it has one.
    if (target.kind === 'insert') return [];
    let unresolved = false;
    if (target.where) {
      walkExpr(target.where, (e) => {
        if ((e.kind === 'in' && e.subquery) || e.kind === 'exists') unresolved = true;
      });
    }
    const scanned = run.events.some((e) => e.stage === 'execute' && e.op === 'SeqScan');
    const first = table.columns[0];
    const needs = new Map<string, Need>();
    const consider = (row: Row): void => {
      // A subquery has no value until it has run; treating every row as matching is the safe reading.
      const matches = unresolved || passes(target.where, row);
      // Under versions a locking read locks the rows it returns, not the others its scan passed (plan.md §28.5 Q5).
      if ((!scanned || (mvcc && target.lock !== undefined)) && !matches) return;
      const key = `${target.table}/row/${String(ridOf(row))}`;
      const mode: LockMode = matches && writes ? 'exclusive' : 'shared';
      const value = first === undefined ? '' : String(row[first] ?? 'NULL');
      const had = needs.get(key);
      if (had?.mode === 'exclusive') return;
      needs.set(key, { key, label: `the row of ${target.table} with ${first ?? 'id'} = ${value}`, mode });
    };
    const heap = buildHeap(table, rowsPerPage);
    for (const pageId of pages.keys()) {
      for (const row of heap.pages[pageId]?.rows ?? []) consider(row);
    }
    // The old image of a row another open transaction changed or deleted (above) is locked like any other it examines.
    for (const stone of tombstones) consider(stone.row);
    return [...needs.values()];
  }

  /** True when `where` holds a subquery — `IN (SELECT …)` or `EXISTS` — which has no value until it has run: treated as matching every row. */
  function opaque(where: Expr | undefined): boolean {
    let found = false;
    if (where) {
      walkExpr(where, (e) => {
        if ((e.kind === 'in' && e.subquery) || e.kind === 'exists') found = true;
      });
    }
    return found;
  }

  /** The rows of the statement's table that its `WHERE` picks out, as the table stands now. */
  function matchedRows(sql: string, db: Database): Row[] {
    const target = targetOf(sql, current);
    const table = target ? db.tables[target.table] : undefined;
    if (!target || !table || target.kind === 'insert') return [];
    const all = opaque(target.where);
    return table.rows.filter((row) => all || passes(target.where, row));
  }

  /**
   * A write that would add a row matching a read another session is holding a predicate lock on has to wait for it:
   * the predicate is a lock the reader holds exclusively and the writer asks for shared, so writers never wait on
   * each other, only on the readers whose answer they would change (plan.md §25.4 D3, the toy predicate lock).
   */
  function predicateNeeds(session: string, sql: string, run: RunResult): Need[] {
    const target = targetOf(sql, current);
    if (!target || !run.write || (target.kind !== 'insert' && target.kind !== 'update')) return [];
    const before = current.tables[run.write.table]?.rows ?? [];
    const images = entriesOf(run.write.kind, run.write.table, before, run.write.rows, ridOf).flatMap((entry) =>
      entry.kind === 'insert' ? [entry.row] : entry.kind === 'update' ? [entry.after] : [],
    );
    return predicates
      .filter((p) => p.session !== session && p.table === target.table)
      .filter((p) => images.some((image) => p.where === undefined || opaque(p.where) || passes(p.where, image)))
      .map((p) => ({ key: p.key, label: `the rows ${p.text} that ${p.session} read`, mode: 'shared' as const }));
  }

  /** The indexes a gap can be in; a table with none keeps its rows in insert order, so its one gap is at the end. */
  function gapIndexesOf(table: string): GapIndex[] {
    const definition = template.tables[table];
    const specs = definition ? indexSpecsOf(definition) : [];
    if (specs.length === 0) return [{ name: '', columns: [], unique: false }];
    return specs.map((spec) => ({ name: indexNameOf(spec.columns), columns: spec.columns, unique: spec.unique === true }));
  }

  /** The index a full scan walks, as InnoDB walks its clustered one: the table's first unique index, else its first. */
  function primaryOf(table: string): GapIndex {
    const all = gapIndexesOf(table);
    return all.find((i) => i.unique) ?? all[0]!;
  }

  /**
   * Every key `index` has held since the schedule began, in index order. A deleted key stays, so a gap never widens
   * out from under a lock on it when the key above it goes; InnoDB gets the same by handing a purged key's gap locks
   * to the key above it.
   */
  function keysEver(table: string, index: GapIndex): SqlValue[][] {
    const seen = new Map<string, SqlValue[]>();
    for (const row of [...(db.tables[table]?.rows ?? []), ...(writtenRows.get(table) ?? [])]) {
      const key = keyValuesOf(row, index.columns);
      if (key[0] === null) continue;
      seen.set(JSON.stringify(key), key);
    }
    return [...seen.values()].sort(compareKeys);
  }

  /** The lock resource for the gap below `before` in `index` (`null`: above its last key), named for the lock lists. */
  function gapNeed(table: string, index: GapIndex, before: SqlValue[] | null, mode: LockMode): Need {
    const key = `${table}/gap/${index.name}/${before === null ? '+' : JSON.stringify(before)}`;
    gapInfo.set(key, { table, index: index.name, before });
    const where = `${table}.${indexLabel(index.name)}`;
    const label =
      index.name === ''
        ? `the end of ${table}, where a new row goes (it has no index)`
        : before === null
          ? `the gap above the last key in ${where}`
          : `the gap below ${lookupText(index.name, before)} in ${where}`;
    return { key, label, mode };
  }

  /** The gap a row with `key` goes into: the one below the first key above it that the index has ever held. */
  function gapFor(table: string, index: GapIndex, key: SqlValue[]): Need {
    if (index.name === '') return gapNeed(table, index, null, 'exclusive');
    const above = keysEver(table, index).find((k) => compareKeys(k, key) > 0) ?? null;
    return gapNeed(table, index, above, 'exclusive');
  }

  /** A lock on one row, named the way every row lock is. */
  function rowNeed(table: string, row: Row, mode: LockMode): Need {
    const first = template.tables[table]?.columns[0];
    return {
      key: `${table}/row/${String(ridOf(row))}`,
      label: `the row of ${table} with ${first ?? 'id'} = ${first === undefined ? '' : String(row[first] ?? 'NULL')}`,
      mode,
    };
  }

  /** The old images of rows an open transaction has deleted or changed: still in the index until it ends. */
  function stonesOf(table: string, rows: readonly Row[]): Row[] {
    const out: Row[] = [];
    for (const open of transactions.values()) {
      for (const { entry } of open.log) {
        if (entry.table !== table) continue;
        if (entry.kind === 'delete') out.push(entry.row);
        if (entry.kind === 'update' && rows.includes(entry.after)) out.push(entry.before);
      }
    }
    return out;
  }

  /**
   * Next-key locks (plan.md §27.5 T3), for a statement at `REPEATABLE READ` or `SERIALIZABLE`: every index record it
   * reads — S to read, X to change, the record that ends its range included — and the gap below each, and the gap above
   * the last key when it reads to the end. A full scan walks the table's first unique index, so it locks all of it. A
   * lookup of a whole unique key that finds its row locks only the row, as InnoDB's does: no other row can have that
   * key, so there is no gap to guard. Null for an `INSERT`, which reads no range.
   */
  function nextKeyFootprint(sql: string, run: RunResult, view: Database): Need[] | null {
    const target = targetOf(sql, current);
    if (!target || target.kind === 'insert') return null;
    const table = view.tables[target.table];
    if (!table) return null;
    const mode: LockMode = target.kind === 'select' && target.lock !== 'update' ? 'shared' : 'exclusive';
    // Under versions (plan.md §28.5 Q5) another open transaction's new or changed row is not in a current read's view,
    // but its record is in the index, locked by its writer: a locking statement whose range covers it waits for it.
    const pending = mvcc
      ? (latest().tables[target.table]?.rows ?? []).filter((r) => !table.rows.some((x) => ridOf(x) === ridOf(r)))
      : [];
    const rows = [...table.rows, ...pending, ...stonesOf(target.table, table.rows)];
    let index = primaryOf(target.table);
    let range: KeyRange | null = null;
    const scan = scanOf(run);
    const named = scan ? /\.(\([^.]*\)|[^.]+)$/.exec(scan.label) : null;
    if (scan && scan.op !== 'SeqScan' && named && target.where && !opaque(target.where)) {
      const name = named[1]!.replace(/^\((.*)\)$/, '$1');
      const used = gapIndexesOf(target.table).find((i) => i.name === name);
      if (used) {
        index = used;
        range = rangeOf(used, target.where, scan.op === 'IndexRangeScan');
      }
    }

    const out = new Map<string, Need>();
    const add = (need: Need) => {
      if (!out.has(need.key)) out.set(need.key, need);
    };
    const keyOf = (row: Row) => keyValuesOf(row, index.columns);
    const recordsAt = (key: readonly SqlValue[]) => {
      for (const row of rows) if (compareKeys(keyOf(row), key) === 0) add(rowNeed(target.table, row, mode));
    };
    if (index.name === '') {
      for (const row of rows) add(rowNeed(target.table, row, mode));
      add(gapNeed(target.table, index, null, 'shared'));
      return [...out.values()];
    }
    const keys = keysEver(target.table, index);
    if (range === null) {
      for (const key of keys) {
        add(gapNeed(target.table, index, key, 'shared'));
        recordsAt(key);
      }
      add(gapNeed(target.table, index, null, 'shared'));
      // A row whose leading key is NULL is not in the index, but a full scan reads it all the same.
      for (const row of rows) add(rowNeed(target.table, row, mode));
      return [...out.values()];
    }
    const examined = keys.filter((k) => positionIn(k, range) === 0);
    const after = keys.find((k) => positionIn(k, range) === 1) ?? null;
    if (index.unique && range.prefix.length === index.columns.length) {
      const hit = rows.filter((row) => compareKeys(keyOf(row), range.prefix) === 0);
      if (hit.length > 0) {
        for (const row of hit) add(rowNeed(target.table, row, mode));
        return [...out.values()];
      }
      // Not there: the gap it would be in, so it cannot appear.
      add(gapNeed(target.table, index, after, 'shared'));
      return [...out.values()];
    }
    for (const key of examined) {
      add(gapNeed(target.table, index, key, 'shared'));
      recordsAt(key);
    }
    add(gapNeed(target.table, index, after, 'shared'));
    if (after !== null) recordsAt(after);
    return [...out.values()];
  }

  /**
   * An insert — or an update that moves a row's key — asks for X on the gap each new key goes into, in every index
   * (plan.md §27.5 T3): InnoDB's insert intention. It conflicts with the S gap locks other transactions hold there, so
   * the insert waits for them; two inserts into one gap do not wait for each other, because each holds it only while
   * it runs.
   */
  function intentionNeeds(run: RunResult, view: Database): Need[] {
    if (!run.write || run.write.kind === 'delete') return [];
    const table = run.write.table;
    const entries = entriesOf(run.write.kind, table, view.tables[table]?.rows ?? [], run.write.rows, ridOf);
    const out = new Map<string, Need>();
    for (const index of gapIndexesOf(table)) {
      for (const entry of entries) {
        if (entry.kind === 'delete') continue;
        const image = entry.kind === 'insert' ? entry.row : entry.after;
        const key = keyValuesOf(image, index.columns);
        if (index.name !== '' && key[0] === null) continue;
        if (entry.kind === 'update' && JSON.stringify(keyValuesOf(entry.before, index.columns)) === JSON.stringify(key)) continue;
        const need = gapFor(table, index, key);
        out.set(need.key, need);
      }
    }
    return [...out.values()];
  }

  /**
   * After the insert: each gap's X goes, back to the S the transaction held there if it held one — and then its new key
   * has split that gap in two, and the transaction's lock must still cover both halves.
   */
  function settleIntentions(session: string, intentions: readonly Need[], own: readonly Need[], images: readonly Row[]): void {
    const keep = new Set([
      ...(gapStash.get(session) ?? []),
      ...own.filter((n) => n.mode === 'shared' && gapInfo.has(n.key)).map((n) => n.key),
    ]);
    gapStash.delete(session);
    for (const need of intentions) {
      if (!holds(locks, session, need.key, 'exclusive')) continue;
      if (!keep.has(need.key)) {
        locks = release(locks, session, need.key, 'exclusive', labelOf).state;
        continue;
      }
      locks = downgrade(locks, session, need.key, 'shared', labelOf).state;
      const info = gapInfo.get(need.key)!;
      const index = gapIndexesOf(info.table).find((i) => i.name === info.index);
      if (!index || index.name === '') continue;
      for (const image of images) {
        const key = keyValuesOf(image, index.columns);
        if (key[0] === null || gapFor(info.table, index, key).key !== need.key) continue;
        const below = gapNeed(info.table, index, key, 'shared');
        labels.set(below.key, below.label);
        locks = request(locks, session, below.key, 'shared', labelOf).state;
      }
    }
  }

  /** The lock table placed on index keys and gaps, for the leaf view (plan.md §27.5 T3). */
  function keyLockRows(): KeyLock[] {
    const out: KeyLock[] = [];
    const keys = new Set([...Object.keys(locks.holders), ...Object.keys(locks.waiters)]);
    for (const key of keys) {
      const holders = (locks.holders[key] ?? []).map((h) => ({ session: h.transaction, mode: h.mode }));
      const waiters = (locks.waiters[key] ?? []).map((w) => ({ session: w.transaction, mode: w.mode }));
      if (holders.length === 0 && waiters.length === 0) continue;
      const gap = gapInfo.get(key);
      if (gap) {
        out.push({ table: gap.table, index: gap.index, key: gap.before, part: 'gap', holders, waiters });
        continue;
      }
      const m = /^(.+)\/row\/(\d+)$/.exec(key);
      if (!m) continue;
      const table = m[1]!;
      const rid = Number(m[2]);
      const rows = current.tables[table]?.rows ?? [];
      const row = [...rows, ...stonesOf(table, rows)].find((r) => ridOf(r) === rid);
      if (!row) continue;
      for (const index of gapIndexesOf(table)) {
        if (index.name === '') continue;
        out.push({ table, index: index.name, key: keyValuesOf(row, index.columns), part: 'record', holders, waiters });
      }
    }
    return out;
  }

  /** Lets go of everything `session` holds, so whatever was waiting on it can be promoted. */
  function endLocks(session: string, notes: string[]): void {
    if (!locking) return;
    gapStash.delete(session);
    const released = releaseAll(locks, session, labelOf);
    locks = forget(released.state, session);
    // Gap locks come by the dozen, so their release is told once, where the first one was (plan.md §27.5 T3).
    const gapLines = new Set([...gapInfo.keys()].map((k) => `${session}'s lock on ${labelOf(k)} is released.`));
    const told: string[] = [];
    let gaps = 0;
    let first = -1;
    for (const line of released.narration) {
      if (!gapLines.has(line)) told.push(line);
      else if (gaps++ === 0) first = told.push('') - 1;
    }
    if (first >= 0) told[first] = `${session}'s ${plural(gaps, 'gap lock')} ${gaps === 1 ? 'is' : 'are'} released.`;
    notes.push(...told);
    for (let at = predicates.length - 1; at >= 0; at -= 1) {
      if (predicates[at]!.session === session) predicates.splice(at, 1);
    }
  }

  // Ports & Grittner §4. A writer can invalidate this candidate only if it commits
  // with an outgoing edge to a transaction already visible in the candidate.
  function unsafeCandidate(writers: SsiTxn[], snapshot: Set<number>): boolean {
    return writers.some((writer) => writer.commitAt !== null &&
      [...ssiEdges.values()].some(({ edge }) => edge.from === writer.id && snapshot.has(edge.to)));
  }

  /** Resume a granted lock or a reader whose candidate can now be checked. */
  let draining = false;
  let drainAgain = false;
  function drain(): void {
    if (!locking) return;
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        for (const [session, pending] of [...blocked.entries()]) {
          let reason: 'lock' | 'safe' | 'retry' = 'lock';
          if ('writers' in pending) {
            if (pending.writers.some((w) => !w.aborted && w.commitAt === null)) continue;
            const reader = transactions.get(session)!;
            if (unsafeCandidate(pending.writers, reader.snapshot!)) {
              reader.snapshot = null;
              reason = 'retry';
            } else reason = 'safe';
          } else if (!holds(locks, session, pending.need.key, pending.need.mode)) continue;
          blocked.delete(session);
          const outcome = execute(pending, reason);
          if (outcome !== 'blocked') runQueued(session);
          drainAgain = true;
          break;
        }
      } while (drainAgain);
    } finally {
      draining = false;
    }
  }

  /** A session's steps that arrived while it was blocked, run in order until one blocks again. */
  function runQueued(session: string): void {
    const line = queued.get(session);
    while (line && line.length > 0 && !blocked.has(session)) {
      const next = line.shift()!;
      execute(next, 'queue');
    }
  }

  /** Ends `session`'s transaction by rolling it back, as a deadlock victim's is. Returns the notes. */
  function rollBackTransaction(session: string): string[] {
    gapStash.delete(session);
    const txn = transactions.get(session);
    if (!txn) return [];
    if (mvcc) {
      abortedXids.add(txn.xid);
      openXids.delete(txn.xid);
      transactions.delete(session);
      const mine = ssiOpen.get(session);
      if (mine) {
        mine.aborted = true;
        ssiOpen.delete(session);
      }
      current = latest();
      return [`${session}'s transaction T${String(txn.number)} is rolled back: its versions are now invisible to everyone.`];
    }
    const undone = undo(current, [...txn.log].sort((a, b) => b.step - a.step), slotOf);
    current = undone.db;
    transactions.delete(session);
    return [
      `${session}'s transaction T${String(txn.number)} is rolled back: ${
        undone.restored === txn.log.length
          ? `${plural(txn.log.length, 'change')} undone`
          : `${String(undone.restored)} of ${plural(txn.log.length, 'change')} undone`
      }.`,
      ...undone.notes,
    ];
  }

  const ridOfKey = (key: string): number => Number(key.slice(key.lastIndexOf('/') + 1));

  /** Every unique key a row holds, as a lock resource and in words. A key with a NULL in it never conflicts. */
  function uniqueKeysOf(table: string, row: Row): { index: string; key: string; text: string }[] {
    const definition = template.tables[table];
    if (!definition) return [];
    return indexSpecsOf(definition)
      .filter((spec) => spec.unique)
      .flatMap((spec) => {
        const values = spec.columns.map((c) => row[c] ?? null);
        if (values.some((v) => v === null)) return [];
        const index = indexNameOf(spec.columns);
        return [
          {
            index,
            key: `${table}/unique/${index}/${JSON.stringify(values)}`,
            text: `${spec.columns.join(', ')} = ${values.map(String).join(', ')}`,
          },
        ];
      });
  }

  /** The row images a write would leave behind whose unique keys are new: what must be free for it to succeed. */
  function newKeysOf(run: RunResult, db: Database): { table: string; rid: number | null; index: string; key: string; text: string }[] {
    if (!run.write) return [];
    const table = run.write.table;
    const entries = entriesOf(run.write.kind, table, db.tables[table]?.rows ?? [], run.write.rows, ridOf);
    return entries.flatMap((entry) => {
      if (entry.kind === 'delete') return [];
      const image = entry.kind === 'insert' ? entry.row : entry.after;
      const had = entry.kind === 'update' ? new Set(uniqueKeysOf(table, entry.before).map((k) => k.key)) : new Set<string>();
      const rid = entry.kind === 'update' ? ridOf(entry.before) : null;
      return uniqueKeysOf(table, image).filter((k) => !had.has(k.key)).map((k) => ({ table, rid, ...k }));
    });
  }

  /** A committed, still-live row some other row of the store already holds `key` in — whatever snapshot is asking. */
  function committedHolder(table: string, key: string, self: number | null, ignore: ReadonlySet<Version>): Version | undefined {
    return store.find(
      (v) =>
        v.table === table &&
        !ignore.has(v) &&
        v.rid !== self &&
        committedXids.has(v.xmin) &&
        (v.xmax === null || !committedXids.has(v.xmax)) &&
        uniqueKeysOf(table, v.row).some((k) => k.key === key),
    );
  }

  /** An optimistic transaction's view: what is committed, minus what it has removed, plus what it has added. */
  function workspaceView(txn: Transaction): Database {
    const ws = txn.workspace!;
    const versions: Version[] = [...store.map((v) => (ws.removed.has(v) ? { ...v, xmax: txn.xid } : v)), ...ws.pending];
    return viewOf(template, versions, new Set(committedXids), txn.xid);
  }

  /**
   * Backward validation (plan.md §25.4 D6): did any transaction commit, since this one began, a change to a row it
   * read or wrote — or to what one of its reads' predicates matches? If so what it did rested on a state that is gone.
   */
  function optimisticConflict(txn: Transaction): string | null {
    const ws = txn.workspace!;
    for (const v of store) {
      const madeAfter = committedXids.has(v.xmin) && !ws.start.has(v.xmin);
      const removedAfter = v.xmax !== null && committedXids.has(v.xmax) && !ws.start.has(v.xmax);
      if (!madeAfter && !removedAfter) continue;
      if (!ws.reads.has(v.rid) && !ws.writes.has(v.rid)) continue;
      const by = madeAfter ? v.xmin : v.xmax;
      return `a row this transaction ${ws.writes.has(v.rid) ? 'wrote' : 'read'} was changed by T${String(by)}, which committed after it began`;
    }
    // A key it is about to add may have been taken by a transaction that committed in the meantime.
    for (const pending of ws.pending) {
      for (const k of uniqueKeysOf(pending.table, pending.row)) {
        if (committedHolder(pending.table, k.key, pending.rid, ws.removed)) {
          return `the unique key ${k.text} was taken by a transaction that committed after this one began`;
        }
      }
    }
    return readConflict(txn);
  }

  /**
   * Basic timestamp ordering: an operation that arrives after a younger transaction has already read or written the
   * row is too late for the order the timestamps give, and is refused. Rows that are not there to carry a stamp are
   * covered too (a row a younger transaction removed, a phantom one it would have read), by predicate. Returns why,
   * or null (and then records the operation, so the next one is checked against it).
   */
  function timestampCheck(ts: number, needs: Need[], sql: string, written: Row[]): string | null {
    for (const need of needs) {
      const rid = ridOfKey(need.key);
      const seen = stamps.get(rid) ?? { read: 0, write: 0 };
      if (ts < seen.write) {
        return `T${String(ts)} came too late for row ${String(rid)}: a younger transaction, T${String(seen.write)}, has already written it`;
      }
      if (need.mode === 'exclusive' && ts < seen.read) {
        return `T${String(ts)} came too late to write row ${String(rid)}: a younger transaction, T${String(seen.read)}, has already read it`;
      }
    }
    // Rows that are not there to carry a stamp: ones a younger transaction has changed or removed, and ones a younger
    // transaction's WHERE would have picked up had they existed then.
    const target = targetOf(sql, current);
    if (target) {
      if (target.kind !== 'insert') {
        const any = target.where === undefined || opaque(target.where);
        const gone = graveyard.find(
          (g) => g.table === target.table && g.written > ts && (any || passes(target.where, g.image)),
        );
        if (gone) {
          return `T${String(ts)} came too late: a younger transaction, T${String(gone.written)}, has already changed or removed a row this statement would have matched`;
        }
      }
      const phantom = predicateReads.find(
        (p) =>
          p.table === target.table &&
          p.ts > ts &&
          written.some((image) => p.where === undefined || opaque(p.where) || passes(p.where, image)),
      );
      if (phantom) {
        return `T${String(ts)} came too late to write: a younger transaction, T${String(phantom.ts)}, has already read rows like ${
          target.kind === 'insert' && target.rows === 1 ? 'this one' : 'these'
        } and would have seen ${target.kind === 'insert' && target.rows === 1 ? 'it' : 'them'}`;
      }
      if (target.kind !== 'insert') predicateReads.push({ table: target.table, where: target.where, ts });
    }
    for (const need of needs) {
      const rid = ridOfKey(need.key);
      const seen = stamps.get(rid) ?? { read: 0, write: 0 };
      stamps.set(rid, {
        read: Math.max(seen.read, ts),
        write: need.mode === 'exclusive' ? Math.max(seen.write, ts) : seen.write,
      });
    }
    return null;
  }

  /**
   * SERIALIZABLE under MVCC: has anything this transaction read been changed by a transaction that committed after its
   * snapshot was taken? Re-checks every read's predicate against the version store: a row matching it that appeared,
   * or one it could see that has since been removed, means the answer it acted on is no longer the answer.
   */
  function readConflict(txn: Transaction): string | null {
    const snapshot = txn.snapshot ?? new Set(committedXids);
    for (const read of txn.readPredicates) {
      const any = read.where === undefined || opaque(read.where);
      for (const v of store) {
        if (v.table !== read.table || v.xmin === txn.xid || v.xmax === txn.xid) continue;
        if (!any && !passes(read.where, v.row)) continue;
        const appeared = committedXids.has(v.xmin) && !snapshot.has(v.xmin);
        const vanished = snapshot.has(v.xmin) && v.xmax !== null && committedXids.has(v.xmax) && !snapshot.has(v.xmax);
        if (appeared) return `a row matching ${read.where ? exprToSql(read.where) : 'a read of the whole table'} has been committed by T${String(v.xmin)} since this transaction's snapshot`;
        if (vanished) return `a row this transaction read has been changed by T${String(v.xmax)} since its snapshot`;
      }
    }
    return null;
  }

  /**
   * Serializable snapshot isolation (plan.md §28.5 Q2): records the rw edges the store shows now that were not there
   * before, at record `step`, and returns them in words.
   */
  function noteEdges(step: number, added?: RwEdge[]): string[] {
    const notes: string[] = [];
    for (const edge of rwEdges(ssiTxns, store)) {
      const key = `${String(edge.from)}>${String(edge.to)}`;
      if (ssiEdges.has(key)) continue;
      ssiEdges.set(key, { edge, step });
      added?.push(edge);
      const r = ssiLabel(edge.from);
      const w = ssiLabel(edge.to);
      notes.push(
        `rw-antidependency ${r} →rw ${w}: ${r}'s read covers ${edge.item}, and ${
          edge.how === 'created' ? `${w}'s version of it is one ${r}'s snapshot cannot see` : `${w} changed the version of it ${r}'s snapshot sees`
        } — so ${r} must come before ${w} in any serial order.`,
      );
    }
    return notes;
  }

  /** Refuse the pivot on the edge-forming statement, including a read made by another session. */
  function refusePivot(pivot: SsiTxn, cause: Queued, why: string, notes: string[]): void {
    const session = pivot.session;
    failedPivots.add(session);
    blocked.delete(session);
    notes.push(...rollBackTransaction(session));
    endLocks(session, notes);
    const own = cause.session === session;
    record(own ? cause : { session, index: cause.index, sql: 'ROLLBACK' }, own ? 'statement' : 'rollback', 'victim', {
      error: `Could not serialize access: read/write dependencies among transactions — ${why}. ${session} is rolled back.`,
      notes,
    });
  }

  /** Whether `session`'s serializable transaction must be aborted rather than commit, under SSI: why, or null. */
  function ssiConflict(session: string): string | null {
    const mine = ssiOpen.get(session);
    if (!mine) return null;
    noteEdges(results.length);
    const structure = doomed(mine, ssiTxns, rwEdges(ssiTxns, store));
    return structure ? `read/write dependencies among transactions — ${structureText(structure)}` : null;
  }

  /**
   * Runs one step now. Returns what became of it: `done`, `blocked` (waiting for a lock — it has been recorded and
   * will resume) or `victim` (a deadlock rolled it back). `resumed` marks a step that did not run when it arrived.
   */
  function execute(step: Queued, resumed: false | 'lock' | 'queue' | 'safe' | 'retry'): 'done' | 'blocked' | 'victim' {
    const { index, session, sql } = step;
    const notes: string[] = [];
    const anomalies: ScheduleAnomaly[] = [];
    const phase: StepPhase = resumed === false ? 'ran' : 'resumed';
    const txn = transactions.get(session);
    const deferrable = deferrableBegin(sql);
    const control = deferrable ? 'begin' : controlKindOf(sql);

    if (failedPivots.has(session)) {
      if (control === 'commit' || control === 'rollback' || control === 'begin') failedPivots.delete(session);
      else {
        record(step, 'statement', phase, { error: 'Transaction already aborted by SSI. End it before running another statement.' });
        return 'done';
      }
    }
    if (control === 'malformed') {
      record(step, 'statement', phase, {
        error: 'Transaction control here is BEGIN, COMMIT and ROLLBACK, with nothing after them.',
        notes: ['No effect.'],
      });
      return 'done';
    }

    if (control === 'begin') {
      if (txn) {
        notes.push(
          `${session} already has transaction T${String(txn.number)} open — BEGIN changes nothing (PostgreSQL warns the same).`,
        );
      } else {
        const asked = isolationLevelOf(sql);
        const level = asked ?? defaultIsolation;
        if (deferrable && (!ssi || level !== 'serializable')) {
          record(step, 'begin', phase, { error: 'READ ONLY DEFERRABLE requires SERIALIZABLE with SSI on MVCC.' });
          return 'done';
        }
        const number = nextNumber;
        nextNumber += 1;
        transactions.set(session, {
          number,
          xid: number,
          ...(deferrable ? { deferrable: true } : {}),
          snapshot: optimistic ? new Set(committedXids) : null,
          readPredicates: [],
          workspace: optimistic
            ? { start: new Set(committedXids), pending: [], removed: new Set(), reads: new Set(), writes: new Set() }
            : null,
          log: [],
          isolation: level,
          reads: new Map(),
          seen: new Map(),
        });
        if (mvcc) openXids.add(number);
        notes.push(
          `${session} begins transaction T${String(number)}${
            locking ? ` at ${ISOLATION_LABELS[level]}` : ''
          }${asked && !locking ? ` (it asks for ${ISOLATION_LABELS[asked]}, but with no locking the level changes nothing)` : ''}.`,
        );
      }
      record(step, 'begin', phase, { notes });
      return 'done';
    }

    if (control === 'commit') {
      if (!txn) {
        notes.push(`${session} has no transaction open — COMMIT changes nothing.`);
      } else {
        const conflict = optimistic
          ? optimisticConflict(txn)
          : mvcc && txn.isolation === 'serializable'
            ? ssi
              ? ssiConflict(session)
              : readConflict(txn)
            : null;
        if (conflict) {
          // The read the transaction acted on is stale, so it cannot commit: it is rolled back instead.
          const rolled = rollBackTransaction(session);
          endLocks(session, notes);
          record(step, 'commit', 'victim', {
            error: `Could not serialize access: ${conflict}. ${session} is rolled back.`,
            notes: [...rolled, ...notes],
          });
          drain();
          return 'victim';
        }
        notes.push(
          `${session} commits T${String(txn.number)}: its ${plural(txn.log.length, 'change')} ${
            txn.log.length === 1 ? 'is' : 'are'
          } now permanent, and visible to everyone.`,
        );
        if (optimistic && txn.workspace) {
          // Validated, so its private workspace becomes the database all at once.
          for (const v of txn.workspace.removed) v.xmax = txn.xid;
          store.push(...txn.workspace.pending);
        }
        if (mvcc) {
          committedXids.add(txn.xid);
          openXids.delete(txn.xid);
          if (optimistic) current = latest();
          const mine = ssiOpen.get(session);
          if (mine) {
            ssiClock += 1;
            mine.commitAt = ssiClock;
            ssiOpen.delete(session);
          }
        }
        transactions.delete(session);
      }
      endLocks(session, notes);
      record(step, 'commit', phase, { notes });
      drain();
      return 'done';
    }

    if (control === 'rollback') {
      if (!txn) {
        notes.push(`${session} has no transaction open — ROLLBACK changes nothing.`);
      } else if (mvcc) {
        // Nothing is undone: the transaction's versions simply stop being visible to anyone, and stay in the heap
        // as dead tuples until a VACUUM.
        notes.push(...rollBackTransaction(session));
      } else {
        const undone = undo(current, [...txn.log].sort((a, b) => b.step - a.step), slotOf);
        current = undone.db;
        const whole = undone.restored === txn.log.length;
        notes.push(
          `${session} rolls back T${String(txn.number)}: ${
            whole
              ? `${plural(txn.log.length, 'change')} undone`
              : `${String(undone.restored)} of ${plural(txn.log.length, 'change')} could be undone`
          }, newest first.`,
          ...undone.notes,
        );
        transactions.delete(session);
      }
      endLocks(session, notes);
      record(step, 'rollback', phase, { notes });
      drain();
      return 'done';
    }

    // When both edges came before OUT committed, refuse the pivot's next
    // statement as soon as the commit order is known, before it can take locks.
    const active = ssiOpen.get(session);
    if (active) {
      const danger = doomed(active, ssiTxns, rwEdges(ssiTxns, store));
      if (danger?.pivot === active) {
        refusePivot(active, step, structureText(danger), notes);
        drain();
        return 'victim';
      }
    }

    if (txn?.deferrable) {
      const parsed = parseStatement(sql, current);
      if (!parsed.ok || !((parsed.ast.kind === 'compound' && parsed.ast.members.every((m) => !m.lock)) || (parsed.ast.kind === 'select' && !parsed.ast.lock))) {
        record(step, 'statement', phase, { error: 'READ ONLY DEFERRABLE accepts only non-locking queries.' });
        return 'done';
      }
      if (resumed === 'retry') notes.push('Discarded an unsafe snapshot. A concurrent writer committed with an outgoing rw edge into it.');
      if (!txn.snapshot) {
        // Pin the candidate for VACUUM. A writer starting later cannot have missed a commit in it.
        txn.snapshot = new Set(committedXids);
        const writers = [...ssiOpen.values()];
        if (writers.length) {
          blocked.set(session, { ...step, writers });
          record(step, 'statement', 'blocked', {
            safeSnapshot: 'waiting',
            waitingOn: writers.map((w) => w.session),
            notes: [...notes, `${session} waits for a safe snapshot until ${writers.map((w) => w.label).join(', ')} finish.`],
          });
          return 'blocked';
        }
      }
      notes.push(`${session} reads a safe snapshot without SIREAD marks.`);
    }

    // VACUUM reclaims the versions no snapshot can see again. Without versions there is nothing for it to do.
    if (/^VACUUM(\s+\w+)?\s*;?\s*$/i.test(sql.trim())) {
      if (!mvcc) {
        record(step, 'statement', phase, {
          error: 'VACUUM reclaims old row versions, and there are none without MVCC.',
          notes: ['No effect.'],
        });
        return 'done';
      }
      const dead = deadVersions();
      const pagesBefore = pagesFor(store);
      for (const v of dead) store.splice(store.indexOf(v), 1);
      notes.push(
        `VACUUM removed ${plural(dead.length, 'dead version')}; the heap needs ${plural(pagesFor(store), 'page')} instead of ${String(pagesBefore)}.`,
      );
      record(step, 'statement', phase, { notes });
      return 'done';
    }

    // An ordinary statement. What it *sees* is the shared database as it stands — or, under MVCC, the versions its
    // snapshot can see, whatever else is going on.
    const isolation = txn?.isolation ?? defaultIsolation;
    // A locking read, `FOR UPDATE` or `FOR SHARE` (plan.md §28.5 Q5): it locks what it reads, where the protocol locks.
    const lockRead = locking && !optimistic && !timestamped ? targetOf(sql, current)?.lock : undefined;
    // InnoDB's current read: a write — or a locking read — at REPEATABLE READ sees what is committed now, whatever the
    // snapshot says.
    const currentRead =
      currentWrites && txn !== undefined && isolation === 'repeatable-read' && (writesRows(sql) || lockRead !== undefined);
    const viewNow = (): Database =>
      optimistic && txn?.workspace
        ? workspaceView(txn)
        : mvcc
          ? viewOf(template, store, currentRead ? new Set(committedXids) : snapshotFor(txn, isolation), txn?.xid ?? -1)
          : current;
    const view = viewNow();
    // SSI (plan.md §28.5 Q2) follows every serializable transaction from its snapshot on, and a statement outside one
    // as a transaction of its own, numbered once it is known whether it writes.
    let ssiTxn: SsiTxn | undefined;
    if (ssi && isolation === 'serializable' && !txn?.deferrable) {
      ssiTxn = txn ? ssiOpen.get(session) : undefined;
      if (!ssiTxn) {
        ssiClock += 1;
        ssiTxn = {
          id: txn ? txn.xid : 0,
          session,
          label: txn ? `T${String(txn.number)}` : `${session} (on its own)`,
          snapshot: txn ? (txn.snapshot ?? new Set(committedXids)) : new Set(committedXids),
          snapAt: ssiClock,
          commitAt: null,
          aborted: false,
          marks: [],
        };
        ssiTxns.push(ssiTxn);
        if (txn) ssiOpen.set(session, ssiTxn);
      }
    }
    const run = runQuery(sql, view, options);
    if (run.error) {
      record(step, 'statement', phase, {
        run,
        error: run.error.message,
        notes: [txn ? `No effect, and T${String(txn.number)} stays open.` : 'No effect.'],
      });
      return 'done';
    }

    if (lockRead && mvcc) {
      const clause = `FOR ${lockRead.toUpperCase()}`;
      notes.push(
        currentRead
          ? `${session}'s ${clause} is a current read: it reads what is committed now, not its snapshot, and locks what it reads.`
          : `${session}'s ${clause} locks each row it returns${
              txn && (isolation === 'repeatable-read' || isolation === 'serializable')
                ? ', and a row a committed transaction has changed since its snapshot cannot be locked: that is a conflict'
                : ''
            }.`,
      );
    }

    // Under locking, take every lock the statement needs before it runs, holding each to the end of the transaction.
    let needs: Need[] = [];
    let escalated: Need[] = [];
    let intentions: Need[] = [];
    const heldShared = new Set<string>();
    if (locking) {
      // Next-key locks at REPEATABLE READ and above (plan.md §27.5 T3); below that, InnoDB locks no gaps.
      const ranged =
        nextKey && (isolation === 'repeatable-read' || isolation === 'serializable') ? nextKeyFootprint(sql, run, view) : null;
      needs = ranged ?? footprint(sql, run, view);
      if (optimistic && txn?.workspace) {
        for (const n of needs) (n.mode === 'exclusive' ? txn.workspace.writes : txn.workspace.reads).add(ridOfKey(n.key));
      }
      if (timestamped) {
        // The operations are checked against the timestamps, in the order the statement makes them. An autocommit
        // statement is a transaction of its own, and the youngest so far.
        const ts = txn ? txn.number : nextNumber;
        const written = run.write
          ? [...(run.write.kind === 'insert' ? [] : matchedRows(sql, view)), ...(run.write.kind === 'delete' ? [] : run.rows)]
          : [];
        const violation = timestampCheck(ts, needs, sql, written);
        if (violation) {
          const rolled = txn ? rollBackTransaction(session) : [];
          record(step, 'statement', 'victim', {
            run,
            error: `Timestamp ordering violated: ${violation}.${txn ? ` ${session} is aborted.` : ''}`,
            notes: rolled,
          });
          return 'victim';
        }
      }
      // These two never wait: whatever they must refuse, they refuse (or defer to commit) instead.
      if (optimistic || timestamped) needs = [];
      // READ UNCOMMITTED reads without asking anyone, and so does every reader under MVCC. Writes still take their
      // exclusive locks — and, under next-key locking, the gaps of the range they scanned (plan.md §28.5 Q5). A
      // locking read takes every lock it reads under, whatever the level.
      if ((mvcc || isolation === 'read-uncommitted') && lockRead === undefined) {
        needs = needs.filter((n) => n.mode === 'exclusive' || (nextKey && writesRows(sql) && gapInfo.has(n.key)));
      }
      // Under MVCC another transaction's uncommitted row is invisible, so a duplicate of its key would go unnoticed:
      // a write that adds a unique key waits for whoever else is adding it, as a real unique index makes it.
      if (mvcc && !optimistic) {
        for (const k of newKeysOf(run, view)) {
          needs.push({ key: k.key, label: `the unique key ${k.text} of ${k.table}`, mode: 'exclusive' });
        }
      }
      // Any write waits for a predicate another session is holding that it would change, whatever level the writer
      // runs at: a lock is not optional for the one it is taken against.
      if (!mvcc) needs = [...needs, ...predicateNeeds(session, sql, run)];
      // And under next-key locking, for the gap each new key goes into, last — at every level, for the same reason.
      if (nextKey) {
        intentions = intentionNeeds(run, view);
        if (intentions.length > 0 && !gapStash.has(session)) {
          const own = heldBy(locks, session).filter((h) => h.mode === 'shared' && gapInfo.has(h.resource));
          gapStash.set(session, new Set(own.map((h) => h.resource)));
        }
        needs = [...needs, ...intentions];
      }
      // Intention locks above every page and row lock, and escalation past the threshold (plan.md §27.5 T2).
      const layered = hierarchical(session, sql, needs, view);
      needs = layered.needs;
      escalated = layered.escalated;
      for (const n of needs) {
        if (n.mode === 'shared' && holds(locks, session, n.key, 'shared')) heldShared.add(n.key);
      }
      // Gap locks come by the dozen, so they are told once, not one by one (plan.md §27.5 T3).
      const gapsTaken = new Set<string>();
      const tellGaps = (): void => {
        if (gapsTaken.size === 0) return;
        const where = [...new Set([...gapsTaken].map((k) => gapInfo.get(k)!).map((g) => `${g.table}.${indexLabel(g.index)}`))];
        notes.push(
          `${session} also locks ${plural(gapsTaken.size, 'gap')} in ${where.join(' and ')} — below each key it read, and the one just past them — so no other transaction can insert a row into the range it read.`,
        );
        gapsTaken.clear();
      };
      for (const need of needs) {
        labels.set(need.key, need.label);
        const outcome = request(locks, session, need.key, need.mode, labelOf);
        locks = outcome.state;
        const gap = gapInfo.has(need.key);
        if (outcome.kind === 'granted') {
          if (gap && need.mode === 'shared') gapsTaken.add(need.key);
          else if (gap) notes.push(`${session}'s insert goes into ${need.label}, which no other transaction has locked.`);
          else notes.push(...outcome.narration);
        }
        if (outcome.kind === 'granted' || outcome.kind === 'already-held') continue;
        tellGaps();

        if (outcome.kind === 'blocked') {
          blocked.set(session, { ...step, need });
          record(step, 'statement', 'blocked', {
            notes: [
              ...notes,
              ...outcome.narration,
              ...(gap && need.mode === 'exclusive'
                ? ['An insert waits for every lock another transaction holds on the gap it goes into: that is how a next-key lock keeps a phantom out.']
                : []),
            ],
            waitingOn: outcome.waitingOn ?? [],
          });
          return 'blocked';
        }

        if (outcome.kind === 'deadlock') {
          deadlocks += 1;
          const victim = outcome.victim!;
          const cycle = outcome.cycle?.join(' → ') ?? '';
          if (victim === session) {
            // The requester is the youngest in the cycle: it is the one rolled back.
            const rolled = rollBackTransaction(session);
            locks = forget(locks, session);
            record(step, 'statement', 'victim', {
              error: `Deadlock: ${cycle} — ${session} was rolled back to break it.`,
              notes: [...notes, ...outcome.narration, ...rolled],
            });
            drain();
            return 'victim';
          }

          // Another session was chosen: its blocked statement fails and its transaction is rolled back.
          const killed = blocked.get(victim);
          blocked.delete(victim);
          const rolled = rollBackTransaction(victim);
          locks = forget(locks, victim);
          if (killed) {
            record(killed, 'statement', 'victim', {
              error: `Deadlock: ${cycle} — ${victim} was rolled back to break it.`,
              notes: [...outcome.narration, ...rolled],
            });
          } else {
            notes.push(...outcome.narration, ...rolled);
          }
          // The victim's own waiting steps may now run, and they change the table. What this statement worked out
          // before that is stale, so it starts again against what is there now: the locks it has already taken are
          // still held, and any it still lacks are asked for afresh.
          runQueued(victim);
          return execute(step, resumed);
        }
      }
      tellGaps();
    }

    // An escalated table lock is held now: the row and page locks it covers go (plan.md §27.5 T2).
    for (const e of escalated) {
      const table = e.key.slice(0, -'/table'.length);
      const finer = heldBy(locks, session).filter(
        (h) => h.resource.startsWith(`${table}/row/`) || h.resource.startsWith(`${table}/page/`) || h.resource.startsWith(`${table}/gap/`),
      );
      for (const h of finer) locks = release(locks, session, h.resource, h.mode, labelOf).state;
      notes.push(
        `${session} would hold more than ${String(locking?.escalateAt)} locks on ${table}, so it escalates: it holds ${modePhrase(e.mode)} lock on the whole table instead, and lets its ${plural(finer.length, 'finer lock')} go.`,
      );
    }

    // A locking read of a snapshot (PostgreSQL's, plan.md §28.5 Q5) cannot lock a row a transaction committed a change
    // to after the snapshot: the row it would lock is not the one it read. First committer wins, as for a write.
    if (lockRead && mvcc && !currentWrites && txn && (isolation === 'repeatable-read' || isolation === 'serializable')) {
      const changed = matchedRows(sql, view).some((row) => {
        const version = store.find((v) => v.row === row);
        return version !== undefined && version.xmax !== null && version.xmax !== txn.xid && committedXids.has(version.xmax);
      });
      if (changed) {
        const rolled = rollBackTransaction(session);
        endLocks(session, notes);
        record(step, 'statement', 'victim', {
          run,
          error: `Could not serialize access due to a concurrent update: a row this FOR ${lockRead.toUpperCase()} read was changed by a transaction that committed after its snapshot. ${session} is rolled back.`,
          notes: [...rolled, ...notes],
        });
        drain();
        return 'victim';
      }
    }

    // Holding the key's lock, check the key against everything committed, whatever the snapshot — a unique index
    // does not look at a snapshot.
    if (mvcc && !optimistic && run.write) {
      const duplicate = newKeysOf(run, view)
        .map((k) => ({ k, holder: committedHolder(k.table, k.key, k.rid, new Set()) }))
        .find((x) => x.holder !== undefined);
      if (duplicate) {
        notes.push(txn ? `No effect, and T${String(txn.number)} stays open.` : 'No effect.');
        if (!txn) endLocks(session, notes);
        record(step, 'statement', phase, {
          run,
          error: `duplicate key value violates unique index ${duplicate.k.index}`,
          notes,
        });
        if (!txn) drain();
        return 'done';
      }
    }

    // The statement runs. Anything below is the same with and without locking.
    const rows: Row[] = run.rows;
    if (run.write) {
      const { table, rows: written } = run.write;
      const before = view.tables[table]?.rows ?? [];
      const entries = entriesOf(run.write.kind, table, before, written, ridOf);

      // Every key a write makes stays a key of its index for the rest of the schedule (`keysEver`).
      if (nextKey) {
        const made = entries.flatMap((e) => (e.kind === 'insert' ? [e.row] : e.kind === 'update' ? [e.after] : []));
        writtenRows.set(table, [...(writtenRows.get(table) ?? []), ...made]);
      }

      // Reconstruct available slots independently of the engine log. An open delete reserves its
      // slot until commit, including a delete made by the inserting session itself.
      const reuse = rowLevel && !mvcc && !timestamped && run.write.kind === 'insert';
      const occupied = new Set<number>();
      if (reuse) {
        for (const row of before) occupied.add(slotOf(row));
        for (const open of transactions.values()) {
          for (const { entry } of open.log) {
            if (entry.table === table && entry.kind === 'delete') occupied.add(slotOf(entry.row));
          }
        }
      }
      for (const entry of entries) {
        if (entry.kind === 'update') rowIds.set(entry.after, ridOf(entry.before));
        else if (entry.kind === 'insert') {
          let slot = reuse ? 0 : written.indexOf(entry.row);
          while (occupied.has(slot)) slot += 1;
          occupied.add(slot);
          if (reuse) slots.set(ridOf(entry.row), slot);
          homePages.set(ridOf(entry.row), Math.floor(slot / options.rowsPerPage));
        }
      }

      // First committer wins: under a snapshot, a row this statement can still see may already have been replaced by a
      // transaction that committed after the snapshot was taken. Writing over it would lose that change. (A current
      // read sees only latest versions, so it finds nothing here: that is what lets it write on top.)
      if (mvcc && !optimistic) {
        const stale = entries.find((entry) => {
          if (entry.kind === 'insert') return false;
          const was = entry.kind === 'delete' ? entry.row : entry.before;
          const version = store.find((v) => v.row === was);
          return version !== undefined && version.xmax !== null && version.xmax !== txn?.xid && committedXids.has(version.xmax);
        });
        if (stale) {
          const rolled = txn ? rollBackTransaction(session) : [];
          endLocks(session, notes);
          record(step, 'statement', 'victim', {
            run,
            error: `Could not serialize access due to a concurrent update: a row this ${
              txn ? 'transaction' : 'statement'
            } read was changed by a transaction that committed after its snapshot. ${txn ? `${session} is rolled back.` : ''}`.trim(),
            notes: [...rolled, ...notes],
          });
          drain();
          return 'victim';
        }
      }

      // A write on top of a row this transaction read, which someone else has changed since: the change is overwritten
      // by a value worked out from a stale read.
      if (txn) {
        // The transaction's own change is a legitimate reason for a repeated query to answer differently.
        txn.reads.clear();
        const lost: Row[] = [];
        for (const entry of entries) {
          if (entry.kind === 'insert') {
            txn.seen.set(ridOf(entry.row), entry.row);
            continue;
          }
          const was = entry.kind === 'delete' ? entry.row : entry.before;
          const rid = ridOf(was);
          const read = txn.seen.get(rid);
          if (read !== undefined && read !== was) lost.push(read);
          if (entry.kind === 'update') txn.seen.set(rid, entry.after);
        }
        if (lost.length > 0) {
          const against = sessionOrder.filter((name) => name !== session);
          anomalies.push({
            kind: 'lost-update',
            session,
            against,
            message: `Lost update: ${session} read ${lost.map(rowText).join(', ')} and then wrote over a row that has since been changed and committed by ${
              against.join(' or ') || 'someone else'
            }. That change is overwritten by a value worked out from the old read.`,
          });
        }
      }

      // A write to a row somebody else has changed and not committed.
      const others = othersOpenLog(session);
      const clobbered = new Set<string>();
      for (const entry of entries) {
        const touched = entry.kind === 'insert' ? undefined : entry.kind === 'delete' ? entry.row : entry.before;
        const owner = touched ? producedBy(others, touched) : undefined;
        if (owner) clobbered.add(owner.session);
      }
      if (clobbered.size > 0) {
        const against = [...clobbered];
        anomalies.push({
          kind: 'dirty-write',
          session,
          against,
          message: `Dirty write: ${session} changed a row that ${against.join(' and ')} has changed and not committed. Nothing stopped it, and if ${against.join(' or ')} rolls back, there may be nothing left to restore.`,
        });
      }

      if (optimistic && txn?.workspace) {
        // The changes stay in the transaction's workspace, which no one else can see, until it commits.
        const ws = txn.workspace;
        for (const entry of entries) {
          if (entry.kind === 'insert') {
            ws.pending.push({ rid: ridOf(entry.row), table, row: entry.row, xmin: txn.xid, xmax: null, order: nextOrder });
            nextOrder += 1;
            ws.writes.add(ridOf(entry.row));
            continue;
          }
          const was = entry.kind === 'delete' ? entry.row : entry.before;
          const own = ws.pending.findIndex((v) => v.row === was);
          const base = own >= 0 ? ws.pending[own] : store.find((v) => v.row === was);
          if (!base) continue;
          ws.writes.add(base.rid);
          if (own >= 0) ws.pending.splice(own, 1);
          else ws.removed.add(base);
          if (entry.kind === 'update') {
            ws.pending.push({ rid: base.rid, table, row: entry.after, xmin: txn.xid, xmax: null, order: base.order });
          }
        }
      } else if (mvcc) {
        // The statement's changes become versions: a deletion stamps the old one, an update stamps it and adds the
        // new one, an insert adds one. An autocommit statement is its own transaction and commits at once.
        const xid = txn ? txn.xid : nextNumber;
        if (!txn) nextNumber += 1;
        if (!txn && ssiTxn) {
          ssiTxn.id = xid;
          ssiTxn.label = `T${String(xid)}`;
        }
        for (const entry of entries) {
          if (entry.kind === 'insert') {
            store.push({ rid: ridOf(entry.row), table, row: entry.row, xmin: xid, xmax: null, order: nextOrder });
            nextOrder += 1;
            continue;
          }
          const was = entry.kind === 'delete' ? entry.row : entry.before;
          const version = store.find((v) => v.row === was);
          if (!version) continue;
          version.xmax = xid;
          if (entry.kind === 'update') {
            store.push({ rid: version.rid, table, row: entry.after, xmin: xid, xmax: null, order: version.order });
          }
        }
        if (!txn) committedXids.add(xid);
        else openXids.add(xid);
        current = latest();
      } else {
        current = withRows(current, table, reuse ? [...written].sort((a, b) => slotOf(a) - slotOf(b)) : written);
      }
      // A row this statement just made is locked by it from the first moment, which no one else could have asked for.
      if (rowLevel && txn) {
        for (const entry of entries) {
          if (entry.kind !== 'insert') continue;
          const key = `${table}/row/${String(ridOf(entry.row))}`;
          const first = current.tables[table]?.columns[0];
          labels.set(key, `the row of ${table} with ${first ?? 'id'} = ${String(first === undefined ? '' : (entry.row[first] ?? 'NULL'))}`);
          // Under a table lock it already holds, the row needs nothing more; otherwise IX on its page first.
          if (holds(locks, session, `${table}/table`, 'exclusive')) continue;
          const page = homePages.get(ridOf(entry.row)) ?? 0;
          const pageKey = `${table}/page/${String(page)}`;
          labels.set(pageKey, Object.keys(current.tables).length > 1 ? `page ${String(page)} of ${table}` : `page ${String(page)}`);
          locks = request(locks, session, pageKey, 'intention-exclusive', labelOf).state;
          locks = request(locks, session, key, 'exclusive', labelOf).state;
        }
      }
      // The insert is in: its X on each gap goes, or back to the S it had there (plan.md §27.5 T3).
      if (intentions.length > 0) {
        settleIntentions(
          session,
          intentions,
          needs,
          entries.flatMap((e) => (e.kind === 'insert' ? [e.row] : e.kind === 'update' ? [e.after] : [])),
        );
      }
      const verb = run.write.kind === 'insert' ? 'inserted' : run.write.kind === 'delete' ? 'deleted' : 'updated';
      if (txn) {
        for (const entry of entries) txn.log.push({ step: index, session, entry });
        notes.push(
          `${plural(entries.length, 'row')} ${verb} in ${table}; ${session} has ${plural(txn.log.length, 'uncommitted change')}.`,
        );
      } else {
        notes.push(`${plural(entries.length, 'row')} ${verb} in ${table}, committed at once (autocommit).`);
      }
    } else if (run.analyze) {
      const target = current.tables[run.analyze.table];
      if (target) {
        current = { tables: { ...current.tables, [run.analyze.table]: { ...target, stats: run.analyze.stats } } };
        const base = template.tables[run.analyze.table];
        if (base) template = { tables: { ...template.tables, [run.analyze.table]: { ...base, stats: run.analyze.stats } } };
      }
      notes.push(`Statistics for ${run.analyze.table} recorded.`);
    } else {
      notes.push(`${plural(rows.length, 'row')} returned.`);
      if (txn) {
        // The same question asked twice in one transaction, answered differently.
        const asked = sql.trim().replace(/\s+/g, ' ');
        const previous = txn.reads.get(asked);
        if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(rows)) {
          const against = sessionOrder.filter((name) => name !== session);
          const phantom = previous.length !== rows.length;
          anomalies.push({
            kind: phantom ? 'phantom' : 'non-repeatable-read',
            session,
            against,
            message: phantom
              ? `Phantom: ${session} ran this query twice in T${String(txn.number)} and the second answer has ${plural(rows.length, 'row')} where the first had ${String(previous.length)} — ${against.join(' or ') || 'another session'} committed a row that matches it in between.`
              : `Non-repeatable read: ${session} ran this query twice in T${String(txn.number)} and got different values — ${against.join(' or ') || 'another session'} committed a change to a row it had already read.`,
          });
        }
        txn.reads.set(asked, rows);
        for (const row of matchedRows(sql, view)) txn.seen.set(ridOf(row), row);
      }
    }

    // SERIALIZABLE under MVCC re-checks, at COMMIT, everything the transaction read.
    if (mvcc && txn && (optimistic || txn.isolation === 'serializable') && !run.analyze) {
      const target = targetOf(sql, current);
      if (target && target.kind !== 'insert') txn.readPredicates.push({ table: target.table, where: target.where });
    }

    // A second edge is decisive once OUT has committed first. When both edges
    // precede OUT's commit, the commit check remains the backstop.
    const newEdges: RwEdge[] = [];
    if (ssiTxn && !run.analyze) {
      ssiTxn.marks.push(...marksOf(sql, view, results.length));
      if (!txn) {
        // On its own it commits as it ends; one that only read has no xid, so it gets an id no xid can be.
        if (ssiTxn.id === 0) {
          ssiTxn.id = nextReadOnly;
          nextReadOnly -= 1;
        }
        ssiClock += 1;
        ssiTxn.commitAt = ssiClock;
      }
      notes.push(...noteEdges(results.length, newEdges));
      if (txn && newEdges.length) {
        const danger = doomed(ssiTxn, ssiTxns, rwEdges(ssiTxns, store));
        if (danger?.pivot === ssiTxn) {
          refusePivot(ssiTxn, step, structureText(danger), notes);
          drain();
          return 'victim';
        }
      }
    }

    // A read that would have returned something else without another session's uncommitted changes.
    const others = othersOpenLog(session);
    if (!mvcc && !run.write && !run.analyze && others.length > 0) {
      const committedView = undo(current, [...others].sort((a, b) => b.step - a.step), slotOf).db;
      const clean = runQuery(sql, committedView, options);
      if (!clean.error && JSON.stringify(clean.rows) !== JSON.stringify(rows)) {
        const against = [...new Set(others.map((l) => l.session))];
        anomalies.push({
          kind: 'dirty-read',
          session,
          against,
          message: `Dirty read: ${session} saw changes ${against.join(' and ')} has not committed. Without them this query returns ${
            clean.rows.length === 0 ? 'no rows' : clean.rows.map(rowText).join(', ')
          }; if ${against.join(' or ')} rolls back, ${session} has read data that never existed.`,
        });
      }
    }

    // The same for a write: its WHERE (or the values it computes) was answered from another session's uncommitted
    // change, so it changed what it would not have changed — or wrote what it would not have written — without it.
    if (!mvcc && run.write && others.length > 0) {
      const committedView = undo(view, [...others].sort((a, b) => b.step - a.step), slotOf).db;
      const clean = runQuery(sql, committedView, options);
      if (!clean.error && clean.write && JSON.stringify(clean.rows) !== JSON.stringify(run.rows)) {
        const against = [...new Set(others.map((l) => l.session))];
        anomalies.push({
          kind: 'dirty-read',
          session,
          against,
          message: `Dirty read: ${session}'s statement worked from changes ${against.join(' and ')} has not committed. Without them it ${
            clean.rows.length === 0 ? 'would have changed no rows' : `would have written ${clean.rows.map(rowText).join(', ')}`
          }; if ${against.join(' or ')} rolls back, ${session} has acted on data that never existed.`,
        });
      }
    }

    if (timestamped) {
      const ts = txn ? txn.number : nextNumber;
      if (run.write) {
        for (const entry of entriesOf(run.write.kind, run.write.table, view.tables[run.write.table]?.rows ?? [], run.write.rows, ridOf)) {
          if (entry.kind === 'insert') stamps.set(ridOf(entry.row), { read: ts, write: ts });
          else {
            const image = entry.kind === 'delete' ? entry.row : entry.before;
            graveyard.push({ table: run.write.table, image, written: ts });
          }
        }
      }
      if (!txn) nextNumber += 1;
    }
    if (resumed === 'lock') notes.unshift(`${session}'s statement had to wait for a lock, and now runs.`);
    if (resumed === 'queue') notes.unshift(`${session}'s step waited behind its blocked statement, and now runs.`);
    let gaveBack = false;
    if (locking && txn) {
      if (isolation === 'read-committed' && lockRead !== 'share') {
        // READ COMMITTED reads under a lock held only as long as the statement, then gives it back. A FOR SHARE keeps
        // its: holding what it read to the end is what it is for.
        let released = 0;
        for (const need of needs) {
          if (need.mode !== 'shared' || heldShared.has(need.key) || !holds(locks, session, need.key, 'shared')) continue;
          locks = release(locks, session, need.key, 'shared', labelOf).state;
          released += 1;
        }
        // And the IS locks above them (plan.md §27.5 T2): an IS stands only for shared locks below, and here none
        // outlives its statement.
        let intents = 0;
        for (const h of heldBy(locks, session)) {
          if (h.mode !== 'intention-shared') continue;
          locks = release(locks, session, h.resource, h.mode, labelOf).state;
          intents += 1;
        }
        if (released > 0) {
          gaveBack = true;
          notes.push(
            `${session} is at ${ISOLATION_LABELS[isolation]}, so it gives back the ${plural(released, 'shared lock')} this statement took${
              intents > 0 ? `, and the ${plural(intents, 'intention lock')} above them` : ''
            }.`,
          );
        }
      } else if (isolation === 'serializable' && !mvcc && !nextKey) {
        // SERIALIZABLE keeps the read's WHERE as a lock until the transaction ends, against inserts that would match.
        const target = targetOf(sql, current);
        if (target && target.kind !== 'insert') {
          const key = `${target.table}/predicate/${String(nextPredicate)}`;
          nextPredicate += 1;
          const text = target.where ? exprToSql(target.where) : 'of every row';
          labels.set(key, `the rows ${text} that ${session} read`);
          locks = request(locks, session, key, 'exclusive', labelOf).state;
          predicates.push({ key, session, table: target.table, where: target.where, text });
          notes.push(`${session} also holds a predicate lock on ${target.where ? `the rows where ${text}` : 'every row'}.`);
        }
      }
    }

    // An autocommit statement is its own transaction: its locks end with it.
    if (!txn && locking) endLocks(session, notes);
    record(step, 'statement', phase, {
      run, rows, notes, anomalies, saw: view,
      ...(mvcc ? { view: viewNow() } : {}),
      ...(txn?.deferrable ? { safeSnapshot: resumed === 'retry' ? 'retried' : 'safe' } : {}),
    });
    // A reader can supply the missing incoming edge to a different, still-open pivot.
    // Record the reader first so its SIREAD mark points at the correct step.
    if (newEdges.length) {
      for (const pivot of [...ssiOpen.values()]) {
        if (pivot === ssiTxn || !newEdges.some((e) => e.to === pivot.id || e.from === pivot.id)) continue;
        const danger = doomed(pivot, ssiTxns, rwEdges(ssiTxns, store));
        if (danger?.pivot !== pivot) continue;
        refusePivot(pivot, step, structureText(danger), [`${session} completed the dangerous structure at step ${String(index + 1)}.`]);
        runQueued(pivot.session);
      }
    }
    if ((!txn && locking) || gaveBack || newEdges.length) drain();
    return 'done';
  }

  steps.forEach((step, index) => {
    if (!sessionOrder.includes(step.session)) sessionOrder.push(step.session);
    const item: Queued = { index, session: step.session, sql: step.sql };

    // Behind a statement that is waiting for a lock, a session's later steps wait too.
    if (locking && blocked.has(item.session)) {
      const line = queued.get(item.session) ?? [];
      line.push(item);
      queued.set(item.session, line);
      const control = deferrableBegin(item.sql) ? 'begin' : controlKindOf(item.sql);
      record(item, control === 'begin' || control === 'commit' || control === 'rollback' ? control : 'statement', 'queued', {
        notes: ['writers' in blocked.get(item.session)!
          ? `${item.session} is waiting for a safe snapshot, so this step waits behind it.`
          : `${item.session} is waiting for a lock, so this step waits behind it.`],
      });
      return;
    }

    const outcome = execute(item, false);
    if (outcome !== 'blocked') runQueued(item.session);
    drain();
  });

  // What would survive a crash: the database with every still-open transaction undone.
  const stillOpen = [...transactions.keys()];
  const allOpen = [...transactions.values()].flatMap((t) => t.log).sort((a, b) => b.step - a.step);
  const committed = mvcc ? viewOf(template, store, committedXids, -1) : undo(current, allOpen, slotOf).db;
  const dead = mvcc ? deadVersions() : [];

  return {
    steps: results,
    final: current,
    committed,
    open: stillOpen,
    stuck: [...blocked.keys()],
    deadlocks,
    truncated: schedule.length > MAX_SCHEDULE_STEPS,
    snapshots: mvcc
      ? sessionOrder.map((session) => {
          const txn = transactions.get(session);
          const fresh = txn === undefined || txn.isolation === 'read-committed' || txn.isolation === 'read-uncommitted';
          return {
            session,
            xid: txn?.xid ?? null,
            committed: [...(fresh ? committedXids : (txn.snapshot ?? committedXids))].sort((a, b) => a - b),
          };
        })
      : [],
    ssi: ssi
      ? {
          marks: ssiTxns.flatMap((t) => t.marks.map((m) => ({ txn: t.label, session: t.session, text: markText(m), step: m.step }))),
          edges: [...ssiEdges.values()].map(({ edge, step }) => ({
            from: ssiLabel(edge.from),
            to: ssiLabel(edge.to),
            item: edge.item,
            how: edge.how,
            step,
          })),
        }
      : null,
    bloat: mvcc
      ? {
          dead: dead.length,
          pages: pagesFor(store),
          pagesAfterVacuum: pagesFor(store.filter((v) => !dead.includes(v))),
        }
      : null,
  };
}
