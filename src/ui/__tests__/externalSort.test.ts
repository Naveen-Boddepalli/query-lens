import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { planExternalSort, shuffledRange, SORT_LIMITS, sortInput } from '../externalSort.ts';
import { loadSortStore, replacementSelection } from '../runGeneration.ts';

describe('shuffledRange', () => {
  it('is a permutation of 1..n', () => {
    const out = shuffledRange(20, 42);
    expect([...out].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('is deterministic for a seed and varies across seeds', () => {
    expect(shuffledRange(16, 7)).toEqual(shuffledRange(16, 7));
    expect(shuffledRange(16, 7)).not.toEqual(shuffledRange(16, 8));
  });
});

describe('planExternalSort', () => {
  const base = shuffledRange(32, 1);

  it('produces one fully-sorted run that is a permutation of the input', () => {
    const plan = planExternalSort(base, { pageSize: 2, memPages: 3 });
    const last = plan.passes.at(-1)!;
    expect(last.runs).toHaveLength(1);
    const out = last.runs[0]!.values;
    expect(out).toEqual([...base].sort((a, b) => a - b));
  });

  it('pass 0 is run generation, each run sorted and no larger than memPages worth of pages', () => {
    const plan = planExternalSort(base, { pageSize: 3, memPages: 4 });
    const gen = plan.passes[0]!;
    expect(gen.kind).toBe('generate');
    expect(gen.merges).toEqual([]);
    expect(plan.initialRunCount).toBe(gen.runs.length);
    for (const run of gen.runs) {
      expect(run.values).toEqual([...run.values].sort((a, b) => a - b));
      expect(run.values.length).toBeLessThanOrEqual(plan.memPages * plan.pageSize);
    }
  });

  it('every merge pass fans in at most memPages-1 runs and each output is sorted', () => {
    const plan = planExternalSort(base, { pageSize: 2, memPages: 3 });
    for (const pass of plan.passes.slice(1)) {
      expect(pass.kind).toBe('merge');
      for (const merge of pass.merges) {
        expect(merge.sourceIds.length).toBeLessThanOrEqual(plan.fanIn);
        const out = pass.runs.find((r) => r.id === merge.outputId)!;
        expect(out.values).toEqual([...out.values].sort((a, b) => a - b));
        // Provenance lines up element-for-element with the output run.
        expect(merge.origin).toHaveLength(out.values.length);
      }
    }
  });

  it('I/O is 2 * pageCount per pass, over 1 + mergePassCount passes', () => {
    const plan = planExternalSort(base, { pageSize: 2, memPages: 3 });
    expect(plan.pageCount).toBe(16);
    expect(plan.ioPerPass).toBe(32);
    expect(plan.mergePassCount).toBe(plan.passes.length - 1);
    expect(plan.totalIO).toBe(plan.ioPerPass * (1 + plan.mergePassCount));
  });

  it('more memory means fewer merge passes and less total I/O', () => {
    const tight = planExternalSort(base, { pageSize: 2, memPages: 3 });
    const roomy = planExternalSort(base, { pageSize: 2, memPages: 6 });
    expect(roomy.mergePassCount).toBeLessThan(tight.mergePassCount);
    expect(roomy.totalIO).toBeLessThan(tight.totalIO);
  });

  it('an input that fits in memory needs no merge pass', () => {
    const plan = planExternalSort(shuffledRange(6, 2), { pageSize: 3, memPages: 4 });
    expect(plan.fitsInMemory).toBe(true);
    expect(plan.mergePassCount).toBe(0);
    expect(plan.passes).toHaveLength(1);
    expect(plan.totalIO).toBe(plan.ioPerPass);
  });

  it('clamps memPages to at least 3 so the fan-in makes progress', () => {
    const plan = planExternalSort(base, { pageSize: 2, memPages: 2 });
    expect(plan.memPages).toBe(3);
    expect(plan.fanIn).toBe(2);
  });

  it('always converges to a sorted permutation, for any legal parameters', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: SORT_LIMITS.minRecords, max: SORT_LIMITS.maxRecords }),
        fc.integer({ min: 0, max: 9999 }),
        fc.integer({ min: SORT_LIMITS.minPageSize, max: SORT_LIMITS.maxPageSize }),
        fc.integer({ min: SORT_LIMITS.minMemPages, max: SORT_LIMITS.maxMemPages }),
        (n, seed, pageSize, memPages) => {
          const input = shuffledRange(n, seed);
          const plan = planExternalSort(input, { pageSize, memPages });
          const last = plan.passes.at(-1)!;
          expect(last.runs).toHaveLength(1);
          expect(last.runs[0]!.values).toEqual([...input].sort((a, b) => a - b));
        },
      ),
    );
  });
});

/** plan.md §29.5 V6. */
describe('replacement selection', () => {
  const ascending = (xs: number[]) => [...xs].sort((a, b) => a - b);

  it("averages twice the memory on random input (Knuth, TAOCP vol. 3 §5.4.1), within 10%", () => {
    for (const capacity of [6, 12, 24]) {
      const lengths: number[] = [];
      for (let seed = 0; seed < 10; seed++) {
        // The first run is shorter (about 1.72 memories), and the last two are what the input left.
        lengths.push(...replacementSelection(shuffledRange(4000, seed), capacity).runs.slice(1, -2).map((r) => r.length));
      }
      const average = lengths.reduce((a, b) => a + b, 0) / lengths.length / capacity;
      expect(average, `capacity ${String(capacity)}`).toBeGreaterThan(1.8);
      expect(average, `capacity ${String(capacity)}`).toBeLessThan(2.2);
    }
  });

  it('makes one run of sorted input, and runs of exactly one memory from reversed input', () => {
    expect(replacementSelection(sortInput(64, 1, 'sorted'), 6).runs).toEqual([sortInput(64, 1, 'sorted')]);
    const reversed = sortInput(32, 1, 'reversed');
    expect(replacementSelection(reversed, 6).runs).toEqual(loadSortStore(reversed, 6));
  });

  it('writes sorted runs that hold every record once, all but the last at least a memory long, duplicates included', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 20 }), { maxLength: 80 }), fc.integer({ min: 1, max: 12 }), (input, capacity) => {
        const { runs, steps } = replacementSelection(input, capacity);
        for (const run of runs) expect(run).toEqual(ascending(run));
        expect(ascending(runs.flat())).toEqual(ascending(input));
        for (const run of runs.slice(0, -1)) expect(run.length).toBeGreaterThanOrEqual(capacity);
        expect(runs.length).toBeLessThanOrEqual(loadSortStore(input, capacity).length);
        // The steps are the runs, told one record at a time.
        expect(steps.map((s) => s.written)).toEqual(runs.flat());
        for (const s of steps) expect(s.waits).toBe(s.read !== null && s.read < s.written);
      }),
    );
  });

  it('feeds the same merge: a sorted permutation, in no more merge passes than load-sort-store', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: SORT_LIMITS.minRecords, max: SORT_LIMITS.maxRecords }),
        fc.integer({ min: 0, max: 9999 }),
        fc.constantFrom('shuffled', 'sorted', 'reversed'),
        fc.integer({ min: SORT_LIMITS.minPageSize, max: SORT_LIMITS.maxPageSize }),
        fc.integer({ min: SORT_LIMITS.minMemPages, max: SORT_LIMITS.maxMemPages }),
        (n, seed, order, pageSize, memPages) => {
          const input = sortInput(n, seed, order);
          const load = planExternalSort(input, { pageSize, memPages });
          const plan = planExternalSort(input, { pageSize, memPages, runs: 'replacement' });
          expect(plan.passes.at(-1)!.runs.map((r) => r.values)).toEqual([ascending(input)]);
          expect(plan.mergePassCount).toBeLessThanOrEqual(load.mergePassCount);
          // Load-sort-store's runs fill their pages, so its count is the textbook formula.
          expect(load.totalIO).toBe(load.ioPerPass * load.passes.length);
        },
      ),
    );
  });

  it('counts a part-full last page: runs of 10, 15 and 7 records are 17 pages of two, not 16', () => {
    const plan = planExternalSort(shuffledRange(32, 1), { pageSize: 2, memPages: 3, runs: 'replacement' });
    expect(plan.passes.map((p) => p.runs.map((r) => r.values.length))).toEqual([[10, 15, 7], [25, 7], [32]]);
    expect(plan.passes.map((p) => p.io)).toEqual([16 + 17, 17 + 17, 17 + 16]);
    expect(plan.totalIO).toBe(100);
  });
});
