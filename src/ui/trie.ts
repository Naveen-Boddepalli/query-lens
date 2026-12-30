/**
 * plan.md §29.5 V7 `/tools/trie`: a plain trie beside an adaptive radix tree (Leis, Kemper and Neumann, *The Adaptive
 * Radix Tree: ARTful Indexing for Main-Memory Databases*, ICDE 2013). A model beside the engine, like
 * `vectorIndex.ts`: no engine index is a trie.
 *
 * Both index the bytes of a key and never compare whole keys on the way down. The plain trie gives every prefix a node
 * of 256 child pointers. ART changes three things: a node has one of four sizes and grows into the next when it is
 * full; a chain of nodes with one child each is folded into the node below it (*path compression*); and a subtree that
 * holds one key is not built at all, the pointer goes straight to the key (*lazy expansion*).
 *
 * Memory is the paper's: 8-byte pointers, a 16-byte header, and no charge for the keys themselves, which either tree
 * would point to. No key may be a prefix of another, so words end in a zero byte, as the paper's strings do.
 */

export const NODE_KINDS = [
  { capacity: 4, bytes: 16 + 4 + 4 * 8 },
  { capacity: 16, bytes: 16 + 16 + 16 * 8 },
  { capacity: 48, bytes: 16 + 256 + 48 * 8 },
  { capacity: 256, bytes: 16 + 256 * 8 },
] as const;
export type Capacity = (typeof NODE_KINDS)[number]['capacity'];

/** A plain trie's node: an array of 256 pointers and nothing else. */
export const TRIE_NODE_BYTES = 256 * 8;

const kindFor = (children: number) => NODE_KINDS.find((k) => children <= k.capacity)!;
export const bytesOf = (capacity: Capacity): number => NODE_KINDS.find((k) => k.capacity === capacity)!.bytes;

export type Key = readonly number[];

export interface ArtLeaf {
  kind: 'leaf';
  key: Key;
}
export interface ArtInner {
  kind: 'inner';
  capacity: Capacity;
  /** The bytes every key below shares after the ones that led here (path compression). */
  prefix: number[];
  children: Map<number, ArtNode>;
}
export type ArtNode = ArtLeaf | ArtInner;

export interface TrieNode {
  /** A key's last byte leads to the key itself, null here, not to another node. */
  children: Map<number, TrieNode | null>;
}

const sameKey = (a: Key, b: Key) => a.length === b.length && a.every((x, i) => x === b[i]);
const byByte = <T>(children: Map<number, T>): [number, T][] => [...children].sort(([a], [b]) => a - b);

// ---------------------------------------------------------------------------------------------- the plain trie

export function trieInsert(root: TrieNode, key: Key): void {
  let node = root;
  key.forEach((byte, depth) => {
    if (depth === key.length - 1) {
      node.children.set(byte, null);
      return;
    }
    let next = node.children.get(byte);
    if (!next) {
      next = { children: new Map() };
      node.children.set(byte, next);
    }
    node = next;
  });
}

export function trieNodes(root: TrieNode): TrieNode[] {
  return [root, ...[...root.children.values()].flatMap((child) => (child ? trieNodes(child) : []))];
}

// ---------------------------------------------------------------------------------------------- the radix tree

/** What an insert did to the tree. */
export type InsertEvent =
  | { kind: 'first' }
  | { kind: 'duplicate' }
  /** Room in the node: a pointer added. */
  | { kind: 'added'; capacity: Capacity; children: number }
  /** The node was full, so it was copied into the next size. */
  | { kind: 'grew'; from: Capacity; to: Capacity; children: number }
  /** The pointer led straight to another key: a new Node4 tells the two apart (lazy expansion, undone here). */
  | { kind: 'leaf-split'; shared: number }
  /** The key leaves a compressed path part-way: a new Node4 goes in above, with the part they share. */
  | { kind: 'prefix-split'; shared: number };

const commonLength = (a: Key, b: Key) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

export function artInsert(root: ArtNode | null, key: Key): { root: ArtNode; event: InsertEvent } {
  if (!root) return { root: { kind: 'leaf', key }, event: { kind: 'first' } };
  return insertAt(root, key, 0);
}

function insertAt(node: ArtNode, key: Key, depth: number): { root: ArtNode; event: InsertEvent } {
  const rest = key.slice(depth);
  if (node.kind === 'leaf') {
    if (sameKey(node.key, key)) return { root: node, event: { kind: 'duplicate' } };
    const shared = commonLength(node.key.slice(depth), rest);
    const children = new Map<number, ArtNode>([
      [node.key[depth + shared]!, node],
      [rest[shared]!, { kind: 'leaf', key }],
    ]);
    return { root: { kind: 'inner', capacity: 4, prefix: rest.slice(0, shared), children }, event: { kind: 'leaf-split', shared } };
  }

  const shared = commonLength(node.prefix, rest);
  if (shared < node.prefix.length) {
    const below: ArtInner = { ...node, prefix: node.prefix.slice(shared + 1) };
    const children = new Map<number, ArtNode>([
      [node.prefix[shared]!, below],
      [rest[shared]!, { kind: 'leaf', key }],
    ]);
    return { root: { kind: 'inner', capacity: 4, prefix: rest.slice(0, shared), children }, event: { kind: 'prefix-split', shared } };
  }

  const byte = rest[shared]!;
  const child = node.children.get(byte);
  const children = new Map(node.children);
  if (child) {
    const inserted = insertAt(child, key, depth + shared + 1);
    children.set(byte, inserted.root);
    return { root: { ...node, children }, event: inserted.event };
  }
  children.set(byte, { kind: 'leaf', key });
  const from = node.capacity;
  const to = kindFor(children.size).capacity;
  return {
    root: { ...node, capacity: to, children },
    event: to === from ? { kind: 'added', capacity: to, children: children.size } : { kind: 'grew', from, to, children: children.size },
  };
}

/** Every inner node, top down and in byte order, with how deep it sits and the byte that leads to it. */
export function artNodes(root: ArtNode | null, level = 0, via: number | null = null): { node: ArtInner; level: number; via: number | null }[] {
  if (root?.kind !== 'inner') return [];
  return [{ node: root, level, via }, ...byByte(root.children).flatMap(([byte, child]) => artNodes(child, level + 1, byte))];
}

/** The keys in byte order: a radix tree needs no sorting to give them so. */
export function artKeys(root: ArtNode | null): Key[] {
  if (!root) return [];
  return root.kind === 'leaf' ? [root.key] : byByte(root.children).flatMap(([, child]) => artKeys(child));
}

// ---------------------------------------------------------------------------------------------- lookups

export interface LookupStep {
  /** Null for a plain trie's node. */
  capacity: Capacity | null;
  children: number;
  prefix: readonly number[];
  /** The byte the key has here; null when its bytes ran out or the prefix already differed. */
  byte: number | null;
}
export interface Lookup {
  steps: LookupStep[];
  found: boolean;
  end: 'found' | 'no-child' | 'prefix-differs' | 'other-key' | 'empty';
}

export function trieLookup(root: TrieNode, key: Key): Lookup {
  const steps: LookupStep[] = [];
  let node = root;
  for (const byte of key) {
    steps.push({ capacity: null, children: node.children.size, prefix: [], byte });
    const next = node.children.get(byte);
    if (next === undefined) return { steps, found: false, end: 'no-child' };
    if (next === null) return { steps, found: true, end: 'found' };
    node = next;
  }
  return { steps, found: false, end: 'no-child' };
}

export function artLookup(root: ArtNode | null, key: Key): Lookup {
  const steps: LookupStep[] = [];
  let node = root;
  let depth = 0;
  while (node?.kind === 'inner') {
    const { prefix, children, capacity } = node;
    const step = { capacity, children: children.size, prefix };
    if (commonLength(prefix, key.slice(depth)) < prefix.length) {
      steps.push({ ...step, byte: null });
      return { steps, found: false, end: 'prefix-differs' };
    }
    depth += prefix.length;
    const byte = key[depth] ?? null;
    steps.push({ ...step, byte });
    const child = byte === null ? undefined : children.get(byte);
    if (!child) return { steps, found: false, end: 'no-child' };
    node = child;
    depth += 1;
  }
  if (!node) return { steps, found: false, end: 'empty' };
  const found = sameKey(node.key, key);
  return { steps, found, end: found ? 'found' : 'other-key' };
}

// ---------------------------------------------------------------------------------------------- keys

export const KEY_SETS = ['dense', 'sparse', 'words'] as const;
export type KeySet = (typeof KEY_SETS)[number];
export const TRIE_LIMITS = { minKeys: 1, maxKeys: 300, maxSeed: 999_999 } as const;

/** Column names: many share their start, and `order` is itself the start of `order_id`. */
const TABLES = [
  'account', 'buffer', 'column', 'customer', 'department', 'employee', 'index', 'invoice', 'lock', 'order',
  'page', 'payment', 'product', 'project', 'query', 'session', 'shipment', 'supplier', 'table', 'transaction',
];
const FIELDS = ['', '_id', '_name', '_type', '_count', '_size', '_cost', '_key', '_date', '_time', '_status', '_state', '_total', '_note', '_owner'];

function generator(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A whole number as its four bytes, highest first, so that byte order is number order. */
export const numberKey = (n: number): Key => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
export const wordKey = (word: string): Key => [...new TextEncoder().encode(word), 0];

/** The keys of a set in the order they are inserted, so the first `n` are the tree before the last `n - k` went in. */
export function demoKeys(set: KeySet, n: number, seed: number): string[] {
  if (set === 'dense') return Array.from({ length: n }, (_, i) => String(i));
  const next = generator(seed);
  if (set === 'sparse') {
    const out = new Set<string>();
    while (out.size < n) out.add(String(Math.floor(next() * 4294967296)));
    return [...out];
  }
  const words = TABLES.flatMap((table) => FIELDS.map((field) => table + field));
  for (let i = words.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [words[i], words[j]] = [words[j]!, words[i]!];
  }
  return words.slice(0, n);
}

/** What a visitor typed as a key of this set, or null when it cannot be one. */
export function readKey(set: KeySet, text: string): Key | null {
  const t = text.trim();
  if (set === 'words') return /^[a-z_]{1,24}$/.test(t) ? wordKey(t) : null;
  return /^\d{1,10}$/.test(t) && Number(t) < 4294967296 ? numberKey(Number(t)) : null;
}

/** One byte as the page shows it: a letter for a word (its end as ∎), two hex digits for a number. */
export function showByte(set: KeySet, byte: number): string {
  if (set !== 'words') return byte.toString(16).padStart(2, '0');
  return byte === 0 ? '∎' : String.fromCharCode(byte);
}

// ---------------------------------------------------------------------------------------------- the plan

export interface Memory {
  nodes: number;
  bytes: number;
  perKey: number;
}

export interface TriePlan {
  keys: string[];
  trie: TrieNode;
  art: ArtNode | null;
  /** What the last insert did to the radix tree. */
  lastEvent: InsertEvent | null;
  /** How many radix-tree nodes there are of each size. */
  kinds: { capacity: Capacity; count: number }[];
  memory: {
    trie: Memory;
    /** The plain trie's nodes, each in the smallest size that fits: ART without folding any paths. */
    sized: Memory;
    art: Memory;
  };
}

export function planTrie(set: KeySet, n: number, seed: number): TriePlan {
  const count = Math.max(TRIE_LIMITS.minKeys, Math.min(TRIE_LIMITS.maxKeys, Math.round(n)));
  const keys = demoKeys(set, count, seed);
  const trie: TrieNode = { children: new Map() };
  let art: ArtNode | null = null;
  let lastEvent: InsertEvent | null = null;
  for (const text of keys) {
    const key = readKey(set, text)!;
    trieInsert(trie, key);
    const inserted = artInsert(art, key);
    art = inserted.root;
    lastEvent = inserted.event;
  }

  const plain = trieNodes(trie);
  const inner = artNodes(art);
  const memory = (nodes: number, bytes: number): Memory => ({ nodes, bytes, perKey: bytes / keys.length });
  return {
    keys,
    trie,
    art,
    lastEvent,
    kinds: NODE_KINDS.map(({ capacity }) => ({ capacity, count: inner.filter((x) => x.node.capacity === capacity).length })),
    memory: {
      trie: memory(plain.length, plain.length * TRIE_NODE_BYTES),
      sized: memory(plain.length, plain.reduce((sum, x) => sum + kindFor(x.children.size).bytes, 0)),
      art: memory(inner.length, inner.reduce((sum, x) => sum + bytesOf(x.node.capacity), 0)),
    },
  };
}
