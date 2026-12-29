import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  artInsert, artKeys, artLookup, artNodes, bytesOf, demoKeys, KEY_SETS, NODE_KINDS, numberKey, planTrie, readKey,
  TRIE_LIMITS, TRIE_NODE_BYTES, trieInsert, trieLookup, trieNodes, wordKey,
} from '../trie.ts';
import type { ArtNode, InsertEvent, Key, TrieNode } from '../trie.ts';

/** plan.md §29.5 V7. The two trees share no code below `insert`, so each is a check on the other. */

const build = (keys: readonly Key[]) => {
  const trie: TrieNode = { children: new Map() };
  let art: ArtNode | null = null;
  const events: InsertEvent[] = [];
  for (const key of keys) {
    trieInsert(trie, key);
    const r = artInsert(art, key);
    art = r.root;
    events.push(r.event);
  }
  return { trie, art, events };
};
const text = (key: Key) => key.map((b) => b.toString(16).padStart(2, '0')).join('');

/** Short words over two letters share many prefixes; numbers under 700 fill nodes past 48 children. */
const words = fc.array(fc.stringMatching(/^[ab]{1,6}$/), { minLength: 1, maxLength: 40 }).map((ws) => ws.map(wordKey));
const numbers = fc.array(fc.oneof(fc.integer({ min: 0, max: 700 }), fc.nat(4294967295)), { minLength: 1, maxLength: 200 }).map((ns) => ns.map(numberKey));
const keySets = fc.oneof(words, numbers);

describe('the adaptive radix tree', () => {
  it('holds exactly the keys inserted, in byte order, and both trees agree on every lookup', () => {
    fc.assert(
      fc.property(keySets, keySets, (keys, probes) => {
        const { trie, art } = build(keys);
        const held = new Set(keys.map(text));
        expect(artKeys(art).map(text)).toEqual([...held].sort());
        for (const probe of [...keys, ...probes]) {
          expect(artLookup(art, probe).found, text(probe)).toBe(held.has(text(probe)));
          expect(trieLookup(trie, probe).found, text(probe)).toBe(held.has(text(probe)));
        }
      }),
    );
  });

  it("has one inner node for each of the trie's nodes that branches, with the same children, in the smallest size that fits", () => {
    fc.assert(
      fc.property(keySets, (keys) => {
        const { trie, art } = build(keys);
        const inner = artNodes(art).map((x) => x.node);
        const branching = trieNodes(trie).map((x) => x.children.size).filter((n) => n > 1);
        expect(inner.map((x) => x.children.size).sort()).toEqual(branching.sort());
        for (const node of inner) expect(node.capacity).toBe(NODE_KINDS.find((k) => k.capacity >= node.children.size)!.capacity);
      }),
    );
  });

  it('never visits more nodes than the trie, and is the same tree whatever order the keys came in', () => {
    fc.assert(
      fc.property(keySets, (keys) => {
        const { trie, art } = build(keys);
        for (const key of keys) expect(artLookup(art, key).steps.length).toBeLessThanOrEqual(trieLookup(trie, key).steps.length);
        const shape = (root: ArtNode | null) => artNodes(root).map((x) => [x.level, x.via, x.node.capacity, x.node.prefix, x.node.children.size]);
        expect(shape(build([...keys].reverse()).art)).toEqual(shape(art));
      }),
    );
  });

  it("stays within the paper's 52 bytes a key, whatever the keys", () => {
    expect(NODE_KINDS.map((k) => k.bytes)).toEqual([52, 160, 656, 2064]);
    fc.assert(
      fc.property(keySets, (keys) => {
        const { art } = build(keys);
        const bytes = artNodes(art).reduce((sum, x) => sum + bytesOf(x.node.capacity), 0);
        expect(bytes).toBeLessThanOrEqual(52 * new Set(keys.map(text)).size);
      }),
    );
  });

  it('grows a node when it is full: at the 5th, 17th and 49th key', () => {
    const { events } = build(Array.from({ length: 60 }, (_, i) => numberKey(i)));
    expect(events.flatMap((e, i) => (e.kind === 'grew' ? [[i + 1, e.from, e.to]] : []))).toEqual([[5, 4, 16], [17, 16, 48], [49, 48, 256]]);
  });

  it('says how an insert changed the tree', () => {
    const { events } = build(['select', 'selection', 'sort', 'selects', 'sort'].map(wordKey));
    expect(events).toEqual([
      { kind: 'first' },
      { kind: 'leaf-split', shared: 6 },
      { kind: 'prefix-split', shared: 1 },
      { kind: 'added', capacity: 4, children: 3 },
      { kind: 'duplicate' },
    ]);
  });

  it('says why a lookup missed', () => {
    const { art, trie } = build(['select', 'selection', 'sort'].map(wordKey));
    const end = (w: string) => artLookup(art, wordKey(w)).end;
    expect([end('sort'), end('table'), end('scan'), end('sexy'), end('sorted')]).toEqual(['found', 'prefix-differs', 'no-child', 'prefix-differs', 'other-key']);
    expect(trieLookup(trie, wordKey('sorted')).end).toBe('no-child');
    expect(artLookup(null, wordKey('a')).end).toBe('empty');
  });
});

describe('planTrie', () => {
  it('256 dense numbers are one Node256: 8.1 bytes a key, as the paper reports', () => {
    const p = planTrie('dense', 256, 1);
    expect(p.kinds.map((k) => k.count)).toEqual([0, 0, 0, 1]);
    expect(p.memory.art.bytes).toBe(2064);
    expect(p.memory.art.perKey).toBeCloseTo(8.06, 2);
    expect(p.memory.trie).toMatchObject({ nodes: 4, bytes: 4 * TRIE_NODE_BYTES });
  });

  it.each(KEY_SETS)('%s: distinct keys that read back, and folding paths never costs memory', (set) => {
    const keys = demoKeys(set, TRIE_LIMITS.maxKeys, 1);
    expect(new Set(keys).size).toBe(TRIE_LIMITS.maxKeys);
    expect(keys.every((k) => readKey(set, k) !== null)).toBe(true);
    // The first n are the same whatever n is, so raising n by one is an insert.
    expect(demoKeys(set, 20, 1)).toEqual(keys.slice(0, 20));
    for (const n of [1, 2, 40, 300]) {
      const { memory } = planTrie(set, n, 1);
      expect(memory.art.bytes).toBeLessThanOrEqual(memory.sized.bytes);
      expect(memory.sized.bytes).toBeLessThanOrEqual(memory.trie.nodes * 2064);
    }
  });

  it('refuses what is not a key of the set', () => {
    expect([readKey('words', 'Sort'), readKey('words', ''), readKey('dense', '-1'), readKey('sparse', '4294967296')]).toEqual([null, null, null, null]);
    expect(readKey('dense', ' 258 ')).toEqual([0, 0, 1, 2]);
  });
});
