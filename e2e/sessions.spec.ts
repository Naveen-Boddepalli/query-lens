import { expect, test } from '@playwright/test';

// plan.md §29.5 N1: two sessions on one database, one log and the engine's lock table. A wait is drawn, a commit lets
// it run, and the link replays the whole script.
test('B waits for the row A holds, runs when A commits, and the link replays it', async ({ page }) => {
  await page.goto('/playground?t=shop');
  await page.getByRole('button', { name: 'Two sessions', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Two sessions' });

  await dialog.getByRole('button', { name: 'BEGIN in A' }).click();
  await dialog.getByRole('button', { name: 'Run in A' }).click();
  await dialog.getByRole('button', { name: 'Run in B' }).click();
  await expect(dialog.getByTestId('session-B-status')).toHaveText('waiting for A');
  await expect(dialog.getByRole('img', { name: 'B waits for A' })).toBeVisible();
  await expect(page).toHaveURL(/[?&]ab=/);

  await dialog.getByRole('button', { name: 'COMMIT in A' }).click();
  await expect(dialog.getByTestId('session-B-status')).toHaveText('no transaction open');
  await expect(dialog.locator('li[data-phase="resumed"]')).toContainText("SET city = 'set by B'");

  // A reload opens the dialog on the same four steps, once the address bar has caught up with the last.
  await expect(page).toHaveURL(/COMMIT/);
  await page.reload();
  const again = page.getByRole('dialog', { name: 'Two sessions' });
  await expect(again.locator('li[data-phase]')).toHaveCount(5);
  await expect(again.getByText('4 run')).toBeVisible();

  // Trace opens B's resumed update in the Playground's own stages, and says whose run it is.
  await again.getByRole('button', { name: 'Trace of step 3' }).click();
  await expect(again).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Showing session B’s step 3' })).toBeVisible();
});

test('a deadlock is drawn as a cycle, and the younger transaction is rolled back', async ({ page }) => {
  const script = [
    ['A', 'BEGIN'],
    ['B', 'BEGIN'],
    ['A', 'UPDATE accounts_heap SET balance = 1 WHERE id = 1'],
    ['B', 'UPDATE accounts_heap SET balance = 2 WHERE id = 2'],
    ['A', 'UPDATE accounts_heap SET balance = 3 WHERE id = 2'],
    ['B', 'UPDATE accounts_heap SET balance = 4 WHERE id = 1'],
  ];
  await page.goto(`/playground?t=accounts&ab=${encodeURIComponent(JSON.stringify(script))}&ab.level=s`);
  const dialog = page.getByRole('dialog', { name: 'Two sessions' });
  await expect(dialog.getByLabel('Isolation')).toHaveValue('serializable');
  await expect(dialog.getByRole('img', { name: 'A and B wait for each other; B is rolled back' })).toBeVisible();
  await expect(dialog.locator('li[data-phase="victim"]')).toContainText('Deadlock');
});

// plan.md §29.5 N2: on versions, a reader takes no lock and reads, from the heap page, the version its snapshot sees.
test('on versions, B’s snapshot reads the old row A replaced, and VACUUM takes it away', async ({ page }) => {
  const script = [
    ['B', 'BEGIN'],
    ['B', 'SELECT balance FROM accounts_heap WHERE id = 2'],
    ['A', 'UPDATE accounts_heap SET balance = 1 WHERE id = 2'],
    ['B', 'SELECT balance FROM accounts_heap WHERE id = 2'],
  ];
  await page.goto(`/playground?t=accounts&ab=${encodeURIComponent(JSON.stringify(script))}&ab.v=1`);
  const dialog = page.getByRole('dialog', { name: 'Two sessions' });
  await expect(dialog.getByLabel('Kept as')).toHaveValue('versions');
  await expect(dialog.locator('li[data-phase="waiting"]')).toHaveCount(0);
  const heap = dialog.getByRole('region', { name: 'Heap versions' });
  await expect(heap.locator('tr[data-state="old"]')).toHaveCount(1);
  await expect(heap.locator('tr[data-state="live"]')).toContainText('"balance":1');

  // B's second read skips the new version on its heap page: the trace says so.
  await dialog.getByRole('button', { name: 'Trace of step 4' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Showing session B’s step 4' })).toBeVisible();
  await page.getByRole('button', { name: 'Two sessions (4)' }).click();

  // Once B ends, nobody needs the old version, and VACUUM takes it.
  const again = page.getByRole('dialog', { name: 'Two sessions' });
  await again.getByRole('button', { name: 'COMMIT in B' }).click();
  await expect(again.getByTestId('heap-dead')).toHaveText(/^1 dead version/);
  await again.getByRole('button', { name: 'VACUUM in A' }).click();
  await expect(again.getByTestId('heap-dead')).toHaveText('no dead version');
  await expect(page).toHaveURL(/ab\.v=1/);
});

// plan.md §29.5 N4: a crash with both sessions open recovers to what committed, and the link replays the crash.
test('a crash with both sessions open undoes both losers, and the link replays it', async ({ page }) => {
  const script = [
    ['A', 'BEGIN'],
    ['B', 'BEGIN'],
    ['A', 'UPDATE users SET age = 1 WHERE id = 1'],
    ['B', 'UPDATE users SET age = 2 WHERE id = 2'],
  ];
  await page.goto(`/playground?t=users&ab=${encodeURIComponent(JSON.stringify(script))}`);
  const dialog = page.getByRole('dialog', { name: 'Two sessions' });
  await dialog.getByRole('button', { name: 'Checkpoint' }).click();
  await dialog.getByRole('button', { name: 'Crash' }).click();
  await expect(dialog.getByTestId('session-A-status')).toHaveText('no transaction open');
  const crash = dialog.locator('li[data-phase]').last();
  await expect(crash).toContainText('losers T1 and T2');
  await expect(crash.getByRole('list', { name: 'Undo order' }).getByRole('listitem')).toHaveCount(2);

  // B's update ran on the recovered database: the crash left no lock behind.
  await dialog.getByLabel('Session B SQL').fill('UPDATE users SET age = 3 WHERE id = 1');
  await dialog.getByRole('button', { name: 'Run in B' }).click();
  await expect(dialog.locator('li[data-phase]').last()).toHaveAttribute('data-phase', 'ran');
  await expect(page).toHaveURL(/CRASH/);
});
