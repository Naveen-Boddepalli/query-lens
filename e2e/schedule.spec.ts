import { expect, test } from '@playwright/test';

// plan.md §25.4 D1: two sessions, one database, no concurrency control — and the schedule is the URL.
test('B reads what A has not committed, it is named, and the schedule survives a reload', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Clear' }).click();

  await page.getByRole('button', { name: 'BEGIN' }).click();
  const statement = page.getByLabel('Statement');
  await statement.fill('UPDATE accounts SET balance = 0 WHERE id = 1');
  await statement.press('Enter');
  await page.getByRole('radio', { name: 'B', exact: true }).click();
  await statement.fill('SELECT balance FROM accounts WHERE id = 1');
  await statement.press('Enter');

  const dirty = page.getByRole('note').filter({ hasText: 'Dirty read' });
  await expect(dirty).toBeVisible();
  await expect.poll(() => page.url()).toContain('s=');

  await page.reload();
  await expect(dirty).toBeVisible();

  // A is still the default session after a reload. Rolling back puts the balance back.
  await page.getByRole('button', { name: 'ROLLBACK' }).click();
  const end = page.getByRole('table', { name: 'accounts at the end' });
  await expect(end.getByRole('row').nth(1).getByRole('cell').nth(2)).toHaveText('100');
});

test('a write over another session’s uncommitted change is a dirty write, and the rollback cannot undo it', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Dirty write' }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Dirty write' })).toBeVisible();
  await expect(page.getByText('could not be put back')).toBeVisible();
  const end = page.getByRole('table', { name: 'accounts at the end' });
  await expect(end.getByRole('row').nth(1).getByRole('cell').nth(2)).toHaveText('50');
});

// plan.md §25.4 D2: the same schedules under strict two-phase locking, enforced by the engine's lock table.
test('with page locks a read waits for the writer, then sees what it committed', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Blocked reader' }).click();
  await expect(page.getByText('blocked on a lock')).toBeVisible();
  await expect(page.getByText('resumed', { exact: true })).toBeVisible();
  await expect(page.getByRole('note')).toHaveCount(0);
});

test('a row lock lets a neighbour through that a page lock held back', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Page vs row' }).click();
  await expect(page.getByText('blocked on a lock')).toBeVisible();
  await page.getByRole('radio', { name: 'Row locks' }).click();
  await expect(page.getByText('blocked on a lock')).toHaveCount(0);
});

test('a deadlock rolls back the youngest transaction and the other finishes', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Deadlock' }).click();
  await expect(page.getByText('rolled back', { exact: true })).toBeVisible();
  const end = page.getByRole('table', { name: 'accounts at the end' });
  await expect(end.getByRole('row').nth(1).getByRole('cell').nth(2)).toHaveText('1');
  await expect(end.getByRole('row').nth(2).getByRole('cell').nth(2)).toHaveText('3');
});

// plan.md §25.4 D3: isolation levels are lock durations, and each one lets a different anomaly through.
test('repeatable read lets a phantom in; serializable makes the insert wait', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Phantom', exact: true }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Phantom' })).toBeVisible();

  await page.getByRole('radio', { name: 'Serializable' }).click();
  await expect(page.getByRole('note')).toHaveCount(0);
  await expect(page.getByText('blocked on a lock')).toBeVisible();
});

test('read committed gives its read locks back, so a repeated read changes and an update is lost', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Non-repeatable read' }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Non-repeatable read' })).toBeVisible();

  await page.getByRole('button', { name: 'Lost update' }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Lost update' })).toBeVisible();

  await page.getByRole('radio', { name: 'Repeatable read' }).click();
  await expect(page.getByRole('note')).toHaveCount(0);
});

// plan.md §25.4 D4: versions and snapshots instead of read locks.
test('under MVCC a reader never waits, and a snapshot repeats its read', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Snapshot read' }).click();
  await expect(page.getByText('blocked on a lock')).toHaveCount(0);
  await expect(page.getByRole('note')).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Row versions at the end' })).toBeVisible();

  await page.getByRole('radio', { name: 'Read committed' }).click();
  await expect(page.getByRole('note').filter({ hasText: 'Non-repeatable read' })).toBeVisible();
});

test('first committer wins, and write skew needs serializable to be stopped', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'First committer wins' }).click();
  await expect(page.getByText('rolled back', { exact: true })).toBeVisible();
  await expect(page.getByText('Could not serialize access due to a concurrent update')).toBeVisible();

  await page.getByRole('button', { name: 'Write skew' }).click();
  await expect(page.getByText('rolled back', { exact: true })).toHaveCount(0);
  const end = page.getByRole('table', { name: 'accounts at the end' });
  await expect(end.getByRole('row').nth(1).getByRole('cell').nth(2)).toHaveText('0');
  await expect(end.getByRole('row').nth(2).getByRole('cell').nth(2)).toHaveText('0');

  await page.getByRole('radio', { name: 'Serializable' }).click();
  await expect(page.getByText('Could not serialize access: ')).toBeVisible();
  await expect(end.getByRole('row').nth(2).getByRole('cell').nth(2)).toHaveText('100');
});

test('SERIALIZABLE on SSI: SIREAD marks, two rw edges, and the second commit refused (plan.md §28.5 Q2)', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Two rw edges' }).click();
  await expect(page.getByRole('radio', { name: 'SSI' })).toBeChecked();
  await expect.poll(() => page.url()).toContain('z=ssi');
  const panel = page.getByRole('region', { name: 'SIREAD marks and rw-antidependencies' });
  await expect(panel).toContainText('T1 (A) marks accounts where id <= 2');
  await expect(panel.getByRole('status')).toContainText('Step 5: T2 →rw T1');
  await expect(panel.getByRole('status')).toContainText('Step 6: T1 →rw T2');
  await expect(page.getByText(/read\/write dependencies among transactions — T2 and T1 each read what the other wrote/)).toBeVisible();
  // The read check refuses the same commit, for a different reason.
  await page.getByRole('radio', { name: 'Read check' }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText(/Could not serialize access: a row this transaction read has been changed/)).toBeVisible();
});

test('SSI certifies the report and refuses an early pivot on the second edge', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Safe report' }).click();
  await expect(page.getByText('waiting for a safe snapshot', { exact: true })).toBeVisible();
  await expect(page.getByText(/B reads a safe snapshot without SIREAD marks/)).toBeVisible();
  await expect(page.getByRole('table', { name: 'Rows step 4 returned' })).toContainText('100');
  await page.getByRole('button', { name: 'Early pivot' }).click();
  const victim = page.getByRole('listitem').filter({ hasText: 'Could not serialize access' });
  await expect(victim).toContainText('UPDATE accounts SET balance = 0 WHERE id = 2');
  await expect(victim).toContainText('T1 committed first');
});

test('dead versions pile up and VACUUM reclaims them', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Dead tuples' }).click();
  await expect(page.getByText(/4 dead versions no snapshot can see again/)).toBeVisible();
  await page.getByRole('button', { name: 'VACUUM' }).click();
  await expect(page.getByText(/No dead versions/)).toBeVisible();
});

test('a visibility question is answered against the session’s snapshot, and revealed', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Snapshot read' }).click();
  // Leave A's transaction open, so its snapshot is still the one taken before B's update committed.
  await page.getByRole('button', { name: 'Remove step 5' }).click();
  const quiz = page.getByRole('region', { name: 'Visibility question' });
  await expect(quiz).toBeVisible();
  await quiz.getByLabel('Session').selectOption('A');
  // The first version listed is the one B replaced: A's snapshot has not seen that replacement.
  await quiz.getByLabel('Version').selectOption({ index: 0 });
  await quiz.getByRole('button', { name: 'Yes, it sees it' }).click();
  await expect(quiz.getByRole('status')).toContainText('Right.');
  await expect(quiz.getByRole('status')).toContainText('still there');

  // B, running as its own autocommit statement, has seen it, and the same question is answered the other way.
  await quiz.getByLabel('Session').selectOption('B');
  await quiz.getByRole('button', { name: 'Yes, it sees it' }).click();
  await expect(quiz.getByRole('status')).toContainText('Not quite.');
});

test('dead versions can push a heap past the pool, and a VACUUM brings it back', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Dead tuples' }).click();
  const cost = page.getByRole('region', { name: 'What the dead versions cost' });
  await expect(cost.getByRole('status')).toContainText('read 18 pages from disk as it is (6 pages), and 5 after a VACUUM (5 pages)');
});

// plan.md §27.5 T1: the run as a precedence graph, its cycle named, beside the replay check.
test('a lost update draws a cycle in the precedence graph, and the replay check agrees', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Lost update' }).click();
  const panel = page.getByRole('region', { name: 'Precedence graph' });
  await expect(panel.getByRole('status')).toContainText(/^Cycle: (A → B → A|B → A → B)\./);
  await expect(panel.getByRole('img', { name: /^Precedence graph:/ })).toBeVisible();
  await expect(panel.getByText('The replay check agrees')).toBeVisible();
  await expect(panel.getByRole('cell', { name: 'rw — read it, then the other overwrote it' })).toBeVisible();
});

// plan.md §27.5 T2: intention locks above every row lock, and escalation's price.
test('escalation trades three row locks for a table lock, and a reader of another row waits', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Escalation' }).click();
  await expect(page.getByRole('radio', { name: 'After 2 locks' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText(/A would hold more than 2 locks on accounts, so it escalates/)).toBeVisible();
  await expect(page.getByText('B requests an intention-shared (IS) lock on the table accounts, held by A — it must wait.')).toBeVisible();
  await expect.poll(() => page.url()).toContain('e=2');
});

test('next-key locks keep the phantom out: the insert waits on a gap, drawn on the index leaf', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Phantom', exact: true }).click();
  await expect(page.getByText(/^Phantom: A ran this query twice/)).toBeVisible();
  await page.getByRole('radiogroup', { name: 'Gap locks' }).getByRole('radio', { name: 'Next-key' }).click();
  await expect(page.getByText(/^Phantom: A ran this query twice/)).toHaveCount(0);
  await expect(page.getByText('B requests an exclusive lock on the gap above the last key in accounts.id, held by A — it must wait.')).toBeVisible();
  // Open where the insert waits: every gap of the index is A's, and B waits on the last.
  const leaves = page.getByRole('list', { name: 'Leaves of accounts.id, with their gaps' }).first();
  await expect(leaves.getByText('the gap past the last key: A holds S, B waits for X')).toBeAttached();
  await expect(leaves.getByText('the gap below id = 1: A holds S')).toBeAttached();
  await expect.poll(() => page.url()).toContain('g=1');
});

test('the gap-lock example: a range locks its own gaps, a row outside it is free, an insert past it waits', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Gap lock', exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Gap locks' }).getByRole('radio', { name: 'Next-key' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText(/A also locks 3 gaps in accounts\.id/)).toBeVisible();
  await expect(page.getByText('1 row updated in accounts, committed at once (autocommit).')).toBeVisible();
  const leaves = page.getByRole('list', { name: 'Leaves of accounts.id, with their gaps' }).first();
  await expect(leaves.getByText('the gap below id = 19: A holds S')).toBeAttached();
  await expect(leaves.getByText('the gap below id = 18: A holds S')).toHaveCount(0);
  await expect(page.getByText('B is promoted from waiting to holding an exclusive lock on the gap above the last key in accounts.id.')).toBeVisible();
});

test('InnoDB’s versions: a plain read is a snapshot, a FOR UPDATE a current read under next-key locks (plan.md §28.5 Q5)', async ({ page }) => {
  await page.goto('/tools/schedule');
  await page.getByRole('button', { name: 'Locking read', exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Whose versions' }).getByRole('radio', { name: 'InnoDB' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radiogroup', { name: 'How serializable is enforced' })).toHaveCount(0);
  await expect(page.getByText(/InnoDB’s repeatable read: a plain read sees one snapshot per transaction/)).toBeVisible();
  await expect(page.getByText(/A's FOR UPDATE is a current read: it reads what is committed now/)).toBeVisible();
  await expect(page.getByText(/A also locks 3 gaps in accounts\.id/)).toBeVisible();
  await expect(page.getByText('B requests an exclusive lock on the gap above the last key in accounts.id, held by A — it must wait.')).toBeVisible();
  await expect.poll(() => page.url()).toContain('f=innodb');

  // PostgreSQL's versions: the locking read is refused, the row having changed since A's snapshot.
  await page.getByRole('radiogroup', { name: 'Whose versions' }).getByRole('radio', { name: 'PostgreSQL' }).click();
  await expect(page.getByText(/Could not serialize access due to a concurrent update: a row this FOR UPDATE read/)).toBeVisible();
  await expect.poll(() => page.url()).not.toContain('f=innodb');
});
