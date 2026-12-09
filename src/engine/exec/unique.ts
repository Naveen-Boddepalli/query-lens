/**
 * Enforcing `UNIQUE` (plan.md §25.4 B3c). A unique constraint is not a rule checked somewhere else — it *is* an
 * index lookup: before a new key goes in, the index is asked whether it is already there, and if it is the statement
 * is rejected. That is why every unique constraint is backed by an index, and why an `INSERT` into a table with one
 * reads index pages even though it never scans anything. Each check below narrates that lookup, real page reads and
 * all; on a violation it throws, and `runQuery` turns the throw into the statement's error — no change is made,
 * because a write's rows only reach the table when the whole statement succeeds.
 */

import type { IndexSpec, Row, SqlValue } from '../types.ts';
import type { ExecContext } from './operators.ts';
import { fetchHeapPage, headerAt, rowAt } from './operators.ts';
import { countsForUnique, txnName } from '../mvcc.ts';
import { describeUniqueKey, emitIndexLookup, indexNameOf, indexSpecsOf, keyValuesOf, resolveClustered } from '../index/index.ts';
import type { RowPointer } from '../index/index.ts';

/** A statement tried to put a key into a unique index that already holds it. */
export class UniqueViolation extends Error {
  readonly index: string;
  readonly columns: readonly string[];
  readonly values: readonly SqlValue[];
  readonly holder: RowPointer;

  constructor(index: string, columns: readonly string[], values: readonly SqlValue[], holder: RowPointer) {
    super(`duplicate key value violates unique index ${index}`);
    this.index = index;
    this.columns = columns;
    this.values = values;
    this.holder = holder;
  }
}

/** Asks the unique index whether `values` is already there; throws `UniqueViolation` if it is. */
function checkKey(ctx: ExecContext, spec: IndexSpec, values: readonly SqlValue[], statement: 'INSERT' | 'UPDATE'): void {
  const name = indexNameOf(spec.columns);
  const tree = ctx.trees[name];
  if (!tree) return;
  // A NULL in the key is never equal to another NULL, so it can conflict with nothing: there is nothing to look up.
  if (values.some((v) => v === null)) {
    ctx.emit(`The UNIQUE index on \`${name}\` has a NULL in this key, and NULL is not equal to NULL, so it cannot conflict with any entry — no lookup is needed.`, {
      stage: 'execute',
      op: statement === 'INSERT' ? 'Insert' : 'Update',
      rowsProduced: 0,
    });
    return;
  }

  const key = describeUniqueKey(spec.columns, values);
  ctx.emit(`${statement} checks the UNIQUE index on \`${name}\` before it changes anything: is there already an entry for ${key}?`, {
    stage: 'execute',
    op: statement === 'INSERT' ? 'Insert' : 'Update',
    rowsProduced: 0,
  });
  const versioned = ctx.heap.snapshot !== undefined;
  const outcome = emitIndexLookup(
    ctx.emit,
    tree,
    values,
    ctx.pool,
    name,
    ctx.locks,
    false,
    versioned
      ? `Found entries for ${key} — but an index keeps an entry for every version, so each one's version is read on the heap to see whether it still holds the key.`
      : `Found ${key} — the key is already taken, so ${statement} will be rejected.`,
  );
  if (versioned && outcome.pointers.length > 0) {
    // Under versions (plan.md §29.5 N2) an entry may lead to a version that is gone, or to this row's own old one.
    const op = statement === 'INSERT' ? 'Insert' : 'Update';
    const holder = outcome.pointers.find((pointer) => {
      fetchHeapPage(ctx, pointer);
      const header = headerAt(ctx.heap, pointer);
      if (!header) return true;
      const own = ctx.versions?.replacing.has(header.row) === true;
      const counts = !own && countsForUnique(header, ctx.heap.snapshot!);
      ctx.emit(
        counts
          ? `The entry leads to a version made by ${txnName(header.xmin)} that still holds ${key}, so ${statement} will be rejected.`
          : `The entry leads to a version that does not count: ${own ? 'it is a version of the very row this statement is changing' : `made by ${txnName(header.xmin)}${header.xmax === null ? '' : ` and removed by ${txnName(header.xmax)}`}, it no longer holds the key`}.`,
        { stage: 'execute', op, rowsProduced: 0 },
      );
      return counts;
    });
    if (holder) throw new UniqueViolation(name, spec.columns, values, holder);
    ctx.emit(`No version still holds ${key}, so the key is free and ${statement} goes on.`, { stage: 'execute', op, rowsProduced: 0 });
    return;
  }
  if (outcome.pointer) {
    // On a clustered table's secondary UNIQUE index, `pointer` is a sentinel — the row that has the key needs the
    // same second descent any other match through this index would (plan.md §25.4 B3e), so the error can still say
    // which row holds it, not just that one does.
    const clusterKey = outcome.clusterKeys?.[0];
    const clusteredTree = tree.clusteredVia !== undefined ? ctx.trees[tree.clusteredVia] : undefined;
    const holder =
      clusterKey && clusteredTree
        ? (resolveClustered(ctx.emit, clusteredTree, tree.clusteredVia!, clusterKey, ctx.pool, ctx.locks) ?? outcome.pointer)
        : outcome.pointer;
    throw new UniqueViolation(name, spec.columns, values, holder);
  }
  ctx.emit(`No entry for ${key}, so the key is free and ${statement} goes on.`, {
    stage: 'execute',
    op: statement === 'INSERT' ? 'Insert' : 'Update',
    rowsProduced: 0,
  });
}

/** Every unique index of the table, checked for the row an `INSERT` is about to add. */
export function enforceUniqueOnInsert(ctx: ExecContext, row: Row): void {
  for (const spec of indexSpecsOf(ctx.table)) {
    if (spec.unique) checkKey(ctx, spec, keyValuesOf(row, spec.columns), 'INSERT');
  }
}

/** The one unique index `spec`, checked for the values an `UPDATE` is about to give a row (its old entry is already out of the tree). */
export function enforceUniqueOnUpdate(ctx: ExecContext, spec: IndexSpec, values: readonly SqlValue[]): void {
  if (spec.unique) checkKey(ctx, spec, values, 'UPDATE');
}

/** What the row holding a taken key looks like, for the error's hint. */
export function holderOf(ctx: ExecContext, violation: UniqueViolation): Row | null {
  return rowAt(ctx, violation.holder);
}
