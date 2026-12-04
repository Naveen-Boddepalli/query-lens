import { describe, expect, it } from 'vitest';
import type { ScheduleStep } from '../../engine/schedule.ts';
import { SSI_EXAMPLES } from '../ssiExamples.ts';

/** plan.md §28.5 Q2: what the concurrency page says of its two three-transaction schedules is what the engine does. */
describe('the SSI examples', () => {
  const [first, last] = SSI_EXAMPLES;

  it('with A committed before C, the check aborts B and SSI aborts nobody', () => {
    expect(first).toMatchObject({ id: 'reader-first', check: ['B'], ssi: [], serialOrder: ['A', 'B', 'C'] });
  });

  it('with C committed first, both abort B — SSI’s a false positive, since unchecked the run is serializable', () => {
    expect(last).toMatchObject({ id: 'reader-last', check: ['B'], ssi: ['B'], serialOrder: ['A', 'B', 'C'] });
  });

  it('the two schedules differ only in where A commits', () => {
    const others = (steps: readonly ScheduleStep[]) => steps.filter((s) => !(s.session === 'A' && s.sql === 'COMMIT'));
    expect(others(first!.steps)).toEqual(others(last!.steps));
  });
});
