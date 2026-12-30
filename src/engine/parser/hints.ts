import { type Token } from './tokenizer.ts';

/**
 * What to write instead, for SQL that is valid elsewhere or a common slip but that this parser refuses. The parser's
 * message says what it met; this reads the tokens around that point to say what to do about it. Only a refusal that
 * gave no hint of its own comes here, so nothing here changes what parses.
 *
 * Every SQL form a hint recommends is run by `parserHints.test.ts`.
 */

const STATEMENTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'EXPLAIN', 'ANALYZE'];
const FUNCTIONS = ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'];
const CLAUSES = ['WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'CROSS', 'UNION'];

/** Whether one slip separates the words: a letter added, dropped or changed, or two neighbours swapped. */
function oneSlipApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [restA, restB] = [a.slice(i), b.slice(i)];
  return (
    restA.slice(1) === restB.slice(1) ||
    restA.slice(1) === restB ||
    restA === restB.slice(1) ||
    (restA.length > 1 && restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2))
  );
}

/** The keyword a misspelt word was probably meant to be. Short words are left alone: `o` is an alias, not a slip. */
function meant(token: Token | undefined, words: readonly string[]): string | undefined {
  if (token?.type !== 'identifier' || token.value.length < 3) return undefined;
  const word = words.find((w) => oneSlipApart(token.upper, w));
  return word && `Did you mean \`${word}\`?`;
}

/** For a character the tokenizer has no token for. */
export function characterHint(sql: string, at: number): string | undefined {
  const c = sql[at]!;
  if (c === '"') return "Text goes in single quotes, like 'Ada'. Table and column names are written without quotes.";
  if (c === '`' || c === '[') return 'Write table and column names as they are, without quotes or brackets.';
  if ('‘’“”'.includes(c)) return "These are curly quotes. Text goes in straight single quotes, like 'Ada'.";
  if (sql.startsWith('||', at)) return 'Joining text with `||` is not supported. Select the columns separately.';
  if (sql.startsWith('&&', at)) return 'Write `AND`.';
  if (c === '!') return 'Write `NOT`, or `<>` for "not equal".';
  if (c === '#') return 'A comment starts with `--`.';
  if ('?$:@'.includes(c)) return 'Placeholders and casts are not supported. Write the value itself.';
  return undefined;
}

/** For a refusal at the token that starts at `from`, whose message is `message`. */
export function syntaxHint(tokens: readonly Token[], from: number, message: string): string | undefined {
  const at = tokens.findIndex((t) => t.from === from);
  const token = tokens[at];
  if (!token) return undefined;
  const before = tokens[at - 1];
  const isWord = (t: Token | undefined, word: string): boolean =>
    (t?.type === 'keyword' || t?.type === 'identifier') && t.upper === word;
  const expected = /^Expected `(\w+)`/.exec(message)?.[1];

  if (!before) {
    if (token.type !== 'identifier' && token.type !== 'keyword') return undefined;
    if (token.upper === 'TRUNCATE') return 'To empty a table, write `DELETE FROM t`.';
    return (
      meant(token, STATEMENTS) ??
      'QueryLens runs SELECT, INSERT, UPDATE and DELETE. To change the tables themselves, edit the seed data.'
    );
  }
  if (before.type === 'semicolon' && token.type !== 'semicolon') return 'Run one statement at a time.';

  const misspelt = expected === undefined ? undefined : meant(token, [expected]);
  if (misspelt) return misspelt;

  if (before.type === 'comma' && (token.type === 'keyword' || token.type === 'eof')) {
    return 'Remove the comma before this, or add what should follow it.';
  }
  if (token.value === '=' && before.value === '=' && before.type === 'operator') return 'Equality is a single `=`.';
  if (isWord(token, 'OVER') || (token.type === 'lparen' && tokens.slice(at).some((t) => isWord(t, 'OVER')))) {
    return 'Window functions are not supported.';
  }
  if (token.type === 'lparen' && before.type === 'identifier') {
    // An aggregate in the wrong place, as in `FROM t COUNT(*)`: it is a function, so this would contradict itself.
    if (FUNCTIONS.includes(before.upper)) return undefined;
    return `\`${before.value}\` is not a function QueryLens has. The functions are ${FUNCTIONS.join(', ')}.`;
  }
  if (isWord(before, 'CASE')) return 'CASE is not supported. Select the column and read its values.';
  if (isWord(before, 'TOP') && token.type === 'number') return `Write \`LIMIT ${token.value}\` at the end of the query.`;
  if (isWord(before, 'FETCH')) return 'Write `LIMIT n` at the end of the query.';
  if (token.type === 'star' && before.type === 'dot') return 'Write `*` for every column, or name the columns you want.';

  if (expected === 'FROM') {
    if (isWord(before, 'DELETE')) return 'Write `DELETE FROM t`.';
    if (before.type === 'star') {
      return token.type === 'comma'
        ? '`*` stands alone. Name every column you want instead.'
        : 'Write `FROM` before the table name.';
    }
    if (token.type === 'eof') return 'A SELECT here always reads a table: `SELECT … FROM t`.';
    if (token.type === 'identifier') {
      return before.type === 'rparen'
        ? 'Remove the name: an aggregate is named by its own text, like `COUNT(*)`.'
        : `To name a column, write \`AS ${token.value}\`.`;
    }
  }
  if (expected === 'VALUES' && isWord(token, 'SELECT')) return 'INSERT takes one row of literal values, not a query.';
  if (expected === 'ON') {
    return tokens.some((t) => isWord(t, 'NATURAL'))
      ? 'NATURAL JOIN is not supported. Write the match out: `JOIN t ON a.x = t.y`.'
      : 'Say which columns match: `JOIN t ON a.x = t.y`. For every pair of rows, write `CROSS JOIN t`.';
  }
  if (expected === 'NULL' && isWord(before, 'IS')) return 'IS only tests for NULL. Compare values with `=`.';

  if (message.startsWith('Expected `)` after the aggregate')) {
    if (token.type === 'comma') return 'An aggregate reads one column.';
    return 'An aggregate reads one column. Compute the value in a subquery first: `SELECT SUM(x) FROM (SELECT a * 2 AS x FROM t) AS s`.';
  }
  if (message.startsWith('Expected `)` to close the parenthesis') && token.type === 'comma') {
    return 'Lists like `(a, b)` cannot be compared. Compare one column at a time, joined with AND.';
  }
  if (message.startsWith('Expected `=`, `<>`')) {
    if (isWord(token, 'ILIKE')) return 'Only `LIKE` is supported, and it tells capitals from small letters.';
    if (token.type === 'eof') return 'A condition compares something, like `age > 30`.';
  }
  if (token.type === 'rparen' && before.type === 'lparen' && isWord(tokens[at - 2], 'IN')) return 'IN needs at least one value.';
  if ((isWord(before, 'SELECT') || isWord(before, 'DISTINCT')) && isWord(token, 'FROM')) return 'Name the columns to read, or write `*` for all of them.';
  if (isWord(before, 'WHERE') && token.type === 'eof') return 'WHERE needs a condition, like `age > 30`.';
  if (isWord(before, 'LIMIT') && token.value === '-') return 'Leave LIMIT out to get every row.';
  if (isWord(before, 'BY') && token.type === 'number') return 'Name the column: a position in the SELECT list is not supported.';
  if (token.type === 'keyword' && /^Expected a (table|column) name(?! or)/.test(message)) {
    return `\`${token.value}\` is an SQL keyword, so it cannot be a name here.`;
  }

  if (message.startsWith('Unexpected ')) {
    if (token.type === 'comma') {
      const clause = tokens.slice(0, at).reverse().find((t) => ['VALUES', 'BY', 'LIMIT'].some((w) => isWord(t, w)));
      if (clause?.upper === 'VALUES') return 'INSERT adds one row. Write one INSERT for each.';
      if (clause?.upper === 'BY') return 'ORDER BY sorts by one column.';
      if (clause?.upper === 'LIMIT') return 'Write `LIMIT n OFFSET m`: the number to return, then the number to skip.';
    }
    if (isWord(token, 'AND') && tokens.slice(0, at).reverse().find((t) => isWord(t, 'ON') || isWord(t, 'WHERE'))?.upper === 'ON') {
      return tokens.slice(0, at).some((t) => ['LEFT', 'RIGHT', 'FULL'].some((w) => isWord(t, w)))
        ? 'ON takes one equality. In an outer join, a condition moved to WHERE also drops the unmatched rows.'
        : 'ON takes one equality. Put the other conditions in WHERE.';
    }
    // `FROM users WHER id = 1` reads `WHER` as the table's alias, and is refused at the word after it.
    return meant(token, CLAUSES) ?? meant(before, CLAUSES);
  }
  return undefined;
}
