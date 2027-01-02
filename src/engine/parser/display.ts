/**
 * Turns the typed AST into the display tree the UI renders, and emits the
 * parse stage as a progressive reveal: SELECT list, then FROM, then WHERE.
 *
 * Node ids are stable across those steps so the tree animates as it grows
 * instead of remounting on every event.
 */

import type { ASTNode, Span } from '../types.ts';
import type { Emit } from '../trace.ts';
import type {
  AnalyzeStatement,
  CommonTableExpression,
  CreateStatisticsStatement,
  CompoundStatement,
  DeleteStatement,
  Expr,
  GroupByClause,
  InsertColumnList,
  InsertStatement,
  InsertValues,
  LimitClause,
  LockingClause,
  OrderByClause,
  OrderKey,
  SelectItem,
  SelectList,
  SelectStatement,
  TableRef,
  UpdateAssignment,
  UpdateStatement,
} from './ast.ts';
import { columnKey, insertRowsOf, selectItemKey, sortKeysOf, sortKeysText, tableRefSql } from './ast.ts';
import { aggregateKeyOf, exprToSql } from './print.ts';

function selectItemNode(item: SelectItem, id: string): ASTNode {
  if (item.kind === 'column') return { id, kind: 'Column', label: item.name, span: item.span };
  if (item.kind === 'expression') {
    return {
      id,
      kind: 'Expression',
      label: selectItemKey(item),
      ...(item.alias === undefined ? {} : { detail: exprToSql(item.expr) }),
      span: item.span,
      children: [exprNode(item.expr, `${id}.e`)],
    };
  }
  return {
    id,
    kind: 'Aggregate',
    label: selectItemKey(item),
    ...(item.alias === undefined ? {} : { detail: aggregateKeyOf(item.fn, item.arg) }),
    span: item.span,
  };
}

function selectListNode(select: SelectList, distinct = false): ASTNode {
  // `SELECT DISTINCT` (plan.md §25.4 B2) is a property of the whole list, so it is shown on the list's own node.
  const prefix = distinct ? 'DISTINCT · ' : '';
  if (select.kind === 'star') {
    return {
      id: 'select',
      kind: 'SelectList',
      label: distinct ? 'DISTINCT columns' : 'columns',
      detail: `${prefix}every column`,
      span: select.span,
      children: [{ id: 'select.star', kind: 'Star', label: '*', span: select.span }],
    };
  }
  return {
    id: 'select',
    kind: 'SelectList',
    label: distinct ? 'DISTINCT columns' : 'columns',
    detail: `${prefix}${select.items.length} named`,
    span: select.span,
    children: select.items.map((item, i) => selectItemNode(item, `select.col${i}`)),
  };
}

function groupByNode(groupBy: GroupByClause): ASTNode {
  return {
    id: 'groupBy',
    kind: 'GroupBy',
    label: 'GROUP BY',
    detail: groupBy.columns.map(columnKey).join(', '),
    span: groupBy.span,
    children: groupBy.columns.map((c, i) => ({
      id: `groupBy.col${i}`,
      kind: 'Column',
      label: columnKey(c),
      span: c.span,
    })),
  };
}

function fromNode(from: TableRef): ASTNode {
  // A subquery in FROM (plan.md §28.5 Q3): its own SELECT's tree, under the name the query reads it by.
  if (from.derived) {
    return {
      id: 'from',
      kind: 'From',
      label: 'FROM',
      detail: `a subquery, as ${from.name}`,
      span: from.span,
      children: [
        {
          id: 'from.sub',
          kind: 'Subquery',
          label: 'Subquery',
          detail: `as ${from.name}${from.derived.columnNames ? ` (${from.derived.columnNames.join(', ')})` : ''}`,
          span: from.span,
          children: [withIdPrefix(toDisplayTree(from.derived.select), 'from.sub')],
        },
      ],
    };
  }
  return {
    id: 'from',
    kind: 'From',
    label: 'FROM',
    detail: tableRefSql(from),
    span: from.span,
    children: [{ id: 'from.table', kind: 'Table', label: tableRefSql(from), span: from.span }],
  };
}

const MATERIALIZED_WORDS = { true: 'AS MATERIALIZED', false: 'AS NOT MATERIALIZED' } as const;

/** `WITH` (plan.md §28.5 Q3): each named query's tree, under its name. */
function withNode(ctes: readonly CommonTableExpression[]): ASTNode {
  return {
    id: 'with',
    kind: 'With',
    label: 'WITH',
    detail: ctes.map((c) => c.name).join(', '),
    span: { from: ctes[0]!.span.from, to: ctes.at(-1)!.span.to },
    children: ctes.map((c, i) => {
      const detail = [c.columnNames ? `(${c.columnNames.join(', ')})` : '', c.materialized === undefined ? '' : MATERIALIZED_WORDS[`${c.materialized}`]]
        .filter((x) => x !== '')
        .join(' ');
      return {
        id: `with.${String(i)}`,
        kind: 'Subquery',
        label: c.name,
        ...(detail ? { detail } : {}),
        span: c.span,
        children: [withIdPrefix(toDisplayTree(c.select), `with.${String(i)}`)],
      };
    }),
  };
}

function exprNode(expr: Expr, id: string): ASTNode {
  switch (expr.kind) {
    case 'column':
      return { id, kind: 'Column', label: expr.name, span: expr.span };
    case 'literal':
      return { id, kind: 'Literal', label: expr.raw, span: expr.span };
    case 'compare':
      return {
        id,
        kind: 'Compare',
        label: expr.op,
        span: expr.span,
        children: [exprNode(expr.left, `${id}.l`), exprNode(expr.right, `${id}.r`)],
      };
    case 'and':
      return {
        id,
        kind: 'And',
        label: 'AND',
        span: expr.span,
        children: [exprNode(expr.left, `${id}.l`), exprNode(expr.right, `${id}.r`)],
      };
    case 'or':
      return {
        id,
        kind: 'Or',
        label: 'OR',
        span: expr.span,
        children: [exprNode(expr.left, `${id}.l`), exprNode(expr.right, `${id}.r`)],
      };
    case 'not':
      return { id, kind: 'Not', label: 'NOT', span: expr.span, children: [exprNode(expr.operand, `${id}.o`)] };
    case 'isNull':
      return {
        id,
        kind: 'IsNull',
        label: expr.negated ? 'IS NOT NULL' : 'IS NULL',
        span: expr.span,
        children: [exprNode(expr.operand, `${id}.o`)],
      };
    case 'in':
      return expr.subquery
        ? {
            id,
            kind: 'In',
            label: expr.negated ? 'NOT IN' : 'IN',
            detail: `subquery — SELECT ${expr.subquery.column.name} FROM ${tableRefSql(expr.subquery.from)}`,
            span: expr.span,
            children: [exprNode(expr.operand, `${id}.o`)],
          }
        : {
            id,
            kind: 'In',
            label: expr.negated ? 'NOT IN' : 'IN',
            detail: `${expr.items.length} value${expr.items.length === 1 ? '' : 's'}`,
            span: expr.span,
            children: [
              exprNode(expr.operand, `${id}.o`),
              ...expr.items.map((item, i) => exprNode(item, `${id}.i${i}`)),
            ],
          };
    case 'aggregate':
      return { id, kind: 'Aggregate', label: aggregateKeyOf(expr.fn, expr.arg), span: expr.span };
    case 'arith':
      return {
        id,
        kind: 'Arith',
        label: expr.op,
        span: expr.span,
        children: [exprNode(expr.left, `${id}.l`), exprNode(expr.right, `${id}.r`)],
      };
    case 'concat':
      return { id, kind: 'Arith', label: '||', detail: 'join text', span: expr.span, children: [exprNode(expr.left, `${id}.l`), exprNode(expr.right, `${id}.r`)] };
    case 'call':
      return { id, kind: 'Function', label: expr.fn, span: expr.span, children: expr.args.map((a, i) => exprNode(a, `${id}.a${String(i)}`)) };
    case 'case':
      return {
        id,
        kind: 'Case',
        label: 'CASE',
        span: expr.span,
        children: [
          ...(expr.operand ? [exprNode(expr.operand, `${id}.o`)] : []),
          ...expr.branches.map((b, i): ASTNode => ({
            id: `${id}.w${String(i)}`,
            kind: 'When',
            label: 'WHEN',
            span: { from: b.when.span.from, to: b.then.span.to },
            children: [exprNode(b.when, `${id}.w${String(i)}.c`), exprNode(b.then, `${id}.w${String(i)}.t`)],
          })),
          ...(expr.otherwise ? [{ id: `${id}.e`, kind: 'Else', label: 'ELSE', span: expr.otherwise.span, children: [exprNode(expr.otherwise, `${id}.e.v`)] }] : []),
        ],
      };
    case 'neg':
      return { id, kind: 'Arith', label: '−', detail: 'negate', span: expr.span, children: [exprNode(expr.operand, `${id}.o`)] };
    case 'exists':
      return {
        id,
        kind: 'Exists',
        label: 'EXISTS',
        detail: `subquery — SELECT ${expr.subquery.select} FROM ${tableRefSql(expr.subquery.from)}${expr.subquery.where ? ' WHERE …' : ''}`,
        span: expr.span,
        children: [
          { id: `${id}.from`, kind: 'Table', label: tableRefSql(expr.subquery.from), span: expr.subquery.from.span },
          ...(expr.subquery.where ? [exprNode(expr.subquery.where, `${id}.w`)] : []),
        ],
      };
    case 'like':
      return {
        id,
        kind: 'Like',
        label: expr.negated ? 'NOT LIKE' : 'LIKE',
        span: expr.span,
        children: [exprNode(expr.operand, `${id}.o`), exprNode(expr.pattern, `${id}.p`)],
      };
    // A value worked out by a whole query of its own (plan.md §27.5 S6): that query's tree, under one node.
    case 'scalar':
      return {
        id,
        kind: 'Subquery',
        label: 'Subquery',
        detail: 'one value, run once before planning',
        span: expr.span,
        children: [withIdPrefix(toDisplayTree(expr.select), id)],
      };
  }
}

function whereNode(where: Expr): ASTNode {
  return {
    id: 'where',
    kind: 'Where',
    label: 'WHERE',
    span: where.span,
    children: [exprNode(where, 'where.expr')],
  };
}

function havingNode(having: Expr): ASTNode {
  return {
    id: 'having',
    kind: 'Having',
    label: 'HAVING',
    span: having.span,
    children: [exprNode(having, 'having.expr')],
  };
}

function orderByNode(orderBy: OrderByClause): ASTNode {
  return {
    id: 'orderBy',
    kind: 'OrderBy',
    label: 'ORDER BY',
    detail: sortKeysOf<OrderKey>(orderBy).map((k) => `${k.column} ${k.direction === 'asc' ? 'ASC' : 'DESC'}`).join(', '),
    span: orderBy.span,
    children: sortKeysOf<OrderKey>(orderBy).map((k, i) => {
      const at = i === 0 ? 'orderBy' : `orderBy.${String(i)}`;
      return k.aggregate ? exprNode(k.aggregate, `${at}.expr`) : { id: `${at}.col`, kind: 'Column', label: k.column, span: k.span };
    }),
  };
}

function limitNode(limit: LimitClause): ASTNode {
  return {
    id: 'limit',
    kind: 'Limit',
    label: 'LIMIT',
    detail: limit.offset === undefined ? String(limit.value) : `${String(limit.value)} OFFSET ${String(limit.offset)}`,
    span: limit.span,
  };
}

function lockNode(lock: LockingClause): ASTNode {
  return { id: 'lock', kind: 'Locking', label: `FOR ${lock.mode.toUpperCase()}`, span: lock.span };
}

function intoNode(into: TableRef): ASTNode {
  return {
    id: 'into',
    kind: 'Into',
    label: 'INTO',
    detail: into.name,
    span: into.span,
    children: [{ id: 'into.table', kind: 'Table', label: into.name, span: into.span }],
  };
}

function insertColumnsNode(columns: InsertColumnList): ASTNode {
  return {
    id: 'columns',
    kind: 'ColumnList',
    label: 'columns',
    detail: `${columns.names.length} named`,
    span: columns.span,
    children: columns.names.map((c, i) => ({
      id: `columns.col${i}`,
      kind: 'Column',
      label: c.name,
      span: c.span,
    })),
  };
}

const countOf = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? '' : 's'}`;

function valuesNode(ast: InsertStatement): ASTNode {
  const rows = insertRowsOf(ast);
  const row = (values: InsertValues, id: string, label: string): ASTNode => ({
    id,
    kind: 'Values',
    label,
    detail: countOf(values.items.length, 'value'),
    span: values.span,
    children: values.items.map((v, i) => exprNode(v, `${id}.v${i}`)),
  });
  if (rows.length === 1) return row(ast.values, 'values', 'VALUES');
  return {
    id: 'values',
    kind: 'Values',
    label: 'VALUES',
    detail: countOf(rows.length, 'row'),
    span: { from: ast.values.span.from, to: rows.at(-1)!.span.to },
    children: rows.map((values, i) => row(values, `values.r${i}`, `row ${i + 1}`)),
  };
}

function updateTableNode(table: TableRef): ASTNode {
  return { id: 'table', kind: 'Table', label: table.name, span: table.span };
}

function assignmentNode(a: UpdateAssignment, id: string): ASTNode {
  return {
    id,
    kind: 'Assignment',
    label: a.column,
    detail: `= ${exprToSql(a.value)}`,
    span: { from: a.columnSpan.from, to: a.value.span.to },
    // A literal is fully described by the detail; a computed value gets its own subtree.
    ...(a.value.kind === 'literal' ? {} : { children: [exprNode(a.value, `${id}.v`)] }),
  };
}

function setNode(set: UpdateStatement['set']): ASTNode {
  return {
    id: 'set',
    kind: 'Set',
    label: 'SET',
    detail: `${set.assignments.length} assignment${set.assignments.length === 1 ? '' : 's'}`,
    span: set.span,
    children: set.assignments.map((a, i) => assignmentNode(a, `set.a${i}`)),
  };
}

const ROOT_KIND = {
  SELECT: 'SelectStatement',
  DELETE: 'DeleteStatement',
  INSERT: 'InsertStatement',
  UPDATE: 'UpdateStatement',
  ANALYZE: 'AnalyzeStatement',
  'CREATE STATISTICS': 'CreateStatisticsStatement',
} as const;

function root(
  children: ASTNode[],
  span: Span,
  label: keyof typeof ROOT_KIND = 'SELECT',
): ASTNode {
  return { id: 'select-stmt', kind: ROOT_KIND[label], label, span, children };
}

/** The complete display tree for a parsed statement. */
export function toDisplayTree(ast: SelectStatement): ASTNode {
  const children = [...(ast.with ? [withNode(ast.with)] : []), selectListNode(ast.select, ast.distinct), fromNode(ast.from)];
  if (ast.where) children.push(whereNode(ast.where));
  if (ast.groupBy) children.push(groupByNode(ast.groupBy));
  if (ast.having) children.push(havingNode(ast.having));
  if (ast.orderBy) children.push(orderByNode(ast.orderBy));
  if (ast.limit) children.push(limitNode(ast.limit));
  if (ast.lock) children.push(lockNode(ast.lock));
  return root(children, ast.span);
}

function countNodes(node: ASTNode): number {
  return 1 + (node.children ?? []).reduce((n, c) => n + countNodes(c), 0);
}

/** `node` with every id under `prefix`, so several SELECTs' trees can sit in one tree without two nodes sharing an id. */
function withIdPrefix(node: ASTNode, prefix: string): ASTNode {
  return { ...node, id: `${prefix}.${node.id}`, ...(node.children ? { children: node.children.map((c) => withIdPrefix(c, prefix)) } : {}) };
}

/** A compound query's operators, as its root reads: `UNION`, `UNION ALL · EXCEPT`. */
function compoundLabel(ast: CompoundStatement): string {
  return [...new Set(ast.ops.map((o) => `${o.op.toUpperCase()}${o.all ? ' ALL' : ''}`))].join(' · ');
}

/** The root of a compound query's tree (plan.md §27.5 S3): each member's whole SELECT tree, then the result's own clauses. */
function compoundRoot(ast: CompoundStatement, children: ASTNode[]): ASTNode {
  return { id: 'compound', kind: 'CompoundStatement', label: compoundLabel(ast), detail: `${String(ast.members.length)} SELECTs`, span: ast.span, children };
}

/** The complete display tree for a compound query (plan.md §27.5 S3). */
export function compoundDisplayTree(ast: CompoundStatement): ASTNode {
  const children = ast.members.map((m, i) => withIdPrefix(toDisplayTree(m), `m${String(i)}`));
  if (ast.orderBy) children.push(orderByNode({ ...ast.orderBy }));
  if (ast.limit) children.push(limitNode(ast.limit));
  return compoundRoot(ast, children);
}

/**
 * The parse stage for a compound query (plan.md §27.5 S3): one step per SELECT, each read whole, then the result's
 * `ORDER BY` and `LIMIT` — the tree growing under one root that names the operators.
 */
export function emitCompoundParseEvents(emit: Emit, ast: CompoundStatement): void {
  const children: ASTNode[] = [];
  ast.members.forEach((member, i) => {
    children.push(withIdPrefix(toDisplayTree(member), `m${String(i)}`));
    const op = i === 0 ? null : ast.ops[i - 1]!;
    emit(
      i === 0
        ? `Read the first SELECT, whole: it reads \`${member.from.name}\`, and its columns name the result's. ${/^[AEIOU]/.test(compoundLabel(ast)) ? 'An' : 'A'} ${compoundLabel(ast)} combines it with ${String(ast.members.length - 1)} more.`
        : `Read ${op!.op.toUpperCase()}${op!.all ? ' ALL' : ''}, then SELECT ${String(i + 1)}: it reads \`${member.from.name}\`, and its columns are matched to the first SELECT's by position, not by name.`,
      { stage: 'parse', ast: compoundRoot(ast, [...children]), span: member.span },
    );
  });
  if (ast.orderBy) {
    children.push(orderByNode({ ...ast.orderBy }));
    emit(`Read the ORDER BY clause: it sorts the combined result by ${ast.orderBy.thenBy ? sortKeysText(ast.orderBy) : `\`${ast.orderBy.column}\`, ${ast.orderBy.direction === 'asc' ? 'ascending' : 'descending'}`} — once, after the SELECTs are combined.`, {
      stage: 'parse',
      ast: compoundRoot(ast, [...children]),
      span: ast.orderBy.span,
    });
  }
  if (ast.limit) {
    children.push(limitNode(ast.limit));
    emit(
      `Read the LIMIT clause: cap the combined result at ${String(ast.limit.value)}${ast.limit.offset === undefined ? '' : `, after skipping ${String(ast.limit.offset)}`}.`,
      { stage: 'parse', ast: compoundRoot(ast, [...children]), span: ast.limit.span },
    );
  }
  const tree = compoundRoot(ast, children);
  emit(`Parsing is done: ${String(countNodes(tree))} AST nodes over ${String(ast.members.length)} SELECTs, and no data touched.`, {
    stage: 'parse',
    ast: tree,
    span: ast.span,
  });
}

/** Emit the parse stage one clause at a time, so it can be stepped through. */
export function emitParseEvents(emit: Emit, ast: SelectStatement): void {
  const children: ASTNode[] = [];

  if (ast.with) {
    children.push(withNode(ast.with));
    const names = ast.with.map((c) => `\`${c.name}\``).join(', ');
    emit(
      `Read the WITH clause: ${ast.with.length === 1 ? `a named query, ${names}` : `${String(ast.with.length)} named queries, ${names}`} — each a SELECT the query below can read as a table, and each may read the ones before it.`,
      { stage: 'parse', ast: root([...children], ast.span), span: children[0]!.span! },
    );
  }

  const selectList = selectListNode(ast.select, ast.distinct);
  children.push(selectList);
  emit(
    ast.select.kind === 'star'
      ? `Read the SELECT list: ${ast.distinct ? 'DISTINCT ' : ''}\`*\`, meaning every column of the table${ast.distinct ? ' — and each whole row is returned only once' : ''}.`
      : `Read the SELECT list: ${ast.distinct ? 'DISTINCT ' : ''}${ast.select.items.map((item) => `\`${selectItemKey(item)}\``).join(', ')}${ast.distinct ? ' — each distinct combination is returned only once' : ''}.`,
    { stage: 'parse', ast: root([...children], ast.span), span: ast.select.span },
  );

  children.push(fromNode(ast.from));
  emit(ast.from.derived ? `Read the FROM clause: the query reads a subquery, under the name \`${ast.from.name}\`.` : `Read the FROM clause: the query reads the \`${ast.from.name}\` table.`, {
    stage: 'parse',
    ast: root([...children], ast.span),
    span: ast.from.span,
  });

  if (ast.where) {
    children.push(whereNode(ast.where));
    emit(
      'Read the WHERE clause and build the predicate tree. Nothing has been executed yet — this is still only structure.',
      { stage: 'parse', ast: root([...children], ast.span), span: ast.where.span },
    );
  }

  if (ast.groupBy) {
    children.push(groupByNode(ast.groupBy));
    emit(
      `Read the GROUP BY clause: rows are grouped by ${ast.groupBy.columns
        .map((c) => `\`${columnKey(c)}\``)
        .join(', ')}. Nothing has been computed yet — this is still only structure.`,
      { stage: 'parse', ast: root([...children], ast.span), span: ast.groupBy.span },
    );
  }

  if (ast.having) {
    children.push(havingNode(ast.having));
    emit(
      'Read the HAVING clause: a predicate over the *groups* — unlike WHERE it may test aggregates, because it runs after they are computed. Nothing has been computed yet — this is still only structure.',
      { stage: 'parse', ast: root([...children], ast.span), span: ast.having.span },
    );
  }

  if (ast.orderBy) {
    children.push(orderByNode(ast.orderBy));
    emit(
      `Read the ORDER BY clause: sort by ${
        ast.orderBy.thenBy
          ? `${sortKeysText(ast.orderBy)}. Each later key only breaks the ties the keys before it leave`
          : `\`${ast.orderBy.column}\`, ${ast.orderBy.direction === 'asc' ? 'ascending' : 'descending'}`
      }.`,
      { stage: 'parse', ast: root([...children], ast.span), span: ast.orderBy.span },
    );
  }

  if (ast.limit) {
    children.push(limitNode(ast.limit));
    emit(
      ast.limit.offset === undefined
        ? `Read the LIMIT clause: cap the result at ${ast.limit.value}.`
        : `Read the LIMIT clause: skip the first ${ast.limit.offset} rows, then cap the result at ${ast.limit.value}.`,
      { stage: 'parse', ast: root([...children], ast.span), span: ast.limit.span },
    );
  }

  if (ast.lock) {
    children.push(lockNode(ast.lock));
    emit(
      `Read FOR ${ast.lock.mode.toUpperCase()}: a locking read, which takes ${ast.lock.mode === 'update' ? 'an exclusive' : 'a shared'} lock on each row it reads. With no other session running there is no one to lock out, so here it reads as a plain SELECT.`,
      { stage: 'parse', ast: root([...children], ast.span), span: ast.lock.span },
    );
  }

  const tree = root([...children], ast.span);
  emit(
    `Parsing is done: ${countNodes(tree)} AST nodes and no data touched. The planner turns this shape into a plan next.`,
    { stage: 'parse', ast: tree, span: ast.span },
  );
}

/** The complete display tree for a parsed `DELETE`. */
export function deleteDisplayTree(ast: DeleteStatement): ASTNode {
  const children = [fromNode(ast.from)];
  if (ast.where) children.push(whereNode(ast.where));
  return root(children, ast.span, 'DELETE');
}

/** Emit the parse stage for a `DELETE`, one clause at a time — mirrors `emitParseEvents`. */
export function emitDeleteParseEvents(emit: Emit, ast: DeleteStatement): void {
  const children: ASTNode[] = [fromNode(ast.from)];
  emit(`Read the FROM clause: DELETE removes rows from the \`${ast.from.name}\` table.`, {
    stage: 'parse',
    ast: root([...children], ast.span, 'DELETE'),
    span: ast.from.span,
  });

  if (ast.where) {
    children.push(whereNode(ast.where));
    emit(
      'Read the WHERE clause and build the predicate tree. Nothing has been removed yet — this is still only structure.',
      { stage: 'parse', ast: root([...children], ast.span, 'DELETE'), span: ast.where.span },
    );
  }

  const tree = root([...children], ast.span, 'DELETE');
  emit(
    `Parsing is done: ${countNodes(tree)} AST nodes and no data touched. The planner turns this shape into a plan next.`,
    { stage: 'parse', ast: tree, span: ast.span },
  );
}

/** The complete display tree for a parsed `INSERT`. */
export function insertDisplayTree(ast: InsertStatement): ASTNode {
  const children = [intoNode(ast.into)];
  if (ast.columns) children.push(insertColumnsNode(ast.columns));
  children.push(valuesNode(ast));
  return root(children, ast.span, 'INSERT');
}

/** Emit the parse stage for an `INSERT`, one clause at a time — mirrors `emitParseEvents`. */
export function emitInsertParseEvents(emit: Emit, ast: InsertStatement): void {
  const rows = insertRowsOf(ast);
  const children: ASTNode[] = [intoNode(ast.into)];
  emit(`Read the INTO clause: INSERT adds ${rows.length === 1 ? 'a row' : `${String(rows.length)} rows`} to the \`${ast.into.name}\` table.`, {
    stage: 'parse',
    ast: root([...children], ast.span, 'INSERT'),
    span: ast.into.span,
  });

  if (ast.columns) {
    children.push(insertColumnsNode(ast.columns));
    emit(
      `Read the column list: ${ast.columns.names.map((c) => `\`${c.name}\``).join(', ')}.`,
      { stage: 'parse', ast: root([...children], ast.span, 'INSERT'), span: ast.columns.span },
    );
  }

  const values = valuesNode(ast);
  children.push(values);
  emit(
    `Read the VALUES list: ${rows.length === 1 ? '' : `${String(rows.length)} rows of `}${countOf(ast.values.items.length, 'value')}. Nothing has been written yet — this is still only structure.`,
    { stage: 'parse', ast: root([...children], ast.span, 'INSERT'), span: values.span! },
  );

  const tree = root([...children], ast.span, 'INSERT');
  emit(
    `Parsing is done: ${countNodes(tree)} AST nodes and no data touched. There is nothing to plan or optimize — an INSERT with only literal values goes straight to execution.`,
    { stage: 'parse', ast: tree, span: ast.span },
  );
}

/** The complete display tree for a parsed `UPDATE`. */
export function updateDisplayTree(ast: UpdateStatement): ASTNode {
  const children = [updateTableNode(ast.table), setNode(ast.set)];
  if (ast.where) children.push(whereNode(ast.where));
  return root(children, ast.span, 'UPDATE');
}

/** Emit the parse stage for an `UPDATE`, one clause at a time — mirrors `emitParseEvents`. */
export function emitUpdateParseEvents(emit: Emit, ast: UpdateStatement): void {
  const children: ASTNode[] = [updateTableNode(ast.table)];
  emit(`Read the table name: UPDATE modifies rows in \`${ast.table.name}\`.`, {
    stage: 'parse',
    ast: root([...children], ast.span, 'UPDATE'),
    span: ast.table.span,
  });

  children.push(setNode(ast.set));
  emit(
    `Read the SET clause: ${ast.set.assignments.map((a) => `\`${a.column}\` = ${exprToSql(a.value)}`).join(', ')}. Nothing has been written yet — this is still only structure.`,
    { stage: 'parse', ast: root([...children], ast.span, 'UPDATE'), span: ast.set.span },
  );

  if (ast.where) {
    children.push(whereNode(ast.where));
    emit(
      'Read the WHERE clause and build the predicate tree. Nothing has been modified yet — this is still only structure.',
      { stage: 'parse', ast: root([...children], ast.span, 'UPDATE'), span: ast.where.span },
    );
  }

  const tree = root([...children], ast.span, 'UPDATE');
  emit(
    `Parsing is done: ${countNodes(tree)} AST nodes and no data touched. The planner turns the WHERE clause into a plan next — the SET clause has nothing to plan, it only takes effect once a row is found.`,
    { stage: 'parse', ast: tree, span: ast.span },
  );
}

/** The display tree for `CREATE STATISTICS` (plan.md §28.5 Q1): its name and kinds, its two columns, its table. */
export function createStatisticsDisplayTree(ast: CreateStatisticsStatement): ASTNode {
  const statistics: ASTNode = { id: 'statistics', kind: 'Statistics', label: ast.name, detail: ast.kinds.join(', '), span: ast.span };
  const columns: ASTNode = {
    id: 'columns',
    kind: 'Columns',
    label: 'ON',
    detail: ast.columns.map((c) => c.name).join(', '),
    span: { from: ast.columns[0].span.from, to: ast.columns[1].span.to },
    children: ast.columns.map((c, i) => ({ id: `columns.c${String(i)}`, kind: 'Column', label: c.name, span: c.span })),
  };
  return root([statistics, columns, updateTableNode(ast.table)], ast.span, 'CREATE STATISTICS');
}

/** The parse stage for `CREATE STATISTICS`: one step for the columns, one for the whole. Nothing to plan follows. */
export function emitCreateStatisticsParseEvents(emit: Emit, ast: CreateStatisticsStatement): void {
  const tree = createStatisticsDisplayTree(ast);
  emit(
    `Read the columns: \`${ast.name}\` is about \`${ast.columns[0].name}\` and \`${ast.columns[1].name}\` of \`${ast.table.name}\` together — ${ast.kinds.join(' and ')}.`,
    { stage: 'parse', ast: tree, span: { from: ast.columns[0].span.from, to: ast.table.span.to } },
  );
  emit(
    `Parsing is done: ${String(countNodes(tree))} AST nodes and no data touched. CREATE STATISTICS defines what to learn about the two columns; there is nothing to plan.`,
    { stage: 'parse', ast: tree, span: ast.span },
  );
}

/** The complete display tree for a parsed `ANALYZE`. */
export function analyzeDisplayTree(ast: AnalyzeStatement): ASTNode {
  return root([updateTableNode(ast.table)], ast.span, 'ANALYZE');
}

/** Emit the parse stage for an `ANALYZE` — one clause, so one step: mirrors `emitParseEvents`'s shape all the same. */
export function emitAnalyzeParseEvents(emit: Emit, ast: AnalyzeStatement): void {
  const tree = root([updateTableNode(ast.table)], ast.span, 'ANALYZE');
  emit(`Read the table name: ANALYZE scans \`${ast.table.name}\` to build its statistics.`, {
    stage: 'parse',
    ast: tree,
    span: ast.table.span,
  });
  emit(
    `Parsing is done: ${countNodes(tree)} AST node${countNodes(tree) === 1 ? '' : 's'} and no data touched. There is nothing to plan or optimize — ANALYZE goes straight to a real scan.`,
    { stage: 'parse', ast: tree, span: ast.span },
  );
}
