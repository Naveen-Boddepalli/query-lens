// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_OPTIONS, runQuery } from '../src/engine/index.ts';
import type { Database, EngineOptions, Row, SqlValue } from '../src/engine/index.ts';
import { oracleParams, ORACLE_TIMEOUT } from './config.ts';

const table = (name: string, columns: string[], rows: SqlValue[][]) => ({
  name,
  columns,
  rows: rows.map((r): Row => Object.fromEntries(columns.map((c, i) => [c, r[i]!]))),
});
const DB: Database = {
  tables: {
    a: { ...table('a', ['id', 'name', 'city'], [[1, 'ada', 'x'], [2, 'bob', 'y'], [3, 'cyd', null], [4, 'dee', 'x']]) },
    b: { ...table('b', ['id', 'aId', 'qty', 'tag'], [[1, 1, 5, 'x'], [2, 1, 8, 'y'], [3, 2, null, 'x'], [4, null, 2, 'y'], [5, 9, 7, 'x'], [6, 4, 1, 'z']]), indexes: [{ columns: ['aId'] }] },
    c: table('c', ['cId', 'bId', 'note'], [[1, 1, 'p'], [2, 2, 'q'], [3, 2, 'p'], [4, 7, 'q'], [5, null, 'p']]),
  },
};
const lite = new DatabaseSync(':memory:');
for (const t of Object.values(DB.tables)) {
  lite.exec(`CREATE TABLE ${t.name} (${t.columns.join(', ')})`);
  const insert = lite.prepare(`INSERT INTO ${t.name} VALUES (${t.columns.map(() => '?').join(', ')})`);
  for (const row of t.rows) insert.run(...t.columns.map((col) => row[col] as string | number | null));
}

const bag = (rows: readonly object[]) => rows.map((r) => JSON.stringify(Object.values(r))).sort();
const sqlite = (sql: string) => bag(lite.prepare(sql).all());
const run = (sql: string, options: Partial<EngineOptions> = {}) => runQuery(sql, DB, { ...DEFAULT_ENGINE_OPTIONS, ...options });
const errorOf = (sql: string) => run(sql).error;
const ALGORITHMS = ['nested-loop', 'hash', 'sort-merge', 'index-nested-loop', undefined] as const;

function agrees(sql: string): number {
  const wanted = sqlite(sql);
  for (const joinStrategy of ALGORITHMS) {
    for (const hashJoinMemory of [undefined, 'pool'] as const) {
      const result = run(sql, { ...(joinStrategy ? { joinStrategy } : {}), ...(hashJoinMemory ? { hashJoinMemory, bufferFrames: 3, rowsPerPage: 1 } : {}) });
      expect(result.error, `${sql} [${joinStrategy ?? 'cost'}]`).toBeUndefined();
      expect(bag(result.rows), `${sql} [${joinStrategy ?? 'cost'}, ${hashJoinMemory ?? 'unbounded'}]`).toEqual(wanted);
    }
  }
  return wanted.length;
}

describe('plain names, t.* and more than an equality in a join (plan.md §30 E4)', () => {
  it.each([
    'SELECT name, qty FROM a JOIN b ON a.id = aId',
    'SELECT name, qty * 2 AS twice FROM a JOIN b ON aId = a.id WHERE qty > 1 AND tag = city',
    'SELECT name, COUNT(*) AS n, SUM(qty) AS s FROM a LEFT JOIN b ON a.id = aId GROUP BY name HAVING COUNT(tag) > 0',
    'SELECT name, note FROM a JOIN b ON a.id = aId JOIN c ON bId = b.id',
    'SELECT a.*, qty FROM a JOIN b ON a.id = aId',
    'SELECT c.*, b.* FROM b LEFT JOIN c ON bId = b.id',
    'SELECT x.*, y.name AS other FROM a AS x JOIN a AS y ON x.city = y.city AND x.id < y.id',
    'SELECT a.* FROM a',
    'SELECT a.*, id * 2 AS twice FROM a WHERE a.id > 1',
    'SELECT name FROM a CROSS JOIN b WHERE a.id = aId',
    'WITH w AS (SELECT id AS wid, name AS who FROM a) SELECT who, qty FROM w JOIN b ON wid = aId',
    'SELECT who, d.* FROM (SELECT id AS wid, name AS who FROM a LIMIT 3) AS s JOIN (SELECT aId, MAX(qty) AS top FROM b GROUP BY aId) AS d ON wid = aId',
    'SELECT name FROM a JOIN b ON a.id = aId WHERE b.id IN (SELECT bId FROM c)',
    'SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND qty > 4',
    'SELECT name, qty FROM a RIGHT JOIN b ON a.id = aId AND qty > 4',
    "SELECT name, qty FROM a FULL JOIN b ON qty > 4 AND a.id = aId AND city = 'x'",
    'SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND a.id = b.id',
    'SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND qty BETWEEN 2 AND 6',
    "SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND (tag = 'z' OR qty IS NULL)",
    'SELECT name, note FROM a LEFT JOIN b ON a.id = aId LEFT JOIN c ON bId = b.id AND a.id = 1 AND cId > 2',
    "SELECT COUNT(*) FROM a JOIN b ON a.id = aId AND qty > 100",
  ])('agrees with SQLite: %s', (sql) => {
    agrees(sql);
  });

  it('keeps an outer join’s row that the rest of ON leaves without a match, where WHERE drops it', () => {
    expect(agrees('SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND qty > 4')).toBe(5);
    expect(agrees('SELECT name, qty FROM a LEFT JOIN b ON a.id = aId WHERE qty > 4')).toBe(2);
  });

  it('agrees with SQLite on random joins written with plain names', { timeout: ORACLE_TIMEOUT }, () => {
    const test = fc.constantFrom('qty > 4', 'qty IS NULL', "city = 'x'", 'tag = city', 'a.id < b.id', 'NOT qty = 5', "name LIKE '%d%'", "(tag = 'x' OR a.id = 2)", 'a.id = b.id');
    const kind = fc.constantFrom('', 'LEFT ', 'RIGHT ', 'FULL ');
    const later = fc.constantFrom('note = tag', "note = 'p'", 'cId > qty', 'a.id = cId', 'name IS NOT NULL');
    let rows = 0;
    fc.assert(
      fc.property(kind, fc.array(test, { maxLength: 2 }), fc.nat(2), fc.option(fc.tuple(kind, fc.array(later, { maxLength: 2 })), { nil: undefined }), fc.option(test, { nil: undefined }), (first, more, at, second, where) => {
        const on = [...more.slice(0, at), 'a.id = aId', ...more.slice(at)].join(' AND ');
        const then = second ? ` ${second[0]}JOIN c ON ${['b.id = bId', ...second[1]].join(' AND ')}` : '';
        rows += agrees(`SELECT a.*, qty, tag${second ? ', c.*' : ''} FROM a ${first}JOIN b ON ${on}${then}${where ? ` WHERE ${where}` : ''}`);
      }),
      oracleParams(0.3),
    );
    expect(rows).toBeGreaterThan(300);
  });

  it('runs the rest of ON inside an index nested-loop join too', () => {
    const { events } = run('SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND qty > 4', { joinStrategy: 'index-nested-loop' });
    expect(events.some((e) => e.label.includes('probes b\'s B+Tree on aId'))).toBe(true);
  });

  it('sorts by a plain name: the selected column first, then the one table that has it', () => {
    const names = (sql: string) => run(sql).rows.map((r) => Object.values(r)[0]);
    expect(names('SELECT b.id, name FROM a JOIN b ON a.id = aId ORDER BY id DESC')).toEqual([6, 3, 2, 1]);
    expect(names('SELECT b.id FROM a JOIN b ON a.id = aId ORDER BY name DESC, qty')).toEqual([6, 3, 1, 2]);
    expect(names('SELECT DISTINCT name FROM a JOIN b ON a.id = aId ORDER BY name')).toEqual(['ada', 'bob', 'dee']);
    expect(names('SELECT name FROM a JOIN b ON a.id = aId UNION SELECT note FROM c ORDER BY name DESC')).toEqual(['q', 'p', 'dee', 'bob', 'ada']);
  });

  it.each([
    ['SELECT id FROM a JOIN b ON a.id = aId', '`id` is ambiguous', '`a.id` or `b.id`'],
    ['SELECT name FROM a JOIN b ON id = aId', '`id` is ambiguous', '`a.id` or `b.id`'],
    ['SELECT nope FROM a JOIN b ON a.id = aId', 'No table in this query has a column called `nope`', '`b` has id, aId, qty, tag'],
    ['SELECT name FROM a JOIN zz ON a.id = zz.id', 'no table called `zz`', 'Tables: a, b, c.'],
    ['SELECT z.* FROM a JOIN b ON a.id = aId', 'no table called `z`', '`a`, `b`'],
    ['SELECT a.* FROM a AS x', 'no table called `a`', '`x.*`'],
    ['SELECT a.*, name FROM a JOIN b ON a.id = aId', '`a.name` is selected twice', '`a.*` already has it'],
    ['SELECT a.*, COUNT(*) FROM a JOIN b ON a.id = aId GROUP BY name', '`a.id` is not aggregated', 'GROUP BY'],
    ['SELECT name, COUNT(*) AS n FROM a JOIN b ON a.id = aId GROUP BY name HAVING n > 1', 'HAVING cannot read `n`', 'COUNT(*)'],
    ['SELECT name FROM a JOIN b ON a.id < aId AND qty > 1', 'no equality between a column of `b`', '`b.column = a.column`'],
    ['SELECT name FROM a JOIN b ON a.id = aId AND c.cId = 1 JOIN c ON bId = b.id', 'no table called `c` yet', 'earlier JOIN'],
    ['SELECT name FROM a JOIN b ON a.id = aId AND qty IN (SELECT cId FROM c)', 'subquery in ON', 'Join its table'],
  ])('refuses %s', (sql, message, hint) => {
    const error = errorOf(sql);
    expect(error?.message).toContain(message);
    expect(error?.hint).toContain(hint);
  });

  it('says in the plan what the rest of ON does, and never reorders such a chain', () => {
    const left = run('SELECT name, qty FROM a LEFT JOIN b ON a.id = aId AND qty > 4').events.map((e) => e.label);
    expect(left.some((l) => l.includes('The rest of ON, `b.qty > 4`') && l.includes('WHERE would drop it'))).toBe(true);
    const chain = run('SELECT name, note FROM a JOIN b ON a.id = aId AND qty > 4 JOIN c ON bId = b.id', { joinStrategy: 'nested-loop' });
    expect(JSON.stringify(chain.events.findLast((e) => e.stage === 'plan')?.planTree)).toContain('and: b.qty > 4');
  });
});
