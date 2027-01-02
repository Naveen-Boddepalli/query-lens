// @vitest-environment node
/**
 * The oracle must not be vacuous. A differential test that never reaches the
 * code under test passes forever and proves nothing, so this suite samples the
 * generators and *fails the build* if the statements they produce stop
 * exercising what the oracle exists to check: every optimizer rule, every
 * physical join and aggregate strategy, non-empty answers, NULLs, empty tables,
 * and writes that change rows.
 *
 * (Mutation-checked when it was written: an injected `<` → `<=`, a SUM that
 * drops a value, a hash join that indexes NULL keys and a sort-merge join that
 * skips equal keys are each caught by the suites in this directory.)
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { OPTIMIZER_RULES } from '../src/engine/planner/index.ts';
import { runQuery } from '../src/engine/runQuery.ts';
import type { EngineOptions, Row } from '../src/engine/types.ts';
import { optionsArb, sessionArb } from './generate.ts';
import { toDatabase } from './harness.ts';
import { applyWrite } from './harness.ts';
import { SCALAR_FUNCTIONS } from '../src/engine/functions.ts';
import { isWrite, orderKeysOf, renderQuery, renderRef, walkArith, walkPred } from './model.ts';
import type { Arith, ReadQuery, TableSpec } from './model.ts';

// 3,000 until the generators drew CASE and functions as well (plan.md §30 E5), which left less room for the rarest shapes.
const N = 4000;
/** Its own seed, not `ORACLE_SEED`: this test asks whether the *generators* still reach everything, which must not vary with the seed a long run happens to pick. */
const COVERAGE_SEED = 20260925;

describe('the generators reach what the oracle is meant to check', () => {
  const sessions = fc.sample(fc.tuple(sessionArb('any'), optionsArb), { seed: COVERAGE_SEED, numRuns: N });

  const stats = {
    reads: 0,
    readsWithRows: 0,
    writes: 0,
    writesChangingRows: 0,
    emptyTables: 0,
    kinds: new Map<string, number>(),
    rules: new Map<string, number>(),
    joins: new Map<string, number>(),
    aggregates: new Map<string, number>(),
    nullsSeen: 0,
    distincts: new Map<string, number>(),
    preds: new Map<string, number>(),
    /** Statements that ran a function, `||` or a CASE (plan.md §30 E5), by which. */
    values: new Map<string, number>(),
    /** An equality answered from an index that returned two or more rows — only a non-unique index can. */
    repeatedIndexReads: 0,
    repeatedIndexWrites: 0,
    /** An UPDATE that sets an indexed column, so the write moves an index entry. */
    reindexingUpdates: 0,
    /** JOINs that really probed an inner index (an `IndexProbe` in the plan), and ones that asked to but had no index and fell back. */
    indexJoins: 0,
    indexJoinFallbacks: 0,
    /** Index joins where one outer row's probe found two or more inner entries. */
    indexJoinsWithRepeats: 0,
    /** Composite indexes (plan.md §25.4 B3b): entered by a leftmost prefix, covering a query, refused for lack of one, written through, probed by a join. */
    compositeScans: 0,
    compositeCovering: 0,
    compositeRefused: 0,
    compositeWrites: 0,
    compositeProbes: 0,
    /** An equality prefix plus a range on the next column, walking the run — and writes that find their rows by a range scan. */
    prefixRanges: 0,
    rangeWrites: 0,
    /** Writes that consulted a UNIQUE index (and found the key free). */
    uniqueChecks: 0,
    /** Joins with a LEFT step, and chains of two steps, that returned rows (plan.md §25.4 C3 slices a and b). */
    leftJoins: 0,
    chains: 0,
    /** Statements with an `IN (subquery)` whose subquery found nothing — where `NULL NOT IN (∅)` is TRUE. */
    emptySubqueries: 0,
    /** Aggregate queries with an ORDER BY that returned two or more groups, by aggregate strategy (plan.md §26 F1a). */
    orderedGroups: new Map<string, number>(),
    /** Join queries with an ORDER BY that returned two or more rows, by join algorithm, and ones with a LEFT step (F1b). */
    orderedJoins: new Map<string, number>(),
    orderedLeftJoins: 0,
    /** Aggregate queries over a join that returned rows, by aggregate strategy, and ones grouping a LEFT JOIN (F1c). */
    joinAggregates: new Map<string, number>(),
    leftJoinGroups: 0,
    /**
     * Reads with a `[NOT] EXISTS` (plan.md §27.5 S1): how many, how many returned rows, and of those, the correlated
     * semi- and anti-joins by join algorithm, ones with a residual, and the uncorrelated ones run once.
     */
    existsReads: 0,
    existsWithRows: 0,
    semiJoins: new Map<string, number>(),
    antiJoins: new Map<string, number>(),
    existsResiduals: 0,
    existsOnce: 0,
    /** Reads with a correlated `[NOT] IN` (plan.md §29.5 V1) that returned rows: `in` / `not-in`, and IN's keyless ones. */
    correlatedIns: new Map<string, number>(),
    /** Compound reads (plan.md §27.5 S3) that returned rows: by operator (UNION's by distinct strategy), self-compounds, ordered ones. */
    compounds: new Map<string, number>(),
    /** Join and grouped-join reads with a RIGHT, FULL or CROSS step (plan.md §27.5 S4) that returned rows; cross ones by form. */
    newJoins: new Map<string, number>(),
    /** The same reads with more than an equality in ON (plan.md §30 E4), by join type. */
    onMore: new Map<string, number>(),
    selfCompounds: 0,
    orderedCompounds: 0,
    /** Reads whose second ORDER BY key decided something: without it, the rows come back in another order. */
    laterKeys: new Map<string, number>(),
    /** Reads sorted by a name the SELECT list gives: any, and ones where a stored column has that name too. */
    namedKeys: new Map<string, number>(),
    manyRows: 0,
    /**
     * Aggregate reads with a DISTINCT aggregate in the SELECT list or ORDER BY that returned rows (plan.md §27.5 S5), by
     * strategy and whether they group — and ones whose DISTINCT aggregates read two columns, which one sort cannot order.
     */
    distinctAggregates: new Map<string, number>(),
    /**
     * Reads with a scalar subquery that returned rows (plan.md §27.5 S6), by what the subquery picks — an aggregate or a
     * sorted column — and ones whose subquery found no row, so the outer comparison met a NULL (or COUNT's 0).
     */
    scalars: new Map<string, number>(),
    /** Reads that name a table twice through an alias and returned rows (plan.md §27.5 S7): self-joins, and EXISTS. */
    aliases: new Map<string, number>(),
  };
  const countLaterKey = (q: ReadQuery, tables: readonly TableSpec[], options: EngineOptions, rows: readonly Row[]): void => {
    if (!('order' in q) || !q.order?.then || q.limit !== undefined) return;
    const { then: _then, ...first } = q.order;
    const alone = runQuery(renderQuery({ ...q, order: first } as ReadQuery), toDatabase(tables), options);
    if (JSON.stringify(alone.rows) !== JSON.stringify(rows)) stats.laterKeys.set(q.kind, (stats.laterKeys.get(q.kind) ?? 0) + 1);
  };
  // Compounds are rare in the mixed sessions on purpose; their coverage is sampled from their own generator.
  for (const [{ tables: initial, steps }, options] of fc.sample(fc.tuple(sessionArb('compound'), optionsArb), { seed: COVERAGE_SEED, numRuns: N / 3 })) {
    let tables: TableSpec[] = [...initial];
    for (const q of steps) {
      const result = runQuery(renderQuery(q), toDatabase(tables), options);
      if (isWrite(q)) {
        if (!result.error) tables = applyWrite(tables, q, result);
        continue;
      }
      if (q.kind !== 'compound' || result.error || result.rows.length === 0) continue;
      for (const step of q.ops) {
        const key = step.op === 'union' ? `union${step.all ? '-all' : `:${options.aggregateStrategy ?? 'hash'}`}` : step.op;
        stats.compounds.set(key, (stats.compounds.get(key) ?? 0) + 1);
      }
      if (new Set(q.members.map((m) => m.table)).size < q.members.length) stats.selfCompounds += 1;
      if (q.order && result.rows.length > 1) stats.orderedCompounds += 1;
      countLaterKey(q, tables, options, result.rows);
    }
  }

  for (const [{ tables: initial, steps }, options] of sessions) {
    let tables: TableSpec[] = [...initial];
    if (tables[0].rows.length === 0) stats.emptyTables += 1;
    if (tables[0].rows.some((r) => Object.values(r).includes(null))) stats.nullsSeen += 1;

    for (const q of steps) {
      stats.kinds.set(q.kind, (stats.kinds.get(q.kind) ?? 0) + 1);
      if ('distinct' in q && q.distinct) {
        const key = `${q.kind}:${options.aggregateStrategy ?? 'hash'}`;
        stats.distincts.set(key, (stats.distincts.get(key) ?? 0) + 1);
      }
      if ('where' in q) {
        for (const w of [...q.where, ...(q.kind === 'aggregate' && q.having ? [q.having] : [])]) {
          walkPred(w, (p) => {
            const key = p.k === 'between' && p.neg ? 'not-between' : p.k === 'in' && p.neg ? 'not-in' : p.k === 'insub' && p.neg ? 'not-insub' : p.k === 'like' && p.neg ? 'not-like' : p.k === 'isnull' && p.neg ? 'is-not-null' : p.k === 'cmp' && p.op === '<>' ? '<>' : p.k;
            stats.preds.set(key, (stats.preds.get(key) ?? 0) + 1);
          });
        }
      }
      const result = runQuery(renderQuery(q), toDatabase(tables), options);
      if (result.error) continue;
      const used = new Set<string>();
      const note = (a: Arith): void => walkArith(a, (x) => { if (x.k === 'call') used.add(x.fn); else if (x.k === 'case') used.add(x.op ? 'case' : 'simple case'); });
      if ('where' in q) for (const w of q.where) walkPred(w, (p) => { if (p.k === 'acmp' || p.k === 'ccmp') note(p.e); });
      if ('computed' in q) for (const item of q.computed ?? []) note(item.e);
      if (q.kind === 'update') for (const a of q.set) if (a.expr) note(a.expr);
      for (const name of used) stats.values.set(name, (stats.values.get(name) ?? 0) + 1);
      for (const e of result.events) {
        if (e.stage === 'optimize') stats.rules.set(e.rule, (stats.rules.get(e.rule) ?? 0) + 1);
      }
      const repeated = result.events.some(
        (e) => e.stage === 'execute' && (e.op === 'IndexScan' || e.op === 'IndexOnlyScan') && e.rowsProduced >= 2,
      );
      if (repeated) stats[isWrite(q) ? 'repeatedIndexWrites' : 'repeatedIndexReads'] += 1;
      if (q.kind === 'update' && q.set.some((a) => tables[0].indexed.includes(a.col))) stats.reindexingUpdates += 1;
      if (q.kind === 'join' && options.joinStrategy === 'index-nested-loop') {
        const probed = result.events.some((e) => e.stage === 'plan' && JSON.stringify(e.planTree).includes('"op":"IndexProbe"'));
        if (probed) {
          stats.indexJoins += result.rows.length > 0 ? 1 : 0;
          if (result.events.some((e) => / of [2-9]\d* its probe found/.test(e.label))) stats.indexJoinsWithRepeats += 1;
        } else stats.indexJoinFallbacks += 1;
      }
      const planned = result.events.map((e) => (e.stage === 'optimize' ? JSON.stringify(e.after) : e.stage === 'plan' ? JSON.stringify(e.planTree) : '')).join('\n');
      if (planned.includes('"op":"IndexScan","label":"IndexScan t.(') || planned.includes('"op":"IndexScan","label":"IndexScan u.(')) stats[isWrite(q) ? 'compositeWrites' : 'compositeScans'] += 1;
      if (planned.includes('"op":"IndexOnlyScan","label":"IndexOnlyScan t.(')) stats.compositeCovering += 1;
      if (/"op":"IndexRangeScan","label":"IndexRangeScan [tu]\.\([^"]*\)","detail":"range: [a-z_]+ = /.test(planned)) stats.prefixRanges += 1;
      if (isWrite(q) && planned.includes('"op":"IndexRangeScan"')) stats.rangeWrites += 1;
      if (isWrite(q) && result.events.some((e) => e.label.includes('so the key is free'))) stats.uniqueChecks += 1;
      if (result.events.some((e) => e.label.includes('finding no values at all'))) stats.emptySubqueries += 1;
      if ((q.kind === 'join' || (q.kind === 'aggregate' && q.joins)) && result.rows.length > 0) {
        for (const j of q.joins ?? []) {
          if (j.more) stats.onMore.set(j.type, (stats.onMore.get(j.type) ?? 0) + 1);
          if (j.type === 'right' || j.type === 'full') stats.newJoins.set(j.type, (stats.newJoins.get(j.type) ?? 0) + 1);
          if (j.type === 'cross') {
            const key = `cross${j.comma ? ':comma' : ''}${j.keyInWhere ? ':keyed' : ''}`;
            stats.newJoins.set(key, (stats.newJoins.get(key) ?? 0) + 1);
          }
        }
      }
      if (q.kind === 'join' && result.rows.length > 0) {
        if (q.joins.some((j) => j.type === 'left')) stats.leftJoins += 1;
        if (q.joins.length > 1) stats.chains += 1;
      }
      if (planned.includes('"op":"IndexProbe","label":"IndexProbe u.(')) stats.compositeProbes += 1;
      if (result.events.some((e) => e.label.includes('cannot help: the predicate constrains'))) stats.compositeRefused += 1;
      if (isWrite(q)) {
        stats.writes += 1;
        if (q.kind === 'insert' && q.more && (result.write?.rows.length ?? 0) > 1) stats.manyRows += 1;
        if ((result.write?.kind === 'insert' && result.write.insertedCount > 0) ||
            (result.write?.kind === 'delete' && result.write.deletedCount > 0) ||
            (result.write?.kind === 'update' && result.write.updatedCount > 0)) stats.writesChangingRows += 1;
        tables = applyWrite(tables, q, result);
      } else {
        stats.reads += 1;
        if (!result.error) countLaterKey(q, tables, options, result.rows);
        const names = q.kind === 'aggregate' ? (q.aggNames ?? []) : q.kind === 'select' || q.kind === 'join' ? (q.computed ?? []).map((c) => c.alias) : [];
        const byName = result.rows.length > 1 ? orderKeysOf(q).find((k) => names.includes(k.key)) : undefined;
        if (byName) {
          const stored = tables.some((t) => t.columns.some((c) => c.name === byName.key));
          for (const key of [q.kind, ...(stored ? [`${q.kind}:stored`] : [])]) stats.namedKeys.set(key, (stats.namedKeys.get(key) ?? 0) + 1);
        }
        if (result.rows.length > 0) stats.readsWithRows += 1;
        const exists = q.kind === 'compound' ? [] : q.where.flatMap((p) => (p.k === 'exists' ? [p] : []));
        if (exists.length > 0) {
          stats.existsReads += 1;
          if (result.rows.length > 0) {
            stats.existsWithRows += 1;
            const algorithm = options.joinStrategy ?? 'cost';
            for (const p of exists) {
              if (!p.sub.key) stats.existsOnce += 1;
              else {
                const into = p.neg ? stats.antiJoins : stats.semiJoins;
                into.set(algorithm, (into.get(algorithm) ?? 0) + 1);
                if (p.sub.where.some((w) => w.k === 'colcmp' && w.a.table !== w.b.table)) stats.existsResiduals += 1;
              }
            }
          }
        }
        if (q.kind !== 'compound' && result.rows.length > 0) {
          for (const p of q.where) {
            if (p.k !== 'insub' || !(p.sub.key || p.sub.correlated)) continue;
            const key = p.neg ? 'not-in' : p.sub.key ? 'in' : 'in:keyless';
            stats.correlatedIns.set(key, (stats.correlatedIns.get(key) ?? 0) + 1);
          }
        }
        if (q.kind === 'join') stats.joins.set(options.joinStrategy ?? 'nested-loop', (stats.joins.get(options.joinStrategy ?? 'nested-loop') ?? 0) + (result.rows.length > 0 ? 1 : 0));
        if (q.kind === 'aggregate' && q.joins && result.rows.length > 0) {
          const strategy = options.aggregateStrategy ?? 'hash';
          stats.joinAggregates.set(strategy, (stats.joinAggregates.get(strategy) ?? 0) + 1);
          if (q.group.length > 0 && q.joins.some((j) => j.type === 'left')) stats.leftJoinGroups += 1;
        }
        if (q.kind === 'join' && q.order && result.rows.length > 1) {
          const algorithm = options.joinStrategy ?? 'cost';
          stats.orderedJoins.set(algorithm, (stats.orderedJoins.get(algorithm) ?? 0) + 1);
          if (q.joins.some((j) => j.type === 'left')) stats.orderedLeftJoins += 1;
        }
        if (q.kind === 'aggregate' && q.order && result.rows.length > 1) {
          const key = `${options.aggregateStrategy ?? 'hash'}:${q.order.by.k}`;
          stats.orderedGroups.set(key, (stats.orderedGroups.get(key) ?? 0) + 1);
        }
        if (q.kind === 'aggregate' && q.group.length > 0) stats.aggregates.set(options.aggregateStrategy ?? 'hash', (stats.aggregates.get(options.aggregateStrategy ?? 'hash') ?? 0) + (result.rows.length > 0 ? 1 : 0));
        if (result.rows.length > 0) {
          const steps = q.kind === 'join' || q.kind === 'aggregate' ? (q.joins ?? []) : [];
          const keys = [
            ...(steps.some((j) => j.source) ? [q.kind === 'aggregate' ? 'self-join:grouped' : 'self-join'] : []),
            ...('where' in q ? q.where.flatMap((w) => (w.k === 'exists' && w.sub.source ? [w.neg ? 'self-not-exists' : 'self-exists'] : w.k === 'insub' && w.sub.source ? [w.neg ? 'self-not-in' : 'self-in'] : [])) : []),
          ];
          for (const key of keys) stats.aliases.set(key, (stats.aliases.get(key) ?? 0) + 1);
        }
        if ('where' in q && result.rows.length > 0) {
          for (const w of [...q.where, ...(q.kind === 'aggregate' && q.having ? [q.having] : [])]) {
            walkPred(w, (p) => {
              if (p.k !== 'scmp') return;
              const empty = p.sub.where.some((c) => c.k === 'cmp' && c.ref.name === 'id' && c.op === '<' && c.lit === 0);
              for (const key of [p.sub.pick.k, ...(empty ? ['empty'] : []), ...(q.kind === 'aggregate' && q.having === w ? ['having'] : [])]) {
                stats.scalars.set(key, (stats.scalars.get(key) ?? 0) + 1);
              }
            });
          }
        }
        if (q.kind === 'aggregate' && result.rows.length > 0) {
          const read = [...q.aggs, ...(q.order?.by.k === 'agg' ? [q.order.by.agg] : [])];
          const columns = new Set(read.flatMap((a) => (a.distinct && a.arg !== '*' ? [renderRef(a.arg)] : [])));
          if (columns.size > 0) {
            const key = `${options.aggregateStrategy ?? 'hash'}:${q.group.length > 0 ? 'grouped' : 'whole'}`;
            stats.distinctAggregates.set(key, (stats.distinctAggregates.get(key) ?? 0) + 1);
            if (columns.size > 1) stats.distinctAggregates.set('two-columns', (stats.distinctAggregates.get('two-columns') ?? 0) + 1);
          }
        }
      }
    }
  }

  it('produces every kind of statement', () => {
    for (const kind of ['select', 'aggregate', 'join', 'insert', 'update', 'delete']) {
      expect(stats.kinds.get(kind) ?? 0, kind).toBeGreaterThan(N / 40);
    }
  });

  it('gives several rows to one INSERT', () => {
    // Measured with the fixed seed above: 705. `unique.test.ts` has the ones a UNIQUE index refuses.
    expect(stats.manyRows).toBeGreaterThan(350);
  });

  it('fires every optimizer rule', () => {
    // A bushy plan wins over four tables and these generators join at most three, so `bushy-join` (plan.md §28.5 I4)
    // has a suite of its own, `bushy.test.ts`, with floors of its own.
    for (const rule of OPTIMIZER_RULES.filter((r) => r !== 'bushy-join')) {
      expect(stats.rules.get(rule) ?? 0, `rule ${rule} fired too rarely`).toBeGreaterThan(5);
    }
  });

  it('generates every predicate form, including the negated ones and the NULL-in-list trap', () => {
    for (const form of ['cmp', 'colcmp', 'litcmp', 'between', 'not-between', 'isnull', 'is-not-null', 'in', 'not-in', 'insub', 'not-insub', 'pnull', 'like', 'not-like', 'not', 'and', 'or', '<>', 'acmp', 'ccmp', 'hagg', 'scmp']) {
      expect(stats.preds.get(form) ?? 0, `predicate form ${form}`).toBeGreaterThan(N / 30);
    }
  });

  it('generates CASE, ||, and every function (plan.md §30 E5)', () => {
    for (const name of ['case', 'simple case', '||', ...Object.keys(SCALAR_FUNCTIONS).filter((fn) => fn !== 'SUBSTRING')]) {
      expect(stats.values.get(name) ?? 0, name).toBeGreaterThan(20);
    }
  });

  it('generates DISTINCT for every kind of read, under both strategies', () => {
    for (const key of ['select:hash', 'select:sort', 'aggregate:hash', 'aggregate:sort', 'join:hash', 'join:sort']) {
      expect(stats.distincts.get(key) ?? 0, `DISTINCT ${key}`).toBeGreaterThan(5);
    }
  });

  it('gets non-empty answers a healthy share of the time, not just empty ones', () => {
    // An over-constrained WHERE returns nothing, and comparing two empty answers proves little.
    expect(stats.readsWithRows / stats.reads).toBeGreaterThan(0.35);
    expect(stats.readsWithRows).toBeGreaterThan(N / 3);
  });

  it('runs every join algorithm and both aggregate strategies to a non-empty result', () => {
    for (const algorithm of ['nested-loop', 'hash', 'sort-merge', 'index-nested-loop']) expect(stats.joins.get(algorithm) ?? 0, algorithm).toBeGreaterThan(20);
    for (const strategy of ['hash', 'sort']) expect(stats.aggregates.get(strategy) ?? 0, strategy).toBeGreaterThan(20);
  });

  it('indexes columns that repeat, looks them up, and writes through them (plan.md §25.4 B3)', () => {
    // Lower than repeatedIndexWrites' own threshold (plan.md §25.4 C5): the honest cost gate now declines a
    // non-unique equality lookup on the generator's typically small random tables more often than it accepts one,
    // so fewer generated reads reach a real repeated-entry index scan — measured at 7 with the fixed seed above,
    // still comfortably non-zero, which is what this suite exists to guarantee.
    expect(stats.repeatedIndexReads, 'equality lookups returning several rows from an index').toBeGreaterThan(5);
    expect(stats.repeatedIndexWrites, 'UPDATE/DELETE finding several rows through an index').toBeGreaterThan(5);
    expect(stats.reindexingUpdates, 'UPDATEs that move an index entry').toBeGreaterThan(30);
  });

  it('runs an index nested-loop join to a non-empty answer, repeats included, and exercises the fallback (plan.md §25.4 B4)', () => {
    // Lower than before `joinStrategy` gained a fifth, `undefined` value (plan.md §25.4 C5 slice 2, cost-chosen):
    // each explicit algorithm, this one included, is now requested by only a fifth of sessions instead of a
    // quarter — measured at 14 with the fixed seed above, still comfortably enough to prove the fallback works.
    expect(stats.indexJoins, 'index joins with rows').toBeGreaterThan(10);
    expect(stats.indexJoinsWithRepeats, 'index joins whose probe found several entries').toBeGreaterThan(2);
    expect(stats.indexJoinFallbacks, 'index joins with no index to probe').toBeGreaterThan(20);
  });

  it('enters composite indexes by a leftmost prefix, covers queries with them, and declines them without one (plan.md §25.4 B3b)', () => {
    // Lower than 30 since the generators gained a third table, `IN (subquery)` and `(P) IS NULL` (plan.md §25.4 C3,
    // 2026-10-15): the fixed seed now draws a different sample, and the new predicate forms dilute the plain ones the
    // composite lookups are built from — measured at 28.
    expect(stats.compositeScans, 'lookups through a composite index').toBeGreaterThan(20);
    // Measured at 5 since compound queries joined the mix (plan.md §27.5 S3, 2026-10-18): a covering scan needs a query
    // projecting only a composite index's columns with an equality on its leading one, which a sample of 3,000 meets rarely.
    expect(stats.compositeCovering, 'queries a composite index covers').toBeGreaterThan(3);
    expect(stats.compositeRefused, 'composite indexes refused for lack of a leading column').toBeGreaterThan(10);
    expect(stats.compositeWrites, 'writes finding rows through a composite index').toBeGreaterThan(10);
    expect(stats.compositeProbes, 'joins probing a composite index').toBeGreaterThan(3);
    expect(stats.prefixRanges, 'an equality prefix plus a range on the next column').toBeGreaterThan(10);
    expect(stats.rangeWrites, 'writes finding their rows by a range scan').toBeGreaterThan(10);
  });

  it('runs LEFT JOINs and two-step chains to a non-empty answer, and empty subqueries (plan.md §25.4 C3)', () => {
    // Measured at 99 since RIGHT, FULL and CROSS steps joined the mix (plan.md §27.5 S4, 2026-10-19).
    expect(stats.leftJoins, 'joins with a LEFT step that returned rows').toBeGreaterThan(80);
    // A second step joins a third, smaller table and must find partners in both, so fewer chains return rows than
    // single joins do — measured at 83 with the fixed seed above.
    expect(stats.chains, 'two-step join chains that returned rows').toBeGreaterThan(50);
    expect(stats.emptySubqueries, 'statements whose IN subquery found nothing').toBeGreaterThan(N / 30);
  });

  it('sorts groups by a grouped column and by an aggregate, under both aggregate strategies (plan.md §26 F1a)', () => {
    // Measured 21–33 with the fixed seed above, since grouped joins became a fourth kind of read (F1c) and thin the rest.
    for (const key of ['hash:col', 'hash:agg', 'sort:col', 'sort:agg']) {
      expect(stats.orderedGroups.get(key) ?? 0, `ordered groups ${key}`).toBeGreaterThan(12);
    }
  });

  it('has a second ORDER BY key that decides, in every kind of read that sorts', () => {
    // Measured 4 (select), 6 (aggregate), 11 (join) and 6 (compound) with the fixed seed above, unlimited reads only.
    for (const kind of ['select', 'aggregate', 'join', 'compound']) {
      expect(stats.laterKeys.get(kind) ?? 0, `reads of kind ${kind}`).toBeGreaterThan(2);
    }
  });

  it('sorts by names the SELECT list gives, stored columns’ names among them (plan.md §30 E2)', () => {
    // Measured with the fixed seed above: 20 selects (8 where a stored column has the name too), 5 joins (3), 19 aggregates (9).
    const floors = { select: 8, 'select:stored': 3, join: 2, aggregate: 9, 'aggregate:stored': 4 };
    for (const [key, floor] of Object.entries(floors)) expect(stats.namedKeys.get(key) ?? 0, `sorted by a given name, ${key}`).toBeGreaterThan(floor);
  });

  it('sorts joined rows under every join algorithm, LEFT joins included (plan.md §26 F1b)', () => {
    // Measured 11–20 per algorithm with the fixed seed above (each is requested by a fifth of sessions, and joins are
    // one read in four since grouped joins arrived, F1c).
    for (const algorithm of ['cost', 'nested-loop', 'hash', 'sort-merge', 'index-nested-loop']) {
      expect(stats.orderedJoins.get(algorithm) ?? 0, `ordered joins by ${algorithm}`).toBeGreaterThan(5);
    }
    expect(stats.orderedLeftJoins, 'ordered joins with a LEFT step').toBeGreaterThan(30);
  });

  it('aggregates over joins under both strategies, LEFT joins grouped too (plan.md §26 F1c)', () => {
    for (const strategy of ['hash', 'sort']) {
      expect(stats.joinAggregates.get(strategy) ?? 0, `join aggregates, ${strategy}`).toBeGreaterThan(50);
    }
    expect(stats.leftJoinGroups, 'GROUP BY over a LEFT JOIN, with rows').toBeGreaterThan(30);
  });

  it('runs EXISTS and NOT EXISTS as semi- and anti-joins under every join algorithm, and once when uncorrelated (plan.md §27.5 S1)', () => {
    // Measured with the fixed seed above: 161 of 517 EXISTS reads return rows; semi-joins with rows 5–11 per algorithm,
    // anti-joins 15–22 (a semi-join must find a partner past the outer WHERE, an anti-join only miss one); 29 with a
    // residual; 33 uncorrelated.
    expect(stats.existsWithRows / stats.existsReads, 'EXISTS reads that return rows').toBeGreaterThan(0.25);
    // Since S4 reshuffled the sample (2026-10-19): semi-joins with rows 1–15 per algorithm, 42 in all; anti-joins 10–21.
    // Since E4 put more in some ONs (2026-12-30): anti-joins 3–19 per algorithm, 64 in all.
    // Every algorithm's semi- and anti-join path also has a unit test of its own (`exists.test.ts`).
    for (const algorithm of ['cost', 'nested-loop', 'hash', 'sort-merge', 'index-nested-loop']) {
      expect(stats.semiJoins.get(algorithm) ?? 0, `semi-joins by ${algorithm}`).toBeGreaterThan(0);
      expect(stats.antiJoins.get(algorithm) ?? 0, `anti-joins by ${algorithm}`).toBeGreaterThan(0);
    }
    expect([...stats.semiJoins.values()].reduce((a, b) => a + b, 0), 'semi-joins with rows, in all').toBeGreaterThan(30);
    expect([...stats.antiJoins.values()].reduce((a, b) => a + b, 0), 'anti-joins with rows, in all').toBeGreaterThan(50);
    expect(stats.existsResiduals, 'semi- and anti-joins with a residual').toBeGreaterThan(15);
    expect(stats.existsOnce, 'uncorrelated EXISTS, run once').toBeGreaterThan(15);
  });

  it('runs a correlated IN and NOT IN to rows, and an IN correlated only past its own equality (plan.md §29.5 V1)', () => {
    // Measured with the fixed seed above (2026-12-07): 85 NOT IN, 9 IN with a key of its own besides IN's equality (two
    // equalities to meet, so rarely met), 15 IN correlated only through a residual. Each passes the differential (its
    // answer against SQLite's) and the NoREC reference, which asks SQL's own IN row by row.
    const floors = { 'not-in': 50, in: 5, 'in:keyless': 8 };
    for (const [key, floor] of Object.entries(floors)) expect(stats.correlatedIns.get(key) ?? 0, `correlated ${key}`).toBeGreaterThan(floor);
  });

  it('runs RIGHT, FULL and CROSS joins to rows, a cross join in both forms and with its key in WHERE (plan.md §27.5 S4)', () => {
    // Measured with the fixed seed above: RIGHT 62, FULL 72; cross joins 13–32 in each of their four forms.
    // With more than an equality in ON (plan.md §30 E4); `joinNames.test.ts` runs every type under every algorithm.
    const withMore = (type: string) => stats.onMore.get(type) ?? 0;
    for (const type of ['inner', 'left']) expect(withMore(type), `${type} joins with more in ON`).toBeGreaterThan(10);
    expect(withMore('right') + withMore('full'), 'RIGHT and FULL joins with more in ON').toBeGreaterThan(3);
    for (const key of ['right', 'full']) expect(stats.newJoins.get(key) ?? 0, `joins with ${key}`).toBeGreaterThan(30);
    for (const key of ['cross', 'cross:comma', 'cross:keyed', 'cross:comma:keyed']) {
      expect(stats.newJoins.get(key) ?? 0, `joins with ${key}`).toBeGreaterThan(5);
    }
  });

  it('reads a table twice under two names — joined to itself and in its own EXISTS — to rows (plan.md §27.5 S7)', () => {
    // Measured with the fixed seed above: 45 self-joins and 57 grouped ones, 32 same-table EXISTS and 50 NOT EXISTS.
    // Since V1 shares EXISTS's slot with a correlated IN (2026-12-07): 37 and 59; 32 and 25, and 29 same-table NOT IN.
    const floors = { 'self-join': 20, 'self-join:grouped': 25, 'self-exists': 15, 'self-not-exists': 18, 'self-not-in': 15 };
    for (const [key, floor] of Object.entries(floors)) expect(stats.aliases.get(key) ?? 0, `aliases, ${key}`).toBeGreaterThan(floor);
  });

  it('runs scalar subqueries to rows — aggregates and sorted columns, empty ones, and in HAVING (plan.md §27.5 S6)', () => {
    // Measured with the fixed seed above: 53 aggregates, 23 sorted columns, 14 in HAVING; 5 empty since the generators
    // draw names for the SELECT list too (§30 E2), which moved the sample.
    const floors = { agg: 25, top: 10, empty: 2, having: 6 };
    for (const [key, floor] of Object.entries(floors)) expect(stats.scalars.get(key) ?? 0, `scalar subqueries, ${key}`).toBeGreaterThan(floor);
  });

  it('runs DISTINCT aggregates to rows under both strategies, grouped and not, and over two columns (plan.md §27.5 S5)', () => {
    // Measured with the fixed seed above: 32–42 per strategy and shape, 27 reading two DISTINCT columns.
    for (const key of ['hash:grouped', 'hash:whole', 'sort:grouped', 'sort:whole']) {
      expect(stats.distinctAggregates.get(key) ?? 0, `DISTINCT aggregates, ${key}`).toBeGreaterThan(15);
    }
    expect(stats.distinctAggregates.get('two-columns') ?? 0, 'DISTINCT aggregates over two columns').toBeGreaterThan(12);
  });

  it('runs every set operator to rows, UNION under both distinct strategies, a table against itself, and ordered (plan.md §27.5 S3)', () => {
    // Measured with the fixed seed above, over 1,000 compound sessions: 81–170 per operator, 282 a table against itself,
    // 201 ordered with two or more rows.
    for (const key of ['union-all', 'union:hash', 'union:sort', 'intersect', 'except']) {
      expect(stats.compounds.get(key) ?? 0, `compounds with ${key}`).toBeGreaterThan(50);
    }
    expect(stats.selfCompounds, 'a table compounded with itself').toBeGreaterThan(100);
    expect(stats.orderedCompounds, 'an ordered compound').toBeGreaterThan(100);
  });

  it('writes through UNIQUE indexes without tripping them (plan.md §25.4 B3c)', () => {
    expect(stats.uniqueChecks, 'writes that checked a unique index').toBeGreaterThan(20);
  });

  it('includes empty tables, NULLs, and writes that really change rows', () => {
    expect(stats.emptyTables).toBeGreaterThan(N / 100);
    expect(stats.nullsSeen).toBeGreaterThan(N / 4);
    expect(stats.writesChangingRows / stats.writes).toBeGreaterThan(0.5);
  });
});

describe('the derived-table generator reaches both shapes, in every form (plan.md §28.5 Q3)', () => {
  const sessions = fc.sample(fc.tuple(sessionArb('derived'), optionsArb), { seed: COVERAGE_SEED, numRuns: 1000 });
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const [{ tables, steps }, options] of sessions) {
    let current: TableSpec[] = [...tables];
    for (const q of steps) {
      const result = runQuery(renderQuery(q), toDatabase(current), options);
      if (isWrite(q)) {
        current = applyWrite(current, q, result);
        continue;
      }
      if (q.kind !== 'derived' || result.error) continue;
      const how = result.events.some((e) => e.stage === 'parse' && e.label.startsWith('`d` is inlined')) ? 'inlined' : 'materialized';
      bump(`all:${how}`);
      if (result.rows.length === 0) continue;
      bump(`rows:${q.form}:${how}`);
      bump(`rows:${q.inner.shape}`);
      if (how === 'inlined' && result.events.some((e) => e.stage === 'execute' && e.op.startsWith('Index') && e.table === 'd')) bump('rows:inlined:index');
    }
  }

  it('inlines and materializes, each to rows, and an inlined query takes an index (plan.md §28.5 Q3)', () => {
    // Measured with the fixed seed above, over 1,000 sessions (2026-12-03): 414 inlined and 586 materialized; to rows,
    // 67 and 70 inlined as a subquery in FROM and a WITH query, 24 and 80 materialized by their shape, 96 written
    // MATERIALIZED; 56 DISTINCT and 99 grouped; 21 inlined queries answered from an index on the derived table's name.
    const floors = {
      'all:inlined': 300,
      'all:materialized': 400,
      'rows:subquery:inlined': 35,
      'rows:with:inlined': 35,
      'rows:subquery:materialized': 12,
      'rows:with:materialized': 40,
      'rows:materialized:materialized': 50,
      'rows:distinct': 25,
      'rows:grouped': 50,
      'rows:inlined:index': 10,
    };
    for (const [key, floor] of Object.entries(floors)) expect(counts.get(key) ?? 0, `derived tables, ${key}`).toBeGreaterThan(floor);
  });
});

describe('the correlated-subquery generator reaches both strategies, and a group that is missing (plan.md §28.5 Q4)', () => {
  const sessions = fc.sample(fc.tuple(sessionArb('correlated'), optionsArb), { seed: COVERAGE_SEED, numRuns: 1000 });
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const [{ tables, steps }, options] of sessions) {
    let current: TableSpec[] = [...tables];
    for (const q of steps) {
      const result = runQuery(renderQuery(q), toDatabase(current), options);
      if (isWrite(q)) {
        current = applyWrite(current, q, result);
        continue;
      }
      if (q.kind !== 'correlated' || result.error) continue;
      const ran = result.events.filter((e) => e.stage === 'execute');
      const how = ran.some((e) => e.op === 'GroupJoin') ? 'unnest' : ran.some((e) => e.op === 'Apply') ? 'apply' : 'neither';
      bump(`all:${how}`);
      if (ran.some((e) => e.op === 'GroupJoin' && e.label.includes('finds no group'))) bump('unnest:missing-group');
      if (q.sub.pick.k === 'agg' && q.sub.pick.agg.fn === 'COUNT' && result.rows.some((r) => r.sv === 0)) bump(`zero-count:${how}`);
      if (q.sub.source === q.table) bump('self');
      if (result.rows.length === 0) continue;
      bump(`rows:${q.place}`);
      bump(`rows:${q.sub.pick.k}`);
    }
  }

  it('runs as an apply and unnested, finds groups missing, and COUNTs zero (plan.md §28.5 Q4)', () => {
    // Measured with the fixed seed above, over 1,000 sessions (2026-12-04): 582 ran as an apply and 229 unnested (189
    // outer queries had no row to run either for); 202 unnested queries met an outer row with no group, and 126 and 61
    // returned a COUNT of 0; 336 read the outer table again. To rows: 379 in the SELECT list, 95 in WHERE, 93 both;
    // 494 aggregates and 73 columns.
    const floors = {
      'all:apply': 290,
      'all:unnest': 110,
      'unnest:missing-group': 100,
      'zero-count:apply': 60,
      'zero-count:unnest': 30,
      self: 160,
      'rows:select': 190,
      'rows:where': 45,
      'rows:both': 45,
      'rows:agg': 240,
      'rows:col': 35,
    };
    for (const [key, floor] of Object.entries(floors)) expect(counts.get(key) ?? 0, `correlated subqueries, ${key}`).toBeGreaterThan(floor);
  });
});
