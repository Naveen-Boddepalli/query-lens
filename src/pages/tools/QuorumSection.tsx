import { useEffect, useMemo } from 'react';
import { KEY_NAMES, overlaps, quorumLatency } from '../../engine/quorum.ts';
import type { QuorumRead, QuorumResult } from '../../engine/quorum.ts';
import { DataTable } from '../../ui/DataView.tsx';
import { inputField } from '../../ui/primitives.ts';
import { ScrollRegion } from '../../ui/ScrollRegion.tsx';
import { QUORUM_DOWN, QUORUM_SCRIPT } from '../../ui/quorumLinks.ts';
import type { QuorumSettings } from '../../ui/quorumLinks.ts';
import { quorumRun } from '../../ui/replicationRun.ts';
import { ControlRow, Stepper, Switch, ToolSection } from '../../ui/tool/index.ts';

/**
 * The quorums section of `/tools/replication` (plan.md §28.5 R2): leaderless replication with N, R and W, the stale
 * read R + W ≤ N allows, read repair, and the latency each choice costs in ticks. `engine/quorum.ts` is the model; the
 * page owns the settings, so they ride in its link.
 */

const ARRIVED_AT_SECTION = typeof location !== 'undefined' && location.hash === '#quorums';
const name = (node: number) => `R${String(node)}`;
const ticks = (x: number | null) => (x === null ? '—' : x.toFixed(1));

function verdict(rd: QuorumRead) {
  if (rd.returnedAt === null) return <span className="text-miss">no answer: too few replicas up</span>;
  if (rd.stale) return <span className="font-medium text-evict">stale</span>;
  return 'current';
}

function Grid({ q, onPick }: { q: QuorumSettings; onPick: (r: number, w: number) => void }) {
  const runs = useMemo(() => {
    const out: { r: number; w: number; run: QuorumResult }[] = [];
    for (let w = 1; w <= q.n; w++) for (let r = 1; r <= q.n; r++) out.push({ r, w, run: quorumRun({ ...q, r, w }) });
    return out;
  }, [q]);
  const range = Array.from({ length: q.n }, (_, i) => i + 1);
  return (
    <ScrollRegion label="Every R and W" className="overflow-x-auto">
      <table className="w-full min-w-[28rem] border-collapse text-label">
        <caption className="mb-1 text-left text-ink-dim">
          Every R and W on this script: stale reads, then the mean ticks a read and a write wait. Shaded: R + W &gt; N. Choose
          one to run it.
        </caption>
        <thead>
          <tr>
            <th scope="col" className="p-1 text-left font-medium text-ink-dim">
              W \ R
            </th>
            {range.map((r) => (
              <th key={r} scope="col" className="p-1 text-left font-medium text-ink-dim">
                R = {r}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {range.map((w) => (
            <tr key={w}>
              <th scope="row" className="p-1 text-left font-medium text-ink-dim">
                W = {w}
              </th>
              {range.map((r) => {
                const cell = runs.find((x) => x.r === r && x.w === w)!;
                const stale = cell.run.reads.filter((x) => x.stale).length;
                const lat = quorumLatency(cell.run);
                const chosen = q.r === r && q.w === w;
                return (
                  <td key={r} className="p-0.5">
                    <button
                      type="button"
                      aria-pressed={chosen}
                      onClick={() => { onPick(r, w); }}
                      className={`w-full rounded px-1.5 py-1 text-left font-mono tabular-nums ${overlaps({ n: q.n, r, w }) ? 'bg-hit/10' : ''} ${chosen ? 'ring-2 ring-accent' : 'ring-1 ring-edge'}`}
                    >
                      <span className="sr-only">{`R ${String(r)}, W ${String(w)}: stale reads, then read and write ticks: `}</span>
                      <span className={stale > 0 ? 'font-semibold text-evict' : 'text-ink'}>{stale}</span>
                      <span className="text-ink-dim">
                        {' '}
                        · {ticks(lat.read)}/{ticks(lat.write)}
                      </span>
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}

export function QuorumSection({ q, onChange }: { q: QuorumSettings; onChange: (q: QuorumSettings) => void }) {
  const set = (over: Partial<QuorumSettings>) => { onChange({ ...q, ...over }); };
  const run = useMemo(() => quorumRun(q), [q]);
  const lat = quorumLatency(run);
  const stale = run.reads.filter((x) => x.stale);
  const unanswered = run.reads.filter((x) => x.returnedAt === null).length;
  const acked = run.writes.filter((x) => x.ackedAt !== null).length;
  const repairs = run.reads.reduce((a, x) => a + x.repaired.length, 0);
  const nodes = Array.from({ length: q.n }, (_, i) => i);
  const keys = KEY_NAMES.slice(0, QUORUM_SCRIPT.keys);

  // A link that names the section opens on it — a frame later, after the page's own scroll to the top on arrival.
  useEffect(() => {
    if (!ARRIVED_AT_SECTION) return;
    const frame = requestAnimationFrame(() => { document.getElementById('quorums')?.scrollIntoView({ block: 'start' }); });
    return () => { cancelAnimationFrame(frame); };
  }, []);

  const rule = overlaps(q)
    ? `R + W = ${String(q.r + q.w)} > N = ${String(q.n)}: every read quorum shares a replica with every write quorum, so a read that starts after a write is acknowledged sees it.`
    : `R + W = ${String(q.r + q.w)} ≤ N = ${String(q.n)}: a read quorum and a write quorum can miss each other, and a read can return an older version than one already acknowledged.`;

  return (
    <div id="quorums" className="scroll-mt-24">
      <ToolSection
        title="Quorums: no leader at all"
        description={`Leaderless replication, as Dynamo-style stores do it: ${String(q.n)} replicas hold ${String(QUORUM_SCRIPT.keys)} keys, and the client writes each version to every replica, counting it done when W acknowledge; it reads from every replica and takes the newest of the first R answers. ${String(QUORUM_SCRIPT.writes)} writes, one every ${String(QUORUM_SCRIPT.writeEvery)} ticks from tick ${String(QUORUM_SCRIPT.firstWrite)}, and ${String(QUORUM_SCRIPT.reads)} reads, one every ${String(QUORUM_SCRIPT.readEvery)} from ${String(QUORUM_SCRIPT.firstRead)}, the keys in turn.`}
      >
        <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
          <ControlRow label="Replicas, N" htmlFor="q-n">
            <Stepper id="q-n" value={q.n} min={3} max={5} onChange={(n) => { set({ n: n as 3 | 4 | 5, r: Math.min(q.r, n), w: Math.min(q.w, n), down: q.down >= n ? -1 : q.down, slow: q.slow >= n ? -1 : q.slow }); }} />
          </ControlRow>
          <ControlRow label="Read from, R" htmlFor="q-r">
            <Stepper id="q-r" value={q.r} min={1} max={q.n} onChange={(r) => { set({ r }); }} />
          </ControlRow>
          <ControlRow label="Write to, W" htmlFor="q-w">
            <Stepper id="q-w" value={q.w} min={1} max={q.n} onChange={(w) => { set({ w }); }} />
          </ControlRow>
          <ControlRow label="Down" htmlFor="q-down" hint={`From tick ${String(QUORUM_DOWN.from)} to ${String(QUORUM_DOWN.to)}.`}>
            <select id="q-down" value={q.down} onChange={(e) => { set({ down: Number(e.target.value) }); }} className={inputField}>
              <option value={-1}>nobody</option>
              {nodes.map((x) => (
                <option key={x} value={x}>
                  {name(x)}
                </option>
              ))}
            </select>
          </ControlRow>
          <ControlRow label="Slow replica" htmlFor="q-slow">
            <select id="q-slow" value={q.slow} onChange={(e) => { set({ slow: Number(e.target.value) }); }} className={inputField}>
              <option value={-1}>none</option>
              {nodes.map((x) => (
                <option key={x} value={x}>
                  {name(x)}
                </option>
              ))}
            </select>
          </ControlRow>
          <ControlRow label="Seed" htmlFor="q-seed">
            <input
              id="q-seed"
              type="number"
              min={0}
              max={999_999}
              value={q.seed}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isInteger(v) && v >= 0 && v <= 999_999) set({ seed: v });
              }}
              className={`${inputField} w-24`}
            />
          </ControlRow>
        </div>
        <Switch checked={q.readRepair} onChange={(readRepair) => { set({ readRepair }); }} label="Read repair: send the newest version to every replica that answered with an older one" />

        <p className="text-body text-ink" role="status" aria-label="Quorum verdict">
          {rule}
        </p>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-label sm:grid-cols-4">
          <div>
            <dt className="text-ink-dim">stale reads</dt>
            <dd className={`tabular-nums text-body ${stale.length > 0 ? 'font-semibold text-evict' : 'text-ink'}`}>
              {stale.length} of {run.reads.length}
            </dd>
          </div>
          <div>
            <dt className="text-ink-dim">writes acknowledged</dt>
            <dd className="tabular-nums text-body text-ink">
              {acked} of {run.writes.length}
            </dd>
          </div>
          <div>
            <dt className="text-ink-dim">mean wait: read / write</dt>
            <dd className="tabular-nums text-body text-ink">
              {ticks(lat.read)} / {ticks(lat.write)} ticks
            </dd>
          </div>
          <div>
            <dt className="text-ink-dim">{q.readRepair ? 'repairs sent' : 'reads with no answer'}</dt>
            <dd className="tabular-nums text-body text-ink">{q.readRepair ? repairs : unanswered}</dd>
          </div>
        </dl>

        <Grid q={q} onPick={(r, w) => { set({ r, w }); }} />

        <DataTable
          caption="Each read"
          rows={run.reads}
          keyOf={(rd) => String(rd.at)}
          columns={[
            { header: 'Tick', cell: (rd) => rd.at },
            { header: 'Key', cell: (rd) => keys[rd.key] },
            { header: `First ${String(q.r)} to answer`, cell: (rd) => (rd.answers.length === 0 ? '—' : rd.answers.map((a) => `${name(a.node)}: v${String(a.version)}`).join(', ')) },
            { header: 'Returned', cell: (rd) => (rd.returnedAt === null ? '—' : rd.version === 0 ? 'nothing' : `v${String(rd.version)}`) },
            { header: 'Newest acknowledged', cell: (rd) => (rd.latestAcked === 0 ? '—' : `v${String(rd.latestAcked)}`) },
            { header: 'Verdict', cell: (rd) => verdict(rd) },
            ...(q.readRepair ? [{ header: 'Repaired', cell: (rd: QuorumRead) => (rd.repaired.length === 0 ? '—' : rd.repaired.map(name).join(', ')) }] : []),
          ]}
        />

        <DataTable
          caption="Each replica's versions when the run ends"
          rows={nodes}
          keyOf={(x) => String(x)}
          columns={[
            { header: 'Replica', cell: (x) => `${name(x)}${q.down === x ? ' (was down)' : ''}${q.slow === x ? ' (slow)' : ''}` },
            ...keys.map((k, i) => ({
              header: k,
              cell: (x: number) => {
                const v = run.final[x]![i]!;
                const newest = Math.max(...run.final.map((row) => row[i]!));
                return <span className={v < newest ? 'font-semibold text-evict' : ''}>{v === 0 ? '—' : `v${String(v)}`}</span>;
              },
            })),
          ]}
        />

        <ul className="list-disc space-y-1 pl-5 text-label text-ink-dim">
          <li>No hinted handoff: a write sent to a replica that is down is lost to it, and nobody keeps it for later.</li>
          <li>No sloppy quorum: a write needs W of the key’s own N replicas; with fewer up it is never acknowledged, and a read with fewer than R up never answers.</li>
          <li>No anti-entropy in the background, so without read repair a replica that missed a write stays behind.</li>
          <li>One writer, whose versions are its own counter: no concurrent writes, vector clocks or siblings.</li>
        </ul>
      </ToolSection>
    </div>
  );
}
