import { CHALLENGES } from '../challenges/challenges.tsx';
import { SCRIPT_CHALLENGES } from '../challenges/scriptChallenges.tsx';
import { SETTINGS_CHALLENGES } from '../challenges/settingsChallenges.tsx';
import { LESSONS } from '../learn/lessons.tsx';
import appSource from '../../App.tsx?raw';

/**
 * Every page the app serves, read from `App.tsx`'s routes and tables and from the lesson and challenge lists — for the
 * tests that hold the docs to the code (`courseMap.test.ts`, `docClaims.test.ts`).
 */

const keysOf = (table: string) => {
  const start = appSource.indexOf(`const ${table}:`);
  const body = appSource.slice(start, appSource.indexOf('\n};', start));
  // Quoted where the key needs it (`'2pc'`, `'study/course-map'`), bare where it does not (`lsm`, `compare`).
  return [...body.matchAll(/^ {2}'?([a-z0-9/-]+)'?:/gm)].map((m) => m[1]!);
};

export const PAGES: ReadonlySet<string> = new Set([
  '/',
  ...[...appSource.matchAll(/<Route path="([a-z-]+)"/g)].map((m) => `/${m[1]!}`),
  ...keysOf('PAGES').map((k) => `/${k}`),
  ...keysOf('TOOL_PAGES').map((k) => `/tools/${k}`),
  ...keysOf('DOC_PAGES').map((k) => `/docs/${k}`),
  ...LESSONS.map((l) => `/learn/${l.id}`),
  ...[...CHALLENGES, ...SCRIPT_CHALLENGES, ...SETTINGS_CHALLENGES].map((c) => `/challenges/${c.id}`),
]);

/** Every docs page's source, by path under `DocsContent/`, without its extension. */
export const DOCS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../DocsContent/**/*.mdx', { query: '?raw', import: 'default', eager: true }),
  ).map(([path, source]) => [path.replace('../DocsContent/', '').replace(/\.mdx$/, ''), source]),
);
