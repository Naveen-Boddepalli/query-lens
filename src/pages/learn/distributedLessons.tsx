import type { LessonStep } from './lessons.tsx';
import { DISTRIBUTED_SCENARIOS, distributedHref } from './distributedScenarios.ts';
import type { DistributedScenarioName } from './distributedScenarios.ts';

/**
 * The lessons for distributed databases (plan.md §27.5 X1–X4, §28.5 R1): partitioning a table over nodes, and — as they are
 * built — committing across them, agreeing on a log, and joining across them. Each step links a scenario in
 * `distributedScenarios.ts`, and `__tests__/distributedLessons.test.ts` holds the numbers each quotes to the tool's own
 * model.
 */

const code = (text: string) => <code className="font-mono">{text}</code>;
const to = (name: DistributedScenarioName, label: string) => ({ href: distributedHref(DISTRIBUTED_SCENARIOS[name]), label });

export const DISTRIBUTED_STEPS: Record<string, LessonStep[]> = {
  partitioning: [
    {
      heading: 'Hash: even, until the cluster changes',
      body: (
        <>
          The transactions preset&rsquo;s 3,000 rows on four nodes, each row on node {code('hash(id) mod 4')}: 723, 788, 757
          and 732 — skew 1.05. Add a fifth node and the divisor changes for every row: <strong>2,399</strong> of them move,
          four times the 600 a newcomer&rsquo;s fair share would be.
        </>
      ),
      link: to('hashGrows', 'Open hash partitioning'),
    },
    {
      heading: 'Range: move only one half',
      body: (
        <>
          Cut the ids into four ranges of 750 instead. A fifth node takes the upper half of the fullest range: only{' '}
          <strong>375</strong> rows move — but the newcomer and the node it split from now hold half as much as the rest.
          And new rows arrive in id order: all of the next 300 land on the last node, a hot spot.
        </>
      ),
      link: to('rangeGrows', 'Open range partitioning'),
    },
    {
      heading: 'A ring, one point per node',
      body: (
        <>
          Consistent hashing puts each node at a point on a ring and gives every row to the first point clockwise from
          its hash. A newcomer takes only the arc before its own point. With one point per node, though, the arcs are
          uneven: skew <strong>1.96</strong>, and the fifth node lands on a long arc and takes 1,459 rows.
        </>
      ),
      link: to('ringOnePoint', 'Open the ring with one point each'),
    },
    {
      heading: 'Virtual nodes',
      body: (
        <>
          Give every node 64 points. The arcs average out: skew <strong>1.07</strong>. A fifth node takes 64 small arcs, one
          from each stretch of the ring — <strong>590</strong> rows move, all of them to it, close to the fair share of 600.
          Dynamo, Cassandra and Riak all place data this way.
        </>
      ),
      link: to('ringManyPoints', 'Open the ring with 64 points each'),
      tryThis: (
        <>
          Partition by {code('account')} instead: 40 keys of 75 rows each. Hash partitioning can only deal whole accounts
          out, and four nodes get 525, 975, 450 and 1,050 — skew 1.40. A few keys cannot be spread evenly by any hash.
        </>
      ),
    },
  ],
  'two-phase-commit': [
    {
      heading: 'Everyone votes yes',
      body: (
        <>
          The coordinator sends PREPARE to three participants. Each writes PREPARED to its log and votes yes — and from
          that moment it is <em>in doubt</em>: it has promised to commit if told to, and may not abort on its own. All three
          yeses in, the coordinator writes COMMIT at tick 2; that write is the commit. Each participant hears at tick 3, two
          ticks after it voted.
        </>
      ),
      link: to('tpcCommit', 'Open a clean commit'),
    },
    {
      heading: 'One no is enough',
      body: (
        <>
          The second participant votes no. It aborts at once — having never promised anything — and the coordinator,
          hearing the no, decides ABORT. Under <em>presumed abort</em> it writes nothing it must force and asks for no
          acknowledgements: if it forgets the transaction, the answer to anyone who asks is abort anyway.
        </>
      ),
      link: to('tpcOneNo', 'Open a no vote'),
    },
    {
      heading: 'A crash after the decision',
      body: (
        <>
          The coordinator writes COMMIT and crashes before telling anyone. The participants voted yes, so they can only
          wait — holding their locks — and ask, every four ticks, into silence. Ten ticks later the coordinator recovers,
          finds COMMIT in its log, and sends it again: everyone commits at tick 13, after <strong>12</strong> ticks in
          doubt.
        </>
      ),
      link: to('tpcAfterDecision', 'Open the crash after the decision'),
    },
    {
      heading: 'A crash before it',
      body: (
        <>
          Crash the coordinator a moment earlier — every vote in, nothing yet written. It recovers to an empty log: no
          decision was ever made, so it presumes abort, and tells each participant so when it asks. They wait just as long,
          and then abort at tick 15. Whether a transaction committed is decided by one log record on one machine.
        </>
      ),
      link: to('tpcBeforeDecision', 'Open the crash before the decision'),
    },
    {
      heading: 'When the coordinator never comes back',
      body: (
        <>
          The same crash after COMMIT, and no recovery. The participants are in doubt when the run ends, and would be
          forever: they cannot commit, since they were never told; they cannot abort, since the coordinator may have
          committed. This is why two-phase commit is called <em>blocking</em> — and why consensus (Raft, Paxos) exists.
        </>
      ),
      link: to('tpcNeverReturns', 'Open the coordinator that never returns'),
      tryThis: (
        <>
          Lose one participant&rsquo;s vote instead: the coordinator&rsquo;s five-tick timeout decides ABORT for everyone. Lose a
          COMMIT: the coordinator sends it again until it is acknowledged.
        </>
      ),
    },
  ],
  raft: [
    {
      heading: 'An election, then a log',
      body: (
        <>
          Five servers start as followers. Each waits a random 12 to 23 ticks for a leader; server 2 waits least, stands
          for term 1, and wins at tick 15 with a majority of votes. It appends a no-op, then each of the client&rsquo;s five
          commands, and copies them out every four ticks. An entry is committed once three of the five hold it: every
          server ends committed through entry <strong>6</strong>.
        </>
      ),
      link: to('raftCalm', 'Open the election'),
    },
    {
      heading: 'The leader crashes',
      body: (
        <>
          Crash server 2 at tick 50. The others hear nothing, time out, and server 3 wins term 2 at tick 66 — with every
          committed entry, because a server votes only for a candidate whose log is at least as up to date as its own. The
          command sent at tick 50, with no leader to take it, is simply lost: the client would have to try again.
        </>
      ),
      link: to('raftLeaderCrash', 'Open the crash'),
    },
    {
      heading: 'A leader cut off in a minority',
      body: (
        <>
          Cut servers 1 and 2 — the leader — off from the rest from tick 40 to 90. Server 2 still thinks it leads term 1
          and takes six more commands, but with only two of five it can commit none of them. The other three need two tries
          (split votes in terms 2 and 3) before server 4 wins term 4 at tick 84. When the network heals, server 2 sees term 4,
          steps down, and both it and server 1 <strong>drop</strong> the six uncommitted entries: they were never
          committed, so nothing that anyone was promised is lost.
        </>
      ),
      link: to('raftMinority', 'Open the partition'),
    },
    {
      heading: 'And a lossy network',
      body: (
        <>
          Lose three messages in ten. Elections and copies are slower — server 2 leads term 1, server 3 term 2 — but the four
          properties Raft promises are checked on every run, and they hold: one leader per term, logs that agree wherever
          they share an entry, every committed entry in every later leader&rsquo;s log, and no two servers applying different
          commands at the same index.
        </>
      ),
      link: to('raftLossy', 'Open the lossy network'),
      tryThis: (
        <>
          Turn off the new leader&rsquo;s no-op. Entries of an earlier term then commit only beneath one of the new term — a
          leader may not commit an old entry just by counting copies (the paper&rsquo;s Figure 8 shows why).
        </>
      ),
    },
  ],
  replication: [
    {
      heading: 'Asynchronous: told it was done, and then it was not',
      body: (
        <>
          A leader and three followers; the client writes {code('x')} every six ticks, and the leader ships its log every
          two. Acknowledged <em>asynchronously</em>, a write is done as soon as the leader has it. The leader takes x = 6 at
          tick 41, says so, and crashes at 42 — before its next shipment. At tick 53, with no follower having heard from it
          for ten ticks, the manager promotes N1, which has five entries. The client reads x = 5 at tick 55: its own write
          is gone. When N0 returns at 75 it steps in line as a follower and, at 76, <strong>throws away x = 6</strong>.
        </>
      ),
      link: to('replAsyncFailover', 'Open the asynchronous failover'),
    },
    {
      heading: 'Semi-synchronous: wait for one',
      body: (
        <>
          The same crash, but a write is acknowledged only once a follower has it too. Now x = 6 is never acknowledged: the
          leader dies holding it alone, and the client is told the write <strong>failed</strong> — so the new leader not
          having it breaks no promise. Nothing acknowledged is lost. The price is the wait: each acknowledgement takes a
          round trip, <strong>4.1</strong> ticks on average where asynchronous took none.
        </>
      ),
      link: to('replSemiSyncFailover', 'Open the semi-synchronous failover'),
      tryThis: (
        <>
          Make it synchronous — every follower that is up must have the write. The result is the same, and the wait is
          the slowest follower&rsquo;s: 5.3 ticks on average.
        </>
      ),
    },
    {
      heading: 'The leader cut off',
      body: (
        <>
          Back to asynchronous, and instead of crashing, N0 is cut off from every other node at tick 40. It does not
          know: it goes on taking writes and acknowledging them — x = 6 and x = 7. The followers hear nothing, and at 50 the
          manager promotes N1. Two nodes now think they lead. When the partition heals at 75, N0 learns of the new epoch,
          steps down, and throws away <strong>both</strong> acknowledged writes. Under synchronous acknowledgement it could
          not have acknowledged them: nobody it could reach would have had them.
        </>
      ),
      link: to('replLeaderCutOff', 'Open the cut-off leader'),
    },
    {
      heading: 'Replication lag, as the client sees it',
      body: (
        <>
          Nothing fails now, but one follower, N2, is slow, and the client reads each write back from any follower.{' '}
          <strong>9 of its 12 reads</strong> go back in time: at tick 13 N3 has nothing yet, though the client was told x
          = 1 was done — <em>read-your-writes</em> broken; at tick 31 N2 returns x = 2 after N1 returned x = 3 —{' '}
          <em>monotonic reads</em> broken.
        </>
      ),
      link: to('replStaleReads', 'Open the lagging follower'),
      tryThis: (
        <>
          Send reads to a replica as far along as the client has been, and to the leader when none is. Both guarantees
          hold, for the same twelve reads. Pinning the client to one follower keeps reads monotonic, but not its own writes.
        </>
      ),
    },
    {
      heading: 'No leader: quorums',
      body: (
        <>
          Drop the leader. Three replicas hold four keys; a write goes to all three and is done when <strong>W</strong> have
          it, a read asks all three and takes the newest of the first <strong>R</strong> answers. With R = W = 1, and R2
          down from tick 40 to 80, R2 misses the last write to every key — and <strong>3 of 20 reads</strong> are answered
          first by R2, with a version older than one already acknowledged. With R = W = 2, R + W &gt; N: every read meets a
          replica that has the write, and none is stale — but a read now waits 4.1 ticks instead of 2.9, a write 4.5
          instead of 2.8.
        </>
      ),
      link: to('quorumOne', 'Open the quorums'),
      tryThis: (
        <>
          Keep R = W = 1 and turn on read repair: each read that hears R2&rsquo;s old version sends it the new one, and no read
          is stale.
        </>
      ),
    },
  ],
  'distributed-join': [
    {
      heading: 'Co-located: the join where the rows already are',
      body: (
        <>
          2,000 orders and 3,000 payments, joined on {code('orders.id = payments.orderId')}, over four nodes. Spread the
          orders by a hash of {code('id')} and the payments by the same hash of {code('orderId')}, and every order already
          shares a node with its payments: each node joins what it holds, all 3,000 payments find their order, and{' '}
          <strong>no rows</strong> cross the network.
        </>
      ),
      link: to('joinColocated', 'Open the co-located join'),
    },
    {
      heading: 'Partitioned by the wrong column',
      body: (
        <>
          Spread the payments by their own {code('id')} instead. Now an order&rsquo;s payments are anywhere. A broadcast copies
          the 2,000 orders to the three other nodes — <strong>6,000</strong> rows; a shuffle sends each payment to the node
          its {code('orderId')} hashes to — <strong>2,224</strong>, about three in four, while the orders already sit where
          the hash of their key puts them and stay.
        </>
      ),
      link: to('joinWrongColumn', 'Open the misplaced payments'),
    },
    {
      heading: 'More nodes, dearer broadcasts',
      body: (
        <>
          On eight nodes the broadcast copies the orders seven times — <strong>14,000</strong> rows — while the shuffle
          grows only to 2,627: seven in eight payments move instead of three in four. A broadcast pays per node, a shuffle
          per row.
        </>
      ),
      link: to('joinWrongColumnEight', 'Open eight nodes'),
    },
    {
      heading: 'Ranges never line up',
      body: (
        <>
          Partition both by range — orders by {code('id')}, payments by {code('orderId')}. Each table&rsquo;s ranges are cut from
          its own keys, so their boundaries differ, and a join cannot assume they match: the cheapest way is a shuffle of
          <strong> 3,749</strong> rows. Co-location needs the same function of the same key on both sides.
        </>
      ),
      link: to('joinRanges', 'Open range partitioning'),
      tryThis: (
        <>
          Put both on the ring — consistent hashing by {code('id')} and by {code('orderId')}. They are co-located again, but
          the busiest node now joins 1,630 rows where an even hash gave 1,307: the ring with sixteen points each is less even.
        </>
      ),
    },
  ],
};
