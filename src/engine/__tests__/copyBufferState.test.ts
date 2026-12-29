import { describe, expect, it } from 'vitest';
import { copyBufferState } from '../storage/policy.ts';
import type { BufferState } from '../storage/policy.ts';

/** `Required`, so a field added to the state has to be added here, and then to the copy if it can change in place. */
const full = (): Required<BufferState> => ({
  frames: [{ frameId: 0, pageId: 7, usageCount: 2, pinCount: 1, lastUsedAt: 9, loadedAt: 3 }],
  now: 9,
  hand: 0,
  lookahead: [7, 8],
  lookaheadCursor: 1,
  history: { 7: [3, 9] },
  queues: { 0: 'am' },
  ghost: [4],
});

describe('copyBufferState', () => {
  it('is what a structured clone gives', () => {
    expect(copyBufferState(full())).toEqual(structuredClone(full()));
  });

  it('leaves the optional fields out when the state has none', () => {
    const bare: BufferState = { frames: [], now: 0, hand: 0, lookaheadCursor: 0 };
    expect(Object.keys(copyBufferState(bare)).sort()).toEqual(Object.keys(bare).sort());
  });

  it('shares nothing a policy changes in place', () => {
    const state = full();
    const copy = copyBufferState(state);
    copy.frames[0]!.pinCount = 5;
    copy.frames.push({ ...copy.frames[0]! });
    copy.history![7]!.push(10);
    copy.queues![0] = 'a1in';
    copy.ghost!.push(1);
    expect(state).toEqual(full());
  });
});
