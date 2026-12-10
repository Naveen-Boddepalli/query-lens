/**
 * The Playground's two sessions in a link (plan.md §29.5 N1, rule 12): the script — every step of *A* and *B*, in the
 * order it ran — is the whole state, so `ab` carries it and opening the link replays it. `ab.level` is the default
 * isolation level, absent for `REPEATABLE READ`; `ab.v=1` runs them on versions (plan.md §29.5 N2), absent for locks. Types only from the engine: this ships with the Playground, the
 * engine's `runSessions` with the lazy dialog. `startersFor` is the boxes' first text.
 *
 * `ab` is a JSON array of `[session, sql]` pairs, URL-encoded: `ab=[["A","BEGIN"],["B","SELECT 1"]]`. A machine step
 * (plan.md §29.5 N4) is `["machine","CHECKPOINT"]` or `["machine","CRASH"]`.
 */

import type { SessionName, SessionStep, StepActor } from '../engine/sessions.ts';
import type { IsolationLevel } from '../engine/transactionControl.ts';
import type { Database } from '../engine/types.ts';

export const DEFAULT_SESSIONS_LEVEL: IsolationLevel = 'repeatable-read';
/** A script past this many steps is cut there: a link is for a lesson's worth of interleaving, not a workload. */
export const MAX_SESSION_STEPS = 60;
const MAX_SQL = 2_000;

const LEVEL_CODES: Record<IsolationLevel, string> = {
  'read-uncommitted': 'ru',
  'read-committed': 'rc',
  'repeatable-read': 'rr',
  serializable: 's',
};

export interface SessionsLink {
  script: SessionStep[];
  level: IsolationLevel;
  /** On versions, PostgreSQL's way (plan.md §29.5 N2), rather than on locks alone. */
  versions: boolean;
}

export const NO_SESSIONS: SessionsLink = { script: [], level: DEFAULT_SESSIONS_LEVEL, versions: false };

const isActor = (v: unknown): v is StepActor => v === 'A' || v === 'B' || v === 'machine';
/** The machine's steps: exactly what `machineOpOf` reads (kept here as text, so the link does not load the engine). */
const MACHINE_SQL = /^\s*(CHECKPOINT|CRASH)\s*;?\s*$/i;

/** The script and level a query string carries, or null when it has no `ab` (or one that does not read as a script). */
export function readSessionsParam(search: string): SessionsLink | null {
  const params = new URLSearchParams(search);
  const raw = params.get('ab');
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const script: SessionStep[] = [];
  for (const item of parsed.slice(0, MAX_SESSION_STEPS)) {
    if (!Array.isArray(item) || item.length !== 2) return null;
    const [session, sql] = item as unknown[];
    if (!isActor(session) || typeof sql !== 'string' || sql.trim() === '' || sql.length > MAX_SQL) return null;
    if (session === 'machine' && !MACHINE_SQL.test(sql)) return null;
    script.push({ session, sql });
  }
  const code = params.get('ab.level');
  const level = (Object.entries(LEVEL_CODES).find(([, c]) => c === code)?.[0] as IsolationLevel | undefined) ?? DEFAULT_SESSIONS_LEVEL;
  return { script, level, versions: params.get('ab.v') === '1' };
}

/** `ab=…[&ab.level=…][&ab.v=1]` for a script, or '' for an empty one — so a Playground with one session keeps its old links. */
export function sessionsQuery(link: SessionsLink): string {
  if (link.script.length === 0) return '';
  const pairs = link.script.slice(0, MAX_SESSION_STEPS).map((s) => [s.session, s.sql]);
  const parts = [`ab=${encodeURIComponent(JSON.stringify(pairs))}`];
  if (link.level !== DEFAULT_SESSIONS_LEVEL) parts.push(`ab.level=${LEVEL_CODES[link.level]}`);
  if (link.versions) parts.push('ab.v=1');
  return parts.join('&');
}

/**
 * The two boxes start with updates of the same row, so the first thing a visitor runs shows a wait. The row is the first
 * one of the first table the log can write (a clustered table it refuses), and the column its last one other than `id`.
 */
export function startersFor(db: Database): Record<SessionName, string> {
  const blank: Record<SessionName, string> = { A: '', B: '' };
  const table = Object.values(db.tables).find((t) => !t.clusteredKey && !t.source && t.columns.includes('id') && t.rows.length > 0);
  const row = table?.rows[0];
  const column = table?.columns.filter((c) => c !== 'id').at(-1);
  if (!table || !row || !column) return blank;
  const id = row.id;
  const key = typeof id === 'number' ? String(id) : typeof id === 'string' ? `'${id.replace(/'/g, "''")}'` : null;
  if (key === null) return blank;
  const value = (s: SessionName) => (typeof row[column] === 'number' ? (s === 'A' ? '1' : '2') : `'set by ${s}'`);
  const sql = (s: SessionName) => `UPDATE ${table.name} SET ${column} = ${value(s)} WHERE id = ${key};`;
  return { A: sql('A'), B: sql('B') };
}
