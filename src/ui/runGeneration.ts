/**
 * plan.md §29.5 V6. Run generation: how an external sort turns unsorted records into the sorted runs it will merge.
 *
 * *Load, sort, store* fills memory, sorts it and writes it out, so every run is exactly the size of memory.
 * *Replacement selection* (Knuth, TAOCP vol. 3 §5.4.1) writes one record at a time — the smallest in memory that can
 * still extend the run — and reads the next record into its place. A record smaller than the last one written cannot
 * join this run, so it waits in memory for the next. On random input the runs average twice the memory.
 *
 * As in `externalSort.ts`, all the buffer pages hold records. A real sort keeps one back to read into and one to write
 * from; both methods would lose them alike.
 */

export type RunMethod = 'load-sort' | 'replacement';

/** One record leaving memory for the run on disk, and what took its place. */
export interface SelectionStep {
  /** Which run the record went to, from 0. */
  run: number;
  written: number;
  /** The record read into the free place; null once the input is used up. */
  read: number | null;
  /** The record read is smaller than the one just written, so it waits for the next run. */
  waits: boolean;
  /** How many records in memory are waiting for the next run, after this step. */
  waiting: number;
}

export function loadSortStore(input: readonly number[], capacity: number): number[][] {
  const runs: number[][] = [];
  for (let i = 0; i < input.length; i += capacity) {
    runs.push(input.slice(i, i + capacity).sort((a, b) => a - b));
  }
  return runs;
}

/** An array scan finds the smallest, where a real sort keeps a heap: the choice is the same, and memory here is small. */
export function replacementSelection(
  input: readonly number[],
  capacity: number,
): { runs: number[][]; steps: SelectionStep[] } {
  const memory = input.slice(0, capacity).map((value) => ({ value, run: 0 }));
  let next = memory.length;
  const runs: number[][] = [];
  const steps: SelectionStep[] = [];

  while (memory.length > 0) {
    let at = 0;
    for (let i = 1; i < memory.length; i++) {
      const a = memory[i]!;
      const b = memory[at]!;
      if (a.run < b.run || (a.run === b.run && a.value < b.value)) at = i;
    }
    const { value: written, run } = memory[at]!;
    (runs[run] ??= []).push(written);

    const read = next < input.length ? input[next++]! : null;
    const waits = read !== null && read < written;
    if (read === null) memory.splice(at, 1);
    else memory[at] = { value: read, run: waits ? run + 1 : run };
    steps.push({ run, written, read, waits, waiting: memory.filter((r) => r.run > run).length });
  }
  return { runs, steps };
}
