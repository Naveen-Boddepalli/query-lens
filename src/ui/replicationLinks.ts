import type { AckMode, Routing } from '../engine/replication.ts';

/**
 * plan.md §28.5 R1: `/tools/replication`'s settings, its named scenarios and how its link reads — kept apart from the
 * model, as `raftLinks.ts` is, so a lesson that links a run does not carry it; `replicationRun.ts` runs one.
 */

export interface ReplicationSettings {
  followers: 2 | 3 | 4;
  mode: AckMode;
  seed: number;
  /** Percent of messages lost: 0, 5, 15 or 30. */
  drop: number;
  /** The slow follower, or 0 for none. */
  slow: number;
  /** The node that crashes, or -1 for none. Node 0 is the first leader. */
  crash: number;
  crashFrom: number;
  /** When it comes back; 0 for never. */
  crashTo: number;
  /** The node cut off from the others, or -1 for none. */
  cutoff: number;
  cutFrom: number;
  cutTo: number;
  /** How many writes the client makes, one every six ticks from tick 11; each is read back two ticks later. */
  writes: number;
  routing: Routing;
}

export const DROP_RATES = [0, 5, 15, 30] as const;
export const ACK_MODES: readonly AckMode[] = ['async', 'semi-sync', 'sync'];
export const ROUTINGS: readonly Routing[] = ['leader', 'any', 'sticky', 'tracked'];
export const REPLICATION_LINK_LIMITS = { maxSeed: 999_999, maxTick: 110, maxWrites: 15, horizon: 120 } as const;

const CALM: ReplicationSettings = {
  followers: 3,
  mode: 'async',
  seed: 1,
  drop: 0,
  slow: 0,
  crash: -1,
  crashFrom: 42,
  crashTo: 75,
  cutoff: -1,
  cutFrom: 40,
  cutTo: 75,
  writes: 12,
  routing: 'leader',
};

export const REPLICATION_SCENARIOS: readonly { id: string; label: string; settings: ReplicationSettings }[] = [
  { id: 'calm', label: 'Ship the log', settings: CALM },
  { id: 'lost-write', label: 'Asynchronous failover', settings: { ...CALM, crash: 0 } },
  { id: 'semi-sync-failover', label: 'Semi-synchronous failover', settings: { ...CALM, crash: 0, mode: 'semi-sync' } },
  { id: 'sync-failover', label: 'Synchronous failover', settings: { ...CALM, crash: 0, mode: 'sync' } },
  { id: 'split-brain', label: 'The leader is cut off', settings: { ...CALM, cutoff: 0 } },
  { id: 'sync-waits', label: 'Synchronous, a follower cut off', settings: { ...CALM, cutoff: 2, mode: 'sync' } },
  { id: 'stale-reads', label: 'Reads from a lagging follower', settings: { ...CALM, slow: 2, routing: 'any' } },
  { id: 'tracked-reads', label: 'Reads routed by position', settings: { ...CALM, slow: 2, routing: 'tracked' } },
];

export const REPLICATION_DEFAULTS = CALM;

const MODE_CODE: Record<AckMode, string> = { async: 'async', 'semi-sync': 'semi', sync: 'sync' };

export function replicationHref(s: ReplicationSettings): string {
  const p = new URLSearchParams();
  p.set('f', String(s.followers));
  p.set('mode', MODE_CODE[s.mode]);
  p.set('seed', String(s.seed));
  if (s.drop !== 0) p.set('drop', String(s.drop));
  if (s.slow !== 0) p.set('slow', String(s.slow));
  if (s.crash >= 0) {
    p.set('crash', String(s.crash));
    p.set('cf', String(s.crashFrom));
    p.set('ct', String(s.crashTo));
  }
  if (s.cutoff >= 0) {
    p.set('cut', String(s.cutoff));
    p.set('xf', String(s.cutFrom));
    p.set('xt', String(s.cutTo));
  }
  p.set('w', String(s.writes));
  if (s.routing !== 'leader') p.set('route', s.routing);
  return `/tools/replication?${p.toString()}`;
}

const clampInt = (raw: string | null, lo: number, hi: number, fallback: number): number => {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : fallback;
};

/** The settings a link names, each checked; the rest at the calm scenario's. */
export function readReplicationSettings(search: string): ReplicationSettings {
  const p = new URLSearchParams(search);
  const d = CALM;
  const L = REPLICATION_LINK_LIMITS;
  const followers = clampInt(p.get('f'), 2, 4, d.followers) as 2 | 3 | 4;
  const mode = ACK_MODES.find((m) => MODE_CODE[m] === p.get('mode')) ?? d.mode;
  const drop = Number(p.get('drop') ?? 0);
  const crashFrom = clampInt(p.get('cf'), 1, L.maxTick, d.crashFrom);
  const rawTo = clampInt(p.get('ct'), 0, L.maxTick, d.crashTo);
  const cutFrom = clampInt(p.get('xf'), 1, L.maxTick, d.cutFrom);
  return {
    followers,
    mode,
    seed: clampInt(p.get('seed'), 0, L.maxSeed, d.seed),
    drop: (DROP_RATES as readonly number[]).includes(drop) ? drop : 0,
    slow: clampInt(p.get('slow'), 0, followers, 0),
    crash: clampInt(p.get('crash'), -1, followers, -1),
    crashFrom,
    crashTo: rawTo === 0 ? 0 : Math.max(crashFrom + 1, rawTo),
    cutoff: clampInt(p.get('cut'), -1, followers, -1),
    cutFrom,
    cutTo: Math.max(cutFrom + 1, clampInt(p.get('xt'), 1, L.maxTick, d.cutTo)),
    writes: clampInt(p.get('w'), 0, L.maxWrites, d.writes),
    routing: ROUTINGS.find((r) => r === p.get('route')) ?? d.routing,
  };
}
