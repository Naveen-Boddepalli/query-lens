import { describe, expect, it } from 'vitest';
import { DATASETS } from '../../engine/datasets.ts';
import type { SessionStep } from '../../engine/sessions.ts';
import type { Database } from '../../engine/types.ts';
import { DEFAULT_SESSIONS_LEVEL, MAX_SESSION_STEPS, readSessionsParam, sessionsQuery, startersFor } from '../sessionsLink.ts';

const script: SessionStep[] = [
  { session: 'A', sql: 'BEGIN' },
  { session: 'A', sql: "UPDATE customers SET city = 'O''Neil & co' WHERE id = 1" },
  { session: 'B', sql: 'SELECT * FROM customers WHERE id = 1' },
];

describe('sessionsLink', () => {
  it('round-trips a script at the default level, with no ab.level', () => {
    const q = sessionsQuery({ script, level: DEFAULT_SESSIONS_LEVEL, versions: false });
    expect(q).not.toContain('ab.level');
    expect(q).not.toContain('ab.v');
    expect(readSessionsParam(`?${q}`)).toEqual({ script, level: DEFAULT_SESSIONS_LEVEL, versions: false });
  });

  it('round-trips every other level', () => {
    for (const level of ['read-uncommitted', 'read-committed', 'serializable'] as const) {
      const q = sessionsQuery({ script, level, versions: false });
      expect(q).toContain('ab.level=');
      expect(readSessionsParam(`?${q}&t=shop`)).toEqual({ script, level, versions: false });
    }
  });

  it('round-trips versions as ab.v=1, and reads anything else as locks (plan.md §29.5 N2)', () => {
    const q = sessionsQuery({ script, level: 'read-committed', versions: true });
    expect(q).toContain('ab.v=1');
    expect(readSessionsParam(`?${q}`)).toEqual({ script, level: 'read-committed', versions: true });
    expect(readSessionsParam(`?${q.replace('ab.v=1', 'ab.v=yes')}`)?.versions).toBe(false);
  });

  it('carries the machine’s CHECKPOINT and CRASH, and nothing else from it (plan.md §29.5 N4)', () => {
    const withMachine: SessionStep[] = [...script, { session: 'machine', sql: 'CHECKPOINT' }, { session: 'machine', sql: 'CRASH' }];
    const q = sessionsQuery({ script: withMachine, level: DEFAULT_SESSIONS_LEVEL, versions: false });
    expect(readSessionsParam(`?${q}`)?.script).toEqual(withMachine);
    expect(readSessionsParam(`?ab=${encodeURIComponent('[["machine","DROP TABLE users"]]')}`)).toBeNull();
  });

  it('writes nothing for an empty script, so a one-session link is unchanged', () => {
    expect(sessionsQuery({ script: [], level: 'serializable', versions: true })).toBe('');
  });

  it('reads no ab as null, and anything malformed as null, without throwing', () => {
    expect(readSessionsParam('?t=shop')).toBeNull();
    for (const raw of ['', 'not json', '{}', '[["C","BEGIN"]]', '[["A"]]', '[["A",""]]', '[["A",1]]', '[1]', `[["A","${'x'.repeat(2001)}"]]`]) {
      expect(readSessionsParam(`?ab=${encodeURIComponent(raw)}`)).toBeNull();
    }
  });

  it('reads an unknown level as the default', () => {
    expect(readSessionsParam(`?ab=${encodeURIComponent('[["A","BEGIN"]]')}&ab.level=zz`)?.level).toBe(DEFAULT_SESSIONS_LEVEL);
  });

  it('cuts a long script at the most a link holds', () => {
    const long = Array.from({ length: MAX_SESSION_STEPS + 5 }, (_, i): SessionStep => ({ session: i % 2 ? 'B' : 'A', sql: 'SELECT 1' }));
    expect(readSessionsParam(`?${sessionsQuery({ script: long, level: DEFAULT_SESSIONS_LEVEL, versions: false })}`)?.script).toHaveLength(MAX_SESSION_STEPS);
  });
});

describe('startersFor', () => {
  it('starts both boxes on the same row, so the first runs show a wait', () => {
    expect(startersFor(DATASETS.shop.make())).toEqual({
      A: "UPDATE customers SET city = 'set by A' WHERE id = 1;",
      B: "UPDATE customers SET city = 'set by B' WHERE id = 1;",
    });
  });

  it('skips a clustered table, which the log refuses, and sets a number to a number', () => {
    const starters = startersFor(DATASETS.accounts.make());
    expect(starters.A).toMatch(/^UPDATE accounts_heap SET \w+ = 1 WHERE id = \d+;$/);
    expect(starters.B).toMatch(/^UPDATE accounts_heap SET \w+ = 2 WHERE id = \d+;$/);
  });

  it('leaves the boxes empty when no table has an id and a row', () => {
    const db: Database = { tables: { t: { name: 't', columns: ['a', 'b'], rows: [{ a: 1, b: 2 }] } } };
    expect(startersFor(db)).toEqual({ A: '', B: '' });
  });
});
