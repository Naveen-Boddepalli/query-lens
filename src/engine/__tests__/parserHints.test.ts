import { describe, expect, it } from 'vitest';
import { DATASETS, DEFAULT_ENGINE_OPTIONS, runQuery } from '../index.ts';
import { parseStatement } from '../parser/index.ts';

const run = (sql: string) => runQuery(sql, DATASETS.shop.make(), DEFAULT_ENGINE_OPTIONS);

/** What was written, a piece of the hint it gets, and SQL that follows the hint. The last must run. */
const SLIPS: [sql: string, hint: string, instead?: string][] = [
  // Misspellings
  ['SELCT * FROM orders', 'Did you mean `SELECT`?', 'SELECT * FROM orders'],
  ['SELECT * FORM orders', 'Did you mean `FROM`?', 'SELECT * FROM orders'],
  ['SELECT * FROM orders WHER id = 1', 'Did you mean `WHERE`?', 'SELECT * FROM orders WHERE id = 1'],
  ['SELECT * FROM orders o LIMT 5', 'Did you mean `LIMIT`?', 'SELECT * FROM orders o LIMIT 5'],
  // Characters
  ['SELECT * FROM products WHERE name = "lamp"', 'single quotes', "SELECT * FROM products WHERE name = 'lamp'"],
  ['SELECT * FROM products WHERE name = ‘lamp’', 'curly quotes', "SELECT * FROM products WHERE name = 'lamp'"],
  ['SELECT * FROM `products`', 'without quotes', 'SELECT * FROM products'],
  ["SELECT name || 'x' FROM products", 'Joining text', 'SELECT name FROM products'],
  ['SELECT * FROM orders WHERE id = 1 && qty = 1', '`AND`', 'SELECT * FROM orders WHERE id = 1 AND qty = 1'],
  ['SELECT * FROM orders WHERE id = ?', 'Write the value itself', 'SELECT * FROM orders WHERE id = 1'],
  ['SELECT * FROM orders WHERE qty == 2', 'single `=`', 'SELECT * FROM orders WHERE qty = 2'],
  // The SELECT list
  ['SELECT TOP 5 * FROM orders', '`LIMIT 5`', 'SELECT * FROM orders LIMIT 5'],
  ['SELECT qty amount FROM orders', '`AS amount`', 'SELECT qty AS amount FROM orders'],
  ['SELECT COUNT(*) n FROM orders', 'Remove the name', 'SELECT COUNT(*) FROM orders'],
  ['SELECT *, qty FROM orders', 'stands alone', 'SELECT id, qty FROM orders'],
  ['SELECT orders.* FROM orders', 'Write `*`', 'SELECT * FROM orders'],
  ['SELECT id, FROM orders', 'Remove the comma', 'SELECT id FROM orders'],
  ['SELECT FROM orders', 'write `*`', 'SELECT * FROM orders'],
  ['SELECT DISTINCT FROM orders', 'Name the columns', 'SELECT DISTINCT qty FROM orders'],
  ['SELECT SUM(id, qty) FROM orders', 'reads one column.', 'SELECT SUM(id), SUM(qty) FROM orders'],
  ['SELECT * orders', 'Write `FROM`', 'SELECT * FROM orders'],
  ['SELECT 1', 'always reads a table', 'SELECT 1 FROM orders'],
  ['SELECT UPPER(name) FROM products', '`UPPER` is not a function'],
  ['SELECT CASE WHEN price > 10 THEN 1 END FROM products', 'CASE is not supported'],
  ['SELECT ROW_NUMBER() OVER (ORDER BY id) FROM orders', 'Window functions'],
  ['SELECT COUNT(*) OVER (ORDER BY id) FROM orders', 'Window functions'],
  ['SELECT SUM(qty * 2) FROM orders', 'subquery first', 'SELECT SUM(x) FROM (SELECT qty * 2 AS x FROM orders) AS s'],
  // Joins
  ['SELECT * FROM orders JOIN products', 'CROSS JOIN', 'SELECT * FROM orders CROSS JOIN products'],
  ['SELECT * FROM orders NATURAL JOIN products', 'NATURAL JOIN is not', 'SELECT * FROM orders JOIN products ON orders.productId = products.id'],
  [
    'SELECT * FROM orders JOIN products ON orders.productId = products.id AND products.price > 5',
    'other conditions in WHERE',
    'SELECT * FROM orders JOIN products ON orders.productId = products.id WHERE products.price > 5',
  ],
  // In an outer join the same move changes the answer, so the hint must not recommend it.
  ['SELECT * FROM orders LEFT JOIN products ON orders.productId = products.id AND products.price > 5', 'also drops the unmatched rows'],
  // Conditions
  ['SELECT * FROM orders WHERE', 'needs a condition', 'SELECT * FROM orders WHERE qty > 1'],
  ['SELECT * FROM orders WHERE qty', 'compares something', 'SELECT * FROM orders WHERE qty > 1'],
  ['SELECT * FROM orders WHERE id IN ()', 'at least one value', 'SELECT * FROM orders WHERE id IN (1)'],
  ['SELECT * FROM orders WHERE (id, qty) IN ((1, 2))', 'one column at a time', 'SELECT * FROM orders WHERE id = 1 AND qty = 2'],
  ["SELECT * FROM products WHERE name IS 'lamp'", 'only tests for NULL', "SELECT * FROM products WHERE name = 'lamp'"],
  ["SELECT * FROM products WHERE name ILIKE 'l%'", 'Only `LIKE`', "SELECT * FROM products WHERE name LIKE 'l%'"],
  // Sorting and limits
  ['SELECT * FROM orders ORDER BY qty,', 'Remove the comma', 'SELECT * FROM orders ORDER BY qty'],
  ['SELECT * FROM orders ORDER BY 1', 'Name the column', 'SELECT * FROM orders ORDER BY id'],
  ['SELECT * FROM orders LIMIT 2, 5', '`LIMIT n OFFSET m`', 'SELECT * FROM orders LIMIT 5 OFFSET 2'],
  ['SELECT * FROM orders LIMIT -1', 'Leave LIMIT out', 'SELECT * FROM orders'],
  ['SELECT * FROM orders FETCH FIRST 5 ROWS ONLY', '`LIMIT n`', 'SELECT * FROM orders LIMIT 5'],
  // Other statements
  ["INSERT INTO products VALUES (90, 'a', 1), (91, 'b', 2)", 'one row', "INSERT INTO products VALUES (90, 'a', 1)"],
  ['INSERT INTO products SELECT * FROM products', 'not a query', "INSERT INTO products VALUES (90, 'a', 1)"],
  ['UPDATE orders SET qty = 1, WHERE id = 1', 'Remove the comma', 'UPDATE orders SET qty = 1 WHERE id = 1'],
  ['DELETE orders', '`DELETE FROM t`', 'DELETE FROM orders'],
  ['TRUNCATE orders', '`DELETE FROM t`', 'DELETE FROM orders'],
  ['ALTER TABLE orders ADD x INT', 'edit the seed data'],
  ['SELECT * FROM order', 'SQL keyword', 'SELECT * FROM orders'],
  ['SELECT * FROM orders; SELECT * FROM products', 'one statement at a time', 'SELECT * FROM orders;'],
];

describe('hints for SQL the parser refuses', () => {
  it.each(SLIPS)('%s', (sql, hint, instead) => {
    expect(run(sql).error?.hint).toContain(hint);
    if (instead !== undefined) expect(run(instead).error).toBeUndefined();
  });

  it('says that LIKE tells capitals from small letters, as it does', () => {
    expect(run("SELECT * FROM products WHERE name LIKE 'lamp'").rows).toHaveLength(1);
    expect(run("SELECT * FROM products WHERE name LIKE 'LAMP'").rows).toHaveLength(0);
  });

  it('leaves a hint the parser wrote itself alone', () => {
    const out = parseStatement('SELECT * FROM orders JOIN products USING (id)');
    expect(!out.ok && out.error.hint).toMatch(/^USING is not in the v0 subset/);
  });

  it('does not say an aggregate in the wrong place is no function', () => {
    const out = parseStatement('SELECT * FROM orders COUNT(*)');
    expect(!out.ok && out.error.hint).toBeUndefined();
  });

  it.each(['', '-- only a comment', '5', ';', 'SELECT id FROM orders;;', 'SELECT price - FROM products'])('has no advice where it would not fit: "%s"', (sql) => {
    const out = parseStatement(sql);
    expect(!out.ok && out.error.hint).toBeUndefined();
  });

  it('does not take a short alias for a misspelling', () => {
    const out = parseStatement('SELECT * FROM orders o p');
    expect(!out.ok && out.error.hint).toBeUndefined();
  });
});
