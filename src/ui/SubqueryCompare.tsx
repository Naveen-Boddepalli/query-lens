import { useMemo, useState } from 'react';
import { createTraceProjector, DATASETS, DEFAULT_ENGINE_OPTIONS, runQuery } from '../engine/index.ts';
import type { RunResult, SqlValue } from '../engine/index.ts';
import { btnPrimary, inputField, panelSurface } from './primitives.ts';
import { ScrollRegion } from './ScrollRegion.tsx';

/**
 * /compare's correlated-subquery mode (plan.md §28.5 Q4). One query with a subquery that reads the outer row, run two
 * ways on the `shop` dataset: as an **apply**, the subquery run again for every outer row (PostgreSQL's SubPlan), and
 * **unnested** into a LEFT JOIN onto the subquery's table grouped once by the correlated column. The scores come off
 * the same buffer pool both runs read through.
 *
 * The switch is the lesson: the naive rewrite — the LEFT JOIN without a fix for a missing group — turns a COUNT's 0
 * into NULL for every customer with no orders. That is the COUNT bug (Kim, 1982; Ganski and Wong, 1987), and the rows
 * it changes are marked.
 */

const SHOP = DATASETS.shop.make();

const SUBQUERY_PRESETS = [
  { label: 'Orders per customer — COUNT(*)', sql: 'SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) AS placed FROM customers c' },
  { label: 'Customers with no orders — COUNT(*) = 0 in WHERE', sql: 'SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) = 0' },
  { label: 'Units per customer — SUM(qty)', sql: 'SELECT name, (SELECT SUM(o.qty) FROM orders o WHERE o.customerId = c.id) AS units FROM customers c' },
  { label: 'Times each product was ordered', sql: 'SELECT name, (SELECT COUNT(*) FROM orders o WHERE o.productId = p.id) AS times FROM products p' },
  { label: 'A column, not an aggregate — two rows are an error', sql: 'SELECT name, (SELECT o.qty FROM orders o WHERE o.customerId = c.id) AS qty FROM customers c' },
] as const;

interface SubqueryScore {
  steps: number;
  diskReads: number;
  evictions: number;
  rows: number;
}

function scoreOf(result: RunResult): SubqueryScore {
  const end = createTraceProjector(result.events, DEFAULT_ENGINE_OPTIONS).at(result.events.length);
  return { steps: result.events.length, diskReads: end.bufferStats.misses, evictions: end.bufferStats.evictions, rows: result.rows.length };
}

const STAT_ROWS: { key: keyof SubqueryScore; label: string }[] = [
  { key: 'steps', label: 'trace steps' },
  { key: 'diskReads', label: 'disk reads' },
  { key: 'evictions', label: 'evictions' },
  { key: 'rows', label: 'rows produced' },
];

const ran = (result: RunResult, op: 'Apply' | 'GroupJoin') => result.events.some((e) => e.stage === 'execute' && e.op === op);
const show = (v: SqlValue | undefined) => (v === null || v === undefined ? 'NULL' : String(v));

function ScoreColumn({ label, sub, score, compareTo }: { label: string; sub: string; score: SubqueryScore; compareTo: SubqueryScore }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div>
        <h3 className="text-body font-semibold text-ink">{label}</h3>
        <p className="text-label text-ink-dim">{sub}</p>
      </div>
      <dl className={`${panelSurface} grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 p-3 text-label`}>
        {STAT_ROWS.map(({ key, label: rowLabel }) => (
          <div key={key} className="contents">
            <dt className="text-ink-dim">{rowLabel}</dt>
            <dd className={`text-right font-mono tabular-nums ${key !== 'rows' && score[key] > compareTo[key] ? 'text-evict' : 'text-ink'}`}>
              {score[key]}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function SubqueryCompare() {
  const [sqlInput, setSqlInput] = useState<string>(SUBQUERY_PRESETS[0].sql);
  const [sql, setSql] = useState<string>(SUBQUERY_PRESETS[0].sql);
  const [naive, setNaive] = useState(false);

  const applyRun = useMemo(() => runQuery(sql, SHOP, { ...DEFAULT_ENGINE_OPTIONS, subqueryStrategy: 'apply' }), [sql]);
  const unnestRun = useMemo(
    () => runQuery(sql, SHOP, { ...DEFAULT_ENGINE_OPTIONS, subqueryStrategy: naive ? 'naive-unnest' : 'unnest' }),
    [sql, naive],
  );
  const applyScore = useMemo(() => scoreOf(applyRun), [applyRun]);
  const unnestScore = useMemo(() => scoreOf(unnestRun), [unnestRun]);

  const correlated = ran(applyRun, 'Apply');
  const unnested = ran(unnestRun, 'GroupJoin');
  const columns = applyRun.rows[0] ? Object.keys(applyRun.rows[0]) : [];
  // Row by row, where the two runs disagree — only the naive rewrite ever does, on the rows with no group.
  const unnestedByName = new Map(unnestRun.rows.map((r) => [JSON.stringify(r[columns[0] ?? ''] ?? null), r]));
  const differs = (row: Record<string, SqlValue>) => {
    const other = unnestedByName.get(JSON.stringify(row[columns[0] ?? ''] ?? null));
    return !other || columns.some((c) => (other[c] ?? null) !== (row[c] ?? null));
  };
  const changed = applyRun.rows.filter(differs).length;
  const lost = applyRun.rows.length - unnestRun.rows.length;

  return (
    <>
      <p className="text-body text-ink-dim">
        A subquery that reads the outer row — <code className="font-mono text-ink">(SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id)</code>{' '}
        — has an answer for each customer. An <span className="text-ink">apply</span> gets it by running the subquery
        again for every outer row: simple, and as slow as the outer table is long. <span className="text-ink">Unnesting</span>{' '}
        rewrites it into a LEFT JOIN onto <code className="font-mono text-ink">orders</code> grouped once by{' '}
        <code className="font-mono text-ink">customerId</code>: one pass, then a lookup per customer. A customer with no
        orders has no group — and the join pads it with NULL, where the subquery said 0. That is the COUNT bug; the
        correct rewrite fills the 0 back in. Turn the switch on to run the naive one.
      </p>

      <div className="mt-2 flex flex-col gap-3 rounded-xl border border-edge bg-surface-2 p-3 shadow-e1">
        <label htmlFor="subquery-preset" className="flex flex-col gap-1 text-label text-ink-dim">
          Query
          <select
            id="subquery-preset"
            value={SUBQUERY_PRESETS.some((p) => p.sql === sqlInput) ? sqlInput : 'custom'}
            onChange={(e) => {
              if (e.target.value === 'custom') return;
              setSqlInput(e.target.value);
              setSql(e.target.value);
            }}
            className={inputField}
          >
            {SUBQUERY_PRESETS.map((p) => (
              <option key={p.label} value={p.sql}>{p.label}</option>
            ))}
            <option value="custom">Custom (edit below)</option>
          </select>
        </label>
        <div className="flex flex-wrap items-end gap-3">
          <label htmlFor="subquery-sql" className="flex min-w-64 flex-1 flex-col gap-1 text-label text-ink-dim">
            SQL
            <input
              id="subquery-sql"
              type="text"
              value={sqlInput}
              onChange={(e) => { setSqlInput(e.target.value); }}
              className={`${inputField} font-mono`}
              spellCheck={false}
            />
          </label>
          <button type="button" onClick={() => { setSql(sqlInput); }} className={btnPrimary}>
            Run
          </button>
        </div>
        <label className="flex items-center gap-2 text-label text-ink">
          <input type="checkbox" checked={naive} onChange={(e) => { setNaive(e.target.checked); }} />
          Unnest the naive way — a LEFT JOIN that leaves a missing group NULL
        </label>
      </div>

      {applyRun.error ? (
        <p role="alert" className="rounded-lg border border-evict/40 bg-evict/10 p-3 text-label text-ink">
          {applyRun.error.message}
          {applyRun.error.hint && <span className="mt-1 block text-ink-dim">{applyRun.error.hint}</span>}
        </p>
      ) : !correlated ? (
        <p className="rounded-xl border border-edge bg-surface-2 px-3 py-2 text-label text-ink-dim shadow-e1">
          This query has no subquery that reads the outer row, so there is nothing to run two ways — a subquery that
          names nothing outside itself runs once, before the query. Try one of the presets.
        </p>
      ) : (
        <>
          <p className="rounded-xl border border-accent/40 bg-accent-soft px-3 py-2 text-label text-ink shadow-e1">
            {!unnested
              ? 'This subquery returns a column, not an aggregate, so both runs are an apply: a join would repeat the outer row for each match instead of stopping at two.'
              : changed === 0
                ? `Same ${String(applyScore.rows)} row${applyScore.rows === 1 ? '' : 's'} either way. The apply read through the buffer pool for ${String(applyScore.diskReads)} disk read${applyScore.diskReads === 1 ? '' : 's'}, the unnested join for ${String(unnestScore.diskReads)}.`
                : `The naive rewrite changed ${String(changed)} of ${String(applyScore.rows)} row${applyScore.rows === 1 ? '' : 's'}${lost > 0 ? `, ${String(lost)} of them lost altogether` : ''}: each is a group that does not exist, padded with NULL where the subquery's COUNT says 0.`}
          </p>

          <div className="flex flex-col gap-4 lg:flex-row">
            <ScoreColumn label="Apply" sub="the subquery again for every outer row" score={applyScore} compareTo={unnestScore} />
            <ScoreColumn
              label={naive ? 'Unnested, naively' : 'Unnested'}
              sub={naive ? 'a LEFT JOIN onto the groups — a missing group stays NULL' : 'a LEFT JOIN onto the groups, made once — a missing group means 0'}
              score={unnestScore}
              compareTo={applyScore}
            />
          </div>

          <ScrollRegion label="Both runs' rows" className={`${panelSurface} max-h-80 p-3`}>
            <table className="w-full text-label">
              <thead>
                <tr className="text-left text-ink-dim">
                  {columns.map((c) => (
                    <th key={c} className="py-1 pr-3 font-medium">{c}</th>
                  ))}
                  <th className="py-1 font-medium">unnested</th>
                </tr>
              </thead>
              <tbody>
                {applyRun.rows.map((row, i) => {
                  const other = unnestedByName.get(JSON.stringify(row[columns[0] ?? ''] ?? null));
                  const bad = differs(row);
                  const last = columns.at(-1) ?? '';
                  return (
                    <tr key={i} data-differs={bad || undefined} className={bad ? 'bg-evict/10' : undefined}>
                      {columns.map((c) => (
                        <td key={c} className="py-1 pr-3 font-mono tabular-nums text-ink">{show(row[c])}</td>
                      ))}
                      <td className={`py-1 font-mono tabular-nums ${bad ? 'text-evict' : 'text-ink-dim'}`}>
                        {other ? show(other[last]) : '(missing)'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </ScrollRegion>
        </>
      )}
    </>
  );
}
