import type { QuorumScript } from '../engine/quorum.ts';

/**
 * plan.md §28.5 R2: the quorums section of `/tools/replication` — its settings, how they ride in the page's link
 * (each prefixed `q`, written only when it differs from the default, so R1's links are unchanged), and the script
 * they make. Imports none of the model, as `replicationLinks.ts` does not; `replicationRun.ts` runs it.
 */

export interface QuorumSettings {
  n: 3 | 4 | 5;
  r: number;
  w: number;
  readRepair: boolean;
  /** The replica that is down from tick 40 to 80, or -1 for none. */
  down: number;
  /** The slow replica, or -1 for none. */
  slow: number;
  seed: number;
}

export const QUORUM_DEFAULTS: QuorumSettings = { n: 3, r: 1, w: 1, readRepair: false, down: 2, slow: -1, seed: 1 };
export const QUORUM_DOWN = { from: 40, to: 80 } as const;
export const QUORUM_SCRIPT = { keys: 4, writes: 8, firstWrite: 10, writeEvery: 8, reads: 20, firstRead: 14, readEvery: 6, horizon: 150 } as const;
const MAX_SEED = 999_999;

const clampInt = (raw: string | null, lo: number, hi: number, fallback: number): number => {
  if (raw === null || raw.trim() === '') return fallback;
  const v = Number(raw);
  return Number.isInteger(v) && v >= lo && v <= hi ? v : fallback;
};

/** The quorum settings a link names, each checked; the rest at their defaults. */
export function readQuorumSettings(search: string): QuorumSettings {
  const p = new URLSearchParams(search);
  const d = QUORUM_DEFAULTS;
  const n = clampInt(p.get('qn'), 3, 5, d.n) as 3 | 4 | 5;
  return {
    n,
    r: clampInt(p.get('qr'), 1, n, Math.min(d.r, n)),
    w: clampInt(p.get('qw'), 1, n, Math.min(d.w, n)),
    readRepair: p.get('qrr') === '1',
    down: clampInt(p.get('qdown'), -1, n - 1, d.down),
    slow: clampInt(p.get('qslow'), -1, n - 1, d.slow),
    seed: clampInt(p.get('qseed'), 0, MAX_SEED, d.seed),
  };
}

/** The settings as link parameters, those at their defaults left out. */
export function quorumParams(q: QuorumSettings): string {
  const p = new URLSearchParams();
  const d = QUORUM_DEFAULTS;
  if (q.n !== d.n) p.set('qn', String(q.n));
  if (q.r !== d.r) p.set('qr', String(q.r));
  if (q.w !== d.w) p.set('qw', String(q.w));
  if (q.readRepair) p.set('qrr', '1');
  if (q.down !== d.down) p.set('qdown', String(q.down));
  if (q.slow !== d.slow) p.set('qslow', String(q.slow));
  if (q.seed !== d.seed) p.set('qseed', String(q.seed));
  return p.toString();
}

/** A link to the replication page that opens its quorums section on these settings. */
export function quorumHref(q: QuorumSettings): string {
  const params = quorumParams(q);
  return `/tools/replication${params ? `?${params}` : ''}#quorums`;
}

export function quorumScriptOf(q: QuorumSettings): QuorumScript {
  const S = QUORUM_SCRIPT;
  return {
    n: q.n,
    r: q.r,
    w: q.w,
    seed: q.seed,
    slow: q.slow < 0 ? null : q.slow,
    down: q.down < 0 ? null : { node: q.down, ...QUORUM_DOWN },
    readRepair: q.readRepair,
    keys: S.keys,
    writes: Array.from({ length: S.writes }, (_, i) => S.firstWrite + i * S.writeEvery),
    reads: Array.from({ length: S.reads }, (_, i) => S.firstRead + i * S.readEvery),
    horizon: S.horizon,
  };
}
