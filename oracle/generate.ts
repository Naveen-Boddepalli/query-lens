/**
 * `fast-check` generators for the oracle (plan.md §25.4 A1): typed tables and
 * grammar-derived statements over them.
 *
 * The data is deliberately *small and collision-heavy* — few distinct values,
 * many NULLs, keys that overlap between two tables — because the bugs an
 * oracle finds live at the edges (ties, NULL keys, empty results, empty
 * tables), not in large random tables where every edge is diluted.
 */

import fc from 'fast-check';
import type { EngineOptions, IndexBuildOptions, JoinAlgorithm, ReplacementPolicyName, Row, SqlValue, SubqueryStrategy } from '../src/engine/types.ts';
import { CORRELATED, crossKeysOf, derivedColumns, renderAgg, renderRef } from './model.ts';
import type { AggItem, Arith, ArithOp, ColSpec, ColType, CorrelatedSub, DerivedInner, ExistsSub, ScalarSub, CompoundOrderSpec, GroupOrderSpec, JoinStep, MemberSelect, Op, OrderSpec, Pred, Query, ReadQuery, Ref, SubSelect, TableSpec, WriteQuery } from './model.ts';

/* -------------------------------------------------------------------------- */
/* Tables                                                                      */
/* -------------------------------------------------------------------------- */

/** ASCII only: SQLite's BINARY collation is byte order, JavaScript's `<` is UTF-16 code-unit order — the same on ASCII, different beyond it. */
const TEXT_POOL = ['', 'a', 'ab', 'abc', 'b', 'ba', 'c', "it's", 'Z', 'zz'] as const;

const nullable = <T>(arb: fc.Arbitrary<T>, freq = 5): fc.Arbitrary<T | null> => fc.option(arb, { nil: null, freq });

const T_COLUMNS: ColSpec[] = [
  { name: 'id', type: 'int' },
  { name: 'k', type: 'int' },
  { name: 'n', type: 'int' },
  { name: 's', type: 'text' },
  { name: 'r', type: 'real' },
];
const U_COLUMNS: ColSpec[] = [
  { name: 'id', type: 'int' },
  { name: 't_id', type: 'int' },
  { name: 'v', type: 'text' },
  { name: 'w', type: 'real' },
];
const W_COLUMNS: ColSpec[] = [
  { name: 'id', type: 'int' },
  { name: 'u_id', type: 'int' },
  { name: 'z', type: 'int' },
];

/** Quarter-steps from -2 to 4: exact in binary, so sums and products agree bit for bit in both engines. */
const quarter = fc.integer({ min: -8, max: 16 }).map((x) => x / 4);

const columnArray = <T>(arb: fc.Arbitrary<T>, n: number) => fc.array(arb, { minLength: n, maxLength: n });

/**
 * `t(id, k, n, s, r)` — `id` and `k` start out unique and `k` is sometimes NULL; `n`, `s` and `r` repeat freely.
 * Any of them may be indexed: an index over a column that repeats (plan.md §25.4 B3) is a case the oracle checks
 * like any other, since SQLite answers the same lookups from an index of its own.
 */
export const tableT: fc.Arbitrary<TableSpec> = fc.integer({ min: 0, max: 24 }).chain((count) =>
  fc
    .record({
      ids: fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: count, maxLength: count }),
      ks: fc.uniqueArray(fc.integer({ min: 0, max: 80 }), { minLength: count, maxLength: count }),
      kNull: columnArray(fc.integer({ min: 0, max: 4 }).map((x) => x === 0), count),
      ns: columnArray(nullable(fc.integer({ min: -5, max: 9 })), count),
      ss: columnArray(nullable(fc.constantFrom(...TEXT_POOL)), count),
      rs: columnArray(nullable(quarter), count),
      unique: fc.oneof({ weight: 3, arbitrary: fc.constant<string[]>([]) }, { weight: 2, arbitrary: fc.subarray(['id', 'k'], { minLength: 1 }) }),
      composite: fc.oneof(
        { weight: 5, arbitrary: fc.constant<string[][]>([]) },
        { weight: 6, arbitrary: fc.constantFrom<string[][]>([['n', 's']], [['s', 'n']], [['n', 'r']], [['r', 'n']], [['id', 'n']], [['k', 's']], [['s', 'r']]) },
        { weight: 2, arbitrary: fc.constantFrom<string[][]>([['n', 's', 'r']], [['s', 'n', 'r']], [['n', 's'], ['s', 'n']], [['n', 'r'], ['n', 's']]) },
      ),
      indexed: fc
        .oneof(
          { weight: 2, arbitrary: fc.subarray(['id', 'k']) },
          { weight: 1, arbitrary: fc.constant(['id']) },
          { weight: 1, arbitrary: fc.constant(['id', 'k']) },
          // A column that repeats: `n` (small ints, some NULL), `s` (a text pool), `r` (quarter-steps).
          { weight: 4, arbitrary: fc.subarray(['id', 'k', 'n', 's', 'r'], { minLength: 1 }) },
          { weight: 2, arbitrary: fc.constantFrom(['n'], ['s'], ['r'], ['n', 's']) },
        )
        .map((cols) => [...cols]),
    })
    .map(({ ids, ks, kNull, ns, ss, rs, indexed, composite, unique }): TableSpec => ({
      name: 't',
      columns: T_COLUMNS,
      rows: ids.map(
        (id, i): Row => ({ id, k: kNull[i] ? null : ks[i], n: ns[i]!, s: ss[i]!, r: rs[i]! }),
      ),
      indexed,
      ...(composite.length > 0 ? { composite } : {}),
      ...(unique.length > 0 ? { unique } : {}),
    })),
);

/**
 * `u(id, t_id, v, w)` — `t_id` is a non-unique foreign-key shape. Mostly it
 * points at ids `t` really holds (so a join finds partners), sometimes at ids
 * it does not, sometimes NULL (which never joins).
 */
export const tableU = (t: TableSpec): fc.Arbitrary<TableSpec> => {
  const held = t.rows.map((r) => r.id).filter((id): id is number => typeof id === 'number');
  const tId = fc.oneof(
    { weight: held.length > 0 ? 4 : 0, arbitrary: held.length > 0 ? fc.constantFrom(...held) : fc.constant(0) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 40 }) },
  );
  return fc.integer({ min: 0, max: 20 }).chain((count) =>
    fc
      .record({
        ids: fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: count, maxLength: count }),
        tIds: columnArray(nullable(tId, 8), count),
        vs: columnArray(nullable(fc.constantFrom(...TEXT_POOL)), count),
        ws: columnArray(nullable(quarter), count),
        // `t_id` is the foreign-key shape: it repeats, and is the column a join would want an index on.
        indexed: fc.subarray(['id', 't_id', 'v']),
        // A composite index that *leads with* the foreign key can be probed by a join (plan.md §25.4 B3b/B4).
        composite: fc.oneof(
          { weight: 3, arbitrary: fc.constant<string[][]>([]) },
          { weight: 2, arbitrary: fc.constantFrom<string[][]>([['t_id', 'v']], [['t_id', 'w']], [['v', 't_id']], [['t_id', 'v', 'w']]) },
        ),
      })
      .map(({ ids, tIds, vs, ws, indexed, composite }): TableSpec => ({
        name: 'u',
        columns: U_COLUMNS,
        rows: ids.map((id, i): Row => ({ id, t_id: tIds[i]!, v: vs[i]!, w: ws[i]! })),
        indexed,
        ...(composite.length > 0 ? { composite } : {}),
      })),
  );
};

/**
 * `w(id, u_id, z)` — the third link of a join chain (plan.md §25.4 C3 slice b): `u_id` points at `u` the way
 * `t_id` points at `t`, mostly at ids `u` holds, sometimes NULL; `z` is a small int that repeats.
 */
export const tableW = (u: TableSpec): fc.Arbitrary<TableSpec> => {
  const held = u.rows.map((r) => r.id).filter((id): id is number => typeof id === 'number');
  const uId = fc.oneof(
    { weight: held.length > 0 ? 4 : 0, arbitrary: held.length > 0 ? fc.constantFrom(...held) : fc.constant(0) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 40 }) },
  );
  return fc.integer({ min: 0, max: 14 }).chain((count) =>
    fc
      .record({
        ids: fc.uniqueArray(fc.integer({ min: 1, max: 40 }), { minLength: count, maxLength: count }),
        uIds: columnArray(nullable(uId, 8), count),
        zs: columnArray(nullable(fc.integer({ min: -3, max: 6 })), count),
        indexed: fc.subarray(['id', 'u_id', 'z']),
      })
      .map(({ ids, uIds, zs, indexed }): TableSpec => ({
        name: 'w',
        columns: W_COLUMNS,
        rows: ids.map((id, i): Row => ({ id, u_id: uIds[i]!, z: zs[i]! })),
        indexed,
      })),
  );
};

/* -------------------------------------------------------------------------- */
/* Predicates                                                                  */
/* -------------------------------------------------------------------------- */

const OPS: Op[] = ['=', '<>', '<', '>', '<=', '>='];
const opArb = fc.constantFrom(...OPS);

const numeric = (t: ColType): boolean => t === 'int' || t === 'real';
/** Two columns may be compared when both are numeric or both are text — mixed-type comparison is a ledger entry, not a generated case. */
const comparable = (a: Ref, b: Ref): boolean => numeric(a.type) === numeric(b.type);

/** The non-NULL values a column currently holds — literals drawn from these make `=` and ranges actually *hit* rows. */
export type Pool = (ref: Pick<Ref, 'name' | 'table'>) => readonly SqlValue[];

export function poolOf(tables: readonly TableSpec[]): Pool {
  return (ref) => {
    const table = ref.table ? tables.find((t) => t.name === ref.table) : tables[0];
    return table ? table.rows.map((r) => r[ref.name] ?? null).filter((v): v is Exclude<SqlValue, null> => v !== null) : [];
  };
}

function typedLiteral(type: ColType): fc.Arbitrary<SqlValue> {
  return type === 'text'
    ? fc.constantFrom(...TEXT_POOL)
    : type === 'real'
      ? quarter
      : fc.oneof({ weight: 3, arbitrary: fc.integer({ min: -3, max: 9 }) }, { weight: 2, arbitrary: fc.integer({ min: 0, max: 60 }) });
}

/** A literal for comparing against `ref`: usually a value the column holds, sometimes a random one, occasionally NULL. */
function literalFor(ref: Ref, pool: Pool): fc.Arbitrary<SqlValue> {
  const held = pool(ref);
  return fc.oneof(
    { weight: 5, arbitrary: typedLiteral(ref.type) },
    { weight: held.length > 0 ? 6 : 0, arbitrary: held.length > 0 ? fc.constantFrom(...held) : fc.constant(null) },
    { weight: 1, arbitrary: fc.constant(null) },
  );
}

/** A literal to *assign* (UPDATE … SET): no pool, only the type. */
const literalArb = (type: ColType): fc.Arbitrary<SqlValue> =>
  fc.oneof({ weight: 12, arbitrary: typedLiteral(type) }, { weight: 1, arbitrary: fc.constant(null) });

/**
 * An arithmetic tree over `refs`. With `divide` it is built from *integers only*
 * and may use `/` and `%`: that is where the two engines define the same thing
 * (whole-number division truncates toward zero; `x / 0` and `x % 0` are NULL).
 * Without it, reals may mix in but only `+ - *` are used — QueryLens's numbers
 * carry no int/real distinction, so `real / int` is a ledger entry
 * (`division-of-whole-reals`), not a generated case.
 */
export function arithArb(refs: readonly Ref[], { divide }: { divide: boolean }, depth = 2): fc.Arbitrary<Arith> {
  const usable = refs.filter((r) => (divide ? r.type === 'int' : numeric(r.type)));
  // Zero and negatives are where arithmetic differs between implementations (`x / 0`, `-7 % 3`), so they are over-drawn.
  const smallInt = fc.oneof({ weight: 1, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: -5, max: -1 }) }, { weight: 4, arbitrary: fc.integer({ min: 1, max: 9 }) });
  const leaf: fc.Arbitrary<Arith> = fc.oneof(
    ...(usable.length > 0
      ? [{ weight: 3, arbitrary: fc.constantFrom(...usable).map((ref): Arith => ({ k: 'col', ref })) }]
      : []),
    { weight: 2, arbitrary: smallInt.map((v): Arith => ({ k: 'lit', v })) },
    ...(divide ? [] : [{ weight: 1, arbitrary: quarter.map((v): Arith => ({ k: 'lit', v })) }]),
  );
  if (depth <= 0) return leaf;
  const sub = arithArb(refs, { divide }, depth - 1);
  const ops: ArithOp[] = divide ? ['+', '-', '*', '/', '%', '/', '%'] : ['+', '-', '*'];
  return fc.oneof(
    { weight: 3, arbitrary: leaf },
    { weight: 4, arbitrary: fc.tuple(fc.constantFrom(...ops), sub, sub).map(([op, a, b]): Arith => ({ k: 'bin', op, a, b })) },
    { weight: 1, arbitrary: sub.map((a): Arith => ({ k: 'neg', a })) },
    { weight: 1, arbitrary: caseArb(sub, sub) },
    {
      weight: 1,
      arbitrary: fc.oneof(
        sub.map((a): Arith => ({ k: 'call', fn: 'ABS', args: [a] })),
        // ROUND makes a REAL in SQLite, which `/` then tells from a whole number (`division-of-whole-reals`).
        ...(divide ? [] : [sub.map((a): Arith => ({ k: 'call', fn: 'ROUND', args: [a] }))]),
        fc.tuple(fc.constantFrom('COALESCE', 'NULLIF'), sub, sub).map(([fn, a, b]): Arith => ({ k: 'call', fn, args: [a, b] })),
        ...(refs.some((r) => r.type === 'text') ? [textArb(refs, 1).map((a): Arith => ({ k: 'call', fn: 'LENGTH', args: [a] }))] : []),
      ),
    },
  );
}

/** A `CASE` (plan.md §30 E5), searched or simple, comparing two of `tested` and giving one of `given`. */
const caseArb = (tested: fc.Arbitrary<Arith>, given: fc.Arbitrary<Arith>): fc.Arbitrary<Arith> =>
  fc
    .tuple(tested, fc.option(opArb, { nil: undefined, freq: 3 }), tested, given, fc.option(given, { nil: undefined, freq: 3 }))
    .map(([a, op, b, then, otherwise]): Arith => ({ k: 'case', a, ...(op ? { op } : {}), b, then, ...(otherwise ? { otherwise } : {}) }));

/** A text value over `refs` (plan.md §30 E5): the functions of text, `||` and CASE, over text columns and literals. */
export function textArb(refs: readonly Ref[], depth = 2): fc.Arbitrary<Arith> {
  const usable = refs.filter((r) => r.type === 'text');
  const ints = refs.filter((r) => r.type === 'int');
  const col = (from: readonly Ref[]) => fc.constantFrom(...from).map((ref): Arith => ({ k: 'col', ref }));
  const leaf: fc.Arbitrary<Arith> = fc.oneof(
    ...(usable.length > 0 ? [{ weight: 4, arbitrary: col(usable) }] : []),
    { weight: 1, arbitrary: fc.constantFrom<SqlValue>(...TEXT_POOL, null).map((v): Arith => ({ k: 'lit', v })) },
  );
  if (depth <= 0) return leaf;
  const sub = textArb(refs, depth - 1);
  const place = fc.integer({ min: -3, max: 4 }).map((v): Arith => ({ k: 'lit', v }));
  const call = (fn: string, ...args: fc.Arbitrary<Arith>[]) => fc.tuple(...args).map((given): Arith => ({ k: 'call', fn, args: given }));
  return fc.oneof(
    { weight: 2, arbitrary: leaf },
    { weight: 2, arbitrary: call('||', sub, ints.length > 0 ? fc.oneof(sub, col(ints)) : sub) },
    { weight: 1, arbitrary: call('UPPER', sub) },
    { weight: 1, arbitrary: call('LOWER', sub) },
    { weight: 1, arbitrary: call('TRIM', sub) },
    { weight: 1, arbitrary: fc.oneof(call('SUBSTR', sub, place), call('SUBSTR', sub, place, place)) },
    // Something to look for is always there: `REPLACE(x, '', NULL)` is a ledger entry.
    { weight: 1, arbitrary: call('REPLACE', sub, fc.constantFrom('a', 'b', 'ab').map((v): Arith => ({ k: 'lit', v })), sub) },
    { weight: 1, arbitrary: fc.oneof(call('COALESCE', sub, sub), call('NULLIF', sub, sub)) },
    { weight: 2, arbitrary: caseArb(sub, sub) },
  );
}

const computedArb = (refs: readonly Ref[]): fc.Arbitrary<{ e: Arith; alias: string }[]> =>
  fc
    .array(fc.oneof({ weight: 2, arbitrary: fc.boolean().chain((divide) => arithArb(refs, { divide })) }, { weight: 1, arbitrary: textArb(refs) }), { minLength: 0, maxLength: 2 })
    .map((es) => es.map((e, i) => ({ e, alias: `x${i}` })));

/** A table an `IN (subquery)` may read: its columns unqualified, and literals drawn from its own rows. */
export interface SubSource {
  table: string;
  /** The stored table, when `table` is an alias for it (plan.md §27.5 S7). */
  source?: string;
  refs: Ref[];
  pool: Pool;
}

/**
 * The names `t` goes by when a query reads it twice (plan.md §27.5 S7): joined to itself, and in its own `EXISTS`.
 * Distinct, so a self-join and a same-table EXISTS can share a query.
 */
export const SELF_JOIN = 'ts';
export const SELF_EXISTS = 'tx';

/** `pool`, reading an alias of `t` as `t` itself — the values its columns hold are `t`'s. */
export const aliasAwarePool = (pool: Pool, t: string): Pool => (ref) =>
  pool(ref.table === SELF_JOIN || ref.table === SELF_EXISTS ? { ...ref, table: t } : ref);

export function subSources(tables: readonly TableSpec[], pool: Pool): SubSource[] {
  return tables.map((t) => ({ table: t.name, refs: refsOf(t, false), pool: (ref) => pool({ name: ref.name, table: t.name }) }));
}

/**
 * `ref [NOT] IN (SELECT col FROM s [WHERE …])` over every outer column and every source column it can be compared
 * with. One subquery in four is made *empty* on purpose (`id < 0` — no row's id is negative), since an empty IN list
 * is where SQL's rule for a NULL operand turns around (`NULL NOT IN (∅)` is TRUE) and is otherwise rare.
 */
function subArb(outer: readonly Ref[], subs: readonly SubSource[]): fc.Arbitrary<Pred>[] {
  const candidates = outer.flatMap((ref) =>
    subs.flatMap((source) => source.refs.filter((c) => comparable(ref, c)).map((col) => ({ ref, source, col }))),
  );
  if (candidates.length === 0) return [];
  return [
    fc.tuple(fc.constantFrom(...candidates), fc.boolean()).chain(([{ ref, source, col }, neg]) => {
      const id = source.refs.find((r) => r.name === 'id')!;
      const where: fc.Arbitrary<Pred[]> = fc.oneof(
        { weight: 2, arbitrary: fc.constant<Pred[]>([]) },
        { weight: 4, arbitrary: fc.array(leafArb(source.refs, source.pool), { minLength: 1, maxLength: 2 }) },
        { weight: 2, arbitrary: fc.constant<Pred[]>([{ k: 'cmp', ref: id, op: '<', lit: 0 }]) },
      );
      return where.map((w): Pred => ({ k: 'insub', ref, neg, sub: { table: source.table, col: col.name, where: w } satisfies SubSelect }));
    }),
  ];
}

/**
 * `ref op (SELECT …)` (plan.md §27.5 S6) over every outer column and every source it can be compared with: an aggregate
 * of the source with no GROUP BY, or one of its columns sorted by itself and cut to one row (`ScalarSub`). COUNT
 * compares with any number; SUM and AVG only over whole numbers, so the two engines' float rounding never decides a
 * comparison; MIN, MAX and the sorted column with a column of their own type. One in four finds no row on purpose
 * (`id < 0`), where an aggregate is NULL — COUNT's 0 aside — and a sorted column is NULL too.
 */
function scalarArb(outer: readonly Ref[], subs: readonly SubSource[]): fc.Arbitrary<Pred>[] {
  const candidates = outer.flatMap((ref) =>
    subs.flatMap((source) => {
      const picks: ScalarSub['pick'][] = [];
      if (numeric(ref.type)) picks.push({ k: 'agg', agg: { fn: 'COUNT', arg: '*' } });
      for (const col of source.refs) {
        if (numeric(ref.type)) picks.push({ k: 'agg', agg: { fn: 'COUNT', arg: col, distinct: true } });
        if (numeric(ref.type) && col.type === 'int') {
          picks.push({ k: 'agg', agg: { fn: 'SUM', arg: col } }, { k: 'agg', agg: { fn: 'AVG', arg: col } });
        }
        if (comparable(ref, col)) {
          picks.push({ k: 'agg', agg: { fn: 'MIN', arg: col } }, { k: 'agg', agg: { fn: 'MAX', arg: col } });
          picks.push({ k: 'top', col: col.name, dir: 'asc' }, { k: 'top', col: col.name, dir: 'desc' });
        }
      }
      return picks.map((pick) => ({ ref, source, pick }));
    }),
  );
  if (candidates.length === 0) return [];
  return [
    fc.tuple(fc.constantFrom(...candidates), opArb).chain(([{ ref, source, pick }, op]) => {
      const id = source.refs.find((r) => r.name === 'id')!;
      const where: fc.Arbitrary<Pred[]> = fc.oneof(
        { weight: 3, arbitrary: fc.constant<Pred[]>([]) },
        { weight: 3, arbitrary: fc.array(leafArb(source.refs, source.pool), { minLength: 1, maxLength: 2 }) },
        { weight: 2, arbitrary: fc.constant<Pred[]>([{ k: 'cmp', ref: id, op: '<', lit: 0 }]) },
      );
      return where.map((w): Pred => ({ k: 'scmp', ref, op, sub: { table: source.table, pick, where: w } }));
    }),
  ];
}

/**
 * Zero or one `[NOT] EXISTS` to add to a SELECT's `where` list (plan.md §27.5 S1), reading one of `sources` — a table
 * the outer query does not have — against `outer`, the outer query's columns, qualified (the subquery can see both).
 * Mostly correlated, through the foreign-key shape when there is one (`u.t_id = t.id`, `w.u_id = u.id`) and any
 * comparable pair otherwise; with a key, a further condition may name both sides (the semi-join's residual). Without
 * one it names only its own table, so it is uncorrelated — QueryLens refuses a correlation with no equality to join on.
 */
export function existsArb(outer: readonly Ref[], sources: readonly SubSource[]): fc.Arbitrary<Pred[]> {
  if (sources.length === 0 || outer.length === 0) return fc.constant([]);
  const one = fc.tuple(fc.constantFrom(...sources), fc.boolean()).chain(([source, neg]) => {
    const inner = source.refs.map((r) => ({ ...r, table: source.table }));
    const pool: Pool = (ref) => source.pool({ name: ref.name });
    const fks = inner.flatMap((i) => outer.filter((o) => (i.name === `${o.table}_id` && o.name === 'id')).map((o) => ({ inner: i, outer: o })));
    const pairs = inner.flatMap((i) => outer.filter((o) => comparable(i, o)).map((o) => ({ inner: i, outer: o })));
    const key: fc.Arbitrary<ExistsSub['key']> = fc.oneof(
      { weight: fks.length > 0 ? 5 : 0, arbitrary: fks.length > 0 ? fc.constantFrom(...fks) : fc.constant(undefined) },
      { weight: pairs.length > 0 ? 2 : 0, arbitrary: pairs.length > 0 ? fc.constantFrom(...pairs) : fc.constant(undefined) },
      { weight: 1, arbitrary: fc.constant(undefined) },
    );
    // Conditions on the subquery's own table, now and then: each one on top of the key makes a match rarer.
    const own = fc.oneof(
      { weight: 3, arbitrary: fc.constant<Pred[]>([]) },
      { weight: 1, arbitrary: fc.array(leafArb(inner, pool), { minLength: 1, maxLength: 2 }) },
    );
    const residual = (k: ExistsSub['key']): fc.Arbitrary<Pred[]> =>
      k === undefined || pairs.length === 0
        ? fc.constant([])
        : fc.oneof(
            { weight: 3, arbitrary: fc.constant<Pred[]>([]) },
            { weight: 1, arbitrary: fc.tuple(fc.constantFrom(...pairs), opArb).map(([{ inner: a, outer: b }, op]): Pred[] => [{ k: 'colcmp', a, op, b }]) },
          );
    return key.chain((k) =>
      fc.tuple(own, residual(k)).map(([o, r]): Pred => ({ k: 'exists', neg, sub: { table: source.table, ...(source.source ? { source: source.source } : {}), ...(k ? { key: k } : {}), where: [...o, ...r] } })),
    );
  });
  // A correlated `[NOT] IN (SELECT col …)` (plan.md §29.5 V1), the same way: a key, or — for IN, whose own equality is
  // a key — now and then only a residual comparison with the outer query. NOT IN always has a key: its NULL rule rides
  // on the anti-join and cannot be one. The column it returns is any of the source's the operand compares with.
  const viaIn = fc.tuple(fc.constantFrom(...sources), fc.boolean()).chain(([source, neg]) => {
    const inner = source.refs.map((r) => ({ ...r, table: source.table }));
    const pool: Pool = (ref) => source.pool({ name: ref.name });
    const fks = inner.flatMap((i) => outer.filter((o) => i.name === `${o.table}_id` && o.name === 'id').map((o) => ({ inner: i, outer: o })));
    const pairs = inner.flatMap((i) => outer.filter((o) => comparable(i, o)).map((o) => ({ inner: i, outer: o })));
    if (pairs.length === 0) return fc.constant<Pred[]>([]);
    const key = fks.length > 0 ? fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...fks) }, { weight: 1, arbitrary: fc.constantFrom(...pairs) }) : fc.constantFrom(...pairs);
    const own = fc.oneof(
      { weight: 3, arbitrary: fc.constant<Pred[]>([]) },
      { weight: 1, arbitrary: fc.array(leafArb(inner, pool), { minLength: 1, maxLength: 2 }) },
    );
    const residual = fc.tuple(fc.constantFrom(...pairs), opArb).map(([{ inner: a, outer: b }, op]): Pred => ({ k: 'colcmp', a, op, b }));
    return fc
      .tuple(fc.constantFrom(...pairs), key, own, residual, fc.integer({ min: 0, max: 3 }))
      .map(([operand, k, o, r, shape]): Pred[] => {
        const keyless = !neg && shape === 0;
        const sub: SubSelect = {
          table: source.table,
          ...(source.source ? { source: source.source } : {}),
          col: operand.inner.name,
          ...(keyless ? { correlated: true as const } : { key: k }),
          where: [...o, ...(keyless || shape === 1 ? [r] : [])],
        };
        return [{ k: 'insub', ref: operand.outer, neg, sub }];
      });
  });
  // One read in four: an EXISTS is one more condition a row must pass, and every one makes an empty answer likelier
  // (`whereArb`'s note) — the coverage suite's non-empty share is what this weight protects.
  return fc.oneof({ weight: 3, arbitrary: fc.constant<Pred[]>([]) }, { weight: 1, arbitrary: one.map((p) => [p]) }, { weight: 1, arbitrary: viaIn });
}

const LIKE_PATTERNS = ['a%', '%a', '_b', 'a_c', '%b%', '%', 'ab', '', 'z%', 'Z%', '_', '__', '%_', "it%", "i_'s", 'b_', '%z'] as const;

/** A leaf predicate: one comparison or one test on a column (or two literals), or — given `subs` — an `IN (subquery)`. */
function leafArb(refs: readonly Ref[], pool: Pool, subs: readonly SubSource[] = []): fc.Arbitrary<Pred> {
  const refArb = fc.constantFrom(...refs);
  const cmp = fc
    .tuple(refArb, opArb)
    .chain(([ref, op]) => literalFor(ref, pool).map((lit): Pred => ({ k: 'cmp', ref, op, lit })));
  const between = fc
    .tuple(refArb, fc.boolean())
    .chain(([ref, neg]) =>
      fc.tuple(literalFor(ref, pool), literalFor(ref, pool)).map(([lo, hi]): Pred => ({ k: 'between', ref, lo, hi, neg })),
    );
  // `a` against itself is included on purpose: `n = n` is UNKNOWN when `n` is NULL, not TRUE.
  const pairs = refs.flatMap((a) => refs.filter((b) => comparable(a, b)).map((b) => [a, b] as const));
  const colcmp =
    pairs.length === 0
      ? []
      : [
          {
            weight: 2,
            arbitrary: fc
              .tuple(fc.constantFrom(...pairs), opArb)
              .map(([[a, b], op]): Pred => ({ k: 'colcmp', a, op, b })),
          },
        ];
  const litcmp = fc
    .tuple(fc.constantFrom<ColType>('int', 'text'), opArb)
    .chain(([type, op]) => fc.tuple(literalArb(type), literalArb(type)).map(([a, b]): Pred => ({ k: 'litcmp', a, op, b })));
  const acmp = fc
    .tuple(fc.boolean().chain((divide) => arithArb(refs, { divide }, 2)), opArb, literalArb('int'))
    .map(([e, op, lit]): Pred => ({ k: 'acmp', e, op, lit }));
  const tcmp = fc.tuple(textArb(refs), opArb, literalArb('text')).map(([e, op, lit]): Pred => ({ k: 'acmp', e, op, lit }));
  const numericRefs = refs.filter((r) => numeric(r.type));
  const ccmp =
    numericRefs.length === 0
      ? []
      : [
          {
            weight: 2,
            arbitrary: fc
              .tuple(fc.constantFrom(...numericRefs), opArb, fc.boolean().chain((divide) => arithArb([], { divide }, 2)))
              .map(([ref, op, e]): Pred => ({ k: 'ccmp', ref, op, e })),
          },
        ];
  const isnull = fc.tuple(refArb, fc.boolean()).map(([ref, neg]): Pred => ({ k: 'isnull', ref, neg }));
  // IN's list may hold a NULL (literalFor allows one) — `x NOT IN (1, NULL)` is the classic trap.
  const inList = fc
    .tuple(refArb, fc.boolean())
    .chain(([ref, neg]) =>
      fc.array(literalFor(ref, pool), { minLength: 1, maxLength: 4 }).map((list): Pred => ({ k: 'in', ref, list, neg })),
    );
  const textRefs = refs.filter((r) => r.type === 'text');
  const like =
    textRefs.length === 0
      ? []
      : [
          {
            weight: 2,
            arbitrary: fc
              .tuple(fc.constantFrom(...textRefs), fc.constantFrom(...LIKE_PATTERNS), fc.boolean())
              .map(([ref, pattern, neg]): Pred => ({ k: 'like', ref, pattern, neg })),
          },
        ];
  return fc.oneof(
    { weight: 6, arbitrary: cmp },
    { weight: 2, arbitrary: between },
    { weight: 1, arbitrary: litcmp },
    { weight: 2, arbitrary: isnull },
    { weight: 2, arbitrary: acmp },
    { weight: 1, arbitrary: tcmp },
    ...ccmp,
    { weight: 2, arbitrary: inList },
    ...like,
    ...colcmp,
    ...subArb(refs, subs).map((arbitrary) => ({ weight: 2, arbitrary })),
    ...scalarArb(refs, subs).map((arbitrary) => ({ weight: 2, arbitrary })),
  );
}

/** A predicate tree at most `depth` levels of `AND` / `OR` / `NOT` / `(…) IS [NOT] NULL` deep. */
export function predArb(refs: readonly Ref[], pool: Pool, depth = 2, subs: readonly SubSource[] = []): fc.Arbitrary<Pred> {
  const leaf = leafArb(refs, pool, subs);
  if (depth <= 0) return leaf;
  const sub = predArb(refs, pool, depth - 1, subs);
  return fc.oneof(
    { weight: 6, arbitrary: leaf },
    { weight: 1, arbitrary: fc.tuple(sub, sub).map(([a, b]): Pred => ({ k: 'or', a, b })) },
    { weight: 1, arbitrary: fc.tuple(sub, sub).map(([a, b]): Pred => ({ k: 'and', a, b })) },
    { weight: 1, arbitrary: sub.map((p): Pred => ({ k: 'not', p })) },
    // A predicate in a value's place: everything under it must be evaluated (and any subquery in it resolved) there too.
    { weight: 1, arbitrary: fc.tuple(sub, fc.boolean()).map(([p, neg]): Pred => ({ k: 'pnull', p, neg })) },
  );
}

/**
 * Zero predicates two times in five — an over-constrained WHERE returns nothing, and an empty answer tests
 * very little. Every new predicate form makes an empty answer likelier, so this weight is what keeps the
 * generators' non-empty share (asserted in `coverage.test.ts`) from eroding as the SQL grows.
 */
const whereArb = (refs: readonly Ref[], pool: Pool, max = 3, subs: readonly SubSource[] = []): fc.Arbitrary<Pred[]> =>
  fc.oneof(
    { weight: 2, arbitrary: fc.constant<Pred[]>([]) },
    { weight: 3, arbitrary: fc.array(predArb(refs, pool, 2, subs), { minLength: 1, maxLength: max }) },
  );

/* -------------------------------------------------------------------------- */
/* Read statements                                                             */
/* -------------------------------------------------------------------------- */

export function refsOf(table: TableSpec, qualify: boolean): Ref[] {
  return table.columns.map((c) => ({ name: c.name, type: c.type, ...(qualify ? { table: table.name } : {}) }));
}

/** A page: no limit, a limit, or a limit with an offset — `OFFSET` never appears without a `LIMIT`, as in SQLite. */
const pageArb: fc.Arbitrary<{ limit?: number; offset?: number }> = fc.oneof(
  { weight: 5, arbitrary: fc.constant<{ limit?: number; offset?: number }>({}) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 8 }).map((limit) => ({ limit })) },
  // Small offsets: a big one just returns nothing, and an empty answer tests very little.
  {
    weight: 2,
    arbitrary: fc.tuple(fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 3 })).map(([limit, offset]) => ({ limit, offset })),
  },
);
const uniqueRefs = (refs: readonly Ref[], min: number, max: number) =>
  fc.uniqueArray(fc.constantFrom(...refs), { minLength: min, maxLength: max, selector: (r) => r.name + (r.table ?? '') });

/**
 * The shapes an index answers: `WHERE id = <held id>` (with the projections
 * that make it an index-only scan), and a range on `id` / `k`. Random
 * predicates almost never produce these on their own, so without a dedicated
 * shape the optimizer's index rules would go unexercised — `coverage.test.ts`
 * fails the build if they do.
 */
function lookupArb(t: TableSpec, pool: Pool): fc.Arbitrary<Query> {
  const refs = refsOf(t, false);
  const ref = (name: string) => refs.find((r) => r.name === name)!;
  // The columns the table is actually indexed on — including ones that repeat (plan.md §25.4 B3) — else `id`/`k`.
  const indexed = (t.indexed.length > 0 ? t.indexed : ['id', 'k']).map(ref);
  const repeating = indexed.filter((r) => r.name !== 'id' && r.name !== 'k');
  // A column that repeats is where an equality returns several rows, so lean toward it when the table has one indexed.
  const key =
    repeating.length > 0
      ? fc.oneof({ weight: 3, arbitrary: fc.constantFrom(...repeating) }, { weight: 1, arbitrary: fc.constantFrom(...indexed) })
      : fc.constantFrom(...indexed);
  const projection = fc.oneof(
    { weight: 5, arbitrary: key.map((k): Ref[] => [k]) },
    { weight: 2, arbitrary: fc.constant<Ref[] | '*'>('*') },
    { weight: 2, arbitrary: uniqueRefs(refs, 1, 3) },
  );
  const keyPred = key.chain((k) =>
    fc.oneof(
      { weight: 4, arbitrary: literalFor(k, pool).map((lit): Pred => ({ k: 'cmp', ref: k, op: '=', lit })) },
      { weight: 2, arbitrary: fc.tuple(literalFor(k, pool), literalFor(k, pool)).map(([lo, hi]): Pred => ({ k: 'between', ref: k, lo, hi })) },
      { weight: 2, arbitrary: fc.tuple(opArb, literalFor(k, pool)).map(([op, lit]): Pred => ({ k: 'cmp', ref: k, op, lit })) },
    ),
  );
  // Half the time nothing else is checked, so `SELECT id … WHERE id = x` can become an index-only scan.
  const extra = fc.oneof({ weight: 1, arbitrary: fc.constant<Pred[]>([]) }, { weight: 1, arbitrary: whereArb(refs, pool, 1) });
  const single = fc.tuple(projection, keyPred, extra, pageArb).map(
    ([proj, pred, extra, page]): Query => ({
      kind: 'select',
      table: t.name,
      proj,
      where: [pred, ...extra],
      ...page,
    }),
  );
  const composites = t.composite ?? [];
  if (composites.length === 0) return single;

  // Composite indexes (plan.md §25.4 B3b): equalities on a leftmost prefix of the columns (which enters the index), or —
  // one time in six — on the columns *after* the first (which cannot, and must fall back to a scan without changing the
  // answer). Half the projections read only index columns, so the index can cover the query.
  const composite = fc.constantFrom(...composites).chain((columns) => {
    const cols = columns.map(ref);
    return fc
      .record({
        k: fc.integer({ min: 1, max: cols.length }),
        skipLead: fc.integer({ min: 0, max: 5 }).map((x) => x === 0),
      })
      .chain(({ k, skipLead }) => {
        const named = skipLead ? cols.slice(1, Math.max(2, k)) : cols.slice(0, k);
        // Sometimes a range on the column just after the prefix (`a = 1 AND b > 3`): the index narrows it within the run.
        const after = skipLead ? undefined : cols[k];
        const range: fc.Arbitrary<Pred[]> = after
          ? fc.oneof(
              { weight: 1, arbitrary: fc.constant<Pred[]>([]) },
              { weight: 2, arbitrary: fc.tuple(opArb.filter((op) => op !== '=' && op !== '<>'), literalFor(after, pool)).map(([op, lit]): Pred[] => [{ k: 'cmp', ref: after, op, lit }]) },
              { weight: 1, arbitrary: fc.tuple(literalFor(after, pool), literalFor(after, pool)).map(([lo, hi]): Pred[] => [{ k: 'between', ref: after, lo, hi }]) },
            )
          : fc.constant<Pred[]>([]);
        return fc.tuple(
          fc.tuple(...named.map((r) => literalFor(r, pool).map((lit): Pred => ({ k: 'cmp', ref: r, op: '=', lit })))),
          range,
          fc.oneof(
            { weight: 1, arbitrary: uniqueRefs(cols, 1, cols.length) },
            { weight: 1, arbitrary: fc.constant<Ref[] | '*'>('*') },
            { weight: 1, arbitrary: uniqueRefs(refs, 1, 3) },
          ),
          extra,
          pageArb,
        );
      })
      .map(
        ([preds, range, proj, extra, page]): Query => ({
          kind: 'select',
          table: t.name,
          proj,
          where: [...preds, ...range, ...extra],
          ...page,
        }),
      );
  });
  return fc.oneof({ weight: 1, arbitrary: single }, { weight: 2, arbitrary: composite });
}

/**
 * The projection actually rendered. Two adjustments, each a dialect gap rather than a bug:
 * `*` cannot share a list with computed columns (SQLite allows `*, x`; a documented QueryLens limit), and a
 * `SELECT DISTINCT … ORDER BY c` must select `c` (PostgreSQL's rule, which QueryLens enforces; SQLite is lenient).
 */
function fixedProj(
  proj: Ref[] | '*',
  refs: readonly Ref[],
  computed: number,
  order: OrderSpec | undefined,
  distinct: boolean,
): Ref[] | '*' {
  if (proj === '*') return computed === 0 ? '*' : [...refs];
  return distinct ? withOrderKeys(proj, order) : proj;
}

/** The list with every sort key it lacks added: `SELECT DISTINCT` may only sort by what it selects. */
function withOrderKeys(proj: readonly Ref[], order: OrderSpec | undefined): Ref[] {
  const out = [...proj];
  for (let at = order; at; at = at.then) {
    const { ref } = at;
    if (!out.some((r) => r.name === ref.name && r.table === ref.table)) out.push(ref);
  }
  return out;
}

/** `n` numbers that choose names for a SELECT list's items: `namesFrom`. */
const nameSeedArb = fc.array(fc.nat({ max: 11 }), { minLength: 4, maxLength: 4 });

/**
 * A name for each of `count` items: half the time a stored column's, where the list does not show that column already
 * — the case where ORDER BY has two things the name could mean (plan.md §30 E2) — and `x0`, `x1`, … otherwise.
 */
function namesFrom(seed: readonly number[], count: number, refs: readonly Ref[], shown: readonly Ref[]): string[] {
  const taken = new Set(shown.map((r) => r.name));
  return Array.from({ length: count }, (_, i) => {
    const pick = seed[i % seed.length];
    const stored = refs[pick % refs.length].name;
    const name = pick % 2 === 0 && !taken.has(stored) ? stored : `x${i}`;
    taken.add(name);
    return name;
  });
}

/** Computed columns named by `namesFrom`, and the ORDER BY, whose first key is one of those names when `byName`. */
function named(computed: readonly { e: Arith }[], order: OrderSpec | undefined, byName: boolean, seed: readonly number[], refs: readonly Ref[], shown: Ref[] | '*'): { computed?: { e: Arith; alias: string }[]; order?: OrderSpec } {
  const names = namesFrom(seed, computed.length, refs, shown === '*' ? refs : shown);
  return {
    ...(computed.length > 0 ? { computed: computed.map(({ e }, i) => ({ e, alias: names[i] })) } : {}),
    ...(order ? { order: byName && names.length > 0 ? { ...order, ref: { ...order.ref, name: names[0], table: undefined } } : order } : {}),
  };
}

const dirArb = fc.constantFrom<'asc' | 'desc'>('asc', 'desc');

/**
 * No ORDER BY half the time, and otherwise a second key as often as not. The second may repeat the first, which decides
 * nothing and has to be harmless.
 */
function orderOver(refs: readonly Ref[]): fc.Arbitrary<OrderSpec | undefined> {
  const one = fc.record({ ref: fc.constantFrom(...refs), dir: dirArb });
  return fc.option(
    fc.tuple(one, fc.option(one, { nil: undefined, freq: 2 })).map(([first, then]): OrderSpec => ({ ...first, ...(then ? { then } : {}) })),
    { nil: undefined, freq: 2 },
  );
}

export function selectArb(t: TableSpec, pool: Pool, subs: readonly SubSource[] = [], exists: readonly SubSource[] = []): fc.Arbitrary<Query> {
  const refs = refsOf(t, false);
  const general = fc
    .record({
      proj: fc.oneof({ weight: 1, arbitrary: fc.constant('*' as const) }, { weight: 2, arbitrary: uniqueRefs(refs, 1, 4) }),
      // An EXISTS (plan.md §27.5 S1) is a whole element of the list, beside whatever else WHERE holds.
      where: fc.tuple(whereArb(refs, pool, 3, subs), existsArb(refsOf(t, true), exists)).map(([w, e]) => [...w, ...e]),
      order: orderOver(refs),
      computed: fc.oneof({ weight: 1, arbitrary: fc.constant<{ e: Arith; alias: string }[]>([]) }, { weight: 2, arbitrary: computedArb(refs) }),
      distinct: fc.integer({ min: 0, max: 3 }).map((x) => x === 0),
      // A projection with a unique column (`id`, `k`) can never repeat a row, so DISTINCT on it proves nothing:
      // most DISTINCT queries project only the columns that do repeat.
      dupProj: uniqueRefs(refs.filter((r) => r.name !== 'id' && r.name !== 'k'), 1, 2),
      page: pageArb,
      byName: fc.boolean(),
      names: nameSeedArb,
    })
    .map(({ proj: anyProj, dupProj, where, order, computed, distinct, page, byName, names }): Query => {
      const proj = fixedProj(distinct && dupProj.length > 0 && order === undefined ? dupProj : anyProj, refs, computed.length, order, distinct);
      return {
      kind: 'select',
      table: t.name,
      // `*` cannot share a SELECT list with anything else in QueryLens (SQLite allows `*, x`; a documented
      // limit, plan.md §25.4 B1b) — so computed columns ride on an explicit list of every column instead.
      proj,
      ...(distinct ? { distinct } : {}),
      where,
      ...named(computed, order, byName, names, refs, proj),
      ...page,
      };
    });
  return fc.oneof({ weight: 3, arbitrary: general }, { weight: 3, arbitrary: lookupArb(t, pool) });
}

export function aggregateArb(t: TableSpec, pool: Pool, subs: readonly SubSource[] = [], exists: readonly SubSource[] = []): fc.Arbitrary<Query> {
  return aggregateOver(refsOf(t, false), pool, subs, { table: t.name }, existsArb(refsOf(t, true), exists));
}

/**
 * An aggregate query over `refs` — one table's columns, or (plan.md §26 Feature 1, slice c) every column of a join
 * chain, qualified, with `from.joins` the chain. Grouping, HAVING and ORDER BY range over the same columns either way.
 */
function aggregateOver(
  refs: readonly Ref[],
  pool: Pool,
  subs: readonly SubSource[],
  from: { table: string; joins?: JoinStep[] },
  /** `[NOT] EXISTS` elements for the `where` list (plan.md §27.5 S1) — `existsArb`'s, or none. */
  exists: fc.Arbitrary<Pred[]> = fc.constant([]),
): fc.Arbitrary<Query> {
  const numericRefs = refs.filter((r) => numeric(r.type));
  const plainAgg: fc.Arbitrary<AggItem> = fc.oneof(
    fc.constant<AggItem>({ fn: 'COUNT', arg: '*' }),
    fc.constantFrom(...refs).map((arg): AggItem => ({ fn: 'COUNT', arg })),
    fc.tuple(fc.constantFrom('SUM', 'AVG'), fc.constantFrom(...numericRefs)).map(([fn, arg]): AggItem => ({ fn, arg })),
    fc.tuple(fc.constantFrom('MIN', 'MAX'), fc.constantFrom(...refs)).map(([fn, arg]): AggItem => ({ fn, arg })),
  );
  // One column argument in four is DISTINCT (plan.md §27.5 S5) — the collision-heavy pools make repeats, and NULLs,
  // common enough that a DISTINCT aggregate rarely equals its plain one.
  const agg: fc.Arbitrary<AggItem> = fc
    .tuple(plainAgg, fc.integer({ min: 0, max: 3 }))
    .map(([a, n]): AggItem => (a.arg !== '*' && n === 0 ? { ...a, distinct: true } : a));
  const groupCandidates = refs.filter((r) => r.type !== 'real'); // grouping by a REAL is legal but adds nothing the others don't
  // HAVING (plan.md §25.4 B2): a predicate over the groups. Its aggregates need not be in the SELECT list, and its
  // plain columns must be grouped ones — so the leaves are drawn from the group columns chosen *for this query*.
  const havingLeaf = (group: readonly Ref[]): fc.Arbitrary<Pred> =>
    fc.oneof(
      // The literal must be the aggregate's own type: `MIN(text) > 0` is a mixed-type comparison, which the two
      // engines define differently (ledger: `mixed-type-comparison`), and never a generated case.
      {
        weight: 4,
        arbitrary: fc.tuple(agg, opArb).chain(([a, op]) => {
          const text = (a.fn === 'MIN' || a.fn === 'MAX') && a.arg !== '*' && a.arg.type === 'text';
          const lit: fc.Arbitrary<SqlValue> = text
            ? fc.constantFrom(...TEXT_POOL)
            : fc.oneof({ weight: 3, arbitrary: fc.integer({ min: 0, max: 3 }) }, { weight: 1, arbitrary: literalArb('int') });
          return lit.map((l): Pred => ({ k: 'hagg', agg: a, op, lit: l }));
        }),
      },
      ...(group.length === 0
        ? []
        : [{ weight: 2, arbitrary: fc.constantFrom(...group).chain((ref) => fc.tuple(opArb, literalFor(ref, pool)).map(([op, lit]): Pred => ({ k: 'cmp', ref, op, lit }))) }]),
      // A grouped column against a subquery: HAVING resolves its subqueries like WHERE does.
      ...subArb(group, subs).map((arbitrary) => ({ weight: 1, arbitrary })),
      ...scalarArb(group, subs).map((arbitrary) => ({ weight: 1, arbitrary })),
    );
  const havingArb = (group: readonly Ref[]): fc.Arbitrary<Pred | undefined> => {
    const leaf = havingLeaf(group);
    return fc.oneof(
      { weight: 6, arbitrary: fc.constant<Pred | undefined>(undefined) },
      { weight: 2, arbitrary: leaf },
      { weight: 1, arbitrary: fc.tuple(leaf, leaf).map(([a, b]): Pred => ({ k: 'and', a, b })) },
      { weight: 1, arbitrary: fc.tuple(leaf, leaf).map(([a, b]): Pred => ({ k: 'or', a, b })) },
      { weight: 1, arbitrary: leaf.map((p): Pred => ({ k: 'not', p })) },
    );
  };
  const aggKey = renderAgg;
  // ORDER BY over the groups (plan.md §26 Feature 1, slice a): a grouped column — shown or not — or any aggregate,
  // selected or not. With a LIMIT this is "the top n groups", which is what the order is for.
  const orderArb = (group: readonly Ref[]): fc.Arbitrary<GroupOrderSpec | undefined> => {
    const byAgg = fc.tuple(agg, dirArb).map(([a, dir]): GroupOrderSpec => ({ by: { k: 'agg', agg: a }, dir }));
    const key =
      group.length === 0
        ? byAgg
        : fc.oneof(byAgg, fc.tuple(fc.constantFrom(...group), dirArb).map(([ref, dir]): GroupOrderSpec => ({ by: { k: 'col', ref }, dir })));
    const keys = fc.tuple(key, fc.option(key, { nil: undefined, freq: 2 })).map(([first, then]): GroupOrderSpec => ({ ...first, ...(then ? { then } : {}) }));
    return fc.oneof(
      { weight: 3, arbitrary: fc.constant<GroupOrderSpec | undefined>(undefined) },
      { weight: group.length === 0 ? 2 : 4, arbitrary: keys },
    );
  };
  return fc
    .record({
      group: uniqueRefs(groupCandidates, 0, 2),
      aggs: fc.uniqueArray(agg, { minLength: 0, maxLength: 3, selector: aggKey }),
      showAll: fc.boolean(),
      distinct: fc.integer({ min: 0, max: 5 }).map((x) => x === 0),
      where: fc.tuple(whereArb(refs, pool, 2, subs), exists).map(([w, e]) => [...w, ...e]),
      page: pageArb,
      named: fc.boolean(),
      byName: fc.boolean(),
      names: nameSeedArb,
    })
    .chain((base) => fc.tuple(havingArb(base.group), orderArb(base.group)).map(([having, order]) => ({ ...base, having, order })))
    .map(({ group, aggs, showAll, distinct, where, having, order, page, named: hasNames, byName, names }): Query => {
      // A query with no aggregate and no GROUP BY is a plain SELECT — force at least one aggregate then.
      let items = group.length === 0 && aggs.length === 0 ? ([{ fn: 'COUNT', arg: '*' }] as AggItem[]) : aggs;
      let shownGroup = showAll ? group : group.slice(0, 1);
      // SELECT DISTINCT may only sort by a key it selects (PostgreSQL's rule, which QueryLens enforces) — so select it.
      for (let at = distinct ? order : undefined; at; at = at.then) {
        const { by } = at;
        if (by.k === 'col' && !shownGroup.some((r) => renderRef(r) === renderRef(by.ref))) shownGroup = [...shownGroup, by.ref];
        if (by.k === 'agg' && !items.some((a) => aggKey(a) === aggKey(by.agg))) items = [...items, by.agg];
      }
      const aggNames = hasNames && items.length > 0 ? namesFrom(names, items.length, refs, shownGroup) : undefined;
      const sort: GroupOrderSpec | undefined = order && aggNames && byName ? { ...order, by: { k: 'name', name: aggNames[0] } } : order;
      return {
        kind: 'aggregate',
        ...(distinct ? { distinct } : {}),
        table: from.table,
        ...(from.joins ? { joins: from.joins } : {}),
        group,
        shownGroup,
        aggs: items,
        where,
        ...(having ? { having } : {}),
        ...(aggNames ? { aggNames } : {}),
        ...(sort ? { order: sort } : {}),
        ...page,
      };
    });
}

const joinTypeArb = fc.oneof(
  { weight: 5, arbitrary: fc.constant<JoinStep['type']>('inner') },
  { weight: 5, arbitrary: fc.constant<JoinStep['type']>('left') },
  // RIGHT, FULL and CROSS (plan.md §27.5 S4), rarer than the two the coverage floors were measured on; a cross join is
  // written with a comma half the time, and three times in four its would-be key goes into WHERE — the textbook join,
  // and what `product-to-join` rewrites.
  { weight: 1, arbitrary: fc.constant<JoinStep['type']>('right') },
  { weight: 1, arbitrary: fc.constant<JoinStep['type']>('full') },
  { weight: 2, arbitrary: fc.constant<JoinStep['type']>('cross') },
);
const stepOf = (table: string, type: JoinStep['type'], on: JoinStep['on'], comma: boolean, keyInWhere: boolean): JoinStep =>
  type === 'cross' ? { table, type, on, ...(comma ? { comma } : {}), ...(keyInWhere ? { keyInWhere } : {}) } : { table, type, on };
const crossShape = fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 3 }).map((x) => x > 0));

/**
 * `t [LEFT] JOIN u ON …`, and two times in five a second step, `[LEFT] JOIN w ON …` (plan.md §25.4 C3 slices a and
 * b) — mostly along `w`'s own foreign key to `u`, sometimes on any comparable pair with `t` or `u`. Either side of an
 * `ON` may be written first. A LEFT JOIN with a WHERE on its right-hand table is where predicate pushdown must hold
 * back (a NULL-padded row would be filtered before it exists), so the WHERE ranges over every table in the query.
 */
/** The chain a join query reads: `t [LEFT] JOIN u ON …`, and sometimes `[LEFT] JOIN w ON …` after it — with every column it brings into scope. */
function chainArb(t: TableSpec, u: TableSpec, w: TableSpec, pool: Pool): fc.Arbitrary<{ joins: JoinStep[]; all: Ref[] }> {
  const tRefs = refsOf(t, true);
  const uRefs = refsOf(u, true);
  const wRefs = refsOf(w, true);
  const pairs = (left: readonly Ref[], right: readonly Ref[]) =>
    left.flatMap((l) => right.filter((r) => comparable(l, r)).map((r) => ({ l, r })));
  const onArb = (candidates: { l: Ref; r: Ref }[]) =>
    fc.tuple(fc.constantFrom(...candidates), fc.boolean()).map(([{ l, r }, flip]) => (flip ? { l: r, r: l } : { l, r }));
  // Some steps ask for more in their ON (plan.md §30 E4), of either side or both. Few, because most such conditions leave
  // few rows, and the coverage floors below a join need rows; `joinNames.test.ts` runs them under every algorithm.
  const moreArb = (refs: readonly Ref[]) => fc.oneof({ weight: 5, arbitrary: fc.constant<Pred[]>([]) }, { weight: 1, arbitrary: fc.array(predArb(refs, pool, 1, []), { minLength: 1, maxLength: 2 }) });
  const withMore = (step: JoinStep, more: Pred[]): JoinStep => (step.type === 'cross' || more.length === 0 ? step : { ...step, more });
  const toU = fc.tuple(joinTypeArb, onArb(pairs(tRefs, uRefs)), crossShape, moreArb([...tRefs, ...uRefs])).map(([type, on, [comma, key], more]) => withMore(stepOf(u.name, type, on, comma, key), more));
  const fk = { l: uRefs.find((r) => r.name === 'id')!, r: wRefs.find((r) => r.name === 'u_id')! };
  const toW = fc
    .tuple(joinTypeArb, fc.oneof({ weight: 3, arbitrary: onArb([fk]) }, { weight: 2, arbitrary: onArb(pairs([...tRefs, ...uRefs], wRefs)) }), crossShape, moreArb([...tRefs, ...uRefs, ...wRefs]))
    .map(([type, on, [comma, key], more]) => withMore(stepOf(w.name, type, on, comma, key), more));
  const chain = fc.oneof(
    { weight: 3, arbitrary: toU.map((a) => [a]) },
    { weight: 2, arbitrary: fc.tuple(toU, toW).map(([a, b]) => [a, b]) },
  );
  return chain.map((joins) => ({ joins, all: joins.length === 1 ? [...tRefs, ...uRefs] : [...tRefs, ...uRefs, ...wRefs] }));
}

/**
 * The `EXISTS` sources a join query may read: those its chain does not already name — and none at all after two
 * steps. A nested loop holds a pinned page per table it reads at once, and the smallest pool here has three frames:
 * a fourth table makes QueryLens stop with `PoolExhausted`, as a real engine does (a unit test holds that), which is
 * a refusal, not an answer to compare. Before self-joins (plan.md §27.5 S7) a two-step chain had used every table.
 */
const outsideChain = (exists: readonly SubSource[], left: string, joins: readonly JoinStep[]): SubSource[] =>
  joins.length >= 2 ? [] : exists.filter((source) => source.table !== left && !joins.some((j) => j.table === source.table));

/**
 * `chainArb`, and one time in five a self-join (plan.md §27.5 S7): `t` joined to itself under another name, `ts`, in the
 * place of `u` — on any comparable pair of its columns, a step `w` may then join to as it would to `u`.
 */
function chainOrSelfArb(t: TableSpec, u: TableSpec, w: TableSpec, pool: Pool): fc.Arbitrary<{ joins: JoinStep[]; all: Ref[] }> {
  const self = chainArb(t, { ...t, name: SELF_JOIN }, w, pool).map(({ joins, all }) => ({
    joins: joins.map((j): JoinStep => (j.table === SELF_JOIN ? { ...j, source: t.name } : j)),
    all,
  }));
  return fc.oneof({ weight: 4, arbitrary: chainArb(t, u, w, pool) }, { weight: 1, arbitrary: self });
}

export function joinArb(t: TableSpec, u: TableSpec, w: TableSpec, pool: Pool, subs: readonly SubSource[] = [], exists: readonly SubSource[] = []): fc.Arbitrary<Query> {
  return chainOrSelfArb(t, u, w, pool).chain(({ joins, all }) => {
    return fc
      .record({
        proj: uniqueRefs(all, 1, 5),
        computed: fc.oneof({ weight: 3, arbitrary: fc.constant<{ e: Arith; alias: string }[]>([]) }, { weight: 1, arbitrary: computedArb(all) }),
        distinct: fc.integer({ min: 0, max: 3 }).map((x) => x === 0),
        // A semi- or anti-join on top of the chain, correlated with any of its tables (plan.md §27.5 S1); and the keys of
        // any cross join that states them in WHERE (S4).
        where: fc.tuple(whereArb(all, pool, 2, subs), existsArb(all, outsideChain(exists, t.name, joins))).map(([wh, e]) => [...crossKeysOf(joins), ...wh, ...e]),
        // ORDER BY over the joined rows (plan.md §26 Feature 1, slice b): any column of any table in the chain —
        // a LEFT JOIN's NULL padding included, which is where NULL placement shows.
        order: orderOver(all),
        page: pageArb,
        byName: fc.boolean(),
        names: nameSeedArb,
      })
      .map(({ proj, computed, distinct, where, order, page, byName, names }): Query => ({
        kind: 'join',
        ...(distinct ? { distinct } : {}),
        left: t.name,
        joins,
        // SELECT DISTINCT may only sort by a column it selects (PostgreSQL's rule, which QueryLens enforces).
        proj: distinct ? withOrderKeys(proj, order) : proj,
        where,
        // A joined query's own columns are all qualified, so a bare name can only be the list's.
        ...named(computed, order, byName, names, all, []),
        ...page,
      }));
  });
}

/** `GROUP BY` / aggregates / `HAVING` / `ORDER BY` over a join chain (plan.md §26 Feature 1, slice c). */
export function joinAggregateArb(t: TableSpec, u: TableSpec, w: TableSpec, pool: Pool, subs: readonly SubSource[] = [], exists: readonly SubSource[] = []): fc.Arbitrary<Query> {
  return chainOrSelfArb(t, u, w, pool).chain(({ joins, all }) =>
    aggregateOver(all, pool, subs, { table: t.name, joins }, existsArb(all, outsideChain(exists, t.name, joins)).map((e) => [...crossKeysOf(joins), ...e])),
  );
}

/**
 * `SELECT … UNION [ALL] | INTERSECT | EXCEPT SELECT …` (plan.md §27.5 S3): two members, sometimes three, over any of the
 * three tables — the same one twice included, which is where a self-union's NULLs and repeats show. Every member
 * projects columns of one *type signature*, position by position (an int beside an int, text beside text: a mixed-type
 * comparison is a ledger entry, not a generated case). The operators are all INTERSECT, or a mix of UNION, UNION ALL and
 * EXCEPT — what QueryLens accepts. Sometimes an ORDER BY on a result column, and a page.
 */
export function compoundArb(tables: readonly TableSpec[], pool: Pool): fc.Arbitrary<Query> {
  const SIGNATURES: readonly (readonly ColType[])[] = [['int'], ['text'], ['real'], ['int', 'int'], ['int', 'text'], ['int', 'real']];
  const ofType = (t: TableSpec, type: ColType) => refsOf(t, false).filter((r) => r.type === type);
  const need = (sig: readonly ColType[], type: ColType) => sig.filter((x) => x === type).length;
  const fits = (t: TableSpec, sig: readonly ColType[]) => sig.every((type) => ofType(t, type).length >= need(sig, type));
  // Distinct columns, in the signature's order: QueryLens refuses a SELECT that names one column twice, since a row
  // is keyed by name (SQLite allows it — a deliberate difference, not a generated case).
  const projOf = (t: TableSpec, sig: readonly ColType[]): fc.Arbitrary<Ref[]> => {
    const types = [...new Set(sig)];
    return fc
      .tuple(...types.map((type) => fc.shuffledSubarray(ofType(t, type), { minLength: need(sig, type), maxLength: need(sig, type) })))
      .map((picked) => {
        const queues = new Map(types.map((type, i) => [type, [...picked[i]]]));
        return sig.map((type) => queues.get(type)!.shift()!);
      });
  };
  const member = (sig: readonly ColType[]): fc.Arbitrary<MemberSelect> => {
    const able = tables.filter((t) => fits(t, sig));
    return fc.constantFrom(...able).chain((t) => {
      const refs = refsOf(t, false);
      const tablePool: Pool = (ref) => pool({ name: ref.name, table: t.name });
      return fc
        .record({
          proj: projOf(t, sig),
          where: fc.oneof({ weight: 3, arbitrary: fc.constant<Pred[]>([]) }, { weight: 2, arbitrary: fc.array(predArb(refs, tablePool, 1), { minLength: 1, maxLength: 2 }) }),
          distinct: fc.integer({ min: 0, max: 5 }).map((x) => x === 0),
        })
        .map(({ proj, where, distinct }): MemberSelect => ({ table: t.name, proj, where, ...(distinct ? { distinct } : {}) }));
    });
  };
  type Step = Extract<Query, { kind: 'compound' }>['ops'][number];
  const opsArb = (n: number): fc.Arbitrary<Step[]> =>
    fc.boolean().chain((intersect) =>
      fc.array<Step>(
        intersect
          ? fc.constant<Step>({ op: 'intersect', all: false })
          : fc.constantFrom<Step>({ op: 'union', all: false }, { op: 'union', all: true }, { op: 'except', all: false }),
        { minLength: n, maxLength: n },
      ),
    );
  return fc
    .tuple(fc.constantFrom(...SIGNATURES), fc.oneof({ weight: 4, arbitrary: fc.constant(2) }, { weight: 1, arbitrary: fc.constant(3) }))
    .chain(([sig, n]) =>
      fc
        .record({
          members: fc.tuple(...Array.from({ length: n }, () => member(sig))),
          ops: opsArb(n - 1),
          // Positions in the signature, one key or two.
          order: fc.option(fc.array(fc.record({ at: fc.integer({ min: 0, max: sig.length - 1 }), dir: dirArb }), { minLength: 1, maxLength: 2 }), { nil: undefined, freq: 2 }),
          page: pageArb,
        })
        .map(({ members, ops, order, page }): Query => ({
          kind: 'compound',
          members,
          ops,
          ...(order
            ? {
                order: order
                  .map(({ at, dir }): CompoundOrderSpec => ({ column: members[0].proj[at].name, dir }))
                  .reduceRight((then, first) => ({ ...first, then })),
              }
            : {}),
          ...page,
        })),
    );
}

/* -------------------------------------------------------------------------- */
/* Write statements                                                            */
/* -------------------------------------------------------------------------- */


/**
 * A subquery in `FROM` or a `WITH` query (plan.md §28.5 Q3), read by an outer query of one table — in both shapes the
 * lesson turns on. `rows` (some of a table's columns or `*`, filtered) is merged into the outer query, so its `WHERE`
 * and the outer one's reach the scan together, and an outer equality on an indexed column can take the index;
 * written `MATERIALIZED` it runs first instead. `distinct` and `grouped` always run first. The outer `WHERE` ranges
 * over the derived table's own columns, with literals drawn from the values they hold.
 */
export function derivedArb(t: TableSpec, u: TableSpec, pool: Pool, subs: readonly SubSource[] = []): fc.Arbitrary<Query> {
  return fc
    .record({
      source: fc.oneof({ weight: 3, arbitrary: fc.constant(t) }, { weight: 1, arbitrary: fc.constant(u) }),
      shape: fc.oneof(
        { weight: 5, arbitrary: fc.constant<DerivedInner['shape']>('rows') },
        { weight: 1, arbitrary: fc.constant<DerivedInner['shape']>('distinct') },
        { weight: 2, arbitrary: fc.constant<DerivedInner['shape']>('grouped') },
      ),
      form: fc.constantFrom<Extract<Query, { kind: 'derived' }>['form']>('subquery', 'with', 'materialized'),
    })
    .chain(({ source, shape, form: written }) => {
      const refs = refsOf(source, false);
      const own: Pool = (ref) => pool({ name: ref.name, table: source.name });
      // SQLite names no column of a subquery in FROM, and QueryLens takes no AS on an aggregate: grouped is a WITH query.
      const form = shape === 'grouped' && written === 'subquery' ? 'with' : written;
      const repeating = refs.filter((r) => r.name !== 'id' && r.name !== 'k');
      const proj: fc.Arbitrary<Ref[] | '*'> =
        shape === 'grouped'
          ? fc.constantFrom(...repeating).map((r) => [r])
          : shape === 'distinct'
            ? uniqueRefs(repeating, 1, 2)
            : fc.oneof({ weight: 1, arbitrary: fc.constant<Ref[] | '*'>('*') }, { weight: 2, arbitrary: uniqueRefs(refs, 1, 4) });
      return fc.tuple(proj, whereArb(refs, own, 2, shape === 'rows' ? subs : [])).chain(([innerProj, innerWhere]) => {
        const inner: DerivedInner = { table: source.name, shape, proj: innerProj, where: innerWhere };
        const columns = derivedColumns(inner, [source]);
        const by = shape === 'grouped' ? (innerProj as Ref[])[0] : null;
        const outerPool: Pool = (ref) =>
          by ? (ref.name === 'g' ? own(by) : [1, 2, 3]) : own({ name: ref.name });
        // An equality on a column the table is indexed on, now and then: where an inlined query takes the index.
        const indexed = columns.filter((c) => shape === 'rows' && (source.indexed.includes(c.name) || c.name === 'id'));
        const key: fc.Arbitrary<Pred[]> =
          indexed.length > 0
            ? fc.oneof(
                { weight: 1, arbitrary: fc.constant<Pred[]>([]) },
                { weight: 1, arbitrary: fc.constantFrom(...indexed).chain((c) => literalFor(c, outerPool).map((lit): Pred[] => [{ k: 'cmp', ref: c, op: '=', lit }])) },
              )
            : fc.constant<Pred[]>([]);
        return fc
          .record({
            proj: fc.oneof({ weight: 1, arbitrary: fc.constant<Ref[] | '*'>('*') }, { weight: 2, arbitrary: uniqueRefs(columns, 1, 3) }),
            where: whereArb(columns, outerPool, 2),
            key,
            order: orderOver(columns),
            page: pageArb,
          })
          .map(({ proj, where, key, order, page }): Query => ({
            kind: 'derived',
            form,
            inner,
            proj,
            where: [...key, ...where],
            ...(order ? { order } : {}),
            ...page,
          }));
      });
    });
}

/**
 * A correlated scalar subquery (plan.md §28.5 Q4) over an outer query of `t` or `u`: it reads another of the three
 * tables — or the outer one again — as `sq`, tied to the outer query through the foreign-key shape when there is one
 * (`sq.t_id = t.id`) and any comparable pair otherwise, with conditions on `sq` alone now and then. It returns an
 * aggregate — COUNT most often, since a COUNT over no rows is where the naive rewrite goes wrong — or, keyed on `sq.id`,
 * which stays unique, one column of at most one row. It goes in the SELECT list, in `WHERE` against a literal, or both.
 */
export function correlatedArb(t: TableSpec, u: TableSpec, w: TableSpec, pool: Pool): fc.Arbitrary<Query> {
  return fc
    .record({
      outer: fc.oneof({ weight: 3, arbitrary: fc.constant(t) }, { weight: 1, arbitrary: fc.constant(u) }),
      source: fc.constantFrom(t, u, w),
      place: fc.constantFrom<'select' | 'where' | 'both'>('select', 'select', 'where', 'both'),
    })
    .chain(({ outer, source, place }) => {
      const outerRefs = refsOf(outer, false);
      const qualifiedOuter = refsOf(outer, true);
      const inner = refsOf(source, false).map((r) => ({ ...r, table: CORRELATED }));
      const own: Pool = (ref) => pool({ name: ref.name, table: source.name });
      const fks = inner.flatMap((i) => qualifiedOuter.filter((o) => i.name === `${outer.name}_id` && o.name === 'id').map((o) => ({ inner: i, outer: o })));
      const pairs = inner.flatMap((i) => qualifiedOuter.filter((o) => comparable(i, o)).map((o) => ({ inner: i, outer: o })));
      // Keyed on `sq.id`, the subquery may return a column — at most one row — and not only an aggregate.
      const byId = pairs.filter((p) => p.inner.name === 'id');
      const key = fc.oneof(
        { weight: fks.length > 0 ? 4 : 0, arbitrary: fks.length > 0 ? fc.constantFrom(...fks) : fc.constantFrom(...pairs) },
        { weight: 1, arbitrary: fc.constantFrom(...pairs) },
        { weight: byId.length > 0 ? 1 : 0, arbitrary: byId.length > 0 ? fc.constantFrom(...byId) : fc.constantFrom(...pairs) },
      );
      return key.chain((k) => {
        const picks: CorrelatedSub['pick'][] = [{ k: 'agg', agg: { fn: 'COUNT', arg: '*' } }, { k: 'agg', agg: { fn: 'COUNT', arg: '*' } }];
        for (const col of inner) {
          picks.push({ k: 'agg', agg: { fn: 'COUNT', arg: col } }, { k: 'agg', agg: { fn: 'MIN', arg: col } }, { k: 'agg', agg: { fn: 'MAX', arg: col } });
          if (col.type === 'int') picks.push({ k: 'agg', agg: { fn: 'SUM', arg: col } }, { k: 'agg', agg: { fn: 'COUNT', arg: col, distinct: true } });
          if (k.inner.name === 'id') picks.push({ k: 'col', col: col.name }, { k: 'col', col: col.name });
        }
        return fc
          .record({
            pick: fc.constantFrom(...picks),
            subWhere: fc.oneof(
              { weight: 3, arbitrary: fc.constant<Pred[]>([]) },
              { weight: 1, arbitrary: fc.array(leafArb(inner, own), { minLength: 1, maxLength: 2 }) },
            ),
            proj: uniqueRefs(outerRefs, 1, 3),
            where: fc.oneof(
              { weight: 2, arbitrary: fc.constant<Pred[]>([]) },
              { weight: 1, arbitrary: whereArb(outerRefs, (ref) => pool({ name: ref.name, table: outer.name }), 1) },
            ),
            op: opArb,
          })
          .chain(({ pick, subWhere, proj, where, op }) => {
            const valued: Ref | null = pick.k === 'col' ? inner.find((r) => r.name === pick.col)! : pick.agg.arg === '*' || pick.agg.fn === 'COUNT' ? null : pick.agg.arg;
            // A COUNT is compared with small numbers, zero above all; anything else with a value its column holds.
            const lit: fc.Arbitrary<SqlValue> = valued ? literalFor(valued, own) : fc.constantFrom(0, 0, 1, 2, 3);
            return lit.map((value): Query => ({
              kind: 'correlated',
              table: outer.name,
              proj,
              sub: { source: source.name, key: { inner: k.inner.name, outer: k.outer }, pick, where: subWhere },
              place,
              ...(place === 'select' ? {} : { test: { op, lit: value } }),
              where,
            }));
          });
      });
    });
}

/**
 * `id` and `k` of an INSERT are assigned by `sessionArb` (a serial no existing row uses), so an INSERT keeps them
 * unique the way a key column would be — an index could hold duplicates now (plan.md §25.4 B3), but `id`/`k` are the
 * columns a generated table starts out unique on, and the repeating columns (`n`, `s`, `r`) are where duplicates come from.
 */
const INSERT_COLUMNS = ['id', 'k', 'n', 's', 'r'] as const;

export function insertArb(t: TableSpec): fc.Arbitrary<WriteQuery> {
  return fc
    .tuple(
      fc.option(fc.subarray([...INSERT_COLUMNS], { minLength: 1 }), { nil: undefined, freq: 2 }),
      fc.record({
        n: nullable(fc.integer({ min: -5, max: 9 })),
        s: nullable(fc.constantFrom(...TEXT_POOL)),
        r: nullable(quarter),
      }),
      // Up to three more rows in the same statement (plan.md §30 E3), half the time.
      fc.option(fc.array(fc.record({ n: nullable(fc.integer({ min: -5, max: 9 })), s: nullable(fc.constantFrom(...TEXT_POOL)), r: nullable(quarter) }), { minLength: 1, maxLength: 3 }), { nil: undefined, freq: 2 }),
    )
    .map(([subset, v, more]): WriteQuery => {
      const names = subset ?? [...INSERT_COLUMNS];
      // `id` / `k` are placeholders (0) until the session numbers them.
      const valuesOf = (row: typeof v): SqlValue[] => names.map((name) => (name === 'id' || name === 'k' ? 0 : row[name]));
      return {
        kind: 'insert',
        table: t.name,
        ...(subset ? { columns: names } : {}),
        values: valuesOf(v),
        ...(more ? { more: more.map(valuesOf) } : {}),
      };
    });
}

/**
 * A `WHERE` for a write: mostly any predicate, but often an equality on an *indexed* column, so the write finds its
 * rows through the index — several of them when the column repeats — and has to maintain that index as it goes.
 */
function writeWhereArb(t: TableSpec, refs: readonly Ref[], pool: Pool, subs: readonly SubSource[] = []): fc.Arbitrary<Pred[]> {
  const general = whereArb(refs, pool, 2, subs);
  const composites = t.composite ?? [];
  if (t.indexed.length === 0 && composites.length === 0) return general;
  const single = t.indexed.length === 0
    ? []
    : [
        fc
          .constantFrom(...t.indexed.map((name) => refs.find((r) => r.name === name)!))
          .chain((ref) => literalFor(ref, pool).map((lit): Pred => ({ k: 'cmp', ref, op: '=', lit })))
          .map((eq): Pred[] => [eq]),
      ];
  // Equalities on a leftmost prefix of a composite index: the write finds its rows through it and maintains it.
  const prefix = composites.map((columns) =>
    fc.integer({ min: 1, max: columns.length }).chain((k) =>
      fc.tuple(
        ...columns.slice(0, k).map((name) => {
          const ref = refs.find((r) => r.name === name)!;
          return literalFor(ref, pool).map((lit): Pred => ({ k: 'cmp', ref, op: '=', lit }));
        }),
      ),
    ),
  );
  const viaIndex = fc
    .oneof(...[...single, ...prefix])
    .chain((eqs) => fc.oneof(fc.constant<Pred[]>(eqs), whereArb(refs, pool, 1).map((rest): Pred[] => [...eqs, ...rest])));
  // A range on an indexed column's leading column (or, for a composite, on the one after an equality prefix): the write
  // walks the leaf chain to find its rows, and must keep the index sound as it changes them.
  const rangeCols = [...t.indexed, ...composites.map((c) => c[0])];
  const viaRange = fc
    .constantFrom(...rangeCols.map((name) => refs.find((r) => r.name === name)!))
    .chain((ref) =>
      fc.oneof(
        { weight: 3, arbitrary: fc.tuple(opArb.filter((op) => op !== '=' && op !== '<>'), literalFor(ref, pool)).map(([op, lit]): Pred[] => [{ k: 'cmp', ref, op, lit }]) },
        { weight: 1, arbitrary: fc.tuple(literalFor(ref, pool), literalFor(ref, pool)).map(([lo, hi]): Pred[] => [{ k: 'between', ref, lo, hi }]) },
      ),
    );
  const viaPrefixRange = composites.map((columns) =>
    fc.tuple(literalFor(refs.find((r) => r.name === columns[0])!, pool), fc.tuple(opArb.filter((op) => op !== '=' && op !== '<>'), literalFor(refs.find((r) => r.name === columns[1])!, pool))).map(
      ([lit, [op, rlit]]): Pred[] => [
        { k: 'cmp', ref: refs.find((r) => r.name === columns[0])!, op: '=', lit },
        { k: 'cmp', ref: refs.find((r) => r.name === columns[1])!, op, lit: rlit },
      ],
    ),
  );
  return fc.oneof(
    { weight: 3, arbitrary: general },
    { weight: 2, arbitrary: viaIndex },
    ...(rangeCols.length > 0 ? [{ weight: 2, arbitrary: viaRange }] : []),
    ...viaPrefixRange.map((arbitrary) => ({ weight: 1, arbitrary })),
  );
}

export function updateArb(t: TableSpec, pool: Pool, subs: readonly SubSource[] = []): fc.Arbitrary<WriteQuery> {
  const refs = refsOf(t, false);
  // Any column but the join key's partner: SET on an *indexed* column moves that row's index entry, which is the point.
  const settable = t.columns.filter((c) => ['id', 'k', 'n', 's', 'r'].includes(c.name) && !(t.unique ?? []).includes(c.name));
  return fc
    .record({
      set: fc.uniqueArray(fc.constantFrom(...settable), { minLength: 1, maxLength: 2, selector: (c) => c.name }),
      where: writeWhereArb(t, refs, pool, subs),
    })
    .chain(({ set, where }) =>
      // Each assignment is a literal, or — a third of the time — arithmetic over the row's own columns
      // (`SET n = n + 1`). `n` only ever takes integer arithmetic; `r` may take `+ - *` over reals too.
      fc
        .tuple(
          ...set.map((c) =>
            fc.oneof(
              { weight: 2, arbitrary: literalArb(c.type).map((value) => ({ value, expr: undefined as Arith | undefined })) },
              ...(c.type === 'text'
                ? [{ weight: 1, arbitrary: textArb(refs, 1).map((expr) => ({ value: null as SqlValue, expr: expr })) }]
                : [{ weight: 3, arbitrary: arithArb(refs, { divide: c.type === 'int' }, 1).map((expr) => ({ value: null as SqlValue, expr: expr })) }]),
            ),
          ),
        )
        .map(
          (values): WriteQuery => ({
            kind: 'update',
            table: t.name,
            set: set.map((c, i) => ({ col: c.name, value: values[i].value, ...(values[i].expr ? { expr: values[i].expr } : {}) })),
            where,
          }),
        ),
    );
}

export function deleteArb(t: TableSpec, pool: Pool, subs: readonly SubSource[] = []): fc.Arbitrary<WriteQuery> {
  return writeWhereArb(t, refsOf(t, false), pool, subs).map((where): WriteQuery => ({ kind: 'delete', table: t.name, where }));
}

/* -------------------------------------------------------------------------- */
/* A session: the tables, up to three writes, then one read                    */
/* -------------------------------------------------------------------------- */

export interface Session {
  tables: TableSpec[];
  steps: Query[];
}

/** `q` with the `id` and `k` of each of its rows numbered for step `i`, so no two rows of a run share one. */
export function numberInsert(q: Extract<WriteQuery, { kind: 'insert' }>, i: number): Extract<WriteQuery, { kind: 'insert' }> {
  const names = q.columns ?? [...INSERT_COLUMNS];
  const fresh = (values: SqlValue[], row: number): SqlValue[] =>
    values.map((v, j) => (names[j] === 'id' ? 100 + i + 100 * row : names[j] === 'k' ? 200 + i + 100 * row : v));
  return { ...q, values: fresh(q.values, 0), ...(q.more ? { more: q.more.map((values, r) => fresh(values, r + 1)) } : {}) };
}

/** Numbers each INSERT's `id`/`k` from a serial no generated row uses (`id` ≤ 40, `k` ≤ 80). */
function number(steps: Query[]): Query[] {
  return steps.map((q, i) => {
    return q.kind === 'insert' ? numberInsert(q, i) : q;
  });
}

/** `t`, `u` and `w`: every statement targets `t` (or joins from it); `u` and `w` are join partners and subquery sources. */
export const tablesArb: fc.Arbitrary<[TableSpec, TableSpec, TableSpec]> = tableT.chain((t) =>
  tableU(t).chain((u) => tableW(u).map((w): [TableSpec, TableSpec, TableSpec] => [t, u, w])),
);

export const sessionArb = (final: 'select' | 'aggregate' | 'join' | 'join-aggregate' | 'compound' | 'derived' | 'correlated' | 'any' = 'any'): fc.Arbitrary<Session> =>
  tablesArb.chain(([t, u, w]) => {
    const pool = aliasAwarePool(poolOf([t, u, w]), t.name);
    // An `IN (subquery)` may read any of the three — `t` itself included, which is still uncorrelated.
    const subs = subSources([u, w, t], pool);
    // An `EXISTS` (plan.md §27.5 S1) reads a table the outer query does not have — or `t` itself under another name
    // (S7), which is how a subquery is correlated with its own table.
    const exists: SubSource[] = [
      ...subSources([u, w], pool),
      { table: SELF_EXISTS, source: t.name, refs: refsOf(t, false), pool: (ref) => pool({ name: ref.name, table: t.name }) },
    ];
    const write = fc.oneof(insertArb(t), updateArb(t, pool, subs), deleteArb(t, pool, subs));
    const read: fc.Arbitrary<ReadQuery> = (
      final === 'select'
        ? selectArb(t, pool, subs, exists)
        : final === 'aggregate'
          ? aggregateArb(t, pool, subs, exists)
          : final === 'join'
            ? joinArb(t, u, w, pool, subs, exists)
            : final === 'join-aggregate'
              ? joinAggregateArb(t, u, w, pool, subs, exists)
              : final === 'compound'
                ? compoundArb([t, u, w], pool)
                : final === 'derived'
                  ? derivedArb(t, u, pool, subs)
                  : final === 'correlated'
                    ? correlatedArb(t, u, w, pool)
                    : fc.oneof(
                    { weight: 4, arbitrary: selectArb(t, pool, subs, exists) },
                    { weight: 4, arbitrary: aggregateArb(t, pool, subs, exists) },
                    { weight: 4, arbitrary: joinArb(t, u, w, pool, subs, exists) },
                    { weight: 4, arbitrary: joinAggregateArb(t, u, w, pool, subs, exists) },
                    // Rarer here than the rest: compounds have a differential suite of their own (`sessionArb('compound')`),
                    // and every read kind added to this mix thins the others the coverage floors were measured on.
                    { weight: 1, arbitrary: compoundArb([t, u, w], pool) },
                  )
    ) as fc.Arbitrary<ReadQuery>;
    return fc
      .tuple(fc.array(write, { minLength: 0, maxLength: 3 }), read)
      .map(([writes, r]): Session => {
        // A correlated subquery that returns a column is keyed on `sq.id` to stay at one row: an UPDATE that sets `id`
        // could make two, where SQLite takes the first and QueryLens refuses (the unit tests check that refusal).
        const keyed = r.kind === 'correlated' && r.sub.pick.k === 'col';
        const kept = keyed ? writes.filter((q) => !(q.kind === 'update' && q.set.some((c) => c.col === 'id'))) : writes;
        return { tables: [t, u, w], steps: number([...kept, r]) };
      });
  });

/* -------------------------------------------------------------------------- */
/* Physical configuration                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The knobs that change *how* a query runs and must never change *what* it
 * returns: buffer size, page size, replacement policy, join algorithm,
 * aggregate strategy. Drawn per session so every physical strategy is checked
 * against SQLite, not just the defaults.
 */
export const optionsArb: fc.Arbitrary<EngineOptions> = fc
  .record({
    bufferFrames: fc.integer({ min: 3, max: 12 }),
    rowsPerPage: fc.integer({ min: 1, max: 6 }),
    policy: fc.constantFrom<ReplacementPolicyName>('lru', 'clock'),
    // `undefined` (plan.md §25.4 C5 slice 2) means the join algorithm is chosen by cost instead of forced — a
    // fifth physical strategy alongside the four explicit ones, and just as much in scope for "must never
    // change what a query returns" as any of them.
    joinStrategy: fc.constantFrom<JoinAlgorithm | undefined>('nested-loop', 'hash', 'sort-merge', 'index-nested-loop', undefined),
    aggregateStrategy: fc.constantFrom('hash', 'sort'),
    // How a correlated scalar subquery runs (plan.md §28.5 Q4): again per row, or unnested into a grouped LEFT JOIN —
    // the default, `undefined`, being the apply. Never `naive-unnest`, whose COUNT bug is the point of it.
    subqueryStrategy: fc.constantFrom<SubqueryStrategy | undefined>('apply', 'unnest', undefined),
    // How the indexes are built (plan.md §25.4 B3d): one entry at a time, or bulk-loaded and packed to a fill
    // factor. The trees differ in shape and never in what a query returns.
    indexBuild: fc.oneof(
      { weight: 2, arbitrary: fc.constant<IndexBuildOptions | undefined>(undefined) },
      { weight: 3, arbitrary: fc.constantFrom<IndexBuildOptions>({ method: 'bulk' }, { method: 'bulk', fillFactor: 0.75 }, { method: 'bulk', fillFactor: 0.5 }) },
    ),
  })
  .map(({ indexBuild, ...rest }): EngineOptions => (indexBuild ? { ...rest, indexBuild } : rest));
