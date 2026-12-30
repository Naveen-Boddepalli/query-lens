/**
 * Every column a statement names, where it names it — what `runQuery.ts` checks against the tables before planning,
 * and what `derived.ts` checks against a derived table's columns before it merges one into its query (plan.md §28.5 Q3).
 */

import { existsNodesIn } from './exists.ts';
import { sortKeysOf, walkExpr } from './parser/index.ts';
import type { OrderKey, Statement } from './parser/index.ts';

export interface ColumnRef {
  name: string;
  /** Which table it names, for a qualified reference — only ever set once a query has a JOIN. */
  table?: string;
  span: { from: number; to: number };
}

export function referencedColumns(ast: Exclude<Statement, { kind: 'explain' | 'compound' }>): ColumnRef[] {
  const refs: ColumnRef[] = [];
  const push = (ref: { name: string; table?: string; span: { from: number; to: number } }) =>
    refs.push({ name: ref.name, ...(ref.table === undefined ? {} : { table: ref.table }), span: ref.span });

  if (ast.kind === 'select' && ast.select.kind === 'columns') {
    for (const item of ast.select.items) {
      if (item.kind === 'column') push(item);
      else if (item.kind === 'expression') walkExpr(item.expr, (e) => { if (e.kind === 'column') push(e); });
      else if (item.arg.kind === 'column') push(item.arg);
    }
  }
  if (ast.kind !== 'insert' && ast.kind !== 'analyze' && ast.kind !== 'createStatistics' && ast.where) {
    walkExpr(ast.where, (e) => {
      if (e.kind === 'column') push(e);
    });
    // An EXISTS subquery is a scope of its own (plan.md §27.5 S1), which `walkExpr` does not enter; its columns are
    // all qualified, so each is checked against the table it names.
    for (const node of existsNodesIn(ast.where)) {
      if (!node.subquery.where) continue;
      walkExpr(node.subquery.where, (e) => {
        if (e.kind === 'column') push(e);
      });
    }
  }
  if (ast.kind === 'select') {
    for (const join of ast.joins ?? []) {
      if (join.on?.left.kind === 'column') push(join.on.left);
      if (join.on?.right.kind === 'column') push(join.on.right);
      if (join.residual) walkExpr(join.residual, (e) => { if (e.kind === 'column') push(e); });
    }
  }
  // A correlated scalar subquery (plan.md §28.5 Q4) is a scope of its own too; `resolveCorrelated` listed its columns,
  // each with its table, and the WHERE parts that read its answer moved to `applyFilter`.
  if (ast.kind === 'select') {
    for (const clause of ast.applies ?? []) refs.push(...clause.columns);
    if (ast.applyFilter) walkExpr(ast.applyFilter, (e) => { if (e.kind === 'column') push(e); });
  }
  if (ast.kind === 'select' && ast.groupBy) refs.push(...ast.groupBy.columns);
  if (ast.kind === 'select' && ast.having) {
    // A HAVING predicate names grouped columns and aggregate arguments — each must exist.
    walkExpr(ast.having, (e) => {
      if (e.kind === 'column') push(e);
      else if (e.kind === 'aggregate' && e.arg.kind === 'column') push(e.arg);
    });
  }
  // An aggregate key (`SUM(amount)`) is not a column; the column it reads is.
  for (const { aggregate, output, column, table, span } of ast.kind === 'select' && ast.orderBy ? sortKeysOf<OrderKey>(ast.orderBy) : []) {
    // A name the SELECT list gives is that item's, whose columns are already here.
    if (output) continue;
    if (aggregate) {
      if (aggregate.arg.kind === 'column') push(aggregate.arg);
    } else refs.push(table === undefined ? { name: column, span } : { name: column.slice(table.length + 1), table, span });
  }
  if (ast.kind === 'insert' && ast.columns) refs.push(...ast.columns.names);
  if (ast.kind === 'update') {
    refs.push(...ast.set.assignments.map((a) => ({ name: a.column, span: a.columnSpan })));
    // A SET value can read columns (`SET n = n + 1`), and each must exist.
    for (const a of ast.set.assignments) walkExpr(a.value, (e) => { if (e.kind === 'column') push(e); });
  }
  return refs;
}
