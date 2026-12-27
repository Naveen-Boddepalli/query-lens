/** Two-session examples shared by the schedule presets and the snapshots lesson. */
export const SAFE_REPORT = [
  ['A', 'BEGIN'],
  ['A', 'UPDATE accounts SET balance = 0 WHERE id = 1'],
  ['B', 'BEGIN READ ONLY DEFERRABLE'],
  ['B', 'SELECT balance FROM accounts WHERE id = 1'],
  ['B', 'COMMIT'],
  ['A', 'COMMIT'],
] as const;

export const EARLY_PIVOT = [
  ['A', 'BEGIN'],
  ['B', 'BEGIN'],
  ['A', 'SELECT * FROM accounts WHERE id <= 2'],
  ['B', 'SELECT * FROM accounts WHERE id <= 2'],
  ['A', 'UPDATE accounts SET balance = 0 WHERE id = 1'],
  ['A', 'COMMIT'],
  ['B', 'UPDATE accounts SET balance = 0 WHERE id = 2'],
  ['B', 'COMMIT'],
] as const;
