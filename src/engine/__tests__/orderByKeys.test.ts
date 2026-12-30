import { describe, expect, it } from 'vitest';
import { DEFAULT_ENGINE_OPTIONS, runQuery } from '../index.ts';
import type { Database, EngineOptions, PlanNode, Row } from '../index.ts';
import { runParallelSort } from '../parallelSort.ts';

/** Twelve people in three teams, stored so that no key is already in order, with a NULL score and tied ones. */
const ROWS: Row[] = [
  [1, 'red', 5], [2, 'blue', 7], [3, 'red', 9], [4, 'green', null], [5, 'blue', 7], [6, 'green', 1],
  [7, 'red', 5], [8, 'blue', 2], [9, 'green', 4], [10, 'red', 9], [11, 'blue', null], [12, 'green', 4],
].map(([id, team, score]) => ({ id: id!, team: team!, score: score ?? null }));

const DB: Database = { tables: { people: { name: 'people', columns: ['id', 'team', 'score'], rows: ROWS } } };

const run = (sql: string, options: Partial<EngineOptions> = {}) => {
  const result = runQuery(sql, DB, { ...DEFAULT_ENGINE_OPTIONS, ...options });
  if (result.error) throw new Error(result.error.message);
  return result;
};
const ids = (sql: string, options?: Partial<EngineOptions>) => run(sql, options).rows.map((r) => r.id);

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.children ?? []).flatMap(nodes)];
const planOf = (sql: string, options?: Partial<EngineOptions>): PlanNode[] => {
  const planned = run(sql, options).events.flatMap((e) => (e.stage === 'plan' ? [e.planTree] : []));
  return nodes(planned.at(-1)!);
};

describe('ORDER BY several keys', () => {
  it('reads a later key only where the earlier ones tie, each in its own direction', () => {
    expect(ids('SELECT * FROM people ORDER BY team, score DESC, id DESC')).toEqual([11, 5, 2, 8, 4, 12, 9, 6, 10, 3, 7, 1]);
    expect(ids('SELECT * FROM people ORDER BY team DESC, score, id')).toEqual([1, 7, 3, 10, 6, 9, 12, 4, 8, 2, 5, 11]);
  });

  it('gives the same order when the sort spills into several runs', () => {
    const sql = 'SELECT * FROM people ORDER BY score DESC, team, id DESC';
    const roomy = ids(sql);
    expect(ids(sql, { bufferFrames: 2, rowsPerPage: 1 })).toEqual(roomy);
  });

  it('sorts by keys the SELECT list leaves out, and shrugs at a repeated one', () => {
    expect(run('SELECT id FROM people ORDER BY team, score, id LIMIT 3').rows).toEqual([{ id: 8 }, { id: 2 }, { id: 5 }]);
    expect(ids('SELECT * FROM people ORDER BY id, id DESC')).toEqual(ROWS.map((r) => r.id));
  });

  it('sorts groups by an aggregate, then a grouped column', () => {
    const sql = 'SELECT score, COUNT(*) FROM people GROUP BY score ORDER BY COUNT(*) DESC, score DESC';
    for (const aggregateStrategy of ['hash', 'sort'] as const) {
      expect(run(sql, { aggregateStrategy }).rows.map((r) => r.score)).toEqual([null, 9, 7, 5, 4, 2, 1]);
    }
  });

  it('computes an aggregate that only a later key reads', () => {
    expect(run('SELECT team FROM people GROUP BY team ORDER BY COUNT(*), SUM(score) DESC').rows.map((r) => r.team)).toEqual(['red', 'blue', 'green']);
  });

  it('survives a sort-based DISTINCT', () => {
    const sql = 'SELECT DISTINCT team, score FROM people ORDER BY team DESC, score';
    const wanted = run(sql).rows;
    expect(wanted).toHaveLength(8);
    expect(run(sql, { aggregateStrategy: 'sort' }).rows).toEqual(wanted);
  });

  it('sorts a combined result', () => {
    const rows = run('SELECT team, score FROM people UNION SELECT team, id FROM people ORDER BY team DESC, score DESC LIMIT 3').rows;
    expect(rows).toEqual([{ team: 'red', score: 10 }, { team: 'red', score: 9 }, { team: 'red', score: 7 }]);
  });

  it('shows every key in the plan, the algebra and the narration', () => {
    const sql = 'SELECT * FROM people ORDER BY team DESC, id';
    const sort = planOf(sql).find((n) => n.op === 'Sort')!;
    expect(sort.detail).toBe('team DESC, id ASC');
    expect(sort.ra?.sub).toBe('team ↓, id ↑');
    const labels = run(sql).events.map((e) => e.label);
    expect(labels.some((l) => l.includes('ordered by `team` descending, then `id` ascending'))).toBe(true);
    expect(labels.some((l) => l.includes('in descending team, then ascending id order'))).toBe(true);
  });

  it('names the key that does not exist', () => {
    const sql = 'SELECT * FROM people ORDER BY team, height';
    const { error } = runQuery(sql, DB, DEFAULT_ENGINE_OPTIONS);
    expect(error?.message).toContain('height');
    expect(sql.slice(error!.from, error!.to)).toBe('height');
  });

  it('is refused by the parallel sort, whose merge reads one key', () => {
    const result = runParallelSort('SELECT * FROM people ORDER BY team, id', DB, { workers: 2, rowsPerPage: 2, morselPages: 1 } as Parameters<typeof runParallelSort>[2]);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('ORDER BY a column') as string });
  });
});
