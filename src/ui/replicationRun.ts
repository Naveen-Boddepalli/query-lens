import { runQuorum } from '../engine/quorum.ts';
import type { QuorumResult } from '../engine/quorum.ts';
import { runReplication } from '../engine/replication.ts';
import type { ReplicationScript, ReplResult } from '../engine/replication.ts';
import { REPLICATION_LINK_LIMITS } from './replicationLinks.ts';
import type { ReplicationSettings } from './replicationLinks.ts';
import { quorumScriptOf } from './quorumLinks.ts';
import type { QuorumSettings } from './quorumLinks.ts';

/** plan.md §28.5 R1: the tool's settings as the model's script, and the run — what the page, the lesson test and the challenge all call. */

/** The tool's settings as the model's script. */
export function replicationScriptOf(s: ReplicationSettings): ReplicationScript {
  // On odd ticks, between the leader's rounds, so a crash on the next even tick catches one unshipped.
  const writes = Array.from({ length: s.writes }, (_, i) => 11 + i * 6);
  return {
    followers: s.followers,
    mode: s.mode,
    seed: s.seed,
    dropRate: s.drop / 100,
    slow: s.slow === 0 ? null : s.slow,
    crashes: s.crash < 0 ? [] : [{ node: s.crash, from: s.crashFrom, to: s.crashTo === 0 ? null : s.crashTo }],
    partitions: s.cutoff < 0 ? [] : [{ node: s.cutoff, from: s.cutFrom, to: s.cutTo }],
    writes,
    reads: writes.map((t) => t + 2),
    routing: s.routing,
    horizon: REPLICATION_LINK_LIMITS.horizon,
  };
}

export function replicationRun(s: ReplicationSettings): ReplResult {
  return runReplication(replicationScriptOf(s));
}

/** The quorums section's run (plan.md §28.5 R2). */
export function quorumRun(q: QuorumSettings): QuorumResult {
  return runQuorum(quorumScriptOf(q));
}
