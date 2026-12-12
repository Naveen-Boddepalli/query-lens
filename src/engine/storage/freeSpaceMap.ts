/**
 * A free-space map (plan.md §29.5 K3): for a table whose rows keep fixed slots, the slots an insert may take, page by
 * page. An insert asks the map first and takes the first page with room, and on it the first free slot; only when the
 * map has nothing does the heap grow a page. PostgreSQL keeps one beside each table (its `_fsm` fork) for the same
 * reason: without it, a slot a delete or a `VACUUM` emptied stays empty for good, and the table only ever grows.
 *
 * Two heaps here keep one. The write-ahead log's (`recovery/engineLog.ts`): a slot a delete emptied goes in when the
 * delete commits, never before — until then its undo may need to put the row back — and a slot an insert took comes
 * back when the insert is rolled back. And the versions' (`sessionVersions.ts`): a slot goes in when `VACUUM` takes its
 * version away. Pages hold a fixed number of rows (§29.10), so a page's free space is a count of slots, not of bytes.
 *
 * A map is the table's free slots as rids — slot `rid` is on page index `⌊rid / rowsPerPage⌋` — ascending, so its first
 * is on the first page with room. Plain data: each change returns a new array.
 */

/** A table's free slots, ascending. */
export type FreeSpaceMap = readonly number[];

/** The slot an insert takes: the first free one on the first page with room, or none. */
export const firstFree = (map: FreeSpaceMap | undefined): number | undefined => map?.[0];

/** The map with `slot` taken. */
export const takeSlot = (map: FreeSpaceMap | undefined, slot: number): number[] => (map ?? []).filter((s) => s !== slot);

/** The map with `slots` free. */
export function freeSlots(map: FreeSpaceMap | undefined, slots: Iterable<number>): number[] {
  return [...new Set([...(map ?? []), ...slots])].sort((a, b) => a - b);
}
