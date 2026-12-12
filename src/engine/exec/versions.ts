/**
 * A write to a table kept as versions (plan.md §29.5 N2), PostgreSQL's way. Nothing is overwritten: `DELETE` stamps
 * its transaction into the old version's `xmax`, `UPDATE` does that and writes the new version into a slot of its own,
 * and `INSERT` writes a version whose `xmin` is its transaction. The old version stays on its page for any snapshot
 * that still sees it, and every index keeps its entry for it; `VACUUM` takes both away once no snapshot can.
 *
 * One `VersionWriter` per write statement, over the heap `runQuery` built for it: it changes that heap's pages in
 * place, so what the statement does next — a later row's `UNIQUE` check — reads what it has already done.
 */

import type { FreeSpaceMap } from '../storage/freeSpaceMap.ts';
import type { Heap, Page } from '../storage/page.ts';
import { txnName } from '../mvcc.ts';
import type { RowPointer } from '../index/index.ts';
import type { Row, Snapshot, TupleHeader, VersionedHeap } from '../types.ts';
import { sees } from '../mvcc.ts';
import type { ExecContext } from './operators.ts';

export class VersionWriter {
  readonly xid: number;
  /** The logical rows this statement replaces or deletes: a `UNIQUE` check does not count their old versions. */
  readonly replacing = new Set<number>();
  private readonly free: FreeSpaceMap;
  private nextFree = 0;
  private nextSlot: number;
  private nextRow: number;
  private readonly heap: Heap;
  private readonly rowsPerPage: number;
  constructor(heap: Heap, snapshot: Snapshot, rowsPerPage: number, nextRow: number) {
    this.heap = heap;
    this.xid = snapshot.xid;
    this.rowsPerPage = rowsPerPage;
    // VACUUM removes only versions no snapshot needs. A dead version still on a page
    // occupies its slot, even if this writer cannot see it.
    const used = new Set(heap.pages.flatMap((p) => p.rids ?? []));
    this.nextSlot = heap.pages.length * rowsPerPage;
    this.free = Array.from({ length: this.nextSlot }, (_, i) => i).filter((i) => !used.has(i));
    this.nextRow = nextRow;
  }

  private page(pointer: RowPointer): Page {
    return this.heap.pages.find((p) => p.pageId === pointer.pageId)!;
  }

  /** The slot of the version at `pointer`. */
  slotOf(pointer: RowPointer): number {
    const page = this.page(pointer);
    return page.rids?.[pointer.slot] ?? pointer.slot;
  }

  /** Stamps this transaction into the `xmax` of the version at `pointer`. Returns its header as it was. */
  stamp(pointer: RowPointer): TupleHeader {
    const page = this.page(pointer);
    const was = page.versions![pointer.slot]!;
    page.versions![pointer.slot] = { ...was, xmax: this.xid };
    this.replacing.add(was.row);
    return was;
  }

  /**
   * Writes a new version into the next slot — on the page that slot is on, or a fresh page after the heap's last — and says so
   * through the pool: the page is read (or, new, written) and left dirty. `row` is the logical row it is a version of;
   * absent, it is a new row. Returns where it went.
   */
  place(ctx: ExecContext, image: Row, row?: number): { pointer: RowPointer; slot: number; isNewPage: boolean; header: TupleHeader } {
    const slot = this.free[this.nextFree++] ?? this.nextSlot++;
    const index = Math.floor(slot / this.rowsPerPage);
    let isNewPage = false;
    while (index >= this.heap.pages.length) {
      // The heap's pages are numbered from 0 and `runQuery` left room after them, so page n of the heap is page n.
      const pageId = this.heap.pages.length;
      this.heap.pages.push({ pageId, table: this.heap.table, rows: [], rids: [], versions: [] });
      isNewPage = true;
    }
    const page = this.heap.pages[index]!;
    const header: TupleHeader = { xmin: this.xid, xmax: null, row: row ?? this.nextRow++ };
    page.rows.push(image);
    page.rids!.push(slot);
    page.versions!.push(header);
    ctx.locks.acquire(page.pageId, 'exclusive', `Take an exclusive lock on page ${String(page.pageId)} — the new version goes into slot ${String(slot)} on it.`);
    if (isNewPage) {
      const written = ctx.pool.write(page.pageId);
      if (written) ctx.pool.unpin(written.frameId);
    } else {
      const fetched = ctx.pool.fetch(page.pageId);
      if (fetched) ctx.pool.unpin(fetched.frameId);
      ctx.pool.markDirty(page.pageId);
    }
    ctx.locks.release(page.pageId, 'exclusive');
    return { pointer: { pageId: page.pageId, slot: page.rows.length - 1 }, slot, isNewPage, header };
  }

  /** Where a version is, in words. */
  where(pointer: RowPointer): string {
    return `slot ${String(this.slotOf(pointer))} of page ${String(pointer.pageId)}`;
  }

  /** The heap the statement leaves — every version, in slot order — and the rows its own transaction now sees. */
  result(snapshot: Snapshot): VersionedHeap {
    const all = this.heap.pages.flatMap((page) => page.rows.map((row, i) => ({ row, slot: page.rids![i]!, header: page.versions![i]! })));
    all.sort((a, b) => a.slot - b.slot);
    return {
      rows: all.filter((t) => sees(t.header, snapshot)).map((t) => t.row),
      images: all.map((t) => t.row),
      versions: all.map((t) => t.header),
      slots: all.map((t) => t.slot),
    };
  }
}

/** The narration's name for this statement's transaction. */
export const writerName = (writer: VersionWriter): string => txnName(writer.xid);

/** The next logical row number a new row of `versions` takes. */
export const nextRowOf = (versions: readonly TupleHeader[]): number => Math.max(0, ...versions.map((v) => v.row + 1));
