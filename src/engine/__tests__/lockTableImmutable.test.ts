import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { downgrade, emptyTable, forget, LOCK_MODES, release, releaseAll, request } from '../locks/lockTable.ts';
import type { LockTableState } from '../locks/lockTable.ts';

/** Any write to a frozen object throws, since a module is strict code. */
function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

const step = fc.record({
  op: fc.constantFrom('request', 'request', 'request', 'release', 'releaseAll', 'abort', 'downgrade', 'forget'),
  txn: fc.constantFrom('T1', 'T2', 'T3'),
  resource: fc.constantFrom('r', 's'),
  mode: fc.constantFrom(...LOCK_MODES),
});

const label = (resource: string) => resource;

describe('the lock table', () => {
  it('never changes the state it is given, whatever the operation', () => {
    const kinds = new Set<string>();
    fc.assert(
      fc.property(fc.array(step, { maxLength: 25, size: 'max' }), (steps) => {
        let state: LockTableState = freeze(emptyTable());
        for (const { op, txn, resource, mode } of steps) {
          if (op === 'request') {
            const outcome = request(state, txn, resource, mode, label);
            kinds.add(outcome.kind);
            state = freeze(outcome.state);
          } else if (op === 'release') state = freeze(release(state, txn, resource, mode, label).state);
          else if (op === 'downgrade') state = freeze(downgrade(state, txn, resource, mode, label).state);
          else if (op === 'forget') state = freeze(forget(state, txn));
          else state = freeze(releaseAll(state, txn, label, op === 'abort').state);
        }
      }),
      { numRuns: 300, seed: 7 },
    );
    // Every outcome came up, so every path was held to it.
    expect([...kinds].sort()).toEqual(['already-held', 'blocked', 'deadlock', 'granted', 'transaction-aborted']);
  });
});
