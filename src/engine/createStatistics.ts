/**
 * `CREATE STATISTICS` (plan.md §28.5 Q1): an extended statistics object over two columns of one table, PostgreSQL's
 * statement and spelling. It defines what to learn about the pair — how far one fixes the other (`dependencies`), how
 * many distinct pairs there are (`ndistinct`) and which pairs are common (`mcv`): no row changes and the table keeps its shape. The
 * definition goes back to the caller, which keeps it on the table as it keeps `ANALYZE`'s statistics.
 *
 * When the planner reads it follows the rule every column's statistics follow here: a table that has never been
 * analyzed is estimated off its live rows, so the object counts at once; a table that has been is estimated off that
 * snapshot, which knows nothing of an object made after it, so the object counts once `ANALYZE` runs again — as in
 * PostgreSQL, where `CREATE STATISTICS` builds nothing until the next `ANALYZE`.
 */

import { emitCreateStatisticsParseEvents } from './parser/display.ts';
import type { CreateStatisticsStatement } from './parser/index.ts';
import { computeExtended, extendedToRows } from './stats.ts';
import type { Emit } from './trace.ts';
import type { Database, ExtendedStatisticsDef, QueryError, RunResult } from './types.ts';

const percent = (f: number) => `${String(Math.round(f * 100))}%`;

/** Why the statement cannot run on `db`, or null: the table, both columns and an unused name. */
function refusal(ast: CreateStatisticsStatement, db: Database): QueryError | null {
  const table = db.tables[ast.table.name];
  if (!table || table.source !== undefined) {
    const known = Object.keys(db.tables).filter((name) => db.tables[name]!.source === undefined);
    return { message: `There is no table called \`${ast.table.name}\`.`, hint: `Tables: ${known.join(', ')}.`, from: ast.table.span.from, to: ast.table.span.to };
  }
  for (const column of ast.columns) {
    if (!table.columns.includes(column.name)) {
      return { message: `\`${table.name}\` has no column \`${column.name}\`.`, hint: `Columns: ${table.columns.join(', ')}.`, from: column.span.from, to: column.span.to };
    }
  }
  for (const other of Object.values(db.tables)) {
    if ((other.statistics ?? []).some((s) => s.name === ast.name)) {
      return {
        message: `Statistics called \`${ast.name}\` already exist, on \`${other.name}\`.`,
        hint: 'Give these another name. Choosing the dataset again starts its tables with none.',
        from: ast.span.from,
        to: ast.span.to,
      };
    }
  }
  return null;
}

export function runCreateStatistics(ast: CreateStatisticsStatement, db: Database, emit: Emit, drain: () => RunResult['events']): RunResult {
  const error = refusal(ast, db);
  if (error) return { events: drain(), rows: [], error };
  const table = db.tables[ast.table.name]!;
  emitCreateStatisticsParseEvents(emit, ast);

  const definition: ExtendedStatisticsDef = { name: ast.name, columns: [ast.columns[0].name, ast.columns[1].name], kinds: ast.kinds };
  // Computed here only to say what the object will tell the planner; the caller keeps the definition, not these.
  const now = computeExtended(table.rows, definition);
  const [a, b] = definition.columns;
  const facts: string[] = [];
  for (const d of now.dependencies ?? []) {
    facts.push(
      d.degree === 1
        ? `\`${d.from}\` fixes \`${d.to}\` outright (degree 1)`
        : `\`${d.from}\` fixes \`${d.to}\` in ${percent(d.degree)} of rows (degree ${d.degree.toFixed(2)})`,
    );
  }
  if (now.ndistinct !== undefined) facts.push(`there are ${String(now.ndistinct)} distinct pairs of \`${a}\` and \`${b}\``);
  if (now.mcv) facts.push(`the mcv list holds ${String(now.mcv.entries.length)} pairs with their row counts`);
  const when = table.stats
    ? `\`${table.name}\` was analyzed before these existed, so the planner goes on reading that snapshot and leaves \`${ast.name}\` out until ANALYZE ${table.name} runs again — as PostgreSQL does.`
    : `\`${table.name}\` has not been analyzed, so the planner reads its live rows — these included — from the next query on. ANALYZE ${table.name} would store a snapshot instead.`;
  const rows = extendedToRows(now);
  emit(`CREATE STATISTICS defined \`${ast.name}\` on \`${table.name}\`(${a}, ${b}). As of now ${facts.join(', and ')}. ${when}`, { stage: 'result', rows });
  return { events: drain(), rows, statistics: { table: table.name, definition } };
}
