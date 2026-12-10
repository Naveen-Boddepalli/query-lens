/**
 * Multi-version concurrency control (plan.md §25.4 D4): a row is not one value but a chain of versions, each stamped
 * with the transaction that made it (`xmin`) and the one that deleted or replaced it (`xmax`). A reader never takes a
 * lock and never waits: it picks, for every row, the version its *snapshot* can see.
 *
 * This is the version store and the visibility rule, nothing else; `schedule.ts` decides when a snapshot is taken and
 * what to do with a write. Pure functions over plain arrays, so a schedule is still a value.
 *
 * The rule is PostgreSQL's, in its simplest form. A version is visible to a snapshot when the transaction that
 * created it was committed when the snapshot was taken (or is the reader itself), and the transaction that removed it
 * was not — or the reader itself did not remove it.
 *
 * One addition, for writers that go on top of a row they cannot see the newest version of (InnoDB's current read,
 * `LockingOptions.currentWrites`): a reader that has written a row sees *its own* version of that row and no other,
 * because the version it replaced may still look visible to its snapshot, and the row would otherwise appear twice.
 * Where a writer is refused when the row has changed — the default — this changes nothing.
 */

import type { Database, Row, Snapshot, TupleHeader } from './types.ts';

export interface Version {
  /** The logical row this is a version of; every version of one row shares it, and so does its lock. */
  rid: number;
  table: string;
  row: Row;
  /** The transaction that created it. 0 is the data the schedule began with, committed before anyone started. */
  xmin: number;
  /** The transaction that deleted or replaced it, or null while it is the newest version. */
  xmax: number | null;
  /** Where the row sits in its table. Stable across versions, so an update does not reorder the table. */
  order: number;
}

/** Whether `version` is visible to a reader whose snapshot holds `committed`, running as transaction `self`. */
export function isVisible(version: Pick<Version, 'xmin' | 'xmax'>, committed: ReadonlySet<number>, self: number): boolean {
  const created = version.xmin === self || committed.has(version.xmin);
  if (!created) return false;
  if (version.xmax === null) return true;
  const removed = version.xmax === self || committed.has(version.xmax);
  return !removed;
}

/** The database a reader sees: each table's rows are the versions visible to it, in table order. */
export function viewOf(
  template: Database,
  versions: readonly Version[],
  committed: ReadonlySet<number>,
  self: number,
): Database {
  const tables: Database['tables'] = {};
  // The rows the reader has itself written: for those, what it wrote is the row.
  const written = new Set<number>();
  for (const v of versions) if (v.xmin === self || v.xmax === self) written.add(v.rid);
  for (const [name, table] of Object.entries(template.tables)) {
    const rows = versions
      .filter((v) => {
        if (v.table !== name) return false;
        if (!written.has(v.rid)) return isVisible(v, committed, self);
        return v.xmin === self && (v.xmax === null || (v.xmax !== self && !committed.has(v.xmax)));
      })
      .sort((a, b) => a.order - b.order)
      .map((v) => v.row);
    tables[name] = { ...table, rows };
  }
  return { tables };
}

/**
 * A version no snapshot can see again, so vacuum may reclaim it: its creator aborted, or what removed it committed
 * and every transaction still open already counts that removal as done.
 */
export function isDead(
  version: Version,
  committed: ReadonlySet<number>,
  aborted: ReadonlySet<number>,
  openSnapshots: readonly ReadonlySet<number>[],
): boolean {
  if (aborted.has(version.xmin)) return true;
  if (version.xmax === null || !committed.has(version.xmax)) return false;
  return openSnapshots.every((snapshot) => snapshot.has(version.xmax!));
}

/**
 * The visibility rule said as steps, for a reader to check an answer against: whether the version's creator counts as
 * committed for this snapshot, whether its remover does, and so whether the reader sees it.
 */
export function explainVisibility(
  version: Version,
  committed: ReadonlySet<number>,
  self: number,
): { visible: boolean; created: string; removed: string } {
  let created: string;
  if (version.xmin === 0) created = 'It is part of the data the schedule began with, committed before anyone started, so it exists.';
  else if (version.xmin === self) created = `Transaction ${String(version.xmin)} made it and this reader is that transaction, so it exists for it.`;
  else if (committed.has(version.xmin)) {
    created = `Transaction ${String(version.xmin)} made it and had committed when the snapshot was taken, so it exists.`;
  } else {
    created = `Transaction ${String(version.xmin)} made it, and it had not committed when the snapshot was taken, so it does not exist for this reader yet.`;
  }

  let removed: string;
  if (version.xmax === null) removed = 'Nobody has deleted or replaced it.';
  else if (version.xmax === self) removed = `Transaction ${String(version.xmax)} removed it and this reader is that transaction, so it is gone for it.`;
  else if (committed.has(version.xmax)) {
    removed = `Transaction ${String(version.xmax)} deleted or replaced it and had committed when the snapshot was taken, so it is gone.`;
  } else {
    removed = `Transaction ${String(version.xmax)} deleted or replaced it, but had not committed when the snapshot was taken, so as far as this reader is concerned it is still there.`;
  }

  return { visible: isVisible(version, committed, self), created, removed };
}

// ------------------------------------------------------------------------------------- versions on the engine's heap

/** A snapshot's lists as sets, made once per snapshot: the executor asks for every version it reads. */
const setsOf = new WeakMap<Snapshot, { sees: Set<number>; committed: Set<number>; aborted: Set<number> }>();
function sets(snapshot: Snapshot) {
  let found = setsOf.get(snapshot);
  if (!found) {
    found = { sees: new Set(snapshot.sees), committed: new Set(snapshot.committed), aborted: new Set(snapshot.aborted) };
    setsOf.set(snapshot, found);
  }
  return found;
}

/** A transaction by name: `T3`, or the data as loaded. */
export const txnName = (xid: number): string => (xid === 0 ? 'the load' : `T${String(xid)}`);

/** Whether the statement reading under `snapshot` sees this version of a row on the engine's heap (plan.md §29.5 N2). */
export function sees(header: TupleHeader, snapshot: Snapshot): boolean {
  return isVisible(header, sets(snapshot).sees, snapshot.xid);
}

/** Why `snapshot` does not see a version it does not see, in words. */
export function hiddenBecause(header: TupleHeader, snapshot: Snapshot): string {
  const { sees: seen, aborted } = sets(snapshot);
  const made = txnName(header.xmin);
  if (aborted.has(header.xmin)) return `${made} made it and rolled back`;
  if (header.xmin !== snapshot.xid && !seen.has(header.xmin)) return `${made} made it and had not committed when this snapshot was taken`;
  const removed = txnName(header.xmax ?? 0);
  if (header.xmax === snapshot.xid) return 'this transaction replaced or deleted it itself';
  return `${removed} replaced or deleted it and had committed when this snapshot was taken`;
}

/**
 * Whether a `UNIQUE` index must count this version's key against a new one (plan.md §29.5 N2). What the snapshot sees
 * counts; and once the statement holds its locks (`uniqueNow`), so does a version committed since and not removed by
 * a committed transaction — an index does not read a snapshot. Another transaction's key still in flight is not
 * counted here: the writer waits for it on a lock instead.
 */
export function countsForUnique(header: TupleHeader, snapshot: Snapshot): boolean {
  if (sees(header, snapshot)) return true;
  if (!snapshot.uniqueNow) return false;
  const { committed } = sets(snapshot);
  return committed.has(header.xmin) && (header.xmax === null || !committed.has(header.xmax));
}
