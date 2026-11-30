/** The replication challenge (plan.md §28.5 R1), run by the replication model, as the tool runs it. */

import { lostAcknowledged } from '../../../engine/replication.ts';
import type { AckMode } from '../../../engine/replication.ts';
import { ACK_MODES, REPLICATION_DEFAULTS, REPLICATION_LINK_LIMITS, replicationHref } from '../../../ui/replicationLinks.ts';
import { replicationRun } from '../../../ui/replicationRun.ts';
import type { ReplicationSettings } from '../../../ui/replicationLinks.ts';
import { num, str } from './shared.ts';
import type { Checkers } from './shared.ts';

/** What fails, and to whom: the leader is node 0, and a follower N2. */
export const FAILURES = ['leader-crash', 'leader-cut', 'follower-crash', 'follower-cut'] as const;
type Failure = (typeof FAILURES)[number];

/** The settings a challenge's values stand for: the calm scenario, and the one failure chosen. */
export function replicationSettingsOf(mode: AckMode, failure: Failure, from: number, to: number): ReplicationSettings {
  const node = failure.startsWith('leader') ? 0 : 2;
  const until = Math.min(REPLICATION_LINK_LIMITS.maxTick, Math.max(from + 1, to));
  const none = { crash: -1, cutoff: -1 };
  return failure.endsWith('crash')
    ? { ...REPLICATION_DEFAULTS, ...none, mode, crash: node, crashFrom: from, crashTo: until }
    : { ...REPLICATION_DEFAULTS, ...none, mode, cutoff: node, cutFrom: from, cutTo: until };
}

export const CHECKERS: Checkers = {
  'lose-what-was-acknowledged': (v) => {
    const mode = ACK_MODES.find((m) => m === str(v, 'mode')) ?? 'sync';
    const failure = FAILURES.find((f) => f === str(v, 'failure')) ?? 'leader-crash';
    const settings = replicationSettingsOf(mode, failure, num(v, 'from'), num(v, 'to'));
    const r = replicationRun(settings);
    const lost = lostAcknowledged(r);
    const acked = r.writes.filter((w) => w.outcome === 'acked').length;
    return {
      passed: lost.length >= 2,
      facts: [
        { label: 'acknowledged', value: `${String(acked)} of ${String(r.writes.length)} writes` },
        { label: 'acknowledged, then lost', value: lost.length === 0 ? 'none' : lost.map((w) => `x = ${String(w.id)}`).join(', ') },
        { label: 'failovers', value: r.events.filter((e) => e.kind === 'failover').map((e) => `to N${String(e.node)} at tick ${String(e.t)}`).join(', ') || 'none' },
      ],
      toolHref: replicationHref(settings),
    };
  },
};
