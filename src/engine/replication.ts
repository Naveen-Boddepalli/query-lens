/**
 * Leader-and-follower replication (plan.md §28.5 R1), run over a scripted schedule as Raft's model is (§27.5 X3): how
 * long a message takes, which are lost, which node crashes and which is cut off are all inputs — a seed and a script —
 * so a run is a pure function of them (§27.6 rule 9), and a property test can try thousands.
 *
 * One leader, two to four followers. A client writes `x` (each write gives it the next number) to the node it is told
 * is the leader; the leader appends it to its log and ships the log to every follower, which acknowledges what it has.
 * When the client is told its write is done is the mode:
 *
 * - **asynchronous** — at once, when the leader has it;
 * - **semi-synchronous** — when one follower has it too (MySQL's semi-sync, waiting for one replica);
 * - **synchronous** — when every follower that is up has it.
 *
 * A **failover manager** watches the followers: when none of them has heard from the leader for `failoverAfter` ticks,
 * it promotes the follower with the longest log, raises the epoch, and points the client at it. An old leader that
 * comes back — from a crash, or from the far side of a partition — learns the new epoch, steps down, and throws away
 * whatever its log holds past the new leader's: under asynchronous replication that can be a write its client was
 * told was done. That is the **lost acknowledged write**.
 *
 * The client also reads `x`, from a replica its **routing** picks, and the run says when a read went backwards: older
 * than the client's own acknowledged write (*read-your-writes*), or older than a read before it (*monotonic reads*).
 *
 * What is modelled, and what is not, as the page says: the manager knows which nodes have crashed (a perfect failure
 * detector for crashes, not for partitions — a node cut off is still waited for), and a write waiting on a follower
 * waits for ever: no semi-synchronous timeout that falls back to asynchronous. One key; no conflict resolution, since
 * a log has one writer at a time; no consensus — the manager is outside the cluster and never fails (Raft is the
 * tool for that).
 *
 * Time is ticks. A message takes 1 to 3 ticks, and 6 more to or from the slow follower; the leader ships its log every
 * 2 ticks — a write waits for the next round — carrying what each follower is missing, so a lost message only delays.
 */

import { mulberry32 } from './raft.ts';

export type AckMode = 'async' | 'semi-sync' | 'sync';
export type Routing = 'leader' | 'any' | 'sticky' | 'tracked';

export interface ReplicationScript {
  /** Two to four. Node 0 is the first leader; nodes 1… are its followers. */
  followers: number;
  mode: AckMode;
  seed: number;
  /** The chance, 0 to 0.5, that any one message is lost. */
  dropRate: number;
  /** A follower whose messages each way take 6 ticks longer, or null. */
  slow: number | null;
  /** A node is down from `from` until `to` (null: for good). It keeps its log; it loses nothing else worth keeping. */
  crashes: { node: number; from: number; to: number | null }[];
  /** A node cut off from every other node — not from the client — from `from` until `to`. */
  partitions: { node: number; from: number; to: number }[];
  /** When the client writes. */
  writes: number[];
  /** When the client reads. */
  reads: number[];
  routing: Routing;
  horizon: number;
  /** How long the followers go without hearing the leader before the manager fails over. Default 10. */
  failoverAfter?: number;
}

export const REPLICATION_LIMITS = { followers: [2, 4] as const, maxDropRate: 0.5, maxHorizon: 200 } as const;
export const SHIP_EVERY = 2;
export const SLOW_EXTRA = 6;
export const FAILOVER_AFTER = 10;

export interface ReplEntry {
  index: number;
  epoch: number;
  /** The write it carries: write n sets x = n. */
  write: number;
}

export interface ReplMessage {
  from: number;
  to: number;
  kind: 'Append' | 'Ack' | 'Refuse';
  epoch: number;
  sent: number;
  delivered: number | null;
  /** Why it never arrived, when it did not. */
  why?: 'lost' | 'partition' | 'down';
  detail: string;
}

export interface ReplEvent {
  t: number;
  node: number;
  kind: 'crash' | 'recover' | 'failover' | 'step-down' | 'truncate' | 'cut-off' | 'reconnect';
  text: string;
}

export interface ReplWrite {
  id: number;
  at: number;
  /** The node it was sent to, or null when there was no leader to take it. */
  node: number | null;
  index: number | null;
  epoch: number | null;
  ackedAt: number | null;
  outcome: 'acked' | 'refused' | 'failed' | 'pending';
  /** Acknowledged, and not in the log the cluster ends with: lost. */
  lost: boolean;
}

export interface ReplRead {
  at: number;
  node: number | null;
  /** The value of x the read returned (0: no write yet), and how far into the log it was. */
  value: number;
  index: number;
  /** What the client last had acknowledged, and the furthest it had read before, when the read was made. */
  ownIndex: number;
  seenIndex: number;
  anomalies: ('read-your-writes' | 'monotonic')[];
}

export interface ReplResult {
  followers: number;
  mode: AckMode;
  routing: Routing;
  horizon: number;
  messages: ReplMessage[];
  events: ReplEvent[];
  writes: ReplWrite[];
  reads: ReplRead[];
  /** Each follower's lag behind the leader, in entries, at every tick (null while it or the leader is down). */
  lag: { t: number; byNode: (number | null)[] }[];
  /** Who led, and from when. */
  leaders: { node: number; epoch: number; from: number }[];
  final: { node: number; up: boolean; role: 'leader' | 'follower'; epoch: number; log: ReplEntry[] }[];
  /** The node whose log the run ends with: the manager's leader, or the longest log of a node that is up. */
  survivor: number;
}

interface Node {
  id: number;
  up: boolean;
  role: 'leader' | 'follower';
  epoch: number;
  log: ReplEntry[];
  lastHeard: number;
  match: Map<number, number>;
  next: Map<number, number>;
}

export function runReplication(script: ReplicationScript): ReplResult {
  const followers = Math.max(REPLICATION_LIMITS.followers[0], Math.min(REPLICATION_LIMITS.followers[1], Math.floor(script.followers)));
  const n = followers + 1;
  const horizon = Math.max(1, Math.min(REPLICATION_LIMITS.maxHorizon, Math.floor(script.horizon)));
  const drop = Math.max(0, Math.min(REPLICATION_LIMITS.maxDropRate, script.dropRate));
  const failoverAfter = script.failoverAfter ?? FAILOVER_AFTER;
  const rand = mulberry32(script.seed);

  const nodes: Node[] = Array.from({ length: n }, (_, id) => ({
    id,
    up: true,
    role: id === 0 ? 'leader' : 'follower',
    epoch: 1,
    log: [],
    lastHeard: 0,
    match: new Map(),
    next: new Map(),
  }));
  const N = (id: number) => nodes[id]!;
  for (let f = 1; f < n; f += 1) {
    N(0).next.set(f, 1);
    N(0).match.set(f, 0);
  }
  let leader = 0;
  let epoch = 1;

  const messages: ReplMessage[] = [];
  const events: ReplEvent[] = [];
  const writes: ReplWrite[] = [];
  const reads: ReplRead[] = [];
  const lag: ReplResult['lag'] = [];
  const leaders: ReplResult['leaders'] = [{ node: 0, epoch: 1, from: 0 }];
  let now = 0;

  type Delivery = { at: number; seq: number; run: () => void };
  let queue: Delivery[] = [];
  let seq = 0;

  const cut = (a: number, b: number, t: number) =>
    script.partitions.some((p) => t >= p.from && t < p.to && (p.node === a) !== (p.node === b));
  const event = (node: number, kind: ReplEvent['kind'], text: string) => { events.push({ t: now, node, kind, text }); };
  const name = (id: number) => (id === 0 ? 'N0' : `N${String(id)}`);

  function send(from: Node, to: number, kind: ReplMessage['kind'], detail: string, deliver: (dest: Node) => void) {
    const m: ReplMessage = { from: from.id, to, kind, epoch: from.epoch, sent: now, delivered: null, detail };
    messages.push(m);
    const delay = 1 + Math.floor(rand() * 3) + (script.slow !== null && (from.id === script.slow || to === script.slow) ? SLOW_EXTRA : 0);
    if (rand() < drop) {
      m.why = 'lost';
      return;
    }
    if (cut(from.id, to, now)) {
      m.why = 'partition';
      return;
    }
    queue.push({
      at: now + delay,
      seq: seq++,
      run: () => {
        const dest = N(to);
        if (cut(from.id, to, now)) {
          m.why = 'partition';
          return;
        }
        if (!dest.up) {
          m.why = 'down';
          return;
        }
        m.delivered = now;
        deliver(dest);
      },
    });
  }

  // — The leader's side —
  function ship(l: Node) {
    for (let f = 0; f < n; f += 1) {
      if (f === l.id) continue;
      const next = l.next.get(f) ?? l.log.length + 1;
      const prevIndex = next - 1;
      const prevEpoch = prevIndex === 0 ? 0 : (l.log[prevIndex - 1]?.epoch ?? 0);
      const entries = l.log.slice(prevIndex).map((e) => ({ ...e }));
      const at = l.epoch;
      send(l, f, 'Append', entries.length === 0 ? 'nothing new' : `x = ${entries.map((e) => String(e.write)).join(', ')}`, (dest) => {
        onAppend(dest, l.id, at, prevIndex, prevEpoch, entries);
      });
    }
  }

  function settle() {
    const l = N(leader);
    for (const w of writes) {
      if (w.outcome !== 'pending' || w.index === null) continue;
      if (w.node !== l.id || w.epoch !== l.epoch || !l.up || l.role !== 'leader') continue;
      const has = (f: number) => (l.match.get(f) ?? 0) >= w.index!;
      const upFollowers = nodes.filter((x) => x.id !== l.id && x.up).map((x) => x.id);
      const done =
        script.mode === 'async' ||
        (script.mode === 'semi-sync' && upFollowers.some(has)) ||
        (script.mode === 'sync' && upFollowers.every(has));
      if (done) {
        w.outcome = 'acked';
        w.ackedAt = now;
      }
    }
  }

  function stepDown(l: Node, newer: number) {
    if (l.role !== 'leader') return;
    l.role = 'follower';
    l.epoch = Math.max(l.epoch, newer);
    l.lastHeard = now;
    event(l.id, 'step-down', `${name(l.id)} learns of epoch ${String(newer)} and steps down: it is no longer the leader`);
    for (const w of writes) if (w.outcome === 'pending' && w.node === l.id) w.outcome = 'failed';
  }

  function onReply(l: Node, from: number, at: number, ok: boolean, length: number) {
    if (at > l.epoch) {
      stepDown(l, at);
      return;
    }
    if (l.role !== 'leader' || at !== l.epoch) return;
    if (ok) {
      l.match.set(from, Math.max(l.match.get(from) ?? 0, length));
      l.next.set(from, length + 1);
      settle();
    } else {
      l.next.set(from, Math.max(1, Math.min(length + 1, (l.next.get(from) ?? 1) - 1)));
    }
  }

  // — A follower's side —
  function onAppend(f: Node, from: number, at: number, prevIndex: number, prevEpoch: number, entries: ReplEntry[]) {
    if (at < f.epoch) {
      send(f, from, 'Refuse', `epoch ${String(f.epoch)} is newer`, (dest) => { onReply(dest, f.id, f.epoch, false, 0); });
      return;
    }
    if (at > f.epoch && f.role === 'leader') stepDown(f, at);
    f.epoch = at;
    f.role = 'follower';
    f.lastHeard = now;
    const matches = prevIndex === 0 || f.log[prevIndex - 1]?.epoch === prevEpoch;
    if (!matches) {
      const hint = Math.min(f.log.length, prevIndex - 1);
      send(f, from, 'Refuse', `no entry ${String(prevIndex)} of epoch ${String(prevEpoch)}`, (dest) => { onReply(dest, f.id, f.epoch, false, hint); });
      return;
    }
    for (const e of entries) {
      const mine = f.log[e.index - 1];
      if (mine && mine.epoch !== e.epoch) {
        const gone = f.log.slice(e.index - 1);
        f.log = f.log.slice(0, e.index - 1);
        event(f.id, 'truncate', `${name(f.id)} throws away ${gone.map((g) => `x = ${String(g.write)}`).join(', ')}: the new leader's log does not have ${gone.length === 1 ? 'it' : 'them'}`);
      }
      if (!f.log[e.index - 1]) f.log.push({ ...e });
    }
    // The leader shipped everything past `prevIndex`, so its log ends at `end`: entries past it from an older epoch are
    // not in it, and go too.
    const end = prevIndex + entries.length;
    if (f.log.length > end && f.log[end]!.epoch < at) {
      const gone = f.log.slice(end);
      f.log = f.log.slice(0, end);
      event(f.id, 'truncate', `${name(f.id)} throws away ${gone.map((g) => `x = ${String(g.write)}`).join(', ')}: the new leader's log does not have ${gone.length === 1 ? 'it' : 'them'}`);
    }
    send(f, from, 'Ack', `has ${String(end)}`, (dest) => { onReply(dest, f.id, at, true, end); });
  }

  // — The manager —
  function failover() {
    const l = N(leader);
    const candidates = nodes.filter((x) => x.id !== leader && x.up);
    if (candidates.length === 0) return;
    if (!candidates.every((x) => now - x.lastHeard > failoverAfter)) return;
    // The most up-to-date follower: the longest log, the newest last epoch first.
    candidates.sort((a, b) => (b.log.at(-1)?.epoch ?? 0) - (a.log.at(-1)?.epoch ?? 0) || b.log.length - a.log.length || a.id - b.id);
    const chosen = candidates[0]!;
    epoch += 1;
    chosen.role = 'leader';
    chosen.epoch = epoch;
    for (let f = 0; f < n; f += 1) {
      if (f === chosen.id) continue;
      chosen.next.set(f, chosen.log.length + 1);
      chosen.match.set(f, 0);
    }
    for (const x of nodes) x.lastHeard = now;
    leaders.push({ node: chosen.id, epoch, from: now });
    event(
      chosen.id,
      'failover',
      `no follower has heard from ${name(l.id)} for ${String(failoverAfter)} ticks: the manager promotes ${name(chosen.id)}, the most up-to-date (${String(chosen.log.length)} entries), in epoch ${String(epoch)}`,
    );
    leader = chosen.id;
    ship(chosen);
  }

  // — The run, tick by tick —
  let pinned: number | null = null;
  let ownIndex = 0;
  let seenIndex = 0;
  for (now = 0; now <= horizon; now += 1) {
    // Crashes and recoveries.
    for (const c of script.crashes) {
      const x = nodes[c.node];
      if (!x) continue;
      if (now === c.from && x.up) {
        x.up = false;
        event(x.id, 'crash', `${name(x.id)} crashes${x.id === leader ? ' — the leader' : ''}`);
        if (x.role === 'leader') for (const w of writes) if (w.outcome === 'pending' && w.node === x.id) w.outcome = 'failed';
      }
      if (c.to !== null && now === c.to && !x.up) {
        x.up = true;
        x.lastHeard = now;
        if (x.id !== leader) x.role = 'follower';
        event(x.id, 'recover', `${name(x.id)} comes back${x.id === leader ? ', still the leader: no failover happened' : x.role === 'follower' ? ' as a follower, with its log' : ''}`);
        settle();
      }
    }
    for (const p of script.partitions) {
      if (!nodes[p.node]) continue;
      if (now === p.from) event(p.node, 'cut-off', `${name(p.node)} is cut off from every other node`);
      if (now === p.to) event(p.node, 'reconnect', `${name(p.node)} can reach the others again`);
    }

    // Messages due now, in the order they were sent.
    const due = queue.filter((d) => d.at === now).sort((a, b) => a.seq - b.seq);
    queue = queue.filter((d) => d.at !== now);
    for (const d of due) d.run();
    // A delivery can schedule another for now only in a later tick (delays are at least 1).

    // The client writes, to the node it is told leads.
    for (const at of script.writes) {
      if (at !== now) continue;
      const id = writes.length + 1;
      const l = N(leader);
      if (!l.up || l.role !== 'leader') {
        writes.push({ id, at, node: null, index: null, epoch: null, ackedAt: null, outcome: 'refused', lost: false });
        continue;
      }
      const entry: ReplEntry = { index: l.log.length + 1, epoch: l.epoch, write: id };
      l.log.push(entry);
      writes.push({ id, at, node: l.id, index: entry.index, epoch: l.epoch, ackedAt: null, outcome: 'pending', lost: false });
      // Shipped on the leader's next round, not at once: an asynchronous acknowledgement comes before the followers
      // have anything.
      settle();
    }

    // Every leader that thinks it is one ships its log — an old one cut off from the rest included.
    if (now % SHIP_EVERY === 0) for (const x of nodes) if (x.up && x.role === 'leader') ship(x);

    failover();

    // The client reads, from where its routing sends it.
    for (const at of script.reads) {
      if (at !== now) continue;
      for (const w of writes) if (w.outcome === 'acked' && w.index !== null && w.ackedAt !== null && w.ackedAt <= now) ownIndex = Math.max(ownIndex, w.index);
      // Followers only: an old leader that has not yet heard it was replaced is not where the client is sent.
      const replicas = nodes.filter((x) => x.up && x.id !== leader && x.role === 'follower');
      const l = N(leader);
      let target: Node | null;
      if (script.routing === 'leader') target = l.up ? l : null;
      else if (script.routing === 'any') target = replicas.length > 0 ? replicas[Math.floor(rand() * replicas.length)]! : l.up ? l : null;
      else if (script.routing === 'sticky') {
        if (pinned === null || !N(pinned).up || pinned === leader) pinned = replicas[0]?.id ?? null;
        target = pinned === null ? (l.up ? l : null) : N(pinned);
      } else {
        const caughtUp = replicas.filter((x) => x.log.length >= Math.max(ownIndex, seenIndex));
        target = caughtUp.length > 0 ? caughtUp[Math.floor(rand() * caughtUp.length)]! : l.up ? l : null;
      }
      const index = target?.log.length ?? 0;
      const value = target?.log.at(-1)?.write ?? 0;
      const anomalies: ReplRead['anomalies'] = [];
      if (target && index < ownIndex) anomalies.push('read-your-writes');
      if (target && index < seenIndex) anomalies.push('monotonic');
      reads.push({ at, node: target?.id ?? null, value, index, ownIndex, seenIndex, anomalies });
      if (target) seenIndex = Math.max(seenIndex, index);
    }

    const l = N(leader);
    lag.push({
      t: now,
      byNode: nodes.map((x) => (x.id === leader || !x.up || !l.up ? null : Math.max(0, l.log.length - x.log.length))),
    });
  }
  now = horizon;

  // The log the cluster ends with: the manager's leader's, or, if it is down, the longest that is up.
  const upNodes = nodes.filter((x) => x.up);
  const survivor = N(leader).up || upNodes.length === 0 ? leader : [...upNodes].sort((a, b) => b.log.length - a.log.length || a.id - b.id)[0]!.id;
  const kept = new Set(N(survivor).log.map((e) => e.write));
  for (const w of writes) w.lost = w.outcome === 'acked' && !kept.has(w.id);

  return {
    followers,
    mode: script.mode,
    routing: script.routing,
    horizon,
    messages,
    events,
    writes,
    reads,
    lag,
    leaders,
    final: nodes.map((x) => ({ node: x.id, up: x.up, role: x.role, epoch: x.epoch, log: x.log.map((e) => ({ ...e })) })),
    survivor,
  };
}

/** The writes the client was told were done that the cluster no longer has. */
export function lostAcknowledged(r: ReplResult): ReplWrite[] {
  return r.writes.filter((w) => w.lost);
}

/** How long each acknowledged write waited for its acknowledgement, in ticks. */
export function ackLatencies(r: ReplResult): number[] {
  return r.writes.filter((w) => w.ackedAt !== null).map((w) => w.ackedAt! - w.at);
}
