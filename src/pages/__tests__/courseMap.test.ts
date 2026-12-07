import { describe, expect, it } from 'vitest';
import { DATASETS } from '../../engine/datasets.ts';
import { runQuery } from '../../engine/runQuery.ts';
import { DOCS, PAGES } from './sitePages.ts';

/**
 * plan.md §28.5 U2: the course map is the page a student reads to decide what to trust, and it drifted — rows
 * listed outer joins, join order and clustered tables as missing long after they were built, and nothing failed.
 * This holds the half of it a test can check: every link resolves to a page, lesson, challenge or heading that
 * exists, and every construct the SQL row claims runs. What every row says is *missing* is held in
 * `docClaims.test.ts` (plan.md §29.5 W1).
 */

const MAP = DOCS['study/course-map'] ?? '';

// ---------------------------------------------------------------------------------------------------- links

/** github-slugger's rule, which `rehype-slug` applies to every docs heading, for the headings these pages have. */
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s/g, '-');

const headingsOf = (mdx: string) => new Set([...mdx.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1]!)));

const docSource = (path: string) => DOCS[path.replace(/^\/docs\//, '')] ?? '';

const LINKS = [...MAP.matchAll(/\]\((\/[^)\s]*)\)/g), ...MAP.matchAll(/href: '(#[^']+)'/g)].map((m) => m[1]!);

describe('the course map’s links', () => {
  it('are found by the pattern this test reads the page with', () => {
    expect(LINKS.length).toBeGreaterThan(60);
    expect(PAGES.size).toBeGreaterThan(100);
  });

  for (const href of new Set(LINKS)) {
    it(`${href} resolves`, () => {
      const url = new URL(href, 'https://x/docs/study/course-map');
      expect(PAGES.has(url.pathname), `no page at ${url.pathname}`).toBe(true);
      if (!url.hash) return;
      expect(url.pathname.startsWith('/docs/'), `${href}: only a docs page has heading anchors`).toBe(true);
      const target = url.pathname === '/docs/study/course-map' ? MAP : docSource(url.pathname);
      expect(headingsOf(target).has(url.hash.slice(1)), `no heading ${url.hash} on ${url.pathname}`).toBe(true);
    });
  }
});

// ------------------------------------------------------------------------------------------------------ SQL

const sqlRow = MAP.split('\n').find((line: string) => line.startsWith('| SQL |'));
const cells = sqlRow?.split(' | ') ?? [];
const claimed = cells[2] ?? '';

const shop = () => DATASETS.shop.make();

/** One statement per construct the row's *Where to practise* cell claims, on the three-table `shop` preset. */
const CLAIMS: Record<string, string[]> = {
  '`WHERE` with `AND`/`OR`/`NOT`/`IN`/`LIKE`/`IS NULL`, arithmetic': [
    "SELECT name, id * 2 FROM customers WHERE (city = 'Paris' OR NOT id = 3) AND name LIKE '%a%' AND city IS NOT NULL AND id IN (1, 2, 3, 4, 5)",
  ],
  '`GROUP BY`/`HAVING` with `COUNT(DISTINCT …)`': [
    'SELECT city, COUNT(DISTINCT name) FROM customers GROUP BY city HAVING COUNT(*) > 0',
  ],
  '`DISTINCT`': ['SELECT DISTINCT city FROM customers'],
  '`ORDER BY`/`LIMIT`/`OFFSET`': ['SELECT name FROM customers ORDER BY name LIMIT 3 OFFSET 1'],
  'chains of `JOIN`': [
    'SELECT customers.name, products.name FROM customers JOIN orders ON orders.customerId = customers.id JOIN products ON products.id = orders.productId',
  ],
  '`LEFT` / `RIGHT` / `FULL [OUTER] JOIN`': [
    'SELECT customers.name, orders.id FROM customers LEFT JOIN orders ON orders.customerId = customers.id',
    'SELECT customers.name, orders.id FROM customers RIGHT JOIN orders ON orders.customerId = customers.id',
    'SELECT customers.name, orders.id FROM customers FULL OUTER JOIN orders ON orders.customerId = customers.id',
  ],
  '`CROSS JOIN` or `FROM a, b`': [
    'SELECT customers.id, products.id FROM customers CROSS JOIN products',
    'SELECT customers.id, products.id FROM customers, products',
  ],
  "`IN (subquery)` — correlated too, as a semi- or anti-join that keeps `NOT IN`'s NULL rule": [
    'SELECT name FROM customers WHERE id IN (SELECT customerId FROM orders)',
    'SELECT c.name FROM customers c WHERE c.id IN (SELECT o.customerId FROM orders o WHERE o.qty > c.id)',
    'SELECT o.id FROM orders o WHERE o.customerId NOT IN (SELECT p.customerId FROM orders p WHERE p.productId = o.productId AND p.id <> o.id)',
  ],
  '`UNION [ALL]` / `INTERSECT` / `EXCEPT`': [
    'SELECT city FROM customers UNION ALL SELECT name FROM products',
    'SELECT id FROM customers INTERSECT SELECT customerId FROM orders',
    'SELECT id FROM customers EXCEPT SELECT customerId FROM orders',
  ],
  'a correlated `[NOT] EXISTS`': [
    'SELECT c.name FROM customers c WHERE NOT EXISTS (SELECT * FROM orders o WHERE o.customerId = c.id)',
  ],
  'a scalar subquery used as a value': ['SELECT name FROM products WHERE price > (SELECT AVG(price) FROM products)'],
  'correlated, run again per row or unnested into a grouped join': [
    'SELECT c.name, (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) FROM customers c',
    'SELECT name FROM customers c WHERE (SELECT COUNT(*) FROM orders o WHERE o.customerId = c.id) = 0',
  ],
  'a subquery in `FROM` and a `WITH` query': [
    'SELECT * FROM (SELECT id FROM customers WHERE id > 3) AS c',
    'WITH big AS (SELECT * FROM orders WHERE qty > 1) SELECT * FROM big WHERE id = 3',
    'WITH big AS MATERIALIZED (SELECT * FROM orders WHERE qty > 1) SELECT * FROM big WHERE id = 3',
  ],
  'table aliases and self-joins': ['SELECT a.name, b.name FROM customers a JOIN customers b ON a.city = b.city'],
  '`INSERT`/`UPDATE`/`DELETE`': [
    "INSERT INTO customers (id, name, city) VALUES (99, 'Zed', 'Oslo')",
    "UPDATE customers SET city = 'Rome' WHERE id = 1",
    'DELETE FROM orders WHERE qty > 100',
  ],
  '`EXPLAIN [ANALYZE]`': ['EXPLAIN SELECT * FROM customers WHERE id = 1', 'EXPLAIN ANALYZE SELECT * FROM customers WHERE id = 1'],
};

describe('the course map’s SQL row', () => {
  it('is found, with its practise cell', () => {
    expect(claimed).toContain('INSERT');
  });

  for (const [phrase, statements] of Object.entries(CLAIMS)) {
    it(`claims ${phrase}, and it runs`, () => {
      expect(claimed, `the row no longer says ${phrase}: update CLAIMS with it`).toContain(phrase);
      for (const sql of statements) expect(runQuery(sql, shop()).error, sql).toBeUndefined();
    });
  }
});
