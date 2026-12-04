import { useMemo } from 'react';
import { EXCHANGE_LIMITS, JOIN_EXCHANGES } from '../engine/exchange.ts';
import type { JoinExchange } from '../engine/exchange.ts';
import { EXCHANGE_LABELS, JOIN_QUERIES, joinRun } from './exchangePresets.ts';
import { inputField, panelSurface, segBase, segOff, segOn } from './primitives.ts';
import { ScrollRegion } from './ScrollRegion.tsx';

/**
 * plan.md §27.5 P2: exchange operators on `/tools/parallel` — a parallel hash join by broadcast or by repartitioning,
 * the rows each moves worker to worker, the ticks of each phase — and (plan.md §28.5 I5) the morsel paper's third way,
 * one shared hash table that moves nothing, with all three compared. `engine/exchange.ts` is the model.
 */

const PHASE_WORDS = { exchange: 'exchange', build: 'build', probe: 'probe', gather: 'gather' } as const;
const fmt = (n: number) => n.toLocaleString('en-US');

export function ExchangeSection({
  query,
  workers,
  strategy,
  onQuery,
  onWorkers,
  onStrategy,
}: {
  query: string;
  workers: number;
  strategy: JoinExchange;
  onQuery: (id: string) => void;
  onWorkers: (n: number) => void;
  onStrategy: (s: JoinExchange) => void;
}) {
  const result = useMemo(() => joinRun(query, workers, strategy), [query, workers, strategy]);
  const all = useMemo(() => JOIN_EXCHANGES.map((s) => joinRun(query, workers, s)), [query, workers]);
  const shared = strategy === 'shared';
  const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
  const about = JOIN_QUERIES.find((q) => q.id === query)!;
  const total = Math.max(1, result.ticks);

  return (
    <section className={`${panelSurface} flex flex-col gap-3 p-4`} aria-labelledby="exchange-heading">
      <h2 id="exchange-heading" className="text-body font-semibold text-ink">
        A parallel hash join: exchange, or one shared table
      </h2>
      <p className="text-label leading-relaxed text-ink-dim">
        Rows that must meet have to be on the same worker. An <em>exchange</em> gets them there: <strong>broadcast</strong>{' '}
        sends every row of one side to every worker, <strong>repartition</strong> sends each row to the worker its join key
        hashes to, and <strong>gather</strong> brings every worker&rsquo;s results to one. Or nothing moves: with{' '}
        <strong>one shared table</strong>, the morsel-driven way, every worker inserts the rows it holds into the same hash
        table, its buckets spread over the workers&rsquo; memories by the key&rsquo;s hash, then probes it with its own rows.
        Each table starts spread over the workers in equal ranges; a tick moves a row, inserts one into a hash table, or looks
        one up — two when the bucket is in another worker&rsquo;s memory — and a phase ends when its slowest worker does.
      </p>

      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1 text-label text-ink-dim">
          Join
          <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Join">
            {JOIN_QUERIES.map((q) => (
              <button key={q.id} type="button" role="radio" aria-checked={query === q.id} onClick={() => { onQuery(q.id); }} className={`${segBase} ${query === q.id ? segOn : segOff}`}>
                {q.label}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-1 text-label text-ink-dim">
          Exchange
          <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Exchange">
            {JOIN_EXCHANGES.map((s) => (
              <button key={s} type="button" role="radio" aria-checked={strategy === s} onClick={() => { onStrategy(s); }} className={`${segBase} ${strategy === s ? segOn : segOff}`}>
                {EXCHANGE_LABELS[s]}
              </button>
            ))}
          </div>
        </div>
        <label className="flex flex-col gap-1 text-label text-ink-dim">
          Join workers
          <select value={workers} onChange={(e) => { onWorkers(Number(e.target.value)); }} className={inputField}>
            {Array.from({ length: EXCHANGE_LIMITS.maxWorkers }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>

      <p className="font-mono text-label text-ink">{JOIN_QUERIES.find((q) => q.id === query)!.sql}</p>
      <p className="text-label text-ink-dim">
        {about.about} The hash table is built on <span className="font-mono text-ink">{result.build.table}</span> (
        {fmt(result.build.rows)} rows), the smaller side, and probed with{' '}
        <span className="font-mono text-ink">{result.probe.table}</span> ({fmt(result.probe.rows)}).
      </p>
      <p className="font-mono text-label text-ink-dim">{result.plan}</p>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-label sm:grid-cols-4">
        <div>
          <dt className="text-ink-dim">speedup</dt>
          <dd className="tabular-nums text-body text-ink">
            <span role="status">{result.speedup.toFixed(2)}×</span>
          </dd>
        </div>
        <div>
          <dt className="text-ink-dim">ticks (one worker alone)</dt>
          <dd className="tabular-nums text-body text-ink">
            {fmt(result.ticks)} ({fmt(result.serialTicks)})
          </dd>
        </div>
        <div>
          <dt className="text-ink-dim">rows moved</dt>
          <dd className="tabular-nums text-body text-ink">{fmt(result.moved.total)}</dd>
        </div>
        <div>
          <dt className="text-ink-dim">{result.counting ? 'COUNT(*)' : 'rows out'}</dt>
          <dd className="tabular-nums text-body text-ink">{fmt(result.count)}</dd>
        </div>
      </dl>

      <div aria-hidden className="flex h-4 w-full overflow-hidden rounded-full bg-surface-3">
        {result.phases.map((p, i) => (
          <span
            key={p.name}
            className={['bg-miss/70', 'bg-accent/50', 'bg-accent', 'bg-evict/70'][i]}
            style={{ width: `${String((p.ticks / total) * 100)}%` }}
          />
        ))}
      </div>
      <p className="text-label text-ink-dim">
        {result.phases.map((p) => `${PHASE_WORDS[p.name]} ${fmt(p.ticks)}`).join(' · ')} ticks.
      </p>

      <ScrollRegion label="The three ways compared" className="overflow-x-auto">
        <table className="text-label">
          <caption className="mb-1 text-left text-ink-dim">The same join all three ways, on {workers === 1 ? 'one worker' : `${String(workers)} workers`}</caption>
          <thead>
            <tr className="text-ink-dim">
              <th scope="col" className="py-1 pr-3 text-left font-medium">Way</th>
              <th scope="col" className="py-1 pr-3 text-right font-medium">Rows moved</th>
              <th scope="col" className="py-1 pr-3 text-right font-medium">Hash entries held</th>
              <th scope="col" className="py-1 pr-3 text-right font-medium">Remote bucket touches</th>
              <th scope="col" className="py-1 pr-3 text-right font-medium">Ticks</th>
              <th scope="col" className="py-1 text-right font-medium">Speedup</th>
            </tr>
          </thead>
          <tbody className="tabular-nums text-ink">
            {all.map((r) => (
              <tr key={r.strategy} className={`border-t border-edge ${r.strategy === strategy ? 'font-semibold text-accent' : ''}`}>
                <th scope="row" className="py-1 pr-3 text-left font-normal whitespace-nowrap">
                  {EXCHANGE_LABELS[r.strategy]}
                </th>
                <td className="py-1 pr-3 text-right">{fmt(r.moved.total)}</td>
                <td className="py-1 pr-3 text-right">{fmt(r.entries)}</td>
                <td className="py-1 pr-3 text-right">{fmt(sum(r.remote.build) + sum(r.remote.probe))}</td>
                <td className="py-1 pr-3 text-right">{fmt(r.ticks)}</td>
                <td className="py-1 text-right">{r.speedup.toFixed(2)}×</td>
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollRegion>

      {shared ? (
        <ScrollRegion label="What each worker did with the shared table" className="overflow-x-auto">
          <table className="text-label">
            <caption className="mb-1 text-left text-ink-dim">
              Nothing moves: what each worker inserted into the shared table and looked up in it, and how much of that was in
              another worker&rsquo;s memory
            </caption>
            <thead>
              <tr className="text-ink-dim">
                <th scope="col" className="py-1 pr-3 text-left font-medium">Worker</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">Inserts</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">remote</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">Buckets in its memory</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">Lookups</th>
                <th scope="col" className="py-1 text-right font-medium">remote</th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-ink">
              {result.held.probe.map((probe, w) => (
                <tr key={w} className="border-t border-edge">
                  <th scope="row" className="py-1 pr-3 text-left font-normal">
                    worker {w + 1}
                  </th>
                  <td className="py-1 pr-3 text-right">{fmt(result.phases[1]!.perWorker[w]! - result.remote.build[w]!)}</td>
                  <td className="py-1 pr-3 text-right">{fmt(result.remote.build[w]!)}</td>
                  <td className="py-1 pr-3 text-right">{fmt(result.held.build[w]!)}</td>
                  <td className="py-1 pr-3 text-right">{fmt(probe)}</td>
                  <td className="py-1 text-right">{fmt(result.remote.probe[w]!)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      ) : (
        <ScrollRegion label="Rows each worker sent each other in the exchange" className="overflow-x-auto">
          <table className="text-label">
            <caption className="mb-1 text-left text-ink-dim">Rows sent in the exchange, from a worker (row) to a worker (column), and what each then holds</caption>
            <thead>
              <tr className="text-ink-dim">
                <th scope="col" className="py-1 pr-3 text-left font-medium">From \ to</th>
                {result.traffic.map((_, w) => (
                  <th key={w} scope="col" className="py-1 pr-3 text-right font-medium">
                    {w + 1}
                  </th>
                ))}
                <th scope="col" className="py-1 pr-3 text-right font-medium">Holds {result.build.table}</th>
                <th scope="col" className="py-1 text-right font-medium">Holds {result.probe.table}</th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-ink">
              {result.traffic.map((row, from) => (
                <tr key={from} className="border-t border-edge">
                  <th scope="row" className="py-1 pr-3 text-left font-normal">
                    worker {from + 1}
                  </th>
                  {row.map((x, to) => (
                    <td key={to} className={`py-1 pr-3 text-right ${from === to ? 'text-ink-dim' : ''}`}>
                      {from === to ? '·' : fmt(x)}
                    </td>
                  ))}
                  <td className="py-1 pr-3 text-right">{fmt(result.held.build[from]!)}</td>
                  <td className={`py-1 text-right ${result.held.probe[from] === 0 ? 'text-evict' : ''}`}>{fmt(result.held.probe[from]!)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      )}
    </section>
  );
}
