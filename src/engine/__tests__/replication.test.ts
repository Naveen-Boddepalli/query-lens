/**
 * plan.md §28.5 R1 — leader-and-follower replication: what each acknowledgement mode promises, the acknowledged write an
 * asynchronous failover loses, and the read anomalies a lagging follower shows, then routing that keeps them away.
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ackLatencies, lostAcknowledged, runReplication } from '../replication.ts';
import type { AckMode, ReplicationScript } from '../replication.ts';
import { REPLICATION_SCENARIOS, readReplicationSettings, replicationHref } from '../../ui/replicationLinks.ts';
import { replicationRun } from '../../ui/replicationRun.ts';

const scenario = (id: string) => replicationRun(REPLICATION_SCENARIOS.find((sc) => sc.id === id)!.settings);
const outcomes = (id: string) => scenario(id).writes.map((w) => w.outcome);

describe('failover after the leader crashes (plan.md §28.5 R1)', () => {
  it('asynchronous: the write acknowledged just before the crash was never shipped, and is lost', () => {
    const r = scenario('lost-write');
    const lost = lostAcknowledged(r);
    expect(lost.map((w) => w.id)).toEqual([6]);
    expect(lost[0]!.ackedAt).toBe(lost[0]!.at);
    expect(r.leaders.map((l) => l.node)).toEqual([0, 1]);
    expect(r.events.map((e) => e.kind)).toEqual(['crash', 'failover', 'recover', 'truncate']);
    // The old leader comes back, and throws the write away.
    expect(r.events.at(-1)!.text).toMatch(/^N0 throws away x = 6/);
    expect(r.final.every((f) => !f.log.some((e) => e.write === 6))).toBe(true);
    // The client, reading after the failover, no longer finds its own write.
    expect(r.reads.some((rd) => rd.anomalies.includes('read-your-writes'))).toBe(true);
  });

  it('semi-synchronous and synchronous: the same write is never acknowledged — the client is told it failed — and nothing is lost', () => {
    for (const id of ['semi-sync-failover', 'sync-failover']) {
      const r = scenario(id);
      expect(lostAcknowledged(r), id).toEqual([]);
      expect(r.writes[5]!.outcome, id).toBe('failed');
    }
  });

  it('while there is no leader, writes are refused', () => {
    expect(outcomes('lost-write').slice(6, 8)).toEqual(['refused', 'refused']);
  });

  it('the price is waiting: an acknowledgement takes one round trip to a follower, or to the slowest', () => {
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const [a, semi, sync] = ['lost-write', 'semi-sync-failover', 'sync-failover'].map((id) => mean(ackLatencies(scenario(id))));
    expect(a).toBe(0);
    expect(semi).toBeGreaterThan(0);
    expect(sync!).toBeGreaterThan(semi!);
  });
});

describe('a partition (plan.md §28.5 R1)', () => {
  it('the leader cut off: the manager fails over, the old leader keeps acknowledging, and on its return those writes go', () => {
    const r = scenario('split-brain');
    expect(lostAcknowledged(r).map((w) => w.id)).toEqual([6, 7]);
    expect(r.events.map((e) => e.kind)).toEqual(['cut-off', 'failover', 'reconnect', 'step-down', 'truncate']);
    expect(r.final.map((f) => f.log.map((e) => e.write))).toEqual(Array.from({ length: 4 }, () => [1, 2, 3, 4, 5, 8, 9, 10, 11, 12]));
  });

  it('synchronous, a follower cut off: no failover, nothing lost, but every write waits for the partition to heal', () => {
    const r = scenario('sync-waits');
    expect(lostAcknowledged(r)).toEqual([]);
    expect(r.leaders).toHaveLength(1);
    const waits = r.writes.map((w) => w.ackedAt! - w.at);
    expect(Math.max(...waits)).toBeGreaterThan(30);
    expect(r.writes.filter((w) => w.at >= 40 && w.at < 75).every((w) => w.ackedAt! >= 75)).toBe(true);
  });
});

describe('replication lag, as a client sees it (plan.md §28.5 R1)', () => {
  it('reads from any follower, one of them slow: a read older than the client’s own write, and one older than a read before it', () => {
    const r = scenario('stale-reads');
    const kinds = r.reads.flatMap((rd) => rd.anomalies);
    expect(kinds).toContain('read-your-writes');
    expect(kinds).toContain('monotonic');
    expect(lostAcknowledged(r)).toEqual([]);
  });

  it('routed to a replica that has the client’s position, or else the leader, the same reads have neither', () => {
    expect(scenario('tracked-reads').reads.flatMap((rd) => rd.anomalies)).toEqual([]);
    const leaderOnly = replicationRun({ ...REPLICATION_SCENARIOS.find((sc) => sc.id === 'stale-reads')!.settings, routing: 'leader' });
    expect(leaderOnly.reads.flatMap((rd) => rd.anomalies)).toEqual([]);
  });

  it('pinned to one follower, reads never go backwards: monotonic reads, though not read-your-writes', () => {
    const settings = { ...REPLICATION_SCENARIOS.find((sc) => sc.id === 'stale-reads')!.settings, routing: 'sticky' as const, slow: 1 };
    const kinds = replicationRun(settings).reads.flatMap((rd) => rd.anomalies);
    expect(kinds).not.toContain('monotonic');
    expect(kinds).toContain('read-your-writes');
  });

  it('records each follower’s lag at every tick', () => {
    const r = scenario('stale-reads');
    expect(r.lag).toHaveLength(r.horizon + 1);
    expect(Math.max(...r.lag.map((l) => l.byNode[2] ?? 0))).toBeGreaterThan(Math.max(...r.lag.map((l) => l.byNode[1] ?? 0)));
  });
});

describe('the run is a function of its script (plan.md §27.6 rule 9)', () => {
  it('the same script, the same run; and a link round-trips', () => {
    for (const sc of REPLICATION_SCENARIOS) {
      expect(replicationRun(sc.settings)).toEqual(replicationRun(sc.settings));
      expect(readReplicationSettings(replicationHref(sc.settings).split('?')[1]!)).toEqual(sc.settings);
    }
  });

  it('a link with nonsense in it falls back to the calm settings, field by field', () => {
    const s = readReplicationSettings('f=9&mode=quorum&drop=7&crash=12&route=nowhere&w=-1');
    expect(s.followers).toBe(3);
    expect(s.mode).toBe('async');
    expect(s.drop).toBe(0);
    expect(s.crash).toBe(-1);
    expect(s.routing).toBe('leader');
    expect(s.writes).toBe(12);
  });
});

/** A script with any one failure — a crash of any node, for a while or for good, or any node cut off — over a lossy, uneven network. */
const oneFailure = (mode: AckMode) =>
  fc
    .record({
      followers: fc.integer({ min: 2, max: 4 }),
      seed: fc.integer({ min: 0, max: 999_999 }),
      dropRate: fc.constantFrom(0, 0.05, 0.15, 0.3),
      slow: fc.integer({ min: 0, max: 4 }),
      failure: fc.oneof(
        fc.record({ kind: fc.constant('crash' as const), node: fc.integer({ min: 0, max: 4 }), from: fc.integer({ min: 1, max: 100 }), length: fc.option(fc.integer({ min: 1, max: 60 })) }),
        fc.record({ kind: fc.constant('cut' as const), node: fc.integer({ min: 0, max: 4 }), from: fc.integer({ min: 1, max: 100 }), length: fc.integer({ min: 1, max: 60 }).map((x) => x as number | null) }),
      ),
      writes: fc.uniqueArray(fc.integer({ min: 1, max: 110 }), { minLength: 1, maxLength: 20 }),
      routing: fc.constantFrom('leader' as const, 'any' as const, 'sticky' as const, 'tracked' as const),
    })
    .map(({ followers, seed, dropRate, slow, failure, writes, routing }): ReplicationScript => {
      const node = failure.node % (followers + 1);
      const to = failure.length === null ? null : failure.from + failure.length;
      return {
        followers,
        mode,
        seed,
        dropRate,
        slow: slow === 0 || slow > followers ? null : slow,
        crashes: failure.kind === 'crash' ? [{ node, from: failure.from, to }] : [],
        partitions: failure.kind === 'cut' ? [{ node, from: failure.from, to: to ?? failure.from + 1 }] : [],
        writes: [...writes].sort((a, b) => a - b),
        reads: writes.map((t) => t + 1),
        routing,
        horizon: 150,
      };
    });

describe('what synchronous acknowledgement guarantees (plan.md §28.5 R1)', () => {
  for (const mode of ['sync', 'semi-sync'] as const) {
    it(`${mode}: no acknowledged write is lost on any single failure`, () => {
      fc.assert(
        fc.property(oneFailure(mode), (script) => {
          const r = runReplication(script);
          expect(lostAcknowledged(r), JSON.stringify(script)).toEqual([]);
        }),
        { numRuns: 1500, seed: 43 },
      );
    }, 120_000);
  }

  it('asynchronous makes no such promise: the same single failures lose acknowledged writes', () => {
    const samples = fc.sample(oneFailure('async'), { numRuns: 400, seed: 43 });
    const losing = samples.filter((script) => lostAcknowledged(runReplication(script)).length > 0);
    expect(losing.length).toBeGreaterThan(0);
  });

  it('with no failure at all, nothing is lost in any mode, and every follower ends with the leader’s log', () => {
    fc.assert(
      fc.property(oneFailure('async'), fc.constantFrom<AckMode>('async', 'semi-sync', 'sync'), (script, mode) => {
        const calm = { ...script, mode, crashes: [], partitions: [], dropRate: Math.min(script.dropRate, 0.15) };
        const r = runReplication(calm);
        expect(lostAcknowledged(r)).toEqual([]);
        const logs = r.final.map((f) => JSON.stringify(f.log));
        expect(new Set(logs).size, JSON.stringify(calm)).toBe(1);
      }),
      { numRuns: 300, seed: 44 },
    );
  }, 120_000);
});
