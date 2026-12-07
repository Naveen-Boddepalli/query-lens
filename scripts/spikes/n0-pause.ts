/**
 * plan.md §29.5 N0 — a spike: can a statement pause? No product change; this script measures, and §29.9 records what
 * it found. Run: `node --experimental-strip-types scripts/spikes/n0-pause.ts`.
 *
 * Two shapes for a second Playground session (N1):
 *
 * (a) **Generators.** Every executor becomes a generator, and `runQuery` a wrapper that drains one. A statement can
 *     then stop at any page fetch or lock request — mid-statement — and resume later holding everything it did.
 * (b) **Statement-level waits.** A statement works out every lock it needs before it changes anything, and either
 *     takes them all or does not run: it waits whole and is run again, whole, once the holder ends. That is what
 *     `/tools/schedule` (`schedule.ts`) already does over `runQuery`, so (b) can be measured as it is.
 *
 * Measured here:
 *
 * 1. Every catalogue preset, as the Playground runs it: wall time (median), events, the rows its operators produce
 *    (one `next()` call each, plus the one that says "no more"), its page accesses and its plan's depth.
 * 2. What a generator costs over a `next()` closure in this V8, per row and operator level, and what a pause costs —
 *    a page fetch that yields up through every level of the plan and is resumed.
 * 3. (a)'s overhead projected onto each preset from 1 and 2.
 * 4. (b)'s overhead: two sessions as a schedule under `runSchedule` with row locks, against the same statements run
 *    one after another through `runQuery`, at growing script lengths — a link replays the whole script (rule 12).
 */

import { performance } from 'node:perf_hooks';
import { DATASETS } from '../../src/engine/datasets.ts';
import type { DatasetId } from '../../src/engine/datasets.ts';
import { runQuery } from '../../src/engine/runQuery.ts';
import { finalPlan } from '../../src/engine/explain.ts';
import { runSchedule } from '../../src/engine/schedule.ts';
import type { ScheduleStep } from '../../src/engine/schedule.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../../src/engine/types.ts';
import type { PlanNode, RunResult } from '../../src/engine/types.ts';
import { DATASET_CATALOGUE } from '../../src/ui/datasetCatalogue.ts';

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
function time(f: () => void, runs: number): number {
  for (let i = 0; i < 3; i++) f();
  const ms: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    f();
    ms.push(performance.now() - t);
  }
  return median(ms);
}
const depthOf = (n: PlanNode | null): number => (n ? 1 + Math.max(0, ...(n.children ?? []).map(depthOf)) : 0);

// ------------------------------------------------------------------------------------------- 1. the presets

interface Measured {
  label: string;
  ms: number;
  events: number;
  nexts: number;
  pages: number;
  depth: number;
}

function measure(id: DatasetId, label: string, sql: string): Measured | null {
  const once = (): RunResult => runQuery(sql, DATASETS[id].make(), DEFAULT_ENGINE_OPTIONS);
  const r = once();
  if (r.error) return null;
  const executes = r.events.filter((e) => e.stage === 'execute');
  return {
    label: `${id}: ${label}`,
    ms: time(() => void once(), 15),
    events: r.events.length,
    nexts: executes.reduce((n, e) => n + (e.stage === 'execute' ? e.rowsProduced + 1 : 0), 0),
    pages: r.events.filter((e) => e.stage === 'buffer').length,
    depth: depthOf(finalPlan(r.events)),
  };
}

const presets: Measured[] = [];
for (const [id, entry] of Object.entries(DATASET_CATALOGUE) as [DatasetId, (typeof DATASET_CATALOGUE)[DatasetId]][]) {
  for (const p of entry.presets) {
    const m = measure(id, p.label, p.sql);
    if (m) presets.push(m);
  }
}
presets.sort((a, b) => b.ms - a.ms);

// ------------------------------------------------------------------------------------------- 2. the cost of a resume

const ROWS = 200_000;
const PAGE = DEFAULT_ENGINE_OPTIONS.rowsPerPage;
const PAUSE = Symbol('pause');
const data = Array.from({ length: ROWS }, (_, i) => ({ id: i, v: i % 97 }));

type Row = { id: number; v: number };
interface Op {
  next: () => Row | null;
}
/** Today's shape: a scan and `levels - 1` operators above it, each a closure that pulls its child. */
function closures(levels: number): number {
  let i = 0;
  let op: Op = { next: () => (i < ROWS ? data[i++] : null) };
  for (let l = 1; l < levels; l++) {
    const child = op;
    op = {
      next: () => {
        const r = child.next();
        return r && r.v >= 0 ? r : null;
      },
    };
  }
  let n = 0;
  while (op.next()) n++;
  return n;
}
/** (a): the same pipeline as generators; with `pauses`, the scan yields a pause at every page and each level passes it up. */
function generators(levels: number, pauses: boolean): number {
  function* scan(): Generator<Row | typeof PAUSE> {
    for (let i = 0; i < ROWS; i++) {
      if (pauses && i % PAGE === 0) yield PAUSE;
      yield data[i];
    }
  }
  function* level(child: Generator<Row | typeof PAUSE>): Generator<Row | typeof PAUSE> {
    for (const r of child) {
      if (r === PAUSE) {
        yield PAUSE;
        continue;
      }
      if (r.v >= 0) yield r;
    }
  }
  let g = scan();
  for (let l = 1; l < levels; l++) g = level(g);
  let n = 0;
  for (const r of g) if (r !== PAUSE) n++;
  return n;
}

const perRowLevel: { levels: number; closure: number; generator: number; paused: number }[] = [];
for (const levels of [1, 2, 4, 6]) {
  const ns = (ms: number) => (ms * 1e6) / (ROWS * levels);
  perRowLevel.push({
    levels,
    closure: ns(time(() => void closures(levels), 9)),
    generator: ns(time(() => void generators(levels, false), 9)),
    paused: ns(time(() => void generators(levels, true), 9)),
  });
}
// The figures for the deepest pipeline: a generator resume over a closure call, and a pause's cost per level it climbs.
const deep = perRowLevel.at(-1)!;
const resumeOver = deep.generator - deep.closure; // ns per row per level
const pauseCost = (deep.paused - deep.generator) * PAGE; // ns per pause per level

// ------------------------------------------------------------------------------------------- 3. (a), projected

const projected = presets.slice(0, 12).map((m) => {
  const extraMs = (m.nexts * resumeOver + m.pages * m.depth * pauseCost) / 1e6;
  return { ...m, extraMs, pct: (100 * extraMs) / m.ms };
});

// ------------------------------------------------------------------------------------------- 4. (b), measured

/** A two-session script of `rounds` × 6 steps on `shop`: both update one customer's orders, so B waits on A each round. */
function script(rounds: number): ScheduleStep[] {
  const steps: ScheduleStep[] = [];
  for (let r = 0; r < rounds; r++) {
    const c = (r % 11) + 1;
    steps.push(
      { session: 'A', sql: 'BEGIN' },
      { session: 'A', sql: `UPDATE orders SET qty = qty + 1 WHERE customerId = ${c}` },
      { session: 'B', sql: 'BEGIN' },
      { session: 'B', sql: `UPDATE orders SET qty = 0 WHERE customerId = ${c}` },
      { session: 'A', sql: 'COMMIT' },
      { session: 'B', sql: 'COMMIT' },
    );
  }
  return steps;
}
const statementLevel = [1, 4, 8].map((rounds) => {
  const steps = script(rounds);
  const scheduled = time(() => void runSchedule(steps, DATASETS.shop.make(), DEFAULT_ENGINE_OPTIONS, { granularity: 'row' }), 9);
  const plain = time(() => {
    let db = DATASETS.shop.make();
    for (const s of steps) {
      if (/^(BEGIN|COMMIT)$/.test(s.sql)) continue;
      const r = runQuery(s.sql, db, DEFAULT_ENGINE_OPTIONS);
      if (r.write) db = { ...db, tables: { ...db.tables, [r.write.table]: { ...db.tables[r.write.table], rows: r.write.rows } } };
    }
  }, 9);
  const waits = runSchedule(steps, DATASETS.shop.make(), DEFAULT_ENGINE_OPTIONS, { granularity: 'row' }).steps.filter((s) => s.phase === 'blocked').length;
  return { steps: steps.length, scheduled, plain, waits };
});

// ------------------------------------------------------------------------------------------- report

const f = (n: number, d = 2) => n.toFixed(d);
console.log(`node ${process.version}, ${presets.length} presets that run\n`);
console.log('1. The slowest presets, as the Playground runs them');
console.log('   ms      events  next() pages depth  preset');
for (const m of presets.slice(0, 12)) {
  console.log(`   ${f(m.ms).padStart(6)}  ${String(m.events).padStart(6)}  ${String(m.nexts).padStart(6)} ${String(m.pages).padStart(5)} ${String(m.depth).padStart(5)}  ${m.label}`);
}
console.log('\n2. ns per row per operator level');
for (const r of perRowLevel) console.log(`   ${r.levels} level(s): closure ${f(r.closure)}, generator ${f(r.generator)}, generator pausing every page ${f(r.paused)}`);
console.log(`   → a resume costs ${f(resumeOver)} ns over a call; a pause ${f(pauseCost)} ns per level it climbs`);
console.log('\n3. (a) generators, projected onto those presets');
for (const p of projected) console.log(`   +${f(p.extraMs, 3)} ms (${f(p.pct, 1)}%)  ${p.label}`);
console.log('\n4. (b) statement-level waits: runSchedule with row locks vs the same statements through runQuery');
for (const s of statementLevel) console.log(`   ${String(s.steps).padStart(3)} steps: ${f(s.scheduled)} ms vs ${f(s.plain)} ms (${f(s.scheduled / s.plain, 1)}×), ${s.waits} waits`);
