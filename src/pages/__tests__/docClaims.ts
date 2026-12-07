import { DATASETS } from '../../engine/datasets.ts';
import type { DatasetId } from '../../engine/datasets.ts';
import { runQuery } from '../../engine/runQuery.ts';
import { PAGES } from './sitePages.ts';

/**
 * plan.md §29.5 W1: every place a docs page says something is *missing*, *not modelled* or *out of scope*, with a
 * probe for each thing it names. A probe holds while the thing is still missing; build the thing and its probe fails,
 * and the page has to say so. A place's text is kept here word for word (whitespace aside), so a page that gains a
 * new claim fails too until the claim has a probe — §29.3's question 11: does a test hold the claim?
 *
 * A claim no test can hold — a sentence about what a scripted model leaves out, a reason, a design — is listed as
 * `prose`, with why. A claim about what the engine does is not prose.
 */

/** What makes a claim true while the thing it names is still missing. */
export type Probe =
  /** Each statement is still refused, on `dataset` (`shop` when absent). */
  | { kind: 'refused'; sql: readonly string[]; dataset?: DatasetId }
  /** No app code (comments stripped, tests excluded) matches. */
  | { kind: 'absent'; code: RegExp }
  /** No page is served at the path. */
  | { kind: 'no-route'; path: string }
  /** Any other check: true while the claim holds. */
  | { kind: 'holds'; check: () => boolean }
  /** A claim no test can hold, and why. */
  | { kind: 'prose'; why: string };

export interface Claim {
  /** The words on the page that make the claim, as they appear in its text. */
  phrase: string;
  probes: readonly Probe[];
}

/** One place that claims: a course-map row's *What is missing* cell, a *Biggest holes* bullet, a `limits.mdx` passage. */
export interface ClaimingPlace {
  /** Where the text is: `course-map: <row>`, `course-map: biggest holes`, `limits: out of scope`, `limits: not yet`. */
  where: string;
  /** The place's text, whitespace collapsed. */
  text: string;
  claims: readonly Claim[];
}

// ------------------------------------------------------------------------------------------------- sources

/** The app's code, keyed by its path from the repository root (`src/engine/ssi.ts`). */
const SOURCES: Record<string, string> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(['../../engine/**/*.ts', '../../ui/**/*.{ts,tsx}', '../**/*.tsx', '!**/__tests__/**'], {
      query: '?raw',
      import: 'default',
      eager: true,
    }),
  ).map(([path, source]) => [path.startsWith('../../') ? `src/${path.slice(6)}` : `src/pages/${path.slice(3)}`, source]),
);

/** A source without its comments, so a comment that names what is missing does not count as building it. */
export const codeOf = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

/** The app files whose code matches. */
export function codeMatching(pattern: RegExp): string[] {
  return Object.entries(SOURCES)
    .filter(([, source]) => pattern.test(codeOf(source)))
    .map(([path]) => path);
}

const sourceOf = (suffix: string): string => {
  const hit = Object.entries(SOURCES).find(([path]) => path.endsWith(suffix));
  if (!hit) throw new Error(`no source ending ${suffix}`);
  return codeOf(hit[1]);
};

// ----------------------------------------------------------------------------------------- probe helpers

export const refusedBy = (probe: Extract<Probe, { kind: 'refused' }>): string[] =>
  probe.sql.filter((sql) => runQuery(sql, DATASETS[probe.dataset ?? 'shop'].make()).error === undefined);

export const routeExists = (path: string): boolean => PAGES.has(path);

const refused = (sql: readonly string[], dataset?: DatasetId): Probe => ({ kind: 'refused', sql, ...(dataset ? { dataset } : {}) });
const absent = (code: RegExp): Probe => ({ kind: 'absent', code });
const holds = (check: () => boolean): Probe => ({ kind: 'holds', check });
const prose = (why: string): Probe => ({ kind: 'prose', why });

/** The Playground is one session: one SQL box, and an isolation level is refused for want of another transaction. */
const ONE_SESSION: readonly Probe[] = [
  holds(() => (sourceOf('pages/PlaygroundPage.tsx').match(/<SqlEditor\b/g) ?? []).length === 1),
  refused(['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE']),
];

const NO_COLUMN_SCAN = absent(/['"]ColumnScan['"]/);
const BUSHY_ONLY_NESTED_LOOPS = holds(() =>
  /joins\.every\(\(j\) => [^;]*j\.algorithm === 'nested-loop'/.test(sourceOf('engine/planner/optimize.ts')),
);
const NO_TRIE = [{ kind: 'no-route', path: '/tools/trie' } as const, absent(/\b(radixTree|RadixTree|adaptiveRadix|TrieNode)\b/)];
const SQL_DECLINED = {
  correlatedIn: refused(['SELECT c.name FROM customers c WHERE c.id IN (SELECT o.customerId FROM orders o WHERE o.qty > c.id)']),
  window: refused(['SELECT name, ROW_NUMBER() OVER (ORDER BY id) FROM customers']),
  recursive: refused(['WITH RECURSIVE r AS (SELECT * FROM orders) SELECT * FROM r']),
  ddl: refused(['CREATE TABLE t (id INT)', 'DROP TABLE orders', 'ALTER TABLE orders ADD COLUMN x INT']),
};
const DISTRIBUTED = {
  paxos: [{ kind: 'no-route', path: '/tools/paxos' } as const, absent(/\b(paxos|Paxos)[A-Z]\w*|\b(Acceptor|PrepareRequest|ballotNumber)\b/)],
  threePhase: [{ kind: 'no-route', path: '/tools/3pc' } as const, absent(/\b(threePhase|ThreePhase|preCommit|PreCommit)\b/)],
  raftMembership: [absent(/\b(addServer|removeServer|jointConsensus|membershipChange)\b/i)],
  raftSnapshots: [absent(/\b(installSnapshot|InstallSnapshot|compactLog|logCompaction)\b/)],
  sloppy: [absent(/\b(hintedHandoff|HintedHandoff|sloppyQuorum|SloppyQuorum|hint(s|ed)?For)\b/)],
};

// -------------------------------------------------------------------------------------------- the places

export const CLAIMING_PLACES: readonly ClaimingPlace[] = [
  // The course map's *What is missing* column, row by row (a row whose cell is "—" claims nothing).
  {
    where: 'course-map: Relational model and algebra',
    text: 'Division; only the operators the engine executes',
    claims: [
      { phrase: 'Division', probes: [prose('SQL has no division operator to refuse; the double `NOT EXISTS` that expresses it runs, and the SQL row holds that')] },
      { phrase: 'only the operators the engine executes', probes: [prose('a statement of scope: the algebra view draws the plan the engine runs')] },
    ],
  },
  {
    where: 'course-map: SQL',
    text: 'Correlated `IN (subquery)`, window functions, recursive CTEs, DDL',
    claims: [
      { phrase: 'Correlated `IN (subquery)`', probes: [SQL_DECLINED.correlatedIn] },
      { phrase: 'window functions', probes: [SQL_DECLINED.window] },
      { phrase: 'recursive CTEs', probes: [SQL_DECLINED.recursive] },
      { phrase: 'DDL', probes: [SQL_DECLINED.ddl] },
    ],
  },
  {
    where: 'course-map: Storage: heap files and pages',
    text: 'Variable-length overflow, free-space maps',
    claims: [
      { phrase: 'Variable-length overflow', probes: [absent(/\b(overflowPage|OverflowPage|toast)\b/)] },
      { phrase: 'free-space maps', probes: [absent(/\b(freeSpaceMap|FreeSpaceMap|fsm)\b/)] },
    ],
  },
  {
    where: 'course-map: Memory management: the buffer pool',
    text: 'Pin/unpin contention between real concurrent queries',
    claims: [{ phrase: 'Pin/unpin contention between real concurrent queries', probes: ONE_SESSION }],
  },
  {
    where: 'course-map: Storage models and compression',
    text: 'The query engine itself still only ever stores and scans rows — the sandbox models columnar storage standalone, not wired into `EXPLAIN`/the Playground',
    claims: [{ phrase: 'only ever stores and scans rows', probes: [NO_COLUMN_SCAN] }],
  },
  {
    where: 'course-map: Tree indexes',
    text: 'Declaring a clustered table in the app: the engine has them, but no preset or editor field sets one',
    claims: [
      {
        phrase: 'no preset or editor field sets one',
        probes: [
          holds(() =>
            Object.values(DATASETS).every((spec) => Object.values(spec.make().tables).every((t) => t.clusteredKey === undefined)),
          ),
          holds(() => !/clustered/i.test(sourceOf('ui/SchemaEditor.tsx')) && !/clustered/i.test(sourceOf('ui/customDatabase.ts'))),
        ],
      },
    ],
  },
  {
    where: 'course-map: Filters, tries, vector indexes',
    text: 'Tries; vector indexes at real dimensionality and scale',
    claims: [
      { phrase: 'Tries', probes: NO_TRIE },
      { phrase: 'vector indexes at real dimensionality and scale', probes: [prose('a scale, not a mechanism: F6’s index is a teaching size by decision (plan.md §29.9)')] },
    ],
  },
  {
    where: 'course-map: Index concurrency',
    text: 'Concurrent queries in the Playground still never contest a latch',
    claims: [{ phrase: 'Concurrent queries in the Playground still never contest a latch', probes: ONE_SESSION }],
  },
  {
    where: 'course-map: Sorting and aggregation',
    text: 'Replacement-selection sorts',
    claims: [{ phrase: 'Replacement-selection sorts', probes: [absent(/\b(replacementSelection|ReplacementSelection|'replacement-selection')/)] }],
  },
  {
    where: 'course-map: Joins',
    text: 'Bushy plans run only when every join is a nested loop, the one algorithm the bushy search prices',
    claims: [{ phrase: 'Bushy plans run only when every join is a nested loop', probes: [BUSHY_ONLY_NESTED_LOOPS] }],
  },
  {
    where: 'course-map: Parallel execution',
    text: 'Real threads',
    claims: [{ phrase: 'Real threads', probes: [absent(/new (Shared)?Worker\(/)] }],
  },
  {
    where: 'course-map: Cost models and join ordering',
    text: 'Multi-column most-common values (`mcv`), so a dependency still assumes the values asked for go together; bushy plans run only under nested loops',
    claims: [
      {
        phrase: 'Multi-column most-common values (`mcv`)',
        probes: [refused(['CREATE STATISTICS s (mcv) ON department, office FROM employees'], 'employees')],
      },
      { phrase: 'bushy plans run only under nested loops', probes: [BUSHY_ONLY_NESTED_LOOPS] },
    ],
  },
  {
    where: 'course-map: Concurrency-control theory, timestamp ordering, MVCC',
    text: "SSI's refinements: page- and table-level marks, read-only safe snapshots, and refusing the pivot before its commit",
    claims: [
      { phrase: 'page- and table-level marks', probes: [holds(() => !/promot|escalat|page/i.test(sourceOf('engine/ssi.ts')))] },
      { phrase: 'read-only safe snapshots', probes: [absent(/\b(safeSnapshot|SafeSnapshot|DEFERRABLE)\b/)] },
      // A pivot is doomed only once an OUT beside it has committed, so a pivot whose OUT has not is let run.
      { phrase: 'refusing the pivot before its commit', probes: [holds(() => /if \(out\.commitAt === null\) continue;/.test(sourceOf('engine/ssi.ts')))] },
    ],
  },
  {
    where: 'course-map: Logging and recovery',
    text: 'One Playground session, so no concurrency during recovery; index pages are not logged but rebuilt from the heap',
    claims: [
      { phrase: 'One Playground session', probes: ONE_SESSION },
      {
        phrase: 'index pages are not logged but rebuilt from the heap',
        probes: [holds(() => !/\b(trees|indexPages|indexRecord)\b/.test(sourceOf('engine/recovery/engineLog.ts')))],
      },
    ],
  },
  {
    where: 'course-map: Distributed databases',
    text: "Sloppy quorums and hinted handoff; Raft's membership changes and snapshots; three-phase commit; Paxos",
    claims: [
      { phrase: 'Sloppy quorums and hinted handoff', probes: DISTRIBUTED.sloppy },
      { phrase: "Raft's membership changes and snapshots", probes: [...DISTRIBUTED.raftMembership, ...DISTRIBUTED.raftSnapshots] },
      { phrase: 'three-phase commit', probes: DISTRIBUTED.threePhase },
      { phrase: 'Paxos', probes: DISTRIBUTED.paxos },
    ],
  },

  // The course map's *The biggest holes*, bullet by bullet.
  {
    where: 'course-map: biggest holes',
    text: '- **Some mechanisms are models beside the engine, not inside it.** Column storage is a sandbox the query engine never uses; the Playground runs one query at a time, so its locks and latches never wait; and the Playground is one session — its `BEGIN` and `ROLLBACK` run on the log, but two transactions sharing a table live in [Transaction schedules](/tools/schedule). Each tool is honest about this on its own page and in [the engine limits](/docs/reference/limits).',
    claims: [
      { phrase: 'Column storage is a sandbox the query engine never uses', probes: [NO_COLUMN_SCAN] },
      { phrase: 'so its locks and latches never wait', probes: ONE_SESSION },
      { phrase: 'the Playground is one session', probes: ONE_SESSION },
    ],
  },
  {
    where: 'course-map: biggest holes',
    text: "- **Distributed databases stop at partitioning, two-phase commit, Raft, replication with quorums, and a distributed join.** Paxos, three-phase commit, Raft's membership changes and snapshots, and sloppy quorums with hinted handoff are not here.",
    claims: [
      { phrase: 'Paxos', probes: DISTRIBUTED.paxos },
      { phrase: 'three-phase commit', probes: DISTRIBUTED.threePhase },
      { phrase: "Raft's membership changes and snapshots", probes: [...DISTRIBUTED.raftMembership, ...DISTRIBUTED.raftSnapshots] },
      { phrase: 'sloppy quorums with hinted handoff', probes: DISTRIBUTED.sloppy },
    ],
  },
  {
    where: 'course-map: biggest holes',
    text: '- **SQL stops short of a full course.** No window functions, no recursive CTEs, no DDL, and no correlated `IN (subquery)`.',
    claims: [
      { phrase: 'No window functions', probes: [SQL_DECLINED.window] },
      { phrase: 'no recursive CTEs', probes: [SQL_DECLINED.recursive] },
      { phrase: 'no DDL', probes: [SQL_DECLINED.ddl] },
      { phrase: 'no correlated `IN (subquery)`', probes: [SQL_DECLINED.correlatedIn] },
    ],
  },
  {
    where: 'course-map: biggest holes',
    text: '- **Tries** are absent.',
    claims: [{ phrase: '**Tries** are absent', probes: NO_TRIE }],
  },

  // `limits.mdx`'s *What's out of scope entirely*.
  {
    where: 'limits: out of scope',
    text: "Subqueries in four places only: `IN (SELECT …)` (uncorrelated, plan.md §25.4 C3), `[NOT] EXISTS` (plan.md §27.5 S1 — correlated through one equality, as a semi- or anti-join), a scalar subquery used as a value (S6, and correlated through one equality in a SELECT's list or `WHERE`, §28.5 Q4), and a subquery in `FROM` or a `WITH` query (§28.5 Q3, not recursive). No correlated `IN (subquery)`. A SELECT list may not name one column twice (`SELECT n, n`): a result row is keyed by column name, so the second would overwrite the first. No `USING` or `NATURAL` join. The Playground is one session: its `BEGIN`, `COMMIT` and `ROLLBACK` run on the engine's log (turned on in its *Durability* dialog), but two transactions sharing a table live in [Transaction schedules](/tools/schedule), so there is no real concurrency there (the Locks panel is visual only). `INTERSECT ALL` and `EXCEPT ALL` are also not accepted. These are deliberate exclusions for this release, not bugs — see the parser's own error messages in [Supported SQL](/docs/reference/sql) for exactly which keywords are recognised and rejected.",
    claims: [
      {
        phrase: 'Subqueries in four places only',
        probes: [
          refused([
            'SELECT name FROM customers WHERE id = ANY (SELECT customerId FROM orders)',
            'SELECT name FROM customers ORDER BY (SELECT MAX(id) FROM orders)',
          ]),
        ],
      },
      { phrase: 'No correlated `IN (subquery)`', probes: [SQL_DECLINED.correlatedIn] },
      { phrase: 'may not name one column twice (`SELECT n, n`)', probes: [refused(['SELECT name, name FROM customers'])] },
      {
        phrase: 'No `USING` or `NATURAL` join',
        probes: [
          refused([
            'SELECT * FROM orders JOIN customers USING (id)',
            'SELECT * FROM orders NATURAL JOIN customers',
          ]),
        ],
      },
      { phrase: 'The Playground is one session', probes: ONE_SESSION },
      { phrase: 'the Locks panel is visual only', probes: ONE_SESSION },
      {
        phrase: '`INTERSECT ALL` and `EXCEPT ALL` are also not accepted',
        probes: [
          refused([
            'SELECT id FROM customers INTERSECT ALL SELECT customerId FROM orders',
            'SELECT id FROM customers EXCEPT ALL SELECT customerId FROM orders',
          ]),
        ],
      },
    ],
  },

  // `limits.mdx`'s bullets that begin **Not**.
  {
    where: 'limits: not yet',
    text: "- **Not in a set operation, and not inside `IN`, `EXISTS` or another subquery used as a value's `FROM`**, though a scalar subquery may have one. No `RECURSIVE`; no `WITH` before `INSERT`, `UPDATE`, `DELETE` or a `UNION`.",
    claims: [
      {
        phrase: 'Not in a set operation',
        probes: [refused(['SELECT id FROM (SELECT id FROM customers) c UNION SELECT id FROM products'])],
      },
      {
        phrase: 'not inside `IN`, `EXISTS`',
        probes: [
          refused([
            'SELECT name FROM customers WHERE id IN (SELECT c FROM (SELECT customerId AS c FROM orders) x)',
            'SELECT name FROM customers WHERE EXISTS (SELECT * FROM (SELECT customerId FROM orders) x)',
          ]),
        ],
      },
      { phrase: 'No `RECURSIVE`', probes: [SQL_DECLINED.recursive] },
      {
        phrase: 'no `WITH` before `INSERT`, `UPDATE`, `DELETE` or a `UNION`',
        probes: [
          refused([
            'WITH x AS (SELECT * FROM orders) DELETE FROM orders WHERE id = 1',
            'WITH x AS (SELECT id FROM orders) SELECT id FROM x UNION SELECT id FROM customers',
          ]),
        ],
      },
    ],
  },
  {
    where: 'limits: not yet',
    text: '- **Not modelled:** contention for the shared queue (taking a morsel costs the same however many workers want one), contention for a shared hash table\'s buckets, the memory each partial result or run takes, caches, a sort\'s spills to disk, and a merge split between workers (by ranges of the sort key). The morsel section refuses a join, `ORDER BY` or `LIMIT` rather than run one serially in disguise; the sort and join sections take their own shapes.',
    claims: [
      {
        phrase: '**Not modelled:**',
        probes: [prose('what the parallel tool’s scripted model leaves out, a model beside the engine whose own page says the same')],
      },
    ],
  },
  {
    where: 'limits: not yet',
    text: "- **Not yet:** the scan that measures the dead versions' cost is a reference string of their pages, not the executor reading them (it does not skip invisible tuples, and the index has no entries for dead versions), and a wait for another session's uncommitted row on a `UNIQUE` key — a duplicate is rejected at once, where a real engine would wait to find out whether the other insert commits. The predicate lock is a *toy*: it matches a `WHERE` against the rows a write would add, which is enough for these tables; next-key locks are the real thing, and replace it where they are on. An upgrade from S to X is granted to a sole holder ahead of anyone queued for X, where InnoDB queues it and may call the pair a deadlock.",
    claims: [
      {
        phrase: 'a reference string of their pages, not the executor reading them',
        probes: [holds(() => !/\b(isVisible|visibleTo|skipInvisible)\b/.test(sourceOf('engine/exec/operators.ts')))],
      },
      {
        phrase: 'a duplicate is rejected at once',
        probes: [prose('how the schedule tool’s model answers a duplicate key; N1 makes a second session wait on one in the engine and rewrites this')],
      },
      { phrase: 'The predicate lock is a *toy*', probes: [prose('a description of a model beside the engine, with its reason')] },
      { phrase: 'An upgrade from S to X is granted to a sole holder', probes: [prose('a rule of the schedule tool’s lock manager, held by its own tests')] },
    ],
  },
  {
    where: 'limits: not yet',
    text: '- **Not yet, and not modelled:** concurrent transactions *during* recovery (the machine is down until it finishes); a second Playground session; and any storage but whole-page writes. There are no savepoints.',
    claims: [
      { phrase: 'concurrent transactions *during* recovery', probes: [prose('a design: the machine is down until recovery finishes, as the dialog draws it')] },
      { phrase: 'a second Playground session', probes: ONE_SESSION },
      { phrase: 'any storage but whole-page writes', probes: [prose('a design: a page goes to disk whole, so torn pages do not arise')] },
      { phrase: 'There are no savepoints', probes: [refused(['SAVEPOINT a', 'ROLLBACK TO SAVEPOINT a'])] },
    ],
  },
];
