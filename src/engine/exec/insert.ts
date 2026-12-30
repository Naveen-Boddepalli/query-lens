/**
 * Executes an `INSERT`: writes the new row onto the heap page it lands on —
 * the last page, if it has room, or a fresh one otherwise — and, if the
 * table is indexed, adds its key to the B+Tree with the real `insert`
 * algorithm, real leaf/internal splits included (plan.md §22.2, the write
 * path's second statement).
 *
 * There is no scan and nothing to find, so unlike `DELETE` this needs no
 * find-then-mutate pass: one row, one page, at most one tree insert. An
 * `INSERT` of several rows (plan.md §30 E3) is this once per row, in the order
 * written: each is on its page and in every tree before the next is checked,
 * so a UNIQUE index also refuses a key the statement itself gives twice.
 */

import type { Row } from '../types.ts';
import { enforceUniqueOnInsert } from './unique.ts';
import type { ExecContext } from './operators.ts';
import { entryFor, height, indexNameOf, indexSpecsOf, insertAmong, keyText, keyValuesOf } from '../index/index.ts';
import type { RowPointer } from '../index/index.ts';
import { writerName } from './versions.ts';

export interface InsertOutcome {
  row: Row;
  /** Where its index entries point. */
  pointer: RowPointer;
}

/** Where the new row lands: the last heap page, if it has room, or a fresh one. */
function targetPage(ctx: ExecContext): { pageId: number; slot: number; isNewPage: boolean; rid?: number; said?: string } {
  // A logged heap keeps rows in fixed slots (plan.md §28.5 I2), and its free-space map says which one (§29.5 K3).
  if (ctx.log) return ctx.log.insertTarget();
  const lastPage = ctx.heap.pages[ctx.heap.pages.length - 1]!;
  const hasRoom = lastPage.rows.length < ctx.options.rowsPerPage;
  return hasRoom
    ? { pageId: lastPage.pageId, slot: lastPage.rows.length, isNewPage: false }
    : { pageId: ctx.heap.pages.length, slot: 0, isNewPage: true }; // `runQuery` left room for it before the index pages
}

/**
 * One clause summarising what the B+Tree insert had to do beyond the plain
 * add. Exported: `exec/update.ts` reuses it for the "add the new key" half
 * of a reindex.
 */
export function summarizeInsert(nodesBefore: number, nodesAfter: number, heightBefore: number, heightAfter: number): string {
  if (nodesAfter === nodesBefore) return 'the leaf had room, so no split was needed';
  const added = nodesAfter - nodesBefore;
  return `a split added ${added} node${added === 1 ? '' : 's'}${
    heightAfter > heightBefore ? `, and the tree grew to height ${heightAfter}` : ''
  }`;
}

/** Adds `row`'s entry to every index the table declares, skipping one whose leading column is NULL. */
function insertIntoIndex(ctx: ExecContext, row: Row, pointer: RowPointer): void {
  for (const spec of indexSpecsOf(ctx.table)) {
    const name = indexNameOf(spec.columns);
    const tree = ctx.trees[name];
    if (!tree) continue;
    const values = keyValuesOf(row, spec.columns);
    if (values[0] === null) continue; // a NULL leading column is never indexed — nothing to add

    const nodesBefore = Object.keys(tree.nodes).length;
    const heightBefore = height(tree);
    const { key, pointer: stored } = entryFor(spec.columns, row, pointer, ctx.table.clusteredKey);
    insertAmong(ctx.trees, tree, key, stored);
    const nodesAfter = Object.keys(tree.nodes).length;
    const heightAfter = height(tree);

    ctx.emit(
      `The \`${name}\` B+Tree gets key ${keyText(values)} — ${summarizeInsert(nodesBefore, nodesAfter, heightBefore, heightAfter)}.`,
      { stage: 'execute', op: 'Insert', rowsProduced: 1 },
    );
  }
}

export function executeInsert(row: Row, ctx: ExecContext): InsertOutcome {
  // A UNIQUE index is asked first — a rejected INSERT must not have touched the heap or any other tree.
  enforceUniqueOnInsert(ctx, row);

  if (ctx.versions) {
    // Under versions (plan.md §29.5 N2) the row is a version made by this transaction, in the table's next slot.
    const placed = ctx.versions.place(ctx, row);
    ctx.emit(
      `Insert writes the new row into slot ${String(placed.slot)} of ${placed.isNewPage ? `a fresh page, ${String(placed.pointer.pageId)}` : `page ${String(placed.pointer.pageId)}`}, as a version made by ${writerName(ctx.versions)}: no other snapshot sees it until ${writerName(ctx.versions)} commits.`,
      { stage: 'execute', op: 'Insert', rowsProduced: 1 },
    );
    insertIntoIndex(ctx, row, placed.pointer);
    return { row, pointer: placed.pointer };
  }

  const { pageId, slot, isNewPage, rid, said } = targetPage(ctx);

  ctx.locks.acquire(
    pageId,
    'exclusive',
    isNewPage
      ? `Take an exclusive lock on page ${pageId} — a fresh page for the new row, since ${ctx.log ? 'no page has room' : 'the last one is full'}.`
      : `Take an exclusive lock on page ${pageId} — INSERT is about to add a row to it.`,
  );

  if (isNewPage) {
    const written = ctx.pool.write(pageId);
    if (written) ctx.pool.unpin(written.frameId);
  } else {
    const fetched = ctx.pool.fetch(pageId);
    if (fetched) ctx.pool.unpin(fetched.frameId);
    ctx.pool.markDirty(pageId);
  }

  if (ctx.log) ctx.log.change(pageId, rid ?? slot, null, row);
  ctx.emit(
    said ??
      (isNewPage
        ? `Insert writes the new row onto a fresh page, ${pageId} — the last page was full.`
        : `Insert writes the new row onto page ${pageId}, which had room for it.`),
    { stage: 'execute', op: 'Insert', rowsProduced: 1 },
  );
  ctx.locks.release(pageId, 'exclusive');

  // The next row of the same statement goes after this one. (A logged heap keeps its own slots.)
  if (!ctx.log) {
    if (isNewPage) {
      ctx.heap.firstRowIndex.push(ctx.heap.pages.reduce((n, page) => n + page.rows.length, 0));
      ctx.heap.pages.push({ pageId, table: ctx.heap.table, rows: [row] });
    } else {
      const last = ctx.heap.pages[ctx.heap.pages.length - 1]!;
      last.rows.push(row);
      last.rids?.push((last.rids.at(-1) ?? -1) + 1);
    }
  }

  const pointer = { pageId, slot };
  insertIntoIndex(ctx, row, pointer);

  return { row, pointer };
}
