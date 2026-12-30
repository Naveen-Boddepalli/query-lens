// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_OPTIONS, runQuery } from '../src/engine/index.ts';
import type { Database, EngineOptions } from '../src/engine/index.ts';

const ROWS = [[1, 9, 'x'], [2, 5, 'y'], [3, 7, 'x'], [4, 2, 'z'], [5, 1, 'x'], [6, 4, 'y']].map(([id, n, tag]) => ({ id: id, n: n, tag: tag }));
const DB: Database = { tables: { t: { name: 't', columns: ['id', 'n', 'tag'], rows: ROWS } } };

const run = (sql: string, options: Partial<EngineOptions> = {}) => {
  const result = runQuery(sql, DB, { ...DEFAULT_ENGINE_OPTIONS, ...options });
  if (result.error) throw new Error(result.error.message);
  return result;
};
const errorOf = (sql: string) => runQuery(sql, DB, DEFAULT_ENGINE_OPTIONS).error;

function sqlite(sql: string) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE t (id INTEGER, n INTEGER, tag TEXT); INSERT INTO t VALUES ${ROWS.map((r) => `(${String(r.id)}, ${String(r.n)}, '${String(r.tag)}')`).join(', ')}`);
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

describe('names the SELECT list gives (plan.md §30 E2)', () => {
  // The first four sorted by the stored column `id` or `n` before, whatever the list called by that name.
  it.each([
    'SELECT n AS id FROM t ORDER BY id',
    'SELECT n AS id, id AS n FROM t ORDER BY n',
    'SELECT n * -1 AS n FROM t ORDER BY n LIMIT 2',
    'SELECT DISTINCT n AS id FROM t ORDER BY id',
    'SELECT n AS x FROM t ORDER BY x DESC',
    'SELECT DISTINCT n % 3 AS r FROM t ORDER BY r DESC',
    'SELECT DISTINCT n AS x FROM t ORDER BY n',
    'SELECT id, n * id AS total FROM t ORDER BY total DESC, id LIMIT 3',
    'SELECT tag, COUNT(*) AS c, SUM(n) AS s FROM t GROUP BY tag ORDER BY c DESC, s',
    'SELECT tag AS label, MAX(n) AS n FROM t GROUP BY tag ORDER BY n DESC',
    'SELECT COUNT(*) AS c, tag FROM t GROUP BY tag HAVING COUNT(*) > 1 ORDER BY COUNT(*), tag',
    'SELECT DISTINCT COUNT(*) AS c FROM t GROUP BY tag ORDER BY c DESC',
    'SELECT DISTINCT tag, COUNT(*) AS c FROM t GROUP BY tag ORDER BY COUNT(*) DESC, tag',
    'SELECT id, (SELECT COUNT(*) FROM t AS u WHERE u.tag = t.tag) AS same FROM t ORDER BY same DESC, id',
    'SELECT label, c FROM (SELECT tag AS label, COUNT(*) AS c FROM t GROUP BY tag) AS g WHERE c > 1 ORDER BY label',
    'WITH g AS (SELECT tag, SUM(n) AS s FROM t GROUP BY tag) SELECT * FROM g ORDER BY s DESC',
    'SELECT tag, COUNT(*) AS c FROM t GROUP BY tag UNION SELECT tag, n FROM t ORDER BY c DESC, tag',
    'SELECT a.id AS x, b.n AS y FROM t AS a JOIN t AS b ON a.n = b.id ORDER BY y, x',
  ])('agrees with SQLite: %s', (sql) => {
    const wanted = sqlite(sql);
    expect(wanted.length).toBeGreaterThan(1);
    for (const aggregateStrategy of ['hash', 'sort'] as const) expect(run(sql, { aggregateStrategy }).rows).toEqual(wanted);
  });

  it('leaves a qualified name to the stored column', () => {
    expect(run('SELECT n AS id FROM t ORDER BY t.id').rows.map((r) => r.id)).toEqual([9, 5, 7, 2, 1, 4]);
  });

  it('refuses a name in HAVING, saying what to write', () => {
    const error = errorOf('SELECT tag, COUNT(*) AS c FROM t GROUP BY tag HAVING c > 1');
    expect(error?.message).toContain('`c`');
    expect(error?.hint).toContain('`COUNT(*)`');
  });

  it('keeps the grouping rules for renamed columns', () => {
    expect(errorOf('SELECT n AS x, COUNT(*) AS c FROM t GROUP BY tag')?.message).toContain('`n` is not aggregated');
    expect(errorOf('SELECT n + 1 AS x, COUNT(*) FROM t GROUP BY n')?.message).toContain('computed column');
    expect(errorOf('SELECT COUNT(*) AS c, SUM(n) AS c FROM t')?.message).toContain('selected twice');
  });

  it('says in the plan what the name stands for', () => {
    const labels = run('SELECT tag, COUNT(*) AS c FROM t GROUP BY tag ORDER BY c DESC').events.map((e) => e.label);
    expect(labels.some((l) => l.includes('ordered by `c` descending') && l.includes('reads `COUNT(*)`, which the SELECT list calls `c`'))).toBe(true);
    expect(labels.some((l) => l.includes('keeping `tag`, `COUNT(*) AS c`'))).toBe(true);
  });
});
