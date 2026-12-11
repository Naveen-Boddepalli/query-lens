/**
 * Pages. Real engines use ~4–16 KB pages holding hundreds of rows; we hold a
 * handful, because a page you can see the contents of teaches more than a
 * realistic one you cannot. The disclaimer banner covers the difference.
 */

import type { Row, Snapshot, Table, TupleHeader } from '../types.ts';
import { compareValues } from '../value.ts';

function compareRows(a: Row, b: Row, columns: readonly string[]): number {
  for (const column of columns) {
    const cmp = compareValues(a[column] ?? null, b[column] ?? null);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export interface Page {
  pageId: number;
  table: string;
  rows: Row[];
  /**
   * Each row's slot, when the heap keeps rows in fixed slots — a logged heap (plan.md §28.5 I2), where a delete leaves
   * its slot empty. Absent on the engine's ordinary heap, where a row's slot is its place in `rows`.
   */
  rids?: number[];
  /** Each row's version header, parallel to `rows`, on a versioned table's heap (plan.md §29.5 N2). */
  versions?: TupleHeader[];
}

export interface Heap {
  table: string;
  pages: Page[];
  /** Row index (into the table) of the first row on each page. */
  firstRowIndex: number[];
  /** On a versioned table (plan.md §29.5 N2): the reading statement's snapshot, which decides each version's fate. */
  snapshot?: Snapshot;
}

export function buildHeap(table: Table, rowsPerPage: number, firstPageId = 0, snapshot?: Snapshot): Heap {
  if (table.slots) return slottedHeap(table, table.slots, rowsPerPage, firstPageId, snapshot);
  const pages: Page[] = [];
  const firstRowIndex: number[] = [];

  // A CLUSTERED (index-organized) table (plan.md §25.4 B3e) is stored in clustering-key order, not insertion order
  // — its whole reason to exist: rows near each other in key order sit near each other on disk, so a range on that
  // key reads pages in sequence instead of wherever insertion happened to leave them.
  const rows = table.clusteredKey ? [...table.rows].sort((a, b) => compareRows(a, b, table.clusteredKey!)) : table.rows;

  for (let i = 0; i < rows.length; i += rowsPerPage) {
    firstRowIndex.push(i);
    pages.push({
      pageId: firstPageId + pages.length,
      table: table.name,
      rows: rows.slice(i, i + rowsPerPage),
    });
  }

  // An empty table still has one (empty) page, so a scan has something to read.
  if (pages.length === 0) {
    firstRowIndex.push(0);
    pages.push({ pageId: firstPageId, table: table.name, rows: [] });
  }

  return { table: table.name, pages, firstRowIndex };
}

/**
 * A heap whose rows keep fixed slots (plan.md §29.5 N2): slot `s` on page `⌊s / rowsPerPage⌋`, an empty slot left
 * empty. A versioned table is laid out this way, every version where it was written, each with its header.
 */
function slottedHeap(table: Table, slots: readonly number[], rowsPerPage: number, firstPageId: number, snapshot?: Snapshot): Heap {
  const count = Math.max(1, ...slots.map((s) => Math.floor(s / rowsPerPage) + 1));
  const pages: Page[] = Array.from({ length: count }, (_, i) => ({
    pageId: firstPageId + i,
    table: table.name,
    rows: [],
    rids: [],
    ...(table.versions ? { versions: [] } : {}),
  }));
  const firstRowIndex: number[] = pages.map(() => 0);
  const order = slots.map((slot, i) => ({ slot, i })).sort((a, b) => a.slot - b.slot);
  for (const { slot, i } of order) {
    const at = Math.floor(slot / rowsPerPage);
    const page = pages[at]!;
    if (page.rows.length === 0) firstRowIndex[at] = i;
    page.rows.push(table.rows[i]!);
    page.rids!.push(slot);
    if (table.versions) page.versions!.push(table.versions[i]!);
  }
  return { table: table.name, pages, firstRowIndex, ...(snapshot && table.versions ? { snapshot } : {}) };
}

/** Which page holds the row at `rowIndex`. */
export function pageOfRow(heap: Heap, rowIndex: number, rowsPerPage: number): Page | undefined {
  return heap.pages[Math.floor(rowIndex / rowsPerPage)];
}

export function pageById(heap: Heap, pageId: number): Page | undefined {
  return heap.pages.find((p) => p.pageId === pageId);
}

export function rowsOnPage(page: Page): Row[] {
  return page.rows;
}
