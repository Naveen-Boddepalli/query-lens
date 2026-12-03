/**
 * Subqueries in `FROM` and a non-recursive `WITH` (plan.md §28.5 Q3), resolved before anything else looks at the
 * query: by the end of this, every table the query names is a stored table — or a table of its own, made here.
 *
 * Each one is either **inlined** or **materialized**, and the difference is the lesson.
 *
 * - **Inlined**: its query is merged into the outer one. `FROM (SELECT * FROM orders WHERE total > 100) AS big`
 *   becomes `orders`, read under the name `big`, with `total > 100` joining the outer `WHERE`. The planner then sees a
 *   single query, so every condition can be pushed down to the scan — or to an index — whichever side wrote it.
 * - **Materialized**: its query runs first, on its own, into a temporary table, and the outer query reads that. The
 *   table has no index, and the outer `WHERE` never reaches inside: the subquery read every row its own `WHERE`
 *   kept, and the outer condition filters them afterwards.
 *
 * A `WITH` query is inlined, as PostgreSQL 12 does, when it is read exactly once, from this query's own `FROM` or a
 * `JOIN`, and is not written `AS MATERIALIZED`; `NOT MATERIALIZED` asks for every reference to be inlined. A subquery
 * in `FROM` is always inlined when it can be. Either can be only when its query is one table's rows, filtered: no
 * `JOIN`, `GROUP BY`, `DISTINCT`, `ORDER BY`, `LIMIT` or `EXISTS`, its columns `*` or some of its table's, under their
 * own names; and when it does not sit on the side of an outer join that is padded with NULLs, where its filter would
 * mean something else in the outer `WHERE`. Anything else is materialized, and the narration says why.
 *
 * plan.md asked for `MATERIALIZED` through I4's Materialize node. That node is a join's inner side, built from a
 * stored table's pages; a materialized query here is instead a table of its own, laid out as a heap like any other,
 * which is what PostgreSQL's CTE Scan reads too. The lesson — that a predicate cannot reach inside — is the same.
 */

import { referencedColumns } from './columnRefs.ts';
import { existsNodesIn } from './exists.ts';
import { baseTableOf, mapChildren, selectItemKey, walkExpr } from './parser/index.ts';
import type { CommonTableExpression, Expr, JoinClause, SelectItem, SelectStatement, TableRef } from './parser/index.ts';
import type { Span } from './parser/ast.ts';
import type { Database, QueryError, Row, RunResult, Table } from './types.ts';

/** What the narration says of one derived table or `WITH` query, and where it was written. */
export interface DerivedNote {
  name: string;
  /** `inlined`, `materialized`, or `unused`: a `WITH` query nothing reads, which never runs. */
  kind: 'inlined' | 'materialized' | 'unused';
  text: string;
  span: Span;
}

export type DerivedOutcome = { ok: true; ast: SelectStatement; db: Database; notes: DerivedNote[] } | { ok: false; error: QueryError };

/** Whether a SELECT names any derived table or `WITH` query — the fast path for every query that does not. */
export function hasDerived(ast: SelectStatement): boolean {
  return ast.with !== undefined || refsOf(ast).some((r) => r.derived !== undefined);
}

const refsOf = (ast: SelectStatement): TableRef[] => [ast.from, ...(ast.joins ?? []).map((j) => j.table)];

/** Every stored table name a SELECT reads anywhere — its FROM and JOINs, its derived tables, and every subquery in it. */
function tablesRead(ast: SelectStatement): string[] {
  const out: string[] = [];
  for (const ref of refsOf(ast)) {
    if (ref.derived) out.push(...tablesRead(ref.derived.select));
    else out.push(baseTableOf(ref));
  }
  const exprs: Expr[] = [];
  if (ast.where) exprs.push(ast.where);
  if (ast.having) exprs.push(ast.having);
  if (ast.select.kind === 'columns') for (const item of ast.select.items) if (item.kind === 'expression') exprs.push(item.expr);
  for (const expr of exprs) {
    walkExpr(expr, (e) => {
      if (e.kind === 'in' && e.subquery) {
        out.push(baseTableOf(e.subquery.from));
        if (e.subquery.where) out.push(...tablesReadIn(e.subquery.where));
      } else if (e.kind === 'scalar') out.push(...tablesRead(e.select));
      else if (e.kind === 'exists') {
        out.push(baseTableOf(e.subquery.from));
        if (e.subquery.where) out.push(...tablesReadIn(e.subquery.where));
      }
    });
  }
  for (const cte of ast.with ?? []) out.push(...tablesRead(cte.select));
  return out;
}

function tablesReadIn(expr: Expr): string[] {
  const out: string[] = [];
  walkExpr(expr, (e) => {
    if (e.kind === 'scalar') out.push(...tablesRead(e.select));
    else if (e.kind === 'in' && e.subquery) out.push(baseTableOf(e.subquery.from));
  });
  return out;
}

/** The SELECT with its own FROM and JOINs set aside: what reads a name from somewhere other than this query's own FROM. */
function elsewhere(ast: SelectStatement): SelectStatement {
  const { with: _with, ...rest } = ast;
  const placeholder: TableRef = { name: '\u0000', span: ast.from.span };
  return { ...rest, from: placeholder, ...(ast.joins ? { joins: ast.joins.map((j) => ({ ...j, table: placeholder })) } : {}) };
}

/** Every name a SELECT reads other than as one of its own FROM and JOIN tables: in its subqueries, and inside its derived tables. */
function readsElsewhere(ast: SelectStatement): string[] {
  return [...tablesRead(elsewhere(ast)), ...refsOf(ast).flatMap((r) => (r.derived ? tablesRead(r.derived.select) : []))];
}

/** Why a query cannot be merged into the one that reads it — or null when it can be. */
function whyNotInlinable(select: SelectStatement, columnNames: string[] | undefined): string | null {
  if (select.joins) return 'joins tables';
  if (select.groupBy || select.having || (select.select.kind === 'columns' && select.select.items.some((i) => i.kind === 'aggregate'))) {
    return 'groups rows';
  }
  if (select.distinct) return 'has DISTINCT';
  if (select.orderBy || select.limit) return select.limit ? 'has a LIMIT' : 'has an ORDER BY';
  if (select.from.derived) return 'reads a subquery of its own';
  if (existsNodesIn(select.where).length > 0) return 'has an EXISTS';
  if (select.select.kind === 'columns' && select.select.items.some((i) => i.kind !== 'column')) return 'computes a column';
  if (columnNames) {
    const own = select.select.kind === 'columns' ? select.select.items.map(selectItemKey) : null;
    if (!own || own.length !== columnNames.length || own.some((c, i) => c !== columnNames[i])) return 'renames its columns';
  }
  return null;
}

/**
 * The names in this query that sit on a side of an outer join padded with NULLs: the table a LEFT JOIN joins, every
 * table before a RIGHT JOIN, and both sides of a FULL JOIN. A filter there means "match only these" before the join,
 * and "drop the padded rows" after it, so a query read there is never merged.
 */
function nullableNames(ast: SelectStatement): Set<string> {
  const out = new Set<string>();
  const before: string[] = [ast.from.name];
  for (const j of ast.joins ?? []) {
    if (j.joinType === 'left' || j.joinType === 'full') out.add(j.table.name);
    if (j.joinType === 'right' || j.joinType === 'full') for (const name of before) out.add(name);
    before.push(j.table.name);
  }
  return out;
}

/** `expr` with every unqualified column qualified by `table` — a merged WHERE in a query that has JOINs. */
function qualify(expr: Expr, table: string): Expr {
  if (expr.kind === 'column') return expr.table === undefined ? { ...expr, table } : expr;
  return mapChildren(expr, (child) => qualify(child, table));
}

/** The columns a derived table's rows have, by name: its list's own, unqualified, or the names written after it. */
function outputNamesOf(select: SelectStatement, db: Database): { ok: true; names: string[]; keys: string[] } | { ok: false; message: string; hint: string } {
  let keys: string[];
  let names: string[];
  if (select.select.kind === 'star') {
    if (select.joins) {
      return {
        ok: false,
        message: '`*` over a JOIN is not supported in a subquery in FROM or a WITH query.',
        hint: 'Its columns need one name each, and two tables can share one. List the columns, with AS where two share a name.',
      };
    }
    // A subquery's own subquery in FROM (`SELECT * FROM (SELECT …) a`) has the columns that one returns.
    const nested = select.from.derived;
    if (nested) {
      const inner = outputNamesOf(nested.select, db);
      if (!inner.ok) return inner;
      keys = nested.columnNames ?? inner.names;
    } else keys = [...(db.tables[baseTableOf(select.from)]?.columns ?? [])];
    names = keys;
  } else {
    keys = select.select.items.map(selectItemKey);
    names = select.select.items.map((item: SelectItem) => (item.kind === 'column' ? item.name : selectItemKey(item)));
  }
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      return {
        ok: false,
        message: `Two of its columns are called \`${name}\`.`,
        hint: `A table needs one name per column: give one an alias, \`… AS ${name}_2\`.`,
      };
    }
    seen.add(name);
  }
  return { ok: true, names, keys };
}

const plural = (n: number, word: string) => `${String(n)} ${word}${n === 1 ? '' : 's'}`;

/**
 * Runs one derived table's or `WITH` query's SELECT on its own — a sub-run of the engine, padded so its error spans
 * point into this query's text — and makes its rows a table under `name`.
 */
function materialize(
  name: string,
  select: SelectStatement,
  columnNames: string[] | undefined,
  sql: string,
  db: Database,
  run: (sql: string, db: Database) => RunResult,
  what: string,
): { ok: true; table: Table } | { ok: false; error: QueryError } {
  const { from, to } = select.span;
  const inner = run(' '.repeat(from) + sql.slice(from, to), db);
  if (inner.error) {
    return {
      ok: false,
      error: { ...inner.error, message: `${what} failed: ${inner.error.message}`, from: inner.error.from ?? from, to: inner.error.to ?? to },
    };
  }
  const out = outputNamesOf(select, db);
  if (!out.ok) return { ok: false, error: { message: `${what}: ${out.message}`, hint: out.hint, from, to } };
  if (columnNames && columnNames.length !== out.names.length) {
    return {
      ok: false,
      error: {
        message: `\`${name}\` names ${plural(columnNames.length, 'column')}, but its query returns ${plural(out.names.length, 'column')}.`,
        hint: 'The names after it rename its columns in order, one name for each.',
        from,
        to,
      },
    };
  }
  const columns = columnNames ?? out.names;
  const rows: Row[] = inner.rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[out.keys[i]!] ?? null])));
  return { ok: true, table: { name, columns, rows } };
}

/**
 * Merges the query `inner` into `outer` where `outer` reads it under `ref.name`: the reference becomes the stored table
 * it reads, under that name, and its WHERE joins the outer one's. An outer `SELECT *` over some of its columns becomes
 * those columns. Returns null, with why, when the outer query's own shape prevents it.
 */
function inline(
  outer: SelectStatement,
  index: number,
  inner: SelectStatement,
): { ok: true; ast: SelectStatement } | { ok: false; why: string } | { ok: false; error: QueryError } {
  const ref = refsOf(outer)[index]!;
  const stored = baseTableOf(inner.from);
  const subset = inner.select.kind === 'columns' ? inner.select.items.map((i) => (i as Extract<SelectItem, { kind: 'column' }>).name) : null;
  const joined = outer.joins !== undefined;
  if (subset && joined && outer.select.kind === 'star') return { ok: false, why: 'the outer `*` would read every column of a join' };

  // The outer query may read only the columns the subquery returns.
  if (subset) {
    const named = referencedColumns(outer).filter((c) => (joined ? c.table === ref.name : c.table === undefined || c.table === ref.name));
    const missing = named.find((c) => !subset.includes(c.name));
    if (missing) {
      return {
        ok: false,
        error: { message: `\`${ref.name}\` has no column called \`${missing.name}\`.`, hint: `Its columns: ${subset.join(', ')}.`, from: missing.span.from, to: missing.span.to },
      };
    }
  }

  const replaced: TableRef = { name: ref.name, ...(stored === ref.name ? {} : { source: stored }), span: ref.span };
  const innerWhere = inner.where && joined ? qualify(inner.where, ref.name) : inner.where;
  const where: Expr | undefined =
    innerWhere && outer.where ? { kind: 'and', left: innerWhere, right: outer.where, span: outer.where.span } : (innerWhere ?? outer.where);
  const select =
    subset && outer.select.kind === 'star'
      ? { kind: 'columns' as const, items: subset.map((name): SelectItem => ({ kind: 'column', name, span: outer.select.span })), span: outer.select.span }
      : outer.select;
  const joins: JoinClause[] | undefined = outer.joins?.map((j, i) => (i + 1 === index ? { ...j, table: replaced } : j));
  return {
    ok: true,
    ast: {
      ...outer,
      select,
      from: index === 0 ? replaced : outer.from,
      ...(joins ? { joins } : {}),
      ...(where ? { where } : {}),
    },
  };
}

const inlinedText = (name: string, inner: SelectStatement): string => {
  const stored = baseTableOf(inner.from);
  return `\`${name}\` is inlined: its query is merged into this one before planning — \`${stored}\`, read under the name \`${name}\`${
    inner.where ? ', with its WHERE joining the outer one' : ''
  }. The planner sees one query, so every condition on \`${name}\` can be pushed down to the scan of \`${stored}\`, or to an index on it.`;
};

const materializedText = (name: string, rows: number, why: string): string =>
  `\`${name}\` is materialized: its query ran first, on its own, into a temporary table of ${plural(rows, 'row')} — because ${why}. The outer query reads that table like any other, but it has no index, and the outer WHERE cannot reach inside it: the query read every row its own WHERE kept, and a condition on \`${name}\` filters those ${plural(rows, 'row')} afterwards.`;

/**
 * Resolves every derived table and `WITH` query of `ast`. `run` runs a query against a database — the caller's
 * `runQuery` — and is how a materialized one runs, against the tables made so far. Returns the query with nothing
 * derived left in it, the database it now reads (the caller's, plus a table for each materialized one), and a note
 * for each.
 */
export function resolveDerived(ast: SelectStatement, sql: string, db: Database, run: (sql: string, db: Database) => RunResult): DerivedOutcome {
  let work = db;
  let query: SelectStatement = ast;
  const notes: DerivedNote[] = [];
  const nullable = nullableNames(ast);

  // WITH queries first, in order: each may read the ones before it, which are tables by then.
  const ctes: CommonTableExpression[] = ast.with ?? [];
  for (let i = 0; i < ctes.length; i++) {
    const cte = ctes[i]!;
    const own = refsOf(query).map((r, index) => ({ r, index })).filter(({ r }) => !r.derived && baseTableOf(r) === cte.name);
    const later = ctes.slice(i + 1).flatMap((c) => tablesRead(c.select));
    const other = [...readsElsewhere(query), ...later].filter((t) => t === cte.name).length;
    const uses = own.length + other;
    if (uses === 0) {
      notes.push({ name: cte.name, kind: 'unused', text: `\`${cte.name}\` is never read, so it never runs.`, span: cte.nameSpan });
      continue;
    }
    let why: string | null = null;
    if (cte.materialized === true) why = 'it is written AS MATERIALIZED';
    else if (other > 0) why = other === uses ? 'a subquery or another WITH query reads it' : `it is read ${plural(uses, 'time')}, and runs once for all of them`;
    else if (uses > 1 && cte.materialized !== false) why = `it is read ${String(uses)} times, and runs once for all of them`;
    else {
      const shape = whyNotInlinable(cte.select, cte.columnNames);
      if (shape) why = `its query ${shape}`;
      else if (own.some(({ r }) => nullable.has(r.name))) why = 'it is on the side of an outer join padded with NULLs, where its WHERE would mean something else in the outer one';
    }

    if (why === null) {
      // Inlined, at each place this query reads it (more than one only for NOT MATERIALIZED).
      let merged: SelectStatement = query;
      let failed: string | null = null;
      for (const { index } of own) {
        const out = inline(merged, index, cte.select);
        if (!out.ok) {
          if ('error' in out) return { ok: false, error: out.error };
          failed = out.why;
          break;
        }
        merged = out.ast;
      }
      if (failed === null) {
        query = merged;
        notes.push({ name: cte.name, kind: 'inlined', text: inlinedText(cte.name, cte.select), span: cte.nameSpan });
        continue;
      }
      why = failed;
    }

    const made = materialize(cte.name, cte.select, cte.columnNames, sql, work, run, `The WITH query \`${cte.name}\``);
    if (!made.ok) return made;
    work = { ...work, tables: { ...work.tables, [cte.name]: made.table } };
    notes.push({ name: cte.name, kind: 'materialized', text: materializedText(cte.name, made.table.rows.length, why), span: cte.nameSpan });
  }

  // Then each subquery in this query's own FROM and JOINs.
  for (let index = 0; index < refsOf(query).length; index++) {
    const ref = refsOf(query)[index]!;
    if (!ref.derived) continue;
    const { select, columnNames } = ref.derived;
    let why = whyNotInlinable(select, columnNames);
    if (why) why = `its query ${why}`;
    else if (nullable.has(ref.name)) why = 'it is on the side of an outer join padded with NULLs, where its WHERE would mean something else in the outer one';
    if (why === null) {
      const out = inline(query, index, select);
      if (out.ok) {
        query = out.ast;
        notes.push({ name: ref.name, kind: 'inlined', text: inlinedText(ref.name, select), span: ref.span });
        continue;
      }
      if ('error' in out) return { ok: false, error: out.error };
      why = out.why;
    }
    // Its name is the table's, for this query: a stored table or WITH query of that name read anywhere else in it would
    // read this instead.
    const readElsewhere =
      tablesRead(elsewhere(query)).includes(ref.name) ||
      refsOf(query).some((r, i) => i !== index && (r.derived ? tablesRead(r.derived.select).includes(ref.name) : baseTableOf(r) === ref.name));
    // (Its own query may read a table of its name: that runs before this name is taken.)
    if (work.tables[ref.name] !== undefined && readElsewhere) {
      return {
        ok: false,
        error: {
          message: `The subquery's name \`${ref.name}\` is also a table this query reads.`,
          hint: 'Give the subquery a name of its own: the query could not tell the two apart.',
          from: ref.span.from,
          to: ref.span.to,
        },
      };
    }
    const made = materialize(ref.name, select, columnNames, sql, work, run, `The subquery \`${ref.name}\``);
    if (!made.ok) return made;
    work = { ...work, tables: { ...work.tables, [ref.name]: made.table } };
    const replaced: TableRef = { name: ref.name, span: ref.span };
    query =
      index === 0
        ? { ...query, from: replaced }
        : { ...query, joins: query.joins!.map((j, i) => (i + 1 === index ? { ...j, table: replaced } : j)) };
    notes.push({ name: ref.name, kind: 'materialized', text: materializedText(ref.name, made.table.rows.length, why), span: ref.span });
  }

  const { with: _with, ...rest } = query;
  return { ok: true, ast: rest, db: work, notes };
}
