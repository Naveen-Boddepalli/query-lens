import type { AggregateArg, AggregateFn, Expr, TableRef } from './ast.ts';

/** The canonical key an aggregate's value is stored under — `COUNT(*)`, `SUM(age)`, `SUM(t.age)`. */
export function aggregateKeyOf(fn: AggregateFn, arg: AggregateArg): string {
  if (arg.kind === 'star') return `${fn}(*)`;
  return `${fn}(${arg.distinct ? 'DISTINCT ' : ''}${arg.table ? `${arg.table}.${arg.name}` : arg.name})`;
}

/** A table reference as SQL — `employees AS e` for an alias (plan.md §27.5 S7), or just `employees`. */
export function tableRefSql(ref: TableRef): string {
  if (ref.derived) return `(${ref.derived.sql}) AS ${ref.name}${ref.derived.columnNames ? ` (${ref.derived.columnNames.join(', ')})` : ''}`;
  return ref.source === undefined ? ref.name : `${ref.source} AS ${ref.name}`;
}

/** A string as a SQL literal: quoted, with each `'` inside doubled — the form the tokenizer reads back as the same string. */
export function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * How tightly a node binds, for parenthesising: OR < AND < NOT < a predicate <
 * `||` < `+ -` < `* / %` < unary minus < an atom. (plan.md §25.4 B1.)
 */
function precedence(expr: Expr): number {
  switch (expr.kind) {
    case 'or':
      return 1;
    case 'and':
      return 2;
    case 'not':
      return 3;
    case 'compare':
    case 'isNull':
    case 'in':
    case 'like':
      return 4;
    case 'concat':
      return 5;
    case 'arith':
      return expr.op === '+' || expr.op === '-' ? 6 : 7;
    case 'neg':
      return 8;
    // An atom. An `exists` is one too: its parentheses are part of its syntax, so it never needs another pair — and so
    // is a scalar subquery's (plan.md §27.5 S6).
    case 'column':
    case 'literal':
    case 'aggregate':
    case 'exists':
    case 'scalar':
    case 'call':
    case 'case':
      return 9;
  }
}

/**
 * SQL text for `expr`, parenthesised exactly where the tree's shape needs it,
 * so it re-parses to the same tree — and so it can serve as a result column's
 * name (`SELECT price * qty` is a column called `price * qty`).
 */
export function exprToSql(expr: Expr): string {
  const at = (child: Expr, min: number): string =>
    precedence(child) < min ? `(${exprToSql(child)})` : exprToSql(child);
  switch (expr.kind) {
    case 'column':
      return expr.table ? `${expr.table}.${expr.name}` : expr.name;
    // A scalar subquery's answer prints as the subquery that produced it (plan.md §27.5 S6): a computed column keeps the
    // name it was written with, as SQLite names it, and the text still re-parses to the same query.
    case 'literal':
      return expr.scalarSubquery === undefined ? expr.raw : `(${expr.scalarSubquery})`;
    case 'aggregate':
      return aggregateKeyOf(expr.fn, expr.arg);
    case 'scalar':
      return `(${expr.sql})`;
    case 'compare':
      return `${at(expr.left, 5)} ${expr.op} ${at(expr.right, 5)}`;
    case 'and':
      return `${at(expr.left, 2)} AND ${at(expr.right, 3)}`;
    case 'or':
      return `${at(expr.left, 1)} OR ${at(expr.right, 2)}`;
    case 'not':
      return `NOT ${at(expr.operand, 3)}`;
    case 'isNull':
      return `${at(expr.operand, 5)} IS ${expr.negated ? 'NOT ' : ''}NULL`;
    case 'in':
      return expr.subquery
        ? `${at(expr.operand, 5)} ${expr.negated ? 'NOT ' : ''}IN (SELECT ${expr.subquery.column.name} FROM ${tableRefSql(expr.subquery.from)}${expr.subquery.where ? ` WHERE ${exprToSql(expr.subquery.where)}` : ''})`
        : `${at(expr.operand, 5)} ${expr.negated ? 'NOT ' : ''}IN (${expr.items.map((i) => at(i, 5)).join(', ')})`;
    case 'like':
      return `${at(expr.operand, 5)} ${expr.negated ? 'NOT ' : ''}LIKE ${at(expr.pattern, 5)}`;
    case 'exists': {
      const { select, from, where } = expr.subquery;
      // The stored table and its alias (plan.md §27.5 S7), so the text re-parses to the same scope.
      return `EXISTS (SELECT ${select} FROM ${tableRefSql(from)}${where ? ` WHERE ${exprToSql(where)}` : ''})`;
    }
    case 'arith': {
      // Left-associative: the right operand of a same-level operator needs parentheses (`a - (b - c)`).
      const p = precedence(expr);
      return `${at(expr.left, p)} ${expr.op} ${at(expr.right, p + 1)}`;
    }
    case 'concat': {
      // Beside `||`, arithmetic has to have its parentheses: the parser refuses it without them.
      const side = (child: Expr, min: number): string => (child.kind === 'arith' ? `(${exprToSql(child)})` : at(child, min));
      return `${side(expr.left, 5)} || ${side(expr.right, 6)}`;
    }
    case 'call':
      return `${expr.fn}(${expr.args.map(exprToSql).join(', ')})`;
    case 'case': {
      const branches = expr.branches.map((b) => ` WHEN ${exprToSql(b.when)} THEN ${exprToSql(b.then)}`).join('');
      return `CASE${expr.operand ? ` ${exprToSql(expr.operand)}` : ''}${branches}${expr.otherwise ? ` ELSE ${exprToSql(expr.otherwise)}` : ''} END`;
    }
    case 'neg': {
      // `- -x` would read as a comment, and `-(a + b)` needs its parentheses.
      const inner = expr.operand;
      const wrap = inner.kind === 'neg' || (inner.kind === 'literal' && inner.raw.startsWith('-'));
      return wrap ? `-(${exprToSql(inner)})` : `-${at(inner, 8)}`;
    }
  }
}
