import { describe, expect, it } from 'vitest';
import { runQuery } from '../runQuery.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../types.ts';
import type { Database, EngineOptions, Row, RunResult, Table } from '../types.ts';
import type { EngineLog } from '../recovery/engineLog.ts';
import { heapOf } from '../recovery/engineLog.ts';
import { applyLogOp, databaseOfLog, diskDatabase, loggedRun, openEngineLog } from '../recovery/engineLogOps.ts';
import type { LogOp } from '../recovery/engineLogOps.ts';
import { viewKept } from '../recovery/keptIndexes.ts';
import { buildIndexes, indexSpecsOf, validate } from '../index/index.ts';
import { leafChain, node } from '../index/btree.ts';
import type { BPlusTree, IndexKey, RowPointer } from '../index/btree.ts';

/**
 * plan.md §29.5 K1: with the log on, a table's B+Trees are kept between statements and changed by each write. The
 * oracle: after every statement of a fuzzed script, each kept tree holds exactly the entries a tree built from the heap
 * holds, and passes the B+Tree invariants.
 */

const people = (count: number): Table => ({
  name: 'people',
  columns: ['id', 'team', 'score'],
  rows: Array.from({ length: count }, (_, i) => ({ id: i + 1, team: ['red', 'blue', 'green'][i % 3]!, score: (i * 7) % 11 })),
  indexes: [{ columns: ['id'], unique: true }, { columns: ['score'] }, { columns: ['team', 'score'] }],
});

class Session {
  db: Database;
  log: EngineLog;
  readonly options: EngineOptions;
  last: RunResult | null = null;

  constructor(db: Database, choice: { steal: boolean; force: boolean } = { steal: true, force: false }) {
    this.db = db;
    this.options = { ...DEFAULT_ENGINE_OPTIONS, bufferFrames: 6, rowsPerPage: 4 };
    this.log = openEngineLog(db, this.options, choice);
  }

  run(sql: string): RunResult {
    const r = runQuery(sql, this.db, this.options, { engineLog: loggedRun(this.log) });
    this.last = r;
    if (r.error) return r;
    if (r.transaction) {
      this.log = r.engineLog!;
      if (r.transaction.database) this.db = r.transaction.database;
      return r;
    }
    if (!r.write) return r;
    this.log = r.engineLog!;
    this.db = { tables: { ...this.db.tables, [r.write.table]: { ...this.db.tables[r.write.table]!, rows: r.write.rows } } };
    return r;
  }

  op(op: LogOp): void {
    const r = applyLogOp(this.log, op, this.options);
    if (r.error) return;
    this.log = r.log;
    this.db = op.op === 'crash' ? diskDatabase(r.log) : databaseOfLog(r.log);
  }

  /** The kept trees, as a statement would see them, and the trees a statement would build from the same heap. */
  trees(name = 'people'): { kept: Record<string, BPlusTree>; built: Record<string, BPlusTree>; physical: Record<string, BPlusTree> | undefined } {
    const shape = this.log.base.tables[name]!;
    const heap = heapOf(this.log, { ...shape, rows: this.db.tables[name]!.rows });
    const first = this.log.nextPageId + 1;
    return {
      kept: viewKept(this.log, shape, heap, first, undefined).trees,
      built: buildIndexes(heap, indexSpecsOf(shape), undefined, first),
      physical: this.log.indexes?.[name],
    };
  }

  /** The oracle: same entries, sound trees. */
  agrees(): void {
    const { kept, built, physical } = this.trees();
    for (const [name, tree] of Object.entries(built)) {
      const mine = kept[name]!;
      expect(entries(mine), name).toEqual(entries(tree));
      expect(validate(mine), name).toEqual([]);
      if (physical) expect(validate(physical[name]!), name).toEqual([]);
    }
  }
}

/** Every leaf entry in chain order: its key and the row it points at. */
function entries(tree: BPlusTree): { key: IndexKey; pointer: RowPointer }[] {
  return leafChain(tree).flatMap((id) => {
    const leaf = node(tree, id);
    if (leaf.kind !== 'leaf') return [];
    return leaf.keys.map((key, i) => ({ key, pointer: leaf.pointers[i]! }));
  });
}

const nodeCount = (tree: BPlusTree | undefined): number => Object.keys(tree?.nodes ?? {}).length;

function mulberry(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('kept indexes (plan.md §29.5 K1)', () => {
  it('an INSERT splits a kept leaf, and the split stays for the next statement', () => {
    const s = new Session({ tables: { people: people(8) } });
    expect(s.log.indexes).toBeUndefined();
    s.run('INSERT INTO people VALUES (9, \'red\', 3)');
    s.run('COMMIT');
    const first = s.log.indexes?.people?.id;
    expect(first).toBeDefined();
    const before = nodeCount(first);
    // Ids 10, 11, 12 go to the right-most leaf, one at a time, until it splits.
    const splits: string[] = [];
    for (const id of [10, 11, 12, 13]) {
      const r = s.run(`INSERT INTO people VALUES (${String(id)}, 'blue', 4)`);
      expect(r.error).toBeUndefined();
      splits.push(...r.events.filter((e) => e.label.startsWith('The `id` B+Tree gets key') && e.label.includes('a split added')).map((e) => e.label));
      s.agrees();
    }
    expect(splits.length).toBeGreaterThan(0);
    expect(nodeCount(s.log.indexes?.people?.id)).toBeGreaterThan(before);
    // The same tree, grown: every node the first write left is still there, by name, beside the split's new ones.
    const now = Object.keys(s.log.indexes!.people!.id!.nodes);
    expect(now).toEqual(expect.arrayContaining(Object.keys(first!.nodes)));
  });

  it('the trace says the trees were kept, and a first write builds them', () => {
    const s = new Session({ tables: { people: people(8) } });
    const first = s.run('DELETE FROM people WHERE id = 3');
    expect(first.events.at(-1)!.label).toContain('built from its heap');
    const second = s.run('DELETE FROM people WHERE id = 4');
    expect(second.events.at(-1)!.label).toContain('kept from the last write');
    s.agrees();
  });

  it('a delete leaves its entry gone and the tree sound; an index lookup still finds every row', () => {
    const s = new Session({ tables: { people: people(16) } });
    for (const id of [2, 5, 6, 7, 11]) {
      s.run(`DELETE FROM people WHERE id = ${String(id)}`);
      s.agrees();
    }
    s.run('UPDATE people SET score = 99 WHERE id = 12');
    s.agrees();
    const found = runQuery('SELECT * FROM people WHERE id = 12', s.db, s.options);
    expect(found.rows).toEqual([{ id: 12, team: 'green', score: 99 }]);
  });

  it('a rollback undoes the index entries with the rows', () => {
    const s = new Session({ tables: { people: people(8) } });
    s.run('DELETE FROM people WHERE id = 1');
    s.run('COMMIT');
    s.run('BEGIN');
    s.run('INSERT INTO people VALUES (20, \'red\', 1)');
    s.run('INSERT INTO people VALUES (21, \'red\', 1)');
    s.run('DELETE FROM people WHERE id = 5');
    s.run('UPDATE people SET score = 50 WHERE id = 6');
    s.agrees();
    s.run('ROLLBACK');
    s.agrees();
    const ids = (s.trees().kept.id ? entries(s.trees().kept.id!) : []).map((e) => (e.key as { values: readonly unknown[] }).values[0]);
    expect(ids).toEqual([2, 3, 4, 5, 6, 7, 8]);
  });

  it('a crash throws the kept trees away; the next write builds them from the recovered heap', () => {
    const s = new Session({ tables: { people: people(8) } });
    s.run('INSERT INTO people VALUES (9, \'red\', 3)');
    expect(s.log.indexes).toBeDefined();
    s.op({ op: 'crash' });
    expect(s.log.indexes).toBeUndefined();
    s.op({ op: 'recover' });
    const r = s.run('INSERT INTO people VALUES (10, \'red\', 3)');
    expect(r.error).toBeUndefined();
    s.agrees();
  });

  it('without the log, nothing is kept: the default tree is still built from the heap each time', () => {
    const db: Database = { tables: { people: people(8) } };
    const r = runQuery('INSERT INTO people VALUES (9, \'red\', 3)', db, { ...DEFAULT_ENGINE_OPTIONS, rowsPerPage: 4 });
    expect(r.engineLog).toBeUndefined();
    expect(r.events.at(-1)!.label).not.toContain('kept');
  });

  it('fuzz: after every statement the kept trees equal trees built from the heap', () => {
    const rand = mulberry(20261211);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    let nextId = 100;
    let statements = 0;
    let splits = 0;
    let rollbacks = 0;
    let crashes = 0;
    let reshaped = 0;
    for (let script = 0; script < 12; script += 1) {
      const s = new Session({ tables: { people: people(6 + Math.floor(rand() * 14)) } }, { steal: rand() < 0.7, force: rand() < 0.3 });
      let open = false;
      for (let step = 0; step < 40; step += 1) {
        const ids = s.db.tables.people!.rows.map((row: Row) => row.id as number);
        const roll = rand();
        let sql: string | null = null;
        if (roll < 0.35) {
          sql = `INSERT INTO people VALUES (${String(nextId++)}, '${pick(['red', 'blue', 'green'])}', ${String(Math.floor(rand() * 12))})`;
        } else if (roll < 0.5 && ids.length > 0) {
          sql = `DELETE FROM people WHERE id = ${String(pick(ids))}`;
        } else if (roll < 0.57) {
          sql = `DELETE FROM people WHERE score = ${String(Math.floor(rand() * 12))}`;
        } else if (roll < 0.72 && ids.length > 0) {
          sql = `UPDATE people SET score = ${String(Math.floor(rand() * 12))} WHERE id = ${String(pick(ids))}`;
        } else if (roll < 0.76) {
          sql = `UPDATE people SET team = '${pick(['red', 'blue', 'green'])}' WHERE score > ${String(Math.floor(rand() * 12))}`;
        } else if (roll < 0.82) {
          sql = open ? 'COMMIT' : 'BEGIN';
        } else if (roll < 0.87) {
          sql = open ? 'ROLLBACK' : 'BEGIN';
        } else if (roll < 0.92) {
          // Outside a BEGIN each write is its own transaction, ended in the dialog.
          for (const t of s.log.txns.filter((x) => x.status === 'active' && x.txn !== s.log.session)) {
            s.op(rand() < 0.5 ? { op: 'commit', txn: t.txn } : { op: 'abort', txn: t.txn });
            rollbacks += 1;
          }
        } else if (roll < 0.95) {
          s.op({ op: 'checkpoint' });
        } else {
          s.op({ op: 'crash' });
          s.op({ op: 'recover' });
          open = false;
          crashes += 1;
        }
        if (sql) {
          const r = s.run(sql);
          if (!r.error) {
            statements += 1;
            if (sql === 'BEGIN') open = true;
            if (sql === 'COMMIT' || sql === 'ROLLBACK') open = false;
            splits += r.events.filter((e) => /B\+Tree gets key .* a split added/.test(e.label)).length;
          }
        }
        s.agrees();
        // A kept tree is shaped by its history, so it often differs from the one a build would pack.
        const { kept, built } = s.trees();
        if (Object.keys(kept).some((name) => nodeCount(kept[name]) !== nodeCount(built[name]))) reshaped += 1;
      }
    }
    expect(statements).toBeGreaterThan(300);
    expect(reshaped).toBeGreaterThan(50);
    expect(splits).toBeGreaterThan(20);
    expect(rollbacks).toBeGreaterThan(10);
    expect(crashes).toBeGreaterThan(5);
  });
});
