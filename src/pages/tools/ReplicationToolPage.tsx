import { useMemo, useState } from 'react';
import { ackLatencies, lostAcknowledged } from '../../engine/replication.ts';
import type { AckMode, ReplResult, Routing } from '../../engine/replication.ts';
import { DataTable } from '../../ui/DataView.tsx';
import { inputField } from '../../ui/primitives.ts';
import { ScrollRegion } from '../../ui/ScrollRegion.tsx';
import { useAddressBarQuery } from '../../ui/addressBar.ts';
import {
  ControlGroup,
  ControlRow,
  hintIdFor,
  Inspector,
  MetricStrip,
  ScenarioPicker,
  Segmented,
  StagePanel,
  Stepper,
  ToolHeader,
  ToolSection,
  ToolShell,
} from '../../ui/tool/index.ts';
import {
  DROP_RATES,
  readReplicationSettings,
  REPLICATION_LINK_LIMITS,
  REPLICATION_SCENARIOS,
  replicationHref,
} from '../../ui/replicationLinks.ts';
import { replicationRun } from '../../ui/replicationRun.ts';
import { quorumParams, readQuorumSettings } from '../../ui/quorumLinks.ts';
import type { QuorumSettings } from '../../ui/quorumLinks.ts';
import { QuorumSection } from './QuorumSection.tsx';
import type { ReplicationSettings } from '../../ui/replicationLinks.ts';

/**
 * The replication standalone (plan.md §28.5 R1): one leader and two to four followers, the log shipped over a seeded,
 * scripted network — delays, lost messages, a slow follower, a crash, a partition — under asynchronous, semi-synchronous
 * or synchronous acknowledgement. A failover that loses an acknowledged write is drawn, and replication lag is shown as
 * what a client reads. `engine/replication.ts` is the model, beside the engine (§28.3 Q10).
 *
 * Laid out on the tool workbench (`src/ui/tool/`): the scenario, cluster, network, failure and client in the inspector;
 * what was acknowledged and lost in the readout; the run lane by lane on the stage with a table view; then lag, the
 * client's reads and each node's final log below, and the leaderless quorums section (§28.5 R2, `QuorumSection.tsx`).
 */

const INITIAL = readReplicationSettings(typeof location === 'undefined' ? '' : location.search);
const INITIAL_Q = readQuorumSettings(typeof location === 'undefined' ? '' : location.search);
const L = REPLICATION_LINK_LIMITS;
const BLURBS: Record<string, string> = {
  calm: 'Writes shipped to three followers, nothing going wrong.',
  'lost-write': 'Asynchronous: the leader crashes holding a write it already acknowledged.',
  'semi-sync-failover': 'The same crash, waiting for one follower before acknowledging.',
  'sync-failover': 'The same crash, waiting for every follower.',
  'split-brain': 'The leader is cut off, keeps acknowledging, and is failed over.',
  'sync-waits': 'Synchronous with a follower cut off: no loss, but every write waits.',
  'stale-reads': 'Reads from any follower, one of them slow: the client goes back in time.',
  'tracked-reads': 'The same reads, sent only to a replica that has caught up.',
};
const MODE_WORDS: Record<AckMode, string> = {
  async: 'acknowledged when the leader has it',
  'semi-sync': 'acknowledged when one follower has it too',
  sync: 'acknowledged when every follower that is up has it',
};
const ROUTE_WORDS: Record<Routing, string> = {
  leader: 'the leader',
  any: 'any follower, at random',
  sticky: 'one follower, always the same',
  tracked: 'a replica as far along as the client has been, else the leader',
};
const ANOMALY_WORDS = { 'read-your-writes': 'older than its own write', monotonic: 'older than an earlier read' } as const;
const FOLLOWER_HUES = ['stroke-hue-sky', 'stroke-hue-violet', 'stroke-hue-emerald', 'stroke-hue-amber'];
const name = (node: number) => `N${String(node)}`;
const plural = (k: number, w: string) => `${String(k)} ${k === 1 ? w : `${w}s`}`;

/** From each event that starts a stretch (a crash, a cut) to the one that ends it, or the end of the run. */
function stretches(r: ReplResult, start: 'crash' | 'cut-off', end: 'recover' | 'reconnect') {
  return r.events
    .filter((e) => e.kind === start)
    .map((e) => ({ node: e.node, from: e.t, to: r.events.find((x) => x.kind === end && x.node === e.node && x.t >= e.t)?.t ?? r.horizon }));
}

function Timeline({ r }: { r: ReplResult }) {
  const lanes = r.followers + 1;
  const W = 780;
  const LANE = 40;
  const TOP = 22;
  const x = (t: number) => 34 + (t / r.horizon) * (W - 44);
  const y = (node: number) => TOP + node * LANE;
  const crashes = stretches(r, 'crash', 'recover');
  const cuts = stretches(r, 'cut-off', 'reconnect');
  // A shipment to a node that is down, or across a cut, is not drawn: its box says so.
  const shipped = r.messages.filter((m) => (m.why === undefined || m.why === 'lost') && (m.kind === 'Refuse' || (m.kind === 'Append' && m.detail !== 'nothing new')));
  const terms = r.leaders.map((l, i) => ({ ...l, to: r.leaders[i + 1]?.from ?? r.horizon }));
  const failovers = r.events.filter((e) => e.kind === 'failover');
  const H = lanes * LANE + TOP;
  return (
    <svg
      viewBox={`0 0 ${String(W)} ${String(H)}`}
      className="h-auto w-full"
      role="img"
      aria-label={`The run, ${String(r.horizon)} ticks: ${plural(r.writes.length, 'write')}, ${plural(lostAcknowledged(r).length, 'acknowledged write')} lost, ${plural(failovers.length, 'failover')}`}
    >
      <defs>
        <marker id="repl-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto" className="text-ink-dim">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" />
        </marker>
      </defs>
      {terms.map((tm, i) => (
        <rect key={`t${String(i)}`} x={x(tm.from)} y={y(tm.node) - 4} width={Math.max(1, x(tm.to) - x(tm.from))} height={8} className="fill-accent/25" />
      ))}
      {Array.from({ length: lanes }, (_, node) => (
        <g key={node}>
          <text x={4} y={y(node) + 4} className="fill-current font-mono text-[11px] text-ink-dim">
            {name(node)}
          </text>
          <line x1={x(0)} x2={x(r.horizon)} y1={y(node)} y2={y(node)} className="stroke-edge" strokeWidth={1} />
        </g>
      ))}
      {cuts.map((c, i) => (
        <rect key={`x${String(i)}`} x={x(c.from)} y={y(c.node) - 12} width={Math.max(2, x(c.to) - x(c.from))} height={24} className="fill-miss/15 stroke-miss" strokeWidth={0.8} strokeDasharray="1 3" />
      ))}
      {crashes.map((c, i) => (
        <rect key={`c${String(i)}`} x={x(c.from)} y={y(c.node) - 12} width={Math.max(2, x(c.to) - x(c.from))} height={24} className="fill-evict/20 stroke-evict" strokeWidth={0.8} strokeDasharray="3 2" />
      ))}
      {shipped.map((m, i) => {
        const failed = m.delivered === null;
        const end = m.delivered ?? m.sent + 1;
        const toY = failed ? (y(m.from) + y(m.to)) / 2 : y(m.to);
        return (
          <g key={`m${String(i)}`} className={failed ? 'text-evict' : m.kind === 'Refuse' ? 'text-miss' : 'text-ink-dim'}>
            <line x1={x(m.sent)} y1={y(m.from)} x2={x(end)} y2={toY} stroke="currentColor" strokeWidth={0.8} opacity={failed ? 0.9 : 0.55} markerEnd={failed ? undefined : 'url(#repl-arrow)'} />
            {failed && (
              <text x={x(end)} y={toY + 3} textAnchor="middle" className="fill-current text-[9px]">
                ✕
              </text>
            )}
          </g>
        );
      })}
      {failovers.map((f, i) => (
        <g key={`f${String(i)}`} className="text-accent">
          <line x1={x(f.t)} x2={x(f.t)} y1={8} y2={H - 6} stroke="currentColor" strokeWidth={1} strokeDasharray="4 3" />
          <text x={x(f.t) + 3} y={12} className="fill-current font-mono text-[10px]">
            failover → {name(f.node)}
          </text>
        </g>
      ))}
      {r.writes.map((w) => {
        const lane = w.node ?? 0;
        // Lost writes six ticks apart would overlap their labels: every other one sits lower.
        const nth = r.writes.filter((o) => o.lost && o.id < w.id).length;
        const tone = w.lost ? 'fill-evict' : w.outcome === 'acked' ? 'fill-accent' : 'fill-miss';
        return (
          <g key={`w${String(w.id)}`}>
            <circle cx={x(w.at)} cy={y(lane)} r={w.lost ? 4.5 : 3} className={tone} />
            {w.lost ? (
              <text x={x(w.at)} y={y(lane) + 18 + (nth % 2) * 10} textAnchor="middle" className="fill-current font-mono text-[10px] font-semibold text-evict">
                {w.id} lost
              </text>
            ) : (
              <text x={x(w.at)} y={y(lane) - 7} textAnchor="middle" className="fill-current font-mono text-[8px] text-ink-dim">
                {w.id}
              </text>
            )}
          </g>
        );
      })}
      {r.reads
        .filter((rd) => rd.node !== null && rd.anomalies.length > 0)
        .map((rd, i) => (
          <text key={`r${String(i)}`} x={x(rd.at)} y={y(rd.node!) + 4} textAnchor="middle" className="fill-current text-[11px] font-bold text-evict">
            ◆
          </text>
        ))}
    </svg>
  );
}

function LagChart({ r }: { r: ReplResult }) {
  const W = 780;
  const H = 120;
  const max = Math.max(2, ...r.lag.flatMap((l) => l.byNode.filter((v): v is number => v !== null)));
  const x = (t: number) => 34 + (t / r.horizon) * (W - 44);
  const y = (v: number) => H - 16 - (v / max) * (H - 30);
  const paths = Array.from({ length: r.followers + 1 }, (_, node) => {
    let d = '';
    let pen = false;
    for (const l of r.lag) {
      const v = l.byNode[node] ?? null;
      if (v === null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${x(l.t).toFixed(1)} ${y(v).toFixed(1)} `;
      pen = true;
    }
    return d.trim();
  });
  return (
    <svg viewBox={`0 0 ${String(W)} ${String(H)}`} className="h-auto w-full" role="img" aria-label={`Each follower's lag behind the leader, in entries; at most ${String(max)}`}>
      <line x1={x(0)} x2={x(r.horizon)} y1={y(0)} y2={y(0)} className="stroke-edge" />
      <text x={4} y={y(0) + 4} className="fill-current font-mono text-[10px] text-ink-dim">
        0
      </text>
      <text x={4} y={y(max) + 4} className="fill-current font-mono text-[10px] text-ink-dim">
        {max}
      </text>
      {paths.map((d, node) => (d === '' ? null : <path key={node} d={d} fill="none" className={FOLLOWER_HUES[(node + 3) % 4]} strokeWidth={1.5} />))}
      {Array.from({ length: Math.floor(r.horizon / 20) + 1 }, (_, i) => i * 20).map((t) => (
        <text key={t} x={x(t)} y={H - 2} textAnchor="middle" className="fill-current font-mono text-[9px] text-ink-dim">
          {t}
        </text>
      ))}
    </svg>
  );
}

function TickInput({ id, value, min, onChange, describedBy }: { id: string; value: number; min: number; onChange: (v: number) => void; describedBy?: string }) {
  return (
    <input
      id={id}
      type="number"
      min={min}
      max={L.maxTick}
      value={value}
      aria-describedby={describedBy}
      onChange={(e) => {
        const v = Number(e.target.value);
        if (Number.isInteger(v)) onChange(Math.min(L.maxTick, Math.max(min, v)));
      }}
      className={`${inputField} w-20`}
    />
  );
}

export function ReplicationToolPage() {
  const [s, setS] = useState<ReplicationSettings>(INITIAL);
  const [view, setView] = useState<'diagram' | 'table'>('diagram');
  const set = (over: Partial<ReplicationSettings>) => { setS((cur) => ({ ...cur, ...over })); };
  const [q, setQ] = useState<QuorumSettings>(INITIAL_Q);
  const r = useMemo(() => replicationRun(s), [s]);
  const qp = quorumParams(q);
  useAddressBarQuery(`${replicationHref(s).split('?')[1] ?? ''}${qp ? `&${qp}` : ''}`);

  const scenarioId = REPLICATION_SCENARIOS.find((sc) => replicationHref(sc.settings) === replicationHref(s))?.id ?? null;
  const nodes = Array.from({ length: s.followers + 1 }, (_, i) => i);
  const acked = r.writes.filter((w) => w.outcome === 'acked');
  const lost = lostAcknowledged(r);
  const notDone = r.writes.filter((w) => w.outcome === 'refused' || w.outcome === 'failed');
  const pending = r.writes.filter((w) => w.outcome === 'pending');
  const latencies = ackLatencies(r);
  const meanLatency = latencies.length === 0 ? 0 : latencies.reduce((a, b) => a + b, 0) / latencies.length;
  const anomalous = r.reads.filter((rd) => rd.anomalies.length > 0);
  const failovers = r.events.filter((e) => e.kind === 'failover');

  const rows = [
    ...r.messages
      .filter((m) => m.kind === 'Refuse' || m.detail !== 'nothing new')
      .map((m) => ({
        t: m.sent,
        who: `${name(m.from)} → ${name(m.to)}`,
        what: `${m.kind} (${m.detail})${m.delivered === null ? ` — ${m.why === 'lost' ? 'lost' : m.why === 'partition' ? 'cut off' : 'the receiver is down'}` : `, arrives at ${String(m.delivered)}`}`,
      })),
    ...r.events.map((e) => ({ t: e.t, who: name(e.node), what: e.text })),
    ...r.writes.map((w) => ({
      t: w.at,
      who: w.node === null ? 'client' : `client → ${name(w.node)}`,
      what: `writes x = ${String(w.id)}: ${w.outcome}${w.ackedAt !== null && w.ackedAt > w.at ? ` at ${String(w.ackedAt)}` : ''}${w.lost ? ', then lost' : ''}`,
    })),
  ].sort((a, b) => a.t - b.t);

  const story = (() => {
    const parts: string[] = [];
    parts.push(`${plural(r.writes.length, 'write')}, ${MODE_WORDS[s.mode]}: ${String(acked.length)} acknowledged${notDone.length > 0 ? `, ${String(notDone.length)} refused or failed` : ''}${pending.length > 0 ? `, ${String(pending.length)} still waiting` : ''}.`);
    if (failovers.length > 0) parts.push(failovers.map((f) => `At tick ${String(f.t)} the manager failed over to ${name(f.node)}.`).join(' '));
    if (lost.length > 0)
      parts.push(
        `${lost.length === 1 ? `Write x = ${String(lost[0]!.id)} was` : `Writes ${lost.map((w) => `x = ${String(w.id)}`).join(', ')} were`} acknowledged to the client and then lost: the leader that took ${lost.length === 1 ? 'it' : 'them'} had not shipped ${lost.length === 1 ? 'it' : 'them'} to the follower that took over, and threw ${lost.length === 1 ? 'it' : 'them'} away when it rejoined.`,
      );
    else if (failovers.length > 0) parts.push('No acknowledged write was lost: every one was on the follower that took over before the client heard it was done.');
    if (anomalous.length > 0) parts.push(`${plural(anomalous.length, 'read')} went back in time, from a follower that had not caught up.`);
    else if (r.reads.length > 0) parts.push(`Every read, routed to ${ROUTE_WORDS[s.routing]}, saw the client's own writes and never went backwards.`);
    return parts.join(' ');
  })();

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col p-4 sm:p-6 lg:p-8">
      <ToolShell
        category="distributed"
        header={
          <ToolHeader
            id="replication"
            title="Replication"
            summary="A leader ships its log to followers. Choose when a write counts as done, crash the leader, and see which acknowledged writes survive the failover."
            about={
              <p>
                A client writes to the <strong>leader</strong>, which appends each write to its log and ships the log to
                its <strong>followers</strong>. When the client is told a write is done is the choice:{' '}
                <strong>asynchronous</strong> at once, <strong>semi-synchronous</strong> once one follower has it,{' '}
                <strong>synchronous</strong> once every follower has it. When the leader goes quiet, a failover manager
                promotes the follower furthest along; whatever the old leader had not shipped is gone, and under
                asynchronous replication that can be a write the client was told was done. Reads from a follower that
                is behind show the client the past.
              </p>
            }
          />
        }
        inspector={
          <Inspector summary={`${plural(s.followers, 'follower')} · ${s.mode} · ${scenarioId ? REPLICATION_SCENARIOS.find((sc) => sc.id === scenarioId)!.label : 'custom run'}`}>
            <ScenarioPicker
              id="repl-scenario"
              scenarios={REPLICATION_SCENARIOS.map((sc) => ({ id: sc.id, title: sc.label, blurb: BLURBS[sc.id] ?? '' }))}
              value={scenarioId}
              onPick={(id) => {
                const sc = REPLICATION_SCENARIOS.find((x) => x.id === id);
                if (sc) setS(sc.settings);
              }}
            />
            <ControlGroup legend="Cluster">
              <ControlRow label="Followers" htmlFor="repl-f">
                <Stepper
                  id="repl-f"
                  value={s.followers}
                  min={2}
                  max={4}
                  unit="followers"
                  onChange={(f) => {
                    const clip = (n: number, none: number) => (n > f ? none : n);
                    set({ followers: f as 2 | 3 | 4, slow: clip(s.slow, 0), crash: clip(s.crash, -1), cutoff: clip(s.cutoff, -1) });
                  }}
                />
              </ControlRow>
              <ControlRow label="Acknowledge" labelId="repl-mode" stacked>
                <Segmented
                  labelledBy="repl-mode"
                  size="sm"
                  tone="stage"
                  value={s.mode}
                  onChange={(mode) => { set({ mode }); }}
                  options={[
                    { value: 'async', label: 'async' },
                    { value: 'semi-sync', label: 'semi-sync' },
                    { value: 'sync', label: 'sync' },
                  ]}
                />
              </ControlRow>
            </ControlGroup>
            <ControlGroup legend="Network">
              <ControlRow label="Seed" htmlFor="repl-seed">
                <input
                  id="repl-seed"
                  type="number"
                  min={0}
                  max={L.maxSeed}
                  value={s.seed}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isInteger(v) && v >= 0 && v <= L.maxSeed) set({ seed: v });
                  }}
                  className={`${inputField} w-24`}
                />
              </ControlRow>
              <ControlRow label="Messages lost" labelId="repl-drop">
                <Segmented
                  labelledBy="repl-drop"
                  size="sm"
                  value={String(s.drop)}
                  onChange={(d) => { set({ drop: Number(d) }); }}
                  options={DROP_RATES.map((d) => ({ value: String(d), label: `${String(d)}%` }))}
                />
              </ControlRow>
              <ControlRow label="Slow follower" htmlFor="repl-slow">
                <select id="repl-slow" value={s.slow} onChange={(e) => { set({ slow: Number(e.target.value) }); }} className={inputField}>
                  <option value={0}>none</option>
                  {nodes.slice(1).map((n) => (
                    <option key={n} value={n}>
                      {name(n)}
                    </option>
                  ))}
                </select>
              </ControlRow>
            </ControlGroup>
            <ControlGroup legend="Failure">
              <ControlRow label="Crash" htmlFor="repl-crash" hint="N0 is the first leader.">
                <select id="repl-crash" aria-describedby={hintIdFor('repl-crash')} value={s.crash} onChange={(e) => { set({ crash: Number(e.target.value) }); }} className={inputField}>
                  <option value={-1}>nobody</option>
                  {nodes.map((n) => (
                    <option key={n} value={n}>
                      {name(n)}
                    </option>
                  ))}
                </select>
              </ControlRow>
              {s.crash >= 0 && (
                <>
                  <ControlRow label="At tick" htmlFor="repl-cf">
                    <TickInput id="repl-cf" value={s.crashFrom} min={1} onChange={(v) => { set({ crashFrom: v, crashTo: s.crashTo === 0 ? 0 : Math.max(v + 1, s.crashTo) }); }} />
                  </ControlRow>
                  <ControlRow label="Back at" htmlFor="repl-ct" hint="0: never comes back">
                    <TickInput id="repl-ct" describedBy={hintIdFor('repl-ct')} value={s.crashTo} min={0} onChange={(v) => { set({ crashTo: v === 0 ? 0 : Math.max(s.crashFrom + 1, v) }); }} />
                  </ControlRow>
                </>
              )}
              <ControlRow label="Cut off" htmlFor="repl-cut">
                <select id="repl-cut" value={s.cutoff} onChange={(e) => { set({ cutoff: Number(e.target.value) }); }} className={inputField}>
                  <option value={-1}>nobody</option>
                  {nodes.map((n) => (
                    <option key={n} value={n}>
                      {name(n)}
                    </option>
                  ))}
                </select>
              </ControlRow>
              {s.cutoff >= 0 && (
                <>
                  <ControlRow label="From tick" htmlFor="repl-xf">
                    <TickInput id="repl-xf" value={s.cutFrom} min={1} onChange={(v) => { set({ cutFrom: v, cutTo: Math.max(v + 1, s.cutTo) }); }} />
                  </ControlRow>
                  <ControlRow label="Healed at" htmlFor="repl-xt">
                    <TickInput id="repl-xt" value={s.cutTo} min={s.cutFrom + 1} onChange={(v) => { set({ cutTo: v }); }} />
                  </ControlRow>
                </>
              )}
            </ControlGroup>
            <ControlGroup legend="Client">
              <ControlRow label="Writes" htmlFor="repl-w">
                <Stepper id="repl-w" value={s.writes} min={0} max={L.maxWrites} unit="writes" onChange={(w) => { set({ writes: w }); }} />
              </ControlRow>
              <ControlRow label="Reads go to" htmlFor="repl-route" stacked>
                <select id="repl-route" value={s.routing} onChange={(e) => { set({ routing: e.target.value as Routing }); }} className={`${inputField} w-full`}>
                  {(Object.keys(ROUTE_WORDS) as Routing[]).map((rt) => (
                    <option key={rt} value={rt}>
                      {ROUTE_WORDS[rt]}
                    </option>
                  ))}
                </select>
              </ControlRow>
            </ControlGroup>
          </Inspector>
        }
        metrics={
          <MetricStrip
            items={[
              {
                label: 'Acknowledged',
                value: acked.length,
                sub: `of ${plural(r.writes.length, 'write')}, after ${meanLatency.toFixed(1)} ticks on average${latencies.length > 0 ? ` (at most ${String(Math.max(...latencies))})` : ''}`,
              },
              {
                label: 'Lost after acknowledging',
                value: lost.length,
                sub: lost.length > 0 ? lost.map((w) => `x = ${String(w.id)}`).join(', ') : 'none',
                ...(lost.length > 0 ? { tone: 'evict' as const } : { tone: 'hit' as const }),
              },
              { label: 'Refused or failed', value: notDone.length, sub: pending.length > 0 ? `${String(pending.length)} still waiting` : 'the client was told', ...(notDone.length > 0 ? { tone: 'miss' as const } : {}) },
              { label: 'Reads in the past', value: anomalous.length, sub: `of ${plural(r.reads.length, 'read')}`, ...(anomalous.length > 0 ? { tone: 'evict' as const } : {}) },
            ]}
          />
        }
        stage={
          <StagePanel
            title="The run, lane by lane"
            legend={`${String(r.horizon)} ticks · ${plural(failovers.length, 'failover')}`}
            views={[{ value: 'diagram', label: 'Diagram' }, { value: 'table', label: 'Table' }]}
            view={view}
            onView={setView}
          >
            {view === 'diagram' ? (
              <>
                <ScrollRegion label="The run, lane by lane" className="overflow-x-auto">
                  <div className="min-w-[40rem]">
                    <Timeline r={r} />
                  </div>
                </ScrollRegion>
                <p className="mt-2 text-label text-ink-dim">
                  One lane per node; the shaded band is whoever leads. Dots are the client's writes (numbered), on the
                  leader that took them: blue acknowledged, amber refused or failed, red acknowledged and later lost.
                  Arrows are log shipments that carried writes, and refusals; a ✕ is one the network lost. A red
                  dashed box is a node that is down, an amber dotted box one that is cut off; ◆ marks a read that went
                  back in time.
                </p>
              </>
            ) : (
              <DataTable
                caption="Everything that happened, in order (shipments of nothing new left out)"
                rows={rows}
                keyOf={(row, i) => `${String(i)}-${String(row.t)}`}
                columns={[
                  { header: 'Tick', cell: (row) => row.t },
                  { header: 'Who', cell: (row) => row.who },
                  { header: 'What', cell: (row) => row.what },
                ]}
              />
            )}
          </StagePanel>
        }
        narration={story}
      >
        <ToolSection title="Replication lag" description="How many entries each follower is behind the leader, tick by tick. A gap is a node that is down, or a leader that is.">
          <LagChart r={r} />
          <p className="mt-1 flex flex-wrap gap-3 text-label text-ink-dim">
            {nodes.map((n) => (
              <span key={n} className="inline-flex items-center gap-1">
                <svg width="14" height="6" aria-hidden="true">
                  <line x1="0" x2="14" y1="3" y2="3" className={FOLLOWER_HUES[(n + 3) % 4]} strokeWidth={2} />
                </svg>
                {name(n)}
                {s.slow !== 0 && s.slow === n ? ' (slow)' : ''}
              </span>
            ))}
          </p>
        </ToolSection>
        <ToolSection title="What the client read" description={`Each write is read back two ticks later; reads go to ${ROUTE_WORDS[s.routing]}.`}>
          {r.reads.length === 0 ? (
            <p className="text-label text-ink-dim">No reads: the client makes no writes.</p>
          ) : (
            <DataTable
              caption="The client's reads"
              rows={r.reads}
              keyOf={(rd) => String(rd.at)}
              columns={[
                { header: 'Tick', cell: (rd) => rd.at },
                { header: 'From', cell: (rd) => (rd.node === null ? 'nobody up' : name(rd.node)) },
                { header: 'Read x =', cell: (rd) => (rd.node === null ? '—' : rd.value === 0 ? 'nothing yet' : rd.value) },
                { header: 'Own write at entry', cell: (rd) => (rd.ownIndex === 0 ? '—' : rd.ownIndex) },
                { header: 'It read entry', cell: (rd) => (rd.node === null ? '—' : rd.index) },
                {
                  header: 'Anomaly',
                  cell: (rd) => (rd.anomalies.length === 0 ? '—' : <span className="font-medium text-evict">{rd.anomalies.map((a) => ANOMALY_WORDS[a]).join('; ')}</span>),
                },
              ]}
            />
          )}
        </ToolSection>
        <ToolSection title="Each node's log at the end" description="The writes each node holds when the run ends. A write the client was told was done and nobody holds is lost.">
          <div className="grid gap-3 sm:grid-cols-2">
            {r.final.map((f) => (
              <div key={f.node}>
                <p className="text-label font-medium text-ink-dim">
                  {name(f.node)} · {f.up ? f.role : 'down'} · epoch {f.epoch}
                </p>
                <p className="font-mono text-label text-ink">{f.log.map((e) => String(e.write)).join(' · ') || '(empty)'}</p>
              </div>
            ))}
          </div>
        </ToolSection>
        <ToolSection title="What the leader-and-follower model leaves out" description="Labelled, so the page does not claim more than it shows.">
          <ul className="list-disc space-y-1 pl-5 text-label text-ink-dim">
            <li>The failover manager knows when a node has crashed — a perfect detector for crashes, not for partitions — and never fails itself.</li>
            <li>A write waiting on a follower waits for ever: no semi-synchronous timeout that falls back to asynchronous, as MySQL's does.</li>
            <li>One key, one writer at a time, so no conflicts to resolve; no consensus among the nodes (the Raft tool has that).</li>
            <li>Time is ticks: a message takes 1 to 3, and 6 more to or from the slow follower; the leader ships every 2.</li>
          </ul>
        </ToolSection>
        <QuorumSection q={q} onChange={setQ} />
      </ToolShell>
    </div>
  );
}
