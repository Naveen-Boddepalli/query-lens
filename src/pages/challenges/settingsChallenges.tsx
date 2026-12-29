import type { ReactNode } from 'react';

/**
 * The challenges for the sort, the hash join, the join order, the slotted page, hash indexes, the LSM tree, columnar
 * layouts, latch crabbing, the trie and the vector index — and for the older sandboxes: the buffer pool, the planner's rules,
 * the B+Tree and the isolation matrix. Not queries and not scripts: the player sets a few things — the same ones the
 * tool itself takes — and the check is a predicate over what the tool's own driver makes of them.
 *
 * This file is only the list, and imports nothing of any driver, for the reason `scriptChallenges.tsx` does not:
 * the challenge index should not carry eight drivers to list ten titles. The checks are one module per tool in
 * `settings/`, and the reading and running in `settingsRunner.ts`; a challenge loads its own tool's module when it
 * is opened, and no other. A control's range is written here and held against the
 * tool's own limits in `__tests__/settingsChallenges.test.ts` — a setting a tool does not accept opens it at its
 * default, so the ranges must not drift.
 */

export type Control =
  | { kind: 'number'; key: string; label: string; min: number; max: number; note?: string }
  | { kind: 'select'; key: string; label: string; options: readonly { value: string; label: string }[] }
  /** Free text, such as a page-reference string; at most `max` characters. */
  | { kind: 'text'; key: string; label: string; max: number }
  /** Any subset of `options`, kept as their values joined by commas. */
  | { kind: 'checks'; key: string; label: string; options: readonly { value: string; label: string }[] };

export type SettingsTool =
  | 'sort'
  | 'hash-join'
  | 'join-order'
  | 'histograms'
  | 'parallel'
  | 'partitioning'
  | 'two-phase-commit'
  | 'raft'
  | 'replication'
  | 'page'
  | 'hash-index'
  | 'lsm'
  | 'columnar'
  | 'latch-crabbing'
  | 'trie'
  | 'vector-index'
  | 'buffer-pool'
  | 'planner'
  | 'btree'
  | 'isolation';

export interface SettingsChallenge {
  id: string;
  title: string;
  /** Which group of the challenge index it sits in. */
  group: 'storage' | 'transactions';
  /** The tool whose driver runs the settings, and whose page the solved run links to. */
  tool: SettingsTool;
  brief: ReactNode;
  hint: ReactNode;
  /** What passing takes, in one line, shown beside a miss. */
  needs: string;
  controls: readonly Control[];
  /** The values the form opens on — a setting that runs and does not pass yet. */
  starter: Readonly<Record<string, string>>;
  /** The wrong belief this challenge exists to correct, shown once it is solved (plan.md §G3). */
  misconception: ReactNode;
}

const code = (text: string) => <code className="font-mono">{text}</code>;

const STRATEGY = {
  kind: 'select',
  key: 'strategy',
  label: 'Compaction',
  options: [
    { value: 'leveled', label: 'Leveled' },
    { value: 'tiered', label: 'Tiered' },
  ],
} as const;

const POLICIES = [
  { value: 'lru', label: 'LRU' },
  { value: 'clock', label: 'Clock sweep' },
  { value: 'fifo', label: 'FIFO' },
  { value: 'second-chance', label: 'Second-chance' },
  { value: 'optimal', label: 'Optimal (Bélády)' },
  { value: 'midpoint', label: 'Midpoint LRU (InnoDB)' },
  { value: 'lru-k', label: 'LRU-2 (scan-resistant)' },
  { value: 'two-q', label: '2Q (scan-resistant)' },
] as const;

const RULES = [
  { value: 'constant-folding', label: 'constant-folding' },
  { value: 'predicate-pushdown', label: 'predicate-pushdown' },
  { value: 'product-to-join', label: 'product-to-join' },
  { value: 'join-predicate-pushdown', label: 'join-predicate-pushdown' },
  { value: 'join-algorithm-selection', label: 'join-algorithm-selection' },
  { value: 'bushy-join', label: 'bushy-join' },
  { value: 'index-selection', label: 'index-selection' },
  { value: 'range-index-selection', label: 'range-index-selection' },
  { value: 'index-only-scan', label: 'index-only-scan' },
] as const;

const ANOMALIES = [
  { value: 'G0', label: 'G0 Write cycles' },
  { value: 'G1a', label: 'G1a Aborted reads' },
  { value: 'G1b', label: 'G1b Intermediate reads' },
  { value: 'G1c', label: 'G1c Circular information flow' },
  { value: 'OTV', label: 'OTV Observed transaction vanishes' },
  { value: 'PMP', label: 'PMP Predicate-many-preceders' },
  { value: 'P4', label: 'P4 Lost update' },
  { value: 'G-single', label: 'G-single Read skew' },
  { value: 'G2-item', label: 'G2-item Write skew' },
  { value: 'G2', label: 'G2 Anti-dependency cycles' },
] as const;

const TABLES = [
  { value: 'departments', label: 'departments' },
  { value: 'projects', label: 'projects' },
  { value: 'employees', label: 'employees' },
  { value: 'timesheets', label: 'timesheets' },
] as const;

export const SETTINGS_CHALLENGES: SettingsChallenge[] = [
  {
    id: 'one-merge-pass',
    title: 'Sort in a single merge pass',
    group: 'storage',
    tool: 'sort',
    brief: (
      <>
        An external merge sort writes sorted runs and then merges them, pass after pass, until one run is left. Choose
        the number of records, the records on a page and the buffer pages so that at least 48 records are sorted with{' '}
        <strong>exactly one</strong> merge pass.
      </>
    ),
    hint: (
      <>
        One merge pass can combine as many runs as there are buffer pages less one. Pass 0 makes one run for every
        buffer-pool-full of records, so more pages, or more records to a page, mean fewer runs to merge.
      </>
    ),
    needs: 'at least 48 records, and exactly one merge pass',
    controls: [
      { kind: 'number', key: 'n', label: 'Records', min: 6, max: 64 },
      { kind: 'number', key: 'page', label: 'Records per page', min: 2, max: 4 },
      { kind: 'number', key: 'mem', label: 'Buffer pages', min: 3, max: 6 },
    ],
    starter: { n: '64', page: '2', mem: '3' },
    misconception: (
      <>
        An external sort is one read and one write of the data, and memory only changes how quickly. Its cost is a number
        of passes, and memory sets the number: too few buffer pages leave more runs than one merge can take, and every
        extra pass reads and writes every page again.
      </>
    ),
  },
  {
    id: 'longer-runs-fewer-passes',
    title: 'Save a merge pass without more memory',
    group: 'storage',
    tool: 'sort',
    brief: (
      <>
        This sort has <strong>three</strong> buffer pages and will get no more, so it can only merge two runs at a time.
        Sort at least 56 shuffled records in <strong>at most two</strong> merge passes.
      </>
    ),
    hint: (
      <>
        Two passes of two-way merging can take four runs at most. Loading and sorting makes runs of exactly one memory,
        and even with four records to a page that is five runs. Pass 0 has another way to make them.
      </>
    ),
    needs: 'at least 56 records, and at most two merge passes',
    controls: [
      { kind: 'number', key: 'n', label: 'Records', min: 6, max: 64 },
      { kind: 'number', key: 'page', label: 'Records per page', min: 2, max: 4 },
      {
        kind: 'select',
        key: 'runs',
        label: 'Run generation',
        options: [
          { value: 'load-sort', label: 'Load and sort' },
          { value: 'replacement', label: 'Replacement selection' },
        ],
      },
    ],
    starter: { n: '56', page: '4', runs: 'load-sort' },
    misconception: (
      <>
        A run cannot be longer than memory. It can: a record leaves memory as soon as it is written, and its place goes
        to the next one, which often still fits the same run. On random records replacement selection&rsquo;s runs
        average twice the memory.
      </>
    ),
  },
  {
    id: 'more-memory-more-io',
    title: 'Give a join more memory and make it slower',
    group: 'storage',
    tool: 'hash-join',
    brief: (
      <>
        More memory should never make a join cost more. Find a join of two key lists, a page size and a number of
        buffer pages where a Grace hash join given <strong>one more</strong> buffer page does <strong>more</strong>{' '}
        page I/O than it does with the number you chose.
      </>
    ),
    hint: (
      <>
        Look at where the two costs differ. Partitioning reads and writes every page whatever the number of partitions;
        what changes is how many partly filled pages the build and probe phase then has to read.
      </>
    ),
    needs: 'more total page I/O with one more buffer page than with the number chosen',
    controls: [
      { kind: 'number', key: 'build', label: 'Build keys', min: 6, max: 24 },
      { kind: 'number', key: 'probe', label: 'Probe keys', min: 6, max: 32 },
      { kind: 'number', key: 'page', label: 'Keys per page', min: 2, max: 4 },
      { kind: 'number', key: 'mem', label: 'Buffer pages (then one more)', min: 3, max: 5 },
    ],
    starter: { build: '12', probe: '20', page: '2', mem: '5' },
    misconception: (
      <>
        More memory never makes a hash join slower. One more buffer page is one more partition, and every partition is read
        back in whole pages, the last of them partly empty. The partitioning cost is the same; the reading back can cost
        a page or two more.
      </>
    ),
  },
  {
    id: 'cheapest-order',
    title: 'Pick the join order',
    group: 'storage',
    tool: 'join-order',
    brief: (
      <>
        Four tables, three join predicates, and every order returns the same rows. Choose the order — first table to
        last — whose estimated cost is within 5% of the cheapest one the search finds.
      </>
    ),
    hint: (
      <>
        Look at the sizes in the tool: {code('timesheets')} is far the biggest, and it hangs off {code('employees')}{' '}
        alone. A table that is joined early multiplies every join after it; which table is best left until the end?
      </>
    ),
    needs: 'an order within 5% of the cheapest, and each table exactly once',
    controls: [
      { kind: 'select', key: 'first', label: 'First', options: TABLES },
      { kind: 'select', key: 'second', label: 'Second', options: TABLES },
      { kind: 'select', key: 'third', label: 'Third', options: TABLES },
      { kind: 'select', key: 'fourth', label: 'Fourth', options: TABLES },
    ],
    starter: { first: 'departments', second: 'projects', third: 'employees', fourth: 'timesheets' },
    misconception: (
      <>
        Join the tables in the order the query names them, or smallest first. Any order returns the same rows; the order
        decides how big the intermediate results get. The cheapest orders here all finish on {code('projects')} — the
        written order joins it second, and pays for it in every join after.
      </>
    ),
  },
  {
    id: 'enough-buckets',
    title: 'Enough buckets for the gap',
    group: 'storage',
    tool: 'histograms',
    brief: (
      <>
        On the clustered column, {code('v BETWEEN 500 AND 2000')} lies in the gap between two dense bands: 29 rows. With
        the default ten buckets the planner estimates 199. Choose a bucket count for {code('ANALYZE … WITH n BUCKETS')},
        no more than 50, that brings the estimate within 1.5× of the truth.
      </>
    ),
    hint: (
      <>
        The tool&rsquo;s sweep tries 1, 2, 5, 10, 20, 50 and 100, and 50 is not good enough — 2.33×. The q-error is not a
        smooth curve in the bucket count: where the bucket boundaries fall decides it. Try counts in the forties.
      </>
    ),
    needs: 'a bucket count of at most 50 with a q-error of at most 1.5',
    controls: [{ kind: 'number', key: 'buckets', label: 'Buckets', min: 1, max: 100 }],
    starter: { buckets: '10' },
    misconception: (
      <>
        More buckets always give a better estimate. Usually — but 50 buckets miss by 2.33× where 46 come within 1.5×,
        because each count moves every boundary, and a boundary inside the gap decides how much of a dense band the
        planner smears across it.
      </>
    ),
  },
  {
    id: 'outrun-the-slow-worker',
    title: 'Outrun the slow worker',
    group: 'storage',
    tool: 'parallel',
    brief: (
      <>
        Four workers total the transactions by status, and the fourth is three times slower than the rest. Alone, one
        worker takes 3,750 ticks. Choose how the morsels are handed out, and how many pages each holds, so the four
        finish at least three times sooner.
      </>
    ),
    hint: (
      <>
        Static ranges give the slow worker a quarter of the table and make the others wait for it. A shared queue keeps
        everyone busy, but most of what a worker reads then lives in another&rsquo;s memory. What would let a worker read
        its own pages first, and help only at the end?
      </>
    ),
    needs: 'a speedup of at least 3×',
    controls: [
      {
        kind: 'select',
        key: 'dispatch',
        label: 'Dispatch',
        options: [
          { value: 'static', label: 'Static ranges' },
          { value: 'shared', label: 'Shared queue' },
          { value: 'stealing', label: 'Work stealing' },
        ],
      },
      { kind: 'number', key: 'morsel', label: 'Pages per morsel', min: 1, max: 64 },
    ],
    starter: { dispatch: 'static', morsel: '16' },
    misconception: (
      <>
        Splitting the work evenly is what makes it parallel. An even split is even in pages, not in time: a slow worker,
        or rows that cluster on some pages, leaves the others idle. Morsels, handed out as workers come free, even it out —
        and stealing does it while keeping most reads local.
      </>
    ),
  },
  {
    id: 'meet-the-rows',
    title: 'Bring the rows together',
    group: 'storage',
    tool: 'parallel',
    brief: (
      <>
        Three joins, each run by eight workers: 200 employees with 5,000 timesheets, 2,000 orders with 3,000 payments,
        and 30 projects with 200 employees on a department key with five values. For each, choose the exchange that
        finishes sooner: broadcast the smaller side to every worker, or repartition both sides on the join key.
      </>
    ),
    hint: (
      <>
        A broadcast moves the smaller side once per worker; a repartition moves most of both sides once. And a key with
        five values can only ever fill five of eight workers.
      </>
    ),
    needs: 'the faster exchange for all three joins',
    controls: [
      { kind: 'select', key: 'smallBig', label: 'Small with big', options: [
          { value: 'broadcast', label: 'Broadcast the smaller side' },
          { value: 'repartition', label: 'Repartition both' },
        ] },
      { kind: 'select', key: 'bigBig', label: 'Big with big', options: [
          { value: 'broadcast', label: 'Broadcast the smaller side' },
          { value: 'repartition', label: 'Repartition both' },
        ] },
      { kind: 'select', key: 'fiveKeys', label: 'Five keys', options: [
          { value: 'broadcast', label: 'Broadcast the smaller side' },
          { value: 'repartition', label: 'Repartition both' },
        ] },
    ],
    starter: { smallBig: 'repartition', bigBig: 'repartition', fiveKeys: 'repartition' },
    misconception: (
      <>
        Repartitioning is the parallel way to join. It is one way: it moves almost every row once, which is cheap only
        when both sides are big, and it can never spread a key with few values over more workers than it has values. A
        small side is cheaper to copy to everyone.
      </>
    ),
  },
  {
    id: 'efficiency-floor',
    title: 'Where a worker stops paying',
    group: 'storage',
    tool: 'parallel',
    brief: (
      <>
        The transactions totalled by account — 40 groups — by full-speed workers stealing morsels of 16 pages. A
        worker&rsquo;s efficiency is the speedup divided by the number of workers: 100% if every worker counts in full.
        What is the most workers, one to eight, at which every one is still at least 80% efficient?
      </>
    ),
    hint: (
      <>
        Compare&rsquo;s <em>Serial vs. parallel</em> mode runs this query on one to eight workers. Each worker meets all 40
        accounts, so the merge at the end has one more partial result to fold in for every worker you add.
      </>
    ),
    needs: 'the largest number of workers still at least 80% efficient',
    controls: [{ kind: 'number', key: 'workers', label: 'Workers', min: 1, max: 8 }],
    starter: { workers: '8' },
    misconception: (
      <>
        Twice the workers, half the time. Only while nothing grows with the workers: here the merge does, one partial
        result per worker, and dispatching and the last uneven morsels add their share — past four workers each new one
        is worth less than four fifths of the first.
      </>
    ),
  },
  {
    id: 'grow-without-churn',
    title: 'Grow without the churn',
    group: 'storage',
    tool: 'partitioning',
    brief: (
      <>
        The transactions preset&rsquo;s 3,000 rows are partitioned by {code('id')} over four nodes, and a fifth joins. Choose
        a scheme, and for consistent hashing how many points each node gets on the ring, so that at most a quarter of the
        rows move and the five nodes end up within a fifth of even (skew at most 1.2).
      </>
    ),
    hint: (
      <>
        Hash partitioning changes every row&rsquo;s remainder when the divisor changes. Range partitioning moves little, but
        splits one range and leaves two nodes half-full. On a ring, a node with few points owns a few long arcs; with many,
        many short ones.
      </>
    ),
    needs: 'at most 750 rows moved, and a skew of at most 1.2 after',
    controls: [
      {
        kind: 'select',
        key: 'scheme',
        label: 'Scheme',
        options: [
          { value: 'hash', label: 'Hash' },
          { value: 'range', label: 'Range' },
          { value: 'consistent', label: 'Consistent hashing' },
        ],
      },
      { kind: 'number', key: 'virtual', label: 'Virtual nodes each', min: 1, max: 64 },
    ],
    starter: { scheme: 'hash', virtual: '1' },
    misconception: (
      <>
        An even spread is all a partitioning scheme needs. All three can spread rows evenly; what tells them apart is
        what a change costs. Hash moves nearly everything, range moves little but unevenly, and consistent hashing moves
        about one node&rsquo;s fair share — once each node has enough points on the ring.
      </>
    ),
  },
  {
    id: 'join-in-place',
    title: 'Join in place',
    group: 'storage',
    tool: 'partitioning',
    brief: (
      <>
        2,000 orders and 3,000 payments over four nodes, joined on {code('orders.id = payments.orderId')}. Choose how to
        partition each table so the join sends no rows over the network at all.
      </>
    ),
    hint: (
      <>
        Rows with the same key must meet on one node. They already do when both tables put a key on a node by the same
        function of it — which column must each table be partitioned by, and which schemes put equal keys in the same
        place?
      </>
    ),
    needs: 'a co-located join: no rows over the network',
    controls: [
      {
        kind: 'select',
        key: 'orders',
        label: 'Orders partitioned by',
        options: [
          { value: 'hash-id', label: 'hash of id' },
          { value: 'hash-customer', label: 'hash of customer' },
          { value: 'range-id', label: 'ranges of id' },
          { value: 'consistent-id', label: 'the ring, by id' },
        ],
      },
      {
        kind: 'select',
        key: 'payments',
        label: 'Payments partitioned by',
        options: [
          { value: 'hash-id', label: 'hash of its own id' },
          { value: 'hash-orderId', label: 'hash of orderId' },
          { value: 'range-orderId', label: 'ranges of orderId' },
          { value: 'consistent-orderId', label: 'the ring, by orderId' },
        ],
      },
    ],
    starter: { orders: 'hash-id', payments: 'hash-id' },
    misconception: (
      <>
        Partitioning both tables evenly is enough for a cheap join. Even is not aligned: unless both are spread by the same
        function of their join columns, every order&rsquo;s payments are somewhere else, and the join pays to bring them
        together — a broadcast per node, or a shuffle of most rows.
      </>
    ),
  },
  {
    id: 'commit-after-the-wait',
    title: 'Commit after the wait',
    group: 'transactions',
    tool: 'two-phase-commit',
    brief: (
      <>
        Three participants, every one voting yes. Crash the coordinator somewhere in the protocol, and bring it back
        after some ticks, so that the participants spend at least ten ticks in doubt — voted, locks held, not yet told —
        and still all commit in the end.
      </>
    ),
    hint: (
      <>
        After a crash, the coordinator decides by what its log says. Which crash leaves COMMIT in the log, and which
        leaves nothing — so that recovery presumes abort?
      </>
    ),
    needs: 'every participant committed, after at least 10 ticks in doubt',
    controls: [
      {
        kind: 'select',
        key: 'crash',
        label: 'The coordinator crashes',
        options: [
          { value: 'none', label: 'never' },
          { value: 'before-prepare', label: 'before sending PREPARE' },
          { value: 'after-prepare', label: 'after sending PREPARE' },
          { value: 'after-votes', label: 'with every vote in, before deciding' },
          { value: 'after-decision', label: 'after logging COMMIT, before sending it' },
          { value: 'after-first-commit', label: 'after sending COMMIT to the first participant' },
        ],
      },
      { kind: 'number', key: 'recover', label: 'Ticks until it recovers (0: never)', min: 0, max: 40 },
    ],
    starter: { crash: 'after-votes', recover: '10' },
    misconception: (
      <>
        A participant that voted yes has committed. It has only promised to: until the coordinator writes COMMIT, the
        transaction can still abort — a crash a moment before that write ends in abort, a moment after in commit, and the
        participants wait the same either way.
      </>
    ),
  },
  {
    id: 'lost-in-the-minority',
    title: 'Lost in the minority',
    group: 'transactions',
    tool: 'raft',
    brief: (
      <>
        Five Raft servers, seed 1: server 2 is elected leader of term 1 at tick 15, and the client sends eight commands,
        one every five ticks from tick 30. Cut some servers off from the rest for a while, so that a leader accepts at
        least one command that is then lost — without any committed entry ever being lost.
      </>
    ),
    hint: (
      <>
        An entry is committed only once a majority holds it. Which leader could go on taking commands while unable to
        reach a majority — and what happens to those entries when it hears from the other side?
      </>
    ),
    needs: 'a command a leader accepted that ends up in no log, and every safety property intact',
    controls: [
      {
        kind: 'select',
        key: 'side',
        label: 'Cut off',
        options: [
          { value: '4', label: 'server 4' },
          { value: '1', label: 'server 1' },
          { value: '2', label: 'server 2' },
          { value: '12', label: 'servers 1 and 2' },
          { value: '345', label: 'servers 3, 4 and 5' },
        ],
      },
      {
        kind: 'select',
        key: 'window',
        label: 'For',
        options: [
          { value: 'early', label: 'ticks 10 to 25' },
          { value: 'middle', label: 'ticks 40 to 90' },
          { value: 'late', label: 'ticks 100 to 140' },
        ],
      },
    ],
    starter: { side: '4', window: 'middle' },
    misconception: (
      <>
        A leader that accepted a command has stored it. It has written it to its own log; until a majority holds the
        entry, it is not committed, and a leader on the minority side of a partition will see it replaced. Raft never
        loses a committed entry — the client is only told a command is done once it is committed.
      </>
    ),
  },
  {
    id: 'lose-what-was-acknowledged',
    title: 'Lose what was acknowledged',
    group: 'transactions',
    tool: 'replication',
    brief: (
      <>
        A leader, N0, and three followers; the client writes {code('x')} every six ticks from tick 11, and the leader ships
        its log every two. Choose when a write is acknowledged and one thing that goes wrong, so that the cluster loses{' '}
        <strong>at least two writes the client was told were done</strong>.
      </>
    ),
    hint: (
      <>
        A crashed leader stops taking writes, so it can catch at most the one it has not shipped yet. Which failure leaves
        the leader running — and sure it is still the leader — while the others pick a new one?
      </>
    ),
    needs: 'two or more acknowledged writes that no node holds at the end',
    controls: [
      {
        kind: 'select',
        key: 'mode',
        label: 'Acknowledge a write',
        options: [
          { value: 'async', label: 'asynchronously: when the leader has it' },
          { value: 'semi-sync', label: 'semi-synchronously: when one follower has it too' },
          { value: 'sync', label: 'synchronously: when every follower has it' },
        ],
      },
      {
        kind: 'select',
        key: 'failure',
        label: 'What goes wrong',
        options: [
          { value: 'leader-crash', label: 'the leader crashes' },
          { value: 'leader-cut', label: 'the leader is cut off from the others' },
          { value: 'follower-crash', label: 'follower N2 crashes' },
          { value: 'follower-cut', label: 'follower N2 is cut off' },
        ],
      },
      { kind: 'number', key: 'from', label: 'From tick', min: 1, max: 110 },
      { kind: 'number', key: 'to', label: 'Until tick', min: 1, max: 110, note: 'at least one after the start' },
    ],
    starter: { mode: 'async', failure: 'leader-crash', from: '42', to: '75' },
    misconception: (
      <>
        A write the database acknowledged is safe. Acknowledged asynchronously, it is only on the leader — and a leader cut
        off from its followers does not know it has been replaced, so it goes on acknowledging writes no other node will
        ever have. Waiting for a follower before saying yes is what makes the acknowledgement mean something.
      </>
    ),
  },
  {
    id: 'tightest-page',
    title: 'Find the smallest page that holds the rows',
    group: 'storage',
    tool: 'page',
    brief: (
      <>
        A slotted page has a header, a slot array and the tuples, which have headers of their own. Choose a page of{' '}
        {code('users')} and a page size in bytes so that the page is full: <strong>every row fits and no byte is left
        over</strong>.
      </>
    ),
    hint: (
      <>
        The inspector reports the bytes used and the bytes free. A page that is too small says overflow; one that is too
        big has free bytes. The answer is the size that sits exactly between.
      </>
    ),
    needs: 'a page size with no overflow and no free bytes',
    controls: [
      { kind: 'number', key: 'page', label: 'Heap page', min: 0, max: 11 },
      { kind: 'number', key: 'bytes', label: 'Page size in bytes', min: 128, max: 16384 },
    ],
    starter: { page: '0', bytes: '4096' },
    misconception: (
      <>
        A page holds exactly its rows&apos; data. About a third of one of these is not the rows at all: the 24-byte
        header, the four-byte slot for each row and the eight-byte header on each tuple come out of the same page, which
        is why a page holds fewer rows than its size divided by the width of a row.
      </>
    ),
  },
  {
    id: 'split-the-other-bucket',
    title: 'Split a bucket that did not overflow',
    group: 'storage',
    tool: 'hash-index',
    brief: (
      <>
        Some hash indexes split the bucket that filled up; one of them does not. Choose settings so that the index splits
        a bucket <strong>other than the one that overflowed</strong> at least three times.
      </>
    ),
    hint: (
      <>
        Only one of the two schemes has overflow pages at all. In it, a split goes to the bucket the split pointer has
        reached, in order — and small buckets and few of them make overflows come sooner.
      </>
    ),
    needs: 'at least three splits of a bucket other than the one that overflowed',
    controls: [
      { kind: 'number', key: 'n', label: 'Writes', min: 10, max: 200 },
      {
        kind: 'select',
        key: 'strategy',
        label: 'Scheme',
        options: [
          { value: 'extendible', label: 'Extendible' },
          { value: 'linear', label: 'Linear' },
        ],
      },
      { kind: 'number', key: 'cap', label: 'Bucket capacity', min: 2, max: 8 },
      { kind: 'number', key: 'init', label: 'Initial buckets', min: 1, max: 4 },
    ],
    starter: { n: '60', strategy: 'extendible', cap: '4', init: '2' },
    misconception: (
      <>
        A hash bucket splits when it is full. Extendible hashing does; linear hashing splits whichever bucket the split
        pointer has reached, in turn, whether or not it overflowed — and the bucket that did overflow keeps a chain until
        its turn comes. That is what keeps growth steady.
      </>
    ),
  },
  {
    id: 'cheap-writes-cheap-reads',
    title: 'Cheap writes and cheap reads',
    group: 'storage',
    tool: 'lsm',
    brief: (
      <>
        Compaction decides what a write costs, and the Bloom filters what a read costs. Choose settings for a run of at
        least 40 writes with write amplification <strong>at most 2.5</strong> and the average number of tables a lookup
        checks <strong>at most 0.6</strong>.
      </>
    ),
    hint: (
      <>
        One strategy rewrites data less. Its price is overlapping tables, which a lookup has to check — unless the
        filters say no first. How many bits per key does that take?
      </>
    ),
    needs: 'at least 40 writes, write amplification ≤ 2.5 and average read amplification ≤ 0.6',
    controls: [
      { kind: 'number', key: 'n', label: 'Writes', min: 10, max: 200 },
      STRATEGY,
      { kind: 'number', key: 'mem', label: 'Memtable entries', min: 2, max: 8 },
      { kind: 'number', key: 'trigger', label: 'Tables that trigger a merge', min: 2, max: 6 },
      { kind: 'number', key: 'bits', label: 'Filter bits per key', min: 2, max: 20 },
    ],
    starter: { n: '60', strategy: 'leveled', mem: '4', trigger: '3', bits: '8' },
    misconception: (
      <>
        An LSM tree has to choose between cheap writes and cheap reads. The compaction strategy sets what a write costs
        and the number of overlapping tables; a Bloom filter then decides how many of those a lookup has to open. The
        two are separate dials, and one setting of each gets both.
      </>
    ),
  },
  {
    id: 'write-amp-below-one',
    title: 'Write less than you were asked to',
    group: 'storage',
    tool: 'lsm',
    brief: (
      <>
        Write amplification is every entry physically written divided by the writes you made, and it is supposed to be
        at least 1. Choose settings that make it fall <strong>below 1</strong>.
      </>
    ),
    hint: (
      <>
        Some of the writes are to a key that was just written. If they meet in the memtable, only the newest of them is
        ever flushed. What helps them meet — and what keeps the merges from rewriting everything again?
      </>
    ),
    needs: 'write amplification below 1',
    controls: [
      { kind: 'number', key: 'n', label: 'Writes', min: 10, max: 200 },
      STRATEGY,
      { kind: 'number', key: 'mem', label: 'Memtable entries', min: 2, max: 8 },
      { kind: 'number', key: 'trigger', label: 'Tables that trigger a merge', min: 2, max: 6 },
    ],
    starter: { n: '60', strategy: 'leveled', mem: '4', trigger: '3' },
    misconception: (
      <>
        Every write is written at least once, so write amplification cannot be below 1. A memtable absorbs repeated
        writes of one key: only the newest is ever flushed, so a store that is hit hard on hot keys can write fewer
        entries than it was asked to.
      </>
    ),
  },
  {
    id: 'column-store-saving',
    title: 'Make the column store pay off',
    group: 'storage',
    tool: 'columnar',
    brief: (
      <>
        A column layout is meant to read fewer pages when a query needs one column. Choose a table size, a page size and
        a layout so that scanning one column reads <strong>at most 30%</strong> of the pages of a full scan, over a table
        of <strong>at least 8 pages</strong>, and rebuilding a row visits <strong>a single region</strong>.
      </>
    ),
    hint: (
      <>
        Two of the three layouts fail on their own: one cannot skip columns, and one scatters a row across a region for
        every column. And a table that fits in a page or two has nothing to skip.
      </>
    ),
    needs: 'a full scan of at least 8 pages, a one-column scan of at most 30% of it, and one region per row',
    controls: [
      { kind: 'number', key: 'n', label: 'Rows', min: 50, max: 2000 },
      { kind: 'number', key: 'page', label: 'Page size in bytes', min: 64, max: 1024 },
      {
        kind: 'select',
        key: 'layout',
        label: 'Layout',
        options: [
          { value: 'NSM', label: 'NSM (rows)' },
          { value: 'DSM', label: 'DSM (columns)' },
          { value: 'PAX', label: 'PAX (hybrid)' },
        ],
      },
    ],
    starter: { n: '50', page: '1024', layout: 'PAX' },
    misconception: (
      <>
        A column store always reads fewer pages. It reads fewer only once the table spans several: below that, every
        layout reads the same page or two. And the plain column store buys its saving with storage regions — one per
        column for each row it rebuilds — which the hybrid layout does not charge.
      </>
    ),
  },
  {
    id: 'crabbing-saves-a-fifth',
    title: 'Make crabbing save a fifth of the time',
    group: 'storage',
    tool: 'latch-crabbing',
    brief: (
      <>
        Threads inserting into one B+Tree finish sooner when they let go of a page as soon as the child below is safe.
        Choose a fan-out, a number of threads and inserts per thread so that crabbing takes <strong>at least 20%
        fewer ticks</strong> than naive latching on the same inserts.
      </>
    ),
    hint: (
      <>
        Crabbing helps where threads contend and where there is a long path to hold. More threads and more inserts
        contend more. Does a wider page give naive latching more to hold, or less?
      </>
    ),
    needs: 'crabbing finishing in at most 80% of naive latching’s ticks',
    controls: [
      { kind: 'number', key: 'fanout', label: 'Keys per page', min: 3, max: 6 },
      { kind: 'number', key: 'threads', label: 'Threads', min: 2, max: 4 },
      { kind: 'number', key: 'ops', label: 'Inserts per thread', min: 1, max: 6 },
    ],
    starter: { fanout: '6', threads: '2', ops: '2' },
    misconception: (
      <>
        Room on a page makes more pages safe, so crabbing must help more with a wider tree. More pages are safe, and
        the tree is also shallower, so naive latching has less path to hold in the first place. The saving is largest
        where the tree is narrow and the threads are many.
      </>
    ),
  },
  {
    id: 'win-despite-restarts',
    title: 'Win despite the restarts',
    group: 'storage',
    tool: 'latch-crabbing',
    brief: (
      <>
        Optimistic lock coupling latches nothing on the way down, and pays for it with a restart whenever another thread
        got to a page first. Choose a fan-out, a number of threads and inserts per thread so that it finishes{' '}
        <strong>in fewer ticks than lock crabbing</strong> on the same inserts — while <strong>at least four of them
        restart</strong>.
      </>
    ),
    hint: (
      <>
        A restart repeats a whole descent, so it needs something to save: waiting. Where threads would queue behind
        one another, skipping the latches on the way down pays for several restarts. Where they hardly meet, it does
        not.
      </>
    ),
    needs: 'optimistic coupling finishing in fewer ticks than crabbing, with at least 4 inserts restarted',
    controls: [
      { kind: 'number', key: 'fanout', label: 'Keys per page', min: 3, max: 6 },
      { kind: 'number', key: 'threads', label: 'Threads', min: 2, max: 4 },
      { kind: 'number', key: 'ops', label: 'Inserts per thread', min: 1, max: 6 },
    ],
    starter: { fanout: '4', threads: '2', ops: '1' },
    misconception: (
      <>
        Optimistic means never waiting, so it must win. It swaps waiting for restarts, and a restart is the whole
        descent again: with two threads that hardly meet, crabbing finishes first. It is a bet that conflicts are rare
        or cheap, and it pays where the queue behind a latch would have been longer than the restarts.
      </>
    ),
  },
  {
    id: 'nine-bytes-a-key',
    title: 'Index a key in nine bytes',
    group: 'storage',
    tool: 'trie',
    brief: (
      <>
        One pointer is 8 bytes, so an index over <em>n</em> keys can hardly take less than 8 bytes for each. Choose the
        keys and how many to insert so that the adaptive radix tree takes <strong>under 9 bytes a key</strong>.
      </>
    ),
    hint: (
      <>
        What costs memory is an empty place in a node. Which keys fill a node completely? Then count how many the
        biggest node holds.
      </>
    ),
    needs: 'at least two keys, and under 9 bytes of radix tree for each',
    controls: [
      {
        kind: 'select',
        key: 'set',
        label: 'Kind of key',
        options: [
          { value: 'words', label: 'Column names' },
          { value: 'dense', label: 'Numbers in a row' },
          { value: 'sparse', label: 'Random numbers' },
        ],
      },
      { kind: 'number', key: 'n', label: 'Keys', min: 1, max: 300 },
    ],
    starter: { set: 'words', n: '40' },
    misconception: (
      <>
        A bigger node wastes more memory. A Node256 is the biggest of the four and, when it is full, the cheapest for
        each key: one header shared by 256 pointers. It is wasteful only when it is empty, and an adaptive tree does not
        use one until 49 children need it.
      </>
    ),
  },
  {
    id: 'recall-for-a-quarter',
    title: 'Beat brute force by four to one',
    group: 'storage',
    tool: 'vector-index',
    brief: (
      <>
        An approximate index trades recall for fewer distance computations. Choose a table, a method and its setting so
        that, averaged over the 20 queries, the index finds <strong>at least 95%</strong> of the true nearest neighbours
        for <strong>at most a quarter</strong> of the distance computations brute force makes.
      </>
    ),
    hint: (
      <>
        IVF&apos;s knob is how many clusters to probe, HNSW&apos;s the beam width. Probing every cluster costs more than
        brute force, and so does a beam as wide as the table. Try a few hundred points.
      </>
    ),
    needs: 'recall of at least 95% with at most a quarter of the points compared',
    controls: [
      { kind: 'number', key: 'n', label: 'Points', min: 60, max: 400 },
      { kind: 'number', key: 'k', label: 'Neighbours (k)', min: 3, max: 20 },
      {
        kind: 'select',
        key: 'method',
        label: 'Method',
        options: [
          { value: 'ivf', label: 'IVF — clusters to probe' },
          { value: 'hnsw', label: 'HNSW — beam width' },
        ],
      },
      { kind: 'number', key: 'parameter', label: 'Clusters probed, or beam width', min: 1, max: 400 },
    ],
    starter: { n: '400', k: '20', method: 'ivf', parameter: '1' },
    misconception: (
      <>
        An approximate index always beats brute force. On a small table the clusters and the graph leave little to skip,
        and the bar — high recall for a quarter of the work — cannot be met by any setting; it takes a few hundred points
        before there is room to save a distance computation without losing a neighbour.
      </>
    ),
  },
  {
    id: 'bigger-pool-more-misses',
    title: 'Give a pool more frames and make it miss more',
    group: 'storage',
    tool: 'buffer-pool',
    brief: (
      <>
        A bigger buffer pool should miss less. Write a page-reference string and choose a policy and a number of frames so
        that the same string misses <strong>more</strong> with one more frame than with the number you chose.
      </>
    ),
    hint: (
      <>
        Not every policy is one a larger cache always holds a superset of. The one that evicts the oldest page, whether or
        not it was used since, is the classic — and there is a well-known string of twelve references that does it in
        three frames.
      </>
    ),
    needs: 'more misses with one more frame than with the number chosen, under the same policy',
    controls: [
      { kind: 'text', key: 'ref', label: 'Page-reference string', max: 200 },
      { kind: 'number', key: 'frames', label: 'Frames (then one more)', min: 2, max: 7 },
      { kind: 'select', key: 'policy', label: 'Policy', options: POLICIES },
    ],
    starter: { ref: '1 2 3 4 1 2 5 1 2 3 4 5', frames: '3', policy: 'lru' },
    misconception: (
      <>
        More frames never means more misses. It holds for LRU and for the optimal policy, whose bigger cache always
        contains the smaller one&apos;s pages; FIFO and second-chance have no such property, and on the right string a
        bigger pool misses more. It is called Bélády&apos;s anomaly, and it is why &ldquo;add memory&rdquo; is a
        measurement and not an axiom.
      </>
    ),
  },
  {
    id: 'clock-is-not-lru',
    title: 'Make LRU and clock sweep choose differently',
    group: 'storage',
    tool: 'buffer-pool',
    brief: (
      <>
        Real engines run clock sweep, an approximation of LRU, and are often said to run LRU. Write a page-reference
        string and a number of frames on which the two <strong>evict different pages</strong>.
      </>
    ),
    hint: (
      <>
        Clock keeps one bit of recency where LRU keeps a full order. A string where a page is used once, long ago, and then
        another is used twice in quick succession, is where one bit and an order part ways.
      </>
    ),
    needs: 'the sequence of evicted pages differs between LRU and clock sweep',
    controls: [
      { kind: 'text', key: 'ref', label: 'Page-reference string', max: 200 },
      { kind: 'number', key: 'frames', label: 'Frames', min: 2, max: 8 },
    ],
    starter: { ref: '0 1 2 3 4 0 1 2 3 4', frames: '4' },
    misconception: (
      <>
        PostgreSQL, and most engines, run LRU. They run clock sweep or something like it, because keeping a perfect order
        costs a lock and a list move on every hit. The two agree on easy strings and part ways on others — and a database
        that says &ldquo;LRU&rdquo; is usually describing the idea, not the code.
      </>
    ),
  },
  {
    id: 'scan-keeps-the-hot-set',
    title: 'Keep the hot pages through a scan',
    group: 'storage',
    tool: 'buffer-pool',
    brief: (
      <>
        Four hot pages are read three times, then a 21-page sequential scan runs through the pool, then the hot pages are
        read again. Choose a policy, a pool size and a scan ring so that all eight of the later hot reads are{' '}
        <strong>hits</strong> — sixteen hits in all.
      </>
    ),
    hint: (
      <>
        Two kinds of fix: a policy that does not promote a page on its first touch, and a ring that lets the scan reuse its
        own few frames. A ring only helps if it leaves the hot pages&apos; frames alone.
      </>
    ),
    needs: 'sixteen hits in all, with every hot page still resident after the scan',
    controls: [
      { kind: 'select', key: 'policy', label: 'Policy', options: POLICIES },
      { kind: 'number', key: 'frames', label: 'Frames', min: 2, max: 8 },
      { kind: 'number', key: 'ring', label: 'Scan ring (frames)', min: 0, max: 4 },
    ],
    starter: { policy: 'lru', frames: '6', ring: '0' },
    misconception: (
      <>
        LRU keeps what you use most, so a scan can only evict what it needs to. A page that was read once and never again
        is the most recently used page in the pool, and it pushes out the hot set to make room for itself — twenty-one
        times over. That is sequential flooding, and scan-resistant policies and rings exist because of it.
      </>
    ),
  },
  {
    id: 'index-with-two-rules',
    title: 'Get the lookup with two rules',
    group: 'storage',
    tool: 'planner',
    brief: (
      <>
        The planner has nine rewrite rules, all on. For {code('SELECT name, email FROM users WHERE id = 5 AND age > 30')}{' '}
        the result is an {code('IndexScan')}. Switch rules off until <strong>at most two remain</strong> and the plan is
        still an {code('IndexScan')}.
      </>
    ),
    hint: (
      <>
        Switch rules off one at a time and watch the plan: the ones that change nothing when they go are the ones to drop.
        When the lookup disappears, put back what you took away — and ask what the index rule needs to find.
      </>
    ),
    needs: 'an IndexScan in the plan, with at most two rules switched on',
    controls: [{ kind: 'checks', key: 'rules', label: 'Rules that are on', options: RULES }],
    starter: {
      rules:
        'constant-folding,predicate-pushdown,product-to-join,join-predicate-pushdown,join-algorithm-selection,bushy-join,index-selection,range-index-selection,index-only-scan',
    },
    misconception: (
      <>
        Each rewrite rule stands alone: the index rule turns a filter into an index lookup by itself. It looks for a
        predicate that has already been folded into the scan, so on its own it finds nothing. Rules compose — one makes
        what another can match — and the order they run in is part of what they do.
      </>
    ),
  },
  {
    id: 'third-level',
    title: 'Grow a third level with twelve keys',
    group: 'storage',
    tool: 'btree',
    brief: (
      <>
        Insert keys in order into a B+Tree and it grows a level each time the root splits. Choose a fan-out and a number
        of keys so that the tree is <strong>three levels tall</strong> with <strong>at most twelve keys</strong>.
      </>
    ),
    hint: (
      <>
        Keys arriving in order leave every leaf only half full, so the tree grows sooner than a full tree&apos;s capacity
        suggests — and sooner the narrower the pages are. Try the narrowest fan-out.
      </>
    ),
    needs: 'a tree of height 3 holding at most 12 keys',
    controls: [
      { kind: 'number', key: 'fanout', label: 'Fan-out (keys a page holds)', min: 3, max: 6 },
      { kind: 'number', key: 'keys', label: 'Keys, inserted in order', min: 1, max: 200 },
    ],
    starter: { fanout: '4', keys: '12' },
    misconception: (
      <>
        A third level appears when the second is full: at fan-out four a page holds four keys and a root has five children,
        so a two-level tree is full at twenty keys and the twenty-first should do it. Keys arriving in order leave every
        leaf at its minimum, not full, so the root splits at seventeen. A tree is taller than its capacity says whenever
        its pages are not full.
      </>
    ),
  },
  {
    id: 'same-level-different-promise',
    title: 'One level, two promises',
    group: 'transactions',
    tool: 'isolation',
    brief: (
      <>
        {code('REPEATABLE READ')} is one name, and the two engines here keep it in different ways: one with locks held to
        the end, one with a snapshot. Choose an anomaly that <strong>happens on one of them and is prevented on the
        other</strong> at that level.
      </>
    ),
    hint: (
      <>
        Locks stop a read being changed under you; a snapshot stops you seeing the change at all. One of them lets a new row
        appear in a range you read; the other lets two transactions each read and then write what the other read.
      </>
    ),
    needs: 'an anomaly that happens on one engine and is prevented on the other, at REPEATABLE READ',
    controls: [{ kind: 'select', key: 'anomaly', label: 'Anomaly', options: ANOMALIES }],
    starter: { anomaly: 'G0' },
    misconception: (
      <>
        {code('REPEATABLE READ')} means the same thing wherever you see it. With locks it lets a phantom through and stops
        write skew; with snapshots it stops the phantom and lets write skew through. The standard names the level by what it
        forbids, and engines honour the name differently — so the level is a thing to look up per system.
      </>
    ),
  },
];

export function settingsChallengeById(id: string | undefined): SettingsChallenge | undefined {
  return SETTINGS_CHALLENGES.find((c) => c.id === id);
}
