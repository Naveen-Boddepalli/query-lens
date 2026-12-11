/**
 * A correlated `[NOT] IN (subquery)` (plan.md §29.5 V1), made ready to plan — the step `runQuery.ts`'s SELECT path
 * takes right after correlated scalar subqueries (Q4), before anything looks the tables up.
 *
 * `c.id IN (SELECT o.customerId FROM orders o WHERE o.qty > c.id)`: the subquery reads the outer row's `c.id`, so its
 * set differs from row to row and it cannot run once, first, as an uncorrelated IN does (S6). It is rewritten into the
 * `EXISTS` it means, which `exists.ts` already plans as a semi-join:
 *
 *     x IN (SELECT y FROM t WHERE p)       →  EXISTS (SELECT * FROM t WHERE t.y = x AND p)
 *     x NOT IN (SELECT y FROM t WHERE p)   →  NOT EXISTS (SELECT * FROM t WHERE p AND (t.y = x OR t.y IS NULL OR x IS NULL))
 *
 * The first is exact. The second is the lesson: `NOT IN` is not `NOT EXISTS`. `x NOT IN (set)` is UNKNOWN — and the row
 * dropped — when `x` is NULL or the set holds a NULL, unless the set is empty, where it is TRUE. The extra condition is
 * that rule: a row of `t` with a NULL `y`, or any row of `t` at all when `x` is NULL, counts as a match, so the
 * anti-join drops the outer row exactly when `NOT IN` would. It cannot be the join's key, so a `NOT IN`'s subquery
 * needs an equality of its own between one of its columns and an outer one — the key the anti-join runs on.
 *
 * Only in a SELECT's `WHERE`, as one of the conditions it joins with `AND` (or a `NOT` around one) — the parser has
 * checked that, and refused it anywhere else.
 */

import { correlationKey } from './exists.ts';
import { conjoin, conjuncts } from './planner/plan.ts';
import { baseTableOf, mapChildren, walkExpr } from './parser/ast.ts';
import type { Expr, SelectStatement, TableRef } from './parser/ast.ts';
import type { Database, QueryError } from './types.ts';

type Resolved<T> = { ok: true; value: T } | { ok: false; error: QueryError };
type In = Extract<Expr, { kind: 'in' }>;

/** The correlated `IN` a part of `WHERE` is, and whether a `NOT` is around it; `null` for any other part. */
function correlatedInPart(part: Expr): { node: In; negated: boolean } | null {
  if (part.kind === 'in' && part.subquery?.correlated) return { node: part, negated: false };
  if (part.kind === 'not' && part.operand.kind === 'in' && part.operand.subquery?.correlated) return { node: part.operand, negated: true };
  return null;
}

/** Whether a SELECT's `WHERE` holds a correlated `[NOT] IN (subquery)`. */
export function hasCorrelatedIn(ast: SelectStatement): boolean {
  return ast.where !== undefined && conjuncts(ast.where).some((p) => correlatedInPart(p) !== null);
}

/** `expr` with every unqualified column given `table` — `pick` says which, for a query of several tables. */
function qualified(expr: Expr, pick: (column: string) => string | undefined): Expr {
  if (expr.kind === 'column') {
    if (expr.table !== undefined) return expr;
    const table = pick(expr.name);
    return table === undefined ? expr : { ...expr, table };
  }
  return mapChildren(expr, (child) => qualified(child, pick));
}

/** Which of the outer query's tables holds `column` — the FROM table when it is the only one. */
function outerTableOf(ast: SelectStatement, db: Database): (column: string) => string | undefined {
  const refs: TableRef[] = [ast.from, ...(ast.joins ?? []).map((j) => j.table)];
  if (refs.length === 1) return () => ast.from.name;
  return (column) => {
    const holding = refs.filter((r) => db.tables[baseTableOf(r)]?.columns.includes(column));
    return holding.length === 1 ? holding[0]!.name : undefined;
  };
}

/**
 * `ast` with every correlated `[NOT] IN` in its `WHERE` rewritten into a correlated `[NOT] EXISTS`, which keeps the
 * conjunct as written in `written` — or the reason one cannot run. A query with none comes back exactly as it went in.
 */
export function rewriteCorrelatedIn(ast: SelectStatement, db: Database): Resolved<SelectStatement> {
  if (!ast.where || !hasCorrelatedIn(ast)) return { ok: true, value: ast };
  const outerPick = outerTableOf(ast, db);

  const parts: Expr[] = [];
  for (const part of conjuncts(ast.where)) {
    const found = correlatedInPart(part);
    if (!found) {
      parts.push(part);
      continue;
    }
    const { node } = found;
    const negated = found.negated !== node.negated;
    const sub = node.subquery!;
    const inner = sub.from.name;
    const own = (expr: Expr) => qualified(expr, () => inner);
    const subParts = sub.where ? conjuncts(own(sub.where)) : [];
    const y: Expr = { kind: 'column', table: inner, name: sub.column.name, span: sub.column.span };
    const x = qualified(node.operand, outerPick);
    const written = (negated ? 'NOT IN' : 'IN') as string;

    let where: Expr;
    if (!negated) {
      where = conjoin([{ kind: 'compare', op: '=', left: y, right: x, span: node.span }, ...subParts])!;
    } else {
      if (!subParts.some((p) => correlationKey(p, inner) !== null)) {
        return { ok: false, error: noKey(node, inner, written) };
      }
      const nullable: Expr = {
        kind: 'or',
        left: {
          kind: 'or',
          left: { kind: 'compare', op: '=', left: y, right: x, span: node.span },
          right: { kind: 'isNull', operand: y, negated: false, span: node.span },
          span: node.span,
        },
        right: { kind: 'isNull', operand: x, negated: false, span: node.span },
        span: node.span,
      };
      where = conjoin([...subParts, nullable])!;
    }
    if (!conjuncts(where).some((p) => correlationKey(p, inner) !== null)) {
      return { ok: false, error: noKey(node, inner, written) };
    }

    const exists: Expr = {
      kind: 'exists',
      subquery: { select: '*', from: sub.from, where, span: sub.span },
      written: part,
      span: part.span,
    };
    parts.push(negated ? { kind: 'not', operand: exists, span: part.span } : exists);
  }

  return { ok: true, value: { ...ast, where: conjoin(parts)! } };
}

/** A correlated `IN` the semi-join has no equality to run on. */
function noKey(node: In, inner: string, written: string): QueryError {
  const outer = new Set<string>();
  if (node.subquery?.where) {
    walkExpr(node.subquery.where, (e) => {
      if (e.kind === 'column' && e.table !== undefined && e.table !== inner) outer.add(e.table);
    });
  }
  const other = [...outer][0] ?? 'outer';
  return {
    message: `This ${written} subquery refers to ${[...outer].map((t) => `\`${t}\``).join(' and ')} without an equality QueryLens can join on.`,
    hint:
      written === 'IN'
        ? `A correlated IN runs here as a semi-join on \`${inner}.${node.subquery!.column.name}\` = the value before IN — make that value a column of the outer query, or add an equality such as \`${inner}.column = ${other}.column\`.`
        : `A correlated NOT IN runs here as an anti-join on one equality between a column of \`${inner}\` and a column of the outer query, such as \`${inner}.column = ${other}.column\` — its NULL rule rides on top of that and cannot be the key itself.`,
    from: node.span.from,
    to: node.span.to,
  };
}
