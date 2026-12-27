/**
 * plan.md §28.5 Q2 — serializable snapshot isolation in the versions engine: SIREAD marks, rw-antidependencies as they
 * form, and an abort for the pivot of two consecutive rw edges whose far transaction committed first. Held against the
 * precedence graph (every SSI run serializable), against the commit-time read check (never more aborts), against
 * PostgreSQL's Hermitage page, and shown making the false positive the scheme accepts.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compareProtocols, PROTOCOLS, runProtocol } from '../concurrencyCompare.ts';
import { createHermitageDatabase, DOCUMENTED, HERMITAGE_TESTS, runHermitage } from '../hermitage.ts';
import type { Version } from '../mvcc.ts';
import { parseStatement } from '../parser/index.ts';
import { precedenceGraph } from '../precedence.ts';
import { runSchedule } from '../schedule.ts';
import type { LockingOptions, ScheduleResult, ScheduleStep } from '../schedule.ts';
import { createAccountsDatabase } from '../seed.ts';
import { concurrent, doomed, marksOf, rwEdges } from '../ssi.ts';
import type { SsiTxn } from '../ssi.ts';
import type { Database } from '../types.ts';

const steps = (...rows: [string, string][]): ScheduleStep[] => rows.map(([session, sql]) => ({ session, sql }));
const SSI: LockingOptions = { granularity: 'row', isolation: 'serializable', mvcc: true, ssi: true };
const CHECK: LockingOptions = { granularity: 'row', isolation: 'serializable', mvcc: true };
const SNAPSHOT: LockingOptions = { granularity: 'row', isolation: 'repeatable-read', mvcc: true };
const run = (schedule: ScheduleStep[], locking: LockingOptions, rows = 20): ScheduleResult =>
  runSchedule(schedule, createAccountsDatabase(rows), undefined, locking);
const victims = (r: ScheduleResult) => r.steps.filter((s) => s.phase === 'victim').map((s) => `${s.session} ${s.sql}`);

const writeSkew = steps(
  ['A', 'BEGIN'],
  ['B', 'BEGIN'],
  ['A', 'SELECT * FROM accounts WHERE id <= 2'],
  ['B', 'SELECT * FROM accounts WHERE id <= 2'],
  ['A', 'UPDATE accounts SET balance = 0 WHERE id = 1'],
  ['B', 'UPDATE accounts SET balance = 0 WHERE id = 2'],
  ['A', 'COMMIT'],
  ['B', 'COMMIT'],
);

/** A →rw B →rw C, in that order of reads and writes; `inFirst` commits A before C, otherwise after. */
const chain = (inFirst: boolean) =>
  steps(
    ['A', 'BEGIN'],
    ['B', 'BEGIN'],
    ['C', 'BEGIN'],
    ['A', 'SELECT balance FROM accounts WHERE id = 1'],
    ['B', 'SELECT balance FROM accounts WHERE id = 2'],
    ['B', 'UPDATE accounts SET balance = 0 WHERE id = 1'],
    ...(inFirst ? [['A', 'COMMIT'] as [string, string]] : []),
    ['C', 'UPDATE accounts SET balance = 0 WHERE id = 2'],
    ['C', 'COMMIT'],
    ...(inFirst ? [] : [['A', 'COMMIT'] as [string, string]]),
    ['B', 'COMMIT'],
  );

describe('SSI on the classic schedules (plan.md §28.5 Q2)', () => {
  it('write skew: both read both rows, each writes one, and the second to commit is aborted at COMMIT', () => {
    const r = run(writeSkew, SSI);
    expect(victims(r)).toEqual(['B COMMIT']);
    const commit = r.steps.find((s) => s.phase === 'victim')!;
    expect(commit.error).toMatch(/read\/write dependencies among transactions — T2 and T1 each read what the other wrote \(T1 →rw T2 →rw T1\), and T1 committed first/);
    expect(r.ssi?.marks.map((m) => `${m.txn} ${m.text}`)).toEqual([
      'T1 accounts where id <= 2',
      'T1 accounts where id = 1',
      'T2 accounts where id <= 2',
      'T2 accounts where id = 2',
    ]);
    // Recorded as they formed: T1's write under T2's mark first, then T2's under T1's.
    expect(r.ssi?.edges).toEqual([
      { from: 'T2', to: 'T1', item: 'accounts (id = 1)', how: 'removed', step: 4 },
      { from: 'T1', to: 'T2', item: 'accounts (id = 2)', how: 'removed', step: 5 },
    ]);
    expect(r.steps[4]!.notes.some((n) => n.startsWith('rw-antidependency T2 →rw T1'))).toBe(true);
  });

  it('a lost update is first committer wins, as at REPEATABLE READ: no rw edge needed', () => {
    const r = run(
      steps(
        ['A', 'BEGIN'],
        ['B', 'BEGIN'],
        ['A', 'SELECT balance FROM accounts WHERE id = 1'],
        ['B', 'SELECT balance FROM accounts WHERE id = 1'],
        ['A', 'UPDATE accounts SET balance = 110 WHERE id = 1'],
        ['B', 'UPDATE accounts SET balance = 120 WHERE id = 1'],
        ['A', 'COMMIT'],
        ['B', 'COMMIT'],
      ),
      SSI,
    );
    expect(victims(r)).toEqual(['B UPDATE accounts SET balance = 120 WHERE id = 1']);
  });

  it('the read-only anomaly: a reader that saw the out-transaction dooms the pivot, even reading on its own', () => {
    const base = (reader: [string, string][]) =>
      steps(
        ['B', 'BEGIN'],
        ['B', 'SELECT balance FROM accounts WHERE id = 2'],
        ['B', 'UPDATE accounts SET balance = 0 WHERE id = 1'],
        ['C', 'BEGIN'],
        ['C', 'UPDATE accounts SET balance = 0 WHERE id = 2'],
        ['C', 'COMMIT'],
        ...reader,
        ['B', 'COMMIT'],
      );
    const inside = run(base([['A', 'BEGIN'], ['A', 'SELECT * FROM accounts WHERE id <= 2'], ['A', 'COMMIT']]), SSI);
    expect(victims(inside)).toEqual(['B ROLLBACK']);
    expect(inside.steps[8]!.phase).toBe('victim');
    expect(inside.steps[8]!.error).toMatch(/T3 →rw T1 →rw T2/);
    const alone = run(base([['A', 'SELECT * FROM accounts WHERE id <= 2']]), SSI);
    expect(victims(alone)).toEqual(['B ROLLBACK']);
    expect(alone.steps[7]!.error).toMatch(/A \(on its own\) →rw T1 →rw T2/);
    // Without a reader B is only ahead of C, which a serial order allows: it commits.
    expect(victims(run(base([]), SSI))).toEqual([]);
  });

  it('waits for OUT to commit when both edges exist first, then refuses the next statement', () => {
    const sql = 'SELECT * FROM accounts';
    const r = run([...writeSkew.slice(0, 7), { session: 'B', sql }], SSI);
    expect(victims(r)).toEqual([`B ${sql}`]);
    expect(r.steps.at(-1)?.run).toBeUndefined();
    expect(victims(run([...writeSkew.slice(0, 6), { session: 'A', sql: 'ROLLBACK' }, writeSkew[7]!], SSI))).toEqual([]);
  });

  it('refuses the write that closes a skew loop after OUT commits and releases its locks', () => {
    const late = [...writeSkew.slice(0, 5), writeSkew[6]!, writeSkew[5]!,
      ...steps(['B', 'UPDATE accounts SET balance = 0 WHERE id = 3'], ['B', 'COMMIT'])];
    const r = run(late, SSI);
    expect(victims(r)).toEqual(['B UPDATE accounts SET balance = 0 WHERE id = 2']);
    expect(r.steps[6]).toMatchObject({ phase: 'victim', locks: [] });
    expect(r.steps[7]!.error).toMatch(/already aborted/);
    expect(r.ssi?.edges[1]?.step).toBe(6);
    expect(r.committed.tables.accounts!.rows.slice(1, 3)).toEqual(createAccountsDatabase(20).tables.accounts!.rows.slice(1, 3));
  });

  it('refuses a pivot whose read completes the structure and wakes its waiting writer', () => {
    const r = run(steps(['B', 'BEGIN'], ['B', 'UPDATE accounts SET balance = 0 WHERE id = 1'],
      ['C', 'UPDATE accounts SET balance = 0 WHERE id = 2'], ['A', 'SELECT * FROM accounts WHERE id = 1'],
      ['D', 'UPDATE accounts SET balance = 3 WHERE id = 1'], ['B', 'SELECT * FROM accounts WHERE id = 2']), SSI);
    expect(victims(r)).toEqual(['B SELECT * FROM accounts WHERE id = 2']);
    expect(r.steps.at(-1)).toMatchObject({ session: 'D', phase: 'resumed' });
    expect(r.stuck).toEqual([]);
  });

  it('the out-transaction must commit first: with the reader committed before it, the pivot goes through — where the check refuses it', () => {
    const ssi = run(chain(true), SSI);
    expect(victims(ssi)).toEqual([]);
    expect(precedenceGraph(ssi).cycle).toBeNull();
    expect(victims(run(chain(true), CHECK))).toEqual(['B COMMIT']);
  });

  it('a false positive: the reader commits after the out-transaction, so the pivot is aborted, though no cycle would form', () => {
    expect(victims(run(chain(false), SSI))).toEqual(['B COMMIT']);
    // Under plain snapshots all three commit, and the run is serializable: A, then B, then C.
    const snapshots = run(chain(false), SNAPSHOT);
    expect(victims(snapshots)).toEqual([]);
    const graph = precedenceGraph(snapshots);
    expect(graph.cycle).toBeNull();
    const label = (id: string) => graph.nodes.find((n) => n.id === id)!.label;
    expect(graph.order?.map(label)).toEqual(['A', 'B', 'C']);
  });

  it('is off unless asked for, and only at SERIALIZABLE', () => {
    expect(run(writeSkew, CHECK).ssi).toBeNull();
    const rr = run(writeSkew, { ...SSI, isolation: 'repeatable-read' });
    expect(victims(rr)).toEqual([]);
    expect(rr.ssi).toEqual({ marks: [], edges: [] });
  });
});

describe('SSI safe snapshots (Ports & Grittner §§4.2–4.3)', () => {
  const begin = 'BEGIN READ ONLY DEFERRABLE';
  const read = 'SELECT balance FROM accounts WHERE id = 1';
  const write = 'UPDATE accounts SET balance = 0 WHERE id = 1';

  it('reads immediately without marks, keeps the snapshot, and refuses writes and locking reads', () => {
    const r = run(steps(['A', 'begin isolation level serializable, read only, deferrable;'], ['A', read],
      ['B', write], ['A', write], ['A', read + ' FOR UPDATE'], ['A', 'VACUUM'], ['A', read], ['A', 'COMMIT']), SSI);
    expect(r.steps[1]!.rows).toEqual([{ balance: 100 }]);
    expect(r.steps[6]!.rows).toEqual(r.steps[1]!.rows);
    expect(r.steps.slice(3, 6).every((s) => s.error?.includes('READ ONLY'))).toBe(true);
    expect(r.ssi?.marks.some((m) => m.session === 'A')).toBe(false);
    expect(r.ssi?.edges).toEqual([]);
    expect(victims(r)).toEqual([]);
    expect(run(steps(['A', begin]), CHECK).steps[0]!.error).toMatch(/requires SERIALIZABLE/);
  });

  it.each(['COMMIT', 'ROLLBACK'])('waits without locks, then keeps a safe candidate after %s', (end) => {
    const pending = steps(['B', 'BEGIN'], ['B', write], ['A', begin], ['A', read], ['A', 'COMMIT']);
    expect(run(pending, SSI).stuck).toEqual(['A']);
    const r = run([...pending, { session: 'B', sql: end }], SSI);
    expect(r.steps[3]).toMatchObject({ phase: 'blocked', waitingOn: ['B'] });
    expect(r.steps[4]!.phase).toBe('queued');
    expect(r.steps[6]).toMatchObject({ phase: 'resumed', rows: [{ balance: 100 }] });
    expect(r.steps[7]!.kind).toBe('commit');
    expect(r.stuck).toEqual([]);
    expect(r.open).toEqual([]);
    expect(victims(r)).toEqual([]);
  });

  it('discards the unsafe report snapshot in Figure 2 and retries after the pivot commits', () => {
    const r = run(steps(['B', 'BEGIN'], ['B', 'SELECT balance FROM accounts WHERE id = 2'], ['B', write],
      ['C', 'UPDATE accounts SET balance = 0 WHERE id = 2'], ['A', begin], ['A', read],
      ['B', 'COMMIT'], ['A', 'COMMIT']), SSI);
    const resumed = r.steps.find((s) => s.phase === 'resumed')!;
    expect(resumed.notes.join(' ')).toContain('Discarded an unsafe snapshot');
    expect(resumed.rows).toEqual([{ balance: 0 }]);
    expect(victims(r)).toEqual([]);
    expect(precedenceGraph(r).cycle).toBeNull();
  });
});

describe('PostgreSQL’s Hermitage page, on SSI', () => {
  it('every SERIALIZABLE cell of the versions engine runs on SSI and still agrees with the page', () => {
    for (const test of HERMITAGE_TESTS) {
      const cell = runHermitage(test, 'serializable', 'mvcc');
      expect(cell.result.ssi, test.id).not.toBeNull();
      expect(cell.occurred, test.id).toBe(DOCUMENTED.mvcc.serializable[test.id]);
    }
  });

  it('aborts where PostgreSQL does, and none of the extra aborts the read check makes', () => {
    const abortsOf = (locking: LockingOptions) =>
      Object.fromEntries(
        HERMITAGE_TESTS.map((t) => [t.id, victims(runSchedule(t.steps, createHermitageDatabase(), undefined, locking)).map((v) => v.split(' ')[0]!)]),
      );
    const hermitage = { granularity: 'row' as const, isolation: 'serializable' as const, mvcc: true };
    expect(abortsOf({ ...hermitage, ssi: true })).toEqual({
      G0: ['T2'],
      G1a: [],
      G1b: [],
      G1c: ['T2'],
      OTV: ['T2'],
      PMP: [],
      P4: ['T2'],
      'G-single': [],
      'G2-item': ['T2'],
      G2: ['T2'],
    });
    // The check also refuses a reader whose rows changed, even with no cycle to break.
    expect(abortsOf(hermitage)).toMatchObject({ G1b: ['T2'], OTV: ['T2', 'T3'], PMP: ['T1'], 'G-single': ['T1'] });
  });
});

describe('fuzzed schedules (plan.md §28.5 Q2)', () => {
  const statement = fc.oneof(
    { weight: 3, arbitrary: fc.constant('BEGIN') },
    { weight: 3, arbitrary: fc.constant('COMMIT') },
    { weight: 1, arbitrary: fc.constant('ROLLBACK') },
    {
      weight: 2,
      arbitrary: fc
        .record({ id: fc.integer({ min: 1, max: 4 }), balance: fc.integer({ min: 0, max: 9 }) })
        .map(({ id, balance }) => `UPDATE accounts SET balance = ${String(balance)} WHERE id = ${String(id)}`),
    },
    { weight: 2, arbitrary: fc.integer({ min: 1, max: 4 }).map((id) => `UPDATE accounts SET balance = balance + 1 WHERE id = ${String(id)}`) },
    { weight: 1, arbitrary: fc.integer({ min: 21, max: 23 }).map((id) => `INSERT INTO accounts VALUES (${String(id)}, 'x', 7)`) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 4 }).map((id) => `DELETE FROM accounts WHERE id = ${String(id)}`) },
    { weight: 2, arbitrary: fc.constantFrom('SELECT * FROM accounts WHERE balance > 4', 'SELECT * FROM accounts WHERE id <= 2', 'SELECT COUNT(*) FROM accounts') },
    { weight: 3, arbitrary: fc.integer({ min: 1, max: 4 }).map((id) => `SELECT balance FROM accounts WHERE id = ${String(id)}`) },
  );
  const schedule = fc.array(fc.record({ session: fc.constantFrom('A', 'B', 'C'), sql: statement }), { maxLength: 24 });
  const ssi = PROTOCOLS.find((p) => p.id === 'ssi')!;
  const check = PROTOCOLS.find((p) => p.id === 'serializable-snapshot')!;

  it('every run SSI lets commit is serializable, by the precedence graph and by replay; it never aborts more than the check', () => {
    let fewer = 0;
    let caseNumber = 0;
    // On 81ba66a only these four schedules had a victim, one each.
    const previousVictims = new Set([150, 438, 564, 596]);
    fc.assert(
      fc.property(schedule, (s) => {
        const a = runProtocol(ssi, s, 20);
        const b = runProtocol(check, s, 20);
        caseNumber += 1;
        expect(a.aborted.length).toBeLessThanOrEqual(previousVictims.has(caseNumber) ? 1 : 0);
        expect(precedenceGraph(a.result).cycle).toBeNull();
        expect(a.serializable).toBe(true);
        expect(a.aborted.length).toBeLessThanOrEqual(b.aborted.length);
        if (a.aborted.length < b.aborted.length) fewer += 1;
      }),
      { numRuns: 600, seed: 28 },
    );
    // And it is not the check under another name: some schedules lose fewer transactions.
    expect(fewer).toBeGreaterThan(0);
  });

  it('a deferrable report never becomes a victim or leaves marks across the same 600 schedules', () => {
    fc.assert(fc.property(schedule, (s) => {
      const middle = Math.floor(s.length / 2);
      const report = steps(['R', 'BEGIN READ ONLY DEFERRABLE'], ['R', 'SELECT * FROM accounts'], ['R', 'COMMIT']);
      const r = run([...s.slice(0, middle), ...report, ...s.slice(middle), ...steps(['A', 'ROLLBACK'], ['B', 'ROLLBACK'], ['C', 'ROLLBACK'])], SSI);
      const reader = r.steps.filter((step) => step.session === 'R');
      expect(reader.some((step) => step.error || step.phase === 'victim')).toBe(false);
      expect(reader.some((step) => step.run)).toBe(true);
      expect(reader.at(-1)?.kind).toBe('commit');
      expect(r.ssi?.marks.some((mark) => mark.session === 'R')).toBe(false);
    }), { numRuns: 600, seed: 28 });
  });

  it('agrees with compareProtocols', () => {
    const outcome = compareProtocols(writeSkew, 20).find((o) => o.protocol.id === 'ssi')!;
    expect(outcome.aborted.map((t) => t.session)).toEqual(['B']);
    expect(outcome.serializable).toBe(true);
  });
});

describe('the pieces (ssi.ts)', () => {
  const db: Database = createAccountsDatabase(3);
  const mark = (sql: string) => marksOf(sql, db, 0).map((m) => `${m.table}:${m.any ? '*' : 'where'}`);

  it('a read leaves a mark per table it reads, every row where it cannot narrow it down', () => {
    expect(mark('SELECT * FROM accounts WHERE id = 1')).toEqual(['accounts:where']);
    expect(mark('SELECT * FROM accounts')).toEqual(['accounts:*']);
    expect(mark('UPDATE accounts SET balance = 1 WHERE id = 2')).toEqual(['accounts:where']);
    expect(mark('DELETE FROM accounts WHERE balance > 3')).toEqual(['accounts:where']);
    expect(mark("INSERT INTO accounts VALUES (9, 'z', 1)")).toEqual([]);
    expect(mark('SELECT * FROM accounts WHERE id IN (SELECT id FROM accounts WHERE balance > 1)')).toEqual(['accounts:*']);
    expect(parseStatement('SELECT * FROM accounts a JOIN accounts b ON a.id = b.id').ok).toBe(true);
    expect(mark('SELECT * FROM accounts a JOIN accounts b ON a.id = b.id')).toEqual(['accounts:*']);
  });

  const txn = (id: number, over: Partial<SsiTxn> = {}): SsiTxn => ({
    id,
    session: `S${String(id)}`,
    label: `T${String(id)}`,
    snapshot: new Set([0]),
    snapAt: 0,
    commitAt: null,
    aborted: false,
    marks: [],
    ...over,
  });

  it('concurrent means neither committed before the other’s snapshot', () => {
    expect(concurrent(txn(1, { snapAt: 1 }), txn(2, { snapAt: 2 }))).toBe(true);
    expect(concurrent(txn(1, { snapAt: 1, commitAt: 2 }), txn(2, { snapAt: 3 }))).toBe(false);
    expect(concurrent(txn(1, { snapAt: 1, commitAt: 4 }), txn(2, { snapAt: 3 }))).toBe(true);
  });

  it('an rw edge is a version the reader’s mark covers that its snapshot misses: made, or removed', () => {
    const [m] = marksOf('SELECT * FROM accounts WHERE balance > 4', db, 0);
    const row = (balance: number) => ({ id: 1, owner: 'a', balance });
    const reader = txn(1, { marks: [m!] });
    const writer = txn(2, { snapAt: 1 });
    const store = (versions: Partial<Version>[]): Version[] =>
      versions.map((v, i) => ({ rid: 1, table: 'accounts', row: row(5), xmin: 0, xmax: null, order: i, ...v }));
    expect(rwEdges([reader, writer], store([{ xmin: 0, xmax: 2 }, { xmin: 2, row: row(0) }]))[0]).toMatchObject({ from: 1, to: 2, how: 'removed' });
    expect(rwEdges([reader, writer], store([{ xmin: 2, row: row(9) }]))[0]).toMatchObject({ from: 1, to: 2, how: 'created' });
    // Neither version matches: no edge. Nor when the writer is in the reader's snapshot, or aborted.
    expect(rwEdges([reader, writer], store([{ xmin: 0, xmax: 2, row: row(1) }, { xmin: 2, row: row(2) }]))).toEqual([]);
    expect(rwEdges([txn(1, { marks: [m!], snapshot: new Set([0, 2]) }), writer], store([{ xmin: 2, row: row(9) }]))).toEqual([]);
    expect(rwEdges([reader, { ...writer, aborted: true }], store([{ xmin: 2, row: row(9) }]))).toEqual([]);
  });

  it('dooms the pivot while it runs, and IN once the pivot has committed — only with OUT committed first', () => {
    const edges = [
      { from: 1, to: 2, item: '', how: 'removed' as const },
      { from: 2, to: 3, item: '', how: 'removed' as const },
    ];
    const t = (commit1: number | null, commit2: number | null, commit3: number | null) => [
      txn(1, { commitAt: commit1 }),
      txn(2, { commitAt: commit2 }),
      txn(3, { commitAt: commit3 }),
    ];
    const at = (all: SsiTxn[], id: number) => doomed(all.find((x) => x.id === id)!, all, edges);
    expect(at(t(null, null, 5), 2)?.out.id).toBe(3);
    expect(at(t(null, null, null), 2)).toBeNull();
    expect(at(t(4, null, 5), 2)).toBeNull();
    expect(at(t(null, 6, 5), 1)?.pivot.id).toBe(2);
    expect(at(t(null, null, 5), 1)).toBeNull();
    expect(at(t(null, 4, 5), 1)).toBeNull();
  });
});
