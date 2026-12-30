/**
 * What a statement in the Playground's two sessions reads or changes (plan.md §29.5 N1, N2): `schedule.ts`'s
 * `targetOf`, so both drivers lock the rows the schedule tool would — the table, the kind of statement, its `WHERE`.
 */

import { baseTableOf, parseStatement, walkExpr } from './parser/index.ts';
import type { Expr } from './parser/index.ts';
import type { Database } from './types.ts';

export interface StatementTarget {
  table: string;
  kind: 'select' | 'insert' | 'update' | 'delete';
  where: Expr | undefined;
  lock?: 'update' | 'share';
}

/** The table a statement reads or changes and what it filters on, or null for one that names none. */
export function targetOf(sql: string, db: Database): StatementTarget | null {
  const parsed = parseStatement(sql, db);
  if (!parsed.ok) return null;
  const ast = parsed.ast;
  if (ast.kind === 'select') return { table: baseTableOf(ast.from), kind: 'select', where: ast.where, ...(ast.lock ? { lock: ast.lock.mode } : {}) };
  if (ast.kind === 'insert') return { table: baseTableOf(ast.into), kind: 'insert', where: undefined };
  if (ast.kind === 'update') return { table: baseTableOf(ast.table), kind: 'update', where: ast.where };
  if (ast.kind === 'delete') return { table: baseTableOf(ast.from), kind: 'delete', where: ast.where };
  return null;
}

/** True when `where` holds a subquery, which has no value until it has run: treated as matching every row. */
export function opaque(where: Expr | undefined): boolean {
  let found = false;
  if (where) walkExpr(where, (e) => { if ((e.kind === 'in' && e.subquery) || e.kind === 'exists') found = true; });
  return found;
}

export const plural = (n: number, word: string): string => `${String(n)} ${word}${n === 1 ? '' : 's'}`;
