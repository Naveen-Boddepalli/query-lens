/**
 * Leaderless replication with quorums (plan.md §28.5 R2), a section of the replication tool and, like R1's model,
 * beside the engine and run over a seeded script (§27.6 rule 9).
 *
 * N replicas hold a few keys, with no leader. A client writes a key by sending the new version to all N replicas
 * and counts the write done when **W** of them have acknowledged it; it reads a key by asking all N and takes the
 * newest version among the first **R** answers. When **R + W > N** every read quorum overlaps every write quorum, so
 * a read that starts after a write was acknowledged meets at least one replica that has it. When **R + W ≤ N** the
 * two can miss each other, and the read returns an older version: a **stale read**.
 *
 * **Read repair**: when a read has its answers, the client sends the newest version it saw to every replica that
 * answered with an older one — and to any that answers late with one. Without it, a replica that missed writes
 * stays behind for good, since nothing else brings it up to date here.
 *
 * What is modelled, and what is not, as the page says: one writer, whose versions are its own counter, so there are
 * no concurrent writes, no vector clocks and no siblings; a replica that is down simply misses what is sent to it —
 * **no hinted handoff**, and **no sloppy quorum** (a write needs W of the key's own N replicas, so with fewer up it
 * is never acknowledged); no anti-entropy (Merkle trees) in the background. A replica that comes back keeps its data.
 *
 * Time is ticks: a message takes 1 to 3, and 6 more to or from the slow replica — the latency a choice of R and W
 * costs is how long the R-th answer, or the W-th acknowledgement, takes to arrive.
 */

import { mulberry32 } from './raft.ts';

export interface QuorumScript {
  n: number;
  r: number;
  w: number;
  seed: number;
  /** The replica every message to or from is slower, or null. */
  slow: number | null;
  /** One replica down for a while: what is sent to it then is lost to it. */
  down: { node: number; from: number; to: number } | null;
  readRepair: boolean;
  /** How many keys; the k-th write and the k-th read go to key k mod keys. */
  keys: number;
  /** When the client writes, and when it reads, in ticks. */
  writes: number[];
  reads: number[];
  horizon: number;
}

export const QUORUM_LIMITS = { n: [3, 5] as const, maxHorizon: 300 } as const;
export const QUORUM_SLOW_EXTRA = 6;
export const KEY_NAMES = ['a', 'b', 'c', 'd', 'e', 'f'] as const;

export interface QuorumWrite {
  /** The version: the client's counter, from 1. */
  version: number;
  key: number;
  at: number;
  ackedAt: number | null;
  /** The replicas that acknowledged, in the order their acknowledgements arrived. */
  ackedBy: number[];
}

export interface QuorumRead {
  key: number;
  at: number;
  returnedAt: number | null;
  /** The first R replicas to answer, and what each said. */
  answers: { node: number; version: number }[];
  /** The version the read returned (0: none written yet), and the newest acknowledged before it began. */
  version: number;
  latestAcked: number;
  stale: boolean;
  /** The replicas read repair sent the newest version to. */
  repaired: number[];
}

export interface QuorumResult {
  n: number;
  r: number;
  w: number;
  keys: number;
  readRepair: boolean;
  horizon: number;
  writes: QuorumWrite[];
  reads: QuorumRead[];
  /** Each replica's version of each key when the run ends: `final[node][key]`. */
  final: number[][];
  /** Messages sent that were lost because their replica was down. */
  missed: number;
}

interface Pending {
  at: number;
  seq: number;
  run: () => void;
}

export function runQuorum(script: QuorumScript): QuorumResult {
  const { n, r, w, keys } = script;
  if (n < QUORUM_LIMITS.n[0] || n > QUORUM_LIMITS.n[1]) throw new RangeError(`N must be ${String(QUORUM_LIMITS.n[0])} to ${String(QUORUM_LIMITS.n[1])}`);
  if (r < 1 || r > n || w < 1 || w > n) throw new RangeError('R and W must be 1 to N');
  if (keys < 1 || keys > KEY_NAMES.length) throw new RangeError(`keys must be 1 to ${String(KEY_NAMES.length)}`);
  const horizon = Math.min(script.horizon, QUORUM_LIMITS.maxHorizon);
  const rand = mulberry32(script.seed);
  const store = Array.from({ length: n }, () => new Array<number>(keys).fill(0));
  const queue: Pending[] = [];
  let seq = 0;
  let now = 0;
  let missed = 0;
  const up = (node: number, t: number) => !(script.down && script.down.node === node && t >= script.down.from && t < script.down.to);
  const delay = (node: number) => 1 + Math.floor(rand() * 3) + (script.slow === node ? QUORUM_SLOW_EXTRA : 0);

  /** A message to a replica and, if it is up when the message lands, its reply back to the client. */
  function ask(node: number, atReplica: () => number, onReply: (value: number) => void) {
    const there = now + delay(node);
    const back = delay(node);
    queue.push({
      at: there,
      seq: seq++,
      run: () => {
        if (!up(node, now)) {
          missed++;
          return;
        }
        const value = atReplica();
        queue.push({ at: now + back, seq: seq++, run: () => { onReply(value); } });
      },
    });
  }

  function repair(node: number, key: number, version: number) {
    queue.push({
      at: now + delay(node),
      seq: seq++,
      run: () => {
        if (!up(node, now)) {
          missed++;
          return;
        }
        store[node]![key] = Math.max(store[node]![key]!, version);
      },
    });
  }

  const writes: QuorumWrite[] = [];
  const reads: QuorumRead[] = [];
  const writeTimes = [...script.writes].filter((t) => t >= 0 && t < horizon).sort((a, b) => a - b);
  const readTimes = [...script.reads].filter((t) => t >= 0 && t < horizon).sort((a, b) => a - b);

  for (now = 0; now <= horizon; now++) {
    // Due messages, oldest first.
    for (;;) {
      queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      if (queue.length === 0 || queue[0]!.at > now) break;
      queue.shift()!.run();
    }

    for (const t of writeTimes) {
      if (t !== now) continue;
      const write: QuorumWrite = { version: writes.length + 1, key: writes.length % keys, at: now, ackedAt: null, ackedBy: [] };
      writes.push(write);
      for (let node = 0; node < n; node++) {
        ask(
          node,
          () => {
            store[node]![write.key] = Math.max(store[node]![write.key]!, write.version);
            return write.version;
          },
          () => {
            write.ackedBy.push(node);
            if (write.ackedBy.length === w) write.ackedAt = now;
          },
        );
      }
    }

    for (const t of readTimes) {
      if (t !== now) continue;
      const key = reads.length % keys;
      const latestAcked = Math.max(0, ...writes.filter((x) => x.key === key && x.ackedAt !== null && x.ackedAt <= now).map((x) => x.version));
      const read: QuorumRead = { key, at: now, returnedAt: null, answers: [], version: 0, latestAcked, stale: false, repaired: [] };
      reads.push(read);
      const heard: { node: number; version: number }[] = [];
      let newest = 0;
      const repairBehind = () => {
        if (!script.readRepair || read.returnedAt === null) return;
        for (const h of heard) {
          if (h.version < newest && !read.repaired.includes(h.node)) {
            read.repaired.push(h.node);
            repair(h.node, key, newest);
          }
        }
      };
      for (let node = 0; node < n; node++) {
        ask(
          node,
          () => store[node]![key]!,
          (version) => {
            heard.push({ node, version });
            newest = Math.max(newest, version);
            if (read.returnedAt === null && heard.length === r) {
              read.returnedAt = now;
              read.answers = heard.map((h) => ({ ...h }));
              read.version = Math.max(...heard.map((h) => h.version));
              read.stale = read.version < read.latestAcked;
            }
            repairBehind();
          },
        );
      }
    }
  }

  return { n, r, w, keys, readRepair: script.readRepair, horizon, writes, reads, final: store.map((row) => [...row]), missed };
}

const mean = (xs: number[]) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);

/** Mean ticks from a write to its W-th acknowledgement, and from a read to its R-th answer; null when none finished. */
export function quorumLatency(q: QuorumResult): { write: number | null; read: number | null } {
  return {
    write: mean(q.writes.filter((x) => x.ackedAt !== null).map((x) => x.ackedAt! - x.at)),
    read: mean(q.reads.filter((x) => x.returnedAt !== null).map((x) => x.returnedAt! - x.at)),
  };
}

export const overlaps = (q: { n: number; r: number; w: number }): boolean => q.r + q.w > q.n;
