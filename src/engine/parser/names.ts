/**
 * Which table a plain column name means in a query that joins several (plan.md §30 E4), and what `t.*` stands for.
 *
 * Both depend on the tables' columns, which text alone does not give, so a caller that has a database passes it to the
 * parser as a `Catalog`. The parser then writes every name out in full, `authors.name`, and everything after it — the
 * grouping checks, the planner, the operators — sees the query as if it had been written that way. Without a catalog
 * (the parser tool, which reads text about tables nobody has defined) a plain name in a join is refused, as unknown.
 */

import type { Expr, GroupByClause, SelectItem, SelectList, SelectStatement, Span, TableRef } from './ast.ts';
import { baseTableOf, mapChildren, selectItemKey } from './ast.ts';
import { ParseError } from './parseError.ts';

/** The tables a query can read, as far as names go. A `Database` is one. */
export interface Catalog {
  tables: Readonly<Record<string, { columns: readonly string[]; source?: string }>>;
}

/** `t.*`, as the SELECT list is read: it stands for `t`'s columns, once FROM and the JOINs have named `t`. */
export interface TableStar {
  kind: 'tableStar';
  table: string;
  span: Span;
}

/** A SELECT list as written, before `expandStars`. */
export type WrittenSelectList = Extract<SelectList, { kind: 'star' }> | { kind: 'columns'; items: (SelectItem | TableStar)[]; span: Span };

/** What the names in a query are looked up in: the caller's tables, and the `WITH` queries read so far. */
export interface NameSource {
  catalog: Catalog | undefined;
  /** Each `WITH` query's columns by its name; `undefined` for one whose columns cannot be told. */
  ctes: ReadonlyMap<string, readonly string[] | undefined>;
}

/** A column reference, wherever one is written. */
interface Ref {
  name: string;
  table?: string;
  span: Span;
}

/** The columns a SELECT returns, by the names a query around it reads them by, or `undefined` when they cannot be told. */
export function outputColumns(select: SelectStatement, source: NameSource): readonly string[] | undefined {
  if (select.select.kind === 'columns') return select.select.items.map((item) => (item.kind === 'column' ? item.name : selectItemKey(item)));
  return select.joins ? undefined : columnsOf(select.from, source);
}

/** The columns of a table in FROM or a JOIN, or `undefined` when they cannot be told. A table that is not there is an error. */
export function columnsOf(ref: TableRef, source: NameSource): readonly string[] | undefined {
  if (ref.derived) return ref.derived.columnNames ?? outputColumns(ref.derived.select, source);
  const stored = baseTableOf(ref);
  if (source.ctes.has(stored)) return source.ctes.get(stored);
  if (!source.catalog) return undefined;
  const table = Object.hasOwn(source.catalog.tables, stored) ? source.catalog.tables[stored] : undefined;
  if (table) return table.columns;
  throw new ParseError(`There is no table called \`${stored}\`.`, ref.span, knownTablesHint(source.catalog));
}

/** The tables there are, for a query that names one there is not. An alias's copy of a table is not one of them. */
export function knownTablesHint(catalog: Catalog): string {
  const known = Object.keys(catalog.tables).filter((name) => catalog.tables[name]!.source === undefined);
  return known.length === 1 ? `The only table is \`${known[0]!}\`.` : `Tables: ${known.join(', ')}.`;
}

const orList = (names: readonly string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)!}`;

/**
 * `ref` with the one table of `tables` that has its column. Left as it is when it already names a table, or when some
 * table's columns cannot be told — the caller then asks for the table name. `fallback` is a last look before a name no
 * table has is refused: true leaves it be, for a caller that has more to say about it.
 */
export function resolveRef<T extends Ref>(ref: T, tables: readonly TableRef[], source: NameSource, fallback?: (name: string) => boolean): T {
  if (ref.table !== undefined || tables.length < 2) return ref;
  const all = tables.map((t) => ({ name: t.name, columns: columnsOf(t, source) }));
  if (all.some((t) => t.columns === undefined)) return ref;
  const holders = all.filter((t) => t.columns!.includes(ref.name));
  if (holders.length === 1) return { ...ref, table: holders[0]!.name };
  if (holders.length > 1) {
    throw new ParseError(
      `\`${ref.name}\` is ambiguous: ${holders.length === 2 ? 'both ' : ''}${holders.map((t) => `\`${t.name}\``).join(' and ')} have a column of that name.`,
      ref.span,
      `Say which one: ${orList(holders.map((t) => `\`${t.name}.${ref.name}\``))}.`,
    );
  }
  if (fallback?.(ref.name)) return ref;
  throw new ParseError(
    `No table in this query has a column called \`${ref.name}\`.`,
    ref.span,
    all.map((t) => `\`${t.name}\` has ${t.columns!.join(', ')}.`).join(' '),
  );
}

/** Resolves names against one set of tables. */
export interface Resolver {
  ref: <T extends Ref>(ref: T, fallback?: (name: string) => boolean) => T;
  /** Every column of an expression, aggregates' arguments too. A subquery is a scope of its own, and is not entered. */
  expr: (expr: Expr, fallback?: (name: string) => boolean) => Expr;
  item: (item: SelectItem) => SelectItem;
  groupBy: (groupBy: GroupByClause) => GroupByClause;
}

export function resolverFor(tables: readonly TableRef[], source: NameSource): Resolver {
  const ref: Resolver['ref'] = (r, fallback) => resolveRef(r, tables, source, fallback);
  const expr: Resolver['expr'] = (e, fallback) => {
    if (e.kind === 'column') return ref(e, fallback);
    if (e.kind === 'aggregate') return e.arg.kind === 'column' ? { ...e, arg: ref(e.arg, fallback) } : e;
    return mapChildren(e, (child) => expr(child, fallback));
  };
  return {
    ref,
    expr,
    item: (item) => {
      if (item.kind === 'column') return ref(item);
      if (item.kind === 'expression') return { ...item, expr: expr(item.expr) };
      return item.arg.kind === 'column' ? { ...item, arg: ref(item.arg) } : item;
    },
    groupBy: (groupBy) => ({ ...groupBy, columns: groupBy.columns.map((column) => ref(column)) }),
  };
}

/**
 * The SELECT list with each `t.*` written out as `t`'s columns, in their order. A one-table query's `t.*` alone is just
 * `*`, which needs nobody to know the columns.
 */
export function expandStars(select: WrittenSelectList, tables: readonly TableRef[], source: NameSource): SelectList {
  if (select.kind === 'star') return select;
  const items: SelectItem[] = [];
  for (const item of select.items) {
    if (item.kind !== 'tableStar') {
      items.push(item);
      continue;
    }
    const table = tables.find((t) => t.name === item.table);
    if (!table) {
      const renamed = tables.find((t) => t.source === item.table);
      throw new ParseError(
        `There is no table called \`${item.table}\` in this query.`,
        item.span,
        renamed
          ? `In this query \`${item.table}\` is called \`${renamed.name}\` — write \`${renamed.name}.*\`.`
          : `This query only knows about ${tables.map((t) => `\`${t.name}\``).join(', ')}.`,
      );
    }
    if (tables.length === 1 && select.items.length === 1) return { kind: 'star', span: item.span };
    const columns = columnsOf(table, source);
    if (!columns) {
      throw new ParseError(`The columns \`${item.table}.*\` stands for are not known here.`, item.span, 'List the columns you want by name.');
    }
    for (const name of columns) items.push({ kind: 'column', name, ...(tables.length > 1 ? { table: table.name } : {}), span: item.span });
  }
  return { ...select, items };
}
