/**
 * plan.md §29.5 N1 — two sessions on one database, the engine's log and lock table. The oracle (rule 11) is
 * `/tools/schedule`'s model with row locks: given the same script, both must make the same steps wait, resume and die
 * in a deadlock, and leave the same rows. They share only the lock table.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { runSessions } from '../sessions.ts';
import type { SessionName, SessionPhase, SessionStep } from '../sessions.ts';
import { runSchedule } from '../schedule.ts';
import type { StepPhase } from '../schedule.ts';
import { DATASETS } from '../datasets.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, Row } from '../types.ts';
import type { IsolationLevel } from '../transactionControl.ts';

const shop = () => DATASETS.shop.make();
/** A fuzz runs two engines on hundreds of scripts: a second or two alone, far more under the whole suite's load. */
const FUZZ_TIMEOUT = 60_000;
const CHOICE = { steal: true, force: false };
const A = (sql: string): SessionStep => ({ session: 'A', sql });
const B = (sql: string): SessionStep => ({ session: 'B', sql });

const phaseOf = (p: StepPhase): SessionPhase => (p === 'blocked' ? 'waiting' : p);
const rowsOf = (db: Database, table: string): Row[] => db.tables[table]?.rows ?? [];

/** Both engines on one script: each step's phases, in order, the deadlocks, and every table's final rows. */
function both(script: SessionStep[], isolation: IsolationLevel = 'repeatable-read', make: () => Database = shop) {
  const sessions = runSessions(script, make(), DEFAULT_ENGINE_OPTIONS, { ...CHOICE, isolation });
  const schedule = runSchedule(script, make(), DEFAULT_ENGINE_OPTIONS, { granularity: 'row', isolation });
  return {
    sessions,
    schedule,
    phases: { sessions: sessions.records.map((r) => [r.index, r.phase]), schedule: schedule.steps.map((s) => [s.index, phaseOf(s.phase)]) },
  };
}
const accounts = () => DATASETS.accounts.make();
function expectAgree(script: SessionStep[], isolation?: IsolationLevel, make: () => Database = shop) {
  const { sessions, schedule, phases } = both(script, isolation, make);
  const text = script.map((s) => `${s.session}: ${s.sql}`).join('\n');
  expect(phases.sessions, text).toEqual(phases.schedule);
  expect(sessions.deadlocks, text).toBe(schedule.deadlocks);
  for (const table of Object.keys(schedule.final.tables)) expect(rowsOf(sessions.database, table), `${text}\n${table}`).toEqual(rowsOf(schedule.final, table));
  return sessions;
}

describe('a second session waits on the first (plan.md §29.5 N1)', () => {
  it('a reused first slot makes B wait before it can lock the second row', () => {
    const r = expectAgree([
      A('BEGIN'),
      B('DELETE FROM customers WHERE id = 1'),
      A("INSERT INTO customers (id, name, city) VALUES (50, 'n50', 'Paris')"),
      B('DELETE FROM customers WHERE id = 2'),
      A('DELETE FROM customers WHERE id = 2'),
      A('COMMIT'),
    ]);
    expect(r.records.map((x) => x.phase)).toEqual(['ran', 'ran', 'ran', 'waiting', 'ran', 'ran', 'resumed']);
    expect(r.deadlocks).toBe(0);
    expect(r.database.tables.customers!.rows[0]!.id).toBe(50);
  });

  it('B’s update of a row A changed waits, runs when A commits, and the schedule tool agrees', () => {
    const r = expectAgree([
      A('BEGIN'),
      A("UPDATE customers SET city = 'Oslo' WHERE id = 1"),
      B('BEGIN'),
      B("UPDATE customers SET city = 'Rome' WHERE id = 1"),
      A('COMMIT'),
      B('COMMIT'),
    ]);
    expect(r.records.map((x) => x.phase)).toEqual(['ran', 'ran', 'ran', 'waiting', 'ran', 'resumed', 'ran']);
    const waited = r.records.find((x) => x.phase === 'waiting')!;
    expect(waited.waitingFor).toEqual({ lock: 'the row of customers with id = 1', holder: 'A' });
    expect(rowsOf(r.database, 'customers').find((c) => c.id === 1)?.city).toBe('Rome');
    // Both transactions are in the one log, A's committed first.
    const commits = r.log!.log.filter((rec) => rec.type === 'commit').map((rec) => rec.txn);
    expect(commits).toEqual(['T1', 'T2']);
  });

  it('a session’s later steps queue behind its waiting statement', () => {
    const r = expectAgree([
      A('BEGIN'),
      A("UPDATE customers SET city = 'Oslo' WHERE id = 2"),
      B('BEGIN'),
      B('SELECT name FROM customers WHERE id = 2'),
      B('COMMIT'),
      A('ROLLBACK'),
    ]);
    expect(r.records.filter((x) => x.phase === 'queued').map((x) => x.sql)).toEqual(['COMMIT']);
    expect(r.open).toEqual({ A: null, B: null });
  });

  it('a rollback gives the rows back through the log, and the waiter sees them', () => {
    const r = expectAgree([
      A('BEGIN'),
      A('DELETE FROM customers WHERE id = 3'),
      B('SELECT name FROM customers WHERE id = 3'),
      A('ROLLBACK'),
    ]);
    const resumed = r.records.find((x) => x.phase === 'resumed')!;
    expect(resumed.run?.rows).toEqual([{ name: 'carmen' }]);
  });

  it('a statement that would wait for ever waits, visibly, until the other session ends', () => {
    const r = runSessions([A('BEGIN'), A("UPDATE customers SET city = 'Oslo' WHERE id = 1"), B("UPDATE customers SET city = 'Rome' WHERE id = 1")], shop(), DEFAULT_ENGINE_OPTIONS, CHOICE);
    expect(r.waiting.B?.waitingFor?.holder).toBe('A');
    expect(r.open.A?.txn).toBe('T1');
  });
});

describe('deadlocks (plan.md §29.5 N1)', () => {
  // `accounts_heap` has 120 rows and a unique index on `id` (and, unlike `accounts`, no clustering the log refuses), so a lookup by id fetches one row and locks only it — on a
  // dozen rows the planner scans, and a scan's shared locks make the second session wait before any cycle can form.
  it('two transactions each waiting on the other: the younger is rolled back through the log', () => {
    const r = expectAgree(
      [
        A('BEGIN'),
        B('BEGIN'),
        A('UPDATE accounts_heap SET balance = 1 WHERE id = 1'),
        B('UPDATE accounts_heap SET balance = 2 WHERE id = 2'),
        A('UPDATE accounts_heap SET balance = 1 WHERE id = 2'),
        B('UPDATE accounts_heap SET balance = 2 WHERE id = 1'),
        A('COMMIT'),
      ],
      'repeatable-read',
      accounts,
    );
    expect(r.deadlocks).toBe(1);
    const victim = r.records.find((x) => x.phase === 'victim')!;
    expect(victim.session).toBe('B');
    expect(victim.error).toMatch(/^Deadlock: /);
    expect(r.log!.log.some((rec) => rec.type === 'clr')).toBe(true);
    const rows = rowsOf(r.database, 'accounts_heap');
    expect(rows.find((c) => c.id === 1)?.balance).toBe(1);
    expect(rows.find((c) => c.id === 2)?.balance).toBe(1);
  });
});

describe('isolation levels (plan.md §29.5 N1)', () => {
  const READ_THEN_WRITE = [A('BEGIN'), A('SELECT city FROM customers WHERE id = 4'), B("UPDATE customers SET city = 'Rome' WHERE id = 4"), A('COMMIT')];
  it('REPEATABLE READ holds a read lock to the end; READ COMMITTED gives it back; READ UNCOMMITTED takes none', () => {
    expect(expectAgree(READ_THEN_WRITE, 'repeatable-read').records.some((x) => x.phase === 'waiting')).toBe(true);
    expect(expectAgree(READ_THEN_WRITE, 'read-committed').records.some((x) => x.phase === 'waiting')).toBe(false);
    const dirty = [A('BEGIN'), A("UPDATE customers SET city = 'Oslo' WHERE id = 4"), B('SELECT city FROM customers WHERE id = 4'), A('ROLLBACK')];
    const r = expectAgree(dirty, 'read-uncommitted');
    expect(r.records.find((x) => x.session === 'B')?.run?.rows).toEqual([{ city: 'Oslo' }]);
  });

  it('SERIALIZABLE holds a predicate lock, so an insert that would match waits', () => {
    const r = expectAgree(
      [A('BEGIN'), A("SELECT name FROM customers WHERE city = 'Paris'"), B("INSERT INTO customers (id, name, city) VALUES (99, 'zed', 'Paris')"), A('COMMIT')],
      'serializable',
    );
    expect(r.records.find((x) => x.session === 'B')?.phase).toBe('waiting');
  });

  it('BEGIN ISOLATION LEVEL sets one transaction’s level', () => {
    expectAgree([A('BEGIN ISOLATION LEVEL READ COMMITTED'), A('SELECT city FROM customers WHERE id = 5'), B("UPDATE customers SET city = 'Rome' WHERE id = 5"), A('COMMIT')]);
  });
});

describe('the schedule tool agrees on any script (plan.md §29.5 N1, rule 11)', () => {
  const ids = fc.integer({ min: 1, max: 6 });
  const statement = fc.oneof(
    ids.map((k) => `UPDATE customers SET city = 'X${String(k)}' WHERE id = ${String(k)}`),
    ids.map((k) => `SELECT name FROM customers WHERE id = ${String(k)}`),
    ids.map((k) => `DELETE FROM customers WHERE id = ${String(k)}`),
    fc.integer({ min: 50, max: 59 }).map((k) => `INSERT INTO customers (id, name, city) VALUES (${String(k)}, 'n${String(k)}', 'Paris')`),
    fc.constant("SELECT name FROM customers WHERE city = 'Paris'"),
    fc.constant("UPDATE customers SET city = 'Lyon' WHERE city = 'Paris'"),
    fc.constantFrom('BEGIN', 'BEGIN', 'COMMIT', 'ROLLBACK'),
  );
  const step = fc.tuple(fc.constantFrom<SessionName>('A', 'B'), statement).map(([session, sql]): SessionStep => ({ session, sql }));
  const levels: IsolationLevel[] = ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'];

  it('the same waits, resumes, victims and final rows, at every isolation level', () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 2, maxLength: 14 }), fc.constantFrom(...levels), (script, isolation) => {
        expectAgree(script, isolation);
      }),
      { numRuns: 300, seed: 20261207 },
    );
  }, FUZZ_TIMEOUT);

  // Lookups by `id` on 120 rows lock one row each, so two transactions that take rows in opposite orders deadlock. Each
  // session's script is BEGIN, a few reads and writes of three rows, and an end; the two are interleaved at random.
  const few = fc.integer({ min: 1, max: 3 });
  const rowStatement = fc.oneof(
    { weight: 4, arbitrary: few.map((k) => `UPDATE accounts_heap SET balance = ${String(k)} WHERE id = ${String(k)}`) },
    { weight: 2, arbitrary: few.map((k) => `SELECT balance FROM accounts_heap WHERE id = ${String(k)}`) },
    { weight: 1, arbitrary: few.map((k) => `DELETE FROM accounts_heap WHERE id = ${String(k)}`) },
  );
  const transaction = fc
    .tuple(fc.array(rowStatement, { minLength: 1, maxLength: 4 }), fc.constantFrom('COMMIT', 'ROLLBACK'))
    .map(([body, end]) => ['BEGIN', ...body, end]);
  const interleaved = fc
    .tuple(transaction, transaction, fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }))
    .map(([a, b, picks]) => {
      const script: SessionStep[] = [];
      let i = 0;
      let j = 0;
      let k = 0;
      while (i < a.length || j < b.length) {
        const takeA = j >= b.length || (i < a.length && (picks[k++ % picks.length] ?? true));
        script.push(takeA ? A(a[i++]!) : B(b[j++]!));
      }
      return script;
    });

  it('and on single-row locks, where deadlocks happen — the same victims', () => {
    let deadlocked = 0;
    fc.assert(
      fc.property(interleaved, fc.constantFrom(...levels), (script, isolation) => {
        deadlocked += expectAgree(script, isolation, accounts).deadlocks > 0 ? 1 : 0;
      }),
      { numRuns: 600, seed: 20261208 },
    );
    // Measured with this seed (2026-12-07): 23 of 600 scripts deadlock — every one with the same victim as the
    // schedule tool's, since the property above holds for each.
    expect(deadlocked, 'scripts with a deadlock').toBeGreaterThan(12);
  }, FUZZ_TIMEOUT);
});
