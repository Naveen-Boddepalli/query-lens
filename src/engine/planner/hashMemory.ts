/**
 * A hash join with a memory budget (plan.md §29.5 V4). By default the engine's hash join builds its table in memory
 * however big the build side is, so it reads each side once and nothing else — and then every join shape over the same
 * tables costs the same, the sum of their pages, so a bushy plan can never be cheaper. With
 * `EngineOptions.hashJoinMemory: 'pool'` the build side may hold as many pages as the buffer pool has frames, the
 * budget a sort gets; a bigger one is partitioned first, Grace's way (Ramakrishnan & Gehrke §14.4.3, and
 * `/tools/hash-join`): both sides hashed on the join key into `memPages − 1` partitions, each written to pages of its
 * own and read back, until each partition's build side fits. Then a small join result is a better build side than a
 * big stored table — which only a bushy plan can choose, since a left-deep plan's build side is always a table.
 *
 * This file is the price, shared by the cost model (`cost.ts`), the bushy search (`joinShapes.ts`) and the executor's
 * decision to partition (`exec/operators.ts`), so the three cannot disagree on when a build side fits.
 */

/** Partitioning passes stop here, as `/tools/hash-join`'s do: keys that hash alike never separate. */
export const GRACE_MAX_LEVELS = 3;

/** Partitions one pass makes: one page reads the input while each of the others fills a partition. */
export const graceFanOut = (memPages: number): number => Math.max(2, memPages - 1);

/** Pages `rows` take, `rowsPerPage` to a page: none for no rows. */
export const pagesFor = (rows: number, rowsPerPage: number): number => Math.ceil(Math.max(0, rows) / rowsPerPage);

/**
 * How many partitioning passes a build side of `buildPages` needs with `memPages` of memory: none when it fits, else
 * as many as splitting it evenly `graceFanOut` ways at a time takes to fit — at most `GRACE_MAX_LEVELS`.
 */
export function graceLevels(buildPages: number, memPages: number): number {
  if (!Number.isFinite(memPages) || buildPages <= memPages) return 0;
  const fanOut = graceFanOut(memPages);
  let levels = 0;
  for (let size = buildPages; size > memPages && levels < GRACE_MAX_LEVELS; size = Math.ceil(size / fanOut)) levels += 1;
  return levels;
}

/**
 * What partitioning adds to a hash join's price: each pass writes every page of both sides and reads it back, so
 * `2 × levels × (pages(build) + pages(probe))` — the textbook's `3(M + N)` for one pass, less the first read of each
 * side, which the sides' own price already counts. Zero when the build side fits, or with no budget (`memPages`
 * absent: the default, unbounded hash join).
 */
export function gracePrice(buildRows: number, probeRows: number, rowsPerPage: number, memPages: number | undefined): { levels: number; pages: number } {
  if (memPages === undefined) return { levels: 0, pages: 0 };
  const build = pagesFor(buildRows, rowsPerPage);
  const levels = graceLevels(build, memPages);
  return { levels, pages: 2 * levels * (build + pagesFor(probeRows, rowsPerPage)) };
}
