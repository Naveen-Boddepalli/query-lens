// @vitest-environment node
/**
 * `INSERT … VALUES (…), (…)` (plan.md §30 E3) beside SQLite: the same rows, or the same refusal with nothing changed —
 * without the log, on the log, and inside a transaction that is then rolled back.
 */
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_OPTIONS, runQuery } from '../src/engine/index.ts';
import type { Database, EngineOptions, Row } from '../src/engine/index.ts';
import { inSync } from '../src/engine/recovery/engineLog.ts';
import { applyLogOp, loggedRun, openEngineLog } from '../src/engine/recovery/engineLogOps.ts';
import { validate } from '../src/engine/index/index.ts';
import type { BPlusTree } from '../src/engine/index/index.ts';
import { runSchedule } from '../src/engine/schedule.ts';
import type { LockingOptions } from '../src/engine/schedule.ts';
import { runSessions } from '../src/engine/sessions.ts';

const OPTIONS: EngineOptions = { ...DEFAULT_ENGINE_OPTIONS, rowsPerPage: 3 };
const START: Row[] = [1, 2, 3, 4].map((id) => ({ id, code: `c${String(id)}` }));
const dbOf = (rows: Row[]): Database => ({
  tables: { t: { name: 't', columns: ['id', 'code'], rows, indexes: [{ columns: ['id'] }, { columns: ['code'], unique: true }] } },
});

function lite(statements: string[]): { rows: Row[]; refused: boolean[] } {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (id INTEGER, code TEXT); CREATE UNIQUE INDEX u ON t (code)');
    for (const r of START) db.prepare('INSERT INTO t VALUES (?, ?)').run(r.id as number, r.code as string);
    const refused = statements.map((sql) => {
      try {
        db.exec(sql);
        return false;
      } catch {
        return true;
      }
    });
    return { rows: db.prepare('SELECT * FROM t ORDER BY id').all().map((r) => ({ ...r }) as Row), refused };
  } finally {
    db.close();
  }
}

const byId = (rows: Row[]) => [...rows].sort((a, b) => Number(a.id) - Number(b.id));
const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => `(${String(from + i)}, 'c${String(from + i)}')`).join(', ');

const SCRIPTS: string[][] = [
  [`INSERT INTO t VALUES ${many(5, 2)}`],
  [`INSERT INTO t VALUES ${many(5, 3)}`],
  [`INSERT INTO t VALUES ${many(5, 17)}`, `INSERT INTO t VALUES ${many(40, 2)}`],
  ["INSERT INTO t (code, id) VALUES ('x', 9), (NULL, 8), (NULL, 7)"],
  // A key the table has, and one the statement itself gives twice: nothing goes in.
  ["INSERT INTO t VALUES (5, 'a'), (6, 'c2'), (7, 'b')"],
  [`INSERT INTO t VALUES ${many(5, 9)}, (99, 'c5')`, `INSERT INTO t VALUES ${many(5, 2)}`],
  // Slots given back in the middle of the heap, then more rows than they hold.
  ['DELETE FROM t WHERE id = 2', `INSERT INTO t VALUES ${many(10, 6)}`, "DELETE FROM t WHERE code = 'c11'", "UPDATE t SET code = 'z' WHERE id = 12", `INSERT INTO t VALUES ${many(20, 5)}`],
];

describe('INSERT of several rows (plan.md §30 E3)', () => {
  it.each(SCRIPTS.map((s) => [s] as const))('agrees with SQLite, logged or not: %j', (script) => {
    const wanted = lite([...script]);
    for (const logging of [false, true]) {
      let db = dbOf(START);
      let log = openEngineLog(db, OPTIONS, { steal: true, force: false });
      const refused: boolean[] = [];
      for (const sql of script) {
        const before = db.tables.t.rows;
        let trees: Record<string, BPlusTree> = {};
        const run = runQuery(sql, db, OPTIONS, { afterWrite: (t) => (trees = t), ...(logging ? { engineLog: loggedRun(log) } : {}) });
        refused.push(run.error !== undefined);
        if (!run.write) {
          expect(run.rows).toEqual([]);
          continue;
        }
        for (const tree of Object.values(trees)) expect(validate(tree)).toEqual([]);
        const pages = Object.values(trees).flatMap((tree) => Object.values(tree.nodes).map((n) => n.pageId));
        expect(new Set(pages).size).toBe(pages.length);
        db = dbOf(run.write.rows);
        if (run.write.kind === 'insert') expect(run.write.insertedCount).toBe(db.tables.t.rows.length - before.length);
        if (logging) {
          log = run.engineLog!;
          expect(inSync(log, db)).toBe(true);
          log = applyLogOp(log, { op: 'commit', txn: log.statements.at(-1)!.txn }, OPTIONS).log;
        }
        // Every row is found through each index, whichever way it got there.
        for (const row of db.tables.t.rows) {
          expect(runQuery(`SELECT id FROM t WHERE id = ${String(row.id)}`, db, OPTIONS).rows).toEqual([{ id: row.id }]);
        }
      }
      expect({ rows: byId(db.tables.t.rows), refused }).toEqual(wanted);
    }
  });

  it('is undone whole by ROLLBACK', () => {
    let db = dbOf(START);
    let log = openEngineLog(db, OPTIONS, { steal: true, force: false });
    for (const sql of ['BEGIN', `INSERT INTO t VALUES ${many(5, 8)}`, 'ROLLBACK']) {
      const run = runQuery(sql, db, OPTIONS, { engineLog: loggedRun(log) });
      expect(run.error).toBeUndefined();
      log = run.engineLog!;
      if (run.write) db = dbOf(run.write.rows);
      if (run.transaction?.database) db = run.transaction.database;
    }
    expect(db.tables.t.rows).toEqual(START);
    expect(inSync(log, db)).toBe(true);
  });

  it('never writes a new heap page and an index page to the same number', () => {
    const run = runQuery(`INSERT INTO t VALUES ${many(5, 17)}`, dbOf(START), OPTIONS);
    let index = new Set<number>();
    const again = runQuery(`INSERT INTO t VALUES ${many(5, 17)}`, dbOf(START), OPTIONS, {
      afterWrite: (trees) => (index = new Set(Object.values(trees).flatMap((t) => Object.values(t.nodes).map((n) => n.pageId)))),
    });
    expect(again.rows).toEqual(run.rows);
    const heap = run.events.flatMap((e) => (e.stage === 'lock' && e.action === 'acquire' && e.mode === 'exclusive' ? [e.pageId] : []));
    expect(new Set(heap)).toEqual(new Set([1, 2, 3, 4, 5, 6]));
    expect(heap.filter((page) => index.has(page))).toEqual([]);
  });

  it('counts the rows the Insert operator has written so far', () => {
    const { events } = runQuery("INSERT INTO t VALUES (5, 'a'), (6, 'b'), (7, 'c')", dbOf(START), OPTIONS);
    const counts = events.flatMap((e) => (e.stage === 'execute' && e.op === 'Insert' ? [e.rowsProduced] : []));
    expect(counts.at(-1)).toBe(3);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
  });

  it('says which row is refused, and why', () => {
    const own = runQuery("INSERT INTO t VALUES (5, 'a'), (6, 'a')", dbOf(START), OPTIONS);
    expect(own.error?.hint).toContain('given earlier in this INSERT');
    expect(own.error?.from).toBe("INSERT INTO t VALUES (5, 'a'), ".length);
    expect(own.events.at(-1)?.label).toContain('the one before it is dropped too');
    expect(runQuery("INSERT INTO t VALUES (5, 'a'), (6)", dbOf(START), OPTIONS).error?.message).toContain('row 2 of this INSERT gives 1 value');
    expect(runQuery("INSERT INTO t (id) VALUES (5), (6, 'a')", dbOf(START), OPTIONS).error?.message).toContain('1 column but 2 values');
  });

  const LOCKINGS: [string, LockingOptions | undefined][] = [
    ['no locks', undefined],
    ['page locks', { granularity: 'page' }],
    ['row locks', { granularity: 'row' }],
    ['next-key locks', { granularity: 'row', nextKey: true, isolation: 'serializable' }],
    ['versions', { granularity: 'row', mvcc: true }],
    ['timestamps', { granularity: 'row', protocol: 'timestamp' }],
    ['optimistic', { granularity: 'row', protocol: 'optimistic' }],
  ];
  const insert = `INSERT INTO t VALUES ${many(5, 5)}`;

  it.each(LOCKINGS)('is one statement of a scheduled transaction, with %s', (_, locking) => {
    for (const [end, rows] of [['ROLLBACK', START.length], ['COMMIT', START.length + 5]] as const) {
      const script = ['BEGIN', insert, "INSERT INTO t VALUES (50, 'x'), (51, 'c5')", end].map((sql) => ({ session: 'A', sql }));
      const run = runSchedule(script, dbOf(START), OPTIONS, locking);
      expect(run.steps.map((r) => r.error !== undefined)).toEqual([false, false, true, false]);
      expect(run.committed.tables.t.rows).toHaveLength(rows);
      expect(run.stuck).toEqual([]);
    }
  });

  it('takes a page lock on every page its rows land on', () => {
    // Five rows after 28, three to a page: two on page 9 and three on page 10. The table is long enough that each
    // DELETE goes through the index to its row's page, and only one on those two pages has to wait.
    const long = dbOf(Array.from({ length: 28 }, (_, i) => ({ id: i + 1, code: `c${String(i + 1)}` })));
    const waits = (id: number) =>
      runSchedule([{ session: 'A', sql: 'BEGIN' }, { session: 'A', sql: `INSERT INTO t VALUES ${many(29, 5)}` }, { session: 'B', sql: `DELETE FROM t WHERE id = ${String(id)}` }], long, OPTIONS, { granularity: 'page' }).stuck.length > 0;
    expect([1, 28, 33].map(waits)).toEqual([false, true, true]);
  });

  it.each([false, true])('is one statement of a session (versions: %s)', (versions) => {
    const script = (end: string) => [
      { session: 'A' as const, sql: 'BEGIN' },
      { session: 'A' as const, sql: insert },
      { session: 'A' as const, sql: "INSERT INTO t VALUES (50, 'x'), (51, 'c5')" },
      { session: 'A' as const, sql: end },
      { session: 'B' as const, sql: 'SELECT id FROM t' },
    ];
    for (const [end, rows] of [['ROLLBACK', START.length], ['COMMIT', START.length + 5]] as const) {
      const run = runSessions(script(end), dbOf(START), OPTIONS, { steal: true, force: false, versions });
      expect(run.records.map((r) => r.error !== undefined)).toEqual([false, false, true, false, false]);
      expect(run.records.at(-1)!.run!.rows).toHaveLength(rows);
    }
  });
});
