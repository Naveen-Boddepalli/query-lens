import { useMemo, useState } from 'react';
import { artLookup, artNodes, KEY_SETS, planTrie, readKey, showByte, TRIE_LIMITS, TRIE_NODE_BYTES, trieLookup } from '../../ui/trie.ts';
import type { InsertEvent, KeySet, Lookup, LookupStep, Memory } from '../../ui/trie.ts';
import { btnGhost, inputField } from '../../ui/primitives.ts';
import { useAddressBarQuery } from '../../ui/addressBar.ts';
import {
  ControlGroup,
  ControlRow,
  hintIdFor,
  Inspector,
  MetricStrip,
  ResponsiveTable,
  Segmented,
  StagePanel,
  Stepper,
  ToolHeader,
  ToolSection,
  ToolShell,
} from '../../ui/tool/index.ts';

/**
 * The trie standalone (plan.md §29.5 V7 `/tools/trie`): a plain trie beside an adaptive radix tree over the same keys.
 * Its driver is `src/ui/trie.ts`.
 *
 * The key count is the insert control: keys go in in a fixed order, so one more is one insert, and the narration says
 * what it did to the radix tree. The stage walks one lookup down both trees; the tables below are memory and the
 * radix tree's own nodes.
 *
 * URL state: `set`, `n`, `seed` (when the set uses one) and `q` (the key looked up), parsed defensively. A pasted link
 * is a stranger's input.
 */

const DEFAULTS = { set: 'words' as KeySet, n: 40, seed: 1 };
/** The longest list of nodes worth reading. A bigger tree says how many more there are. */
const SHOWN_NODES = 40;

const SET_LABEL: Record<KeySet, string> = { words: 'Names', dense: 'Counting', sparse: 'Random' };
const SET_HINT: Record<KeySet, string> = {
  words: 'Column names, many with the same start.',
  dense: 'The numbers 0, 1, 2 and on, four bytes each.',
  sparse: 'Random four-byte numbers.',
};

function clampInt(raw: string | null, lo: number, hi: number, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : fallback;
}

function readInitial() {
  const p = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const set = KEY_SETS.find((s) => s === p.get('set')) ?? DEFAULTS.set;
  const q = p.get('q');
  return {
    set,
    n: clampInt(p.get('n'), TRIE_LIMITS.minKeys, TRIE_LIMITS.maxKeys, DEFAULTS.n),
    seed: clampInt(p.get('seed'), 0, TRIE_LIMITS.maxSeed, DEFAULTS.seed),
    q: q !== null && readKey(set, q) ? q.trim() : null,
  };
}

const INITIAL = readInitial();
const plural = (k: number, s: string) => `${k.toLocaleString('en-US')} ${k === 1 ? s : `${s}s`}`;
const perKey = (m: Memory) => (m.perKey >= 100 ? Math.round(m.perKey).toLocaleString('en-US') : m.perKey.toFixed(1));

export function TrieToolPage() {
  const [set, setSet] = useState<KeySet>(INITIAL.set);
  const [n, setN] = useState(INITIAL.n);
  const [seed, setSeed] = useState(INITIAL.seed);
  // Null follows the key inserted last.
  const [typed, setTyped] = useState<string | null>(INITIAL.q);

  const plan = useMemo(() => planTrie(set, n, seed), [set, n, seed]);
  const last = plan.keys.at(-1)!;
  const text = typed ?? last;
  const key = readKey(set, text);
  const art = useMemo(() => (key ? artLookup(plan.art, key) : null), [plan, key]);
  const trie = useMemo(() => (key ? trieLookup(plan.trie, key) : null), [plan, key]);
  const nodes = useMemo(() => artNodes(plan.art), [plan]);

  const shareQuery = useMemo(() => {
    const p = new URLSearchParams();
    p.set('set', set);
    p.set('n', String(n));
    if (set !== 'dense') p.set('seed', String(seed));
    if (typed !== null && readKey(set, typed)) p.set('q', typed.trim());
    return p.toString();
  }, [set, n, seed, typed]);
  useAddressBarQuery(shareQuery);

  const { memory } = plan;
  const ratio = memory.art.bytes === 0 ? null : Math.round(memory.trie.bytes / memory.art.bytes);

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col p-4 sm:p-6 lg:p-8">
      <ToolShell
        category="indexing"
        header={
          <ToolHeader
            id="trie"
            title="Trie and radix tree"
            summary="Look a key up byte by byte. Compare a plain trie with an adaptive radix tree over the same keys."
            about={
              <>
                <p>
                  A trie never compares whole keys: each byte of the key picks a pointer to the next node. A plain trie
                  gives every node 256 pointers, and most of them are empty. An adaptive radix tree (ART) gives a node
                  room for 4, 16, 48 or 256 children, and builds a node only where keys part.
                </p>
                <p>
                  The memory is counted as the ART paper counts it: 8-byte pointers, a 16-byte header on ART&rsquo;s nodes,
                  and nothing for the keys, which both trees point to. No index in the QueryLens engine is a trie; this is
                  a model beside it.
                </p>
              </>
            }
          />
        }
        inspector={
          <Inspector summary={`${plural(plan.keys.length, 'key')} · ${SET_LABEL[set].toLowerCase()}`}>
            <ControlGroup legend="Keys">
              <ControlRow label="Kind of key" labelId="trie-set" stacked hint={SET_HINT[set]}>
                <Segmented
                  labelledBy="trie-set"
                  describedBy={hintIdFor('trie-set')}
                  tone="stage"
                  value={set}
                  onChange={(v) => { setSet(v); setTyped(null); }}
                  options={(['words', 'dense', 'sparse'] as const).map((v) => ({ value: v, label: SET_LABEL[v] }))}
                />
              </ControlRow>
              <ControlRow label="Keys inserted" htmlFor="trie-n" stacked hint="One more is one insert.">
                <Stepper
                  id="trie-n"
                  value={n}
                  min={TRIE_LIMITS.minKeys}
                  max={TRIE_LIMITS.maxKeys}
                  unit="keys"
                  buttonLabels={['Take the last key out', 'Insert the next key']}
                  onChange={(v) => { setN(v); }}
                />
              </ControlRow>
              {set !== 'dense' && (
                <button type="button" onClick={() => { setSeed(Math.floor(Math.random() * TRIE_LIMITS.maxSeed)); setTyped(null); }} className={`${btnGhost} self-start`}>
                  Shuffle the keys
                </button>
              )}
            </ControlGroup>
            <ControlGroup legend="Lookup">
              <ControlRow
                label="Key to find"
                htmlFor="trie-q"
                stacked
                hint={key ? 'Any key, in the tree or not.' : set === 'words' ? 'Up to 24 letters a–z and underscores.' : 'A whole number from 0 to 4294967295.'}
              >
                <input
                  id="trie-q"
                  type="text"
                  value={text}
                  maxLength={24}
                  aria-describedby={hintIdFor('trie-q')}
                  aria-invalid={key === null}
                  onChange={(e) => { setTyped(e.target.value); }}
                  className={`${inputField} w-full font-mono`}
                  spellCheck={false}
                  autoCapitalize="none"
                  autoComplete="off"
                />
              </ControlRow>
            </ControlGroup>
          </Inspector>
        }
        metrics={
          <MetricStrip
            items={[
              { label: 'Plain trie', value: `${perKey(memory.trie)} B`, sub: `a key · ${plural(memory.trie.nodes, 'node')}` },
              { label: 'Radix tree', value: `${perKey(memory.art)} B`, sub: `a key · ${plural(memory.art.nodes, 'node')}` },
              { label: 'Trie nodes visited', value: trie?.steps.length ?? '—', sub: trie ? (trie.found ? 'key found' : 'key not there') : 'not a key' },
              { label: 'Radix nodes visited', value: art?.steps.length ?? '—', sub: art ? (art.found ? 'key found' : 'key not there') : 'not a key' },
            ]}
          />
        }
        stage={
          <StagePanel title="One lookup, two trees" legend={set === 'words' ? '∎ is the byte that ends a name' : key ? `${text.trim()} is the bytes ${key.map((b) => showByte(set, b)).join(' ')}` : 'Type a key to look up'}>
            <div className="grid gap-6 md:grid-cols-2">
              <Path title="Adaptive radix tree" set={set} lookup={art} />
              <Path title="Plain trie" set={set} lookup={trie} />
            </div>
          </StagePanel>
        }
        narration={`${describeInsert(last, plan.lastEvent)} ${art && trie ? describeLookup(text.trim(), art, trie) : ''}`}
      >
        <ToolSection
          title="Memory for each key"
          description="The middle row keeps every node of the plain trie and only gives each the smallest size that fits. The last row also leaves out the nodes that have one child."
        >
          <ResponsiveTable label="Memory for each key">
            <table className="w-full text-label">
              <caption className="sr-only">Memory of the two trees, and of the step between them</caption>
              <thead>
                <tr className="text-left text-ink-dim">
                  <th scope="col" className="pb-2 pr-3 font-medium">Tree</th>
                  <th scope="col" className="pb-2 pr-3 text-right font-medium">Nodes</th>
                  <th scope="col" className="pb-2 pr-3 text-right font-medium">Bytes</th>
                  <th scope="col" className="pb-2 text-right font-medium">Bytes a key</th>
                </tr>
              </thead>
              <tbody>
                {([
                  [`Plain trie, ${TRIE_NODE_BYTES.toLocaleString('en-US')} bytes a node`, memory.trie],
                  ['The same nodes, four sizes', memory.sized],
                  ['Adaptive radix tree', memory.art],
                ] as const).map(([label, m]) => (
                  <tr key={label} className="border-t border-edge/60">
                    <th scope="row" className="min-w-40 py-1.5 pr-3 text-left font-normal text-ink">{label}</th>
                    <td className="py-1.5 pr-3 text-right font-mono text-ink tabular-nums">{m.nodes.toLocaleString('en-US')}</td>
                    <td className="py-1.5 pr-3 text-right font-mono text-ink tabular-nums">{m.bytes.toLocaleString('en-US')}</td>
                    <td className="py-1.5 text-right font-mono text-ink tabular-nums">{perKey(m)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ResponsiveTable>
          <p className="mt-3 text-body text-ink-dim">
            {ratio === null
              ? 'One key needs no radix-tree node at all: the root is the key.'
              : `The plain trie takes ${ratio.toLocaleString('en-US')} times the memory. A radix tree never needs more than 52 bytes a key, whatever the keys are.`}
          </p>
        </ToolSection>
        <ToolSection
          title="The radix tree's nodes"
          description={`Top down, in byte order. ${plan.kinds.map((k) => `Node${String(k.capacity)}: ${String(k.count)}`).join(' · ')}.`}
        >
          {nodes.length === 0 ? (
            <p className="text-body text-ink-dim">There are none yet. Insert a second key.</p>
          ) : (
            <ResponsiveTable label="The radix tree's nodes">
              <table className="w-full text-label">
                <caption className="sr-only">Every inner node of the radix tree</caption>
                <thead>
                  <tr className="text-left text-ink-dim">
                    <th scope="col" className="pb-2 pr-3 font-medium">Reached by</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Size</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Shared bytes</th>
                    <th scope="col" className="pb-2 pr-3 font-medium">Children</th>
                    <th scope="col" className="pb-2 font-medium">Next bytes</th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.slice(0, SHOWN_NODES).map(({ node, level, via }, i) => {
                    const bytes = [...node.children.keys()].sort((a, b) => a - b).map((b) => showByte(set, b));
                    return (
                      <tr key={i} className="border-t border-edge/60">
                        <th scope="row" className="py-1.5 pr-3 text-left font-normal whitespace-nowrap text-ink">
                          <span style={{ paddingLeft: `${String(level * 0.9)}rem` }}>{via === null ? 'root' : <code className="font-mono">{showByte(set, via)}</code>}</span>
                        </th>
                        <td className="py-1.5 pr-3 text-ink">Node{node.capacity}</td>
                        <td className="py-1.5 pr-3 font-mono text-ink">{node.prefix.length === 0 ? '—' : node.prefix.map((b) => showByte(set, b)).join(' ')}</td>
                        <td className="py-1.5 pr-3 whitespace-nowrap text-ink tabular-nums">{node.children.size} of {node.capacity}</td>
                        <td className="py-1.5 font-mono whitespace-nowrap text-ink-dim">{bytes.length > 16 ? `${bytes.slice(0, 12).join(' ')} … ${bytes.at(-1)!}` : bytes.join(' ')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ResponsiveTable>
          )}
          {nodes.length > SHOWN_NODES && <p className="mt-3 text-label text-ink-dim">and {nodes.length - SHOWN_NODES} more</p>}
        </ToolSection>
      </ToolShell>
    </div>
  );
}

function describeInsert(key: string, event: InsertEvent | null): string {
  const lead = `The last insert, ${key},`;
  switch (event?.kind) {
    case 'added':
      return `${lead} found room in a Node${String(event.capacity)}, now with ${String(event.children)} children.`;
    case 'grew':
      return `${lead} found a full Node${String(event.from)}, so the node was copied into a Node${String(event.to)}.`;
    case 'leaf-split':
      return `${lead} met another key where the tree had built no node, so a new Node4 tells the two apart.`;
    case 'prefix-split':
      return `${lead} left a compressed path part-way, so a new Node4 went in above it.`;
    default:
      return `${lead} is the whole tree: with one key there is no node to build.`;
  }
}

function describeLookup(key: string, art: Lookup, trie: Lookup): string {
  const visits = `Looking up ${key} visits ${plural(art.steps.length, 'node')} in the radix tree and ${String(trie.steps.length)} in the plain trie`;
  return art.found ? `${visits}.` : `${visits}, and does not find it.`;
}

const ENDS: Record<Lookup['end'], string> = {
  found: 'The key is here.',
  'no-child': 'No pointer for this byte: the key is not in the tree.',
  'prefix-differs': 'The shared bytes differ: the key is not in the tree.',
  'other-key': 'The pointer leads to a different key. The last step compares the whole key, so this is a miss.',
  empty: 'The tree is empty.',
};

function Path({ title, set, lookup }: { title: string; set: KeySet; lookup: Lookup | null }) {
  return (
    <section aria-label={title}>
      <h4 className="mb-2 text-label font-medium text-ink">{title}</h4>
      {lookup === null ? (
        <p className="text-label text-ink-dim">That is not a key of this kind.</p>
      ) : (
        <>
          <ol className="flex flex-col gap-1.5">
            {lookup.steps.map((step, i) => <PathStep key={i} set={set} step={step} />)}
          </ol>
          <p className={`mt-2 text-label ${lookup.found ? 'text-hit' : 'text-ink-dim'}`}>
            {lookup.found ? '✓ ' : '✕ '}
            {ENDS[lookup.end]}
          </p>
        </>
      )}
    </section>
  );
}

function PathStep({ set, step }: { set: KeySet; step: LookupStep }) {
  const capacity = step.capacity ?? 256;
  return (
    <li className="rounded-lg border border-edge bg-surface-3 px-3 py-2 text-label">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium text-ink">{step.capacity === null ? 'Node' : `Node${String(step.capacity)}`}</span>
        <span className="text-ink-dim tabular-nums">
          {step.children} of {capacity} used
        </span>
      </div>
      <p className="mt-0.5 text-ink-dim">
        {step.prefix.length > 0 && (
          <>
            skip <code className="font-mono text-ink">{step.prefix.map((b) => showByte(set, b)).join(' ')}</code>
            {step.byte !== null && ', then '}
          </>
        )}
        {step.byte !== null && (
          <>
            follow <code className="rounded bg-accent/20 px-1 font-mono text-ink">{showByte(set, step.byte)}</code>
          </>
        )}
      </p>
    </li>
  );
}
