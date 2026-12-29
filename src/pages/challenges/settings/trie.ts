/** The trie challenge, run on the tool's own driver. */

import { planTrie } from '../../../ui/trie.ts';
import type { KeySet } from '../../../ui/trie.ts';
import { storageHref } from '../../learn/storageScenarios.ts';
import { fixed, num, SEED, str } from './shared.ts';
import type { Checkers } from './shared.ts';

export const CHECKERS: Checkers = {
  'nine-bytes-a-key': (v) => {
    const n = num(v, 'n');
    // The select control offers only the driver's own sets.
    const set = str(v, 'set') as KeySet;
    const { memory, kinds } = planTrie(set, n, SEED);
    return {
      passed: n >= 2 && memory.art.perKey < 9,
      facts: [
        { label: 'keys', value: String(n) },
        { label: 'radix-tree nodes', value: String(memory.art.nodes) },
        { label: 'of each size (4, 16, 48, 256)', value: kinds.map((k) => String(k.count)).join(', ') },
        { label: 'bytes a key', value: fixed(memory.art.perKey, 1) },
        { label: 'bytes a key in a plain trie', value: fixed(memory.trie.perKey, 1) },
      ],
      toolHref: storageHref({ tool: 'trie', set, n, seed: SEED }),
    };
  },
};
