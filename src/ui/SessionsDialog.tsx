import { useEffect, useMemo, useRef, useState } from 'react';
import { runSessions, SESSIONS } from '../engine/sessions.ts';
import type { HeapVersion, SessionName, SessionPhase, SessionRecord, StepActor } from '../engine/sessions.ts';
import type { RecoveryReport } from '../engine/recovery/wal.ts';
import { ISOLATION_LABELS } from '../engine/isolation.ts';
import type { IsolationLevel } from '../engine/transactionControl.ts';
import type { Database, EngineOptions, RunResult } from '../engine/types.ts';
import { btnGhost, btnPrimary, btnSecondary, inputField } from './primitives.ts';
import { MAX_SESSION_STEPS, startersFor } from './sessionsLink.ts';
import type { SessionsLink } from './sessionsLink.ts';

/**
 * plan.md §29.5 N1: a second session in the Playground. Two boxes, *A* and *B*, on one copy of the Playground's
 * database, one buffer pool and the engine's log; the engine's lock table decides who waits (`runSessions`). Off until a
 * visitor opens it (rule 10), and lazy, so the Playground does not carry it.
 *
 * The script — every step run here, in order — is the whole state (rule 12): it is replayed on every change, carried in
 * the link, and a step's *Trace* opens that run in the Playground's own stages. A statement that cannot get its lock is
 * *waiting*, drawn between the two boxes, and the other session's next `COMMIT` or `ROLLBACK` lets it run (rule 13).
 *
 * N2 (plan.md §29.5): on *Versions*, PostgreSQL's way, readers take no locks and read the version their snapshot sees,
 * from the heap page; the heap's versions are listed under the boxes, and `VACUUM` takes away the dead ones.
 *
 * N4: on *Locks* the machine has steps of its own — *Checkpoint*, and *Crash*, which restarts it at once with ARIES —
 * and a crash's step shows what recovery found and the order undo walked the losers back in.
 */

export interface SessionsDialogProps {
  db: Database;
  options: EngineOptions;
  link: SessionsLink;
  onChange: (link: SessionsLink) => void;
  /** Open one step's run in the Playground's stages. `who` names the step, e.g. "session B's step 3", for the line the Playground shows under its toolbar. */
  onShowRun: (sql: string, run: RunResult, who: string) => void;
  onClose: () => void;
}

const LEVELS: IsolationLevel[] = ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'];

const PHASE_TEXT: Record<SessionPhase, string> = {
  ran: 'ran',
  queued: 'queued',
  waiting: 'waiting',
  resumed: 'ran after waiting',
  victim: 'deadlock victim',
  lost: 'lost in the crash',
};
const PHASE_CLASS: Record<SessionPhase, string> = {
  ran: 'border-edge text-ink-dim',
  queued: 'border-edge text-ink-dim',
  waiting: 'border-miss/60 text-miss',
  resumed: 'border-accent/60 text-ink',
  victim: 'border-evict/60 text-evict',
  lost: 'border-evict/60 text-evict',
};

export function SessionsDialog({ db, options, link, onChange, onShowRun, onClose }: SessionsDialogProps) {
  const { script, level, versions } = link;
  const dialog = useRef<HTMLDialogElement>(null);
  const [drafts, setDrafts] = useState<Record<SessionName, string>>(() => startersFor(db));

  useEffect(() => {
    const el = dialog.current;
    if (el && !el.open) el.showModal();
  }, []);

  const result = useMemo(
    () => runSessions(script, db, options, { steal: true, force: false, isolation: level, versions }),
    [script, db, options, level, versions],
  );
  const full = script.length >= MAX_SESSION_STEPS;

  const add = (session: StepActor, sql: string) => {
    const text = sql.trim().replace(/;\s*$/, '');
    if (text === '' || full) return;
    onChange({ ...link, script: [...script, { session, sql: text }] });
  };

  const statusOf = (s: SessionName): string => {
    const waiting = result.waiting[s];
    if (waiting?.waitingFor) return `waiting for ${waiting.waitingFor.holder}`;
    const open = result.open[s];
    return open ? `${open.txn} open at ${ISOLATION_LABELS[open.isolation]}` : 'no transaction open';
  };
  const waits = SESSIONS.flatMap((s) => {
    const w = result.waiting[s]?.waitingFor;
    return w ? [{ session: s, ...w }] : [];
  });
  // A deadlock is drawn only while it is the latest thing that happened: the step just run made the cycle.
  const lastVictim = result.records.find((r) => r.index === script.length - 1 && r.phase === 'victim');
  const deadlock = lastVictim && lastVictim.session !== 'machine' ? { victim: lastVictim.session } : null;

  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
    <dialog
      ref={dialog}
      aria-label="Two sessions"
      onClose={onClose}
      onClick={(e) => { if (e.target === dialog.current) onClose(); }}
      className="max-h-[90dvh] w-[min(64rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-edge bg-surface p-0 text-ink shadow-e3 backdrop:bg-black/70 backdrop:backdrop-blur-sm"
    >
      <div className="flex max-h-[90dvh] flex-col">
        <header className="flex items-center gap-3 border-b border-edge bg-surface-2/40 px-4 py-3">
          <h2 className="text-heading font-semibold">Two sessions</h2>
          <label className="ml-auto flex items-center gap-2 text-label text-ink-dim">
            Isolation
            <select
              className="rounded-lg border border-edge bg-surface-3 px-2 py-1 text-ink shadow-e1"
              value={level}
              onChange={(e) => { onChange({ ...link, level: e.target.value as IsolationLevel }); }}
            >
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {ISOLATION_LABELS[l]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-label text-ink-dim">
            Kept as
            <select
              className="rounded-lg border border-edge bg-surface-3 px-2 py-1 text-ink shadow-e1"
              value={versions ? 'versions' : 'locks'}
              onChange={(e) => { onChange({ ...link, versions: e.target.value === 'versions' }); }}
            >
              <option value="locks">Locks</option>
              <option value="versions">Versions</option>
            </select>
          </label>
          <button type="button" onClick={onClose} className={btnGhost}>
            Close
          </button>
        </header>

        <div className="space-y-4 overflow-y-auto p-4">
          {versions ? (
            <p className="text-label text-ink-dim">
              Two sessions on one copy of this database, kept as <strong>versions</strong>. An update leaves the old version on
              its heap page, with its transaction in the old one&rsquo;s <code>xmax</code>, and writes a new one; a reader takes
              no lock and reads, on the heap page, the version its <strong>snapshot</strong> sees — one per statement at READ
              COMMITTED, one per transaction above. Writers of one row still <strong>wait</strong>, and under REPEATABLE READ
              the second loses once the first commits. A rollback undoes nothing; <code>VACUUM</code> takes away the versions
              no snapshot can see.
            </p>
          ) : (
            <p className="text-label text-ink-dim">
              Two sessions on one copy of this database, one buffer pool and the engine&rsquo;s log. Run a statement in either,
              in any order. Each takes row locks — shared to read, exclusive to change — and a statement that needs a row the
              other session holds <strong>waits</strong>, whole, until that transaction ends. Two waiting on each other is a{' '}
              <strong>deadlock</strong>, and the younger transaction is rolled back. A statement outside{' '}
              <code>BEGIN</code> commits when it ends. Every step is replayed from the start each time, and the link carries
              them all.
            </p>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            {SESSIONS.map((s) => (
              <section key={s} aria-label={`Session ${s}`} className={`space-y-2 rounded-xl border bg-surface-2 p-3 ${result.waiting[s] ? 'border-miss/60' : 'border-edge'}`}>
                <div className="flex items-baseline gap-2">
                  <h3 className="font-semibold">Session {s}</h3>
                  <span className={`text-label ${result.waiting[s] ? 'text-miss' : 'text-ink-dim'}`} data-testid={`session-${s}-status`}>
                    {statusOf(s)}
                  </span>
                </div>
                <textarea
                  aria-label={`Session ${s} SQL`}
                  rows={3}
                  value={drafts[s]}
                  onChange={(e) => { setDrafts((d) => ({ ...d, [s]: e.target.value })); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      add(s, drafts[s]);
                    }
                  }}
                  className={`${inputField} w-full font-mono`}
                />
                <div className="flex flex-wrap gap-1.5">
                  <button type="button" disabled={full} onClick={() => { add(s, drafts[s]); }} className={btnPrimary} aria-label={`Run in ${s}`}>
                    Run in {s}
                  </button>
                  {(versions ? (['BEGIN', 'COMMIT', 'ROLLBACK', 'VACUUM'] as const) : (['BEGIN', 'COMMIT', 'ROLLBACK'] as const)).map((word) => (
                    <button key={word} type="button" disabled={full} onClick={() => { add(s, word); }} className={btnSecondary} aria-label={`${word} in ${s}`}>
                      {word}
                    </button>
                  ))}
                </div>
              </section>
            ))}
          </div>

          {(waits.length > 0 || deadlock) && (
            <figure role="status" className={`flex flex-wrap items-center gap-4 rounded-xl border p-3 text-label ${deadlock ? 'border-evict/60 bg-evict/10' : 'border-miss/60 bg-miss/10'}`}>
              <WaitGraph waits={waits.map((w) => w.session)} deadlock={deadlock} />
              <figcaption className="min-w-0 flex-1 space-y-1">
                {deadlock && (
                  <p>
                    <strong>Deadlock:</strong> {deadlock.victim} and {other(deadlock.victim)} each waited for a row the other held, so
                    {' '}{deadlock.victim}, the younger, was rolled back and its locks released.
                  </p>
                )}
                {waits.map((w) => (
                  <p key={w.session}>
                    <strong>{w.session}</strong> → <strong>{w.holder}</strong>: {w.session} waits for {w.lock}, which {w.holder} holds. It runs
                    when {w.holder} commits or rolls back.
                  </p>
                ))}
              </figcaption>
            </figure>
          )}

          {!versions && (
            <section aria-label="Machine" className="flex flex-wrap items-center gap-2 rounded-xl border border-edge bg-surface-2 p-3 text-label">
              <h3 className="font-semibold text-ink">Machine</h3>
              <span className="text-ink-dim">
                A checkpoint forces the log. A crash loses the pool, the log buffer and every open transaction, and recovery runs at once.
              </span>
              <span className="ml-auto flex gap-1.5">
                <button type="button" disabled={full} onClick={() => { add('machine', 'CHECKPOINT'); }} className={btnSecondary}>
                  Checkpoint
                </button>
                <button type="button" disabled={full} onClick={() => { add('machine', 'CRASH'); }} className={btnSecondary}>
                  Crash
                </button>
              </span>
            </section>
          )}

          {versions && result.heap && <HeapVersions heap={result.heap} />}

          <section aria-label="Steps" className="space-y-2">
            <div className="flex items-center gap-2">
              <h3 className="font-semibold">Steps</h3>
              <span className="text-label text-ink-dim">
                {script.length} run{result.deadlocks > 0 ? ` · ${String(result.deadlocks)} deadlock${result.deadlocks === 1 ? '' : 's'}` : ''}
                {full ? ` · the most a script holds (${String(MAX_SESSION_STEPS)})` : ''}
              </span>
              <button type="button" disabled={script.length === 0} onClick={() => { onChange({ ...link, script: script.slice(0, -1) }); }} className={`ml-auto ${btnSecondary}`}>
                Undo last step
              </button>
              <button type="button" disabled={script.length === 0} onClick={() => { onChange({ ...link, script: [] }); }} className={btnSecondary}>
                Clear
              </button>
            </div>
            {result.records.length === 0 ? (
              <p className="text-label text-ink-dim">Nothing run yet. Try <code>BEGIN</code> in A, then A&rsquo;s update, then B&rsquo;s.</p>
            ) : (
              <ol className="space-y-1.5">
                {result.records.map((r, i) => (
                  <StepRow key={i} record={r} onShowRun={onShowRun} />
                ))}
              </ol>
            )}
          </section>
        </div>
      </div>
    </dialog>
  );
}

const other = (s: SessionName): SessionName => (s === 'A' ? 'B' : 'A');

const STATE_TEXT: Record<HeapVersion['state'], string> = {
  live: 'live',
  old: 'old — a snapshot may need it',
  dead: 'dead',
  aborted: 'dead — rolled back',
};
const txn = (xid: number | null): string => (xid === null ? '—' : xid === 0 ? 'load' : `T${String(xid)}`);

/**
 * The heap of every table a write has touched, as versions: where each is, who made it (`xmin`) and who replaced or
 * deleted it (`xmax`). A version the load made that nobody has touched is only counted, so the list is what changed.
 */
function HeapVersions({ heap }: { heap: HeapVersion[] }) {
  const changed = heap.filter((v) => v.xmin !== 0 || v.xmax !== null);
  const untouched = heap.length - changed.length;
  const dead = heap.filter((v) => v.state === 'dead' || v.state === 'aborted').length;
  return (
    <section aria-label="Heap versions" className="space-y-2">
      <div className="flex items-baseline gap-2">
        <h3 className="font-semibold">Heap versions</h3>
        <span className="text-label text-ink-dim" data-testid="heap-dead">
          {dead === 0 ? 'no dead version' : `${String(dead)} dead version${dead === 1 ? '' : 's'} — VACUUM takes ${dead === 1 ? 'it' : 'them'} away`}
        </span>
      </div>
      {changed.length === 0 ? (
        <p className="text-label text-ink-dim">Nothing written yet: every version is the one the load made.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-label">
            <thead className="text-ink-dim">
              <tr>
                <th className="px-2 py-1 font-medium">Table</th>
                <th className="px-2 py-1 font-medium">Page</th>
                <th className="px-2 py-1 font-medium">Slot</th>
                <th className="px-2 py-1 font-medium">xmin</th>
                <th className="px-2 py-1 font-medium">xmax</th>
                <th className="px-2 py-1 font-medium">State</th>
                <th className="px-2 py-1 font-medium">Row</th>
              </tr>
            </thead>
            <tbody>
              {changed.map((v) => (
                <tr key={`${v.table}/${String(v.slot)}`} data-state={v.state} className={`border-t border-edge ${v.state === 'live' ? 'text-ink' : 'text-ink-dim'}`}>
                  <td className="px-2 py-1 font-mono">{v.table}</td>
                  <td className="px-2 py-1 font-mono">{v.page}</td>
                  <td className="px-2 py-1 font-mono">{v.slot}</td>
                  <td className="px-2 py-1 font-mono">{txn(v.xmin)}</td>
                  <td className="px-2 py-1 font-mono">{txn(v.xmax)}</td>
                  <td className="px-2 py-1">{STATE_TEXT[v.state]}</td>
                  <td className="break-all px-2 py-1 font-mono">{JSON.stringify(v.row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {untouched > 0 && changed.length > 0 && (
        <p className="text-label text-ink-dim">
          {untouched} other version{untouched === 1 ? '' : 's'}, made by the load, {untouched === 1 ? 'is' : 'are'} untouched.
        </p>
      )}
    </section>
  );
}

/**
 * Who waits on whom: the two sessions, and an arrow from each waiting session to the one holding its lock. A deadlock is
 * both arrows at once, drawn in the victim's colour, and the victim crossed out.
 */
function WaitGraph({ waits, deadlock }: { waits: SessionName[]; deadlock: { victim: SessionName } | null }) {
  const x: Record<SessionName, number> = { A: 24, B: 136 };
  const edges: SessionName[] = deadlock ? ['A', 'B'] : waits;
  const label = deadlock
    ? `A and B wait for each other; ${deadlock.victim} is rolled back`
    : waits.map((w) => `${w} waits for ${other(w)}`).join('; ');
  return (
    <svg viewBox="0 0 160 64" className="h-16 w-40 shrink-0" role="img" aria-label={label}>
      <defs>
        <marker id="wait-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M0 0 L10 5 L0 10 z" fill="currentColor" />
        </marker>
      </defs>
      {edges.map((from) => {
        const to = other(from);
        // A → B along the top, B → A along the bottom, so a cycle is two arrows, not one line.
        const y = from === 'A' ? 22 : 42;
        const [x1, x2] = from === 'A' ? [x.A + 16, x.B - 16] : [x.B - 16, x.A + 16];
        return (
          <line
            key={from}
            x1={x1}
            y1={y}
            x2={x2}
            y2={y}
            strokeWidth="2"
            markerEnd="url(#wait-arrow)"
            className={deadlock ? 'text-evict' : 'text-miss'}
            stroke="currentColor"
            data-edge={`${from}->${to}`}
          />
        );
      })}
      {(['A', 'B'] as const).map((s) => {
        const victim = deadlock?.victim === s;
        return (
          <g key={s}>
            <circle cx={x[s]} cy="32" r="14" fill="none" strokeWidth="2" stroke="currentColor" className={victim ? 'text-evict' : 'text-ink-dim'} />
            <text x={x[s]} y="37" textAnchor="middle" className={`fill-current text-[13px] font-semibold ${victim ? 'text-evict line-through' : 'text-ink'}`}>
              {s}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * What a restart did, in brief: who analysis found committed and who it found a loser, how many changes redo repeated,
 * and undo's records in the order it took them — newest first across every loser, so two losers' records interleave.
 */
function Recovery({ report }: { report: RecoveryReport }) {
  const winners = report.analysis.txns.filter((t) => t.status === 'committed').map((t) => t.txn);
  const redone = report.redo.filter((x) => x.action === 'redo').length;
  const undone = report.undo.filter((u) => u.action === 'undo');
  return (
    <div className="mt-2 space-y-1 rounded-lg border border-edge bg-surface-3/40 px-3 py-2" aria-label="Recovery">
      <p>
        <strong>Analysis</strong> from LSN {report.analysis.from}:{' '}
        {report.analysis.losers.length === 0 ? 'no loser' : `${report.analysis.losers.length === 1 ? 'loser' : 'losers'} ${report.analysis.losers.join(' and ')}`}
        {winners.length > 0 ? `; ${winners.join(' and ')} committed` : ''}. <strong>Redo</strong>: {redone} {redone === 1 ? 'change' : 'changes'} repeated.
      </p>
      {undone.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-1.5">
          <strong>Undo, newest first:</strong>
          <ol className="flex flex-wrap gap-1.5" aria-label="Undo order">
            {undone.map((u) => (
              <li key={u.lsn} data-txn={u.txn} className="rounded-full border border-edge px-2 py-0.5 font-mono" title={u.detail}>
                LSN {u.lsn} · {u.txn}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function StepRow({ record: r, onShowRun }: { record: SessionRecord; onShowRun: (sql: string, run: RunResult, who: string) => void }) {
  return (
    <li className="rounded-lg border border-edge bg-surface-2 px-3 py-2 text-label" data-phase={r.phase}>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-mono text-ink-dim">{String(r.index + 1)}.</span>
        <span className="font-semibold">{r.session === 'machine' ? 'Machine' : r.session}</span>
        <code className="min-w-0 flex-1 break-words font-mono text-ink">{r.sql}</code>
        <span className={`rounded-full border px-2 py-0.5 ${PHASE_CLASS[r.phase]}`}>{PHASE_TEXT[r.phase]}</span>
        {r.run && (
          <button type="button" onClick={() => { onShowRun(r.sql, r.run!, `session ${r.session}’s step ${String(r.index + 1)}`); }} className={btnGhost} aria-label={`Trace of step ${String(r.index + 1)}`}>
            Trace
          </button>
        )}
      </div>
      {r.error && <p className="mt-1 text-evict">{r.error}</p>}
      {r.waitingFor && r.phase === 'waiting' && <p className="mt-1 text-miss">Waits for {r.waitingFor.lock}, held by {r.waitingFor.holder}.</p>}
      {r.recovery && <Recovery report={r.recovery} />}
      {r.notes.length > 0 && (
        <details className="mt-1 text-ink-dim">
          <summary className="cursor-pointer select-none">What happened</summary>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {r.notes.map((n, j) => (
              <li key={j}>{n}</li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}
