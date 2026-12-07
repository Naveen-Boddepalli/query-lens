import { describe, expect, it } from 'vitest';
import { CLAIMING_PLACES, codeMatching, codeOf, refusedBy, routeExists } from './docClaims.ts';
import type { ClaimingPlace } from './docClaims.ts';
import { DOCS } from './sitePages.ts';

/**
 * plan.md §29.5 W1: what the docs say is missing stays missing, or the docs change. `docClaims.ts` holds each place
 * that claims and a probe for each thing it names; this reads the pages, finds every such place, and holds the
 * registry to them — the same text, every claim's words on the page, every probe true.
 */

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Every place on the pages that claims something is missing, with its text as the page has it now. */
function placesOnThePages(): { where: string; text: string }[] {
  const map = DOCS['study/course-map'] ?? '';
  const limits = DOCS['reference/limits'] ?? '';
  const found: { where: string; text: string }[] = [];

  // The course map's table: the last cell of each row is *What is missing*; "—" claims nothing.
  for (const line of map.split('\n')) {
    if (!line.startsWith('| ') || line.startsWith('| Topic') || line.startsWith('|---')) continue;
    const cells = line.trim().replace(/^\|\s*/, '').replace(/\s*\|$/, '').split(' | ');
    const missing = collapse(cells[cells.length - 1] ?? '');
    if (cells.length >= 4 && missing !== '—') found.push({ where: `course-map: ${cells[0]!}`, text: missing });
  }

  // *The biggest holes*: its bullets, up to the paragraph after them.
  const holes = map.slice(map.indexOf('## The biggest holes'));
  const list = holes.slice(0, holes.indexOf('\n\nIf a topic'));
  for (const bullet of list.split(/\n(?=- \*\*)/).slice(1)) found.push({ where: 'course-map: biggest holes', text: collapse(bullet) });

  // `limits.mdx`: *What's out of scope entirely*, which runs to the end of the page.
  const heading = "## What's out of scope entirely";
  found.push({ where: 'limits: out of scope', text: collapse(limits.slice(limits.indexOf(heading) + heading.length)) });

  // `limits.mdx`: every bullet that begins **Not, with its continuation lines.
  for (const m of limits.matchAll(/^- \*\*Not[^\n]*(?:\n {2}[^\n]*)*/gm)) found.push({ where: 'limits: not yet', text: collapse(m[0]) });
  return found;
}

const key = (p: { where: string; text: string }) => `${p.where}\n${p.text}`;
const ON_PAGES = placesOnThePages();
const REGISTERED = new Map<string, ClaimingPlace>(CLAIMING_PLACES.map((p) => [key({ where: p.where, text: collapse(p.text) }), p]));

describe('the docs’ claims of what is missing', () => {
  it('are found by the patterns this test reads the pages with', () => {
    const where = new Set(ON_PAGES.map((p) => p.where));
    expect(where.has('course-map: SQL')).toBe(true);
    expect(where.has('course-map: biggest holes')).toBe(true);
    expect(where.has('limits: out of scope')).toBe(true);
    expect(where.has('limits: not yet')).toBe(true);
    expect(ON_PAGES.length).toBeGreaterThan(20);
  });

  it('each have a place in docClaims.ts, word for word', () => {
    const unregistered = ON_PAGES.filter((p) => !REGISTERED.has(key(p)));
    expect(
      unregistered,
      'a page says something new, or says it differently: give each of these an entry in docClaims.ts (its text as here, a probe per claim)',
    ).toEqual([]);
  });

  it('and docClaims.ts has no place the pages no longer have', () => {
    const onPages = new Set(ON_PAGES.map(key));
    const gone = [...REGISTERED.keys()].filter((k) => !onPages.has(k));
    expect(gone, 'these places are gone from the pages or reworded: update or remove their entries').toEqual([]);
  });

  for (const place of CLAIMING_PLACES) {
    describe(`${place.where}: ${place.text.slice(0, 60)}`, () => {
      for (const claim of place.claims) {
        it(`says “${claim.phrase}”, and it still holds`, () => {
          expect(collapse(place.text), 'the phrase is not in the place’s text').toContain(collapse(claim.phrase));
          expect(claim.probes.length, 'a claim needs a probe, or a prose reason').toBeGreaterThan(0);
          for (const probe of claim.probes) {
            switch (probe.kind) {
              case 'refused':
                expect(refusedBy(probe), 'these now run: the page must stop calling them missing').toEqual([]);
                break;
              case 'absent':
                expect(codeMatching(probe.code), `code now matches ${String(probe.code)}: is it built? Update the page`).toEqual([]);
                break;
              case 'no-route':
                expect(routeExists(probe.path), `${probe.path} is a page now: update the claim`).toBe(false);
                break;
              case 'holds':
                expect(probe.check(), `no longer true: ${probe.check.toString().slice(0, 160)}`).toBe(true);
                break;
              case 'prose':
                expect(probe.why.length).toBeGreaterThan(20);
                break;
            }
          }
        });
      }
    });
  }
});

describe('codeOf', () => {
  it('strips comments, so naming a missing thing in a comment does not build it', () => {
    expect(codeOf('/* no paxos here */ const a = 1; // nor paxos')).not.toMatch(/paxos/);
    expect(codeOf("const url = 'https://x';")).toContain('https://x');
  });

  it('reads the app’s code, so an absent pattern is absent from something', () => {
    expect(codeMatching(/\bcreateBufferPool\(/)).toContain('src/engine/storage/bufferPool.ts');
    expect(codeMatching(/<SqlEditor\b/)).toContain('src/pages/PlaygroundPage.tsx');
  });
});
