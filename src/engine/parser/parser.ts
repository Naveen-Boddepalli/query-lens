/**
 * Recursive-descent parser for the v0 SQL subset (plan.md §4):
 *
 *   statement     := explain | analyze | select | delete | insert | update
 *   explain       := EXPLAIN [ANALYZE] select
 *   analyze       := ANALYZE identifier [WITH number BUCKETS] [';'] EOF
 *   query         := select | compound
 *   select        := selectCore [ORDER BY orderKey (',' orderKey)*] [LIMIT number [OFFSET number]] [';'] EOF
 *   orderKey      := (qualifiedColumn | aggregateCall) [ASC|DESC]   -- a name the SELECT list gives with AS comes first
 *   selectCore    := SELECT [DISTINCT] selectList FROM identifier [join]* [WHERE expr]
 *                     [GROUP BY identifier (',' identifier)*] [HAVING expr]
 *   compound      := selectCore setOp+ [ORDER BY qualifiedColumn [ASC|DESC] (',' …)*]
 *                     [LIMIT number [OFFSET number]] [';'] EOF
 *   setOp         := (UNION [ALL] | INTERSECT | EXCEPT) selectCore
 *   join          := [INNER | LEFT [OUTER] | RIGHT [OUTER] | FULL [OUTER]] JOIN identifier ON expr   -- one part of it `a.x = b.y`
 *                  | CROSS JOIN identifier | ',' identifier
 *   delete        := DELETE FROM identifier [WHERE expr] [';'] EOF
 *   insert        := INSERT INTO identifier [columnList] VALUES valueList (',' valueList)* [';'] EOF
 *   update        := UPDATE identifier SET assignment (',' assignment)* [WHERE expr] [';'] EOF
 *   assignment    := identifier '=' expr
 *   columnList    := '(' identifier (',' identifier)* ')'
 *   valueList     := '(' value (',' value)* ')'
 *   value         := an expr built from literals only — number | string | NULL | TRUE | FALSE,
 *                    combined with arithmetic, `||` and functions, folded to one value at parse time
 *   selectList    := '*' | selectItem (',' selectItem)*
 *   selectItem    := (aggregateCall | expr) [AS identifier] | identifier '.' '*'
 *   aggregateCall := ('COUNT'|'SUM'|'AVG'|'MIN'|'MAX') '(' ('*' | qualifiedColumn) ')'
 *   expr          := orExpr
 *   orExpr        := andExpr (OR andExpr)*
 *   andExpr       := notExpr (AND notExpr)*
 *   notExpr       := NOT notExpr | predicate
 *   predicate     := operand ( compareOp operand
 *                            | [NOT] BETWEEN operand AND operand
 *                            | IS [NOT] NULL
 *                            | [NOT] IN '(' (operand (',' operand)* | inSubquery) ')'
 *                            | [NOT] LIKE operand )?
 *   inSubquery    := SELECT identifier FROM identifier [WHERE expr]
 *   compareOp     := '=' | '<>' | '!=' | '<' | '>' | '<=' | '>='
 *   operand       := additive
 *   additive      := multiplicative (('+' | '-') multiplicative)*
 *   multiplicative := concat (('*' | '/' | '%') concat)*
 *   concat        := unary ('||' unary)*         -- never beside arithmetic without parentheses
 *   unary         := '-' unary | primary
 *   primary       := qualifiedColumn | number | string | NULL | TRUE | FALSE | '(' expr ')'
 *                    | functionCall | caseExpr
 *                    | aggregateCall              -- only inside HAVING
 *                    | EXISTS '(' existsSubquery ')'   -- only in a SELECT's WHERE, as a part joined by AND
 *   functionCall  := function '(' expr (',' expr)* ')'     -- `SCALAR_FUNCTIONS`
 *   caseExpr      := CASE [operand] (WHEN expr THEN expr)+ [ELSE expr] END
 *   existsSubquery := SELECT ('*' | value | qualifiedColumn) FROM identifier [WHERE expr]
 *   qualifiedColumn := identifier ['.' identifier]
 *
 * With `GROUP BY`, each `ORDER BY` key is a grouped column or an aggregate (`parseOrderKey`): it is the groups that are
 * sorted (plan.md §26 Feature 1).
 *
 * `[join]` is a bare or `INNER JOIN` (an implicit inner join), or `LEFT [OUTER] JOIN` (plan.md §25.4 C3) —
 * `RIGHT`/`FULL`/`CROSS` stay out of scope. Zero or more may chain (plan.md §25.4 C3 slice b), left-deep: each
 * one's `ON` names the table it introduces plus *some* table the query already knows — `FROM`'s, or an earlier
 * `JOIN`'s — never a fresh third table on both sides, and never repeats a table name (no aliasing, so two same-named
 * tables could never be told apart). None of this combines with `GROUP BY`, `ORDER BY`, or an aggregate
 * `selectItem` — each rejected at parse time (`checkJoinValidity`). Once any `join` is present, a `qualifiedColumn`'s
 * `table` half may be left out only where one table has the column (`names.ts`, plan.md §30 E4): that takes the tables'
 * columns, so it is required when the caller passes no catalog.
 *
 * `inSubquery` (plan.md §25.4 C3 slice c, closing C3) is the one shape `IN` accepts besides a literal list —
 * always exactly one plain column, no `JOIN`/`GROUP BY`/`HAVING`/`ORDER BY`/`LIMIT`/`DISTINCT`/aggregate, and
 * always uncorrelated (its own `WHERE`, if any, can only name a column on its own `FROM` table — the same rule
 * that already applies to a bare non-`JOIN` query). `runQuery.ts`'s `resolveStatementSubqueries` runs it exactly once,
 * before the outer query is planned, replacing it with the literal-list shape everything downstream already knew.
 *
 * `existsSubquery` (plan.md §27.5 S1) may be *correlated*: its `WHERE` can name the outer query's tables as well as
 * its own, so — the same rule a `JOIN` follows — every column there carries its table name. `EXISTS` is a part of a
 * SELECT's `WHERE` joined by `AND` (or one under `NOT`), never under `OR` or inside another test: `resolveExists`
 * runs each as a semi-join or an anti-join, which keeps or drops whole rows (`checkExistsSubqueries`).
 *
 * A `compound` (plan.md §27.5 S3) joins SELECTs left to right. Its `ORDER BY` and `LIMIT` belong to the whole result
 * and name a column the first SELECT returns; no member may have its own. `INTERSECT` is never mixed with `UNION` or
 * `EXCEPT` — the standard binds it tighter and SQLite does not — and `INTERSECT ALL` / `EXCEPT ALL` are refused, since
 * SQLite, which checks QueryLens's answers, has neither.
 *
 * Hand-written rather than generated: the error messages are half the teaching
 * value, and they need to name the v0 scope explicitly.
 *
 * `parse` stays the SELECT-only entry point every existing caller (the
 * Playground, the standalone tools, the CLI) already expects. `parseStatement`
 * is the broader one `runQuery.ts` needs now that `DELETE`, `INSERT` and
 * `UPDATE` are real — the four share every helper below; nothing about
 * SELECT parsing changed.
 */

import type { QueryError, SqlValue } from '../types.ts';
import type {
  CommonTableExpression,
  AggregateArg,
  AggregateFn,
  AnalyzeStatement,
  CaseBranch,
  CreateStatisticsStatement,
  CompareOp,
  CompoundStatement,
  DeleteStatement,
  ExplainStatement,
  ExistsSubquery,
  Expr,
  GroupByClause,
  InSubquery,
  InsertStatement,
  InsertValues,
  JoinClause,
  LimitClause,
  LockingClause,
  OrderByClause,
  OrderKey,
  SelectItem,
  SelectList,
  SelectStatement,
  SetOperator,
  Span,
  Statement,
  TableRef,
  UpdateAssignment,
  UpdateStatement,
} from './ast.ts';
import { aggregateKeyOf, baseTableOf, columnKey, itemNamed, mapChildren, outerReferencesOf, selectItemKey, sourceKeyOf, walkExpr } from './ast.ts';
import { exprToSql, sqlString } from './print.ts';
import { arithmetic, negate } from '../value.ts';
import { callScalar, concat, isScalarFn, SCALAR_FUNCTIONS } from '../functions.ts';
import type { ScalarFn } from '../functions.ts';
import { syntaxHint } from './hints.ts';
import { expandStars, outputColumns, resolverFor } from './names.ts';
import type { Catalog, NameSource, Resolver, TableStar, WrittenSelectList } from './names.ts';
import { ParseError } from './parseError.ts';
import { TokenizeError, tokenize } from './tokenizer.ts';
import type { Token } from './tokenizer.ts';

/** Keywords that tokenise cleanly but land outside the v0 subset. */
const OUT_OF_SCOPE: Record<string, string> = {
  USING: 'USING is not in the v0 subset — write the equality out: JOIN t ON a.x = t.y.',
  DISTINCT: 'DISTINCT applies to the whole SELECT list — write `SELECT DISTINCT a, b …` — or to an aggregate\'s argument, as in `COUNT(DISTINCT x)`.',
  CREATE: 'The one CREATE QueryLens runs is CREATE STATISTICS name ON a, b FROM t. Edit the seed data to change a table.',
  DROP: 'QueryLens only runs SELECT, DELETE, INSERT and UPDATE. Edit the seed data to change the table.',
};

const describe = (t: Token): string =>
  t.type === 'eof' ? 'the end of the query' : `\`${t.value}\``;

/* -------------------------------------------------------------------------- */
/* Shared cursor + grammar pieces — every statement form parses through these */
/* -------------------------------------------------------------------------- */

interface Cursor {
  /**
   * True only while a HAVING predicate is being parsed (plan.md §25.4 B2): an aggregate call is a value
   * there — the group's `COUNT(*)` — and an error anywhere else, where it would have no group to read.
   */
  allowAggregates: boolean;
  /**
   * True only while a SELECT's own `WHERE` is being parsed (plan.md §27.5 S1): the one place `EXISTS` can run, as a
   * semi-join under the rows that clause filters.
   */
  allowExists: boolean;
  /** True while an `EXISTS` subquery's `WHERE` is being parsed: no subquery may sit inside it. */
  inSubquery: boolean;
  /**
   * True from the start of a scalar subquery's body until its SELECT takes it (plan.md §28.5 Q4): that SELECT's `WHERE`
   * may name a table of the query around it — a correlated subquery — which the enclosing query checks once its own
   * `FROM` is known.
   */
  correlating: boolean;
  /** Inside an expression of a SELECT list, for what to say about an aggregate there. */
  inSelectItem: boolean;
  /** The tables a plain column name in a join is looked up in, and `t.*` read from (plan.md §30 E4). */
  names: NameSource & { ctes: Map<string, readonly string[] | undefined> };
  /** The text being parsed — a scalar subquery keeps its own slice of it (plan.md §27.5 S6). */
  sql: string;
  peek: () => Token;
  /** `n` tokens past the current one (`peekAt(0)` is `peek()`); the EOF token once past the end. */
  peekAt: (n: number) => Token;
  next: () => Token;
  atEnd: () => boolean;
  guardScope: (token: Token) => void;
  expectKeyword: (word: string, what: string) => Token;
  expectIdentifier: (what: string) => Token;
}

function makeCursor(tokens: Token[], sql: string, catalog?: Catalog): Cursor {
  let pos = 0;
  const peek = (): Token => tokens[pos]!;
  const peekAt = (n: number): Token => tokens[Math.min(pos + n, tokens.length - 1)]!;
  const next = (): Token => tokens[pos++]!;
  const atEnd = (): boolean => peek().type === 'eof';

  function guardScope(token: Token): void {
    if (token.type === 'dot') {
      throw new ParseError(
        'Unexpected `.` here.',
        token,
        'A qualified name is `table.column` — exactly one dot, right after the table name.',
      );
    }
    const reason = token.type === 'keyword' ? OUT_OF_SCOPE[token.upper] : undefined;
    if (reason) {
      throw new ParseError(`\`${token.value.toUpperCase()}\` is not supported yet.`, token, reason);
    }
  }

  function expectKeyword(word: string, what: string): Token {
    const token = peek();
    if (token.type === 'keyword' && token.upper === word) return next();
    guardScope(token);
    throw new ParseError(`Expected \`${word}\` ${what}, found ${describe(token)}.`, token);
  }

  function expectIdentifier(what: string): Token {
    const token = peek();
    if (token.type === 'identifier') return next();
    guardScope(token);
    throw new ParseError(`Expected ${what}, found ${describe(token)}.`, token);
  }

  return { allowAggregates: false, allowExists: false, inSubquery: false, correlating: false, inSelectItem: false, names: { catalog, ctes: new Map() }, sql, peek, peekAt, next, atEnd, guardScope, expectKeyword, expectIdentifier };
}

/** The v0 aggregate functions. Not tokenizer keywords — they parse as identifiers, recognised by name here. */
export const AGGREGATE_FNS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);

/**
 * `identifier ['.' identifier]` — `first` is the identifier token already
 * consumed by the caller; this only looks for an optional `.column` after it.
 * Shared by every place a column reference can appear: a `selectItem`, an
 * `operand`, and an aggregate's argument.
 */
function parseQualifiedColumnTail(
  c: Cursor,
  first: Token,
): { name: string; table?: string; from: number; to: number } {
  if (c.peek().type !== 'dot') {
    return { name: first.value, from: first.from, to: first.to };
  }
  c.next(); // '.'
  const col = c.expectIdentifier('a column name after the table qualifier');
  return { table: first.value, name: col.value, from: first.from, to: col.to };
}

/**
 * One SELECT item: an aggregate call — `COUNT(*)`, `SUM(age)` — or any
 * expression: a plain column, `price * qty`, `age > 30`. An expression may be
 * named with `AS`; a bare column with no alias stays a plain `column` item.
 */
function parseSelectItem(c: Cursor): SelectItem {
  const token = c.peek();
  const upper = token.value.toUpperCase();

  if (token.type === 'identifier' && AGGREGATE_FNS.has(upper) && c.peekAt(1).type === 'lparen') {
    c.next(); // the function name
    c.next(); // '('
    return parseAggregateCall(c, token, upper);
  }

  c.inSelectItem = true;
  const expr = parseExpr(c, true);
  c.inSelectItem = false;
  const name = parseItemName(c);
  const alias = name?.value;

  if (expr.kind === 'column' && alias === undefined) {
    return {
      kind: 'column',
      name: expr.name,
      ...(expr.table === undefined ? {} : { table: expr.table }),
      span: expr.span,
    };
  }
  return { kind: 'expression', expr, ...(alias === undefined ? {} : { alias }), span: { from: expr.span.from, to: name?.to ?? expr.span.to } };
}

/** `AS name` after a SELECT item, if present. */
function parseItemName(c: Cursor): Token | undefined {
  if (!isKeyword(c.peek(), 'AS')) return undefined;
  c.next();
  return c.expectIdentifier('a name for the column after AS');
}

/** The argument and closing parenthesis of an aggregate call, after `FN(` has been consumed. */
function parseAggregateArgs(c: Cursor, upper: string): { arg: AggregateArg; close: Token } {
  const argToken = c.peek();
  let arg: AggregateArg;
  if (argToken.type === 'star') {
    c.next();
    if (upper !== 'COUNT') {
      throw new ParseError(
        `\`${upper}(*)\` is not supported — \`*\` only works with COUNT.`,
        argToken,
        `Give ${upper} a column to aggregate, e.g. ${upper}(age).`,
      );
    }
    arg = { kind: 'star', span: { from: argToken.from, to: argToken.to } };
  } else {
    // `COUNT(DISTINCT x)` (plan.md §27.5 S5): each distinct non-NULL value once.
    const distinct = isKeyword(argToken, 'DISTINCT') ? c.next() : undefined;
    if (distinct && c.peek().type === 'star') {
      throw new ParseError(
        `\`${upper}(DISTINCT *)\` is not valid SQL.`,
        c.peek(),
        `DISTINCT needs a column whose distinct values to read — \`${upper}(DISTINCT col)\`. To count distinct rows, write \`SELECT DISTINCT …\`.`,
      );
    }
    const colToken = c.expectIdentifier(distinct ? 'a column name after DISTINCT' : `a column name, or \`*\` for COUNT`);
    const ref = parseQualifiedColumnTail(c, colToken);
    arg = {
      kind: 'column',
      name: ref.name,
      ...(ref.table === undefined ? {} : { table: ref.table }),
      ...(distinct ? { distinct: true } : {}),
      span: { from: ref.from, to: ref.to },
    };
  }

  const close = c.peek();
  if (close.type !== 'rparen') {
    c.guardScope(close);
    throw new ParseError(`Expected \`)\` after the aggregate's argument, found ${describe(close)}.`, close);
  }
  c.next();
  return { arg, close };
}

/** The part of an aggregate SELECT item after `FN(`. */
function parseAggregateCall(c: Cursor, token: Token, upper: string): SelectItem {
  const { arg, close } = parseAggregateArgs(c, upper);

  const after = c.peek();
  if ((after.type === 'operator' && ['+', '-', '/', '%'].includes(after.value)) || after.type === 'star') {
    throw new ParseError(
      'Arithmetic on an aggregate is not supported yet.',
      after,
      `Compute \`${upper}(...)\` on its own; do the arithmetic on plain columns.`,
    );
  }
  const name = parseItemName(c);
  return {
    kind: 'aggregate',
    fn: upper as AggregateFn,
    arg,
    ...(name ? { alias: name.value } : {}),
    span: { from: token.from, to: name?.to ?? close.to },
  };
}

function parseSelectList(c: Cursor): WrittenSelectList {
  const first = c.peek();

  if (first.type === 'star') {
    c.next();
    return { kind: 'star', span: { from: first.from, to: first.to } };
  }

  const items: (SelectItem | TableStar)[] = [];
  for (;;) {
    items.push(parseTableStar(c) ?? parseSelectItem(c));
    if (c.peek().type !== 'comma') break;
    c.next();
  }
  checkSelectedOnce(items);
  const last = items[items.length - 1]!;
  return { kind: 'columns', items, span: { from: first.from, to: last.span.to } };
}

/** `t.*` (plan.md §30 E4): every column of one of the query's tables. */
function parseTableStar(c: Cursor): TableStar | undefined {
  const table = c.peek();
  if (table.type !== 'identifier' || c.peekAt(1).type !== 'dot' || c.peekAt(2).type !== 'star') return undefined;
  c.next();
  c.next();
  const star = c.next();
  return { kind: 'tableStar', table: table.value, span: { from: table.from, to: star.to } };
}

/**
 * A result row is keyed by column name, so a second column of one name would overwrite the first — silently dropping a
 * column (and, under UNION, comparing the wrong ones; the SQLite oracle found it, plan.md §27.5 S3). Checked as the list
 * is read, and again once names are resolved: `name, authors.name` may be one column written twice.
 */
function checkSelectedOnce(items: readonly (SelectItem | TableStar)[], written: readonly (SelectItem | TableStar)[] = []): void {
  const names = new Set<string>();
  for (const item of items) {
    if (item.kind === 'tableStar') continue;
    const key = selectItemKey(item);
    if (names.has(key)) {
      const star = written.find((w): w is TableStar => w.kind === 'tableStar' && (w.table === (item.kind === 'column' ? item.table : undefined) || w.span === item.span));
      throw new ParseError(
        `\`${key}\` is selected twice.`,
        item.span,
        star
          ? `\`${star.table}.*\` already has it: leave one of them out.`
          : `Each column of the result needs its own name here — QueryLens keys a row by column name, so a second \`${key}\` would overwrite the first. Give one an alias: \`… AS ${key.replace(/[^A-Za-z0-9_]/g, '_')}_2\`.`,
      );
    }
    names.add(key);
  }
}

/** `GROUP BY col [, col ...]`, if present. */
function parseGroupBy(c: Cursor): GroupByClause | undefined {
  if (!(c.peek().type === 'keyword' && c.peek().upper === 'GROUP')) return undefined;
  const groupToken = c.next();
  c.expectKeyword('BY', 'after GROUP');

  const columns: GroupByClause['columns'] = [];
  for (;;) {
    const token = c.expectIdentifier('a column name to group by');
    const ref = parseQualifiedColumnTail(c, token);
    columns.push({ name: ref.name, ...(ref.table === undefined ? {} : { table: ref.table }), span: { from: ref.from, to: ref.to } });
    if (c.peek().type !== 'comma') break;
    c.next();
  }
  const last = columns[columns.length - 1]!;
  return { columns, span: { from: groupToken.from, to: last.span.to } };
}

/**
 * Standard SQL's rule: a plain column in the SELECT list must be one the
 * query groups by, or wrapped in an aggregate — otherwise which of the many
 * rows in a group would it come from is not defined. Applies whether or not
 * `GROUP BY` is written at all: `SELECT dept, COUNT(*) FROM t` is invalid for
 * the same reason `SELECT dept, COUNT(*) FROM t GROUP BY status` is.
 */
function checkGroupingValidity(select: SelectList, groupBy: GroupByClause | undefined): void {
  if (select.kind === 'star') {
    if (groupBy) {
      throw new ParseError(
        '`SELECT *` cannot be combined with GROUP BY.',
        groupBy.span,
        'Name the columns you want — each one either grouped or wrapped in an aggregate.',
      );
    }
    return;
  }

  const hasAggregate = select.items.some((item) => item.kind === 'aggregate');
  if (!hasAggregate && !groupBy) return;

  // A grouped column may be renamed; that computes nothing.
  const computed = select.items.find((item) => item.kind === 'expression' && item.expr.kind !== 'column');
  if (computed) {
    throw new ParseError(
      `\`${selectItemKey(computed)}\` is a computed column, which cannot be combined with GROUP BY or an aggregate yet.`,
      computed.span,
      'Aggregate plain columns, or compute the expression in a query without GROUP BY.',
    );
  }

  const groupNames = new Set(groupBy?.columns.map(columnKey) ?? []);
  const ungrouped = select.items.find((item) => item.kind !== 'aggregate' && !groupNames.has(sourceKeyOf(item)!));
  if (ungrouped) {
    throw new ParseError(
      `\`${sourceKeyOf(ungrouped)!}\` is not aggregated${
        groupBy ? ' and is not in the GROUP BY list' : ''
      }.`,
      ungrouped.span,
      groupBy
        ? 'Every plain column in the SELECT list must be one you GROUP BY, or wrapped in an aggregate like COUNT(...).'
        : 'Mixing a plain column with an aggregate needs a GROUP BY — add one, or wrap the column in an aggregate too.',
    );
  }
}

/**
 * A HAVING predicate filters *groups*, so what it may mention is what a group
 * has: the grouped columns and aggregates. A plain column that is neither is as
 * undefined here as it is in the SELECT list — which of a group's many rows
 * would it come from? And HAVING only means something where there are groups:
 * with `GROUP BY`, or an aggregate that collapses the table into one.
 */
function checkHavingValidity(
  having: Expr,
  select: SelectList,
  groupBy: GroupByClause | undefined,
  havingToken: Token,
): void {
  let hasAggregate = select.kind === 'columns' && select.items.some((item) => item.kind === 'aggregate');
  const columns: Extract<Expr, { kind: 'column' }>[] = [];
  walkExpr(having, (e) => {
    if (e.kind === 'aggregate') hasAggregate = true;
    if (e.kind === 'column') columns.push(e);
  });

  if (!groupBy && !hasAggregate) {
    throw new ParseError(
      'HAVING needs GROUP BY or an aggregate.',
      havingToken,
      'HAVING filters groups. To filter individual rows, use WHERE.',
    );
  }

  // With no GROUP BY, HAVING alone makes the whole table one group — so, as with an aggregate in the SELECT list,
  // nothing else in the list has one value per group. (`checkGroupingValidity` ran before HAVING was read, and only
  // saw the SELECT list's own aggregates.)
  if (!groupBy) {
    const plain = select.kind === 'star' ? select : select.items.find((item) => item.kind !== 'aggregate');
    if (plain) {
      throw new ParseError(
        plain.kind === 'star' ? '`SELECT *` cannot be combined with HAVING.' : `\`${selectItemKey(plain)}\` is not aggregated.`,
        plain.span,
        'HAVING with no GROUP BY makes the whole table one group, so the SELECT list can only hold aggregates — group by the column, or aggregate it.',
      );
    }
  }

  const groupNames = new Set(groupBy?.columns.map(columnKey) ?? []);
  const ungrouped = columns.find((col) => !groupNames.has(columnKey(col)));
  if (ungrouped) {
    const named = ungrouped.table === undefined ? itemNamed(select, ungrouped.name) : undefined;
    if (named) {
      throw new ParseError(
        `HAVING cannot read \`${ungrouped.name}\`, a name the SELECT list gives.`,
        ungrouped.span,
        `HAVING runs before the SELECT list names anything. Write \`${sourceKeyOf(named) ?? ungrouped.name}\` again there.`,
      );
    }
    throw new ParseError(
      `\`${columnKey(ungrouped)}\` is not aggregated and is not in the GROUP BY list.`,
      ungrouped.span,
      groupBy
        ? 'A HAVING predicate may test grouped columns and aggregates like COUNT(*) — not a plain column.'
        : 'Without a GROUP BY the whole table is one group, so HAVING can only test aggregates.',
    );
  }
}

/**
 * The keys after `ORDER BY`, separated by commas, each with its own `ASC` or `DESC`. `parseKey` reads one key and checks
 * it against the query. The clause's span takes in its keyword, as LIMIT's does; each later key's is its own.
 */
function parseOrderKeys(c: Cursor, orderToken: Token, parseKey: () => Omit<OrderKey, 'direction'>): OrderByClause {
  const keys: OrderKey[] = [];
  do {
    if (keys.length > 0) c.next(); // ','
    const key = parseKey();
    const dir = isKeyword(c.peek(), 'ASC', 'DESC') ? c.next() : undefined;
    keys.push({ ...key, direction: dir?.upper === 'DESC' ? 'desc' : 'asc', span: { from: key.span.from, to: dir?.to ?? key.span.to } });
  } while (c.peek().type === 'comma');
  const [first, ...thenBy] = keys as [OrderKey, ...OrderKey[]];
  return { ...first, span: { from: orderToken.from, to: keys.at(-1)!.span.to }, ...(thenBy.length > 0 ? { thenBy } : {}) };
}

/**
 * The key after `ORDER BY`: a column, or — in a query that groups — an aggregate call (plan.md §26 Feature 1,
 * slice a). Grouping turns the rows into groups before the Sort sees them, so there it may only name what a group
 * has one value of: a grouped column, or an aggregate (selected or not; the aggregate computes it either way).
 * Without grouping an aggregate has no group to be computed over, and is refused. In a query with a `JOIN` (slice
 * b) the column is qualified like every other — a joined row is keyed `table.column`, which is what `column` is.
 */
function parseOrderKey(
  c: Cursor,
  select: SelectList,
  groupBy: GroupByClause | undefined,
  having: Expr | undefined,
  joins: JoinClause[],
  from: TableRef,
  names: Resolver,
): Omit<OrderKey, 'direction'> {
  const token = c.peek();
  // A name the SELECT list gives with AS comes first, before a stored column of that name (plan.md §30 E2).
  if (token.type === 'identifier' && !['dot', 'lparen'].includes(c.peekAt(1).type) && itemNamed(select, token.value)) {
    c.next();
    return { column: token.value, output: true, span: { from: token.from, to: token.to } };
  }
  const grouping =
    groupBy !== undefined ||
    having !== undefined ||
    (select.kind === 'columns' && select.items.some((item) => item.kind === 'aggregate'));

  if (token.type === 'identifier' && AGGREGATE_FNS.has(token.value.toUpperCase()) && c.peekAt(1).type === 'lparen') {
    c.next();
    c.next(); // '('
    const upper = token.value.toUpperCase();
    const { arg: read, close } = parseAggregateArgs(c, upper);
    const span = { from: token.from, to: close.to };
    if (!grouping) {
      throw new ParseError(
        `ORDER BY \`${upper}(…)\` needs a GROUP BY or an aggregate in the SELECT list.`,
        span,
        'An aggregate is computed per group. Group the rows first — or sort by a plain column.',
      );
    }
    const arg = read.kind === 'column' ? names.ref(read) : read;
    if (arg.kind === 'column') checkColumnQualifier(arg, joins, from);
    // The query's one table named, as `unqualifyOwn` drops it everywhere else (plan.md §27.5 S7).
    const own = joins.length === 0 && arg.kind === 'column' && arg.table === from.name ? withoutTable(arg) : arg;
    const aggregate = { kind: 'aggregate' as const, fn: upper as AggregateFn, arg: own, span };
    return { column: aggregateKeyOf(aggregate.fn, own), aggregate, span };
  }

  const first = c.expectIdentifier('a column name to sort by');
  const tail = parseQualifiedColumnTail(c, first);
  const span = { from: tail.from, to: tail.to };
  // A plain name in a join is first a column the list selects — PostgreSQL's rule, so `SELECT posts.id … ORDER BY id` is
  // clear though two tables have an `id` — and then whichever table has it (plan.md §30 E4).
  const selected =
    joins.length > 0 && tail.table === undefined && select.kind === 'columns'
      ? select.items.filter((item) => item.kind === 'column' && item.name === tail.name)
      : [];
  const [only] = selected;
  const table = tail.table ?? (selected.length === 1 && only?.kind === 'column' ? only.table : undefined);
  const written = names.ref({ name: tail.name, ...(table === undefined ? {} : { table }), span });
  checkColumnQualifier(written, joins, from);
  // The query's one table named, as `unqualifyOwn` drops it everywhere else (plan.md §27.5 S7).
  const ref: { name: string; table?: string } = joins.length === 0 && written.table === from.name ? withoutTable(written) : written;
  const column = ref.table === undefined ? ref.name : `${ref.table}.${ref.name}`;
  if (grouping && !(groupBy?.columns.some((g) => columnKey(g) === column) ?? false)) {
    throw new ParseError(
      `\`${column}\` is not aggregated and is not in the GROUP BY list.`,
      span,
      groupBy
        ? 'ORDER BY sorts the groups, so it may name a grouped column or an aggregate like COUNT(*) — not a plain column.'
        : 'Without a GROUP BY the whole table is one group, so ORDER BY can only name an aggregate.',
    );
  }
  return { column, ...(ref.table === undefined ? {} : { table: ref.table }), span };
}

/**
 * A table name — and, where a SELECT names a table (`aliases`), an alias after it (plan.md §27.5 S7): `employees AS
 * e`, or `employees e`. Nothing but an alias can follow a table name as a plain identifier, so the bare form is safe to
 * read. The alias becomes the name the query uses; the stored table goes in `source`. A write names one table, and
 * takes none.
 */
function parseTableRef(c: Cursor, aliases = false, derived = false): TableRef {
  if (c.peek().type === 'lparen' && isKeyword(c.peekAt(1), 'SELECT')) {
    if (derived) return parseDerivedTable(c);
    throw new ParseError(
      'A subquery in FROM is not supported inside a subquery.',
      c.peek(),
      'A subquery in FROM goes in the outer query’s own FROM or JOIN (plan.md §28.5 Q3). Inside IN, EXISTS or a subquery used as a value, name a table.',
    );
  }
  const token = c.expectIdentifier('a table name');
  const span = { from: token.from, to: token.to };
  if (!aliases) return { name: token.value, span };
  const as = isKeyword(c.peek(), 'AS') ? c.next() : undefined;
  if (!as && c.peek().type !== 'identifier') return { name: token.value, span };
  // `FROM accounts FOR UPDATE` is a locking read (plan.md §28.5 Q5), not the table under the name `for` — a word
  // PostgreSQL reserves too.
  if (!as && c.peek().upper === 'FOR') return { name: token.value, span };
  const alias = c.expectIdentifier(`a name for \`${token.value}\` after AS`);
  return { name: alias.value, source: token.value, span: { from: token.from, to: alias.to } };
}

/**
 * Runs `body` with the outer clause's flags set aside — a subquery's own clauses are its own — and puts them back.
 */
function inOwnScope<T>(c: Cursor, body: () => T): T {
  const outer = { allowAggregates: c.allowAggregates, allowExists: c.allowExists };
  c.allowAggregates = false;
  c.allowExists = false;
  c.correlating = false;
  try {
    return body();
  } finally {
    c.allowAggregates = outer.allowAggregates;
    c.allowExists = outer.allowExists;
  }
}

/** The `)` that closes a subquery in FROM or a WITH query (plan.md §28.5 Q3) — one SELECT, so no set operator before it. */
function expectSubqueryClose(c: Cursor, what: string): Token {
  const close = c.peek();
  if (close.type === 'rparen') return c.next();
  if (isSetOp(close)) {
    throw new ParseError(
      `\`${close.upper}\` is not supported inside ${what}.`,
      close,
      `${what[0]!.toUpperCase()}${what.slice(1)} is one SELECT here. Combine the results in the outer query instead.`,
    );
  }
  c.guardScope(close);
  throw new ParseError(`Expected \`)\` to close ${what}, found ${describe(close)}.`, close);
}

/** `(a, b, …)`: the names a derived table's or WITH query's columns go by (plan.md §28.5 Q3), each once. */
function parseColumnNames(c: Cursor, owner: string): { names: string[]; to: number } {
  c.next(); // '('
  const names: string[] = [];
  for (;;) {
    const name = c.expectIdentifier(`a column name for \`${owner}\``);
    if (names.includes(name.value)) {
      throw new ParseError(`\`${owner}\` names the column \`${name.value}\` twice.`, name, 'Each column needs a name of its own.');
    }
    names.push(name.value);
    if (c.peek().type !== 'comma') break;
    c.next();
  }
  const close = c.peek();
  if (close.type !== 'rparen') {
    c.guardScope(close);
    throw new ParseError(`Expected \`)\` after \`${owner}\`'s column names, found ${describe(close)}.`, close);
  }
  c.next();
  return { names, to: close.to };
}

/**
 * `(SELECT …) [AS] name [(a, b)]` in FROM or a JOIN (plan.md §28.5 Q3): a derived table, read under `name` as a table
 * is. Its SELECT is parsed in a scope of its own and may be anything a SELECT is but a set operation; `derived.ts`
 * decides, before planning, whether it is merged into the outer query or run first. The name is required, as
 * PostgreSQL requires it: the outer query needs something to call its columns by.
 */
function parseDerivedTable(c: Cursor): TableRef {
  const open = c.next(); // '('
  const select = inOwnScope(c, () => parseSelectBody(c, 'scalar'));
  const close = expectSubqueryClose(c, 'a subquery in FROM');
  const as = isKeyword(c.peek(), 'AS') ? c.next() : undefined;
  if (!as && (c.peek().type !== 'identifier' || c.peek().upper === 'FOR')) {
    throw new ParseError(
      'A subquery in FROM needs a name.',
      { from: open.from, to: close.to },
      'Name it after the `)`: `FROM (SELECT …) AS big` — the outer query reads its columns as `big.column`. PostgreSQL asks for one too.',
    );
  }
  const alias = c.expectIdentifier('a name for the subquery after AS');
  const list = c.peek().type === 'lparen' ? parseColumnNames(c, alias.value) : undefined;
  const sql = c.sql.slice(select.span.from, select.span.to).replace(/\s+/g, ' ');
  return {
    name: alias.value,
    derived: { select, sql, ...(list ? { columnNames: list.names } : {}) },
    span: { from: open.from, to: list?.to ?? alias.to },
  };
}

/**
 * `[INNER | LEFT [OUTER] | …] JOIN table ON condition`, if present (plan.md §25.4 C3), after the tables `before` it. The
 * condition is an equality to match on, and may ask for more with AND (§30 E4).
 */
function parseJoin(c: Cursor, before: readonly TableRef[]): JoinClause | undefined {
  const first = c.peek();
  // `FROM a, b` (plan.md §27.5 S4): a cross join, written as a textbook writes one — a WHERE then says how they match.
  if (first.type === 'comma') {
    c.next();
    const table = parseTableRef(c, true, true);
    return { table, joinType: 'cross', comma: true, span: { from: first.from, to: table.span.to } };
  }
  const word = isKeyword(first, 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'INNER') ? first.upper : null;
  if (word === null && !isKeyword(first, 'JOIN')) return undefined;

  let joinType: JoinClause['joinType'];
  if (word !== null) {
    c.next();
    if (word !== 'CROSS' && word !== 'INNER' && isKeyword(c.peek(), 'OUTER')) c.next();
    if (word === 'LEFT') joinType = 'left';
    else if (word === 'RIGHT') joinType = 'right';
    else if (word === 'FULL') joinType = 'full';
    else if (word === 'CROSS') joinType = 'cross';
  }
  c.expectKeyword('JOIN', word !== null ? `after ${word}` : 'to begin a join');
  const table = parseTableRef(c, true, true);
  if (joinType === 'cross') {
    if (isKeyword(c.peek(), 'ON')) {
      throw new ParseError(
        'CROSS JOIN takes no ON.',
        c.peek(),
        'A cross join keeps every pair of rows. For a condition, write `JOIN … ON`, or put it in WHERE — the optimizer turns a product with an equality into a join.',
      );
    }
    return { table, joinType, span: { from: first.from, to: table.span.to } };
  }
  c.expectKeyword('ON', 'after the joined table name');
  checkNewTable(table, before);
  const condition = resolverFor([...before, table], c.names).expr(parseExpr(c));
  const { on, residual } = splitJoinCondition(condition, table, before);
  return { table, on, ...(residual ? { residual } : {}), ...(joinType ? { joinType } : {}), span: { from: first.from, to: condition.span.to } };
}

type Comparison = Extract<Expr, { kind: 'compare' }>;

/**
 * An `ON` condition as the join runs it (plan.md §30 E4): the equality it matches rows on — the first between a column of
 * the new table and a column of a table before it — and whatever else AND joins to it, checked on each pair that matches.
 */
function splitJoinCondition(condition: Expr, table: TableRef, before: readonly TableRef[]): { on: Comparison; residual?: Expr } {
  walkExpr(condition, (e) => {
    if (e.kind === 'scalar' || e.kind === 'exists' || (e.kind === 'in' && e.subquery)) {
      throw new ParseError('A subquery in ON is not supported.', e.span, 'ON compares the columns of the tables being joined. Join its table instead — or, for an inner join, put the subquery in WHERE, which means the same.');
    }
  });
  const known = before.map((t) => t.name);
  const parts = conjunctsOf(condition);
  const isKey = (e: Expr): e is Comparison => {
    if (e.kind !== 'compare' || e.op !== '=' || e.left.kind !== 'column' || e.right.kind !== 'column') return false;
    const [a, b] = [e.left.table, e.right.table];
    return (a === table.name && b !== undefined && known.includes(b)) || (b === table.name && a !== undefined && known.includes(a));
  };
  const at = parts.findIndex(isKey);
  if (at < 0) {
    const [first] = parts;
    // One comparison: say what is wrong with it.
    if (parts.length === 1 && first?.kind === 'compare') {
      checkJoinOn(first);
      checkJoinKey(first, table, before);
    }
    throw new ParseError(
      `This ON has no equality between a column of \`${table.name}\` and a column of a table before it.`,
      condition.span,
      `A join matches rows on one: \`${table.name}.column = ${known.at(-1)!}.column\`. More conditions may follow it with AND.`,
    );
  }
  const rest = parts.filter((_, i) => i !== at);
  for (const part of rest) {
    walkExpr(part, (e) => {
      if (e.kind !== 'column' || e.table === table.name || (e.table !== undefined && known.includes(e.table))) return;
      if (e.table === undefined) {
        const names = [...known, table.name];
        throw new ParseError(`\`${e.name}\` needs a table name in ON.`, e.span, `Write ${names.map((t) => `\`${t}.${e.name}\``).join(' or ')}, whichever table it is actually on.`);
      }
      throw notYetNamed(e.table, e.span, known);
    });
  }
  const [head, ...others] = rest;
  const residual = head && others.reduce<Expr>((left, right) => ({ kind: 'and', left, right, span: { from: left.span.from, to: right.span.to } }), head);
  return { on: parts[at] as Comparison, ...(residual ? { residual } : {}) };
}

const notYetNamed = (table: string, at: Span, known: readonly string[]): ParseError =>
  new ParseError(
    `There is no table called \`${table}\` yet in this query.`,
    at,
    `\`${table}\` has to be named in FROM or an earlier JOIN before this ON clause can reference it. Known so far: ${known.join(', ')}.`,
  );

/** Says what stops an `ON` of one comparison from being a join's equality between two qualified columns. */
function checkJoinOn(on: Extract<Expr, { kind: 'compare' }>): void {
  if (on.op !== '=') {
    throw new ParseError(
      'JOIN ... ON only supports an equality between two columns.',
      on.span,
      'v0 joins are equi-joins: `table.column = table.column`.',
    );
  }
  if (on.left.kind !== 'column' || on.left.table === undefined) {
    throw new ParseError(
      'The left side of ON must be a qualified column, like `authors.id`.',
      on.left.span,
      'Every column in a JOIN needs its table name, so it is never ambiguous which side it comes from.',
    );
  }
  if (on.right.kind !== 'column' || on.right.table === undefined) {
    throw new ParseError(
      'The right side of ON must be a qualified column, like `posts.authorId`.',
      on.right.span,
      'Every column in a JOIN needs its table name, so it is never ambiguous which side it comes from.',
    );
  }
}

/** A JOIN's table goes by a name no table before it has: two of one name could never be told apart. */
function checkNewTable(table: TableRef, before: readonly TableRef[]): void {
  if (!before.some((t) => t.name === table.name)) return;
  const stored = baseTableOf(table);
  throw new ParseError(
    `\`${table.name}\` is already in this query.`,
    table.span,
    `To join a table to itself, give one of the two its own name — \`JOIN ${stored} AS ${stored.slice(0, 1)}2 ON …\` — and qualify its columns with that name (plan.md §27.5 S7).`,
  );
}

/**
 * Says what stops an equality between two qualified columns from being a JOIN's key (plan.md §25.4 C3 slice b): one side
 * must be the table this JOIN introduces, and the other a table already in the query — `FROM`'s, or an earlier JOIN's.
 */
function checkJoinKey(on: Comparison, table: TableRef, before: readonly TableRef[]): void {
  const { left, right } = on;
  if (left.kind !== 'column' || right.kind !== 'column') return; // unreachable: checkJoinOn already guarantees this
  const known = before.map((t) => t.name);
  const leftIsNew = left.table === table.name;
  const rightIsNew = right.table === table.name;
  if (!leftIsNew && !rightIsNew) {
    throw new ParseError(
      `Neither side of ON names \`${table.name}\` — the table this JOIN introduces.`,
      on.span,
      `One side of ON must be a column on \`${table.name}\`; the other, on a table already in the query (${known.join(', ')}).`,
    );
  }
  if (leftIsNew && rightIsNew) {
    throw new ParseError(
      `Both sides of ON name \`${table.name}\` — a JOIN needs one column from the table it introduces and one from a table already in the query.`,
      on.span,
    );
  }
  throw notYetNamed((leftIsNew ? right.table : left.table)!, on.span, known);
}

/** Every column reference anywhere in the SELECT list or WHERE, in source order. */
function collectColumnRefs(select: SelectList, where: Expr | undefined): Extract<Expr, { kind: 'column' }>[] {
  const refs: Extract<Expr, { kind: 'column' }>[] = [];
  if (select.kind === 'columns') {
    for (const item of select.items) {
      if (item.kind === 'column') refs.push(item);
      else if (item.kind === 'expression') walkExpr(item.expr, (e) => { if (e.kind === 'column') refs.push(e); });
      else if (item.arg.kind === 'column') refs.push(item.arg);
    }
  }
  if (where) walkExpr(where, (e) => { if (e.kind === 'column') refs.push(e); });
  return refs;
}

/**
 * Every column reference's `table` in the SELECT list and `WHERE` — required at all once a `join` is present, so no
 * reference can ever be ambiguous between the tables — must actually name a table this query knows about (`FROM` or
 * any `JOIN`). An aggregate over a join is fine (plan.md §26 Feature 1, slice c); its argument is checked here too.
 */
function checkJoinValidity(
  select: SelectList,
  joins: JoinClause[],
  where: Expr | undefined,
  from: TableRef,
): void {
  for (const ref of collectColumnRefs(select, where)) checkColumnQualifier(ref, joins, from);
}

/**
 * A column reference's table name, against the tables the query knows: required once there is a `JOIN` (so no
 * reference is ambiguous), refused without one (a single-table row is never qualified), and always one of the
 * query's own tables. Shared by the SELECT list, `WHERE` and `ORDER BY`.
 */
function checkColumnQualifier(ref: { name: string; table?: string; span: Span }, joins: JoinClause[], from: TableRef): void {
  const hasJoin = joins.length > 0;
  const known = [from.name, ...joins.map((j) => j.table.name)];
  const knownSet = new Set(known);
  if (hasJoin && ref.table === undefined) {
    throw new ParseError(
      `\`${ref.name}\` needs a table name now that this query joins ${String(known.length)} tables.`,
      ref.span,
      `Write ${known.map((t) => `\`${t}.${ref.name}\``).join(' or ')}, whichever table it is actually on.`,
    );
  }
  // A stored table's own name, where the query calls it by an alias (plan.md §27.5 S7): say what it is called here.
  const renamed = [from, ...joins.map((j) => j.table)].find((t) => t.source === ref.table);
  const aliasHint = renamed ? `In this query \`${ref.table}\` is called \`${renamed.name}\` — write \`${renamed.name}.${ref.name}\`.` : undefined;
  // The query's one table, by its own name or its alias (plan.md §27.5 S7): `SELECT c.name FROM customers c`. Fine —
  // `unqualifyOwn` drops the qualifier, since a one-table query's rows are never qualified.
  if (!hasJoin && ref.table === from.name) return;
  if (!hasJoin && ref.table !== undefined && ref.table !== from.name) {
    // Another table altogether — inside a subquery, nearly always the outer query's (plan.md §27.5 S6).
    throw new ParseError(
      `There is no table called \`${ref.table}\` in this query.`,
      ref.span,
      aliasHint ?? `This query only reads \`${from.name}\`.`,
    );
  }
  if (!hasJoin && ref.table !== undefined) {
    // A single-table query's rows are never qualified — `authors.id` would
    // look up a key that does not exist, since the row is just `{id, ...}`.
    // Rather than special-case a self-qualification that happens to name
    // the one table right, v0 asks for the plain name instead.
    throw new ParseError(
      `\`${ref.table}.${ref.name}\` does not need a table name — this query only has one table.`,
      ref.span,
      `Write \`${ref.name}\` on its own.`,
    );
  }
  if (hasJoin && ref.table !== undefined && !knownSet.has(ref.table)) {
    throw new ParseError(
      `There is no table called \`${ref.table}\` in this query.`,
      ref.span,
      aliasHint ?? `This query only knows about ${known.map((t) => `\`${t}\``).join(', ')}.`,
    );
  }
}

const isKeyword = (t: Token, ...words: string[]): boolean => t.type === 'keyword' && words.includes(t.upper);

/** A literal, a column, or a parenthesised expression — the leaves every expression is built from. */
function parsePrimary(c: Cursor): Expr {
  const token = c.peek();

  if (token.type === 'identifier' && AGGREGATE_FNS.has(token.value.toUpperCase()) && c.peekAt(1).type === 'lparen') {
    if (!c.allowAggregates) {
      throw new ParseError(
        `\`${token.value.toUpperCase()}(…)\` cannot be used here.`,
        token,
        c.inSelectItem ? AGGREGATE_IN_EXPRESSION_HINT : 'An aggregate has no group to read in a WHERE clause — WHERE filters rows *before* they are grouped. Put it in HAVING, which filters the groups.',
      );
    }
    c.next();
    c.next(); // '('
    const upper = token.value.toUpperCase();
    const { arg, close } = parseAggregateArgs(c, upper);
    return { kind: 'aggregate', fn: upper as AggregateFn, arg, span: { from: token.from, to: close.to } };
  }
  if (token.type === 'identifier' && isScalarFn(token.upper) && c.peekAt(1).type === 'lparen') return parseFunctionCall(c, token.upper);
  if (startsCase(c)) return parseCase(c);
  if (token.type === 'identifier') {
    c.next();
    const ref = parseQualifiedColumnTail(c, token);
    return {
      kind: 'column',
      name: ref.name,
      ...(ref.table === undefined ? {} : { table: ref.table }),
      span: { from: ref.from, to: ref.to },
    };
  }
  if (token.type === 'number') {
    c.next();
    return {
      kind: 'literal',
      value: Number(token.value),
      raw: token.value,
      span: { from: token.from, to: token.to },
    };
  }
  if (token.type === 'string') {
    c.next();
    return {
      kind: 'literal',
      value: token.value,
      // Re-escaped, so `exprToSql` prints SQL that reads back as this same string (`'it''s'`, not `'it's'`).
      raw: sqlString(token.value),
      span: { from: token.from, to: token.to },
    };
  }
  if (token.type === 'keyword' && ['NULL', 'TRUE', 'FALSE'].includes(token.upper)) {
    c.next();
    const value = token.upper === 'NULL' ? null : token.upper === 'TRUE';
    return {
      kind: 'literal',
      value,
      raw: token.upper,
      span: { from: token.from, to: token.to },
    };
  }
  if (token.type === 'lparen' && isKeyword(c.peekAt(1), 'SELECT')) return parseScalarSubquery(c);
  if (token.type === 'lparen') {
    c.next();
    // Inside parentheses a bare value is fine — `(a + 1) * 2`; the caller decides whether it is a valid predicate.
    const inner = parseExpr(c, true);
    const close = c.peek();
    if (close.type !== 'rparen') {
      c.guardScope(close);
      throw new ParseError(`Expected \`)\` to close the parenthesis, found ${describe(close)}.`, close);
    }
    c.next();
    // The span takes in the parentheses, so the editor highlights what was actually written.
    return { ...inner, span: { from: token.from, to: close.to } };
  }

  if (isKeyword(token, 'EXISTS')) {
    if (c.inSubquery) {
      throw new ParseError(
        'An EXISTS inside another subquery is not supported yet.',
        token,
        'QueryLens runs one level of subquery. Join the inner tables in the outer query instead.',
      );
    }
    if (!c.allowExists) {
      throw new ParseError(
        '`EXISTS` is not supported here.',
        token,
        "EXISTS works in a SELECT's WHERE clause, where QueryLens runs it as a semi-join that keeps or drops the rows that clause filters.",
      );
    }
    c.next();
    const open = c.peek();
    if (open.type !== 'lparen' || !isKeyword(c.peekAt(1), 'SELECT')) {
      c.guardScope(open);
      throw new ParseError(
        `Expected \`(SELECT\` after EXISTS, found ${describe(open.type === 'lparen' ? c.peekAt(1) : open)}.`,
        open.type === 'lparen' ? c.peekAt(1) : open,
        'EXISTS takes a subquery in parentheses: `EXISTS (SELECT * FROM posts WHERE posts.authorId = authors.id)`.',
      );
    }
    c.next(); // '('
    const { subquery, close } = parseExistsSubquery(c);
    return { kind: 'exists', subquery, span: { from: token.from, to: close.to } };
  }
  if (isKeyword(token, 'SELECT')) {
    throw new ParseError(
      'A subquery needs parentheses.',
      token,
      'Write it as a value in parentheses — `x = (SELECT MAX(y) FROM t)` (plan.md §27.5 S6) — or use `IN (SELECT …)` or `EXISTS (SELECT …)`.',
    );
  }
  c.guardScope(token);
  throw new ParseError(`Expected a column name or a value, found ${describe(token)}.`, token);
}

const AGGREGATE_IN_EXPRESSION_HINT =
  'An aggregate stands on its own in the SELECT list. Work it out in a subquery first: `SELECT ROUND(x, 2) FROM (SELECT AVG(a) AS x FROM t) AS s`.';

/** `UPPER(name)`, from its name. */
function parseFunctionCall(c: Cursor, fn: ScalarFn): Expr {
  const token = c.next();
  const { min, max, usage } = SCALAR_FUNCTIONS[fn];
  const empty = c.peekAt(1);
  const list = empty.type === 'rparen' ? (c.next(), c.next(), { items: [], to: empty.to }) : parseParenList(c, `values of ${fn}`, (inner) => parseExpr(inner, true));
  const span = { from: token.from, to: list.to };
  const n = list.items.length;
  if (n < min || n > max) {
    const takes = max === Infinity ? `at least ${String(min)}` : min === max ? String(min) : `${String(min)} or ${String(max)}`;
    throw new ParseError(`\`${fn}\` takes ${takes} value${takes === '1' ? '' : 's'}, not ${String(n)}.`, span, `Write \`${usage}\`.`);
  }
  return { kind: 'call', fn, args: list.items, span };
}

/** The words of a `CASE`. Not keywords: a table may well have a column called `end`. */
const isCaseWord = (t: Token, word: string): boolean => t.type === 'identifier' && t.upper === word;

/** Whether a `CASE` starts here, and not a column of that name: what follows could only begin a value. */
function startsCase(c: Cursor): boolean {
  if (!isCaseWord(c.peek(), 'CASE')) return false;
  const after = c.peekAt(1);
  // `case - 1` takes one from a column; `CASE -1 WHEN …` has a WHEN to come.
  if (after.type === 'operator' && after.value === '-') {
    for (let i = 2; !['eof', 'comma', 'keyword'].includes(c.peekAt(i).type); i++) if (isCaseWord(c.peekAt(i), 'WHEN')) return true;
    return false;
  }
  return (['identifier', 'number', 'string', 'lparen'].includes(after.type) || isKeyword(after, 'NULL', 'TRUE', 'FALSE'));
}

/** `CASE [operand] WHEN … THEN … [ELSE …] END` (plan.md §30 E5). */
function parseCase(c: Cursor): Expr {
  const start = c.next();
  const expectWord = (word: string, what: string): Token => {
    const token = c.peek();
    if (isCaseWord(token, word)) return c.next();
    c.guardScope(token);
    throw new ParseError(`Expected \`${word}\` ${what}, found ${describe(token)}.`, token, 'A CASE reads `CASE WHEN price > 10 THEN 1 ELSE 0 END`.');
  };
  const operand = isCaseWord(c.peek(), 'WHEN') ? undefined : parseOperand(c);
  const branches: CaseBranch[] = [];
  do {
    expectWord('WHEN', 'after CASE');
    const when = operand ? parseOperand(c) : parseExpr(c);
    expectWord('THEN', 'after the WHEN');
    branches.push({ when, then: parseExpr(c, true) });
  } while (isCaseWord(c.peek(), 'WHEN'));
  const otherwise = isCaseWord(c.peek(), 'ELSE') ? (c.next(), parseExpr(c, true)) : undefined;
  const end = expectWord('END', 'to finish the CASE');
  return { kind: 'case', ...(operand ? { operand } : {}), branches, ...(otherwise ? { otherwise } : {}), span: { from: start.from, to: end.to } };
}

const numericLiteral = (e: Expr): e is Extract<Expr, { kind: 'literal' }> & { value: number } =>
  e.kind === 'literal' && typeof e.value === 'number';

/** `-x`. A minus in front of a numeric literal is folded into the literal, so `id = -5` is still an index equality. */
function parseUnary(c: Cursor): Expr {
  const token = c.peek();
  if (token.type === 'operator' && token.value === '-') {
    c.next();
    const operand = parseUnary(c);
    const span = { from: token.from, to: operand.span.to };
    if (numericLiteral(operand)) {
      return { kind: 'literal', value: negate(operand.value) ?? 0, raw: operand.raw.startsWith('-') ? operand.raw.slice(1) : `-${operand.raw}`, span };
    }
    return { kind: 'neg', operand, span };
  }
  if (token.type === 'operator' && token.value === '+') {
    c.next(); // unary plus changes nothing
    return parseUnary(c);
  }
  return parsePrimary(c);
}

const isArithmetic = (t: Token): boolean => t.type === 'star' || (t.type === 'operator' && ['+', '-', '/', '%'].includes(t.value));

/**
 * `a || b` (plan.md §30 E5). Beside arithmetic it needs parentheses: `'n' || a + 1` is `'n' || (a + 1)` in PostgreSQL and
 * `('n' || a) + 1` in SQLite, so the parser refuses it rather than choose.
 */
function parseConcat(c: Cursor): Expr {
  const before = c.peekAt(-1);
  let left = parseUnary(c);
  while (c.peek().value === '||' && c.peek().type === 'operator') {
    const bars = c.next();
    const right = parseUnary(c);
    left = { kind: 'concat', left, right, span: { from: left.span.from, to: right.span.to } };
    if (isArithmetic(before) || isArithmetic(c.peek())) {
      throw new ParseError('`||` beside arithmetic needs parentheses.', bars, "Databases disagree on which goes first. Write `'Total: ' || (a + b)`.");
    }
  }
  return left;
}

function parseMultiplicative(c: Cursor): Expr {
  let left = parseConcat(c);
  for (;;) {
    const t = c.peek();
    const isMul = t.type === 'star' || (t.type === 'operator' && (t.value === '/' || t.value === '%'));
    if (!isMul) return left;
    c.next();
    const right = parseConcat(c);
    left = { kind: 'arith', op: t.value as '*' | '/' | '%', left, right, span: { from: left.span.from, to: right.span.to } };
  }
}

/** The operand of a comparison or a test: `+ -` over `* / %` over `||` over unary minus over a primary. */
function parseOperand(c: Cursor): Expr {
  let left = parseMultiplicative(c);
  for (;;) {
    const t = c.peek();
    if (!(t.type === 'operator' && (t.value === '+' || t.value === '-'))) return left;
    c.next();
    const right = parseMultiplicative(c);
    left = { kind: 'arith', op: t.value, left, right, span: { from: left.span.from, to: right.span.to } };
  }
}

const COMPARE_OPS = ['=', '<>', '!=', '<', '>', '<=', '>='];

/** `left op operand`, given `left` already parsed — shared by `parseComparison` and the plain (non-BETWEEN) half of `parsePredicate`. */
function finishComparison(c: Cursor, left: Expr): Extract<Expr, { kind: 'compare' }> {
  const opToken = c.peek();

  if (opToken.type !== 'operator') {
    c.guardScope(opToken);
    throw new ParseError(
      `Expected \`=\`, \`<>\`, \`<\`, \`>\`, \`<=\`, \`>=\`, \`BETWEEN\`, \`IN\`, \`LIKE\` or \`IS\`, found ${describe(opToken)}.`,
      opToken,
    );
  }
  if (!COMPARE_OPS.includes(opToken.value)) {
    throw new ParseError(
      `\`${opToken.value}\` is not supported yet.`,
      opToken,
      'QueryLens compares with `=`, `<>`, `<`, `>`, `<=`, `>=`, and also has BETWEEN, IN, LIKE and IS NULL.',
    );
  }
  c.next();

  const right = parseOperand(c);
  // `a < b < c` is legal in some engines and means something nobody intends; say what to write instead.
  const again = c.peek();
  if (again.type === 'operator' && COMPARE_OPS.includes(again.value)) {
    throw new ParseError(
      'A comparison compares two things — it cannot be chained.',
      again,
      'Write `a < b AND b < c`, or use `b BETWEEN a AND c`.',
    );
  }
  return {
    kind: 'compare',
    op: (opToken.value === '!=' ? '<>' : opToken.value) as CompareOp,
    left,
    right,
    span: { from: left.span.from, to: right.span.to },
  };
}

/** True for a node that is a truth value on its own, so `WHERE (a = 1 OR b = 2)` needs no operator after it. */
const isBooleanNode = (e: Expr): boolean =>
  !['column', 'literal', 'arith', 'neg', 'concat', 'call', 'case'].includes(e.kind);

/**
 * One predicate: an operand followed by whatever it is being tested against.
 *
 * `x BETWEEN lo AND hi` desugars to `x >= lo AND x <= hi` right here, rather
 * than adding a `between` `Expr` kind — the two comparisons that come out are
 * indistinguishable from ones written by hand, so `index-selection`'s range
 * rule, the cost model's selectivity estimate, `evaluate.ts`, and every other
 * conjunct-walking piece of the engine all handle a `BETWEEN` for free.
 * `NOT BETWEEN` is that, wrapped in `not`.
 */
function parsePredicate(c: Cursor, bare = false): Expr {
  const left = parseOperand(c);
  const first = c.peek();

  // No test follows. A parenthesised predicate is already a truth value — `(a = 1 OR b = 2)` — and where a
  // *value* is wanted (a SELECT item, a SET value, inside parentheses) a bare column or sum is one too.
  if ((isBooleanNode(left) || bare) && !(first.type === 'operator' || isKeyword(first, 'IS', 'NOT', 'IN', 'LIKE', 'BETWEEN'))) {
    return left;
  }

  if (isKeyword(first, 'IS')) {
    c.next();
    const negated = isKeyword(c.peek(), 'NOT') ? (c.next(), true) : false;
    const nullToken = c.expectKeyword('NULL', 'after IS' + (negated ? ' NOT' : ''));
    return { kind: 'isNull', operand: left, negated, span: { from: left.span.from, to: nullToken.to } };
  }

  const negated = isKeyword(first, 'NOT') && isKeyword(c.peekAt(1), 'BETWEEN', 'IN', 'LIKE');
  if (negated) c.next();
  const word = c.peek();

  if (isKeyword(word, 'BETWEEN')) {
    c.next();
    const low = parseOperand(c);
    c.expectKeyword('AND', 'between the two bounds of a BETWEEN range');
    const high = parseOperand(c);
    const between: Expr = {
      kind: 'and',
      left: { kind: 'compare', op: '>=', left, right: low, span: { from: left.span.from, to: low.span.to } },
      right: { kind: 'compare', op: '<=', left, right: high, span: { from: left.span.from, to: high.span.to } },
      span: { from: left.span.from, to: high.span.to },
    };
    return negated ? { kind: 'not', operand: between, span: between.span } : between;
  }

  if (isKeyword(word, 'IN')) {
    c.next();
    const open = c.peek();
    if (open.type !== 'lparen') {
      c.guardScope(open);
      throw new ParseError(`Expected \`(\` after IN, found ${describe(open)}.`, open, 'IN takes a list of values: `x IN (1, 2, 3)`.');
    }
    // `IN (SELECT …)` (plan.md §25.4 C3 slice c) vs. `IN (1, 2, 3)` — both start with `(`, so the token right after
    // it is the only thing that tells them apart.
    if (isKeyword(c.peekAt(1), 'SELECT')) {
      if (c.inSubquery) {
        throw new ParseError(
          'A subquery inside an EXISTS subquery is not supported yet.',
          c.peekAt(1),
          'QueryLens runs one level of subquery. Write the values out, or join the tables in the outer query.',
        );
      }
      c.next(); // '('
      const { subquery, close } = parseInSubquery(c);
      return { kind: 'in', operand: left, items: [], subquery, negated, span: { from: left.span.from, to: close.to } };
    }
    const list = parseParenList(c, 'IN list', parseOperand);
    return { kind: 'in', operand: left, items: list.items, negated, span: { from: left.span.from, to: list.to } };
  }

  if (isKeyword(word, 'LIKE')) {
    c.next();
    const pattern = parseOperand(c);
    return { kind: 'like', operand: left, pattern, negated, span: { from: left.span.from, to: pattern.span.to } };
  }

  return finishComparison(c, left);
}

/**
 * `SELECT column FROM table [WHERE expr]` — the whole grammar `IN`'s subquery form accepts (plan.md §25.4 C3
 * slice c), starting right after the `(` `parsePredicate`'s IN branch already consumed. Deliberately much smaller
 * than `parseSelectBody`: a subquery here is always uncorrelated and collapses to a set of one column's values,
 * so `*`/an aggregate/a computed column, `JOIN`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT` and `DISTINCT` are all
 * rejected outright rather than parsed and later restricted — none of them could change *which* values end up in
 * that set. `checkJoinValidity` (with no `JOIN`) does the same "no table name needed" check on `where`'s columns
 * that any other single-table query already gets, which is also what makes this uncorrelated: there is no path
 * for a column here to name a table the outer query knows about.
 */
function parseInSubquery(c: Cursor): { subquery: InSubquery; close: Token } {
  const selectToken = c.expectKeyword('SELECT', 'to begin the subquery');
  if (isKeyword(c.peek(), 'DISTINCT')) {
    throw new ParseError(
      'DISTINCT is not needed inside an IN subquery.',
      c.peek(),
      "IN already treats the subquery's rows as a set of values — a repeat makes no difference either way.",
    );
  }
  const first = c.peek();
  if (first.type === 'star') {
    throw new ParseError(
      '`SELECT *` is not supported inside an IN subquery.',
      first,
      'Name the one column IN needs to compare against.',
    );
  }
  if (first.type === 'identifier' && AGGREGATE_FNS.has(first.value.toUpperCase()) && c.peekAt(1).type === 'lparen') {
    throw new ParseError(
      'An aggregate is not supported yet inside an IN subquery.',
      first,
      'Select the plain column IN needs to compare against instead.',
    );
  }
  const colToken = c.expectIdentifier('the one column IN needs to compare against');
  const tail = parseQualifiedColumnTail(c, colToken);
  const columnItem: SelectItem = {
    kind: 'column',
    name: tail.name,
    ...(tail.table === undefined ? {} : { table: tail.table }),
    span: { from: tail.from, to: tail.to },
  };
  if (c.peek().type === 'comma') {
    throw new ParseError(
      'An IN subquery can only select one column.',
      c.peek(),
      'IN compares against a single value per row — select just the column you need.',
    );
  }
  c.expectKeyword('FROM', "after the subquery's column");
  const from = parseTableRef(c, true);
  const afterFrom = c.peek();
  if (isKeyword(afterFrom, 'JOIN') || isKeyword(afterFrom, 'LEFT') || isKeyword(afterFrom, 'INNER')) {
    throw new ParseError(
      'JOIN is not supported yet inside an IN subquery.',
      afterFrom,
      'Query the one table IN needs, or join the tables outside the subquery instead.',
    );
  }
  const where = parseOptionalWhere(c);
  const after = c.peek();
  if (isKeyword(after, 'GROUP')) {
    throw new ParseError(
      'GROUP BY is not supported inside an IN subquery.',
      after,
      'Select the plain column IN needs to compare against instead.',
    );
  }
  if (isKeyword(after, 'ORDER')) {
    throw new ParseError(
      'ORDER BY makes no difference inside an IN subquery.',
      after,
      'IN treats the result as a set of values — order never matters here. Drop it.',
    );
  }
  if (isKeyword(after, 'LIMIT')) {
    throw new ParseError(
      'LIMIT is not supported yet inside an IN subquery.',
      after,
      'IN needs every matching value, not just some of them.',
    );
  }
  // A column of another table is the outer query's (plan.md §29.5 V1): a correlated IN, checked by that query once its
  // own FROM is read. Here only the subquery's own columns are.
  const correlated = where !== undefined && hasOuterRefs(where, from);
  checkJoinValidity({ kind: 'columns', items: [columnItem], span: columnItem.span }, [], correlated ? withoutOuterRefs(where, from) : where, from);

  const close = c.peek();
  if (close.type !== 'rparen') {
    c.guardScope(close);
    throw new ParseError(`Expected \`)\` to close the subquery, found ${describe(close)}.`, close);
  }
  c.next();

  return {
    subquery: {
      column: { name: tail.name, span: { from: tail.from, to: tail.to } },
      from,
      ...(where ? { where } : {}),
      ...(correlated ? { correlated: true as const } : {}),
      span: { from: selectToken.from, to: close.from },
    },
    close,
  };
}

/** Whether `where` names a table other than `from` — the query around it. */
function hasOuterRefs(where: Expr, from: TableRef): boolean {
  let found = false;
  walkExpr(where, (e) => {
    if (e.kind === 'column' && e.table !== undefined && e.table !== from.name) found = true;
  });
  return found;
}

/** The outer query's columns a correlated IN's subquery names (plan.md §29.5 V1). */
function outerRefsOfIn(e: Extract<Expr, { kind: 'in' }>): Extract<Expr, { kind: 'column' }>[] {
  const refs: Extract<Expr, { kind: 'column' }>[] = [];
  if (!e.subquery?.correlated || !e.subquery.where) return refs;
  const own = e.subquery.from.name;
  walkExpr(e.subquery.where, (ref) => {
    if (ref.kind === 'column' && ref.table !== undefined && ref.table !== own) refs.push(ref);
  });
  return refs;
}

const CORRELATED_IN_HINT =
  'A correlated IN runs as a semi-join, which keeps or drops whole rows: it has to be one of the conditions a SELECT’s WHERE joins with AND — `NOT IN (…)` is fine. Elsewhere, an IN subquery runs once, on its own, and may name only its own table.';

/**
 * Each correlated `[NOT] IN (subquery)` in a SELECT's `WHERE` (plan.md §29.5 V1) must be one of its `AND`ed conditions,
 * as `EXISTS` must, and name only tables that query has — checked once its `FROM` is known.
 */
function checkCorrelatedIns(where: Expr, known: readonly string[]): void {
  const placed = new Set<Expr>();
  for (const part of conjunctsOf(where)) {
    const node = part.kind === 'not' ? part.operand : part;
    if (node.kind === 'in') placed.add(node);
  }
  walkExpr(where, (e) => {
    if (e.kind !== 'in' || !e.subquery?.correlated) return;
    const refs = outerRefsOfIn(e);
    if (!placed.has(e)) {
      throw new ParseError(`A subquery that reads the outer query’s \`${refs[0]!.table!}\` has to be one of the conditions WHERE joins with AND.`, e.span, CORRELATED_IN_HINT);
    }
    const inner = e.subquery.from;
    for (const ref of refs) {
      if (known.includes(ref.table!)) continue;
      throw new ParseError(
        `There is no table called \`${ref.table!}\` in this subquery or the query around it.`,
        ref.span,
        inner.source === ref.table
          ? `In this subquery \`${ref.table!}\` is called \`${inner.name}\` — write \`${inner.name}.${ref.name}\`.`
          : `It can see ${[inner.name, ...known].map((t) => `\`${t}\``).join(', ')}.`,
      );
    }
  });
}

/** A correlated IN anywhere but a SELECT's WHERE (plan.md §29.5 V1) is refused, saying where. */
function refuseCorrelatedIns(expr: Expr | undefined, where: string): void {
  if (!expr) return;
  walkExpr(expr, (e) => {
    if (e.kind !== 'in') return;
    const ref = outerRefsOfIn(e)[0];
    if (!ref) return;
    throw new ParseError(`A subquery that reads the outer query’s \`${ref.table!}\` is not supported in ${where}.`, ref.span, CORRELATED_IN_HINT);
  });
}

/**
 * `SELECT * | value | column FROM table [WHERE expr]` — the subquery `EXISTS` takes (plan.md §27.5 S1), starting right
 * after its `(`. What it selects is never read — EXISTS asks only whether any row comes back — so `*`, a value or a
 * column all do, kept as written. An aggregate is refused for the trap it is: with no `GROUP BY` it always returns
 * exactly one row, so `EXISTS (SELECT COUNT(*) …)` is TRUE whatever the table holds. `JOIN`, `GROUP BY`, `ORDER BY`,
 * `LIMIT` and `DISTINCT` are refused rather than parsed and ignored. Its columns are checked against the outer query's
 * tables by `checkExistsSubqueries`, once those are known.
 */
function parseExistsSubquery(c: Cursor): { subquery: ExistsSubquery; close: Token } {
  const selectToken = c.expectKeyword('SELECT', 'to begin the subquery');
  if (isKeyword(c.peek(), 'DISTINCT')) {
    throw new ParseError(
      'DISTINCT makes no difference inside an EXISTS subquery.',
      c.peek(),
      'EXISTS only asks whether at least one row comes back. Drop DISTINCT.',
    );
  }
  const first = c.peek();
  let select: string;
  if (first.type === 'star') {
    c.next();
    select = '*';
  } else if (first.type === 'identifier' && AGGREGATE_FNS.has(first.value.toUpperCase()) && c.peekAt(1).type === 'lparen') {
    throw new ParseError(
      'An aggregate inside an EXISTS subquery is always TRUE.',
      first,
      `With no GROUP BY, \`SELECT ${first.value.toUpperCase()}(…)\` returns exactly one row even from an empty table — so EXISTS would find it every time. Write \`SELECT *\`.`,
    );
  } else if (first.type === 'identifier') {
    c.next();
    const tail = parseQualifiedColumnTail(c, first);
    select = tail.table ? `${tail.table}.${tail.name}` : tail.name;
  } else {
    select = parseLiteralValue(c).raw;
  }
  if (c.peek().type === 'comma') {
    throw new ParseError(
      'EXISTS never reads what its subquery selects.',
      c.peek(),
      'It only asks whether a row comes back — select one thing, `*` or `1`.',
    );
  }
  c.expectKeyword('FROM', "after what the subquery selects");
  const from = parseTableRef(c, true);
  const afterFrom = c.peek();
  if (isKeyword(afterFrom, 'JOIN') || isKeyword(afterFrom, 'LEFT') || isKeyword(afterFrom, 'INNER')) {
    throw new ParseError(
      'JOIN is not supported yet inside an EXISTS subquery.',
      afterFrom,
      'Query one table in the subquery, or join the tables in the outer query.',
    );
  }
  const outer = { allowExists: c.allowExists, inSubquery: c.inSubquery };
  c.allowExists = false;
  c.inSubquery = true;
  let where: Expr | undefined;
  try {
    where = parseOptionalWhere(c);
  } finally {
    c.allowExists = outer.allowExists;
    c.inSubquery = outer.inSubquery;
  }
  const after = c.peek();
  if (isKeyword(after, 'GROUP', 'HAVING')) {
    throw new ParseError(
      `${after.upper === 'GROUP' ? 'GROUP BY' : 'HAVING'} is not supported inside an EXISTS subquery.`,
      after,
      'EXISTS only asks whether a row comes back — put the condition in its WHERE.',
    );
  }
  if (isKeyword(after, 'ORDER')) {
    throw new ParseError(
      'ORDER BY makes no difference inside an EXISTS subquery.',
      after,
      'EXISTS only asks whether a row comes back, not which one comes first. Drop it.',
    );
  }
  if (isKeyword(after, 'LIMIT')) {
    throw new ParseError(
      'LIMIT is not needed inside an EXISTS subquery.',
      after,
      'EXISTS already stops at the first row it finds. Drop it.',
    );
  }
  const close = c.peek();
  if (close.type !== 'rparen') {
    c.guardScope(close);
    throw new ParseError(`Expected \`)\` to close the subquery, found ${describe(close)}.`, close);
  }
  c.next();
  return {
    subquery: { select, from, ...(where ? { where } : {}), span: { from: selectToken.from, to: close.from } },
    close,
  };
}

/** The `EXISTS` a part of `WHERE` is, directly or under one `NOT`; `null` for any other part. */
function existsConjunct(part: Expr): Extract<Expr, { kind: 'exists' }> | null {
  if (part.kind === 'exists') return part;
  if (part.kind === 'not' && part.operand.kind === 'exists') return part.operand;
  return null;
}

/**
 * Every `EXISTS` in a SELECT's `WHERE` (plan.md §27.5 S1), checked once the outer query's tables are known (`known`:
 * `FROM`'s and every `JOIN`'s). Each must be a part of the clause joined by `AND`, or one under `NOT` — a semi-join or
 * an anti-join keeps or drops a whole row, so it cannot sit under `OR` or inside another test. Its table must not be
 * one the outer query already has, or one another `EXISTS` reads: with no table aliases, `users.id` could not say
 * which of the two it meant. And
 * every column in its `WHERE` names its table — the subquery's own, or one of the outer query's — which is what lets a
 * reference to the outer row (a correlation) be told from the subquery's own column.
 */
function checkExistsSubqueries(where: Expr, known: readonly string[]): void {
  const placed = new Set<Expr>();
  const used = new Set<string>();
  for (const part of conjunctsOf(where)) {
    const node = existsConjunct(part);
    if (node) placed.add(node);
  }
  walkExpr(where, (e) => {
    if (e.kind !== 'exists') return;
    if (!placed.has(e)) {
      throw new ParseError(
        'EXISTS has to be one of the conditions WHERE joins with AND.',
        e.span,
        'QueryLens runs EXISTS as a semi-join, which keeps or drops whole rows — so it cannot sit under OR or inside another test. `NOT EXISTS (…)` is fine.',
      );
    }
    const inner = e.subquery.from;
    if (known.includes(inner.name)) {
      throw new ParseError(
        `The subquery's table \`${inner.name}\` is already in the outer query.`,
        inner.span,
        `\`${inner.name}.column\` could not say which of the two it means. Give the subquery's table its own name — \`FROM ${baseTableOf(inner)} AS ${baseTableOf(inner).slice(0, 1)}2\` — and qualify its columns with that (plan.md §27.5 S7).`,
      );
    }
    // A table appears once per query — no aliases, so two of its scans could not be told apart in the plan.
    if (used.has(inner.name)) {
      throw new ParseError(
        `\`${inner.name}\` is already read by another EXISTS subquery in this query.`,
        inner.span,
        'Two scans under one name could not be told apart. Give one of them its own name with AS — or put both conditions in one subquery, if they are about the same row.',
      );
    }
    used.add(inner.name);
    const visible = [inner.name, ...known];
    if (!e.subquery.where) return;
    walkExpr(e.subquery.where, (ref) => {
      if (ref.kind !== 'column') return;
      if (ref.table === undefined) {
        throw new ParseError(
          `\`${ref.name}\` needs a table name inside this subquery.`,
          ref.span,
          `The subquery can see ${visible.map((t) => `\`${t}\``).join(' and ')} — write ${visible.map((t) => `\`${t}.${ref.name}\``).join(' or ')}, whichever table it is on.`,
        );
      }
      if (!visible.includes(ref.table)) {
        throw new ParseError(
          `There is no table called \`${ref.table}\` in this subquery or the query around it.`,
          ref.span,
          `It can see ${visible.map((t) => `\`${t}\``).join(', ')}.`,
        );
      }
    });
  });
}

/** An `AND` tree's parts — `plan.ts`'s `conjuncts`, which the parser does not import. */
function conjunctsOf(expr: Expr): Expr[] {
  return expr.kind === 'and' ? [...conjunctsOf(expr.left), ...conjunctsOf(expr.right)] : [expr];
}

function parseNotExpr(c: Cursor, bare = false): Expr {
  const token = c.peek();
  if (isKeyword(token, 'NOT')) {
    c.next();
    const operand = parseNotExpr(c);
    return { kind: 'not', operand, span: { from: token.from, to: operand.span.to } };
  }
  return parsePredicate(c, bare);
}

function parseAndExpr(c: Cursor, bare = false): Expr {
  let left = parseNotExpr(c, bare);
  while (isKeyword(c.peek(), 'AND')) {
    c.next();
    const right = parseNotExpr(c);
    left = { kind: 'and', left, right, span: { from: left.span.from, to: right.span.to } };
  }
  return left;
}

/**
 * `OR` binds loosest, then `AND`, then `NOT` — so `a OR b AND c` is `a OR (b AND c)`.
 * `bare` says a lone value (a column, `a + 1`) is acceptable as the whole
 * expression — true for SELECT items, `SET` values and inside parentheses,
 * false for a `WHERE`, where a bare column is not a predicate.
 */
function parseExpr(c: Cursor, bare = false): Expr {
  let left = parseAndExpr(c, bare);
  while (isKeyword(c.peek(), 'OR')) {
    c.next();
    const right = parseAndExpr(c);
    left = { kind: 'or', left, right, span: { from: left.span.from, to: right.span.to } };
  }
  return left;
}

/** `WHERE expr`, if present. Shared by every statement form that allows one. */
function parseOptionalWhere(c: Cursor): Expr | undefined {
  if (c.peek().type === 'keyword' && c.peek().upper === 'WHERE') {
    c.next();
    return parseExpr(c);
  }
  return undefined;
}

/** The value of an expression built only from literals, or `undefined` if it depends on anything else. */
function constantValue(expr: Expr): { value: SqlValue } | undefined {
  if (expr.kind === 'literal') return { value: expr.value };
  if (expr.kind === 'neg') {
    const inner = constantValue(expr.operand);
    return inner && { value: negate(inner.value) };
  }
  if (expr.kind === 'arith' || expr.kind === 'concat') {
    const left = constantValue(expr.left);
    const right = constantValue(expr.right);
    return left && right && { value: expr.kind === 'arith' ? arithmetic(expr.op, left.value, right.value) : concat(left.value, right.value) };
  }
  if (expr.kind === 'call') {
    const args = expr.args.map(constantValue);
    return args.every((a) => a !== undefined) ? { value: callScalar(expr.fn, args.map((a) => a.value)) } : undefined;
  }
  return undefined;
}

/**
 * A value for an INSERT's VALUES list: a literal, or arithmetic over literals
 * (`-5`, `2 * 3`) or a function of them, folded to one literal here — the row a statement writes is
 * known before it runs, so there is nothing to compute later. A column
 * reference is rejected: an INSERT has no row to read it from.
 */
function parseLiteralValue(c: Cursor): Extract<Expr, { kind: 'literal' }> {
  const token = c.peek();
  if (token.type === 'rparen' || token.type === 'comma' || token.type === 'eof') {
    throw new ParseError(`Expected a value, found ${describe(token)}.`, token);
  }
  const expr = parseExpr(c, true);
  const folded = constantValue(expr);
  if (folded) {
    // A lone literal keeps its source text; a folded expression is shown as what it computes.
    const raw = expr.kind === 'literal' ? expr.raw : exprToSql(expr);
    return { kind: 'literal', value: folded.value, raw, span: expr.span };
  }

  let column: Extract<Expr, { kind: 'column' }> | undefined;
  walkExpr(expr, (e) => { if (!column && e.kind === 'column') column = e; });
  if (column) {
    throw new ParseError(
      `Expected a value, found \`${column.name}\`.`,
      column.span,
      'INSERT takes literal values, or arithmetic and functions of them (`-5`, `2 * 3`) — no column references.',
    );
  }
  c.guardScope(token);
  throw new ParseError(`Expected a value, found ${describe(token)}.`, token);
}

/** `( item (',' item)* )` — shared by INSERT's column list and its VALUES list. */
function parseParenList<T>(
  c: Cursor,
  what: string,
  parseItem: (c: Cursor) => T,
): { items: T[]; from: number; to: number } {
  const open = c.peek();
  if (open.type !== 'lparen') {
    c.guardScope(open);
    throw new ParseError(`Expected \`(\` before the ${what}, found ${describe(open)}.`, open);
  }
  c.next();

  const items: T[] = [parseItem(c)];
  while (c.peek().type === 'comma') {
    c.next();
    items.push(parseItem(c));
  }

  const close = c.peek();
  if (close.type !== 'rparen') {
    c.guardScope(close);
    throw new ParseError(`Expected \`)\` after the ${what}, found ${describe(close)}.`, close);
  }
  c.next();

  return { items, from: open.from, to: close.to };
}

/** Trailing `;` (optional) then EOF, or a "trailing junk" error naming why. */
function expectStatementEnd(c: Cursor): void {
  if (c.peek().type === 'semicolon') c.next();
  if (!c.atEnd()) {
    const token = c.peek();
    c.guardScope(token);
    throw new ParseError(`Unexpected ${describe(token)} after the end of the query.`, token);
  }
}

/* -------------------------------------------------------------------------- */
/* SELECT                                                                      */
/* -------------------------------------------------------------------------- */

/** `UNION`, `INTERSECT` or `EXCEPT` — a set operator that continues a compound query (plan.md §27.5 S3). */
const isSetOp = (t: Token): boolean => isKeyword(t, 'UNION', 'INTERSECT', 'EXCEPT');

/** Refuses an `ORDER BY` or `LIMIT` that sits before a set operator, where it would order one SELECT of several. */
function refuseMidCompound(c: Cursor): void {
  if (!isSetOp(c.peek())) return;
  throw new ParseError(
    `ORDER BY and LIMIT go after the last SELECT of a ${c.peek().upper}.`,
    c.peek(),
    'They sort and cut the combined result, so they are written once, at the end — no SELECT inside a compound query may have its own.',
  );
}

/**
 * One SELECT. `mode` says where it stands (plan.md §27.5 S3): `whole` is a query on its own, as every caller had
 * before compounds; `first` may be followed by a set operator, and then stops before it, as `member` — any SELECT
 * after one — always does, leaving `ORDER BY` and `LIMIT` to the compound.
 */
/** `ref` without its table qualifier. */
function withoutTable<T extends { table?: string }>(ref: T): Omit<T, 'table'> {
  const { table: _table, ...rest } = ref;
  return rest;
}

/**
 * `expr` with every column qualified by `table` — a one-table query's own table, by its name or its alias (plan.md
 * §27.5 S7) — written plainly, as that query's rows are keyed. An `EXISTS` or scalar subquery is a scope of its own and
 * is not entered: there, `c.id` is the outer query's column, and keeps its name.
 */
function unqualifyOwn(expr: Expr, table: string): Expr {
  if (expr.kind === 'column') return expr.table === table ? withoutTable(expr) : expr;
  if (expr.kind === 'aggregate' && expr.arg.kind === 'column' && expr.arg.table === table) return { ...expr, arg: withoutTable(expr.arg) };
  return mapChildren(expr, (child) => unqualifyOwn(child, table));
}

/** `unqualifyOwn` over a SELECT list's items. */
function unqualifySelectList(select: SelectList, table: string): SelectList {
  if (select.kind === 'star') return select;
  return {
    ...select,
    items: select.items.map((item): SelectItem => {
      if (item.kind === 'column') return item.table === table ? withoutTable(item) : item;
      if (item.kind === 'expression') return { ...item, expr: unqualifyOwn(item.expr, table) };
      return item.arg.kind === 'column' && item.arg.table === table ? { ...item, arg: withoutTable(item.arg) } : item;
    }),
  };
}

/**
 * `(SELECT … )` where a value goes (plan.md §27.5 S6): a whole SELECT of its own, in its own scope — the cursor's
 * flags are the outer clause's, so they are set aside while it is read and put back after — selecting exactly one
 * column. It may not read the outer query's tables: QueryLens runs it once, before planning, not once per row.
 */
function parseScalarSubquery(c: Cursor): Expr {
  const open = c.next(); // '('
  if (c.inSubquery) {
    throw new ParseError(
      'A subquery inside an EXISTS subquery is not supported yet.',
      c.peek(),
      'QueryLens runs one level of subquery inside EXISTS. Compute the value in the outer query instead.',
    );
  }
  const outer = { allowAggregates: c.allowAggregates, allowExists: c.allowExists, inSelectItem: c.inSelectItem };
  c.allowAggregates = false;
  c.allowExists = false;
  c.inSelectItem = false;
  c.correlating = true;
  let select: SelectStatement;
  try {
    select = parseSelectBody(c, 'scalar');
  } catch (err) {
    // A table the subquery cannot see is, almost always, the outer query's: a correlated subquery.
    if (err instanceof ParseError && /no table called/.test(err.message)) {
      throw new ParseError(err.message, { from: err.from, to: err.to }, CORRELATED_SCALAR_HINT);
    }
    throw err;
  } finally {
    c.allowAggregates = outer.allowAggregates;
    c.allowExists = outer.allowExists;
    c.inSelectItem = outer.inSelectItem;
  }
  if (select.select.kind === 'star' || select.select.items.length !== 1) {
    throw new ParseError(
      'A subquery used as a value must select exactly one column.',
      select.select.span,
      'It stands for one value: select one column, or one aggregate — `(SELECT AVG(price) FROM products)`.',
    );
  }
  const close = c.peek();
  if (close.type !== 'rparen') {
    if (isSetOp(close)) {
      throw new ParseError(
        `\`${close.upper}\` is not supported inside a subquery used as a value.`,
        close,
        'A subquery used as a value is one SELECT. Combine the results in the outer query instead.',
      );
    }
    c.guardScope(close);
    throw new ParseError(`Expected \`)\` to close the subquery, found ${describe(close)}.`, close);
  }
  c.next();
  const sql = c.sql.slice(select.span.from, select.span.to).replace(/\s+/g, ' ');
  return { kind: 'scalar', select, sql, span: { from: open.from, to: close.to } };
}

/** What a scalar subquery that names a table it cannot see is told (plan.md §28.5 Q4). */
const CORRELATED_SCALAR_HINT =
  'A subquery used as a value may read the outer query’s columns in its own WHERE, when it reads one table — `(SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id)` — and nowhere else in it.';

/**
 * `where` with each column that does not name `from` set aside — the outer query's, checked there. Under an alias the
 * stored name is hidden too, as in SQL: in `(SELECT … FROM t AS sq WHERE sq.id = t.id)`, `t.id` is the outer `t`'s.
 */
function withoutOuterRefs(where: Expr, from: TableRef): Expr {
  if (where.kind === 'column') {
    return where.table === undefined || where.table === from.name ? where : { kind: 'literal', value: null, raw: 'NULL', span: where.span };
  }
  return mapChildren(where, (child) => withoutOuterRefs(child, from));
}

/** The expressions in a SELECT list — where a scalar subquery can sit. */
function selectExprs(select: SelectList): Expr[] {
  return select.kind === 'star' ? [] : select.items.flatMap((item) => (item.kind === 'expression' ? [item.expr] : []));
}

/**
 * Each scalar subquery in `exprs` that reads the query around it (plan.md §28.5 Q4) must name one of that query's own
 * tables, `known` — checked here, once the enclosing `FROM` is read, since a SELECT list comes before it.
 */
function checkCorrelatedScalars(exprs: readonly Expr[], known: ReadonlySet<string>): void {
  for (const expr of exprs) {
    walkExpr(expr, (e) => {
      if (e.kind !== 'scalar') return;
      for (const ref of outerReferencesOf(e.select)) {
        if (known.has(ref.table!)) continue;
        const visible = [e.select.from.name, ...known];
        const inner = e.select.from;
        throw new ParseError(
          `There is no table called \`${ref.table!}\` in this subquery or the query around it.`,
          ref.span,
          inner.source === ref.table
            ? `In this subquery \`${ref.table!}\` is called \`${inner.name}\` — write \`${inner.name}.${ref.name}\`.`
            : `It can see ${visible.map((t) => `\`${t}\``).join(', ')}.`,
        );
      }
    });
  }
}

/** A correlated scalar subquery anywhere but a SELECT's list and WHERE (plan.md §28.5 Q4) is refused, saying where. */
function refuseCorrelatedScalars(expr: Expr | undefined, where: string): void {
  if (!expr) return;
  walkExpr(expr, (e) => {
    if (e.kind !== 'scalar') return;
    const ref = outerReferencesOf(e.select)[0];
    if (!ref) return;
    throw new ParseError(
      `A subquery that reads the outer query’s \`${ref.table!}\` is not supported in ${where}.`,
      ref.span,
      'A correlated subquery used as a value goes in a SELECT’s column list or its WHERE. In this clause a subquery runs once, on its own, before the statement.',
    );
  });
}

function parseSelectBody(c: Cursor, mode: 'whole' | 'first' | 'member' | 'scalar' = 'whole'): SelectStatement {
  // Only this SELECT's own WHERE may correlate: a subquery inside it starts afresh.
  const correlating = c.correlating;
  c.correlating = false;
  const selectToken = c.expectKeyword('SELECT', mode === 'member' ? 'after the set operator' : 'to begin the query');
  const distinct = isKeyword(c.peek(), 'DISTINCT') ? (c.next(), true) : false;
  const written = parseSelectList(c);
  c.expectKeyword('FROM', 'after the column list');
  const from = parseTableRef(c, true, true);
  const joins: JoinClause[] = [];
  const tables = [from];
  for (;;) {
    const join = parseJoin(c, tables);
    if (!join) break;
    checkNewTable(join.table, tables);
    tables.push(join.table);
    joins.push(join);
  }
  const known = new Set(tables.map((t) => t.name));
  const hasJoin = joins.length > 0;
  // From here a join's plain names are written out in full, and `t.*` as its columns (plan.md §30 E4).
  const names = resolverFor(tables, c.names);
  let select = expandStars(written, tables, c.names);
  if (select.kind === 'columns') {
    select = { ...select, items: select.items.map(names.item) };
    if (written.kind === 'columns') checkSelectedOnce(select.items, written.items);
  }
  // EXISTS is legal in this WHERE and nowhere else (plan.md §27.5 S1): a semi-join filters this query's own rows.
  c.allowExists = true;
  let where: Expr | undefined;
  try {
    where = parseOptionalWhere(c);
  } finally {
    c.allowExists = false;
  }
  if (where) where = names.expr(where);
  if (where) checkExistsSubqueries(where, [...known]);
  if (where) checkCorrelatedIns(where, [...known]);
  for (const e of selectExprs(select)) refuseCorrelatedIns(e, 'a SELECT’s column list');
  let groupBy = parseGroupBy(c);
  if (groupBy) groupBy = names.groupBy(groupBy);
  // Qualifiers first, so `GROUP BY name` in a join is told it needs a table name rather than that `authors.name`
  // is not grouped. A correlated subquery's WHERE may name the query around it (plan.md §28.5 Q4), which checks them.
  checkJoinValidity(select, joins, correlating && !hasJoin ? where && withoutOuterRefs(where, from) : where, from);
  checkCorrelatedScalars([...selectExprs(select), ...(where ? [where] : [])], known);
  for (const column of groupBy?.columns ?? []) checkColumnQualifier(column, joins, from);
  // A one-table query may qualify its columns with its table's name (plan.md §27.5 S7); its rows are not qualified,
  // so the qualifier goes — before anything compares one clause's columns with another's.
  if (!hasJoin) {
    select = unqualifySelectList(select, from.name);
    if (where) where = unqualifyOwn(where, from.name);
    if (groupBy) groupBy = { ...groupBy, columns: groupBy.columns.map((col) => (col.table === from.name ? withoutTable(col) : col)) };
  }
  checkGroupingValidity(select, groupBy);

  let having: Expr | undefined;
  if (isKeyword(c.peek(), 'HAVING')) {
    const havingToken = c.next();
    c.allowAggregates = true;
    try {
      // A name the SELECT list gives is refused below, with what to write instead.
      having = names.expr(parseExpr(c), (name) => itemNamed(select, name) !== undefined);
    } finally {
      c.allowAggregates = false;
    }
    walkExpr(having, (e) => {
      if (e.kind === 'column' && !(e.table === undefined && itemNamed(select, e.name))) checkColumnQualifier(e, joins, from);
      else if (e.kind === 'aggregate' && e.arg.kind === 'column') checkColumnQualifier(e.arg, joins, from);
    });
    refuseCorrelatedScalars(having, 'HAVING');
    refuseCorrelatedIns(having, 'HAVING');
    if (!hasJoin) having = unqualifyOwn(having, from.name);
    checkHavingValidity(having, select, groupBy, havingToken);
  }

  const statement = (orderBy?: SelectStatement['orderBy'], limit?: SelectStatement['limit']): SelectStatement => {
    const end =
      limit?.span.to ??
      orderBy?.span.to ??
      having?.span.to ??
      groupBy?.span.to ??
      where?.span.to ??
      joins.at(-1)?.span.to ??
      from.span.to;
    return {
      kind: 'select',
      select,
      ...(distinct ? { distinct } : {}),
      from,
      ...(hasJoin ? { joins } : {}),
      ...(where === undefined ? {} : { where }),
      ...(groupBy === undefined ? {} : { groupBy }),
      ...(having === undefined ? {} : { having }),
      ...(orderBy === undefined ? {} : { orderBy }),
      ...(limit === undefined ? {} : { limit }),
      span: { from: selectToken.from, to: end },
    };
  };

  // A compound query's member ends here (plan.md §27.5 S3): what follows belongs to the whole result.
  if (mode === 'member' || (mode === 'first' && isSetOp(c.peek()))) return statement();
  let orderBy: SelectStatement['orderBy'];
  if (c.peek().type === 'keyword' && c.peek().upper === 'ORDER') {
    const orderToken = c.next();
    c.expectKeyword('BY', 'after ORDER');
    orderBy = parseOrderKeys(c, orderToken, () => {
      const key = parseOrderKey(c, select, groupBy, having, joins, from, names);
      // SELECT DISTINCT returns each row once, so a row has no single value of a column that is not in the list
      // to sort it by — PostgreSQL's rule, and the only one that keeps DISTINCT's answer well defined.
      if (distinct && select.kind === 'columns' && !key.output && !select.items.some((item) => sourceKeyOf(item) === key.column)) {
        throw new ParseError(
          `For SELECT DISTINCT, ORDER BY \`${key.column}\` must appear in the select list.`,
          key.span,
          'Add it to the list, or drop DISTINCT: each distinct row stands for many source rows, so a column that is not selected has no one value to sort it by.',
        );
      }
      return key;
    });
  }

  const limit = parseLimit(c);
  // A scalar subquery (plan.md §27.5 S6) ends at its `)`, which the caller reads.
  if (mode === 'scalar') return statement(orderBy, limit);
  const lock = parseLocking(c);
  if (lock) {
    const aggregate = select.kind === 'columns' && select.items.some((item) => item.kind === 'aggregate');
    const why = hasJoin ? 'a JOIN' : groupBy || having ? 'GROUP BY' : aggregate ? 'an aggregate' : distinct ? 'DISTINCT' : null;
    if (why) {
      throw new ParseError(
        `FOR ${lock.mode.toUpperCase()} is not supported on a query with ${why}.`,
        lock.span,
        'A locking read locks the rows it reads, so it goes on a plain SELECT of one table: `SELECT * FROM accounts WHERE id = 1 FOR UPDATE`.',
      );
    }
    if (isSetOp(c.peek())) {
      throw new ParseError(`FOR ${lock.mode.toUpperCase()} does not go before a ${c.peek().upper}.`, lock.span);
    }
  }
  refuseMidCompound(c);
  expectStatementEnd(c);
  const out = statement(orderBy, limit);
  return lock ? { ...out, lock, span: { from: out.span.from, to: lock.span.to } } : out;
}

/**
 * `FOR UPDATE` or `FOR SHARE`, if present (plan.md §28.5 Q5): a locking read. `FOR` and `SHARE` are not keywords, so a
 * column of either name still works everywhere else.
 */
function parseLocking(c: Cursor): LockingClause | undefined {
  const forToken = c.peek();
  if (forToken.type !== 'identifier' || forToken.upper !== 'FOR') return undefined;
  c.next();
  const mode = c.peek();
  if (mode.type === 'keyword' && mode.upper === 'UPDATE') {
    c.next();
    return { mode: 'update', span: { from: forToken.from, to: mode.to } };
  }
  if (mode.type === 'identifier' && mode.upper === 'SHARE') {
    c.next();
    return { mode: 'share', span: { from: forToken.from, to: mode.to } };
  }
  c.guardScope(mode);
  throw new ParseError(`Expected UPDATE or SHARE after FOR, found ${describe(mode)}.`, mode, 'A locking read ends `FOR UPDATE` or `FOR SHARE`.');
}

/** `LIMIT n [OFFSET m]`, if present — shared by a SELECT and a compound query's whole result. */
function parseLimit(c: Cursor): LimitClause | undefined {
  const limitToken = c.peek().type === 'keyword' && c.peek().upper === 'LIMIT' ? c.next() : undefined;
  let limit: LimitClause | undefined;
  if (limitToken) {
    const token = c.peek();
    if (token.type !== 'number' || token.value.includes('.')) {
      c.guardScope(token);
      throw new ParseError(`Expected a whole number after LIMIT, found ${describe(token)}.`, token);
    }
    c.next();
    limit = { value: Number(token.value), span: { from: limitToken.from, to: token.to } };

    // `OFFSET m` rides on a LIMIT (plan.md §25.4 B1c) — SQLite's rule; an OFFSET alone is rejected below.
    if (isKeyword(c.peek(), 'OFFSET')) {
      c.next();
      const skip = c.peek();
      if (skip.type !== 'number' || skip.value.includes('.')) {
        c.guardScope(skip);
        throw new ParseError(`Expected a whole number after OFFSET, found ${describe(skip)}.`, skip);
      }
      c.next();
      limit = { ...limit, offset: Number(skip.value), span: { from: limitToken.from, to: skip.to } };
    }
  }
  if (!limit && isKeyword(c.peek(), 'OFFSET')) {
    throw new ParseError(
      'OFFSET needs a LIMIT before it.',
      c.peek(),
      'Write `LIMIT n OFFSET m` — skip m rows, then return the next n.',
    );
  }
  return limit;
}

/**
 * A SELECT, or several joined by `UNION [ALL]`, `INTERSECT` or `EXCEPT` (plan.md §27.5 S3) — what `parseStatement`
 * and `EXPLAIN` take. The members are combined left to right; the compound's own `ORDER BY` names a column of its
 * result, which is the first member's.
 */
function parseQuery(c: Cursor): SelectStatement | CompoundStatement {
  const withClause = isContextual(c.peek(), 'WITH') ? parseWith(c) : undefined;
  const first = parseSelectBody(c, 'first');
  if (withClause) {
    if (isSetOp(c.peek())) {
      throw new ParseError(
        `WITH before a ${c.peek().upper} is not supported yet.`,
        c.peek(),
        'A WITH here names queries for one SELECT. For a set operation, put a subquery in each SELECT’s FROM instead.',
      );
    }
    return { ...first, with: withClause.ctes, span: { from: withClause.from, to: first.span.to } };
  }
  if (!isSetOp(c.peek())) return first;

  const members: SelectStatement[] = [first];
  const ops: CompoundStatement['ops'] = [];
  while (isSetOp(c.peek())) {
    const opToken = c.next();
    const op = opToken.upper.toLowerCase() as SetOperator;
    let to = opToken.to;
    let all = false;
    if (isKeyword(c.peek(), 'ALL')) {
      all = true;
      to = c.next().to;
      if (op !== 'union') {
        throw new ParseError(
          `\`${opToken.upper} ALL\` is not supported yet.`,
          { from: opToken.from, to },
          `SQLite, which QueryLens checks its answers against, has no ${opToken.upper} ALL either. Without ALL, ${opToken.upper} returns each row once.`,
        );
      }
    }
    if (isKeyword(c.peek(), 'DISTINCT')) {
      throw new ParseError(
        `\`${opToken.upper} DISTINCT\` is not needed.`,
        c.peek(),
        `${opToken.upper} already returns each row once — drop DISTINCT${op === 'union' ? ', or write UNION ALL to keep the repeats' : ''}.`,
      );
    }
    if (!isKeyword(c.peek(), 'SELECT')) {
      c.guardScope(c.peek());
      throw new ParseError(
        `Expected a SELECT after ${opToken.upper}${all ? ' ALL' : ''}, found ${describe(c.peek())}.`,
        c.peek(),
        c.peek().type === 'lparen'
          ? 'A SELECT in parentheses is not supported here — write the SELECT itself.'
          : `${opToken.upper} combines two SELECTs: \`SELECT … ${opToken.upper} SELECT …\`.`,
      );
    }
    ops.push({ op, all, span: { from: opToken.from, to } });
    members.push(parseSelectBody(c, 'member'));
  }

  // INTERSECT binds tighter than UNION and EXCEPT in the standard and in PostgreSQL; SQLite reads them left to right.
  const intersect = ops.find((o) => o.op === 'intersect');
  const other = ops.find((o) => o.op !== 'intersect');
  if (intersect && other) {
    const later = intersect.span.from > other.span.from ? intersect : other;
    throw new ParseError(
      'INTERSECT cannot share a query with UNION or EXCEPT.',
      later.span,
      'Standard SQL (and PostgreSQL) does INTERSECT first; SQLite reads the operators left to right — so the same text means two different things. QueryLens refuses rather than pick one: use one kind of operator per query.',
    );
  }

  let orderBy: CompoundStatement['orderBy'];
  if (isKeyword(c.peek(), 'ORDER')) {
    const orderToken = c.next();
    c.expectKeyword('BY', 'after ORDER');
    const keys = first.select.kind === 'columns' ? first.select.items.map(selectItemKey) : null;
    const joinedKeys = first.select.kind === 'columns' ? first.select.items.flatMap((item) => (item.kind === 'column' && item.table !== undefined ? [{ name: item.name, key: selectItemKey(item) }] : [])) : [];
    const operator = ops[0]!.op.toUpperCase();
    orderBy = parseOrderKeys(c, orderToken, () => {
      const token = c.peek();
      if (token.type !== 'identifier' || (AGGREGATE_FNS.has(token.value.toUpperCase()) && c.peekAt(1).type === 'lparen')) {
        c.guardScope(token);
        throw new ParseError(
          `After ${operator}, ORDER BY names a column of the combined result, found ${describe(token)}.`,
          token,
          `Name one of the first SELECT's columns${keys ? ` — ${keys.map((k) => `\`${k}\``).join(', ')}` : ''}; give a computed one a name with AS.`,
        );
      }
      c.next();
      const tail = parseQualifiedColumnTail(c, token);
      const written = tail.table === undefined ? tail.name : `${tail.table}.${tail.name}`;
      // A joined SELECT's columns are headed `authors.name`; `name` means it when no other column ends so (plan.md §30 E4).
      const ending = tail.table === undefined && keys && !keys.includes(written) ? joinedKeys.filter((k) => k.name === tail.name) : [];
      const column = ending.length === 1 ? ending[0]!.key : written;
      if (keys && !keys.includes(column)) {
        throw new ParseError(
          `\`${column}\` is not a column of the combined result.`,
          { from: tail.from, to: tail.to },
          `After ${operator}, ORDER BY sorts the rows of every SELECT together, so it names one of the result's columns — named by the first SELECT: ${keys.map((k) => `\`${k}\``).join(', ')}.`,
        );
      }
      return { column, span: { from: tail.from, to: tail.to } };
    });
  }
  const limit = parseLimit(c);
  refuseMidCompound(c);
  expectStatementEnd(c);

  return {
    kind: 'compound',
    members,
    ops,
    ...(orderBy ? { orderBy } : {}),
    ...(limit ? { limit } : {}),
    span: { from: first.span.from, to: limit?.span.to ?? orderBy?.span.to ?? members.at(-1)!.span.to },
  };
}

const isContextual = (t: Token, upper: string): boolean => t.type === 'identifier' && t.upper === upper;

/**
 * `WITH name [(a, b)] AS [[NOT] MATERIALIZED] (SELECT …) [, …]` (plan.md §28.5 Q3), before a SELECT: named queries it
 * reads as tables. Each may read the ones before it, never itself — `RECURSIVE` is refused.
 */
function parseWith(c: Cursor): { ctes: CommonTableExpression[]; from: number } {
  const withToken = c.next();
  if (isContextual(c.peek(), 'RECURSIVE')) {
    throw new ParseError(
      '`WITH RECURSIVE` is not supported.',
      c.peek(),
      'A WITH query here runs once, as a named subquery. A recursive one — which reads its own result until it stops growing, to walk a tree — is out of scope (plan.md §28.5 Q3).',
    );
  }
  const ctes: CommonTableExpression[] = [];
  for (;;) {
    const name = c.expectIdentifier('a name for the WITH query');
    if (ctes.some((x) => x.name === name.value)) {
      throw new ParseError(`\`${name.value}\` is named twice in this WITH.`, name, 'Each WITH query needs a name of its own.');
    }
    const columnNames = c.peek().type === 'lparen' ? parseColumnNames(c, name.value).names : undefined;
    c.expectKeyword('AS', `after \`${name.value}\``);
    let materialized: boolean | undefined;
    if (isKeyword(c.peek(), 'NOT') && isContextual(c.peekAt(1), 'MATERIALIZED')) {
      c.next();
      c.next();
      materialized = false;
    } else if (isContextual(c.peek(), 'MATERIALIZED')) {
      c.next();
      materialized = true;
    }
    const open = c.peek();
    if (open.type !== 'lparen' || !isKeyword(c.peekAt(1), 'SELECT')) {
      c.guardScope(open);
      throw new ParseError(
        `Expected \`(SELECT\` after AS, found ${describe(open.type === 'lparen' ? c.peekAt(1) : open)}.`,
        open.type === 'lparen' ? c.peekAt(1) : open,
        `A WITH query is a SELECT in parentheses: \`WITH ${name.value} AS (SELECT …) SELECT … FROM ${name.value}\`.`,
      );
    }
    c.next();
    const select = inOwnScope(c, () => parseSelectBody(c, 'scalar'));
    const close = expectSubqueryClose(c, 'a WITH query');
    c.names.ctes.set(name.value, columnNames ?? outputColumns(select, c.names));
    ctes.push({
      name: name.value,
      select,
      ...(columnNames ? { columnNames } : {}),
      ...(materialized === undefined ? {} : { materialized }),
      nameSpan: { from: name.from, to: name.to },
      span: { from: name.from, to: close.to },
    });
    if (c.peek().type !== 'comma') break;
    c.next();
  }
  if (isKeyword(c.peek(), 'INSERT', 'UPDATE', 'DELETE')) {
    throw new ParseError(`WITH before ${c.peek().upper} is not supported.`, c.peek(), 'A WITH here names queries for a SELECT.');
  }
  return { ctes, from: withToken.from };
}

export type ParseOutcome = { ok: true; ast: SelectStatement } | { ok: false; error: QueryError };

/** The SELECT-only entry point — every existing caller's contract, unchanged. A compound query is refused here. */
export function parse(sql: string, catalog?: Catalog): ParseOutcome {
  return runParse(sql, catalog, (c) => {
    if (c.atEnd()) throw new ParseError('Nothing to run — the query is empty.', c.peek());
    const ast = parseQuery(c);
    if (ast.kind === 'compound') {
      throw new ParseError(
        `This takes one SELECT, not a ${ast.ops[0]!.op.toUpperCase()}.`,
        ast.ops[0]!.span,
        'A UNION, INTERSECT or EXCEPT runs in the Playground.',
      );
    }
    return ast;
  });
}

export type QueryOutcome = { ok: true; ast: SelectStatement | CompoundStatement } | { ok: false; error: QueryError };

/** A SELECT or a compound of several (plan.md §27.5 S3) — for a caller that can show either, such as the parse tree. */
export function parseQueryStatement(sql: string, catalog?: Catalog): QueryOutcome {
  return runParse(sql, catalog, (c) => {
    if (c.atEnd()) throw new ParseError('Nothing to run — the query is empty.', c.peek());
    return parseQuery(c);
  });
}

/* -------------------------------------------------------------------------- */
/* DELETE                                                                      */
/* -------------------------------------------------------------------------- */

function parseDeleteBody(c: Cursor): DeleteStatement {
  const deleteToken = c.expectKeyword('DELETE', 'to begin a delete');
  c.expectKeyword('FROM', 'after DELETE');
  const from = parseTableRef(c);
  const where = parseOptionalWhere(c);
  refuseCorrelatedScalars(where, 'a DELETE');
  refuseCorrelatedIns(where, 'a DELETE');
  expectStatementEnd(c);

  const end = where?.span.to ?? from.span.to;
  return {
    kind: 'delete',
    from,
    ...(where === undefined ? {} : { where }),
    span: { from: deleteToken.from, to: end },
  };
}

/* -------------------------------------------------------------------------- */
/* INSERT                                                                      */
/* -------------------------------------------------------------------------- */

function parseInsertBody(c: Cursor): InsertStatement {
  const insertToken = c.expectKeyword('INSERT', 'to begin an insert');
  c.expectKeyword('INTO', 'after INSERT');
  const into = parseTableRef(c);

  let columns: InsertStatement['columns'];
  if (c.peek().type === 'lparen') {
    const parsed = parseParenList(c, 'column list', (cc) => {
      const token = cc.expectIdentifier('a column name');
      return { name: token.value, span: { from: token.from, to: token.to } };
    });
    columns = { names: parsed.items, span: { from: parsed.from, to: parsed.to } };
  }

  c.expectKeyword('VALUES', columns ? 'after the column list' : 'after the table name');
  const row = (): InsertValues => {
    const parsed = parseParenList(c, 'value list', parseLiteralValue);
    const span = { from: parsed.from, to: parsed.to };
    if (columns && columns.names.length !== parsed.items.length) {
      throw new ParseError(
        `${columns.names.length} column${columns.names.length === 1 ? '' : 's'} but ${
          parsed.items.length
        } value${parsed.items.length === 1 ? '' : 's'} — INSERT needs exactly one value per column.`,
        span,
      );
    }
    return { items: parsed.items, span };
  };
  const values = row();
  const more: InsertValues[] = [];
  while (c.peek().type === 'comma') {
    c.next();
    more.push(row());
  }

  expectStatementEnd(c);

  return {
    kind: 'insert',
    into,
    ...(columns === undefined ? {} : { columns }),
    values,
    ...(more.length === 0 ? {} : { more }),
    span: { from: insertToken.from, to: (more.at(-1) ?? values).span.to },
  };
}

/* -------------------------------------------------------------------------- */
/* UPDATE                                                                      */
/* -------------------------------------------------------------------------- */

function parseAssignment(c: Cursor): UpdateAssignment {
  const column = c.expectIdentifier('a column name');
  const eq = c.peek();
  if (eq.type !== 'operator' || eq.value !== '=') {
    c.guardScope(eq);
    throw new ParseError(`Expected \`=\` after the column name, found ${describe(eq)}.`, eq);
  }
  c.next();
  const value = parseExpr(c, true);
  return { column: column.value, columnSpan: { from: column.from, to: column.to }, value };
}

/** `SET assignment (',' assignment)*` — no parentheses, unlike INSERT's lists. */
function parseSetClause(c: Cursor): UpdateStatement['set'] {
  const first = parseAssignment(c);
  const assignments = [first];
  let last = first;
  while (c.peek().type === 'comma') {
    c.next();
    last = parseAssignment(c);
    assignments.push(last);
  }
  return { assignments, span: { from: first.columnSpan.from, to: last.value.span.to } };
}

function parseUpdateBody(c: Cursor): UpdateStatement {
  const updateToken = c.expectKeyword('UPDATE', 'to begin an update');
  const table = parseTableRef(c);
  c.expectKeyword('SET', 'after the table name');
  const set = parseSetClause(c);
  const where = parseOptionalWhere(c);
  refuseCorrelatedScalars(where, 'an UPDATE');
  for (const a of set.assignments) refuseCorrelatedScalars(a.value, 'an UPDATE');
  refuseCorrelatedIns(where, 'an UPDATE');
  for (const a of set.assignments) refuseCorrelatedIns(a.value, 'an UPDATE');
  expectStatementEnd(c);

  const end = where?.span.to ?? set.span.to;
  return {
    kind: 'update',
    table,
    set,
    ...(where === undefined ? {} : { where }),
    span: { from: updateToken.from, to: end },
  };
}

/* -------------------------------------------------------------------------- */
/* EXPLAIN                                                                     */
/* -------------------------------------------------------------------------- */

function parseExplainBody(c: Cursor): ExplainStatement {
  const explainToken = c.expectKeyword('EXPLAIN', 'to begin an explain');
  const analyze = isKeyword(c.peek(), 'ANALYZE') ? (c.next(), true) : false;

  const next = c.peek();
  if (next.type === 'eof' || next.type === 'semicolon') {
    throw new ParseError('Nothing to explain.', next.type === 'eof' ? explainToken : next, 'Follow EXPLAIN with a SELECT: `EXPLAIN SELECT * FROM users WHERE id = 5`.');
  }
  if (isKeyword(next, 'DELETE', 'INSERT', 'UPDATE')) {
    throw new ParseError(
      `EXPLAIN${analyze ? ' ANALYZE' : ''} of a ${next.upper} is not supported.`,
      next,
      analyze
        ? 'EXPLAIN ANALYZE runs what it explains, and running a write would perform it. EXPLAIN a SELECT.'
        : 'EXPLAIN takes a SELECT — a write is planned the same way, but not shown yet.',
    );
  }
  if (isKeyword(next, 'EXPLAIN')) {
    throw new ParseError('EXPLAIN cannot be nested.', next, 'One EXPLAIN, then the SELECT.');
  }

  const select = parseQuery(c);
  return { kind: 'explain', analyze, select, span: { from: explainToken.from, to: select.span.to } };
}

/* -------------------------------------------------------------------------- */
/* ANALYZE                                                                     */
/* -------------------------------------------------------------------------- */

/** The most buckets `ANALYZE … WITH n BUCKETS` builds a histogram with (plan.md §27.5 T5); PostgreSQL's own cap is 10,000. */
export const MAX_HISTOGRAM_BUCKETS = 100;

/**
 * Words the parser reads by their spelling in one place only, and so are not keywords: a column may still be called
 * `buckets`. `ANALYZE t WITH n BUCKETS` (plan.md §27.5 T5), `CREATE STATISTICS s (dependencies, ndistinct) ON …`
 * (plan.md §28.5 Q1) and a `CASE` (plan.md §30 E5) are where.
 */
export const CONTEXTUAL_WORDS: ReadonlySet<string> = new Set(['WITH', 'BUCKETS', 'STATISTICS', 'DEPENDENCIES', 'NDISTINCT', 'MCV', 'MATERIALIZED', 'RECURSIVE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END']);

function parseAnalyzeBody(c: Cursor): AnalyzeStatement {
  const analyzeToken = c.expectKeyword('ANALYZE', 'to begin an analyze');
  const table = parseTableRef(c);
  // `WITH n BUCKETS` (plan.md §27.5 T5) — neither word is a keyword anywhere else, so both are read as words here.
  const word = (token: ReturnType<Cursor['peek']>, upper: string) =>
    CONTEXTUAL_WORDS.has(upper) && token.type === 'identifier' && token.upper === upper;
  if (word(c.peek(), 'WITH')) {
    c.next();
    const count = c.peek();
    if (count.type !== 'number' || count.value.includes('.')) {
      throw new ParseError(`Expected a whole number of buckets after WITH, found ${describe(count)}.`, count, 'For example: ANALYZE transactions WITH 20 BUCKETS');
    }
    const buckets = Number(count.value);
    if (buckets < 1 || buckets > MAX_HISTOGRAM_BUCKETS) {
      throw new ParseError(`A histogram has between 1 and ${String(MAX_HISTOGRAM_BUCKETS)} buckets, not ${count.value}.`, count);
    }
    c.next();
    const end = c.peek();
    if (!word(end, 'BUCKETS')) throw new ParseError(`Expected BUCKETS after the bucket count, found ${describe(end)}.`, end);
    c.next();
    expectStatementEnd(c);
    return { kind: 'analyze', table, buckets, span: { from: analyzeToken.from, to: end.to } };
  }
  expectStatementEnd(c);
  return { kind: 'analyze', table, span: { from: analyzeToken.from, to: table.span.to } };
}

/* -------------------------------------------------------------------------- */
/* CREATE STATISTICS                                                           */
/* -------------------------------------------------------------------------- */

/** The extended statistics kinds PostgreSQL has; QueryLens builds the first two (plan.md §28.5 Q1). */
const STATISTICS_KINDS = ['dependencies', 'ndistinct', 'mcv'] as const;

/** `CREATE STATISTICS name [(kind [, kind])] ON column, column FROM table` (plan.md §28.5 Q1). */
function parseCreateStatisticsBody(c: Cursor): CreateStatisticsStatement {
  const createToken = c.expectKeyword('CREATE', 'to begin CREATE STATISTICS');
  c.next(); // STATISTICS, already seen by the caller
  const nameToken = c.peek();
  if (nameToken.type !== 'identifier') {
    throw new ParseError(`Expected a name for the statistics after CREATE STATISTICS, found ${describe(nameToken)}.`, nameToken, 'For example: CREATE STATISTICS dept_office ON department, office FROM employees');
  }
  c.next();
  const kinds: CreateStatisticsStatement['kinds'] = [];
  if (c.peek().type === 'lparen') {
    c.next();
    for (;;) {
      const kind = c.peek();
      const word = kind.value.toLowerCase();
      if (kind.type !== 'identifier' || !(STATISTICS_KINDS as readonly string[]).includes(word)) {
        throw new ParseError(
          `Expected dependencies, ndistinct or mcv, found ${describe(kind)}.`,
          kind,
          'A statistics object holds dependencies (how far one column fixes the other), ndistinct (how many distinct pairs), or mcv (the most common pairs).',
        );
      }
      c.next();
      const k = word as (typeof STATISTICS_KINDS)[number];
      if (!kinds.includes(k)) kinds.push(k);
      if (c.peek().type === 'comma') {
        c.next();
        continue;
      }
      const close = c.peek();
      if (close.type !== 'rparen') throw new ParseError(`Expected \`)\` after the statistics kinds, found ${describe(close)}.`, close);
      c.next();
      break;
    }
  }
  c.expectKeyword('ON', 'before the columns the statistics cover');
  const columns: { name: string; span: Span }[] = [];
  for (;;) {
    const column = c.expectIdentifier('a column name');
    columns.push({ name: column.value, span: { from: column.from, to: column.to } });
    if (c.peek().type !== 'comma') break;
    c.next();
  }
  if (columns.length !== 2) {
    const at = columns[2] ?? columns[0]!;
    throw new ParseError(
      `QueryLens's extended statistics cover exactly two columns, not ${String(columns.length)}.`,
      at.span,
      'Name two columns that move together: ON department, office.',
    );
  }
  if (columns[0]!.name === columns[1]!.name) {
    const at = columns[1]!;
    throw new ParseError('The two columns must be different.', at.span);
  }
  c.expectKeyword('FROM', 'before the table the statistics are on');
  const table = parseTableRef(c);
  expectStatementEnd(c);
  return {
    kind: 'createStatistics',
    name: nameToken.value,
    kinds: kinds.length === 0 ? [...STATISTICS_KINDS] : STATISTICS_KINDS.filter((k) => kinds.includes(k)),
    columns: [columns[0]!, columns[1]!],
    table,
    span: { from: createToken.from, to: table.span.to },
  };
}

export type StatementOutcome = { ok: true; ast: Statement } | { ok: false; error: QueryError };

/**
 * The broader entry point: SELECT, DELETE, INSERT or UPDATE, dispatched on
 * the first keyword. `runQuery.ts` uses this one; every SELECT-only caller
 * keeps using `parse`. Each takes the caller's tables as `catalog`, to look a join's plain column names up in.
 */
export function parseStatement(sql: string, catalog?: Catalog): StatementOutcome {
  return runParse(sql, catalog, (c) => {
    if (c.atEnd()) throw new ParseError('Nothing to run — the query is empty.', c.peek());
    const first = c.peek();
    if (first.type === 'keyword' && first.upper === 'EXPLAIN') return parseExplainBody(c);
    if (first.type === 'keyword' && first.upper === 'ANALYZE') return parseAnalyzeBody(c);
    const second = c.peekAt(1);
    if (first.type === 'keyword' && first.upper === 'CREATE' && second.type === 'identifier' && second.upper === 'STATISTICS') {
      return parseCreateStatisticsBody(c);
    }
    if (first.type === 'keyword' && first.upper === 'DELETE') return parseDeleteBody(c);
    if (first.type === 'keyword' && first.upper === 'INSERT') return parseInsertBody(c);
    if (first.type === 'keyword' && first.upper === 'UPDATE') return parseUpdateBody(c);
    return parseQuery(c);
  });
}

/* -------------------------------------------------------------------------- */

function runParse<T>(sql: string, catalog: Catalog | undefined, body: (c: Cursor) => T): { ok: true; ast: T } | { ok: false; error: QueryError } {
  let tokens: Token[] = [];
  try {
    tokens = tokenize(sql);
    return { ok: true, ast: body(makeCursor(tokens, sql, catalog)) };
  } catch (err) {
    if (err instanceof ParseError || err instanceof TokenizeError) {
      const hint = err.hint ?? syntaxHint(tokens, err.from, err.message);
      return {
        ok: false,
        error: {
          message: err.message,
          from: err.from,
          to: err.to,
          ...(hint === undefined ? {} : { hint }),
        },
      };
    }
    throw err;
  }
}
