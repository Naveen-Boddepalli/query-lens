import { useState } from 'react';
import { DEFAULT_ENGINE_OPTIONS, runQuery } from '../engine/index.ts';
import type { Database, PlanNode, RunResult, WhyNot } from '../engine/index.ts';
import { WhyNotNote } from './WhyNotNote.tsx';
import { btnPrimary, panelSurface } from './primitives.ts';

/**
 * plan.md §28.5 I4: the bushy plan the search prices, run by the engine. With every join a nested loop — the one
 * algorithm the search prices — the optimizer's `bushy-join` rule runs the cheapest tree of any shape, each inner side
 * that is itself a join read through a `Materialize`; with `bushyJoins: false` the same query runs left-deep. Both runs
 * are the engine's own, their counters read off the trace's end (plan.md §28.5 I1 keeps them exact when the steps are
 * cut), so nothing here is priced or counted on the page.
 */

const NESTED_LOOPS = { ...DEFAULT_ENGINE_OPTIONS, joinStrategy: 'nested-loop' } as const;
/** Only the first steps are kept: the plan and the rewrite are among them, and the counters cover the whole run. */
const KEPT_STEPS = 500;
const fmt = (n: number) => n.toLocaleString('en-US');

interface Run {
  tree: PlanNode | null;
  whyNot: WhyNot | null;
  rows: number;
  reads: number;
  writes: number;
}

function summarize(result: RunResult): Run {
  const steps = result.events.filter((e) => e.stage === 'optimize' || e.stage === 'plan');
  const last = steps.at(-1);
  const bushy = steps.find((e) => e.stage === 'optimize' && e.rule === 'bushy-join');
  const end = result.events.at(-1);
  const stats = end?.stage === 'result' && end.cut ? end.cut.bufferStats : null;
  const count = (action: string) => result.events.filter((e) => e.stage === 'buffer' && e.action === action).length;
  return {
    tree: last?.stage === 'optimize' ? last.after : last?.stage === 'plan' ? last.planTree : null,
    whyNot: bushy?.stage === 'optimize' ? (bushy.whyNot ?? null) : null,
    rows: result.rows.length,
    reads: stats ? stats.misses + stats.prefetches : count('miss') + count('prefetch'),
    writes: stats ? stats.writes : count('write'),
  };
}

/** The joins of a plan as one line: `(a ⋈ b) ⋈ (c ⋈ d)`, read through any `Materialize`. */
function joinText(node: PlanNode, top = true): string {
  if (node.op === 'Join' && node.children?.length === 2) {
    const text = `${joinText(node.children[0]!, false)} ⋈ ${joinText(node.children[1]!, false)}`;
    return top ? text : `(${text})`;
  }
  if (node.op === 'Materialize' && node.children?.[0]) return joinText(node.children[0], top);
  if (node.table !== undefined && !node.children) return node.table;
  return node.children?.[0] ? joinText(node.children[0], top) : node.label;
}

function PlanOutline({ node }: { node: PlanNode }) {
  return (
    <li>
      <span className={`font-mono ${node.op === 'Materialize' ? 'text-accent' : 'text-ink'}`}>{node.label}</span>
      {node.children && node.children.length > 0 && (
        <ul className="ml-4 border-l border-edge pl-2">
          {node.children.map((c) => (
            <PlanOutline key={c.id} node={c} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function BushyRun({ sql, db }: { sql: string; db: Database }) {
  const [runs, setRuns] = useState<{ bushy: Run; leftDeep: Run } | null>(null);

  function run() {
    setRuns({
      bushy: summarize(runQuery(sql, db, NESTED_LOOPS, { traceBudget: KEPT_STEPS })),
      leftDeep: summarize(runQuery(sql, db, { ...NESTED_LOOPS, bushyJoins: false }, { traceBudget: KEPT_STEPS })),
    });
  }

  const rowsOf = runs
    ? ([
        ['bushy', runs.bushy, runs.bushy.whyNot?.chosen.estPages],
        ['left-deep', runs.leftDeep, runs.bushy.whyNot?.runnerUp.estPages],
      ] as const)
    : [];

  return (
    <section className={`${panelSurface} flex flex-col gap-3 p-4`} aria-labelledby="bushy-run-heading">
      <h2 id="bushy-run-heading" className="text-body font-semibold text-ink">
        The engine runs it
      </h2>
      <p className="text-label leading-relaxed text-ink-dim">
        When every join is a nested loop, the one algorithm the search above prices, the planner runs the cheapest plan of
        any shape. A join whose inner side is itself a join reads it through a <code className="font-mono text-ink">Materialize</code>:
        the inner join runs once, before the outer side is read, and its rows are written to pages of their own through the
        buffer pool. Every outer row then rescans those pages instead of running the join again. Run the demo query both
        ways, bushy and with bushy plans turned off, and compare what each read.
      </p>
      <div>
        <button type="button" className={btnPrimary} onClick={run}>
          {runs ? 'Run both again' : 'Run both'}
        </button>
      </div>

      {runs && (
        <>
          {runs.bushy.tree && (
            <p className="text-label text-ink" role="status">
              Ran: <span className="font-mono">{joinText(runs.bushy.tree)}</span>
              {runs.leftDeep.tree && (
                <>
                  {' '}— with bushy plans off, <span className="font-mono">{joinText(runs.leftDeep.tree)}</span>
                </>
              )}
            </p>
          )}
          {runs.bushy.whyNot && <WhyNotNote whyNot={runs.bushy.whyNot} />}
          <table className="w-full max-w-xl text-left text-label">
            <caption className="mb-1 text-left text-ink-dim">Both runs, counted by the engine</caption>
            <thead className="text-ink-dim">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">Plan</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">Rows</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">Pages read</th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">Pages written</th>
                <th scope="col" className="py-1 text-right font-medium">Priced at</th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-ink">
              {rowsOf.map(([label, r, price]) => (
                <tr key={label} className="border-t border-edge">
                  <th scope="row" className="py-1 pr-3 font-normal">{label}</th>
                  <td className="py-1 pr-3 text-right">{fmt(r.rows)}</td>
                  <td className="py-1 pr-3 text-right">{fmt(r.reads)}</td>
                  <td className="py-1 pr-3 text-right">{fmt(r.writes)}</td>
                  <td className="py-1 text-right">{price === undefined ? '—' : fmt(price)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {runs.bushy.whyNot && (
            <p className="text-label leading-relaxed text-ink-dim">
              {runs.bushy.reads + runs.bushy.writes === runs.bushy.whyNot.chosen.estPages &&
              runs.leftDeep.reads === runs.bushy.whyNot.runnerUp.estPages
                ? 'Each run’s pages read and written are its price exactly: with eight frames nothing a rescan needs is still in the pool when it comes back, so every page the formula counts is a real read or write.'
                : 'The counts differ from the prices where a page a rescan needs was still in the pool: the formula assumes every rescan reads from disk.'}
            </p>
          )}
          {runs.bushy.tree && (
            <details>
              <summary className="cursor-pointer text-label text-ink-dim">The bushy plan, node by node</summary>
              <ul className="mt-1 text-label">
                <PlanOutline node={runs.bushy.tree} />
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}
