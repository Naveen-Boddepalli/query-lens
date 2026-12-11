/**
 * plan.md §28.5 Q5 — InnoDB's locking writes under versions. At `REPEATABLE READ` an `UPDATE`, a `DELETE` and a locking
 * read (`FOR UPDATE`, `FOR SHARE`) are current reads under next-key locks — the records they scan and the gaps between
 * them — while a plain read stays a snapshot read that locks nothing.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DOCUMENTED,
  HERMITAGE_LEVELS,
  WRITE_PREDICATE_DOCUMENTED,
  WRITE_PREDICATE_TESTS,
  createHermitageDatabase,
  hermitageMatrix,
  runHermitage,
  writePredicateMatrix,
} from '../hermitage.ts';
import { parseStatement } from '../parser/index.ts';
import { precedenceGraph } from '../precedence.ts';
import { runQuery } from '../runQuery.ts';
import { runSchedule } from '../schedule.ts';
import type { LockingOptions, ScheduleResult, ScheduleStep } from '../schedule.ts';
import { createAccountsDatabase } from '../seed.ts';
import type { Database } from '../types.ts';

const s = (session: string, sql: string): ScheduleStep => ({ session, sql });
const INNODB: LockingOptions = { granularity: 'row', isolation: 'repeatable-read', mvcc: true, currentWrites: true, nextKey: true };
/** InnoDB as it was before Q5: current-read writes, but no gap locks under versions. */
const NO_GAPS: LockingOptions = { granularity: 'row', isolation: 'repeatable-read', mvcc: true, currentWrites: true };
const POSTGRES: LockingOptions = { granularity: 'row', isolation: 'repeatable-read', mvcc: true };
const LOCKS: LockingOptions = { granularity: 'row', isolation: 'repeatable-read' };
const run = (steps: ScheduleStep[], locking: LockingOptions = INNODB, db: Database = createAccountsDatabase(20)) =>
  runSchedule(steps, db, undefined, locking);
const gapsHeld = (result: ScheduleResult, step: number): number =>
  (result.steps[step]!.keyLocks ?? []).filter((k) => k.part === 'gap' && k.holders.length > 0).length;

describe('FOR UPDATE and FOR SHARE parse (plan.md §28.5 Q5)', () => {
  it('as the last clause of a plain SELECT, after LIMIT', () => {
    const update = parseStatement('SELECT * FROM accounts WHERE id = 1 FOR UPDATE');
    expect(update.ok && update.ast.kind === 'select' && update.ast.lock?.mode).toBe('update');
    const share = parseStatement('select balance from accounts order by id limit 2 for share;');
    expect(share.ok && share.ast.kind === 'select' && share.ast.lock?.mode).toBe('share');
    const plain = parseStatement('SELECT * FROM accounts');
    expect(plain.ok && plain.ast.kind === 'select' && plain.ast.lock).toBeUndefined();
  });

  it('refused where it would lock more than one table’s rows, or a group of them', () => {
    const refusal = (sql: string) => {
      const out = parseStatement(sql);
      return out.ok ? null : out.error.message;
    };
    expect(refusal('SELECT COUNT(*) FROM accounts FOR UPDATE')).toMatch(/not supported on a query with an aggregate/);
    expect(refusal('SELECT DISTINCT owner FROM accounts FOR SHARE')).toMatch(/with DISTINCT/);
    expect(refusal('SELECT owner FROM accounts GROUP BY owner FOR UPDATE')).toMatch(/with GROUP BY/);
    expect(refusal('SELECT * FROM accounts FOR DELETE')).toMatch(/Expected UPDATE or SHARE after FOR/);
  });

  it('with one session there is no one to lock out: the Playground reads it as the plain SELECT', () => {
    const db = createAccountsDatabase(20);
    const locked = runQuery('SELECT * FROM accounts WHERE id > 15 FOR UPDATE', db);
    const plain = runQuery('SELECT * FROM accounts WHERE id > 15', db);
    expect(locked.error).toBeUndefined();
    expect(locked.rows).toEqual(plain.rows);
  });
});

describe('InnoDB’s writes take next-key locks under versions (plan.md §28.5 Q5)', () => {
  const RANGE_WRITE = [
    s('A', 'BEGIN'),
    s('A', 'UPDATE accounts SET balance = 0 WHERE id > 18'),
    s('B', "INSERT INTO accounts VALUES (25, 'zed', 1)"),
    s('A', 'SELECT * FROM accounts WHERE id > 18'),
    s('A', 'COMMIT'),
  ];

  it('an insert into the range an UPDATE scanned waits for it to end', () => {
    const result = run(RANGE_WRITE);
    expect(result.steps[1]!.notes.join(' ')).toMatch(/A also locks 3 gaps in accounts\.id/);
    expect(result.steps[2]!.phase).toBe('blocked');
    expect(result.steps[2]!.waitingOn).toEqual(['A']);
    expect(result.steps[2]!.notes.join(' ')).toMatch(/requests an exclusive lock on the gap above the last key in accounts\.id, held by A/);
    expect(result.steps.at(-1)!.phase).toBe('resumed');
    expect(result.final.tables.accounts!.rows.map((r) => r.id)).toContain(25);

    // Before Q5 the same InnoDB let it straight in.
    const before = run(RANGE_WRITE, NO_GAPS);
    expect(before.steps[2]!.phase).toBe('ran');
    expect(before.steps.flatMap((st) => st.keyLocks ?? [])).toEqual([]);
  });

  it('a plain read locks nothing: the insert goes in, and the read, a snapshot, does not see it', () => {
    const result = run([
      s('A', 'BEGIN'),
      s('A', 'SELECT * FROM accounts WHERE id > 18'),
      s('B', "INSERT INTO accounts VALUES (25, 'zed', 1)"),
      s('A', 'SELECT * FROM accounts WHERE id > 18'),
      s('A', 'COMMIT'),
    ]);
    expect(gapsHeld(result, 1)).toBe(0);
    expect(result.steps[2]!.phase).toBe('ran');
    expect(result.steps[3]!.rows).toHaveLength(2);
  });

  it('a DELETE’s range too, and an UPDATE by a unique key that finds its row locks only the row', () => {
    const del = run([s('A', 'BEGIN'), s('A', 'DELETE FROM accounts WHERE id BETWEEN 5 AND 7'), s('B', "INSERT INTO accounts VALUES (25, 'zed', 1)")]);
    expect(gapsHeld(del, 1)).toBeGreaterThan(0);
    expect(del.steps[2]!.phase).toBe('ran');
    const one = run([s('A', 'BEGIN'), s('A', 'UPDATE accounts SET balance = 0 WHERE id = 3')]);
    expect(gapsHeld(one, 1)).toBe(0);
  });

  it('a write whose range covers another transaction’s uncommitted row waits for that row, then updates it too', () => {
    const result = run([
      s('A', 'BEGIN'),
      s('A', "INSERT INTO accounts VALUES (25, 'zed', 1)"),
      s('B', 'BEGIN'),
      s('B', 'UPDATE accounts SET balance = 0 WHERE id > 18'),
      s('A', 'COMMIT'),
      s('B', 'COMMIT'),
    ]);
    const update = result.steps.filter((st) => st.sql.startsWith('UPDATE'));
    expect(update[0]!.phase).toBe('blocked');
    expect(update[0]!.notes.join(' ')).toMatch(/row of accounts with id = 25, held by A/);
    expect(update[1]!.phase).toBe('resumed');
    expect(update[1]!.rows.map((r) => r.id)).toEqual([19, 20, 25]);
  });
});

describe('locking reads (plan.md §28.5 Q5)', () => {
  it('on InnoDB, a current read under next-key locks: a phantom cannot get in, and a plain read keeps its snapshot', () => {
    const result = run([
      s('A', 'BEGIN'),
      s('A', 'SELECT * FROM accounts WHERE id > 18 FOR UPDATE'),
      s('B', "INSERT INTO accounts VALUES (25, 'zed', 1)"),
      s('A', 'SELECT * FROM accounts WHERE id > 18 FOR UPDATE'),
      s('A', 'COMMIT'),
    ]);
    expect(result.steps[1]!.notes.join(' ')).toMatch(/A's FOR UPDATE is a current read/);
    expect(result.steps[1]!.notes.join(' ')).toMatch(/exclusive lock on the row of accounts with id = 19/);
    expect(gapsHeld(result, 1)).toBe(3);
    expect(result.steps[2]!.phase).toBe('blocked');
    expect(result.steps[3]!.rows).toHaveLength(2);
    expect(precedenceGraph(result).cycle).toBeNull();
  });

  it('reads what is committed now, where a plain read in the same transaction reads its snapshot', () => {
    const result = run([
      s('A', 'BEGIN'),
      s('A', 'SELECT balance FROM accounts WHERE id = 1'),
      s('B', 'UPDATE accounts SET balance = 50 WHERE id = 1'),
      s('A', 'SELECT balance FROM accounts WHERE id = 1'),
      s('A', 'SELECT balance FROM accounts WHERE id = 1 FOR SHARE'),
      s('A', 'SELECT balance FROM accounts WHERE id = 1'),
      s('A', 'COMMIT'),
    ]);
    expect([1, 3, 4, 5].map((i) => result.steps[i]!.rows[0]!.balance)).toEqual([100, 100, 50, 100]);
  });

  it('turns the lost update into a wait: the second reader waits for the first to commit, then reads its value', () => {
    const steps = (lock: string) => [
      s('A', 'BEGIN'),
      s('B', 'BEGIN'),
      s('A', `SELECT balance FROM accounts WHERE id = 1${lock}`),
      s('B', `SELECT balance FROM accounts WHERE id = 1${lock}`),
      s('A', 'UPDATE accounts SET balance = 110 WHERE id = 1'),
      s('A', 'COMMIT'),
      s('B', 'UPDATE accounts SET balance = 120 WHERE id = 1'),
      s('B', 'COMMIT'),
    ];
    const plain = run(steps(''));
    expect(plain.steps.flatMap((st) => st.anomalies).map((a) => a.kind)).toContain('lost-update');

    const locked = run(steps(' FOR UPDATE'));
    expect(locked.steps[3]!.phase).toBe('blocked');
    const read = locked.steps.find((st) => st.session === 'B' && st.phase === 'resumed' && st.sql.startsWith('SELECT'))!;
    expect(read.rows[0]!.balance).toBe(110);
    expect(locked.steps.flatMap((st) => st.anomalies)).toEqual([]);
    expect(precedenceGraph(locked).cycle).toBeNull();
  });

  it('on PostgreSQL’s versions, locks the snapshot’s rows, and a row changed since by a committed transaction is a conflict', () => {
    const steps = [
      s('A', 'BEGIN'),
      s('A', 'SELECT balance FROM accounts WHERE id = 1'),
      s('B', 'UPDATE accounts SET balance = 50 WHERE id = 1'),
      s('A', 'SELECT balance FROM accounts WHERE id = 1 FOR UPDATE'),
    ];
    const pg = run(steps, POSTGRES);
    expect(pg.steps[3]!.phase).toBe('victim');
    expect(pg.steps[3]!.error).toMatch(/^Could not serialize access due to a concurrent update: a row this FOR UPDATE read/);
    const innodb = run(steps);
    expect(innodb.steps[3]!.phase).toBe('ran');
    expect(innodb.steps[3]!.rows[0]!.balance).toBe(50);
    // At READ COMMITTED each statement has a fresh snapshot, so there is nothing stale to refuse.
    expect(run(steps, { ...POSTGRES, isolation: 'read-committed' }).steps[3]!.phase).toBe('ran');
  });

  it('a PostgreSQL FOR UPDATE takes no lock on the rows its scan passed over', () => {
    const result = run([s('A', 'BEGIN'), s('A', 'SELECT * FROM accounts WHERE balance > 100 FOR UPDATE'), s('B', 'UPDATE accounts SET balance = 1 WHERE id = 1')], POSTGRES);
    expect(result.steps[2]!.phase).toBe('ran');
  });

  it('on the locks engine FOR UPDATE takes X where a read takes S, and a FOR SHARE outlives its statement at READ COMMITTED', () => {
    const reader = (lock: string) => [s('A', 'BEGIN'), s('A', `SELECT * FROM accounts WHERE id = 1${lock}`), s('B', 'SELECT * FROM accounts WHERE id = 1')];
    expect(run(reader(''), LOCKS).steps[2]!.phase).toBe('ran');
    expect(run(reader(' FOR UPDATE'), LOCKS).steps[2]!.phase).toBe('blocked');

    const rc: LockingOptions = { ...LOCKS, isolation: 'read-committed' };
    const writer = (lock: string) => [s('A', 'BEGIN'), s('A', `SELECT * FROM accounts WHERE id = 1${lock}`), s('B', 'UPDATE accounts SET balance = 1 WHERE id = 1')];
    expect(run(writer(''), rc).steps[2]!.phase).toBe('ran');
    expect(run(writer(' FOR SHARE'), rc).steps[2]!.phase).toBe('blocked');
  });

  it('the two lock-free protocols read it as a plain read', () => {
    for (const protocol of ['timestamp', 'optimistic'] as const) {
      const result = run(
        [s('A', 'BEGIN'), s('A', 'SELECT * FROM accounts WHERE id = 1 FOR UPDATE'), s('B', 'UPDATE accounts SET balance = 1 WHERE id = 1')],
        { granularity: 'row', protocol },
      );
      expect(result.steps.map((st) => st.phase), protocol).toEqual(['ran', 'ran', 'ran']);
    }
  });
});

describe('the InnoDB column, with locking writes (plan.md §28.5 Q5)', () => {
  it('every published cell of the matrix still agrees with MySQL’s page', () => {
    for (const cell of hermitageMatrix('innodb')) {
      const published = DOCUMENTED.innodb[cell.level][cell.test];
      if (published === null || (cell.level === 'read-uncommitted' && cell.test === 'OTV')) continue;
      expect(cell.occurred, `${cell.test} at ${cell.level}`).toBe(published);
    }
  });

  it('and so does every write-predicate cell the page published: five of them', () => {
    const cells = writePredicateMatrix();
    let checked = 0;
    for (const cell of cells) {
      const published = WRITE_PREDICATE_DOCUMENTED[cell.level][cell.test];
      if (published === undefined) continue;
      checked += 1;
      expect(cell.occurred, `${cell.test} (write) at ${cell.level}`).toBe(published);
    }
    expect(checked).toBe(5);
    expect(cells).toHaveLength(WRITE_PREDICATE_TESTS.length * HERMITAGE_LEVELS.length);
  });

  it('PMP on a write at REPEATABLE READ: the delete waits, then removes the row T1 made 20, and T2 still reads 2 => 20', () => {
    const { result } = runHermitage(WRITE_PREDICATE_TESTS[0]!, 'repeatable-read', 'innodb');
    const del = result.steps.filter((st) => st.sql.startsWith('DELETE'));
    expect(del.map((st) => st.phase)).toEqual(['blocked', 'resumed']);
    expect(del[1]!.rows.map((r) => r.id)).toEqual([1]);
    const last = result.steps.find((st) => st.session === 'T2' && st.sql === 'SELECT * FROM test')!;
    expect(last.rows.find((r) => r.id === 2)?.value).toBe(20);
  });

  it('G-single on a write at REPEATABLE READ: the delete removes nothing, and T1 then reads 2 => 20', () => {
    const { result } = runHermitage(WRITE_PREDICATE_TESTS[1]!, 'repeatable-read', 'innodb');
    expect(result.steps.find((st) => st.sql.startsWith('DELETE'))!.rows).toEqual([]);
  });

  it('the page’s SERIALIZABLE order for PMP is prevented too — by a wait, where MySQL’s ended in a deadlock', () => {
    const steps = [
      s('T1', 'BEGIN'),
      s('T2', 'BEGIN'),
      s('T2', 'SELECT * FROM test WHERE value = 20'),
      s('T1', 'UPDATE test SET value = value + 10'),
      s('T2', 'DELETE FROM test WHERE value = 20'),
      s('T2', 'COMMIT'),
      s('T1', 'COMMIT'),
    ];
    const result = runSchedule(steps, createHermitageDatabase(), undefined, { granularity: 'row', isolation: 'serializable', nextKey: true });
    // T1's update waits on T2's shared locks. MySQL then refuses T2's upgrade to X behind T1's queued request and
    // calls it a deadlock; this lock table lets the only holder upgrade, so T2 deletes what it read and commits, and
    // T1 runs after it — serially, T2 then T1.
    expect(result.steps.find((st) => st.session === 'T1' && st.sql.startsWith('UPDATE'))!.phase).toBe('blocked');
    const read = result.steps.find((st) => st.session === 'T2' && st.sql.startsWith('SELECT'))!;
    const del = result.steps.find((st) => st.session === 'T2' && st.sql.startsWith('DELETE'))!;
    expect(del.rows.map((r) => r.id)).toEqual(read.rows.map((r) => r.id));
    expect(result.deadlocks).toBe(0);
    const graph = precedenceGraph(result);
    expect(graph.order?.map((node) => graph.nodes.find((n) => n.id === node)?.label)).toEqual(['T2', 'T1']);
  });
});

describe('InnoDB with locking reads is serializable (plan.md §28.5 Q5)', () => {
  // Keys ten apart, so inserts and moved keys have gaps inside the range to land in.
  const spaced = (): Database => {
    const db = createAccountsDatabase(20);
    const table = db.tables.accounts!;
    return { tables: { accounts: { ...table, rows: table.rows.map((r, i) => ({ ...r, id: (i + 1) * 10 })) } } };
  };

  it('no random schedule whose every read is FOR UPDATE or FOR SHARE has a cycle, a phantom or a changed re-read', () => {
    const id = fc.integer({ min: 1, max: 21 }).map((n) => n * 10);
    const near = fc.integer({ min: 0, max: 215 });
    const lock = fc.constantFrom(' FOR UPDATE', ' FOR SHARE');
    const op = fc.oneof(
      fc.tuple(near, fc.integer({ min: 0, max: 60 }), lock).map(([lo, w, l]) => `SELECT * FROM accounts WHERE id BETWEEN ${String(lo)} AND ${String(lo + w)}${l}`),
      fc.tuple(near, lock).map(([lo, l]) => `SELECT * FROM accounts WHERE id > ${String(lo)}${l}`),
      fc.tuple(near, lock).map(([k, l]) => `SELECT balance FROM accounts WHERE id = ${String(k)}${l}`),
      lock.map((l) => `SELECT * FROM accounts WHERE balance > 4${l}`),
      near.map((k) => `INSERT INTO accounts VALUES (${String(k)}, 'x', 7)`),
      id.map((k) => `UPDATE accounts SET balance = balance + 1 WHERE id = ${String(k)}`),
      id.map((k) => `DELETE FROM accounts WHERE id = ${String(k)}`),
      fc.tuple(near, fc.integer({ min: 0, max: 40 })).map(([lo, w]) => `DELETE FROM accounts WHERE id BETWEEN ${String(lo)} AND ${String(lo + w)}`),
    );
    const txn = (session: string) =>
      fc
        .tuple(fc.array(op, { minLength: 1, maxLength: 4 }), fc.integer({ min: 0, max: 4 }))
        .map(([ops, end]) => [s(session, 'BEGIN'), ...ops.map((sql) => s(session, sql)), s(session, end === 0 ? 'ROLLBACK' : 'COMMIT')]);
    const schedule = fc
      .tuple(txn('A'), txn('B'), txn('C'), fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 30, maxLength: 30 }))
      .map(([a, b, c, picks]) => {
        const queues = [a, b, c].map((q) => [...q]);
        const out: ScheduleStep[] = [];
        for (const p of picks) {
          const q = queues[p]!.length > 0 ? queues[p]! : queues.find((x) => x.length > 0);
          if (q) out.push(q.shift()!);
        }
        for (const q of queues) out.push(...q);
        return out;
      });
    fc.assert(
      fc.property(schedule, (steps) => {
        const result = run(steps, INNODB, spaced());
        const g = precedenceGraph(result);
        const said = JSON.stringify(steps);
        expect(g.cycle, said).toBeNull();
        expect(g.unseen, said).toEqual([]);
        expect(result.steps.flatMap((st) => st.anomalies).map((a) => a.kind), said).toEqual([]);
      }),
      { numRuns: 300, seed: 28 },
    );
  }, 120_000);
});
