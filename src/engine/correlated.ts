/**
 * Correlated scalar subqueries (plan.md §28.5 Q4), made ready to plan — the step `runQuery.ts`'s SELECT path takes
 * before an uncorrelated one is run (S6) and before anything looks the tables up.
 *
 * `SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) FROM customers c`: the subquery names the
 * outer query's `c`, so its answer differs from row to row and it cannot run once, first, as S6 runs one. Each becomes
 * an `ApplyClause` on the statement, and the scalar node is marked with the row key its value will be stored under.
 * What the planner makes of a clause is the lesson, and an engine option:
 *
 * - an **apply** (`Apply`, the default — PostgreSQL's SubPlan): for every outer row, scan the subquery's table again
 *   and compute its answer for that row — the query as written;
 * - **unnested** (`GroupJoin`): group the subquery's table by its correlation column once, then LEFT JOIN each outer
 *   row to its group — where a missing group means COUNT's zero, which the naive rewrite turns into NULL: the COUNT bug.
 *
 * The shape is narrow on purpose, the one both can run: one table, a `WHERE` with one equality between its column and
 * an outer one, the rest naming only its own table, and one value — an aggregate, or a column, two rows of which are
 * an error, as S6.
 */

import { existsNodesIn } from './exists.ts';
import { conjoin, conjuncts } from './planner/plan.ts';
import { mapChildren, outerReferencesOf, walkExpr } from './parser/ast.ts';
import type { ApplyClause, Expr, SelectStatement, Span } from './parser/ast.ts';
import type { QueryError } from './types.ts';

type Resolved<T> = { ok: true; value: T } | { ok: false; error: QueryError };
type Scalar = Extract<Expr, { kind: 'scalar' }>;

/** Whether `expr` holds a scalar subquery that reads the query around it. */
function holdsCorrelated(expr: Expr): boolean {
  let found = false;
  walkExpr(expr, (e) => {
    if (e.kind === 'scalar' && outerReferencesOf(e.select).length > 0) found = true;
  });
  return found;
}

/** Whether `expr` reads a correlated subquery's value — a `WHERE` conjunct that has to wait for an `Apply`. */
export function readsApplied(expr: Expr): boolean {
  let found = false;
  walkExpr(expr, (e) => {
    if (e.kind === 'scalar' && e.applied !== undefined) found = true;
  });
  return found;
}

/** Whether a SELECT has a correlated scalar subquery in its list or `WHERE`. */
export function hasCorrelated(ast: SelectStatement): boolean {
  const items = ast.select.kind === 'columns' ? ast.select.items.flatMap((i) => (i.kind === 'expression' ? [i.expr] : [])) : [];
  return [...items, ...(ast.where ? [ast.where] : [])].some(holdsCorrelated);
}

const SHAPE_HINT =
  'A correlated subquery used as a value reads one table, with a WHERE that ties one of its columns to one of the outer query’s by `=`, and returns one value: an aggregate such as COUNT(*), or a column — `(SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id)`.';

function refuse(message: string, span: Span, hint = SHAPE_HINT): { ok: false; error: QueryError } {
  return { ok: false, error: { message, hint, from: span.from, to: span.to } };
}

/** Why the subquery's own clauses put it outside the shape both strategies run, or `null`. */
function unsupportedClause(q: SelectStatement): string | null {
  if ((q.joins?.length ?? 0) > 0) return 'joins tables';
  if (q.from.derived) return 'reads a subquery in FROM';
  if (q.groupBy) return 'has a GROUP BY';
  if (q.having) return 'has a HAVING';
  if (q.orderBy) return 'has an ORDER BY';
  if (q.limit) return 'has a LIMIT';
  if (q.distinct) return 'has DISTINCT';
  return null;
}

/** `inner.col = outer.col`, either way round: the equality the subquery is correlated through. */
function correlationKey(part: Expr): { innerColumn: string; outerTable: string; outerColumn: string } | null {
  if (part.kind !== 'compare' || part.op !== '=' || part.left.kind !== 'column' || part.right.kind !== 'column') return null;
  const { left, right } = part;
  if (left.table === undefined && right.table !== undefined) return { innerColumn: left.name, outerTable: right.table, outerColumn: right.name };
  if (right.table === undefined && left.table !== undefined) return { innerColumn: right.name, outerTable: left.table, outerColumn: left.name };
  return null;
}

/** One correlated scalar subquery as an `ApplyClause`, or why it is not one QueryLens can run. */
function clauseFor(node: Scalar, key: string): Resolved<ApplyClause> {
  const q = node.select;
  const what = `The correlated subquery \`(${node.sql})\``;
  const clause = unsupportedClause(q);
  if (clause) return refuse(`${what} ${clause}.`, node.span);
  const item = q.select.kind === 'columns' ? q.select.items[0] : undefined;
  if (!item || item.kind === 'expression') return refuse(`${what} computes its value; it has to select a column or one aggregate.`, node.span);

  let nested: Span | null = null;
  walkExpr(q.where!, (e) => {
    if (e.kind === 'scalar' || (e.kind === 'in' && e.subquery)) nested ??= e.span;
  });
  if (nested) return refuse(`${what} holds a subquery of its own.`, nested, 'A correlated subquery here is one level deep. Put the inner one in the outer query, or run it on its own.');

  const parts = conjuncts(q.where!);
  const keyAt = parts.findIndex((p) => correlationKey(p) !== null);
  const reachesOut = (p: Expr) => {
    let out = false;
    walkExpr(p, (e) => { if (e.kind === 'column' && e.table !== undefined) out = true; });
    return out;
  };
  if (keyAt < 0) {
    const first = outerReferencesOf(q)[0]!;
    return refuse(
      `${what} reads \`${first.table!}\` without an equality QueryLens can correlate on.`,
      node.span,
      `It has to tie one of its own columns to one of the outer query’s with \`=\` — \`${q.from.name}.column = ${first.table!}.${first.name}\` — for an apply to look rows up by and a join to join on.`,
    );
  }
  const extra = parts.find((p, i) => i !== keyAt && reachesOut(p));
  if (extra) {
    return refuse(
      `${what} reads the outer query in more than one condition.`,
      extra.span,
      'QueryLens correlates on one equality between the subquery’s table and the outer query’s. Move the other condition on the outer table to the outer WHERE.',
    );
  }
  const k = correlationKey(parts[keyAt]!)!;
  const innerFilter = conjoin(parts.filter((_, i) => i !== keyAt));
  const inner = q.from.name;
  const columns: ApplyClause['columns'] = [];
  walkExpr(q.where!, (e) => {
    if (e.kind === 'column') columns.push({ name: e.name, table: e.table ?? inner, span: e.span });
  });
  if (item.kind === 'column') columns.push({ name: item.name, table: inner, span: item.span });
  else if (item.arg.kind === 'column') columns.push({ name: item.arg.name, table: inner, span: item.arg.span });

  return {
    ok: true,
    value: {
      key,
      table: q.from,
      innerColumn: k.innerColumn,
      outerTable: k.outerTable,
      outerColumn: k.outerColumn,
      ...(innerFilter ? { innerFilter } : {}),
      value: item.kind === 'column' ? { fn: null, column: item.name } : { fn: item.fn, arg: item.arg },
      sql: node.sql,
      columns,
      span: node.span,
    },
  };
}

/** `expr` with every correlated scalar subquery in it marked with its clause's key, and the clauses it made. */
function markAll(expr: Expr, next: () => string, clauses: ApplyClause[]): Resolved<Expr> {
  if (expr.kind === 'scalar') {
    if (outerReferencesOf(expr.select).length === 0) return { ok: true, value: expr };
    const made = clauseFor(expr, next());
    if (!made.ok) return made;
    clauses.push(made.value);
    return { ok: true, value: { ...expr, applied: made.value.key } };
  }
  let error: QueryError | undefined;
  const out = mapChildren(expr, (child) => {
    if (error) return child;
    const r = markAll(child, next, clauses);
    if (!r.ok) {
      error = r.error;
      return child;
    }
    return r.value;
  });
  return error ? { ok: false, error } : { ok: true, value: out };
}

/**
 * `ast` with each correlated scalar subquery in its list and `WHERE` turned into an `ApplyClause` (plan.md §28.5 Q4),
 * the `WHERE` conjuncts that read one moved to `applyFilter` — or the first reason one cannot run. A SELECT without
 * one comes back exactly as it went in.
 */
export function resolveCorrelated(ast: SelectStatement): Resolved<SelectStatement> {
  if (!hasCorrelated(ast)) return { ok: true, value: ast };
  const first = firstCorrelated(ast)!;
  const grouped = ast.groupBy !== undefined || ast.having !== undefined || (ast.select.kind === 'columns' && ast.select.items.some((i) => i.kind === 'aggregate'));
  if (grouped) {
    return refuse(
      'A correlated subquery is not supported in a query that groups.',
      first.span,
      'Each group would need its own answer, from a column the group shares. Group in a subquery in FROM, and correlate the outer query to that.',
    );
  }

  const clauses: ApplyClause[] = [];
  let n = 0;
  const next = () => `subquery#${String(++n)}`;

  let select = ast.select;
  if (select.kind === 'columns') {
    const items = [];
    for (const item of select.items) {
      if (item.kind !== 'expression') {
        items.push(item);
        continue;
      }
      const r = markAll(item.expr, next, clauses);
      if (!r.ok) return r;
      items.push({ ...item, expr: r.value });
    }
    select = { ...select, items };
  }
  let where: Expr | undefined;
  let applyFilter: Expr | undefined;
  if (ast.where) {
    const r = markAll(ast.where, next, clauses);
    if (!r.ok) return r;
    const parts = conjuncts(r.value);
    where = conjoin(parts.filter((p) => !readsApplied(p)));
    applyFilter = conjoin(parts.filter(readsApplied));
  }

  // Each subquery's table is read under its own name, beside the outer query's: two names for two things.
  const outerNames = new Set([ast.from.name, ...(ast.joins ?? []).map((j) => j.table.name), ...existsNodesIn(ast.where).map((e) => e.subquery.from.name)]);
  const seen = new Map<string, string>();
  for (const c of clauses) {
    const stored = c.table.source ?? c.table.name;
    if (outerNames.has(c.table.name)) {
      return refuse(
        `The subquery's table \`${c.table.name}\` is already in the outer query.`,
        c.table.span,
        `Give it its own name — \`FROM ${stored} AS ${stored.slice(0, 1)}2\` — so its columns and the outer query’s can be told apart.`,
      );
    }
    const before = seen.get(c.table.name);
    if (before !== undefined && before !== stored) {
      return refuse(`Two subqueries call different tables \`${c.table.name}\`.`, c.table.span, 'Give each its own name.');
    }
    seen.set(c.table.name, stored);
  }

  const { where: _where, ...rest } = ast;
  return {
    ok: true,
    value: { ...rest, select, ...(where ? { where } : {}), applies: clauses, ...(applyFilter ? { applyFilter } : {}) },
  };
}

/** The first correlated scalar subquery, in the list then `WHERE` — for an error's place. */
function firstCorrelated(ast: SelectStatement): Scalar | null {
  let found: Scalar | null = null;
  const look = (e: Expr) => walkExpr(e, (x) => { if (!found && x.kind === 'scalar' && outerReferencesOf(x.select).length > 0) found = x; });
  if (ast.select.kind === 'columns') for (const i of ast.select.items) if (i.kind === 'expression') look(i.expr);
  if (ast.where) look(ast.where);
  return found;
}
