import { precedenceGraph } from '../engine/precedence.ts';
import { runSchedule } from '../engine/schedule.ts';
import type { LockingOptions, ScheduleStep } from '../engine/schedule.ts';
import { createAccountsDatabase } from '../engine/seed.ts';

/**
 * plan.md §28.5 Q2: the two three-transaction schedules the concurrency page uses to show where serializable snapshot
 * isolation and the commit-time read check part ways. One chain of rw edges, `A →rw B →rw C`: A reads account 1, B
 * reads account 2 and writes account 1, C writes account 2. Only the order of the commits differs. Run here on the
 * engine, under the read check, under SSI, and under plain snapshots — where all three commit, so the precedence graph
 * can say whether an abort was needed.
 */

export interface SsiExample {
  id: 'reader-first' | 'reader-last';
  label: string;
  steps: ScheduleStep[];
  /** Who was aborted under each, as session names. */
  check: string[];
  ssi: string[];
  /** Under plain snapshots, which abort nobody here: the serial order the precedence graph gives, or null for a cycle. */
  serialOrder: string[] | null;
}

const ROW = { granularity: 'row' as const, mvcc: true };
const CHECK: LockingOptions = { ...ROW, isolation: 'serializable' };
const SSI: LockingOptions = { ...ROW, isolation: 'serializable', ssi: true };
const SNAPSHOT: LockingOptions = { ...ROW, isolation: 'repeatable-read' };

const s = (session: string, sql: string): ScheduleStep => ({ session, sql });

function chain(readerFirst: boolean): ScheduleStep[] {
  return [
    s('A', 'BEGIN'),
    s('B', 'BEGIN'),
    s('C', 'BEGIN'),
    s('A', 'SELECT balance FROM accounts WHERE id = 1'),
    s('B', 'SELECT balance FROM accounts WHERE id = 2'),
    s('B', 'UPDATE accounts SET balance = 0 WHERE id = 1'),
    ...(readerFirst ? [s('A', 'COMMIT')] : []),
    s('C', 'UPDATE accounts SET balance = 0 WHERE id = 2'),
    s('C', 'COMMIT'),
    ...(readerFirst ? [] : [s('A', 'COMMIT')]),
    s('B', 'COMMIT'),
  ];
}

function example(id: SsiExample['id'], label: string, steps: ScheduleStep[]): SsiExample {
  const aborted = (locking: LockingOptions) =>
    runSchedule(steps, createAccountsDatabase(20), undefined, locking)
      .steps.filter((x) => x.phase === 'victim')
      .map((x) => x.session);
  const graph = precedenceGraph(runSchedule(steps, createAccountsDatabase(20), undefined, SNAPSHOT));
  const label_ = (nodeId: string) => graph.nodes.find((n) => n.id === nodeId)?.label ?? nodeId;
  return { id, label, steps, check: aborted(CHECK), ssi: aborted(SSI), serialOrder: graph.order?.map(label_) ?? null };
}

export const SSI_EXAMPLES: readonly SsiExample[] = [
  example('reader-first', 'A commits before C', chain(true)),
  example('reader-last', 'A commits after C', chain(false)),
];
