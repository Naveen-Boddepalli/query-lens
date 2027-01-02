/**
 * The oracle's query model (plan.md §25.4 A1).
 *
 * A generated statement is a small structured value rather than a string, for
 * three reasons: `fast-check` can shrink a structure (it cannot shrink text
 * into *valid* text), the comparison logic needs to know what the statement
 * is (a `LIMIT` without `ORDER BY` has no defined rows; an aggregate has no
 * defined order), and the same value renders for both engines — QueryLens and
 * SQLite — so the two are always asked the identical question.
 *
 * Every construct here is in the *intersection* of the two dialects with the
 * same defined meaning. Where they legitimately differ the case is not
 * generated; it is written down in `ledger.ts` and pinned by a test there.
 */

import type { Row, SqlValue } from '../src/engine/types.ts';

export type ColType = 'int' | 'text' | 'real';

export interface ColSpec {
  name: string;
  type: ColType;
}

export interface TableSpec {
  name: string;
  columns: ColSpec[];
  rows: Row[];
  /** Columns QueryLens builds a B+Tree on — unique or not (plan.md §25.4 B3a). */
  indexed: string[];
  /** Composite indexes, each a list of columns in key order (plan.md §25.4 B3b). */
  composite?: string[][];
  /**
   * Columns with a UNIQUE index in QueryLens (plan.md §25.4 B3c). Only ever ones the session cannot make repeat
   * (`id` and `k` start unique, INSERT numbers them from a serial, and UPDATE never sets them here); a statement that
   * *does* violate one is `unique.test.ts`'s business, against SQLite's own UNIQUE INDEX.
   */
  unique?: string[];
}

/** A column reference. `table` is set exactly when the query has a JOIN (the parser requires it there). */
export interface Ref {
  name: string;
  type: ColType;
  table?: string;
}

export type Op = '=' | '<>' | '<' | '>' | '<=' | '>=';

/** Arithmetic (plan.md §25.4 B1b). Fully parenthesised when rendered, so no precedence is left to chance. */
export type ArithOp = '+' | '-' | '*' | '/' | '%';
export type Arith =
  | { k: 'col'; ref: Ref }
  | { k: 'lit'; v: SqlValue }
  | { k: 'bin'; op: ArithOp; a: Arith; b: Arith }
  | { k: 'neg'; a: Arith }
  /** A function call, or `a || b` as `fn: '||'` (plan.md §30 E5). */
  | { k: 'call'; fn: string; args: Arith[] }
  /** `CASE WHEN a op b THEN … [ELSE …] END`, or with no `op` the simple form, `CASE a WHEN b THEN …`. */
  | { k: 'case'; a: Arith; op?: Op; b: Arith; then: Arith; otherwise?: Arith };

/** Depth-first over a value. */
export function walkArith(a: Arith, visit: (a: Arith) => void): void {
  visit(a);
  const children = a.k === 'bin' ? [a.a, a.b] : a.k === 'neg' ? [a.a] : a.k === 'call' ? a.args : a.k === 'case' ? [a.a, a.b, a.then, ...(a.otherwise ? [a.otherwise] : [])] : [];
  for (const child of children) walkArith(child, visit);
}

export function renderArith(a: Arith): string {
  switch (a.k) {
    case 'col':
      return renderRef(a.ref);
    case 'lit':
      return renderLiteral(a.v);
    case 'bin':
      return `(${renderArith(a.a)} ${a.op} ${renderArith(a.b)})`;
    case 'neg':
      return `-(${renderArith(a.a)})`;
    case 'call':
      return a.fn === '||' ? `(${a.args.map(renderArith).join(' || ')})` : `${a.fn}(${a.args.map(renderArith).join(', ')})`;
    case 'case': {
      const [x, y] = [renderArith(a.a), renderArith(a.b)];
      return `CASE ${a.op ? `WHEN ${x} ${a.op} ${y}` : `${x} WHEN ${y}`} THEN ${renderArith(a.then)}${a.otherwise ? ` ELSE ${renderArith(a.otherwise)}` : ''} END`;
    }
  }
}

/**
 * A predicate. Leaves compare or test a column; `and` / `or` / `not` nest them
 * (plan.md §25.4 B1a). A query's `where` is a *list* of predicates joined by
 * AND, so a top-level `or` is one element and is rendered parenthesised.
 */
export type Pred =
  | { k: 'cmp'; ref: Ref; op: Op; lit: SqlValue }
  /** An arithmetic expression compared with a literal: `(n * 2) + 1 > 5`. */
  | { k: 'acmp'; e: Arith; op: Op; lit: SqlValue }
  /** A column against *constant* arithmetic: `id = 2 + 3` — folded once, then an index lookup. */
  | { k: 'ccmp'; ref: Ref; op: Op; e: Arith }
  | { k: 'colcmp'; a: Ref; op: Op; b: Ref }
  /** Two literals — the optimizer's constant-folding rule exists for these. */
  | { k: 'litcmp'; a: SqlValue; op: Op; b: SqlValue }
  | { k: 'between'; ref: Ref; lo: SqlValue; hi: SqlValue; neg?: boolean }
  /** An aggregate compared with a literal — only meaningful in a HAVING (plan.md §25.4 B2). */
  | { k: 'hagg'; agg: AggItem; op: Op; lit: SqlValue }
  | { k: 'isnull'; ref: Ref; neg: boolean }
  | { k: 'in'; ref: Ref; list: SqlValue[]; neg: boolean }
  | { k: 'like'; ref: Ref; pattern: string; neg: boolean }
  /**
   * `ref [NOT] IN (SELECT col FROM table [WHERE …])` (plan.md §25.4 C3 slice c): uncorrelated by construction — the
   * subquery's own predicates name only its own table's columns, unqualified, so neither engine can read them as
   * the outer query's.
   */
  | { k: 'insub'; ref: Ref; neg: boolean; sub: SubSelect }
  /** `ref op (SELECT …)` (plan.md §27.5 S6): a scalar subquery, at most one row by construction (`ScalarSub`). */
  | { k: 'scmp'; ref: Ref; op: Op; sub: ScalarSub }
  /** `(P) IS [NOT] NULL` — a predicate in a value's place, the shape that asks whether P was UNKNOWN. */
  | { k: 'pnull'; p: Pred; neg: boolean }
  /**
   * `[NOT] EXISTS (SELECT * FROM table WHERE …)` (plan.md §27.5 S1). Only ever a whole element of a SELECT's `where`
   * list — the one place QueryLens runs one — never inside `and` / `or` / `not`. Every ref in it is qualified.
   */
  | { k: 'exists'; neg: boolean; sub: ExistsSub }
  | { k: 'not'; p: Pred }
  | { k: 'and'; a: Pred; b: Pred }
  | { k: 'or'; a: Pred; b: Pred };

/**
 * A scalar subquery both engines answer alike (plan.md §27.5 S6): never more than one row — QueryLens refuses more,
 * SQLite takes the first, a difference the ledger records — so either an aggregate with no GROUP BY, which is always
 * exactly one row, or a column sorted by itself and cut to one row. That one filters out its NULLs first: the two
 * engines sort NULLs to opposite ends (ledger: `order-by-null-placement`), and sorting by the column it returns means
 * a tie never matters.
 */
export interface ScalarSub {
  table: string;
  pick: { k: 'agg'; agg: AggItem } | { k: 'top'; col: string; dir: 'asc' | 'desc' };
  where: Pred[];
}

export function renderScalarSub(sub: ScalarSub): string {
  if (sub.pick.k === 'agg') return `SELECT ${renderAgg(sub.pick.agg)} FROM ${sub.table}${renderWhere(sub.where)}`;
  const conditions = [...sub.where.map(renderPred), `${sub.pick.col} IS NOT NULL`];
  return `SELECT ${sub.pick.col} FROM ${sub.table} WHERE ${conditions.join(' AND ')} ORDER BY ${sub.pick.col} ${sub.pick.dir.toUpperCase()} LIMIT 1`;
}

/**
 * The one subquery shape both engines share with QueryLens's own limits: one plain column of one table. With `key` it
 * is correlated (plan.md §29.5 V1) — `inner = outer`, then `where`, whose refs are then all qualified and may name the
 * outer query's too — and is only ever a whole element of a SELECT's `where` list, as an `EXISTS` is.
 */
export interface SubSelect {
  table: string;
  /** The stored table, when `table` is an alias for it (plan.md §27.5 S7). */
  source?: string;
  col: string;
  key?: { inner: Ref; outer: Ref };
  /** Correlated, with no `key`: only a residual names the outer query, and the IN's own equality is the join's key. */
  correlated?: true;
  where: Pred[];
}

/**
 * An `EXISTS` subquery: correlated through `key` (`inner = outer`, the equality QueryLens joins on) when it has one,
 * with `where` its further conditions — on its own table, or (with a key) naming the outer query's too. Without a key
 * nothing in it names the outer query: uncorrelated.
 */
export interface ExistsSub {
  table: string;
  /** The stored table, when `table` is an alias for it (plan.md §27.5 S7) — the outer query's own table, read again. */
  source?: string;
  key?: { inner: Ref; outer: Ref };
  where: Pred[];
}

/** One step of a left-deep join chain: `[LEFT] JOIN table ON l = r`, where one side names `table`. */
export interface JoinStep {
  table: string;
  /** `right`, `full` and `cross` since plan.md §27.5 S4. A cross join has no ON: its `on` is only the key a WHERE may state. */
  type: 'inner' | 'left' | 'right' | 'full' | 'cross';
  on: { l: Ref; r: Ref };
  /** A cross join written `FROM a, b`, as a textbook writes one. */
  comma?: boolean;
  /** A cross join whose `on` is added to WHERE — the shape QueryLens's `product-to-join` rule turns into a join. */
  keyInWhere?: boolean;
  /** What `ON` asks for besides `on`, with AND (plan.md §30 E4): in an outer join, not what the same WHERE does. */
  more?: Pred[];
  /** The stored table, when `table` is an alias for it (plan.md §27.5 S7): a self-join, `t JOIN t AS ts ON …`. */
  source?: string;
}

/** One SELECT of a compound query (plan.md §27.5 S3): plain columns of one table, filtered, maybe DISTINCT. */
export interface MemberSelect {
  table: string;
  proj: Ref[];
  where: Pred[];
  distinct?: boolean;
}

export type AggFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
export interface AggItem {
  fn: AggFn;
  arg: Ref | '*';
  /** `COUNT(DISTINCT x)` (plan.md §27.5 S5): only ever on a column argument. */
  distinct?: boolean;
}

export interface OrderSpec {
  ref: Ref;
  dir: 'asc' | 'desc';
  /** The next key, which orders the rows this one leaves tied. */
  then?: OrderSpec;
}

/** An aggregate query's ORDER BY (plan.md §26 Feature 1, slice a): a grouped column, or an aggregate, selected or not. */
export interface GroupOrderSpec {
  by: { k: 'col'; ref: Ref } | { k: 'agg'; agg: AggItem } | { k: 'name'; name: string };
  dir: 'asc' | 'desc';
  then?: GroupOrderSpec;
}

export interface CompoundOrderSpec {
  column: string;
  dir: 'asc' | 'desc';
  then?: CompoundOrderSpec;
}

export type Query =
  | {
      kind: 'select';
      /** `SELECT DISTINCT` (plan.md §25.4 B2). */
      distinct?: boolean;
      table: string;
      proj: Ref[] | '*';
      /** Computed columns appended after `proj`, each named by its alias — `x0`, or a stored column's name. */
      computed?: { e: Arith; alias: string }[];
      where: Pred[];
      order?: OrderSpec;
      limit?: number;
      /** `OFFSET m`, only ever beside a `limit` (plan.md §25.4 B1c). */
      offset?: number;
    }
  | {
      kind: 'aggregate';
      distinct?: boolean;
      table: string;
      /** Grouping the rows of a join (plan.md §26 Feature 1, slice c): `table` then these steps; every ref qualified. */
      joins?: JoinStep[];
      group: Ref[];
      /** Which group columns appear in the SELECT list (all of them, or a subset). */
      shownGroup: Ref[];
      aggs: AggItem[];
      /** `COUNT(*) AS n` (plan.md §30 E2): the name of each aggregate in `aggs`, by position; `undefined` for none. */
      aggNames?: (string | undefined)[];
      where: Pred[];
      /** `HAVING`, a predicate over the groups (plan.md §25.4 B2). Absent when there is none. */
      having?: Pred;
      order?: GroupOrderSpec;
      limit?: number;
      offset?: number;
    }
  | {
      kind: 'join';
      distinct?: boolean;
      left: string;
      /** One step or more, joined left-deep in this order (plan.md §25.4 C3 slices a and b). */
      joins: JoinStep[];
      proj: Ref[];
      computed?: { e: Arith; alias: string }[];
      where: Pred[];
      /** `ORDER BY t.col` over the joined rows (plan.md §26 Feature 1, slice b) — any column of any table in the chain. */
      order?: OrderSpec;
      limit?: number;
      offset?: number;
    }
  | {
      /** `SELECT … UNION [ALL] | INTERSECT | EXCEPT SELECT …` (plan.md §27.5 S3): `ops[i]` joins `members[i + 1]` to everything before it. */
      kind: 'compound';
      members: MemberSelect[];
      ops: { op: 'union' | 'intersect' | 'except'; all: boolean }[];
      /** Columns of the result — ones the first member projects — to sort the combined rows by. */
      order?: CompoundOrderSpec;
      limit?: number;
      offset?: number;
    }
  | {
      /**
       * A subquery in `FROM` or a `WITH` query (plan.md §28.5 Q3), read by an outer query of one table, `d`. `form` is
       * how it is written: `(…) AS d`, `WITH d AS (…)`, or `WITH d AS MATERIALIZED (…)`; `inner` is what it is.
       */
      kind: 'derived';
      form: 'subquery' | 'with' | 'materialized';
      inner: DerivedInner;
      /** The outer query's columns, all `d`'s, unqualified. */
      proj: Ref[] | '*';
      where: Pred[];
      order?: OrderSpec;
      limit?: number;
      offset?: number;
    }
  | {
      /**
       * A correlated scalar subquery (plan.md §28.5 Q4) over an outer query of one table, `table`, unaliased: in the
       * SELECT list as `v`, in `WHERE` compared with a literal, or both. QueryLens runs it as an apply or unnested — the
       * engine option — and SQLite as SQLite does; the answers must agree, a COUNT over no rows included.
       */
      kind: 'correlated';
      table: string;
      proj: Ref[];
      sub: CorrelatedSub;
      place: 'select' | 'where' | 'both';
      /** The `WHERE` test on the subquery's value, when `place` puts it there. */
      test?: { op: Op; lit: SqlValue };
      where: Pred[];
      limit?: undefined;
      offset?: undefined;
    }
  | { kind: 'insert'; table: string; columns?: string[]; values: SqlValue[]; more?: SqlValue[][] }
  | { kind: 'update'; table: string; set: { col: string; value: SqlValue; expr?: Arith }[]; where: Pred[] }
  | { kind: 'delete'; table: string; where: Pred[] };

/**
 * The query inside a derived table (plan.md §28.5 Q3), in one of three shapes. `rows` — some columns of one table, or
 * `*`, filtered — is what QueryLens inlines into the outer query (unless it is written `MATERIALIZED`); `distinct`, the
 * same with DISTINCT, and `grouped` — a column and `COUNT(*)` for each of its values, named `(g, c)` by the WITH
 * query's column list — are what it must run first. SQLite has no column list on a subquery in FROM, and QueryLens no
 * `AS` on an aggregate, so `grouped` is only ever a WITH query.
 */
export interface DerivedInner {
  table: string;
  shape: 'rows' | 'distinct' | 'grouped';
  /** For `grouped`, the one column it groups by. */
  proj: Ref[] | '*';
  where: Pred[];
}

/**
 * A correlated scalar subquery (plan.md §28.5 Q4): one table read as `sq`, tied to the outer query by `sq.key.inner =
 * key.outer`, with further conditions on `sq` alone. It returns an aggregate — or, keyed on `id`, which every table keeps
 * unique, the one column of at most one row (two are an error in QueryLens and the first row in SQLite, the ledger's
 * `scalar-subquery-many-rows`).
 */
export interface CorrelatedSub {
  source: string;
  key: { inner: string; outer: Ref };
  pick: { k: 'agg'; agg: AggItem } | { k: 'col'; col: string };
  where: Pred[];
}

/** The correlated subquery's table name in every generated query. */
export const CORRELATED = 'sq';

export function renderCorrelatedSub(sub: CorrelatedSub): string {
  const pick = sub.pick.k === 'agg' ? renderAgg(sub.pick.agg) : `${CORRELATED}.${sub.pick.col}`;
  const where = [`${CORRELATED}.${sub.key.inner} = ${renderRef(sub.key.outer)}`, ...sub.where.map(renderPred)];
  return `SELECT ${pick} FROM ${sub.source} AS ${CORRELATED} WHERE ${where.join(' AND ')}`;
}

/** The derived table's name in every generated query. */
export const DERIVED = 'd';

/** The columns a derived table has, as the outer query reads them. */
export function derivedColumns(inner: DerivedInner, tables: readonly TableSpec[]): Ref[] {
  if (inner.shape === 'grouped') {
    const by = (inner.proj as Ref[])[0];
    return [{ name: 'g', type: by.type }, { name: 'c', type: 'int' }];
  }
  if (inner.proj !== '*') return inner.proj.map((r) => ({ name: r.name, type: r.type }));
  return (tables.find((t) => t.name === inner.table)?.columns ?? []).map((c) => ({ name: c.name, type: c.type }));
}

export function renderDerivedInner(inner: DerivedInner): string {
  if (inner.shape === 'grouped') {
    const by = renderRef((inner.proj as Ref[])[0]);
    return `SELECT ${by}, COUNT(*) FROM ${inner.table}${renderWhere(inner.where)} GROUP BY ${by}`;
  }
  const list = inner.proj === '*' ? '*' : inner.proj.map(renderRef).join(', ');
  return `SELECT ${inner.shape === 'distinct' ? 'DISTINCT ' : ''}${list} FROM ${inner.table}${renderWhere(inner.where)}`;
}

export type WriteQuery = Extract<Query, { kind: 'insert' | 'update' | 'delete' }>;
export type ReadQuery = Exclude<Query, WriteQuery>;

export const isWrite = (q: Query): q is WriteQuery =>
  q.kind === 'insert' || q.kind === 'update' || q.kind === 'delete';

/* -------------------------------------------------------------------------- */
/* Rendering                                                                   */
/* -------------------------------------------------------------------------- */

export function renderRef(ref: Ref): string {
  return ref.table ? `${ref.table}.${ref.name}` : ref.name;
}

export function renderLiteral(value: SqlValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

export function renderPred(p: Pred): string {
  switch (p.k) {
    case 'cmp':
      return `${renderRef(p.ref)} ${p.op} ${renderLiteral(p.lit)}`;
    case 'acmp':
      return `${renderArith(p.e)} ${p.op} ${renderLiteral(p.lit)}`;
    case 'ccmp':
      return `${renderRef(p.ref)} ${p.op} ${renderArith(p.e)}`;
    case 'colcmp':
      return `${renderRef(p.a)} ${p.op} ${renderRef(p.b)}`;
    case 'litcmp':
      return `${renderLiteral(p.a)} ${p.op} ${renderLiteral(p.b)}`;
    case 'between':
      return `${renderRef(p.ref)} ${p.neg ? 'NOT ' : ''}BETWEEN ${renderLiteral(p.lo)} AND ${renderLiteral(p.hi)}`;
    case 'hagg':
      return `${renderAgg(p.agg)} ${p.op} ${renderLiteral(p.lit)}`;
    case 'isnull':
      return `${renderRef(p.ref)} IS ${p.neg ? 'NOT ' : ''}NULL`;
    case 'in':
      return `${renderRef(p.ref)} ${p.neg ? 'NOT ' : ''}IN (${p.list.map(renderLiteral).join(', ')})`;
    case 'like':
      return `${renderRef(p.ref)} ${p.neg ? 'NOT ' : ''}LIKE ${renderLiteral(p.pattern)}`;
    case 'insub':
      return `${renderRef(p.ref)} ${p.neg ? 'NOT ' : ''}IN (${renderSubSelect(p.sub)})`;
    case 'scmp':
      return `${renderRef(p.ref)} ${p.op} (${renderScalarSub(p.sub)})`;
    case 'pnull':
      return `(${renderPred(p.p)}) IS ${p.neg ? 'NOT ' : ''}NULL`;
    case 'exists':
      return `${p.neg ? 'NOT ' : ''}EXISTS (${renderExistsSub(p.sub)})`;
    // Compound predicates are always parenthesised: the text never relies on precedence to mean what it says.
    case 'not':
      return `NOT (${renderPred(p.p)})`;
    case 'and':
      return `(${renderPred(p.a)} AND ${renderPred(p.b)})`;
    case 'or':
      return `(${renderPred(p.a)} OR ${renderPred(p.b)})`;
  }
}

export const renderSubSelect = (sub: SubSelect): string =>
  `SELECT ${sub.col} FROM ${sub.source ? `${sub.source} AS ${sub.table}` : sub.table}${renderWhere([...(sub.key ? [{ k: 'colcmp', a: sub.key.inner, op: '=', b: sub.key.outer } satisfies Pred] : []), ...sub.where])}`;

/** `SELECT * FROM table WHERE inner = outer AND …` — the correlation key first, as a reader would write it. */
export const renderExistsSub = (sub: ExistsSub): string =>
  `SELECT * FROM ${sub.source ? `${sub.source} AS ${sub.table}` : sub.table}${renderWhere([...(sub.key ? [{ k: 'colcmp', a: sub.key.inner, op: '=', b: sub.key.outer } satisfies Pred] : []), ...sub.where])}`;

const renderComputed = (computed: { e: Arith; alias: string }[] | undefined): string[] =>
  (computed ?? []).map((c) => `${renderArith(c.e)} AS ${c.alias}`);

/** Depth-first over a predicate tree — the outer query's own, not into a subquery's `WHERE` (a separate query). */
export function walkPred(p: Pred, visit: (p: Pred) => void): void {
  visit(p);
  if (p.k === 'not' || p.k === 'pnull') walkPred(p.p, visit);
  else if (p.k === 'and' || p.k === 'or') {
    walkPred(p.a, visit);
    walkPred(p.b, visit);
  }
}

export const renderWhere = (where: readonly Pred[]): string =>
  where.length === 0 ? '' : ` WHERE ${where.map(renderPred).join(' AND ')}`;

export const renderAgg = (a: AggItem): string => `${a.fn}(${a.arg === '*' ? '*' : `${a.distinct ? 'DISTINCT ' : ''}${renderRef(a.arg)}`})`;

type OrderKeyText = { key: string; dir: 'asc' | 'desc' };

function keysOf<S extends { dir: 'asc' | 'desc'; then?: S }>(order: S | undefined, text: (spec: S) => string): OrderKeyText[] {
  const out: OrderKeyText[] = [];
  for (let at = order; at; at = at.then) out.push({ key: text(at), dir: at.dir });
  return out;
}

/** The keys an ORDER BY sorts on, first one first, as the SELECT list names them — none without one. */
export function orderKeysOf(q: ReadQuery): OrderKeyText[] {
  switch (q.kind) {
    case 'select':
    case 'join':
    case 'derived':
      return keysOf(q.order, (o) => renderRef(o.ref));
    case 'aggregate':
      return keysOf(q.order, (o) => (o.by.k === 'col' ? renderRef(o.by.ref) : o.by.k === 'agg' ? renderAgg(o.by.agg) : o.by.name));
    case 'compound':
      return keysOf(q.order, (o) => o.column);
    case 'correlated':
      return [];
  }
}

/** Each visible sort key of a row, by its position in the output. A key that is not selected cannot be read back. */
export function orderPositions(q: ReadQuery, tables: readonly TableSpec[]): number[] {
  const out = outputKeys(q, tables);
  // An aggregate the list names is still that aggregate when ORDER BY writes it out.
  const written = q.kind === 'aggregate' ? outputKeys({ ...q, aggNames: undefined }, tables) : out;
  return orderKeysOf(q).map((k) => (out.includes(k.key) ? out : written).indexOf(k.key)).filter((at) => at >= 0);
}

/** ` ORDER BY key DIR, …` — with NULL placement spelled out for SQLite, whose default is the opposite of QueryLens's. */
function renderOrder(q: ReadQuery, dialect: Dialect): string {
  const keys = orderKeysOf(q).map(
    ({ key, dir }) => `${key} ${dir.toUpperCase()}${dialect === 'sqlite' ? (dir === 'asc' ? ' NULLS LAST' : ' NULLS FIRST') : ''}`,
  );
  return keys.length === 0 ? '' : ` ORDER BY ${keys.join(', ')}`;
}

/** The SELECT-list items of a read query, in output order — also the keys QueryLens names its result columns by. */
export function outputKeys(q: ReadQuery, tables: readonly TableSpec[]): string[] {
  const computed = (q.kind === 'select' || q.kind === 'join' ? q.computed : undefined)?.map((c) => c.alias) ?? [];
  switch (q.kind) {
    case 'select':
      return [
        ...(q.proj === '*'
          ? (tables.find((t) => t.name === q.table)?.columns.map((c) => c.name) ?? [])
          : q.proj.map(renderRef)),
        ...computed,
      ];
    case 'aggregate':
      return [...q.shownGroup.map(renderRef), ...q.aggs.map((a, i) => q.aggNames?.[i] ?? renderAgg(a))];
    case 'join':
      return [...q.proj.map(renderRef), ...computed];
    // A compound's columns are named by its first SELECT (plan.md §27.5 S3), in both engines.
    case 'compound':
      return q.members[0].proj.map(renderRef);
    case 'derived':
      return (q.proj === '*' ? derivedColumns(q.inner, tables) : q.proj).map(renderRef);
    case 'correlated':
      return [...q.proj.map(renderRef), ...(q.place === 'where' ? [] : ['sv'])];
  }
}

/**
 * Which engine the text is for. The only difference is `ORDER BY`: QueryLens
 * puts NULLs *last* ascending and *first* descending (PostgreSQL's rule);
 * SQLite's default is the opposite, so it is told explicitly. That default is
 * itself a ledger entry (`ledger.ts`, `order-by-null-placement`) — the
 * differential test pins the *sorting*, the ledger pins the *default*.
 */
export type Dialect = 'querylens' | 'sqlite';

const JOIN_WORDS: Record<JoinStep['type'], string> = { inner: '', left: 'LEFT ', right: 'RIGHT ', full: 'FULL ', cross: 'CROSS ' };
const renderJoins = (joins: readonly JoinStep[] | undefined): string =>
  (joins ?? [])
    .map((j) => {
      const table = j.source ? `${j.source} AS ${j.table}` : j.table;
      return j.type === 'cross'
        ? j.comma
          ? `, ${table}`
          : ` CROSS JOIN ${table}`
        : ` ${JOIN_WORDS[j.type]}JOIN ${table} ON ${renderRef(j.on.l)} = ${renderRef(j.on.r)}${(j.more ?? []).map((m) => ` AND ${renderPred(m)}`).join('')}`;
    })
    .join('');

/** The keys cross joins with `keyInWhere` state in WHERE instead of ON (plan.md §27.5 S4). */
export const crossKeysOf = (joins: readonly JoinStep[] | undefined): Pred[] =>
  (joins ?? []).flatMap((j) => (j.type === 'cross' && j.keyInWhere ? [{ k: 'colcmp', a: j.on.l, op: '=', b: j.on.r } satisfies Pred] : []));

export function renderQuery(q: Query, dialect: Dialect = 'querylens'): string {
  const page = (n: number | undefined, offset: number | undefined) =>
    n === undefined ? '' : ` LIMIT ${n}${offset ? ` OFFSET ${offset}` : ''}`;
  switch (q.kind) {
    case 'select': {
      const list = [q.proj === '*' ? '*' : q.proj.map(renderRef).join(', '), ...renderComputed(q.computed)]
        .filter((x) => x !== '')
        .join(', ');
      const order = renderOrder(q, dialect);
      return `SELECT ${q.distinct ? 'DISTINCT ' : ''}${list} FROM ${q.table}${renderWhere(q.where)}${order}${page(q.limit, q.offset)}`;
    }
    case 'aggregate': {
      const items = [...q.shownGroup.map(renderRef), ...q.aggs.map((a, i) => (q.aggNames?.[i] ? `${renderAgg(a)} AS ${q.aggNames[i]}` : renderAgg(a)))].join(', ');
      const group = q.group.length > 0 ? ` GROUP BY ${q.group.map(renderRef).join(', ')}` : '';
      const having = q.having ? ` HAVING ${renderPred(q.having)}` : '';
      const order = renderOrder(q, dialect);
      return `SELECT ${q.distinct ? 'DISTINCT ' : ''}${items} FROM ${q.table}${renderJoins(q.joins)}${renderWhere(q.where)}${group}${having}${order}${page(q.limit, q.offset)}`;
    }
    case 'join': {
      const steps = renderJoins(q.joins);
      const order = renderOrder(q, dialect);
      return `SELECT ${q.distinct ? 'DISTINCT ' : ''}${[...q.proj.map(renderRef), ...renderComputed(q.computed)].join(', ')} FROM ${q.left}${steps}${renderWhere(q.where)}${order}${page(q.limit, q.offset)}`;
    }
    case 'compound': {
      const member = (m: MemberSelect) => `SELECT ${m.distinct ? 'DISTINCT ' : ''}${m.proj.map(renderRef).join(', ')} FROM ${m.table}${renderWhere(m.where)}`;
      const body = q.members.map((m, i) => (i === 0 ? member(m) : ` ${q.ops[i - 1].op.toUpperCase()}${q.ops[i - 1].all ? ' ALL' : ''} ${member(m)}`)).join('');
      const order = renderOrder(q, dialect);
      return `${body}${order}${page(q.limit, q.offset)}`;
    }
    case 'derived': {
      const list = q.proj === '*' ? '*' : q.proj.map(renderRef).join(', ');
      const order = renderOrder(q, dialect);
      const outer = `${renderWhere(q.where)}${order}${page(q.limit, q.offset)}`;
      if (q.form === 'subquery') return `SELECT ${list} FROM (${renderDerivedInner(q.inner)}) AS ${DERIVED}${outer}`;
      const names = q.inner.shape === 'grouped' ? ' (g, c)' : '';
      return `WITH ${DERIVED}${names} AS ${q.form === 'materialized' ? 'MATERIALIZED ' : ''}(${renderDerivedInner(q.inner)}) SELECT ${list} FROM ${DERIVED}${outer}`;
    }
    case 'correlated': {
      const sub = `(${renderCorrelatedSub(q.sub)})`;
      const list = [...q.proj.map(renderRef), ...(q.place === 'where' ? [] : [`${sub} AS sv`])].join(', ');
      const where = [...q.where.map(renderPred), ...(q.place !== 'select' && q.test ? [`${sub} ${q.test.op} ${renderLiteral(q.test.lit)}`] : [])];
      return `SELECT ${list} FROM ${q.table}${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}`;
    }
    case 'insert': {
      const cols = q.columns ? ` (${q.columns.join(', ')})` : '';
      return `INSERT INTO ${q.table}${cols} VALUES ${[q.values, ...(q.more ?? [])].map((row) => `(${row.map(renderLiteral).join(', ')})`).join(', ')}`;
    }
    case 'update':
      return `UPDATE ${q.table} SET ${q.set.map((s) => `${s.col} = ${s.expr ? renderArith(s.expr) : renderLiteral(s.value)}`).join(', ')}${renderWhere(q.where)}`;
    case 'delete':
      return `DELETE FROM ${q.table}${renderWhere(q.where)}`;
  }
}
