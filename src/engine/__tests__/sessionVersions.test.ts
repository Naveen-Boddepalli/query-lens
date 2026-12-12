/**
 * plan.md §29.5 N2 — two sessions on versions, on the engine's own heap. The oracle (rule 11) is `/tools/schedule`'s
 * versioned model: given the same script, both make the same steps wait, resume and die, every read returns the same
 * rows, and the database ends the same. They share only the lock table and the visibility rule (`mvcc.ts`).
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { runSessions } from '../sessions.ts';
import type { SessionName, SessionPhase, SessionStep } from '../sessions.ts';
import { runSchedule } from '../schedule.ts';
import type { StepPhase } from '../schedule.ts';
import { DATASETS } from '../datasets.ts';
import { HERMITAGE_TESTS, createHermitageDatabase } from '../hermitage.ts';
import { runQuery } from '../runQuery.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, Row } from '../types.ts';
import type { IsolationLevel } from '../transactionControl.ts';

const FUZZ_TIMEOUT = 60_000;
const A = (sql: string): SessionStep => ({ session: 'A', sql });
const B = (sql: string): SessionStep => ({ session: 'B', sql });
const accounts = () => DATASETS.accounts.make();
const shop = () => DATASETS.shop.make();
const phaseOf = (p: StepPhase): SessionPhase => (p === 'blocked' ? 'waiting' : p);
/** Rows as a multiset: a versioned heap returns an updated row from its new slot, the schedule from its old place. */
const bag = (rows: readonly Row[]): string[] => rows.map((r) => JSON.stringify(r)).sort();
const versioned = (script: SessionStep[], isolation: IsolationLevel, make: () => Database) =>
  runSessions(script, make(), DEFAULT_ENGINE_OPTIONS, { steal: true, force: false, isolation, versions: true });

function expectAgree(script: SessionStep[], isolation: IsolationLevel = 'repeatable-read', make: () => Database = accounts) {
  const sessions = versioned(script, isolation, make);
  const schedule = runSchedule(script, make(), DEFAULT_ENGINE_OPTIONS, { granularity: 'row', isolation, mvcc: true });
  const text = `${isolation}\n${script.map((s) => `${s.session}: ${s.sql}`).join('\n')}`;
  expect(sessions.records.map((r) => [r.index, r.phase, r.error !== undefined]), text).toEqual(
    schedule.steps.map((s) => [s.index, phaseOf(s.phase), s.error !== undefined]),
  );
  // What every read returned.
  sessions.records.forEach((r, i) => {
    const s = schedule.steps[i]!;
    if (r.run && !r.run.write && !r.error) expect(bag(r.run.rows), `${text}\nstep ${String(r.index + 1)}`).toEqual(bag(s.rows));
  });
  expect(sessions.deadlocks, text).toBe(schedule.deadlocks);
  for (const table of Object.keys(schedule.final.tables)) {
    expect(bag(sessions.database.tables[table]?.rows ?? []), `${text}\n${table}`).toEqual(bag(schedule.final.tables[table]?.rows ?? []));
  }
  return sessions;
}

const labelsOf = (r: ReturnType<typeof versioned>, index: number): string[] =>
  r.records.filter((x) => x.index === index).flatMap((x) => x.run?.events.map((e) => e.label) ?? []);

describe('two sessions on versions (plan.md §29.5 N2)', () => {
  it('B’s snapshot reads the old version of a row A changed, from the heap page, and the scan pays for the new one', () => {
    const script = [
      A('BEGIN'),
      B('BEGIN'),
      B('SELECT * FROM customers WHERE id = 1'),
      A("UPDATE customers SET city = 'Oslo' WHERE id = 1"),
      A('COMMIT'),
      B('SELECT * FROM customers'),
      B('COMMIT'),
    ];
    const r = expectAgree(script, 'repeatable-read', shop);
    const read = r.records.find((x) => x.index === 5)!;
    expect(read.run!.rows.find((row) => row.id === 1)?.city).not.toBe('Oslo');
    // The new version is on the heap, in a slot of its own; B's scan reads it and skips it.
    const labels = labelsOf(r, 5);
    expect(labels.some((l) => /^SeqScan reads the version in slot 12 of page \d+ \(made by T1\) and skips it: T1 made it and had not committed when this snapshot was taken\.$/.test(l))).toBe(true);
    // 12 customers fill three pages of four; the new version starts a fourth, which B's scan reads.
    const misses = (run: NonNullable<typeof read.run>) => run.events.filter((e) => e.stage === 'buffer' && e.action === 'miss').length;
    expect(misses(read.run!)).toBe(4);
    expect(r.heap!.filter((v) => v.table === 'customers' && v.xmin === 1)).toEqual([
      expect.objectContaining({ slot: 12, page: 3, xmin: 1, xmax: null, state: 'live' }),
    ]);
  });

  it('an index entry leads to a version the snapshot cannot see: the heap page is read, and the entry skipped', () => {
    const r = expectAgree([A('BEGIN'), B('BEGIN'), B('SELECT balance FROM accounts_heap WHERE id = 7'), A('UPDATE accounts_heap SET balance = 1 WHERE id = 7'), A('COMMIT'), B('SELECT balance FROM accounts_heap WHERE id = 7')]);
    expect(labelsOf(r, 5).some((l) => l.startsWith('The index entry leads to the version in slot 120 of page') && l.includes('which this snapshot does not see'))).toBe(true);
    expect(r.records.find((x) => x.index === 5)!.run!.rows).toEqual([expect.not.objectContaining({ balance: 1 })]);
  });

  it('an update writes a new version and stamps the old one, and a rollback undoes nothing', () => {
    const r = expectAgree([A('BEGIN'), A('UPDATE accounts_heap SET balance = 1 WHERE id = 7'), A('ROLLBACK')]);
    const update = labelsOf(r, 1).find((l) => l.startsWith('Update leaves'))!;
    expect(update).toMatch(/with T1 now in its xmax, and writes the new version .* into slot 120 of a fresh page, 30, made by T1/);
    expect(r.heap!.map((v) => [v.slot, v.xmax, v.state])).toEqual(expect.arrayContaining([[120, null, 'aborted']]));
    expect(r.records[2]!.notes.join(' ')).toMatch(/nothing is undone/);
  });

  it('VACUUM takes away what no snapshot can see, and keeps what an open one may still need', () => {
    const r = expectAgree([
      A('UPDATE accounts_heap SET balance = 1 WHERE id = 7'),
      B('BEGIN'),
      B('SELECT balance FROM accounts_heap WHERE id = 8'),
      A('UPDATE accounts_heap SET balance = 2 WHERE id = 8'),
      A('VACUUM'),
      B('COMMIT'),
      A('VACUUM'),
    ]);
    // The first VACUUM: id 7's old version is dead, id 8's is one B's snapshot still sees.
    expect(r.records[4]!.notes.join(' ')).toMatch(/removes 1 dead version from accounts_heap/);
    expect(r.records[6]!.notes.join(' ')).toMatch(/removes 1 dead version from accounts_heap/);
    expect(r.heap!.filter((v) => v.state !== 'live')).toEqual([]);
  });

  it('reuses vacuumed slots in order without overwriting a snapshot’s version', () => {
    const r = expectAgree([
      A('DELETE FROM customers WHERE id = 2'),
      B('BEGIN'),
      B('SELECT id FROM customers WHERE id = 1'),
      A('DELETE FROM customers WHERE id = 1'),
      A('VACUUM customers'),
      A("INSERT INTO customers (id, name, city) VALUES (50, 'new', 'Paris')"),
      B('SELECT id FROM customers WHERE id = 1'),
      B('COMMIT'),
      A('VACUUM customers'),
      A("UPDATE customers SET city = 'Rome' WHERE id = 3"),
    ], 'repeatable-read', shop);
    expect(r.records[6]!.run!.rows).toEqual([{ id: 1 }]);
    expect(r.heap!.find((v) => v.slot === 1)?.row.id).toBe(50);
    expect(r.heap!.find((v) => v.slot === 0)?.row).toMatchObject({ id: 3, city: 'Rome' });
  });

  it('first committer wins: a write to a row committed since the snapshot is rolled back', () => {
    const r = expectAgree([
      A('BEGIN'),
      B('BEGIN'),
      A('SELECT balance FROM accounts_heap WHERE id = 3'),
      B('UPDATE accounts_heap SET balance = 5 WHERE id = 3'),
      B('COMMIT'),
      A('UPDATE accounts_heap SET balance = 6 WHERE id = 3'),
    ]);
    expect(r.records[5]?.phase).toBe('victim');
    expect(r.records[5]?.error).toMatch(/^Could not serialize access due to a concurrent update/);
  });

  it('two writers of one row: the second waits, and loses at REPEATABLE READ once the first commits', () => {
    const r = expectAgree([A('BEGIN'), B('BEGIN'), A('UPDATE accounts_heap SET balance = 1 WHERE id = 2'), B('SELECT balance FROM accounts_heap WHERE id = 2'), B('UPDATE accounts_heap SET balance = 2 WHERE id = 2'), A('COMMIT')]);
    expect(r.records.map((x) => x.phase)).toEqual(['ran', 'ran', 'ran', 'ran', 'waiting', 'ran', 'victim']);
    // At READ COMMITTED the second runs instead, on what the first committed.
    const rc = expectAgree([A('BEGIN'), B('BEGIN'), A('UPDATE accounts_heap SET balance = 1 WHERE id = 2'), B('UPDATE accounts_heap SET balance = balance + 1 WHERE id = 2'), A('COMMIT'), B('COMMIT')], 'read-committed');
    expect(rc.records.map((x) => x.phase)).toEqual(['ran', 'ran', 'ran', 'waiting', 'ran', 'resumed', 'ran']);
    expect(rc.database.tables.accounts_heap!.rows.find((row) => row.id === 2)?.balance).toBe(2);
  });

  it('write skew gets through REPEATABLE READ and is caught at COMMIT under SERIALIZABLE', () => {
    const skew = [
      A('BEGIN'),
      B('BEGIN'),
      A('SELECT * FROM accounts_heap WHERE id = 1 OR id = 2'),
      B('SELECT * FROM accounts_heap WHERE id = 1 OR id = 2'),
      A('UPDATE accounts_heap SET balance = 0 WHERE id = 1'),
      B('UPDATE accounts_heap SET balance = 0 WHERE id = 2'),
      A('COMMIT'),
      B('COMMIT'),
    ];
    expect(expectAgree(skew, 'repeatable-read').records.every((x) => x.phase === 'ran')).toBe(true);
    const s = expectAgree(skew, 'serializable');
    expect(s.records[7]?.phase).toBe('victim');
    expect(s.records[7]?.error).toMatch(/^Could not serialize access: a row this transaction read has been changed by T1/);
  });

  it('two inserts of one key: the second waits for the first, then finds the key taken', () => {
    const r = expectAgree([
      A('BEGIN'),
      A("INSERT INTO accounts_heap VALUES (500, 'a@x', 'open', 1)"),
      B("INSERT INTO accounts_heap VALUES (500, 'b@x', 'open', 2)"),
      A('COMMIT'),
    ]);
    expect(r.records.map((x) => x.phase)).toEqual(['ran', 'ran', 'waiting', 'ran', 'resumed']);
    expect(r.records[4]!.error).toMatch(/Duplicate key/);
  });

  it('VACUUM typed in the Playground says where it runs', () => {
    expect(runQuery('vacuum customers', shop(), DEFAULT_ENGINE_OPTIONS).error?.message).toMatch(/^`VACUUM` runs in the Playground’s Two sessions dialog, kept as Versions/);
  });

  it('a write to a clustered table is refused; reading it works', () => {
    const r = versioned([A('SELECT COUNT(*) FROM accounts'), A('UPDATE accounts SET balance = 1 WHERE id = 1')], 'repeatable-read', accounts);
    expect(r.records[0]!.error).toBeUndefined();
    expect(r.records[1]!.error).toMatch(/clustered table/);
  });
});

describe('Hermitage on the engine’s heap (plan.md §29.5 N2)', () => {
  // The two-transaction schedules (T3's are the matrix's own): every read the same as the schedule tool's versions.
  const two = HERMITAGE_TESTS.filter((t) => t.steps.every((s) => s.session !== 'T3'));
  const levels: IsolationLevel[] = ['read-committed', 'repeatable-read', 'serializable'];
  it.each(two.map((t) => t.id))('%s agrees at every level', (id) => {
    const test = two.find((t) => t.id === id)!;
    const script = test.steps.map((s): SessionStep => ({ session: s.session === 'T1' ? 'A' : 'B', sql: s.sql }));
    for (const level of levels) expectAgree(script, level, createHermitageDatabase);
  });
});

describe('two sessions on versions, against the schedule tool on random scripts (plan.md §29.5 N2)', () => {
  const ids = fc.integer({ min: 1, max: 6 });
  const statement = fc.oneof(
    ids.map((k) => `UPDATE accounts_heap SET balance = ${String(k * 10)} WHERE id = ${String(k)}`),
    ids.map((k) => `SELECT id, balance FROM accounts_heap WHERE id = ${String(k)}`),
    ids.map((k) => `DELETE FROM accounts_heap WHERE id = ${String(k)}`),
    fc.integer({ min: 500, max: 503 }).map((k) => `INSERT INTO accounts_heap VALUES (${String(k)}, 'n${String(k)}', 'open', 7)`),
    fc.constant('SELECT id, balance FROM accounts_heap WHERE balance < 60'),
    fc.constant('UPDATE accounts_heap SET balance = balance + 1 WHERE id < 4'),
    fc.constant('VACUUM'),
    fc.constantFrom('BEGIN', 'BEGIN', 'COMMIT', 'ROLLBACK'),
  );
  const step = fc.tuple(fc.constantFrom<SessionName>('A', 'B'), statement).map(([session, sql]): SessionStep => ({ session, sql }));
  const levels: IsolationLevel[] = ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'];

  it('the same steps, reads and final rows on free-form scripts, VACUUM among them, at every level', () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 2, maxLength: 14 }), fc.constantFrom(...levels), (script, isolation) => {
        expectAgree(script, isolation);
      }),
      { numRuns: 300, seed: 20261209 },
    );
  }, FUZZ_TIMEOUT);

  // Two transactions on three rows, interleaved at random: where writers wait, first committers win and deadlocks happen.
  const few = fc.integer({ min: 1, max: 3 });
  const rowStatement = fc.oneof(
    { weight: 4, arbitrary: few.map((k) => `UPDATE accounts_heap SET balance = balance + ${String(k)} WHERE id = ${String(k)}`) },
    { weight: 2, arbitrary: few.map((k) => `SELECT balance FROM accounts_heap WHERE id = ${String(k)}`) },
    { weight: 1, arbitrary: few.map((k) => `DELETE FROM accounts_heap WHERE id = ${String(k)}`) },
    { weight: 1, arbitrary: fc.constant('SELECT id, balance FROM accounts_heap WHERE id < 4') },
  );
  const transaction = fc
    .tuple(fc.array(rowStatement, { minLength: 1, maxLength: 4 }), fc.constantFrom('COMMIT', 'COMMIT', 'ROLLBACK'))
    .map(([body, end]) => ['BEGIN', ...body, end]);
  const interleaved = fc
    .tuple(transaction, transaction, fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }), fc.boolean())
    .map(([a, b, picks, vacuum]) => {
      const script: SessionStep[] = [];
      let i = 0;
      let j = 0;
      let k = 0;
      while (i < a.length || j < b.length) {
        const takeA = j >= b.length || (i < a.length && (picks[k++ % picks.length] ?? true));
        script.push(takeA ? A(a[i++]!) : B(b[j++]!));
      }
      if (vacuum) script.push(A('VACUUM'), A('SELECT id, balance FROM accounts_heap WHERE id < 4'));
      return script;
    });

  it('the same waits, victims and deadlocks on interleaved transactions, at every level', () => {
    let waits = 0;
    let victims = 0;
    let deadlocks = 0;
    fc.assert(
      fc.property(interleaved, fc.constantFrom(...levels), (script, isolation) => {
        const r = expectAgree(script, isolation);
        waits += r.records.some((x) => x.phase === 'waiting') ? 1 : 0;
        victims += r.records.some((x) => x.phase === 'victim') ? 1 : 0;
        deadlocks += r.deadlocks > 0 ? 1 : 0;
      }),
      { numRuns: 600, seed: 20261209 },
    );
    // Measured with this seed (2026-12-08): 149 of 600 scripts wait, 77 lose a transaction and 6 deadlock — readers
    // never wait on versions, so deadlocks need two writers taking rows in opposite orders.
    expect(waits, 'scripts with a wait').toBeGreaterThan(100);
    expect(victims, 'scripts with a victim').toBeGreaterThan(40);
    expect(deadlocks, 'scripts with a deadlock').toBeGreaterThan(2);
  }, FUZZ_TIMEOUT);
});
