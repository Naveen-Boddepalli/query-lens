/**
 * Two sessions on one database (plan.md §29.5 N1): the Playground's sessions *A* and *B*, sharing one buffer pool and
 * one log — I2's engine log, with I3's `BEGIN`, `COMMIT` and `ROLLBACK` — and the engine's lock table deciding who
 * waits. N0 chose the shape (§29.9): a statement **waits whole**. It works out every row lock it needs before it
 * changes anything; a lock another session holds makes it wait, holding the locks it already got, and once the holder
 * ends it runs again, whole, against what is there then. Nothing runs between two pages of one statement, so there is
 * no pin or latch to contend for.
 *
 * Rule 12: two sessions are one script — every step of *A* and *B*, in the order the visitor ran them — and this
 * replays it from the database, as `runSchedule` replays a schedule. Rule 13: a statement that cannot go on is
 * *waiting*, with what it waits for, and a session's later steps queue behind it; one that would wait for ever waits
 * until the visitor ends the other session's transaction.
 *
 * What it locks follows `/tools/schedule`'s row locking (`schedule.ts`), its oracle: a shared lock on each row a
 * statement examines — every row on each page a scan visits, only the matching rows an index fetches — and an
 * exclusive one on each row it changes; `READ UNCOMMITTED` takes no read locks, `READ COMMITTED` gives its back when
 * the statement ends, `REPEATABLE READ` (the default) holds them to the end, and `SERIALIZABLE` adds a predicate lock
 * for each read's `WHERE`. A row is its slot in the engine log (`table#rid`), so a row another open transaction
 * deleted or changed still has a place, and its committed image is what a lookup is matched against. Requests go in
 * the same order and to the same lock table, so a deadlock has the same victim: the transaction that first asked for
 * a lock latest. The two share only that table: the driver, the storage and the rollback here are the engine log's.
 *
 * A statement outside `BEGIN … COMMIT` is a transaction of its own, committed when it ends (autocommit) — unlike the
 * one-session Playground, which leaves a lone write open for the *Durability* dialog. A statement that fails changes
 * nothing and leaves its transaction open.
 *
 * N4 (plan.md §29.5): the script also has the machine's steps. `CHECKPOINT` takes a fuzzy checkpoint, forcing the log;
 * `CRASH` stops the machine with both sessions as they are — open transactions, a waiting statement, the pool's dirty
 * pages and the log buffer all lost — and restarts it at once with ARIES's analysis, redo and undo, the engine log's
 * own (`engineLogOps.ts`). Every open transaction whose records reached the durable log is a loser, and undo walks all
 * of them back together, newest record first. Nothing runs while it does: the sessions start again, with nothing open.
 */

import { passes } from './exec/evaluate.ts';
import { ISOLATION_LABELS } from './isolation.ts';
import { emptyTable, forget, holds, release, releaseAll, request } from './locks/lockTable.ts';
import type { LockMode, LockTableState } from './locks/lockTable.ts';
import type { Expr } from './parser/index.ts';
import { exprToSql } from './planner/index.ts';
import { parseCellKey } from './recovery/engineLog.ts';
import type { EngineLog } from './recovery/engineLog.ts';
import { applyLogOp, databaseOfLog, engineLogKit, openEngineLog } from './recovery/engineLogOps.ts';
import type { LogOp, LogOpResult } from './recovery/engineLogOps.ts';
import type { RecoveryReport } from './recovery/wal.ts';
import { runQuery } from './runQuery.ts';
import { opaque, plural, targetOf } from './sessionsTarget.ts';
import { runVersionedSessions } from './sessionVersions.ts';
import { controlKindOf, isolationLevelOf } from './transactionControl.ts';
import type { IsolationLevel } from './transactionControl.ts';
import type { Database, EngineOptions, Row, RunResult } from './types.ts';

export type SessionName = 'A' | 'B';
export const SESSIONS: readonly SessionName[] = ['A', 'B'];
/** Who runs a step: a session, or the machine itself — `CHECKPOINT` or `CRASH` (plan.md §29.5 N4). */
export type StepActor = SessionName | 'machine';
export type MachineOp = 'checkpoint' | 'crash';

export interface SessionStep {
  session: StepActor;
  sql: string;
}

/** The machine's step a text names: `CHECKPOINT` or `CRASH`, a trailing semicolon allowed, any case. */
export function machineOpOf(sql: string): MachineOp | null {
  const text = sql.trim().replace(/;\s*$/, '').toUpperCase();
  return text === 'CHECKPOINT' ? 'checkpoint' : text === 'CRASH' ? 'crash' : null;
}

/**
 * What became of one step. `queued`: it arrived behind its session's waiting statement. `waiting`: it needs a lock
 * the other session holds. `resumed`: it ran after waiting. `victim`: a deadlock rolled its transaction back. `lost`: it
 * was waiting, or queued, when the machine crashed (plan.md §29.5 N4), and never ran.
 */
export type SessionPhase = 'ran' | 'queued' | 'waiting' | 'resumed' | 'victim' | 'lost';

export interface SessionRecord {
  /** The step's position in the script. */
  index: number;
  session: StepActor;
  sql: string;
  phase: SessionPhase;
  /** The engine's run of a statement, or of `BEGIN`/`COMMIT`/`ROLLBACK` on the log. Absent for queued and waiting. */
  run?: RunResult;
  error?: string;
  notes: string[];
  /** For `waiting`: the lock it asked for, in words, and the session holding it. */
  waitingFor?: { lock: string; holder: SessionName };
  /** For a `CRASH`: what the restart did — analysis, redo and undo. */
  recovery?: RecoveryReport;
}

/** Each thing done to the log, in order: a statement's or `BEGIN`/`COMMIT`/`ROLLBACK`'s run, or a machine operation. */
export type LoggedEvent = { kind: 'run'; run: RunResult } | { kind: 'op'; op: LogOp; result: LogOpResult };

export interface SessionsChoice {
  steal: boolean;
  force: boolean;
  /** The level a transaction runs at unless its own `BEGIN ISOLATION LEVEL …` says otherwise. */
  isolation?: IsolationLevel;
  /**
   * Rows as versions and snapshots instead of read locks (plan.md §29.5 N2, `sessionVersions.ts`): a reader takes no
   * lock, an update writes a new version on the heap, and there is no log. Off: N1's locks on the engine log.
   */
  versions?: boolean;
  /** Told of each thing done to the log, as it is done — for a test to replay them on the four-page model. */
  observe?: (event: LoggedEvent) => void;
}

/** One version on a versioned heap, for the dialog to draw (plan.md §29.5 N2). */
export interface HeapVersion {
  table: string;
  slot: number;
  page: number;
  row: Row;
  xmin: number;
  xmax: number | null;
  /** `live`: its row's newest version. `dead`: no snapshot will see it again, so `VACUUM` can take it. `old`: replaced or deleted, but a snapshot still open may see it. `aborted`: made by a transaction that rolled back. */
  state: 'live' | 'old' | 'dead' | 'aborted';
}

export interface SessionsResult {
  records: SessionRecord[];
  /** The log every step left, shared by both sessions. Absent under versions, which keep no log. */
  log?: EngineLog;
  /** Under versions: every version on the heap of each table a write has touched, in slot order. */
  heap?: HeapVersion[];
  /** What the shared database holds now, uncommitted changes included. */
  database: Database;
  locks: LockTableState;
  /** Each session's open transaction (its name in the log), or null. */
  open: Record<SessionName, { txn: string; isolation: IsolationLevel } | null>;
  /** Each session's waiting statement, if it has one: the step it is, and what it waits for. */
  waiting: Record<SessionName, SessionRecord | null>;
  deadlocks: number;
}

interface Need {
  key: string;
  label: string;
  mode: LockMode;
}

interface Pending {
  index: number;
  session: SessionName;
  sql: string;
  need?: Need;
}

interface MachineStep {
  index: number;
  session: 'machine';
  sql: string;
}

interface Predicate {
  session: SessionName;
  key: string;
  table: string;
  where: Expr | undefined;
  text: string;
}

/** Replays `script` — both sessions' steps, in the order they ran — on `db`, under one engine log. Pure. */
export function runSessions(script: readonly SessionStep[], db: Database, options: EngineOptions, choice: SessionsChoice): SessionsResult {
  if (choice.versions) return runVersionedSessions(script, db, options, choice.isolation ?? 'repeatable-read');
  const defaultIsolation = choice.isolation ?? 'repeatable-read';
  let log = openEngineLog(db, options, { steal: choice.steal, force: choice.force });
  let database = databaseOfLog(log);
  let locks = emptyTable();
  let deadlocks = 0;
  const labels = new Map<string, string>();
  const labelOf = (key: string) => labels.get(key) ?? key;
  const open: SessionsResult['open'] = { A: null, B: null };
  const blocked = new Map<SessionName, Pending & { need: Need }>();
  const queued: Record<SessionName, Pending[]> = { A: [], B: [] };
  const predicates: Predicate[] = [];
  let nextPredicate = 0;
  const records: SessionRecord[] = [];
  const waitingRecord: SessionsResult['waiting'] = { A: null, B: null };
  const other = (s: SessionName): SessionName => (s === 'A' ? 'B' : 'A');

  const observe = choice.observe ?? (() => undefined);
  const record = (step: Pending | MachineStep, phase: SessionPhase, parts: Partial<SessionRecord> = {}): SessionRecord => {
    const r: SessionRecord = { index: step.index, session: step.session, sql: step.sql, phase, notes: [], ...parts };
    records.push(r);
    return r;
  };

  /** `BEGIN`, `COMMIT` or `ROLLBACK` on the log, as `session`'s transaction — the log's one session slot is lent to it. */
  function control(kind: 'begin' | 'commit' | 'rollback', session: SessionName): RunResult {
    const lent: EngineLog = { ...log, session: open[session]?.txn ?? null };
    const run = runQuery(kind.toUpperCase(), database, options, { engineLog: { log: lent, kit: engineLogKit } });
    observe({ kind: 'run', run });
    if (run.engineLog) log = { ...run.engineLog, session: null };
    if (run.transaction?.database) database = run.transaction.database;
    return run;
  }

  // ------------------------------------------------------------------------------------------- what a statement locks

  /** The rid of each row the table holds, in table order — the log's slots. */
  const ridsOf = (table: string): number[] => log.tables[table]?.rids ?? [];

  /**
   * The rows a statement examines, each a lock (schedule.ts's row-level footprint): a scan reads every row on the pages
   * it visits — shared, or exclusive for one it changes — and an index lookup fetches only the rows that match. A row
   * the other session has deleted or changed is matched by its committed image, at its own slot. An insert has no row
   * to lock until it has one.
   */
  function footprint(session: SessionName, sql: string, run: RunResult): Need[] {
    const target = targetOf(sql, database);
    if (!target || target.kind === 'insert') return [];
    const table = database.tables[target.table];
    if (!table) return [];
    const per = options.rowsPerPage;
    const writes = target.kind !== 'select' || target.lock === 'update';
    const heapPages = Math.ceil(table.rows.length / per);
    const pages = new Set<number>();
    for (const e of run.events) if (e.stage === 'lock' && e.action === 'acquire' && e.pageId < heapPages) pages.add(e.pageId);
    const all = opaque(target.where);
    const scanned = run.events.some((e) => e.stage === 'execute' && e.op === 'SeqScan');
    const first = table.columns[0];
    const needs = new Map<string, Need>();
    const consider = (row: Row, rid: number): void => {
      const matches = all || passes(target.where, row);
      if (!scanned && !matches) return;
      const key = `${target.table}/row/${String(rid)}`;
      const mode: LockMode = matches && writes ? 'exclusive' : 'shared';
      if (needs.get(key)?.mode === 'exclusive') return;
      needs.set(key, { key, label: `the row of ${target.table} with ${first ?? 'id'} = ${first === undefined ? '' : String(row[first] ?? 'NULL')}`, mode });
    };
    const rids = ridsOf(target.table);
    for (const page of pages) {
      for (let i = page * per; i < Math.min((page + 1) * per, table.rows.length); i += 1) consider(table.rows[i]!, rids[i]!);
    }
    // What the other session's open transaction has deleted or changed is gone from the table but not from the world:
    // each image it replaced, read off its own log records, is still a row others match, at its slot, until it ends.
    const theirs = open[other(session)]?.txn;
    if (theirs) {
      for (const rec of [...log.log, ...log.logBuffer]) {
        if (rec.type !== 'update' || rec.txn !== theirs || rec.before === null) continue;
        const { table: name, rid } = parseCellKey(rec.key);
        if (name === target.table) consider(JSON.parse(String(rec.before)) as Row, rid);
      }
    }
    return [...needs.values()];
  }

  /** A write that would add a row matching a read the other session holds a predicate lock on waits for it. */
  function predicateNeeds(session: SessionName, sql: string, run: RunResult, before: readonly Row[]): Need[] {
    const target = targetOf(sql, database);
    if (!target || !run.write || (target.kind !== 'insert' && target.kind !== 'update')) return [];
    const old = new Set(before);
    const images = target.kind === 'insert' ? run.write.rows.filter((row) => !old.has(row)) : run.write.rows.filter((row, i) => row !== before[i]);
    return predicates
      .filter((p) => p.session !== session && p.table === target.table)
      .filter((p) => images.some((image) => p.where === undefined || opaque(p.where) || passes(p.where, image)))
      .map((p) => ({ key: p.key, label: `the rows ${p.text} that ${p.session} read`, mode: 'shared' as const }));
  }

  function endLocks(session: SessionName, notes: string[]): void {
    const released = releaseAll(locks, session, labelOf);
    locks = forget(released.state, session);
    notes.push(...released.narration);
    for (let at = predicates.length - 1; at >= 0; at -= 1) if (predicates[at]!.session === session) predicates.splice(at, 1);
  }

  /** Rolls back `session`'s open transaction on the log, as a deadlock victim's is. */
  function rollBack(session: SessionName): string[] {
    const txn = open[session];
    if (!txn) return [];
    const run = control('rollback', session);
    open[session] = null;
    return [`${session}'s transaction ${txn.txn} is rolled back: ${run.error ? run.error.message : 'every change it made is undone from the log'}.`];
  }

  // ------------------------------------------------------------------------------------------- running steps

  let draining = false;
  let drainAgain = false;
  /** The waiting statements whose lock has since been granted, run again in the order they waited. */
  function drain(): void {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        for (const [session, pending] of [...blocked.entries()]) {
          if (!holds(locks, session, pending.need.key, pending.need.mode)) continue;
          blocked.delete(session);
          waitingRecord[session] = null;
          if (execute(pending, 'lock') !== 'waiting') runQueued(session);
          drainAgain = true;
          break;
        }
      } while (drainAgain);
    } finally {
      draining = false;
    }
  }

  function runQueued(session: SessionName): void {
    const line = queued[session];
    while (line.length > 0 && !blocked.has(session)) execute(line.shift()!, 'queue');
  }

  function execute(step: Pending, resumed: false | 'lock' | 'queue'): 'done' | 'waiting' | 'victim' {
    const { session, sql } = step;
    const phase: SessionPhase = resumed === false ? 'ran' : 'resumed';
    const notes: string[] = [];
    if (resumed === 'lock') notes.push(`${session}'s statement had to wait for a lock, and now runs.`);
    if (resumed === 'queue') notes.push(`${session}'s step waited behind its waiting statement, and now runs.`);
    const kind = controlKindOf(sql);
    const txn = open[session];

    if (kind === 'malformed') {
      record(step, phase, { error: 'Transaction control here is BEGIN, COMMIT and ROLLBACK, with nothing after them — or BEGIN ISOLATION LEVEL …', notes: ['No effect.'] });
      return 'done';
    }
    if (kind === 'begin') {
      if (txn) {
        record(step, phase, { notes: [...notes, `${session} already has ${txn.txn} open — BEGIN changes nothing.`] });
        return 'done';
      }
      const level = isolationLevelOf(sql) ?? defaultIsolation;
      const run = control('begin', session);
      if (run.error || !run.transaction) {
        record(step, phase, { run, error: run.error?.message ?? 'BEGIN failed.', notes });
        return 'done';
      }
      open[session] = { txn: run.transaction.txn, isolation: level };
      record(step, phase, { run, notes: [...notes, `${session} begins ${run.transaction.txn} at ${ISOLATION_LABELS[level]}.`] });
      return 'done';
    }
    if (kind === 'commit' || kind === 'rollback') {
      if (!txn) {
        record(step, phase, { notes: [...notes, `${session} has no transaction open — ${kind.toUpperCase()} changes nothing.`] });
        return 'done';
      }
      const run = control(kind, session);
      if (run.error) {
        record(step, phase, { run, error: run.error.message, notes });
        return 'done';
      }
      open[session] = null;
      notes.push(kind === 'commit' ? `${session} commits ${txn.txn}: its changes are durable, and visible to everyone.` : `${session} rolls ${txn.txn} back: the log undoes every change it made.`);
      endLocks(session, notes);
      record(step, phase, { run, notes });
      drain();
      return 'done';
    }

    // A statement. First its run on what the database holds now — unlogged, to learn what it touches — then its locks.
    const isolation = txn?.isolation ?? defaultIsolation;
    const before = database;
    const probe = runQuery(sql, before, options);
    if (probe.error) {
      record(step, phase, { run: probe, error: probe.error.message, notes: [...notes, txn ? `No effect, and ${txn.txn} stays open.` : 'No effect.'] });
      return 'done';
    }
    const target = targetOf(sql, database);
    let needs = footprint(session, sql, probe);
    if (isolation === 'read-uncommitted' && target?.lock === undefined) needs = needs.filter((n) => n.mode === 'exclusive');
    needs = [...needs, ...predicateNeeds(session, sql, probe, (target && before.tables[target.table]?.rows) ?? [])];
    const heldShared = new Set(needs.filter((n) => n.mode === 'shared' && holds(locks, session, n.key, 'shared')).map((n) => n.key));
    for (const need of needs) {
      labels.set(need.key, need.label);
      const outcome = request(locks, session, need.key, need.mode, labelOf);
      locks = outcome.state;
      if (outcome.kind === 'granted') notes.push(...outcome.narration);
      if (outcome.kind === 'granted' || outcome.kind === 'already-held') continue;
      if (outcome.kind === 'blocked') {
        blocked.set(session, { ...step, need });
        const holder = other(session);
        waitingRecord[session] = record(step, 'waiting', { notes: [...notes, ...outcome.narration], waitingFor: { lock: need.label, holder } });
        return 'waiting';
      }
      if (outcome.kind === 'deadlock') {
        deadlocks += 1;
        const victim = outcome.victim as SessionName;
        const cycle = outcome.cycle?.join(' → ') ?? '';
        if (victim === session) {
          const rolled = rollBack(session);
          endLocks(session, []);
          record(step, 'victim', { error: `Deadlock: ${cycle} — ${session} was rolled back to break it.`, notes: [...notes, ...outcome.narration, ...rolled] });
          drain();
          return 'victim';
        }
        const killed = blocked.get(victim);
        blocked.delete(victim);
        waitingRecord[victim] = null;
        const rolled = rollBack(victim);
        endLocks(victim, []);
        if (killed) record(killed, 'victim', { error: `Deadlock: ${cycle} — ${victim} was rolled back to break it.`, notes: [...outcome.narration, ...rolled] });
        runQueued(victim);
        return execute(step, resumed);
      }
      record(step, phase, { error: outcome.narration.join(' '), notes });
      return 'done';
    }

    // Every lock is held: the statement runs for real — a write on the log, as its session's transaction (its own
    // when outside one, committed at once).
    const writes = probe.write !== undefined;
    let run: RunResult = probe;
    if (writes) {
      const autocommit = !txn;
      if (autocommit) {
        const begun = control('begin', session);
        if (begun.transaction) open[session] = { txn: begun.transaction.txn, isolation };
      }
      const lent: EngineLog = { ...log, session: open[session]?.txn ?? null };
      run = runQuery(sql, database, options, { engineLog: { log: lent, kit: engineLogKit } });
      observe({ kind: 'run', run });
      if (run.error) {
        if (autocommit) {
          control('rollback', session);
          open[session] = null;
        }
        endLocksIf(!txn, session, notes);
        record(step, phase, { run, error: run.error.message, notes: [...notes, txn ? `No effect, and ${txn.txn} stays open.` : 'No effect.'] });
        if (!txn) drain();
        return 'done';
      }
      if (run.engineLog) log = { ...run.engineLog, session: null };
      if (run.write) {
        const w = run.write;
        const old = new Set(database.tables[w.table]?.rows ?? []);
        database = { ...database, tables: { ...database.tables, [w.table]: { ...database.tables[w.table]!, rows: w.rows } } };
        // A row this statement just made is locked by it from the first moment, which no one else could have asked for.
        if (txn && w.kind === 'insert') {
          const first = database.tables[w.table]?.columns[0];
          const rids = ridsOf(w.table);
          w.rows.forEach((row, i) => {
            if (old.has(row)) return;
            const key = `${w.table}/row/${String(rids[i])}`;
            labels.set(key, `the row of ${w.table} with ${first ?? 'id'} = ${first === undefined ? '' : String(row[first] ?? 'NULL')}`);
            locks = request(locks, session, key, 'exclusive', labelOf).state;
          });
        }
      }
      if (autocommit) {
        control('commit', session);
        open[session] = null;
        notes.push(`${session} ran it on its own, as a transaction committed when it ended.`);
      }
    }
    // SERIALIZABLE keeps the statement's WHERE as a lock the reader holds exclusively until it ends: a write another
    // transaction would make match it asks for it shared, and waits (schedule.ts's toy predicate lock).
    if (target && target.kind !== 'insert' && isolation === 'serializable' && txn) {
      const key = `${target.table}/predicate/${String(nextPredicate)}`;
      nextPredicate += 1;
      const text = target.where ? exprToSql(target.where) : 'of every row';
      labels.set(key, `the rows ${text} that ${session} read`);
      locks = request(locks, session, key, 'exclusive', labelOf).state;
      predicates.push({ session, key, table: target.table, where: target.where, text });
      notes.push(`${session} is at SERIALIZABLE, so it holds a predicate lock on the rows ${text} until it ends: a row another transaction would add or change to match it has to wait.`);
    }
    if (txn && isolation === 'read-committed') {
      let released = 0;
      for (const need of needs) {
        if (need.mode !== 'shared' || heldShared.has(need.key) || !holds(locks, session, need.key, 'shared')) continue;
        locks = release(locks, session, need.key, 'shared', labelOf).state;
        released += 1;
      }
      if (released > 0) notes.push(`${session} is at READ COMMITTED, so it gives back the ${plural(released, 'shared lock')} this statement took.`);
    }
    endLocksIf(!txn, session, notes);
    record(step, phase, { run, notes });
    if (!txn || isolation === 'read-committed') drain();
    return 'done';
  }

  function endLocksIf(condition: boolean, session: SessionName, notes: string[]): void {
    if (condition) endLocks(session, notes);
  }

  // ------------------------------------------------------------------------------------------- the machine's steps

  function machine(step: MachineStep): void {
    const op = machineOpOf(step.sql);
    if (op === null) {
      record(step, 'ran', { error: 'The machine runs CHECKPOINT or CRASH.', notes: ['No effect.'] });
      return;
    }
    const apply = (logOp: LogOp): LogOpResult => {
      const result = applyLogOp(log, logOp, options);
      observe({ kind: 'op', op: logOp, result });
      log = result.log;
      return result;
    };
    if (op === 'checkpoint') {
      record(step, 'ran', { notes: apply({ op: 'checkpoint' }).notes });
      return;
    }

    // A crash: what each session had going is gone with the machine.
    const notes: string[] = [];
    const running = SESSIONS.flatMap((s) => (open[s] ? [`${s}'s ${open[s].txn}`] : []));
    notes.push(
      running.length === 0
        ? 'No transaction is running when the machine stops.'
        : `${running.join(' and ')} ${running.length === 1 ? 'is' : 'are'} still running when the machine stops: a crash ends ${running.length === 1 ? 'it' : 'them'}, and recovery undoes whatever of ${running.length === 1 ? 'it' : 'them'} reached the disk or the durable log.`,
    );
    for (const s of SESSIONS) {
      const waiting = waitingRecord[s];
      const behind = queued[s];
      if (!waiting && behind.length === 0) continue;
      for (const r of [waiting, ...records.filter((x) => x.phase === 'queued' && x.session === s)]) {
        if (!r) continue;
        r.phase = 'lost';
        r.error = 'The machine crashed before it could run.';
      }
      notes.push(`${s}'s waiting statement${behind.length > 0 ? ` and the ${plural(behind.length, 'step')} queued behind it` : ''} die with the machine.`);
    }
    notes.push(...apply({ op: 'crash' }).notes);
    const restarted = apply({ op: 'recover' });
    notes.push(...restarted.notes);
    const losers = restarted.recovery?.analysis.losers ?? [];
    if (losers.length > 1) {
      notes.push(`Undo walks ${losers.join(' and ')} back together: each step takes the newest record any loser still has to undo, so their records come undone interleaved, newest first.`);
    }
    notes.push('Both sessions start again with nothing open; every lock went with the machine.');
    database = databaseOfLog(log);
    open.A = null;
    open.B = null;
    blocked.clear();
    queued.A = [];
    queued.B = [];
    waitingRecord.A = null;
    waitingRecord.B = null;
    locks = emptyTable();
    predicates.length = 0;
    record(step, 'ran', { notes, ...(restarted.recovery ? { recovery: restarted.recovery } : {}) });
  }

  script.forEach((s, index) => {
    if (s.session === 'machine') {
      machine({ index, session: 'machine', sql: s.sql });
      return;
    }
    const step: Pending = { index, session: s.session, sql: s.sql };
    if (blocked.has(s.session)) {
      queued[s.session].push(step);
      record(step, 'queued', { notes: [`${s.session} is waiting for a lock, so this step waits behind it.`] });
      return;
    }
    execute(step, false);
  });

  return { records, log, database, locks, open, waiting: waitingRecord, deadlocks };
}
