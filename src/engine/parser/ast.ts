import type { SqlValue } from '../types.ts';
import type { ArithOp } from '../value.ts';
import type { ScalarFn } from '../functions.ts';
import { aggregateKeyOf, exprToSql } from './print.ts';
export { aggregateKeyOf, tableRefSql } from './print.ts';

export interface Span {
  from: number;
  to: number;
}

/**
 * The comparison operators. plan.md §4, widened by §23.1's leaf-chaining range
 * scans: `BETWEEN lo AND hi` is not its own operator — the parser desugars it
 * to `col >= lo AND col <= hi` at parse time, so `<=`/`>=` are the only new
 * surface there. `<>` is not-equal (`!=` is accepted and normalised to it,
 * plan.md §25.4 B1): never an index equality or range, so it is a filter.
 */
export type CompareOp = '=' | '<>' | '<' | '>' | '<=' | '>=';

/**
 * `table` is set only by a qualified reference (`authors.id`) — v0 requires
 * one whenever a query joins two tables (plan.md §22.2), so a bare `column`
 * reference alone can never be ambiguous. A single-table query may still
 * qualify redundantly (`SELECT users.id FROM users`), validated against the
 * one table in scope.
 *
 * A predicate is a tree of these (plan.md §25.4 B1). `and`, `or` and `not`
 * combine truth values under SQL's three-valued logic — `null` from `evaluate.ts`
 * is UNKNOWN, and only TRUE passes a filter. `isNull` is the one test that is
 * never UNKNOWN; `in` and `like` are UNKNOWN when their operand is NULL.
 */
export type Expr =
  | { kind: 'column'; name: string; table?: string; span: Span }
  /**
   * `scalarSubquery` marks a literal that was a scalar subquery (plan.md §27.5 S6) until `resolveStatementSubqueries`
   * ran it — its source text, so the plan can say where the value came from while planning it as the constant it is.
   */
  | { kind: 'literal'; value: SqlValue; raw: string; scalarSubquery?: string; span: Span }
  | { kind: 'compare'; op: CompareOp; left: Expr; right: Expr; span: Span }
  | { kind: 'and'; left: Expr; right: Expr; span: Span }
  | { kind: 'or'; left: Expr; right: Expr; span: Span }
  | { kind: 'not'; operand: Expr; span: Span }
  /** `x IS NULL` / `x IS NOT NULL` (`negated`). TRUE or FALSE, never UNKNOWN. */
  | { kind: 'isNull'; operand: Expr; negated: boolean; span: Span }
  /**
   * `x [NOT] IN (a, b, …)` — `items` are literals or columns; or `x [NOT] IN (SELECT …)` (plan.md §25.4 C3 slice
   * c), which `subquery` names instead. `items` starts empty when `subquery` is present: `resolveStatementSubqueries`
   * (`src/engine/subquery.ts`) runs the subquery exactly once, before the outer query is planned, and replaces
   * `items` with the resolved values as ordinary literals — so the cost model, the executor, and every rewrite
   * rule in `optimize.ts` never have to know a subquery was ever involved; they only ever see a plain literal
   * list, exactly as they always have. `subquery` itself survives that rewrite too, so the parse-stage narration —
   * which runs *before* the rewrite — can still show the query exactly as written.
   */
  | { kind: 'in'; operand: Expr; items: Expr[]; subquery?: InSubquery; negated: boolean; span: Span }
  /** `x [NOT] LIKE 'pattern'` — `%` any run, `_` one character, case-sensitive, no escape character. */
  | { kind: 'like'; operand: Expr; pattern: Expr; negated: boolean; span: Span }
  /**
   * `a + b`, `a - b`, `a * b`, `a / b`, `a % b` (plan.md §25.4 B1b) — a *value*,
   * not a truth value: NULL in, NULL out; `x / 0` is NULL; whole-number `/`
   * truncates. See `value.ts`. A comparison, `SELECT` item or `SET` value can hold one.
   */
  | { kind: 'arith'; op: ArithOp; left: Expr; right: Expr; span: Span }
  /** Unary minus on anything that is not a plain numeric literal (`-5` is folded to a literal at parse time). */
  | { kind: 'neg'; operand: Expr; span: Span }
  /** `a || b` (plan.md §30 E5): the two as text, joined. NULL on either side is NULL. */
  | { kind: 'concat'; left: Expr; right: Expr; span: Span }
  /** `UPPER(x)`, `COALESCE(a, b)` (plan.md §30 E5): one value from the values in `args`. See `functions.ts`. */
  | { kind: 'call'; fn: ScalarFn; args: Expr[]; span: Span }
  /**
   * `CASE [operand] WHEN … THEN … [ELSE …] END` (plan.md §30 E5): the `then` of the first branch that holds, or `otherwise`,
   * or NULL. With an `operand`, a branch holds when its `when` equals it; without one, when its `when` is TRUE. UNKNOWN
   * is neither, so a NULL operand equals no branch. Branches after the one that holds are not evaluated.
   */
  | { kind: 'case'; operand?: Expr; branches: CaseBranch[]; otherwise?: Expr; span: Span }
  /**
   * An aggregate call inside a `HAVING` predicate (plan.md §25.4 B2) — `COUNT(*) > 1`. It is a *reference to a
   * value the aggregate operator computes per group*: at run time it reads the group row's `key`
   * (`aggregateKeyOf`). Only the parser's HAVING context produces one; a WHERE with an aggregate is an error.
   */
  | { kind: 'aggregate'; fn: AggregateFn; arg: AggregateArg; span: Span }
  /**
   * `EXISTS (SELECT … FROM t [WHERE …])` (plan.md §27.5 S1): TRUE when the subquery finds at least one row — never
   * UNKNOWN. `NOT EXISTS` is a `not` around one. Its subquery is a scope of its own, so `childrenOf` does not enter
   * it: its `WHERE` may name the outer query's tables (a *correlated* subquery), and every column there is qualified.
   * Only a part of a SELECT's `WHERE` joined by `AND` may be one; `resolveExists` (`src/engine/exists.ts`) turns each
   * into a semi-join or an anti-join before planning, or — when nothing correlates it — runs it once and records
   * what it found in `resolved`, keeping the node (as `IN (subquery)` keeps its `subquery`) so the plan can still
   * say what ran.
   */
  /**
   * `written` is set when the EXISTS is not what was typed but what a correlated `[NOT] IN (subquery)` became (plan.md
   * §29.5 V1, `correlatedIn.ts`): the conjunct as written, for the plan's narration.
   */
  | { kind: 'exists'; subquery: ExistsSubquery; resolved?: boolean; written?: Expr; span: Span }
  /**
   * `(SELECT one_column FROM …)` used as a value (plan.md §27.5 S6): `price > (SELECT AVG(price) FROM products)`.
   * Uncorrelated by construction — `select` is a whole query of its own, parsed in its own scope, so like `exists`
   * it has no children here. It runs exactly once, before planning (`resolveStatementSubqueries`), and becomes the
   * literal it returned — NULL for no row, an error for more than one. `sql` is its source text, for printing.
   */
  | {
      kind: 'scalar';
      select: SelectStatement;
      sql: string;
      span: Span;
      /**
       * Set by `correlated.ts` on a *correlated* one (plan.md §28.5 Q4) — one whose `WHERE` names the outer query's
       * table: the row key an `Apply` or `GroupJoin` stores its value under, for each outer row, which is where this
       * node reads it from. Absent on an uncorrelated one, which runs once before planning (S6).
       */
      applied?: string;
    };

/** One `WHEN … THEN …` of a `CASE`. */
export interface CaseBranch {
  when: Expr;
  then: Expr;
}

/**
 * The subquery inside `EXISTS (…)` (plan.md §27.5 S1): `SELECT * | value | column FROM table [WHERE expr]`. What it
 * selects never matters — EXISTS asks only whether a row comes back — so `select` is kept as written, for display.
 * `where`'s columns are all qualified (the parser requires it: the subquery can see its own table and the outer
 * query's), which is how a reference says whether it is the subquery's own column or a correlated one.
 */
export interface ExistsSubquery {
  select: string;
  from: TableRef;
  where?: Expr;
  span: Span;
}

/**
 * A correlated `[NOT] EXISTS`, as planning sees it (plan.md §27.5 S1) — derived by `resolveExists`, never written by
 * the parser. `semi` keeps an outer row that has at least one match; `anti` keeps one that has none. The key is the
 * subquery's first equality between one of its own columns (`innerColumn`) and an outer one (`outerTable`.
 * `outerColumn`); `innerFilter` is the rest of its `WHERE` that names only its own table (unqualified, for its scan);
 * `residual` is whatever else names both sides (qualified, checked on each candidate pair).
 */
export interface SemiJoinClause {
  kind: 'semi' | 'anti';
  table: TableRef;
  outerTable: string;
  outerColumn: string;
  innerColumn: string;
  innerFilter?: Expr;
  residual?: Expr;
  /** The `EXISTS` (or `NOT EXISTS`) as written, for the plan's narration. */
  source: Expr;
  /**
   * Set when what was written was a correlated `IN` or `NOT IN` (plan.md §29.5 V1, `correlatedIn.ts`), which `source`
   * then is: the narration says what it was rewritten into, and for `NOT IN` why the anti-join has a NULL rule.
   */
  written?: 'in' | 'not-in';
}

/**
 * A correlated scalar subquery, as planning sees it (plan.md §28.5 Q4) — derived by `resolveCorrelated`, never written
 * by the parser. `(SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id)`: the subquery reads one table, `table`,
 * and correlates through one equality between its own `innerColumn` and the outer `outerTable`.`outerColumn`; the rest
 * of its `WHERE`, `innerFilter`, names only its own table (unqualified). It returns, per outer row, an aggregate over
 * its matching rows — or the one column of its one matching row, where two are an error. `key` is the row key its value
 * is stored under, which the scalar node reads (`applied`).
 */
export interface ApplyClause {
  key: string;
  table: TableRef;
  innerColumn: string;
  outerTable: string;
  outerColumn: string;
  innerFilter?: Expr;
  value: { fn: AggregateFn; arg: AggregateArg } | { fn: null; column: string };
  /** The subquery's text, whitespace collapsed, as written — for the plan's narration. */
  sql: string;
  /** Every column it names, each with the table it is on — what `runQuery.ts` checks against the tables. */
  columns: { name: string; table: string; span: Span }[];
  span: Span;
}

/**
 * What an aggregate reads: `*` (only `COUNT`) or one column — each distinct non-NULL value of it once, with `distinct`
 * (`COUNT(DISTINCT x)`, plan.md §27.5 S5). The quantifier belongs to the argument, as in SQL's own grammar, so every
 * key printed from an argument (`aggregateKeyOf`) carries it.
 */
export type AggregateArg =
  | { kind: 'star'; span: Span }
  | { kind: 'column'; name: string; table?: string; distinct?: boolean; span: Span };


/** The aggregate functions v0 supports (plan.md §22.2). */
export type AggregateFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';

/** One entry of a SELECT list: a plain column, or an aggregate call over one. */
export type SelectItem =
  | { kind: 'column'; name: string; table?: string; span: Span }
  /**
   * A computed column (plan.md §25.4 B1b): `price * qty`, `age > 30`, or a
   * plain column given an `AS` alias. Its result column is named by `alias`,
   * or by the expression's own canonical SQL text. With `GROUP BY` or an
   * aggregate, only a grouped column may be renamed; computing there is not
   * supported yet.
   */
  | { kind: 'expression'; expr: Expr; alias?: string; span: Span }
  | {
      kind: 'aggregate';
      fn: AggregateFn;
      /** `*` only appears on `COUNT` — every other function needs a real column. */
      arg: AggregateArg;
      /** `COUNT(*) AS n` (plan.md §30 E2): the result column's name, instead of the call's own text. */
      alias?: string;
      span: Span;
    };

/** A qualified reference's row key — `authors.id` — or the bare name when unqualified. */
export function columnKey(ref: { name: string; table?: string }): string {
  return ref.table ? `${ref.table}.${ref.name}` : ref.name;
}

/** A SELECT item's name in the result — its alias, its own name, or e.g. `COUNT(*)`, `SUM(age)`. */
export function selectItemKey(item: SelectItem): string {
  if (item.kind === 'column') return columnKey(item);
  if (item.kind === 'expression') return item.alias ?? exprToSql(item.expr);
  return item.alias ?? aggregateKeyOf(item.fn, item.arg);
}

export type SelectList =
  | { kind: 'star'; span: Span }
  | { kind: 'columns'; items: SelectItem[]; span: Span };

/**
 * A table a statement names. `name` is the name it goes by *in this query* — what its columns are qualified with
 * and what the plan calls it. With an alias (plan.md §27.5 S7: `FROM employees AS e`, or `FROM employees e`) that is
 * the alias, and `source` is the stored table it reads; so a table can appear twice under two names (a self-join),
 * and everything that only scopes — qualifiers, the plan, the joined row's keys — never needs to know.
 */
export interface TableRef {
  name: string;
  /** The stored table, when `name` is an alias for it (plan.md §27.5 S7). */
  source?: string;
  /**
   * A subquery in `FROM` (plan.md §28.5 Q3): `FROM (SELECT …) AS name`, read under `name`. `derived.ts` resolves it
   * before anything else looks at the query — inlined into it, or run first into a table of its own — so nothing past
   * that ever sees one.
   */
  derived?: DerivedTable;
  span: Span;
}

/** What a subquery in `FROM` holds (plan.md §28.5 Q3): its SELECT, and the names its columns go by, if written. */
export interface DerivedTable {
  select: SelectStatement;
  /** Its source text, whitespace collapsed, for the plan's narration. */
  sql: string;
  /** `AS name (a, b)`: the result's columns renamed, by position. */
  columnNames?: string[];
}

/**
 * One named query of a `WITH` (plan.md §28.5 Q3): `name [(a, b)] AS [[NOT] MATERIALIZED] (SELECT …)`. `materialized`
 * is what was written — `true`, `false` for `NOT MATERIALIZED`, absent for neither — and `derived.ts` decides from it,
 * and from how often and where the query names it, whether it is inlined or run first.
 */
export interface CommonTableExpression {
  name: string;
  select: SelectStatement;
  columnNames?: string[];
  materialized?: boolean;
  /** The name as written, for the plan's narration and an error's highlight. */
  nameSpan: Span;
  span: Span;
}

/** The stored table a reference reads — its own name, or what its alias stands for (plan.md §27.5 S7). */
export function baseTableOf(ref: TableRef): string {
  return ref.source ?? ref.name;
}

/**
 * `SELECT column FROM table [WHERE expr]` — the only shape `IN`'s subquery form accepts (plan.md §25.4 C3 slice
 * c, closing C3): exactly one plain column, no `JOIN`/`GROUP BY`/`HAVING`/`ORDER BY`/`LIMIT`/`DISTINCT`/aggregate
 * — none of those would change *which* values end up in the set `IN` tests membership against, since the result
 * is always collapsed to a set of one column's values. Always uncorrelated, not by a special check but by
 * construction: `where`'s own columns are validated the same "no table name needed" way a bare non-join query's
 * always are (`checkJoinValidity`, called with `from` as the only known table) — there is no shared scope with
 * the outer query at all for a column here to name.
 */
export interface InSubquery {
  column: { name: string; span: Span };
  from: TableRef;
  where?: Expr;
  /**
   * Its `WHERE` names a table of the query around it (plan.md §29.5 V1): it cannot run once, first, and is rewritten
   * into a correlated `[NOT] EXISTS` (`correlatedIn.ts`), which the planner runs as a semi- or anti-join. Its own
   * columns keep whatever qualifier they were written with; the outer ones always have theirs.
   */
  correlated?: true;
  span: Span;
}

/**
 * `[INNER | LEFT [OUTER]] JOIN table ON t1.col = t2.col` (plan.md §22.2, `LEFT` since §25.4 C3; `RIGHT`, `FULL` and
 * `CROSS` since §27.5 S4). `on` is always a single equality between one qualified column from each side — checked at
 * parse time (`splitJoinCondition`), so the planner never has to — and absent only on a cross join. `ORDER BY`, `GROUP BY`, `HAVING` and aggregates
 * all work over the joined rows (plan.md §26 Feature 1, slices b and c), each column qualified.
 *
 * A `SelectStatement` may chain several of these (plan.md §25.4 C3 slice b), left-deep: `FROM a JOIN b ON … JOIN c
 * ON …` joins `c` to whatever `a ⋈ b` produced, never to `a` and `b` independently. Each one's `on` names the table
 * it introduces on one side and *some* table already in the query — `from`, or an earlier `JOIN` — on the other;
 * `parseSelectBody`'s loop checks this as each is parsed, since only it knows the running set of table names so far.
 */
export interface JoinClause {
  table: TableRef;
  /** The equality the join matches on — absent exactly for a cross join, which keeps every pair (plan.md §27.5 S4). */
  on?: Extract<Expr, { kind: 'compare' }>;
  /**
   * What else `ON` asks for, after `on` (plan.md §30 E4), every column qualified: checked on each pair whose keys match,
   * before either row counts as matched. In an outer join that is not what the same condition in `WHERE` does.
   */
  residual?: Expr;
  /**
   * `LEFT [OUTER] JOIN`: every row on the other side of this join survives, NULL-padded when nothing on `table` matched
   * it. `RIGHT [OUTER]` (plan.md §27.5 S4) keeps every row of `table` the same way, and `FULL [OUTER]` both; `CROSS`
   * (or a comma in `FROM`) pairs every row with every row, with no `ON`. Absent for a bare `JOIN` or an explicit
   * `INNER JOIN` — the original, still-default inner-join shape.
   */
  joinType?: 'left' | 'right' | 'full' | 'cross';
  /** `FROM a, b` — a cross join written with a comma, as a textbook writes one (plan.md §27.5 S4). */
  comma?: boolean;
  span: Span;
}

/**
 * `GROUP BY col [, col ...]` (plan.md §22.2). No `HAVING` — v0 doesn't have
 * it (same scope line as always: the plumbing to filter *after* aggregation
 * is a different predicate evaluator, not this one).
 */
export interface GroupByClause {
  /** `table` is set for a qualified column — required in a query with a `JOIN` (plan.md §26 Feature 1, slice c),
   *  whose rows are keyed `table.column`: `columnKey` of each is the key the aggregate groups on. */
  columns: { name: string; table?: string; span: Span }[];
  span: Span;
}

export interface SelectStatement {
  kind: 'select';
  select: SelectList;
  /** `SELECT DISTINCT` (plan.md §25.4 B2): drop repeated rows from the result. NULLs count as equal. */
  distinct?: boolean;
  from: TableRef;
  /** Chained left-deep (plan.md §25.4 C3 slice b): absent for no `JOIN`, otherwise one entry per `JOIN` clause, in
   *  source order — never an empty array. */
  joins?: JoinClause[];
  where?: Expr;
  groupBy?: GroupByClause;
  /**
   * `HAVING predicate` (plan.md §25.4 B2) — a filter on the *groups*, after aggregation, so it may test
   * aggregates (`COUNT(*) > 1`) and grouped columns. Only with `GROUP BY` or an aggregate `SELECT` list.
   */
  having?: Expr;
  /**
   * `ORDER BY key [ASC|DESC] [, key …]`. In a grouping query (plan.md §26 Feature 1, slice a) it sorts the
   * *groups*, so each key is a grouped column or an aggregate, and the Sort sits above the aggregate.
   */
  orderBy?: OrderByClause;
  /** `LIMIT n [OFFSET m]` — non-negative whole numbers, checked at parse time. */
  limit?: LimitClause;
  /**
   * Each correlated `[NOT] EXISTS` the `WHERE` held, in source order (plan.md §27.5 S1) — set by `resolveExists`
   * after parsing, never by the parser, with those conjuncts removed from `where`. Planned after every `JOIN`.
   */
  semiJoins?: SemiJoinClause[];
  /**
   * Each correlated scalar subquery the SELECT list and `WHERE` held, in source order (plan.md §28.5 Q4) — set by
   * `resolveCorrelated` after parsing, never by the parser. Planned after the `WHERE` conjuncts that read none of them,
   * and before `applyFilter`, the ones that do.
   */
  applies?: ApplyClause[];
  /** The `WHERE` conjuncts that read a correlated subquery's value (plan.md §28.5 Q4), moved out of `where`. */
  applyFilter?: Expr;
  /**
   * `FOR UPDATE` or `FOR SHARE` (plan.md §28.5 Q5): a *locking read*. In a schedule it locks what it reads — X or S,
   * and under InnoDB's next-key locking the gaps too — and under versions it reads the latest committed rows rather
   * than its snapshot. With one session, as in the Playground, there is no one to lock out, and it reads as a plain
   * `SELECT`. Only on a plain query of one table: no `JOIN`, grouping, aggregate or `DISTINCT`.
   */
  lock?: LockingClause;
  /**
   * `WITH name AS (SELECT …), … SELECT …` (plan.md §28.5 Q3): the named queries this SELECT may read as tables, in the
   * order written — each may read the ones before it. Not recursive. Resolved by `derived.ts` before planning.
   */
  with?: CommonTableExpression[];
  span: Span;
}

export interface LockingClause {
  mode: 'update' | 'share';
  span: Span;
}

export interface LimitClause {
  value: number;
  /**
   * `OFFSET m` (plan.md §25.4 B1c): skip the first `m` rows of the (ordered)
   * result before the `LIMIT` counts. Only ever present beside a `LIMIT`, as in
   * SQLite. The span of the whole clause takes it in.
   */
  offset?: number;
  span: Span;
}

/** One key of an `ORDER BY`: what to sort by, and which way. */
export interface OrderKey {
  /**
   * The row key the Sort reads: a column's name — `table.column` in a query with a `JOIN`, whose rows are keyed
   * that way (plan.md §26 Feature 1, slice b) — or an aggregate's canonical text (`SUM(amount)`).
   */
  column: string;
  /** The table a qualified column names; set exactly when the query has a `JOIN`. */
  table?: string;
  direction: 'asc' | 'desc';
  /**
   * `ORDER BY COUNT(*) DESC` (plan.md §26 Feature 1, slice a): the aggregate, when the key is one. The aggregate
   * computes it per group like any other — selected or not — and `column` is its key.
   */
  aggregate?: Extract<Expr, { kind: 'aggregate' }>;
  /**
   * Set when `column` is a name the SELECT list gives with `AS` (plan.md §30 E2), not a stored column: `SELECT a * b AS
   * total … ORDER BY total`. Such a name wins over a stored column of the same name, as in the standard, PostgreSQL and
   * SQLite. `sortSpecOf` looks the item up when the plan is built, by which time any subquery in it has been resolved.
   */
  output?: true;
  span: Span;
}

/** `ORDER BY key [ASC|DESC] [, key …]`: the first key, whose `span` is the whole clause, keyword included. */
export interface OrderByClause extends OrderKey {
  /** The keys after the first, in order: each decides only between rows equal on every key before it. */
  thenBy?: OrderKey[];
}

/** Every key of an `ORDER BY`, or of a plan's `Sort`, the first one first. */
export function sortKeysOf<K>(first: K & { thenBy?: readonly K[] }): K[] {
  return [first, ...(first.thenBy ?? [])];
}

/** The keys in words, for the narration: "`age` descending, then `name` ascending". */
export function sortKeysText(first: SortKey & { thenBy?: readonly SortKey[] }, quote = '`'): string {
  return sortKeysOf<SortKey>(first)
    .map((k) => `${quote}${k.column}${quote} ${k.direction === 'asc' ? 'ascending' : 'descending'}`)
    .join(', then ');
}

/**
 * What a sort needs of a key: the row key it reads, and which way. `expr` is set for a computed SELECT item, whose value
 * is worked out from the row, the Project being above the Sort; `column` is then its text.
 */
export type SortKey = Pick<OrderKey, 'column' | 'direction'> & { expr?: Expr };

/** The item a SELECT list names `name` with `AS`. */
export function itemNamed(select: SelectList | undefined, name: string): Exclude<SelectItem, { kind: 'column' }> | undefined {
  if (select?.kind !== 'columns') return undefined;
  return select.items.find((item): item is Exclude<SelectItem, { kind: 'column' }> => item.kind !== 'column' && item.alias === name);
}

/** The key a SELECT item's value is under in the rows below the Project, or `null` when the Project computes it. */
export function sourceKeyOf(item: SelectItem): string | null {
  if (item.kind === 'column') return columnKey(item);
  if (item.kind === 'aggregate') return aggregateKeyOf(item.fn, item.arg);
  return item.expr.kind === 'column' ? columnKey(item.expr) : null;
}

/** An `ORDER BY` as a plan's `Sort` holds it: each key as the rows below the Project have it. */
export function sortSpecOf(orderBy: OrderByClause, select?: SelectList): SortKey & { thenBy?: SortKey[] } {
  const resolve = ({ column, direction, output }: OrderKey): SortKey => {
    const item = output ? itemNamed(select, column) : undefined;
    if (!item) return { column, direction };
    const source = sourceKeyOf(item);
    if (source !== null) return { column: source, direction };
    const { expr } = item as Extract<SelectItem, { kind: 'expression' }>;
    return { column: exprToSql(expr), direction, expr };
  };
  return { ...resolve(orderBy), ...(orderBy.thenBy ? { thenBy: orderBy.thenBy.map(resolve) } : {}) };
}

/** An `ORDER BY` above the Project, where each row is keyed by the SELECT list's own names: a sort-based DISTINCT's. */
export function outputSortSpecOf(orderBy: OrderByClause, select: SelectList): SortKey & { thenBy?: SortKey[] } {
  const resolve = ({ column, direction, output }: OrderKey): SortKey => {
    const item = !output && select.kind === 'columns' ? select.items.find((i) => sourceKeyOf(i) === column) : undefined;
    return { column: item ? selectItemKey(item) : column, direction };
  };
  return { ...resolve(orderBy), ...(orderBy.thenBy ? { thenBy: orderBy.thenBy.map(resolve) } : {}) };
}

/**
 * `DELETE FROM table [WHERE expr]` (plan.md §22.2, the write path). Shares
 * `TableRef`/`Expr` with `SelectStatement` — a delete's WHERE is the same
 * predicate grammar, found the same way.
 */
export interface DeleteStatement {
  kind: 'delete';
  from: TableRef;
  where?: Expr;
  span: Span;
}

/**
 * `INSERT INTO table [(col, col, ...)] VALUES (value, value, ...)` (plan.md
 * §22.2, the write path's second statement). Values are literals only — v0
 * has no expressions or subqueries in a `VALUES` list. `more` holds the rows
 * after the first (plan.md §30 E3): all of them go in, or none. Omitting the column list means every column, in
 * table order, same as standard SQL.
 */
export interface InsertColumnList {
  names: { name: string; span: Span }[];
  span: Span;
}

export interface InsertValues {
  items: Extract<Expr, { kind: 'literal' }>[];
  span: Span;
}

export interface InsertStatement {
  kind: 'insert';
  into: TableRef;
  /** Explicit column list, if given. Omitted means every column, in table order. */
  columns?: InsertColumnList;
  values: InsertValues;
  /** The rows after the first, in the order written. Absent when there is one. */
  more?: InsertValues[];
  span: Span;
}

/** Every row an `INSERT` gives, in the order written. */
export const insertRowsOf = (ast: InsertStatement): InsertValues[] => [ast.values, ...(ast.more ?? [])];

/**
 * `UPDATE table SET col = value [, col = value ...] [WHERE expr]` (plan.md
 * §22.2, the write path's third and last statement). Assignment values are
 * literals only, same as `INSERT`'s `VALUES` — no expressions, no reading
 * one column to set another.
 */
export interface UpdateAssignment {
  column: string;
  columnSpan: Span;
  /**
   * Any expression (plan.md §25.4 B1b) — `SET n = n + 1` reads the row *as it
   * was before this statement*, for every assignment in the list.
   */
  value: Expr;
}

export interface UpdateStatement {
  kind: 'update';
  table: TableRef;
  set: { assignments: UpdateAssignment[]; span: Span };
  where?: Expr;
  span: Span;
}

/**
 * `EXPLAIN [ANALYZE] SELECT …` (plan.md §25.4 B6): show the plan for a query,
 * with the cost model's estimate for every operator. Plain `EXPLAIN` plans and
 * optimises but never executes; `ANALYZE` runs the query for real and puts the
 * executor's actual row count beside each estimate. SELECT only — an
 * `EXPLAIN ANALYZE` of a write would perform it.
 */
export interface ExplainStatement {
  kind: 'explain';
  analyze: boolean;
  /** The query explained: one SELECT, or a compound of several (plan.md §27.5 S3). */
  select: SelectStatement | CompoundStatement;
  span: Span;
}

/** The three set operators (plan.md §27.5 S3): ∪, ∩ and −. */
export type SetOperator = 'union' | 'intersect' | 'except';

/**
 * `SELECT … UNION [ALL] SELECT … [ORDER BY col] [LIMIT n [OFFSET m]]` (plan.md §27.5 S3) — two or more SELECTs combined
 * left to right: `ops[i]` joins `members[i + 1]` to everything before it, so `a UNION b EXCEPT c` is `(a ∪ b) − c`.
 * Every member returns the same number of columns, matched by position; the result's columns are named by the first
 * member. `ORDER BY` and `LIMIT` belong to the whole result, written after the last member, and none of the members
 * may have its own. `ALL` keeps duplicates — on `UNION` only; without it every operator returns each row once, NULLs
 * counted equal. `INTERSECT` never shares a query with `UNION` or `EXCEPT` (the standard binds it tighter, SQLite
 * reads them left to right), which the parser refuses rather than choose.
 */
export interface CompoundStatement {
  kind: 'compound';
  members: SelectStatement[];
  ops: { op: SetOperator; all: boolean; span: Span }[];
  /** Columns of the result — ones the first member names — to sort the combined rows by. */
  orderBy?: OrderByClause;
  limit?: LimitClause;
  span: Span;
}

/**
 * `ANALYZE table` (plan.md §25.4 C1): scan `table` for real and store what it finds as its statistics — distinct
 * counts, null fractions, most-common values, a histogram, correlation — for the cost model to read on every
 * later query, in place of scanning the live rows itself. Not `EXPLAIN ANALYZE`, which runs a query for real and
 * shows actual beside estimate; this *is* what makes an estimate possible in the first place.
 */
export interface AnalyzeStatement {
  kind: 'analyze';
  table: TableRef;
  /** `WITH n BUCKETS` (plan.md §27.5 T5, MySQL's phrase): how many buckets each histogram gets. Absent: the default. */
  buckets?: number;
  span: Span;
}

/**
 * `CREATE STATISTICS name [(dependencies, ndistinct, mcv)] ON a, b FROM table` (plan.md §28.5 Q1), PostgreSQL's spelling: an
 * extended statistics object over two of the table's columns. A statistics statement, as `ANALYZE` is — it defines
 * what to compute, and changes no row and no table's shape. Without kinds, all three.
 */
export interface CreateStatisticsStatement {
  kind: 'createStatistics';
  name: string;
  kinds: ('dependencies' | 'ndistinct' | 'mcv')[];
  columns: [{ name: string; span: Span }, { name: string; span: Span }];
  table: TableRef;
  span: Span;
}

/** Every statement form `parseStatement` can produce. `parse` stays SELECT-only. */
export type Statement =
  | SelectStatement
  | CompoundStatement
  | DeleteStatement
  | InsertStatement
  | UpdateStatement
  | ExplainStatement
  | AnalyzeStatement
  | CreateStatisticsStatement;

/**
 * The direct sub-expressions of a node, in source order. An `exists` has none here: its subquery is a different
 * scope, and a walk of the outer query's columns must not meet the subquery's.
 */
export function childrenOf(expr: Expr): Expr[] {
  switch (expr.kind) {
    case 'column':
    case 'literal':
    case 'aggregate':
    case 'exists':
    case 'scalar':
      return [];
    case 'compare':
    case 'and':
    case 'or':
    case 'arith':
    case 'concat':
      return [expr.left, expr.right];
    case 'call':
      return expr.args;
    case 'case':
      return [...(expr.operand ? [expr.operand] : []), ...expr.branches.flatMap((b) => [b.when, b.then]), ...(expr.otherwise ? [expr.otherwise] : [])];
    case 'not':
    case 'isNull':
    case 'neg':
      return [expr.operand];
    case 'in':
      return [expr.operand, ...expr.items];
    case 'like':
      return [expr.operand, expr.pattern];
  }
}

/** `expr` with `f` applied to each direct sub-expression — the rebuild half of `childrenOf`. */
export function mapChildren(expr: Expr, f: (child: Expr) => Expr): Expr {
  switch (expr.kind) {
    case 'column':
    case 'literal':
    case 'aggregate':
    case 'exists':
    case 'scalar':
      return expr;
    case 'compare':
    case 'and':
    case 'or':
    case 'arith':
    case 'concat':
      return { ...expr, left: f(expr.left), right: f(expr.right) };
    case 'call':
      return { ...expr, args: expr.args.map(f) };
    case 'case':
      return {
        ...expr,
        ...(expr.operand ? { operand: f(expr.operand) } : {}),
        branches: expr.branches.map((b) => ({ when: f(b.when), then: f(b.then) })),
        ...(expr.otherwise ? { otherwise: f(expr.otherwise) } : {}),
      };
    case 'not':
    case 'isNull':
    case 'neg':
      return { ...expr, operand: f(expr.operand) };
    case 'in':
      return { ...expr, operand: f(expr.operand), items: expr.items.map(f) };
    case 'like':
      return { ...expr, operand: f(expr.operand), pattern: f(expr.pattern) };
  }
}

/** Depth-first walk, parents before children. */
export function walkExpr(expr: Expr, visit: (e: Expr) => void): void {
  visit(expr);
  for (const child of childrenOf(expr)) walkExpr(child, visit);
}

/**
 * The columns a scalar subquery's `WHERE` reads from the query around it (plan.md §28.5 Q4) — every qualified one, since
 * the parser drops the qualifier from a one-table query's own columns. None when it joins: then every column is
 * qualified with one of its own tables, and the parser refuses any other.
 */
export function outerReferencesOf(select: SelectStatement): Extract<Expr, { kind: 'column' }>[] {
  const refs: Extract<Expr, { kind: 'column' }>[] = [];
  if ((select.joins?.length ?? 0) > 0 || !select.where) return refs;
  walkExpr(select.where, (e) => {
    if (e.kind === 'column' && e.table !== undefined) refs.push(e);
  });
  return refs;
}

/** Every column name referenced anywhere in a predicate. */
export function columnsIn(expr: Expr): string[] {
  const names: string[] = [];
  walkExpr(expr, (e) => {
    if (e.kind === 'column') names.push(e.name);
  });
  return names;
}
