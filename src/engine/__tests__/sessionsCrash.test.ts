/**
 * plan.md §29.5 N4 — a crash with both sessions open. The four-page model of `/tools/wal` and `/tools/recovery`
 * (`wal.ts`) is the oracle (rule 11), as it is for the one-session log (`engineLog.test.ts`): every run the two sessions
 * make on the log, and every machine step, is replayed on it, and the two must keep the same log, the same
 * transactions, the same cells and the same recovery — analysis, redo and undo, record for record.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DATASETS } from '../datasets.ts';
import { databaseOfLog, memoryCells, openEngineLog } from '../recovery/engineLogOps.ts';
import { committedCells, databaseCells, runWal } from '../recovery/wal.ts';
import type { Cell, PageId, RecoveryReport, WalStep } from '../recovery/wal.ts';
import { runSessions } from '../sessions.ts';
import type { LoggedEvent, SessionStep, SessionsChoice } from '../sessions.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, Row } from '../types.ts';

const FUZZ_TIMEOUT = 60_000;
const A = (sql: string): SessionStep => ({ session: 'A', sql });
const B = (sql: string): SessionStep => ({ session: 'B', sql });
const M = (sql: string): SessionStep => ({ session: 'machine', sql });
const options = DEFAULT_ENGINE_OPTIONS;

/** The 48 users, twelve pages: enough that `WHERE id = k` is an index lookup locking one row, so both sessions write. */
const users = (): Database => DATASETS.users.make();

/** The model's steps for what the sessions did to the log, mirrored as `engineLog.test.ts`'s `Session` mirrors one. */
function mirror(db: Database, choice: Pick<SessionsChoice, 'steal' | 'force'>) {
  const opened = openEngineLog(db, options, choice);
  const initial: Record<PageId, Record<string, Cell>> = Object.fromEntries(Object.entries(opened.disk).map(([p, img]) => [p, { ...img.cells }]));
  const steps: WalStep[] = [];
  const begun = new Set<string>();
  const recoveries: RecoveryReport[] = [];
  const observe = (event: LoggedEvent): void => {
    if (event.kind === 'op') {
      if (event.result.error) return;
      steps.push(event.op);
      if (event.result.recovery) recoveries.push(event.result.recovery);
      return;
    }
    const r = event.run;
    if (r.error || !r.engineLog) return;
    if (r.transaction) {
      const { kind, txn } = r.transaction;
      if (kind === 'begin') {
        begun.add(txn);
        steps.push({ op: 'begin', txn });
      } else {
        steps.push({ op: kind === 'commit' ? 'commit' : 'abort', txn });
      }
      for (const e of r.events) if (e.stage === 'buffer' && e.action === 'evict' && e.writtenBack) steps.push({ op: 'write-page', page: e.victimPageId });
      return;
    }
    const after = r.engineLog;
    const records = new Map([...after.log, ...after.logBuffer].map((x) => [x.lsn, x]));
    for (const e of r.events) {
      if (e.stage !== 'buffer') continue;
      if (e.action === 'log') {
        const rec = records.get(e.lsn)!;
        if (rec.type !== 'update') throw new Error('a statement logs updates only');
        if (!begun.has(rec.txn)) {
          begun.add(rec.txn);
          steps.push({ op: 'begin', txn: rec.txn });
        }
        steps.push({ op: 'set', txn: rec.txn, key: rec.key, value: rec.after });
      } else if (e.action === 'evict' && e.writtenBack) {
        steps.push({ op: 'write-page', page: e.victimPageId });
      }
    }
    for (const [page, img] of Object.entries(after.disk)) {
      if (!(page in initial)) initial[Number(page)] = Object.fromEntries(Object.keys(img.cells).map((k) => [k, null]));
    }
  };
  return { initial, steps, recoveries, observe };
}

function run(script: SessionStep[], choice: Pick<SessionsChoice, 'steal' | 'force'> = { steal: true, force: false }, make: () => Database = users) {
  const m = mirror(make(), choice);
  const result = runSessions(script, make(), options, { ...choice, isolation: 'repeatable-read', observe: m.observe });
  return { result, ...m };
}

/** The sessions' log and the model agree on everything a pool's own evictions cannot change, recoveries included. */
function expectModelAgrees(script: SessionStep[], choice: Pick<SessionsChoice, 'steal' | 'force'> = { steal: true, force: false }, make: () => Database = users) {
  const r = run(script, choice, make);
  const text = script.map((s) => `${s.session}: ${s.sql}`).join('\n');
  const model = runWal(r.steps, { pages: r.initial, frames: 8, steal: choice.steal, force: choice.force, maxSteps: 10_000 });
  expect(model.steps.filter((s) => s.error).map((s) => `${String(s.index)}: ${s.error!}`), text).toEqual([]);
  const log = r.result.log!;
  const m = model.final;
  expect(log.log, text).toEqual(m.log.filter((x) => x.lsn >= log.logStart));
  expect(log.logBuffer, text).toEqual(m.logBuffer);
  expect(log.flushedLSN, text).toBe(m.flushedLSN);
  expect(log.crashed, text).toBe(m.crashed);
  expect(log.txns.map(({ firstLSN: _f, ...t }) => t), text).toEqual(m.txns);
  expect(memoryCells(log), text).toEqual(databaseCells(m));
  expect(log.committed, text).toEqual(committedCells(m, r.initial));
  expect(r.recoveries, text).toEqual(model.steps.flatMap((s) => (s.recovery ? [s.recovery] : [])));
  return r;
}

const bag = (rows: readonly Row[]): string[] => rows.map((x) => JSON.stringify(x)).sort();
const age = (db: Database, id: number) => db.tables.users!.rows.find((row) => row.id === id)?.age;

describe('a crash with two sessions open (plan.md §29.5 N4)', () => {
  it('finds two losers, undoes them interleaved, newest first, and recovers to what committed', () => {
    const script = [
      A('BEGIN'),
      B('BEGIN'),
      A('UPDATE users SET age = 101 WHERE id = 1'),
      B('UPDATE users SET age = 102 WHERE id = 2'),
      A('UPDATE users SET age = 103 WHERE id = 3'),
      B('UPDATE users SET age = 104 WHERE id = 4'),
      // The checkpoint forces the log: both transactions' records are durable, so analysis sees both.
      M('CHECKPOINT'),
      M('CRASH'),
    ];
    const r = expectModelAgrees(script);
    const crash = r.result.records.at(-1)!;
    const report = crash.recovery!;
    expect(report.analysis.losers.sort()).toEqual(['T1', 'T2']);
    // Undo takes the newest record either loser has left: T2's, then T1's, then T2's, then T1's.
    expect(report.undo.filter((u) => u.action === 'undo').map((u) => u.txn)).toEqual(['T2', 'T1', 'T2', 'T1']);
    expect(crash.notes.join(' ')).toMatch(/Undo walks T1 and T2 back together/);
    expect(bag(r.result.database.tables.users!.rows)).toEqual(bag(users().tables.users!.rows));
    expect(r.result.open).toEqual({ A: null, B: null });
  });

  it('keeps a winner’s change and undoes the loser’s, redoing what the pool lost', () => {
    const r = expectModelAgrees([
      A('BEGIN'),
      B('BEGIN'),
      A('UPDATE users SET age = 101 WHERE id = 1'),
      B('UPDATE users SET age = 102 WHERE id = 5'),
      A('COMMIT'),
      M('CRASH'),
    ]);
    const report = r.result.records.at(-1)!.recovery!;
    // A's commit forced the log through its record, and B's earlier record with it: B is a loser analysis can see.
    expect(report.analysis.losers).toEqual(['T2']);
    expect(report.analysis.txns.find((t) => t.txn === 'T1')?.status).toBe('committed');
    expect(report.redo.some((x) => x.action === 'redo')).toBe(true);
    const db = r.result.database;
    expect(age(db, 1)).toBe(101);
    expect(age(db, 5)).toBe(users().tables.users!.rows.find((row) => row.id === 5)?.age);
  });

  it('a transaction none of whose records reached the log leaves nothing to undo', () => {
    const r = expectModelAgrees([B('BEGIN'), B('UPDATE users SET age = 7 WHERE id = 2'), M('CRASH')]);
    expect(r.result.records.at(-1)!.recovery!.analysis.losers).toEqual([]);
    expect(age(r.result.database, 2)).not.toBe(7);
  });

  it('loses a waiting statement and the steps queued behind it, and the sessions carry on after', () => {
    const r = expectModelAgrees([
      A('BEGIN'),
      A('UPDATE users SET age = 1 WHERE id = 1'),
      B('UPDATE users SET age = 2 WHERE id = 1'),
      B('SELECT age FROM users WHERE id = 1'),
      M('CRASH'),
      B('UPDATE users SET age = 3 WHERE id = 1'),
    ]);
    expect(r.result.records.map((x) => x.phase)).toEqual(['ran', 'ran', 'lost', 'lost', 'ran', 'ran']);
    expect(r.result.records.find((x) => x.index === 4)!.notes.join(' ')).toMatch(/B's waiting statement and the 1 step queued behind it die with the machine/);
    expect(r.result.waiting).toEqual({ A: null, B: null });
    expect(age(r.result.database, 1)).toBe(3);
  });

  it('recovers under force and under no-steal too', () => {
    const script = [A('BEGIN'), B('BEGIN'), A('UPDATE users SET age = 1 WHERE id = 1'), B('UPDATE users SET age = 2 WHERE id = 6'), B('COMMIT'), M('CHECKPOINT'), M('CRASH')];
    for (const choice of [
      { steal: true, force: true },
      { steal: false, force: false },
    ]) {
      const r = expectModelAgrees(script, choice);
      expect(age(r.result.database, 6)).toBe(2);
      expect(age(r.result.database, 1)).not.toBe(1);
    }
  });

  it('refuses anything else from the machine, and refuses it on versions, which keep no log', () => {
    expect(run([M('REBOOT')]).result.records[0]!.error).toBe('The machine runs CHECKPOINT or CRASH.');
    const versions = runSessions([M('CRASH')], users(), options, { steal: true, force: false, versions: true });
    expect(versions.records[0]!.error).toMatch(/^Versions keep no log/);
  });
});

describe('a crash with two sessions open, against the four-page model on random scripts (plan.md §29.5 N4)', () => {
  // Each session runs a transaction — or two — on a few rows, interleaved at random, with checkpoints and crashes among
  // the steps; a transaction may end in COMMIT, ROLLBACK or nothing at all, so a crash finds it running. Every crash
  // recovers to what had committed, and the model agrees on the log, the cells and every recovery.
  const ids = fc.integer({ min: 1, max: 6 });
  const write = fc.oneof(
    { weight: 5, arbitrary: fc.tuple(ids, fc.integer({ min: 1, max: 9 })).map(([k, v]) => `UPDATE users SET age = ${String(v)} WHERE id = ${String(k)}`) },
    { weight: 1, arbitrary: ids.map((k) => `DELETE FROM users WHERE id = ${String(k)}`) },
    { weight: 1, arbitrary: fc.integer({ min: 60, max: 62 }).map((k) => `INSERT INTO users VALUES (${String(k)}, 'n${String(k)}', 'n${String(k)}@x', 30)`) },
  );
  const transaction = fc
    .tuple(fc.array(write, { minLength: 1, maxLength: 3 }), fc.constantFrom<string[]>(['COMMIT'], ['ROLLBACK'], [], []))
    .map(([body, end]) => ['BEGIN', ...body, ...end]);
  const sessionScript = fc.array(transaction, { minLength: 1, maxLength: 2 }).map((ts) => ts.flat());
  const machineAt = fc.array(fc.tuple(fc.nat(20), fc.constantFrom('CHECKPOINT', 'CHECKPOINT', 'CRASH')), { maxLength: 2 });
  const interleaved = fc.tuple(sessionScript, sessionScript, fc.array(fc.boolean(), { minLength: 16, maxLength: 16 }), machineAt).map(([a, b, picks, ops]) => {
    const script: SessionStep[] = [];
    let i = 0;
    let j = 0;
    let k = 0;
    while (i < a.length || j < b.length) {
      for (const [at, op] of ops) if (at === script.length) script.push(M(op));
      const takeA = j >= b.length || (i < a.length && (picks[k++ % picks.length] ?? true));
      script.push(takeA ? A(a[i++]!) : B(b[j++]!));
    }
    script.push(M('CRASH'));
    return script;
  });

  it('the same log, cells and recoveries, and every crash recovers to what committed', () => {
    let losers = 0;
    let twoLosers = 0;
    fc.assert(
      fc.property(interleaved, fc.boolean(), (script, force) => {
        const r = expectModelAgrees(script, { steal: true, force });
        for (const rec of r.result.records) {
          const n = rec.recovery?.analysis.losers.length ?? 0;
          losers += n > 0 ? 1 : 0;
          twoLosers += n > 1 ? 1 : 0;
        }
        // After the last crash the database is exactly what had committed.
        expect(databaseOfLog(r.result.log!)).toEqual(r.result.database);
        expect(memoryCells(r.result.log!)).toEqual(r.result.log!.committed);
      }),
      { numRuns: 300, seed: 20261210 },
    );
    // Measured with this seed (2026-12-10): 78 crashes find a loser, 11 of them two.
    expect(losers, 'crashes with a loser').toBeGreaterThan(50);
    expect(twoLosers, 'crashes with two losers').toBeGreaterThan(5);
  }, FUZZ_TIMEOUT);
});
