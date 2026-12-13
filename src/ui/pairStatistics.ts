import { DATASETS } from '../engine/datasets.ts';
import { finalPlan, qError } from '../engine/explain.ts';
import { runQuery } from '../engine/runQuery.ts';
import type { Database, ExtendedStatisticsKind, PlanNode } from '../engine/types.ts';

/**
 * plan.md §28.5 Q1: what the histograms page's extended-statistics section runs — five queries on C2's `employees`,
 * whose `department` fixes its `office`, each planned once with no statistics object and once with `dept_office` of
 * the kinds chosen. Both estimates come from the planner itself, the same `EXPLAIN ANALYZE` prints, so the page, its
 * lesson and its challenge all quote the numbers the engine gives.
 */

export type PairKinds = 'dependencies' | 'ndistinct' | 'both' | 'mcv';
export const PAIR_KINDS: readonly PairKinds[] = ['dependencies', 'ndistinct', 'both', 'mcv'];
export const isPairKinds = (raw: string | null): raw is PairKinds => PAIR_KINDS.includes(raw as PairKinds);
export const kindsOf = (k: PairKinds): ExtendedStatisticsKind[] => (k === 'both' ? ['dependencies', 'ndistinct'] : [k]);

export const PAIR_STATISTICS_NAME = 'dept_office';

export interface PairQuery {
  id: 'and' | 'wrong' | 'rare' | 'group' | 'distinct';
  label: string;
  sql: string;
}

export const PAIR_QUERIES: readonly PairQuery[] = [
  { id: 'and', label: 'Both columns equal', sql: "SELECT * FROM employees WHERE department = 'engineering' AND office = 'building-1'" },
  { id: 'wrong', label: 'Wrong office', sql: "SELECT * FROM employees WHERE department = 'engineering' AND office = 'building-2'" },
  { id: 'rare', label: 'Unlisted match', sql: "SELECT * FROM employees WHERE department = 'legal' AND office = 'building-6'" },
  { id: 'group', label: 'Grouped by both', sql: 'SELECT department, office, COUNT(*) FROM employees GROUP BY department, office' },
  { id: 'distinct', label: 'Distinct pairs', sql: 'SELECT DISTINCT department, office FROM employees' },
];

/** `CREATE STATISTICS dept_office (…) ON department, office FROM employees`, as the page and the Playground spell it. */
export function createStatisticsSql(kinds: PairKinds): string {
  const list = kindsOf(kinds).join(', ');
  return `CREATE STATISTICS ${PAIR_STATISTICS_NAME} (${list}) ON department, office FROM employees`;
}

export interface PairEstimate {
  estimate: number;
  qError: number;
  basis: string;
}

export interface PairRow {
  query: PairQuery;
  actual: number;
  without: PairEstimate;
  with: PairEstimate;
}

/** The topmost node the cost model priced: the scan or aggregate whose estimate the query's row count is. */
function pricedRoot(node: PlanNode | null): PlanNode | null {
  for (let n = node; n; n = n.children?.[0] ?? null) if (n.estRows !== undefined) return n;
  return null;
}

/** `db` with `employees` carrying `dept_office` of these kinds, unanalyzed, so the planner reads it live. */
export function withPairStatistics(db: Database, kinds: PairKinds): Database {
  const employees = db.tables['employees']!;
  return {
    ...db,
    tables: {
      ...db.tables,
      employees: { ...employees, statistics: [{ name: PAIR_STATISTICS_NAME, columns: ['department', 'office'], kinds: kindsOf(kinds) }] },
    },
  };
}

/** The planner's estimate for `sql` on `db`, against `actual` rows. */
export function estimateOf(sql: string, db: Database, actual: number): PairEstimate {
  const result = runQuery(sql, db);
  if (result.error) throw new Error(`unreachable: a preset query must run — ${result.error.message}`);
  const node = pricedRoot(finalPlan(result.events));
  const estimate = node?.estRows ?? 0;
  return { estimate, qError: qError(estimate, actual), basis: node?.estBasis ?? '' };
}

const PLAIN = DATASETS.employees.make();

/** The five queries, each without a statistics object and with `dept_office` of `kinds`. */
export function pairRows(kinds: PairKinds): PairRow[] {
  const db = withPairStatistics(PLAIN, kinds);
  return PAIR_QUERIES.map((query) => {
    const actual = runQuery(query.sql, PLAIN).rows.length;
    return { query, actual, without: estimateOf(query.sql, PLAIN, actual), with: estimateOf(query.sql, db, actual) };
  });
}
