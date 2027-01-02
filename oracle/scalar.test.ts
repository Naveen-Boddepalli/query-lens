// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_OPTIONS, runQuery } from '../src/engine/index.ts';
import type { Database, SqlValue } from '../src/engine/index.ts';
import { parseStatement } from '../src/engine/parser/index.ts';
import { exprToSql } from '../src/engine/parser/print.ts';
import { multisetDiff } from './compare.ts';
import { renderLiteral } from './model.ts';

const ROWS = [[1, 9, 'x'], [2, null, 'Yy'], [3, 7, null], [4, 2, ' z '], [5, 0, 'x'], [6, -4, "it's"]].map(([id, n, tag]) => ({ id: id, n: n, tag: tag }));
const DB: Database = {
  tables: {
    t: { name: 't', columns: ['id', 'n', 'tag'], rows: ROWS, indexes: [{ columns: ['id'] }] },
    u: { name: 'u', columns: ['id', 't_id', 'case', 'end'], rows: [{ id: 1, t_id: 1, case: 5, end: 6 }, { id: 2, t_id: 4, case: 7, end: 8 }] },
  },
};
const run = (sql: string) => runQuery(sql, DB, DEFAULT_ENGINE_OPTIONS);

function withSqlite<T>(f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE t (id INTEGER, n INTEGER, tag TEXT); CREATE TABLE u (id INTEGER, t_id INTEGER, "case" INTEGER, "end" INTEGER); INSERT INTO u VALUES (1, 1, 5, 6), (2, 4, 7, 8)');
    for (const r of ROWS) db.exec(`INSERT INTO t VALUES (${[r.id, r.n, r.tag].map((v) => renderLiteral(v as SqlValue)).join(', ')})`);
    return f(db);
  } finally {
    db.close();
  }
}

const tuples = (rows: readonly object[]) => rows.map((r) => Object.values(r).map((v) => (typeof v === 'boolean' ? Number(v) : (v as string | number | null))));

describe('CASE, functions and || (plan.md §30 E5)', () => {
  it.each([
    "SELECT id, CASE WHEN n > 5 THEN 'high' WHEN n > 0 THEN 'low' ELSE 'none' END AS band FROM t",
    "SELECT id, CASE tag WHEN 'x' THEN 1 WHEN NULL THEN 2 END AS c FROM t",
    'SELECT id, CASE WHEN n <> 0 THEN 1 END AS c FROM t WHERE n IS NOT NULL AND CASE WHEN n > 0 THEN 1 ELSE 0 END = 1',
    'SELECT id, CASE -1 WHEN n + 3 THEN 1 ELSE CASE WHEN id = 2 THEN 5 END END AS c FROM t',
    "SELECT id, CASE WHEN n IN (SELECT t_id FROM u) OR tag LIKE 'x%' THEN n > 1 ELSE n BETWEEN 1 AND 3 END AS c FROM t",
    'SELECT id, CASE WHEN n = (SELECT MAX(n) FROM t) THEN 1 ELSE 0 END AS top FROM t ORDER BY top DESC, id',
    "SELECT UPPER(tag) || '-' || COALESCE(n, 0) AS x FROM t",
    "SELECT id FROM t WHERE UPPER(tag) = 'X' AND LENGTH(tag) = 1",
    'SELECT id FROM t WHERE COALESCE(n, 1) > 0',
    'SELECT id FROM t WHERE NOT COALESCE(n, 1) > 0 OR NULLIF(n, 9) IS NULL',
    "SELECT id FROM t WHERE id = LENGTH('ab') + 1",
    'SELECT DISTINCT COALESCE(tag, TRIM(\' none \')) AS x FROM t ORDER BY x',
    'SELECT t.id, COALESCE(u.id, 0) AS u FROM t LEFT JOIN u ON t.id = u.t_id WHERE COALESCE(u.id, 0) < 2',
    "SELECT t.id FROM t LEFT JOIN u ON t.id = u.t_id AND COALESCE(t.tag, 'x') = 'x'",
    'SELECT tag, COUNT(*) AS c FROM t GROUP BY tag HAVING ROUND(AVG(n), 1) > 4 OR CASE COUNT(*) WHEN 2 THEN 1 ELSE 0 END = 1',
    'SELECT SUM(big) AS bigs FROM (SELECT CASE WHEN n > 5 THEN 1 ELSE 0 END AS big FROM t) AS s',
    'SELECT UPPER(tag) AS x FROM t UNION SELECT LOWER(tag) FROM t',
    '/* `case` and `end` are still names */ SELECT case, case - 1 AS less, end, CASE WHEN end > 6 THEN end END AS c FROM u WHERE case IN (5, 7)',
  ])('agrees with SQLite: %s', (sql) => {
    // SQLite reserves the two words; QueryLens does not.
    const theirs = sql.startsWith('/*') ? 'SELECT "case", "case" - 1, "end", CASE WHEN "end" > 6 THEN "end" END FROM u' : sql;
    const wanted = withSqlite((db) => db.prepare(theirs).all());
    const result = run(sql);
    expect(result.error).toBeUndefined();
    expect(wanted.length).toBeGreaterThan(0);
    expect(multisetDiff(tuples(result.rows), tuples(wanted))).toBeNull();
  });

  it('gives each function SQLite’s answer over awkward values', () => {
    const texts: SqlValue[] = ['', 'a', 'hello', ' a b  ', "it's", 'été😀x', null, 12, -3, '5'];
    const places: SqlValue[] = [null, 0, 1, 2, 3, 6, 9, -1, -2, -3, -6, -9, 2.7, -2.7];
    const numbers: SqlValue[] = [0, 0.25, 0.5, -0.5, 1.5, 2.5, -2.5, 0.125, 1234.5678, -0.04, 123456789.987, null, 7];
    const all: string[] = [];
    for (const s of texts.map(renderLiteral)) {
      all.push(`LENGTH(${s})`, `TRIM(${s})`);
      if (!s.includes('é')) all.push(`UPPER(${s})`, `LOWER(${s})`);
      for (const a of places.map(renderLiteral)) all.push(`SUBSTR(${s}, ${a})`, ...places.map((b) => `SUBSTRING(${s}, ${a}, ${renderLiteral(b)})`));
      for (const a of texts.map(renderLiteral)) {
        all.push(`NULLIF(${s}, ${a})`, `COALESCE(${s}, ${a}, 1)`, `${s} || ${a}`, `CASE ${s} WHEN ${a} THEN 1 WHEN 'a' THEN 2 ELSE 3 END`);
        if (a !== "''") all.push(...texts.map((b) => `REPLACE(${s}, ${a}, ${renderLiteral(b)})`));
      }
    }
    for (const x of numbers.map(renderLiteral)) all.push(`ABS(${x})`, `ROUND(${x})`, ...[null, 0, 1, 2, 3, -1, 1.9, 40].map((p) => `ROUND(${x}, ${renderLiteral(p)})`));
    expect(all.length).toBeGreaterThan(3000);

    const wrong = withSqlite((db) =>
      all.filter((e) => {
        const wanted = db.prepare(`SELECT ${e} AS x FROM t WHERE id = 1`).all();
        const result = run(`SELECT ${e} AS x FROM t WHERE id = 1`);
        return result.error !== undefined || multisetDiff(tuples(result.rows), tuples(wanted)) !== null;
      }),
    );
    expect(wrong).toEqual([]);
  });

  it.each([
    "'a' || (1 + 2) || -n",
    "(a || b) * 2",
    "a || (b || c)",
    "-(a || b)",
    "CASE a WHEN 1 THEN b || 'x' ELSE -c END + 1",
    "CASE WHEN a = 1 OR b IS NULL THEN a > 1 WHEN a <> 0 THEN 2 END",
    "COALESCE(a, b + 1, a > 1 AND b < 2) || UPPER('it''s')",
  ])('prints back as the same SQL: %s', (text) => {
    const out = parseStatement(`SELECT ${text} AS x FROM t`);
    if (!out.ok || out.ast.kind !== 'select' || out.ast.select.kind !== 'columns') throw new Error('did not parse');
    const item = out.ast.select.items[0];
    expect(item.kind === 'expression' && exprToSql(item.expr)).toBe(text);
  });

  it('works a function of constants out once, so an index can look it up', () => {
    const result = run("SELECT tag FROM t WHERE id = LENGTH('abc') + 1");
    expect(result.rows).toEqual([{ tag: ' z ' }]);
    expect(JSON.stringify(result.events)).toContain('id = 4');
    expect(result.events.some((e) => e.stage === 'optimize' && e.rule === 'constant-folding')).toBe(true);
    // Folded text stays quoted.
    expect(JSON.stringify(run("SELECT id FROM t WHERE tag = LOWER('IT''S')").events)).toContain("tag = 'it''s'");
  });

  it('takes functions in INSERT and UPDATE', () => {
    expect(run("INSERT INTO t VALUES (7, ABS(-3), UPPER('q') || 1)").error).toBeUndefined();
    expect(run("UPDATE t SET tag = CASE WHEN n > 5 THEN 'big' ELSE COALESCE(tag, 'none') END, n = ABS(n)").error).toBeUndefined();
    expect(run('INSERT INTO t VALUES (7, ABS(n), 1)').error?.hint).toContain('no column references');
  });

  it.each([
    ['SELECT SUBSTR(tag) FROM t', '`SUBSTR` takes 2 or 3 values, not 1.'],
    ['SELECT COALESCE(tag) FROM t', '`COALESCE` takes at least 2 values, not 1.'],
    ['SELECT ABS(n, 1) FROM t', '`ABS` takes 1 value, not 2.'],
    ['SELECT ROUND(missing) FROM t', 'missing'],
    ['SELECT CASE n ELSE 1 END FROM t', 'Expected `WHEN` after CASE'],
    ['SELECT CASE WHEN n > 1 ELSE 1 END FROM t', 'Expected `THEN` after the WHEN'],
    ["SELECT n * 2 || 'x' FROM t", '`||` beside arithmetic needs parentheses.'],
    ['SELECT UPPER(tag), COUNT(*) FROM t GROUP BY tag', 'computed column'],
    ['SELECT id FROM t WHERE COALESCE(n, 1)', 'Expected `=`'],
    ['INSERT INTO t VALUES (CASE WHEN 1 = 1 THEN 1 END, 1, 1)', 'Expected a value'],
  ])('refuses %s', (sql, message) => {
    expect(run(sql).error?.message).toContain(message);
  });
});
