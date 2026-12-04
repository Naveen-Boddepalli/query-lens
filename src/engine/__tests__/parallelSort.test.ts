/** plan.md §28.5 I5 — a parallel external sort: the answer is the serial engine's row for row, and the ticks add up. */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DATASETS } from '../datasets.ts';
import type { Dispatch, ParallelOptions } from '../parallel.ts';
import { mergePerRow, runParallelSort, sortCost } from '../parallelSort.ts';
import type { ParallelSortResult } from '../parallelSort.ts';
import { runQuery } from '../runQuery.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database } from '../types.ts';

const db = DATASETS.transactions.make();
const options = (over: Partial<ParallelOptions> = {}): ParallelOptions => ({
  workers: 4,
  morselPages: 16,
  dispatch: 'stealing',
  speeds: [1, 1, 1, 3],
  rowsPerPage: DEFAULT_ENGINE_OPTIONS.rowsPerPage,
  ...over,
});
const ok = (r: ReturnType<typeof runParallelSort>): ParallelSortResult => {
  if (!r.ok) throw new Error(r.error);
  return r;
};
const BY_AMOUNT = 'SELECT * FROM transactions ORDER BY amount';

const sqlArb = fc
  .record({
    select: fc.constantFrom('*', 'id', 'id, amount', 'status, account, id', 'amount, status'),
    where: fc.constantFrom('', 'WHERE amount > 2500', 'WHERE id <= 600', "WHERE status = 'failed'", 'WHERE amount < 0', 'WHERE id > 2900 OR amount < 100'),
    column: fc.constantFrom('id', 'account', 'amount', 'status'),
    direction: fc.constantFrom('', ' ASC', ' DESC'),
    limit: fc.constantFrom('', ' LIMIT 1', ' LIMIT 10', ' LIMIT 25 OFFSET 7', ' LIMIT 0', ' LIMIT 5000 OFFSET 2990'),
  })
  .map(({ select, where, column, direction, limit }) => `SELECT ${select} FROM transactions ${where} ORDER BY ${column}${direction}${limit}`);

describe('the parallel sort’s answer (plan.md §28.5 I5)', () => {
  it('is row for row what the engine returns sorting alone, ties in the same order, for any workers, dispatch and morsels', () => {
    fc.assert(
      fc.property(
        sqlArb,
        fc.integer({ min: 1, max: 8 }),
        fc.constantFrom<Dispatch>('static', 'shared', 'stealing'),
        fc.integer({ min: 1, max: 64 }),
        fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 8, maxLength: 8 }),
        (sql, workers, dispatch, morselPages, speeds) => {
          const parallel = ok(runParallelSort(sql, db, options({ workers, dispatch, morselPages, speeds })));
          const serial = runQuery(sql, db, DEFAULT_ENGINE_OPTIONS, { traceBudget: 100 });
          expect(serial.error, sql).toBeUndefined();
          expect(parallel.rows, sql).toEqual(serial.rows);
          if (serial.rows.length > 0) expect(parallel.columns, sql).toEqual(Object.keys(serial.rows[0]!));
        },
      ),
      { numRuns: 150, seed: 5 },
    );
  });

  it('keeps NULLs where the engine does: last ascending, first descending', () => {
    const nulls: Database = {
      tables: { t: { name: 't', columns: ['id', 'v'], rows: Array.from({ length: 40 }, (_, i) => ({ id: i + 1, v: i % 3 === 0 ? null : (i * 7) % 11 })) } },
    };
    for (const sql of ['SELECT * FROM t ORDER BY v', 'SELECT * FROM t ORDER BY v DESC', 'SELECT id FROM t ORDER BY v LIMIT 5 OFFSET 20']) {
      const parallel = ok(runParallelSort(sql, nulls, options({ morselPages: 2 })));
      expect(parallel.rows, sql).toEqual(runQuery(sql, nulls, DEFAULT_ENGINE_OPTIONS).rows);
    }
  });

  it('refuses what is not a scan, a filter and a sort, and says why', () => {
    const error = (sql: string) => {
      const r = runParallelSort(sql, db, options());
      return r.ok ? null : r.error;
    };
    expect(error('SELECT * FROM transactions')).toMatch(/a scan, a filter and a sort/);
    expect(error('SELECT status, COUNT(*) FROM transactions GROUP BY status ORDER BY status')).toMatch(/a scan, a filter and a sort/);
    expect(error('SELECT DISTINCT status FROM transactions ORDER BY status')).toMatch(/a scan, a filter and a sort/);
    expect(error('SELECT * FROM nowhere ORDER BY id')).toMatch(/no table named nowhere/);
  });
});

describe('the parallel sort’s ticks (plan.md §28.5 I5)', () => {
  it('runs every morsel once, prices each by its pages and its sort, and merges after the last run', () => {
    fc.assert(
      fc.property(
        sqlArb,
        fc.integer({ min: 1, max: 8 }),
        fc.constantFrom<Dispatch>('static', 'shared', 'stealing'),
        fc.integer({ min: 1, max: 64 }),
        fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 8, maxLength: 8 }),
        (sql, workers, dispatch, morselPages, speeds) => {
          const r = ok(runParallelSort(sql, db, options({ workers, dispatch, morselPages, speeds })));
          expect(r.runs.map((x) => x.morsel).sort((a, b) => a - b)).toEqual(r.morsels.map((m) => m.id));
          for (const run of r.runs) {
            const m = r.morsels[run.morsel]!;
            expect(m.work).toBe(m.lastPage - m.firstPage + 1 + sortCost(run.rows));
            expect(run.sortWork).toBe(sortCost(run.rows));
            expect(run.end - run.start).toBe((m.work + run.remotePages) * (speeds[run.worker] ?? 1));
          }
          for (let w = 0; w < workers; w++) {
            const mine = r.runs.filter((x) => x.worker === w).sort((a, b) => a.taken - b.taken);
            for (let k = 1; k < mine.length; k++) expect(mine[k]!.taken).toBeGreaterThanOrEqual(mine[k - 1]!.end);
          }
          const total = r.runs.reduce((s, x) => s + x.rows, 0);
          expect(r.merge.runs).toBe(r.runs.filter((x) => x.rows > 0).length);
          expect(r.merge.perRow).toBe(mergePerRow(r.merge.runs));
          expect(r.merge.rowsOut).toBeLessThanOrEqual(total);
          expect(r.merge.start).toBe(Math.max(0, ...r.runs.map((x) => x.end)));
          const fastest = Math.min(...Array.from({ length: workers }, (_, w) => speeds[w] ?? 1));
          expect(speeds[r.merge.worker]).toBe(fastest);
          expect(r.merge.end - r.merge.start).toBe(Math.max(1, r.merge.rowsOut * r.merge.perRow) * fastest);
          expect(r.ticks).toBe(r.merge.end);
          expect(r.serialTicks).toBe(r.pages + sortCost(total));
          expect(r.busy.map((b, w) => b + r.idle[w]!)).toEqual(r.busy.map(() => r.ticks));
        },
      ),
      { numRuns: 120, seed: 6 },
    );
  });

  it('one worker sorting one run makes the serial run’s comparisons, and a merge that only copies', () => {
    const r = ok(runParallelSort(BY_AMOUNT, db, options({ workers: 1, dispatch: 'static', speeds: [1] })));
    expect(r.comparisons.runs).toBe(r.serialTicks - r.pages);
    expect(r.merge.perRow).toBe(1);
    expect(r.ticks).toBe(r.serialTicks + 3000);
  });

  it('cutting the table up moves comparisons into the merge rather than saving them', () => {
    // 3,000 rows: one run of them is 36,000 comparisons; 47 runs of 64 are 18,000, and their merge 18,000 more.
    const r = ok(runParallelSort(BY_AMOUNT, db, options()));
    expect(r.serialTicks - r.pages).toBe(36_000);
    expect(r.comparisons).toEqual({ runs: 18_000, merge: 18_000 });
  });

  it('the page’s defaults: 1.53×, three quarters of it the merge; finer morsels balance and lengthen it', () => {
    const r = ok(runParallelSort(BY_AMOUNT, db, options()));
    expect(Number(r.speedup.toFixed(2))).toBe(1.53);
    expect(r.merge.end - r.merge.start).toBe(18_000);
    const at = (morselPages: number) => Number(ok(runParallelSort(BY_AMOUNT, db, options({ morselPages }))).speedup.toFixed(2));
    expect([1, 2, 4, 8, 16, 32, 64].map(at)).toEqual([1.14, 1.22, 1.32, 1.41, 1.53, 1.57, 1.49]);
    // A LIMIT stops the merge after ten rows, so the comparisons the runs saved are never paid back: more than four
    // workers' worth of speedup, against one worker sorting everything in one run.
    expect(Number(ok(runParallelSort(`${BY_AMOUNT} DESC LIMIT 10`, db, options())).speedup.toFixed(2))).toBe(6.06);
  });

  it('is the same every time: workers are a script, not threads', () => {
    expect(runParallelSort(BY_AMOUNT, db, options())).toEqual(runParallelSort(BY_AMOUNT, db, options()));
  });
});
