import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DATASETS } from '../../engine/datasets.ts';
import type { SessionStep } from '../../engine/sessions.ts';
import { DEFAULT_ENGINE_OPTIONS } from '../../engine/types.ts';
import type { Database, RunResult } from '../../engine/types.ts';
import { SessionsDialog } from '../SessionsDialog.tsx';
import type { SessionsLink } from '../sessionsLink.ts';

/** The Playground holds the script; this holds it the same way, so a click replays the whole of it. */
function Harness({
  db,
  initial = [],
  versions = false,
  onShowRun = vi.fn(),
}: {
  db: Database;
  initial?: SessionStep[];
  versions?: boolean;
  onShowRun?: (sql: string, run: RunResult, who: string) => void;
}) {
  const [link, setLink] = useState<SessionsLink>({ script: initial, level: 'repeatable-read', versions });
  return (
    <SessionsDialog
      db={db}
      options={DEFAULT_ENGINE_OPTIONS}
      link={link}
      onChange={setLink}
      onShowRun={onShowRun}
      onClose={vi.fn()}
    />
  );
}

const status = (s: 'A' | 'B') => screen.getByTestId(`session-${s}-status`).textContent;
/** The step rows themselves — each has its notes as a list of its own. */
const steps = () => [...screen.getByRole('region', { name: 'Steps' }).querySelectorAll('li[data-phase]')];

describe('SessionsDialog', () => {
  it('makes B wait for the row A holds, draws it, and runs B when A commits', () => {
    const db = DATASETS.shop.make();
    render(<Harness db={db} />);
    expect(screen.getByLabelText('Session A SQL')).toHaveValue("UPDATE customers SET city = 'set by A' WHERE id = 1;");

    fireEvent.click(screen.getByRole('button', { name: 'BEGIN in A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run in A' }));
    expect(status('A')).toBe('T1 open at REPEATABLE READ');

    fireEvent.click(screen.getByRole('button', { name: 'Run in B' }));
    expect(status('B')).toBe('waiting for A');
    expect(screen.getByRole('img', { name: 'B waits for A' })).toBeInTheDocument();
    expect(steps().at(-1)).toHaveAttribute('data-phase', 'waiting');

    fireEvent.click(screen.getByRole('button', { name: 'COMMIT in A' }));
    expect(status('B')).toBe('no transaction open');
    expect(screen.queryByRole('img', { name: /waits for/ })).toBeNull();
    expect(steps().map((li) => li.getAttribute('data-phase'))).toEqual(['ran', 'ran', 'waiting', 'ran', 'resumed']);
    // The Playground's own rows are untouched: the sessions run on a copy.
    expect(db.tables.customers?.rows.find((r) => r.id === 1)?.city).not.toMatch(/set by/);
  });

  it('draws a deadlock as both arrows, and names the younger as rolled back', () => {
    const A = (sql: string): SessionStep => ({ session: 'A', sql });
    const B = (sql: string): SessionStep => ({ session: 'B', sql });
    render(
      <Harness
        db={DATASETS.accounts.make()}
        initial={[
          A('BEGIN'),
          B('BEGIN'),
          A('UPDATE accounts_heap SET balance = 1 WHERE id = 1'),
          B('UPDATE accounts_heap SET balance = 2 WHERE id = 2'),
          A('UPDATE accounts_heap SET balance = 3 WHERE id = 2'),
          B('UPDATE accounts_heap SET balance = 4 WHERE id = 1'),
        ]}
      />,
    );
    const drawing = screen.getByRole('img', { name: 'A and B wait for each other; B is rolled back' });
    expect(drawing.querySelectorAll('[data-edge]')).toHaveLength(2);
    expect(screen.getByText(/1 deadlock/)).toBeInTheDocument();
    expect(steps().map((li) => li.getAttribute('data-phase'))).toContain('victim');

    // Undo takes the deadlocking step back: A waits for B again, and the cycle is gone.
    fireEvent.click(screen.getByRole('button', { name: 'Undo last step' }));
    expect(screen.getByRole('img', { name: 'A waits for B' })).toBeInTheDocument();
  });

  it('runs on Cmd+Enter, drops a trailing semicolon, and shows an error on the step', () => {
    render(<Harness db={DATASETS.shop.make()} />);
    const box = screen.getByLabelText('Session B SQL');
    fireEvent.change(box, { target: { value: 'SELECT nope FROM customers;' } });
    fireEvent.keyDown(box, { key: 'Enter', metaKey: true });
    const [row] = steps();
    expect(row).toHaveTextContent('SELECT nope FROM customers');
    expect(row).not.toHaveTextContent('customers;');
    expect(row?.querySelector('.text-evict')).not.toBeNull();
  });

  it("opens a step's run in the Playground, naming whose it is", () => {
    const onShowRun = vi.fn();
    render(<Harness db={DATASETS.shop.make()} initial={[{ session: 'B', sql: 'SELECT * FROM customers WHERE id = 1' }]} onShowRun={onShowRun} />);
    fireEvent.click(screen.getByRole('button', { name: 'Trace of step 1' }));
    expect(onShowRun).toHaveBeenCalledOnce();
    const [sql, run, who] = onShowRun.mock.calls[0] as [string, RunResult, string];
    expect(sql).toBe('SELECT * FROM customers WHERE id = 1');
    expect(run.events.length).toBeGreaterThan(0);
    expect(who).toBe('session B’s step 1');
  });

  it('clears the script, and changes level for every step', () => {
    render(<Harness db={DATASETS.shop.make()} initial={[{ session: 'A', sql: 'BEGIN' }]} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Isolation' }), { target: { value: 'serializable' } });
    expect(status('A')).toBe('T1 open at SERIALIZABLE');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(steps()).toHaveLength(0);
    expect(status('A')).toBe('no transaction open');
  });

  it('crashes the machine with both sessions open, and shows the losers undone newest first (plan.md §29.5 N4)', () => {
    const A = (sql: string): SessionStep => ({ session: 'A', sql });
    const B = (sql: string): SessionStep => ({ session: 'B', sql });
    render(
      <Harness
        db={DATASETS.users.make()}
        initial={[A('BEGIN'), B('BEGIN'), A('UPDATE users SET age = 1 WHERE id = 1'), B('UPDATE users SET age = 2 WHERE id = 2')]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Checkpoint' }));
    fireEvent.click(screen.getByRole('button', { name: 'Crash' }));
    expect(status('A')).toBe('no transaction open');
    expect(status('B')).toBe('no transaction open');
    const crash = steps().at(-1)!;
    expect(crash).toHaveTextContent('Machine');
    expect(crash).toHaveTextContent(/losers T1 and T2/);
    expect([...crash.querySelectorAll('[aria-label="Undo order"] li')].map((li) => li.getAttribute('data-txn'))).toEqual(['T2', 'T1']);
  });

  it('on versions, B reads the old version without waiting, the heap lists both, and VACUUM takes the dead one', () => {
    const A = (sql: string): SessionStep => ({ session: 'A', sql });
    render(<Harness db={DATASETS.accounts.make()} initial={[A('BEGIN'), A('UPDATE accounts_heap SET balance = 1 WHERE id = 2')]} />);
    // On locks there is no heap list; switching keeps the script and replays it on versions.
    expect(screen.queryByRole('region', { name: 'Heap versions' })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Kept as' }), { target: { value: 'versions' } });
    const heap = screen.getByRole('region', { name: 'Heap versions' });
    expect([...heap.querySelectorAll('tr[data-state]')].map((tr) => tr.getAttribute('data-state'))).toEqual(['old', 'live']);

    fireEvent.change(screen.getByLabelText('Session B SQL'), { target: { value: 'SELECT balance FROM accounts_heap WHERE id = 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run in B' }));
    expect(steps().at(-1)).toHaveAttribute('data-phase', 'ran');
    expect(status('B')).toBe('no transaction open');

    fireEvent.click(screen.getByRole('button', { name: 'COMMIT in A' }));
    expect(screen.getByTestId('heap-dead')).toHaveTextContent('1 dead version');
    fireEvent.click(screen.getByRole('button', { name: 'VACUUM in B' }));
    expect(screen.getByTestId('heap-dead')).toHaveTextContent('no dead version');
    expect([...heap.querySelectorAll('tr[data-state]')].map((tr) => tr.getAttribute('data-state'))).toEqual(['live']);
  });
});
