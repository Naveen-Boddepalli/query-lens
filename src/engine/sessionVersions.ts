/**
 * Two sessions on versions (plan.md §29.5 N2): the Playground's *A* and *B* with each row a chain of versions on the
 * engine's own heap pages, PostgreSQL's way. A reader takes no lock and sees what its snapshot sees — the executor
 * reads every version on the pages it visits and skips the ones it may not see, so a dead version costs the page it
 * takes up. An update stamps its transaction into the old version's `xmax` and writes the new one into a slot of its
 * own (`exec/versions.ts`); a rollback undoes nothing, its versions just stop being visible; `VACUUM` takes away what no
 * snapshot can see again.
 *
 * The rules are `/tools/schedule`'s versioned model (`schedule.ts` with `mvcc`), its oracle (rule 11): `READ COMMITTED`
 * takes a snapshot per statement and `READ UNCOMMITTED` is the same, as in PostgreSQL; `REPEATABLE READ` one per
 * transaction, at its first statement — snapshot isolation, where a write to a row someone committed since the snapshot
 * fails (first committer wins); `SERIALIZABLE` adds a check at `COMMIT` that nothing the transaction read has changed
 * since. Writers take an exclusive lock on each row they change, and on each unique key they add, so two writers of one
 * row wait for each other and a deadlock is still a deadlock. A statement waits whole, as in N1 (`sessions.ts`).
 *
 * There is no log here: under versions nothing is ever undone, so there is nothing for the log's rollback to do, and
 * N1's sessions keep the engine log. A clustered table is read as loaded; its rows move to stay in key order, which a
 * slot that holds its version does not allow, so a write to one is refused.
 */

import { passes } from './exec/evaluate.ts';
import { indexNameOf, indexSpecsOf } from './index/spec.ts';
import { ISOLATION_LABELS } from './isolation.ts';
import { emptyTable, forget, holds, releaseAll, request } from './locks/lockTable.ts';
import type { LockMode } from './locks/lockTable.ts';
import { isDead, isVisible, txnName } from './mvcc.ts';
import type { Expr } from './parser/index.ts';
import { exprToSql } from './planner/index.ts';
import { runQuery } from './runQuery.ts';
import type { HeapVersion, SessionName, SessionPhase, SessionRecord, SessionsResult, SessionStep } from './sessions.ts';
import { opaque, plural, targetOf } from './sessionsTarget.ts';
import { controlKindOf, isolationLevelOf } from './transactionControl.ts';
import type { IsolationLevel } from './transactionControl.ts';
import type { Database, EngineOptions, Row, RunResult, Snapshot, Table, TupleHeader } from './types.ts';

/** One version on a table's heap: its row image, its slot and its header. */
interface Tuple {
  image: Row;
  slot: number;
  header: TupleHeader;
}

interface Txn {
  name: string;
  xid: number;
  isolation: IsolationLevel;
  /** The transactions committed when its first statement ran — at REPEATABLE READ and above. */
  snapshot: number[] | null;
  /** At SERIALIZABLE, what each statement read, checked again at `COMMIT`. */
  reads: { table: string; where: Expr | undefined }[];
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
}

const VACUUM = /^VACUUM(\s+(\w+))?\s*;?\s*$/i;

/** Replays `script` — both sessions' steps, in the order they ran — on `db` kept as versions. Pure. */
export function runVersionedSessions(
  script: readonly SessionStep[],
  db: Database,
  options: EngineOptions,
  defaultIsolation: IsolationLevel,
): SessionsResult {
  const per = options.rowsPerPage;
  // Every table's heap, version by version. A clustered table stays as it was loaded (above).
  const heaps = new Map<string, Tuple[]>();
  for (const [name, table] of Object.entries(db.tables)) {
    if (table.clusteredKey) continue;
    heaps.set(name, table.rows.map((image, slot) => ({ image, slot, header: { xmin: 0, xmax: null, row: slot } })));
  }
  const touched = new Set<string>();
  const committed = new Set<number>([0]);
  const aborted = new Set<number>();
  let nextNumber = 1;
  const txns: Record<SessionName, Txn | null> = { A: null, B: null };

  let locks = emptyTable();
  let deadlocks = 0;
  const labels = new Map<string, string>();
  const labelOf = (key: string) => labels.get(key) ?? key;
  const blocked = new Map<SessionName, Pending & { need: Need }>();
  const queued: Record<SessionName, Pending[]> = { A: [], B: [] };
  const records: SessionRecord[] = [];
  const waitingRecord: SessionsResult['waiting'] = { A: null, B: null };
  const other = (s: SessionName): SessionName => (s === 'A' ? 'B' : 'A');

  const record = (step: Pending, phase: SessionPhase, parts: Partial<SessionRecord> = {}): SessionRecord => {
    const r: SessionRecord = { index: step.index, session: step.session, sql: step.sql, phase, notes: [], ...parts };
    records.push(r);
    return r;
  };

  // ------------------------------------------------------------------------------------------- what a statement sees

  /** The database as a statement reading under `sees`, as `xid`, finds it: every version, and its snapshot. */
  function viewFor(sees: readonly number[], xid: number, uniqueNow: boolean): Database {
    const tables: Record<string, Table> = {};
    for (const [name, table] of Object.entries(db.tables)) {
      const heap = heaps.get(name);
      if (!heap) {
        tables[name] = table;
        continue;
      }
      tables[name] = { ...table, rows: heap.map((t) => t.image), versions: heap.map((t) => t.header), slots: heap.map((t) => t.slot) };
    }
    const snapshot: Snapshot = { xid, sees: [...sees], committed: [...committed], aborted: [...aborted], uniqueNow };
    return { tables, snapshot };
  }

  /** The versions of `table` that `sees`, as `xid`, can see, in the order the rows were first made. */
  const visible = (table: string, sees: ReadonlySet<number>, xid: number): Tuple[] =>
    (heaps.get(table) ?? []).filter((t) => isVisible(t.header, sees, xid)).sort((a, b) => a.header.row - b.header.row);

  /** What everyone's changes add up to now — committed or not — as plain rows. */
  function latest(): Database {
    const now = new Set([...committed, ...Object.values(txns).flatMap((t) => (t ? [t.xid] : []))]);
    const tables: Record<string, Table> = {};
    for (const [name, table] of Object.entries(db.tables)) {
      const heap = heaps.get(name);
      tables[name] = heap ? { ...table, rows: visible(name, now, -1).map((t) => t.image) } : table;
    }
    return { tables };
  }

  const openSnapshots = (): Set<number>[] =>
    Object.values(txns).flatMap((t) => (t ? [new Set(t.snapshot ?? committed)] : []));

  // ------------------------------------------------------------------------------------------- what a statement locks

  const firstColumn = (table: string): string | undefined => db.tables[table]?.columns[0];
  const rowLabel = (table: string, image: Row): string => {
    const first = firstColumn(table);
    return `the row of ${table} with ${first ?? 'id'} = ${first === undefined ? '' : String(image[first] ?? 'NULL')}`;
  };

  /** Every unique key a row image holds, as a lock and in words. A key with a NULL in it never conflicts. */
  function uniqueKeysOf(table: string, image: Row): { key: string; text: string }[] {
    const definition = db.tables[table];
    if (!definition) return [];
    return indexSpecsOf(definition)
      .filter((spec) => spec.unique)
      .flatMap((spec) => {
        const values = spec.columns.map((c) => image[c] ?? null);
        if (values.some((v) => v === null)) return [];
        return [{ key: `${table}/unique/${indexNameOf(spec.columns)}/${JSON.stringify(values)}`, text: `${spec.columns.join(', ')} = ${values.map(String).join(', ')} of ${table}` }];
      });
  }

  /**
   * The locks a statement needs: an exclusive lock on each row it changes — or a locking read's lock on each row it
   * returns — and one on each unique key a write adds that its row did not have, so that two transactions adding one
   * key wait for each other rather than both succeed unseen.
   */
  function needsOf(sql: string, run: RunResult, sees: ReadonlySet<number>, xid: number): Need[] {
    const target = targetOf(sql, db);
    if (!target) return [];
    const needs: Need[] = [];
    const lockRead = target.kind === 'select' ? target.lock : undefined;
    if (target.kind === 'update' || target.kind === 'delete' || lockRead) {
      const all = opaque(target.where);
      const mode: LockMode = lockRead === 'share' ? 'shared' : 'exclusive';
      for (const t of visible(target.table, sees, xid)) {
        if (!all && !passes(target.where, t.image)) continue;
        needs.push({ key: `${target.table}/row/${String(t.header.row)}`, label: rowLabel(target.table, t.image), mode });
      }
    }
    if (run.versioned && run.write) {
      const table = run.write.table;
      const before = new Map(visible(table, sees, xid).map((t) => [t.header.row, t.image]));
      run.versioned.versions.forEach((header, i) => {
        if (header.xmin !== xid || header.xmax !== null) return;
        const image = run.versioned!.images[i]!;
        const old = before.get(header.row);
        const had = new Set(old ? uniqueKeysOf(table, old).map((k) => k.key) : []);
        for (const k of uniqueKeysOf(table, image)) {
          if (!had.has(k.key)) needs.push({ key: k.key, label: `the unique key ${k.text}`, mode: 'exclusive' });
        }
      });
    }
    return needs;
  }

  function endLocks(session: SessionName, notes: string[]): void {
    const released = releaseAll(locks, session, labelOf);
    locks = forget(released.state, session);
    notes.push(...released.narration);
  }

  /** Ends `session`'s transaction by rolling it back: nothing is undone, its versions are just never seen again. */
  function abort(session: SessionName): string[] {
    const txn = txns[session];
    if (!txn) return [];
    aborted.add(txn.xid);
    txns[session] = null;
    return [`${session}'s transaction ${txn.name} is rolled back: nothing is undone — its versions are now invisible to everyone, dead tuples until a VACUUM.`];
  }

  /** At SERIALIZABLE: whether something `txn` read has changed since its snapshot — why, or null. */
  function readConflict(txn: Txn): string | null {
    const snapshot = new Set(txn.snapshot ?? committed);
    for (const read of txn.reads) {
      const any = read.where === undefined || opaque(read.where);
      for (const t of heaps.get(read.table) ?? []) {
        const v = t.header;
        if (v.xmin === txn.xid || v.xmax === txn.xid) continue;
        if (!any && !passes(read.where, t.image)) continue;
        const appeared = committed.has(v.xmin) && !snapshot.has(v.xmin);
        const vanished = snapshot.has(v.xmin) && v.xmax !== null && committed.has(v.xmax) && !snapshot.has(v.xmax);
        if (appeared) return `a row matching ${read.where ? exprToSql(read.where) : 'a read of the whole table'} has been committed by ${txnName(v.xmin)} since this transaction's snapshot`;
        if (vanished) return `a row this transaction read has been changed by ${txnName(v.xmax!)} since its snapshot`;
      }
    }
    return null;
  }

  // ------------------------------------------------------------------------------------------- running steps

  let draining = false;
  let drainAgain = false;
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
    const txn = txns[session];

    if (kind === 'malformed') {
      record(step, phase, { error: 'Transaction control here is BEGIN, COMMIT and ROLLBACK, with nothing after them — or BEGIN ISOLATION LEVEL …', notes: ['No effect.'] });
      return 'done';
    }
    if (kind === 'begin') {
      if (txn) {
        record(step, phase, { notes: [...notes, `${session} already has ${txn.name} open — BEGIN changes nothing.`] });
        return 'done';
      }
      const level = isolationLevelOf(sql) ?? defaultIsolation;
      const xid = nextNumber;
      nextNumber += 1;
      txns[session] = { name: txnName(xid), xid, isolation: level, snapshot: null, reads: [] };
      record(step, phase, {
        notes: [...notes, `${session} begins ${txnName(xid)} at ${ISOLATION_LABELS[level]}. ${level === 'read-committed' || level === 'read-uncommitted' ? 'Each of its statements takes a fresh snapshot.' : 'Its snapshot is taken at its first statement, and kept until it ends.'}`],
      });
      return 'done';
    }
    if (kind === 'commit' || kind === 'rollback') {
      if (!txn) {
        record(step, phase, { notes: [...notes, `${session} has no transaction open — ${kind.toUpperCase()} changes nothing.`] });
        return 'done';
      }
      if (kind === 'commit' && txn.isolation === 'serializable') {
        const conflict = readConflict(txn);
        if (conflict) {
          const rolled = abort(session);
          endLocks(session, notes);
          record(step, 'victim', { error: `Could not serialize access: ${conflict}. ${session} is rolled back.`, notes: [...rolled, ...notes] });
          drain();
          return 'victim';
        }
      }
      if (kind === 'commit') {
        committed.add(txn.xid);
        txns[session] = null;
        notes.push(`${session} commits ${txn.name}: its versions are visible to every snapshot taken from now on.`);
      } else {
        notes.push(...abort(session));
      }
      endLocks(session, notes);
      record(step, phase, { notes });
      drain();
      return 'done';
    }

    // VACUUM takes away the versions no snapshot can see again — every table's, or the one it names.
    const vacuum = VACUUM.exec(sql.trim());
    if (vacuum) {
      const only = vacuum[2];
      if (only !== undefined && !heaps.has(only)) {
        record(step, phase, { error: db.tables[only] ? `\`${only}\` is clustered, and kept as loaded: it has no old versions to take away.` : `There is no table \`${only}\`.`, notes: ['No effect.'] });
        return 'done';
      }
      const snapshots = openSnapshots();
      let removed = 0;
      const said: string[] = [];
      for (const [name, heap] of heaps) {
        if (only !== undefined && name !== only) continue;
        const pagesBefore = pagesOf(heap);
        const kept = heap.filter((t) => !isDead({ ...t.header, rid: t.header.row, table: name, row: t.image, order: 0 }, committed, aborted, snapshots));
        const gone = heap.length - kept.length;
        if (gone === 0) continue;
        heaps.set(name, kept);
        touched.add(name);
        removed += gone;
        const pagesAfter = pagesOf(kept);
        said.push(`${plural(gone, 'dead version')} from ${name}${pagesAfter < pagesBefore ? `, whose heap shrinks from ${plural(pagesBefore, 'page')} to ${String(pagesAfter)}` : ''}`);
      }
      notes.push(
        removed === 0
          ? 'VACUUM found no dead version: every old version is one an open snapshot may still need.'
          : `VACUUM removes ${said.join(' and ')}. Their index entries go too. The free-space map lets the next insert or update reuse their slots. An old version an open snapshot may still need is kept.`,
      );
      record(step, phase, { notes });
      return 'done';
    }

    // A statement. Its snapshot: a fresh one for each statement at READ COMMITTED and below, the transaction's own from
    // its first statement at REPEATABLE READ and above.
    const isolation = txn?.isolation ?? defaultIsolation;
    const target = targetOf(sql, db);
    if (target && target.kind !== 'select' && db.tables[target.table]?.clusteredKey) {
      record(step, phase, {
        error: `\`${target.table}\` is a clustered table, whose rows move to stay in key order; under versions each version keeps its slot, so a write to it is refused.`,
        notes: [txn ? `No effect, and ${txn.name} stays open.` : 'No effect.'],
      });
      return 'done';
    }
    const perStatement = !txn || isolation === 'read-committed' || isolation === 'read-uncommitted';
    const sees = perStatement ? [...committed] : (txn.snapshot ??= [...committed]);
    const seesSet = new Set(sees);
    // An autocommit write is a transaction of its own, numbered when it writes.
    const xid = txn ? txn.xid : nextNumber;
    const probe = runQuery(sql, viewFor(sees, xid, false), options);
    if (probe.error) {
      record(step, phase, { run: probe, error: probe.error.message, notes: [...notes, txn ? `No effect, and ${txn.name} stays open.` : 'No effect.'] });
      return 'done';
    }

    const needs = needsOf(sql, probe, seesSet, xid);
    for (const need of needs) {
      labels.set(need.key, need.label);
      const outcome = request(locks, session, need.key, need.mode, labelOf);
      locks = outcome.state;
      if (outcome.kind === 'granted') notes.push(...outcome.narration);
      if (outcome.kind === 'granted' || outcome.kind === 'already-held') continue;
      if (outcome.kind === 'blocked') {
        blocked.set(session, { ...step, need });
        waitingRecord[session] = record(step, 'waiting', { notes: [...notes, ...outcome.narration], waitingFor: { lock: need.label, holder: other(session) } });
        return 'waiting';
      }
      if (outcome.kind === 'deadlock') {
        deadlocks += 1;
        const victim = outcome.victim as SessionName;
        const cycle = outcome.cycle?.join(' → ') ?? '';
        if (victim === session) {
          const rolled = abort(session);
          endLocks(session, []);
          record(step, 'victim', { error: `Deadlock: ${cycle} — ${session} was rolled back to break it.`, notes: [...notes, ...outcome.narration, ...rolled] });
          drain();
          return 'victim';
        }
        const killed = blocked.get(victim);
        blocked.delete(victim);
        waitingRecord[victim] = null;
        const rolled = abort(victim);
        endLocks(victim, []);
        if (killed) record(killed, 'victim', { error: `Deadlock: ${cycle} — ${victim} was rolled back to break it.`, notes: [...outcome.narration, ...rolled] });
        runQueued(victim);
        return execute(step, resumed);
      }
      record(step, phase, { error: outcome.narration.join(' '), notes });
      return 'done';
    }

    const lockRead = target?.kind === 'select' ? target.lock : undefined;
    const serializeError = (what: string) =>
      `Could not serialize access due to a concurrent update: a row this ${what} was changed by a transaction that committed after its snapshot.`;

    // A locking read of a snapshot cannot lock a row a transaction committed a change to since: the row it would lock
    // is not the one it read. First committer wins, as for a write.
    if (lockRead && txn && !perStatement && target) {
      const all = opaque(target.where);
      const stale = visible(target.table, seesSet, xid).some(
        (t) => (all || passes(target.where, t.image)) && t.header.xmax !== null && t.header.xmax !== xid && committed.has(t.header.xmax),
      );
      if (stale) {
        const rolled = abort(session);
        endLocks(session, notes);
        record(step, 'victim', { run: probe, error: `${serializeError(`FOR ${lockRead.toUpperCase()} read`)} ${session} is rolled back.`, notes: [...rolled, ...notes] });
        drain();
        return 'victim';
      }
    }

    let run = probe;
    if (probe.write) {
      // Holding its locks, the write runs for real — and now a unique index counts every key committed, whatever the
      // snapshot says, since it does not read one.
      run = runQuery(sql, viewFor(sees, xid, true), options);
      if (run.error || !run.versioned || !run.write) {
        notes.push(txn ? `No effect, and ${txn.name} stays open.` : 'No effect.');
        if (!txn) endLocks(session, notes);
        record(step, phase, { run, error: run.error?.message ?? 'The write left no heap.', notes });
        if (!txn) drain();
        return 'done';
      }
      const table = run.write.table;
      const heap = heaps.get(table)!;
      // First committer wins: a version this write stamped may already have been replaced by a transaction that
      // committed after the snapshot was taken. Writing over it would lose that change.
      const was = new Map(heap.map((t) => [t.slot, t.header]));
      const stale = run.versioned.versions.some((header, i) => {
        const before = was.get(run.versioned!.slots[i]!);
        return before !== undefined && header.xmax === xid && before.xmax !== xid && before.xmax !== null && committed.has(before.xmax);
      });
      if (stale) {
        const rolled = txn ? abort(session) : [];
        endLocks(session, notes);
        record(step, 'victim', {
          run,
          error: `${serializeError(txn ? 'transaction read' : 'statement read')}${txn ? ` ${session} is rolled back.` : ''}`,
          notes: [...rolled, ...notes],
        });
        drain();
        return 'victim';
      }
      if (!txn) nextNumber += 1;
      const images = run.versioned.images;
      const made = run.versioned.versions.flatMap((header, i) => (was.has(run.versioned!.slots[i]!) ? [] : [{ header, image: images[i]! }]));
      heaps.set(table, run.versioned.versions.map((header, i) => ({ image: images[i]!, slot: run.versioned!.slots[i]!, header })));
      touched.add(table);
      if (!txn) {
        committed.add(xid);
      } else {
        // A row this statement just made is locked by it from the first moment, which no one else could have asked for.
        const oldRows = new Set(heap.map((t) => t.header.row));
        for (const m of made) {
          if (oldRows.has(m.header.row)) continue;
          const key = `${table}/row/${String(m.header.row)}`;
          labels.set(key, rowLabel(table, m.image));
          locks = request(locks, session, key, 'exclusive', labelOf).state;
        }
      }
      const verb = run.write.kind === 'insert' ? 'inserted' : run.write.kind === 'delete' ? 'deleted' : 'updated';
      const count = run.write.kind === 'insert' ? run.write.insertedCount : run.write.kind === 'delete' ? run.write.deletedCount : run.write.updatedCount;
      notes.push(
        `${plural(count, 'row')} ${verb} in ${table} as ${txnName(xid)}${txn ? '' : ', committed at once (autocommit)'}: ${
          run.write.kind === 'insert' ? 'a new version' : run.write.kind === 'delete' ? 'each old version stamped, and left on its page' : 'each old version stamped and left on its page, and a new one written beside it'
        }.`,
      );
    } else {
      notes.push(`${plural(run.rows.length, 'row')} returned, read from ${txn && !perStatement ? `${txn.name}'s snapshot` : 'a snapshot of what was committed when it began'}.`);
    }

    // SERIALIZABLE re-checks, at COMMIT, everything the transaction read.
    if (txn && isolation === 'serializable' && target && target.kind !== 'insert') txn.reads.push({ table: target.table, where: target.where });

    if (!txn) endLocks(session, notes);
    record(step, phase, { run, notes });
    if (!txn) drain();
    return 'done';
  }

  /** How many pages a heap takes: up to its last slot in use. */
  function pagesOf(heap: readonly Tuple[]): number {
    return heap.length === 0 ? 1 : Math.floor(Math.max(...heap.map((t) => t.slot)) / per) + 1;
  }

  script.forEach((s, index) => {
    if (s.session === 'machine') {
      // Versions keep no log (above): there is nothing for a crash to recover from, or a checkpoint to force.
      records.push({
        index,
        session: 'machine',
        sql: s.sql,
        phase: 'ran',
        error: 'Versions keep no log, so the machine has nothing to checkpoint and nothing a crash could recover: crash and recover on Locks.',
        notes: ['No effect.'],
      });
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

  const open: SessionsResult['open'] = {
    A: txns.A ? { txn: txns.A.name, isolation: txns.A.isolation } : null,
    B: txns.B ? { txn: txns.B.name, isolation: txns.B.isolation } : null,
  };
  const snapshots = openSnapshots();
  const heap: HeapVersion[] = [...touched].flatMap((table) =>
    (heaps.get(table) ?? []).map((t) => ({
      table,
      slot: t.slot,
      page: Math.floor(t.slot / per),
      row: t.image,
      xmin: t.header.xmin,
      xmax: t.header.xmax,
      state: aborted.has(t.header.xmin)
        ? ('aborted' as const)
        : isDead({ ...t.header, rid: t.header.row, table, row: t.image, order: 0 }, committed, aborted, snapshots)
          ? ('dead' as const)
          : t.header.xmax === null || aborted.has(t.header.xmax)
            ? ('live' as const)
            : ('old' as const),
    })),
  );
  return { records, database: latest(), locks, open, waiting: waitingRecord, deadlocks, heap };
}
