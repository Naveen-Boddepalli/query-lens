/**
 * Indexes that last (plan.md §29.5 K1). With the log on, a table's B+Trees are kept with the log between statements —
 * built from the heap once, then changed only by the writes themselves: an insert splits a real leaf and the split
 * stays, a delete leaves a leaf under-full and it stays so. Without the log, every statement still builds its trees
 * from the rows (rule 10: the default numbers do not move).
 *
 * A kept entry points at its row's **physical slot** — page and slot on that page, which a row keeps for as long as the
 * log runs. A statement's heap lists only a page's live rows, so its pointers are positions among them; the kept trees
 * are translated to those positions when a statement begins and back when it ends. A slot with no row — one a separator
 * still names after its row has gone, or an empty one an insert takes from the free-space map (plan.md §29.5 K3) —
 * gets a fractional position between its live neighbours, one of its own for each such slot on the page, so it keeps
 * its order among them and comes back to the same slot.
 *
 * Index pages are not logged (K2 would log them). A rollback undoes each change's index entries the way it undoes the
 * row — logically, entry by entry, as its compensation records are written — and a crash loses the kept trees, which
 * the first statement after recovery builds again from the recovered heap.
 */

import { buildIndexes, deleteKey, entryFor, indexNameOf, indexSpecsOf, insert, keyValuesOf } from '../index/index.ts';
import { isEntry } from '../index/btree.ts';
import type { BPlusTree, BTreeNode, EntryKey, IndexKey, RowPointer } from '../index/btree.ts';
import type { Heap } from '../storage/page.ts';
import type { IndexBuildOptions, Row, Table } from '../types.ts';
import type { EngineLog } from './engineLog.ts';
import type { Cell, PageId } from './wal.ts';

/** Each table's kept trees, by index name, their pointers physical slots. */
export type KeptIndexes = Record<string, Record<string, BPlusTree>>;

function cloneNode(n: BTreeNode): BTreeNode {
  return n.kind === 'leaf' ? { ...n, keys: [...n.keys], pointers: [...n.pointers] } : { ...n, keys: [...n.keys], children: [...n.children] };
}

export function cloneTree(tree: BPlusTree): BPlusTree {
  return { ...tree, nodes: Object.fromEntries(Object.entries(tree.nodes).map(([id, n]) => [id, cloneNode(n)])) };
}

/** Every key and pointer of `tree`, its slot mapped by `slot`; page ids renumbered from `firstPageId` in their order. */
function remap(tree: BPlusTree, slot: (page: number, at: number) => number, firstPageId?: number): BPlusTree {
  const key = (k: IndexKey): IndexKey => (isEntry(k) && k.page >= 0 ? ({ ...k, slot: slot(k.page, k.slot) } satisfies EntryKey) : k);
  const pointer = (p: RowPointer): RowPointer => (p.pageId >= 0 ? { pageId: p.pageId, slot: slot(p.pageId, p.slot) } : p);
  const nodes: Record<string, BTreeNode> = {};
  const order = Object.values(tree.nodes).sort((a, b) => a.pageId - b.pageId);
  order.forEach((n, i) => {
    const pageId = firstPageId === undefined ? n.pageId : firstPageId + i;
    nodes[n.id] = n.kind === 'leaf' ? { ...n, pageId, keys: n.keys.map(key), pointers: n.pointers.map(pointer) } : { ...n, pageId, keys: n.keys.map(key), children: [...n.children] };
  });
  return { ...tree, nodes, ...(firstPageId === undefined ? {} : { nextPageId: firstPageId + order.length }) };
}

/** The live slots of each page of a statement's heap, in slot order, as physical slots on the page. */
function slotsOf(heap: Heap, per: number): Map<PageId, number[]> {
  return new Map(heap.pages.map((p, i) => [p.pageId, (p.rids ?? []).map((rid) => rid - i * per)]));
}

/**
 * The position of `physical` among a page's live slots (ascending): a live slot's index, or for an empty one a fraction
 * strictly between the live slots around it, distinct for every empty slot of the page and in slot order.
 */
export function positionAmong(live: readonly number[], physical: number, rowsPerPage: number): number {
  const at = live.indexOf(physical);
  if (at >= 0) return at;
  return live.filter((s) => s < physical).length - 1 + (physical + 1) / (rowsPerPage + 1);
}

/** The empty slot a fractional position names: `positionAmong`'s inverse. */
const emptySlotAt = (position: number, rowsPerPage: number): number => Math.round((position - Math.floor(position)) * (rowsPerPage + 1)) - 1;

/** A statement's view of the kept trees, and how to keep what it leaves. */
export interface KeptView {
  trees: Record<string, BPlusTree>;
  /** Whether the trees came from the log (true) or were built from the heap because none was kept yet. */
  kept: boolean;
  /** Where a pointer to slot `physical` of `page` points in this statement's heap: `positionAmong` that page's live rows. */
  position: (page: PageId, physical: number) => number;
}

/**
 * The trees a statement on `table` runs on: the kept ones, translated to `heap`'s positions and numbered from
 * `firstPageId` — or, when the log keeps none for it yet, built from the heap as before.
 */
export function viewKept(log: EngineLog, table: Table, heap: Heap, firstPageId: number, build: IndexBuildOptions | undefined): KeptView & { back: (trees: Record<string, BPlusTree>, after: EngineLog) => Record<string, BPlusTree> } {
  const per = log.rowsPerPage;
  const kept = log.indexes?.[table.name];
  const live = slotsOf(heap, per);
  const toPosition = (page: number, physical: number): number => positionAmong(live.get(page) ?? [], physical, per);
  let trees: Record<string, BPlusTree>;
  if (kept) {
    trees = {};
    let next = firstPageId;
    for (const spec of indexSpecsOf(table)) {
      const name = indexNameOf(spec.columns);
      const tree = kept[name];
      if (!tree) continue;
      trees[name] = remap(tree, toPosition, next);
      next = trees[name].nextPageId;
    }
  } else {
    trees = buildIndexes(heap, indexSpecsOf(table), undefined, firstPageId, build, table.clusteredKey);
  }
  const back = (after: Record<string, BPlusTree>, log2: EngineLog): Record<string, BPlusTree> => {
    // A whole position past a page's live rows at the start is a row this statement put after them: the page's new
    // slots past its last live one, in order. A row put into an empty slot between them has that slot's fraction.
    const t = log2.tables[table.name]!;
    const added = new Map<PageId, number[]>();
    const before = new Set(heap.pages.flatMap((p) => p.rids ?? []));
    for (const rid of [...t.rids].sort((a, b) => a - b)) {
      if (before.has(rid)) continue;
      const page = t.pages[Math.floor(rid / per)]!;
      const slot = rid % per;
      if (slot < Math.max(-1, ...(live.get(page) ?? []))) continue;
      added.set(page, [...(added.get(page) ?? []), slot]);
    }
    const toPhysical = (page: number, position: number): number => {
      if (!Number.isInteger(position)) return emptySlotAt(position, per);
      const slots = live.get(page) ?? [];
      if (position < slots.length) return slots[position]!;
      return added.get(page)?.[position - slots.length] ?? position;
    };
    return Object.fromEntries(Object.entries(after).map(([name, tree]) => [name, remap(tree, toPhysical)]));
  };
  return { trees, kept: kept !== undefined, back, position: toPosition };
}

const rowOf = (cell: Cell): Row | null => (cell === null ? null : (JSON.parse(String(cell)) as Row));

/**
 * A rollback's compensation record put `key` back from `from` to `to`: each kept tree of its table drops the entry for
 * the row it held and takes one for the row it holds again — the index undone logically, entry by entry.
 */
export function undoIndexEntry(log: EngineLog, key: string, from: Cell, to: Cell): void {
  const at = key.lastIndexOf('#');
  const table = key.slice(0, at);
  const rid = Number(key.slice(at + 1));
  const kept = log.indexes?.[table];
  const t = log.tables[table];
  const shape = log.base.tables[table];
  if (!kept || !t || !shape) return;
  // Copied before it changes: a statement's copy of the log shares its trees with the log it was copied from.
  const trees = Object.fromEntries(Object.entries(kept).map(([name, tree]) => [name, cloneTree(tree)]));
  log.indexes = { ...log.indexes, [table]: trees };
  const pointer: RowPointer = { pageId: t.pages[Math.floor(rid / log.rowsPerPage)]!, slot: rid % log.rowsPerPage };
  const gone = rowOf(from);
  const back = rowOf(to);
  for (const spec of indexSpecsOf(shape)) {
    const tree = trees[indexNameOf(spec.columns)];
    if (!tree) continue;
    if (gone && keyValuesOf(gone, spec.columns)[0] !== null) deleteKey(tree, entryFor(spec.columns, gone, pointer, undefined).key);
    if (back && keyValuesOf(back, spec.columns)[0] !== null) {
      const entry = entryFor(spec.columns, back, pointer, undefined);
      insert(tree, entry.key, entry.pointer);
    }
  }
}
