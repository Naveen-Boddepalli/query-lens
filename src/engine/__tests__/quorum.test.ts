/**
 * plan.md §28.5 R2 — leaderless replication with quorums: R + W > N never reads stale, R + W ≤ N can, read repair
 * brings a replica that missed writes back, and the latency each choice of R and W costs.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { overlaps, quorumLatency, runQuorum } from '../quorum.ts';
import type { QuorumScript } from '../quorum.ts';
import { QUORUM_DEFAULTS, quorumHref, quorumParams, readQuorumSettings } from '../../ui/quorumLinks.ts';
import { quorumRun } from '../../ui/replicationRun.ts';

const staleOf = (q: ReturnType<typeof runQuorum>) => q.reads.filter((x) => x.stale);

describe('the default script: three replicas, R2 down from tick 40 to 80 (plan.md §28.5 R2)', () => {
  it('R = W = 1: R2 misses the last write to every key, and three reads that reach it first come back stale', () => {
    const q = quorumRun(QUORUM_DEFAULTS);
    expect(q.final).toEqual([[5, 6, 7, 8], [5, 6, 7, 8], [1, 2, 3, 4]]);
    expect(staleOf(q).map((x) => [x.at, x.version, x.latestAcked, x.answers[0]!.node])).toEqual([
      [98, 3, 7, 2],
      [104, 4, 8, 2],
      [122, 3, 7, 2],
    ]);
    expect(q.writes.every((x) => x.ackedAt !== null)).toBe(true);
  });

  it('read repair: each read that hears R2’s old version sends it the new one, and no read is stale', () => {
    const q = quorumRun({ ...QUORUM_DEFAULTS, readRepair: true });
    expect(staleOf(q)).toEqual([]);
    expect(q.final).toEqual([[5, 6, 7, 8], [5, 6, 7, 8], [5, 6, 7, 8]]);
    expect(q.reads.flatMap((x) => x.repaired)).toEqual([2, 2, 2, 2]);
  });

  it('R = W = 2: the quorums overlap, nothing is stale, and both wait longer', () => {
    const one = quorumLatency(quorumRun(QUORUM_DEFAULTS));
    const q = quorumRun({ ...QUORUM_DEFAULTS, r: 2, w: 2 });
    expect(staleOf(q)).toEqual([]);
    const two = quorumLatency(q);
    expect(two.read!).toBeGreaterThan(one.read!);
    expect(two.write!).toBeGreaterThan(one.write!);
  });

  it('W = N: the writes made while R2 is down are never acknowledged; R = N: reads then never answer', () => {
    const allW = quorumRun({ ...QUORUM_DEFAULTS, w: 3 });
    expect(allW.writes.filter((x) => x.ackedAt === null).map((x) => x.at)).toEqual([42, 50, 58, 66]);
    const allR = quorumRun({ ...QUORUM_DEFAULTS, r: 3 });
    expect(allR.reads.filter((x) => x.returnedAt === null).map((x) => x.at)).toEqual([38, 44, 50, 56, 62, 68, 74]);
  });
});

const scripts = fc
  .record({
    n: fc.integer({ min: 3, max: 5 }),
    r: fc.integer({ min: 1, max: 5 }),
    w: fc.integer({ min: 1, max: 5 }),
    seed: fc.integer({ min: 0, max: 999_999 }),
    slow: fc.integer({ min: -1, max: 4 }),
    down: fc.option(fc.record({ node: fc.integer({ min: 0, max: 4 }), from: fc.integer({ min: 0, max: 100 }), length: fc.integer({ min: 1, max: 80 }) })),
    readRepair: fc.boolean(),
    keys: fc.integer({ min: 1, max: 4 }),
    writes: fc.uniqueArray(fc.integer({ min: 0, max: 120 }), { minLength: 1, maxLength: 16 }),
    reads: fc.uniqueArray(fc.integer({ min: 0, max: 140 }), { minLength: 1, maxLength: 24 }),
  })
  .map(({ n, r, w, slow, down, ...rest }): QuorumScript => ({
    ...rest,
    n,
    r: Math.min(r, n),
    w: Math.min(w, n),
    slow: slow < 0 || slow >= n ? null : slow,
    down: down === null ? null : { node: down.node % n, from: down.from, to: down.from + down.length },
    horizon: 160,
  }));

describe('what a strict quorum guarantees (plan.md §28.5 R2)', () => {
  it('R + W > N: no read that begins after a write is acknowledged returns an older version, whatever is slow or down', () => {
    fc.assert(
      fc.property(scripts.filter(overlaps), (script) => {
        expect(staleOf(runQuorum(script)), JSON.stringify(script)).toEqual([]);
      }),
      { numRuns: 1500, seed: 45 },
    );
  }, 120_000);

  it('R + W ≤ N makes no such promise: stale reads turn up', () => {
    const losing = fc.sample(scripts.filter((s) => !overlaps(s)), { numRuns: 400, seed: 45 }).filter((s) => staleOf(runQuorum(s)).length > 0);
    expect(losing.length).toBeGreaterThan(0);
  });

  it('the price: without read repair, a read waits no less for a bigger R, and a write no less for a bigger W', () => {
    fc.assert(
      fc.property(scripts, (script) => {
        const base = { ...script, readRepair: false, down: null };
        // The same messages whatever R and W are, so the k-th answer arrives when it does: waiting for more is never quicker.
        for (let k = 1; k < script.n; k++) {
          const a = quorumLatency(runQuorum({ ...base, r: k, w: k }));
          const b = quorumLatency(runQuorum({ ...base, r: k + 1, w: k + 1 }));
          if (a.read !== null && b.read !== null) expect(b.read).toBeGreaterThanOrEqual(a.read);
          if (a.write !== null && b.write !== null) expect(b.write).toBeGreaterThanOrEqual(a.write);
        }
      }),
      { numRuns: 300, seed: 46 },
    );
  }, 120_000);

  it('read repair never makes a read staler, and leaves every replica that answered no further behind', () => {
    fc.assert(
      fc.property(scripts, (script) => {
        const q = runQuorum({ ...script, readRepair: true });
        // A replica's version only ever rises: every final version is at least what it answered.
        for (const rd of q.reads) for (const a of rd.answers) expect(q.final[a.node]![rd.key]!).toBeGreaterThanOrEqual(a.version);
      }),
      { numRuns: 300, seed: 47 },
    );
  }, 120_000);
});

describe('the section’s link (plan.md §27.6 rule 9)', () => {
  it('the defaults write nothing, so R1’s links are unchanged; anything else round-trips', () => {
    expect(quorumParams(QUORUM_DEFAULTS)).toBe('');
    expect(quorumHref(QUORUM_DEFAULTS)).toBe('/tools/replication#quorums');
    const s = { n: 5 as const, r: 2, w: 4, readRepair: true, down: -1, slow: 3, seed: 77 };
    expect(readQuorumSettings(quorumParams(s))).toEqual(s);
  });

  it('a nonsense link falls back field by field, and R and W never exceed N', () => {
    const s = readQuorumSettings('qn=9&qr=4&qw=0&qdown=7&qslow=x');
    expect(s).toEqual({ ...QUORUM_DEFAULTS });
    expect(readQuorumSettings('qn=3&qr=5').r).toBe(QUORUM_DEFAULTS.r);
  });

  it('refuses a script the section never makes', () => {
    expect(() => runQuorum({ ...quorumScript(), n: 6 })).toThrow(RangeError);
    expect(() => runQuorum({ ...quorumScript(), r: 4 })).toThrow(RangeError);
  });
});

function quorumScript(): QuorumScript {
  return { n: 3, r: 1, w: 1, seed: 1, slow: null, down: null, readRepair: false, keys: 2, writes: [1], reads: [5], horizon: 20 };
}
