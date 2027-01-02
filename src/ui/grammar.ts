/**
 * plan.md §22.3 `/tools/grammar`: a diagram of the v0 SQL subset, generated
 * from data that mirrors `parser.ts`'s own grammar comment — not a separate,
 * hand-maintained description that could quietly drift out of sync with what
 * the parser actually accepts (`GalleryPage`'s discipline: a wrong claim
 * should fail a test, not ship). `__tests__/grammar.test.ts` is the guard:
 * every literal keyword here is checked against the tokenizer's own
 * `KEYWORDS` set, and a representative query built from each rule is run
 * through the real `parseStatement` to confirm it actually parses.
 *
 * Pure data — no DOM, no rendering here. `GrammarToolPage` turns it into the
 * diagram.
 */

import { SCALAR_FUNCTIONS } from '../engine/functions.ts';

export type GrammarPart =
  | { kind: 'literal'; text: string }
  | { kind: 'rule'; name: string }
  | { kind: 'choice'; options: GrammarPart[][] }
  | { kind: 'optional'; parts: GrammarPart[] }
  /** `parts`, repeated, separated by `separator` — e.g. `(',' identifier)*`. */
  | { kind: 'repeat'; separator: GrammarPart; parts: GrammarPart[] };

export interface GrammarRule {
  name: string;
  parts: GrammarPart[];
}

const lit = (text: string): GrammarPart => ({ kind: 'literal', text });
const rule = (name: string): GrammarPart => ({ kind: 'rule', name });
const opt = (...parts: GrammarPart[]): GrammarPart => ({ kind: 'optional', parts });
const choice = (...options: GrammarPart[][]): GrammarPart => ({ kind: 'choice', options });
const repeat = (separator: GrammarPart, ...parts: GrammarPart[]): GrammarPart => ({
  kind: 'repeat',
  separator,
  parts,
});

/**
 * One rule per line of `parser.ts`'s own grammar comment, same order. Keep
 * the two in sync by hand — the test file is what actually enforces it.
 */
export const GRAMMAR: GrammarRule[] = [
  {
    name: 'statement',
    parts: [
      choice([rule('explain')], [rule('analyze')], [rule('createStatistics')], [rule('query')], [rule('delete')], [rule('insert')], [rule('update')]),
    ],
  },
  { name: 'explain', parts: [lit('EXPLAIN'), opt(lit('ANALYZE')), rule('query')] },
  // One SELECT, or several combined by set operators (plan.md §27.5 S3).
  { name: 'query', parts: [choice([rule('select')], [rule('compound')])] },
  { name: 'analyze', parts: [lit('ANALYZE'), rule('identifier'), opt(lit('WITH'), rule('number'), lit('BUCKETS')), opt(lit(';'))] },
  // Extended statistics on two columns (plan.md §28.5 Q1), PostgreSQL's spelling; without kinds, all three.
  {
    name: 'createStatistics',
    parts: [
      lit('CREATE'),
      lit('STATISTICS'),
      rule('identifier'),
      opt(lit('('), choice([lit('DEPENDENCIES')], [lit('NDISTINCT')], [lit('MCV')]), repeat(lit(','), choice([lit('DEPENDENCIES')], [lit('NDISTINCT')], [lit('MCV')])), lit(')')),
      lit('ON'),
      rule('identifier'),
      lit(','),
      rule('identifier'),
      lit('FROM'),
      rule('identifier'),
      opt(lit(';')),
    ],
  },
  {
    name: 'select',
    parts: [
      // Named queries it reads as tables (plan.md §28.5 Q3) — not before a set operation.
      opt(rule('with')),
      lit('SELECT'),
      opt(lit('DISTINCT')),
      rule('selectList'),
      lit('FROM'),
      rule('fromItem'),
      // Zero or more, left-deep (plan.md §25.4 C3 slice b) — concatenated directly, with no separator token
      // between one JOIN clause and the next, unlike every other `repeat` here.
      repeat(opt(), rule('join')),
      opt(lit('WHERE'), rule('expr')),
      // In a query with a JOIN a column that two of its tables have is qualified (`posts.id`), here as everywhere.
      opt(lit('GROUP'), lit('BY'), rule('qualifiedColumn'), repeat(lit(','), rule('qualifiedColumn'))),
      opt(lit('HAVING'), rule('expr')),
      opt(lit('ORDER'), lit('BY'), rule('orderKey'), repeat(lit(','), rule('orderKey'))),
      opt(lit('LIMIT'), rule('number'), opt(lit('OFFSET'), rule('number'))),
      opt(lit(';')),
    ],
  },
  // One key of an ORDER BY; each later one only orders the rows that tie on those before it (plan.md §30 E1). An
  // aggregate call sorts the groups (§26 Feature 1, slice a); the engine then checks the query groups. A plain name may be
  // one the SELECT list gives with AS (§30 E2).
  { name: 'orderKey', parts: [choice([rule('qualifiedColumn')], [rule('aggregateCall')]), opt(choice([lit('ASC')], [lit('DESC')]))] },
  // SELECTs joined left to right (plan.md §27.5 S3). ORDER BY and LIMIT belong to the whole result, and ORDER BY names
  // some of its columns — the first SELECT's. INTERSECT never shares a query with UNION or EXCEPT.
  {
    name: 'compound',
    parts: [
      rule('selectCore'),
      rule('setOp'),
      // More of them, back to back — no separator token, like a chain of JOINs.
      repeat(opt(), rule('setOp')),
      opt(lit('ORDER'), lit('BY'), rule('resultKey'), repeat(lit(','), rule('resultKey'))),
      opt(lit('LIMIT'), rule('number'), opt(lit('OFFSET'), rule('number'))),
      opt(lit(';')),
    ],
  },
  { name: 'resultKey', parts: [rule('qualifiedColumn'), opt(choice([lit('ASC')], [lit('DESC')]))] },
  // An operator and the SELECT it adds. ALL only on UNION: SQLite, which checks the answers, has no INTERSECT ALL or
  // EXCEPT ALL.
  { name: 'setOp', parts: [choice([lit('UNION'), opt(lit('ALL'))], [lit('INTERSECT')], [lit('EXCEPT')]), rule('selectCore')] },
  // `select` without its ORDER BY and LIMIT — one SELECT inside a compound, whose ordering belongs to the whole result.
  {
    name: 'selectCore',
    parts: [
      lit('SELECT'),
      opt(lit('DISTINCT')),
      rule('selectList'),
      lit('FROM'),
      rule('tableRef'),
      repeat(opt(), rule('join')),
      opt(lit('WHERE'), rule('expr')),
      opt(lit('GROUP'), lit('BY'), rule('qualifiedColumn'), repeat(lit(','), rule('qualifiedColumn'))),
      opt(lit('HAVING'), rule('expr')),
    ],
  },
  // ON is any condition, one part of it an equality between the new table and one before it (plan.md §30 E4).
  // RIGHT, FULL and CROSS since plan.md §27.5 S4; a comma in FROM is a cross join, as a textbook writes one.
  {
    name: 'join',
    parts: [
      choice(
        [
          opt(choice([lit('INNER')], [lit('LEFT'), opt(lit('OUTER'))], [lit('RIGHT'), opt(lit('OUTER'))], [lit('FULL'), opt(lit('OUTER'))])),
          lit('JOIN'),
          rule('fromItem'),
          lit('ON'),
          rule('expr'),
        ],
        [lit('CROSS'), lit('JOIN'), rule('fromItem')],
        [lit(','), rule('fromItem')],
      ),
    ],
  },
  // A table a SELECT reads, and the name the query gives it (plan.md §27.5 S7): `employees AS e`, or `employees e` —
  // so one table can be joined to itself, or read again in its own subquery. A write names its table plainly.
  { name: 'tableRef', parts: [rule('identifier'), opt(opt(lit('AS')), rule('identifier'))] },
  // What a SELECT's own FROM and JOINs read: a table, or a subquery under a name it must be given (plan.md §28.5 Q3),
  // its columns renamed by a list after it if wanted. Merged into the query when it is one table's rows filtered,
  // otherwise run first.
  {
    name: 'fromItem',
    parts: [choice([rule('tableRef')], [lit('('), rule('subquery'), lit(')'), opt(lit('AS')), rule('identifier'), opt(rule('columnList'))])],
  },
  // `WITH name AS (…)`, each query reading the ones before it (plan.md §28.5 Q3). MATERIALIZED runs it first; NOT
  // MATERIALIZED merges it into every query that reads it. No RECURSIVE.
  { name: 'with', parts: [lit('WITH'), rule('cte'), repeat(lit(','), rule('cte'))] },
  {
    name: 'cte',
    parts: [
      rule('identifier'),
      opt(rule('columnList')),
      lit('AS'),
      opt(choice([lit('MATERIALIZED')], [lit('NOT'), lit('MATERIALIZED')])),
      lit('('),
      rule('subquery'),
      lit(')'),
    ],
  },
  // One SELECT in parentheses, read as a table: a subquery in FROM or a WITH query (plan.md §28.5 Q3).
  {
    name: 'subquery',
    parts: [
      rule('selectCore'),
      opt(lit('ORDER'), lit('BY'), rule('orderKey'), repeat(lit(','), rule('orderKey'))),
      opt(lit('LIMIT'), rule('number'), opt(lit('OFFSET'), rule('number'))),
    ],
  },
  {
    name: 'delete',
    parts: [lit('DELETE'), lit('FROM'), rule('identifier'), opt(lit('WHERE'), rule('expr')), opt(lit(';'))],
  },
  {
    name: 'insert',
    parts: [
      lit('INSERT'),
      lit('INTO'),
      rule('identifier'),
      opt(rule('columnList')),
      lit('VALUES'),
      rule('valueList'),
      repeat(lit(','), rule('valueList')),
      opt(lit(';')),
    ],
  },
  {
    name: 'update',
    parts: [
      lit('UPDATE'),
      rule('identifier'),
      lit('SET'),
      rule('assignment'),
      repeat(lit(','), rule('assignment')),
      opt(lit('WHERE'), rule('expr')),
      opt(lit(';')),
    ],
  },
  { name: 'assignment', parts: [rule('identifier'), lit('='), rule('expr')] },
  { name: 'columnList', parts: [lit('('), rule('identifier'), repeat(lit(','), rule('identifier')), lit(')')] },
  { name: 'valueList', parts: [lit('('), rule('value'), repeat(lit(','), rule('value')), lit(')')] },
  // An INSERT value: a literal, optionally negated. (Arithmetic on literals is accepted too and folded to
  // one value at parse time; a column is rejected — there is no row to read it from.)
  {
    name: 'value',
    parts: [choice([opt(lit('-')), rule('number')], [rule('string')], [lit('NULL')], [lit('TRUE')], [lit('FALSE')])],
  },
  {
    name: 'selectList',
    parts: [choice([lit('*')], [rule('selectItem'), repeat(lit(','), rule('selectItem'))])],
  },
  {
    name: 'selectItem',
    // `posts.*` is every column of one of the query's tables (plan.md §30 E4).
    parts: [choice([rule('identifier'), lit('.'), lit('*')], [choice([rule('aggregateCall')], [rule('expr')]), opt(lit('AS'), rule('identifier'))])],
  },
  // DISTINCT inside the call since plan.md §27.5 S5: each distinct non-NULL value of the column once.
  {
    name: 'aggregateCall',
    parts: [
      choice([lit('COUNT')], [lit('SUM')], [lit('AVG')], [lit('MIN')], [lit('MAX')]),
      lit('('),
      choice([lit('*')], [opt(lit('DISTINCT')), rule('qualifiedColumn')]),
      lit(')'),
    ],
  },
  // A predicate, loosest binding first: OR, then AND, then NOT, then one test on an operand (plan.md §25.4 B1).
  { name: 'expr', parts: [rule('orExpr')] },
  { name: 'orExpr', parts: [rule('andExpr'), repeat(lit('OR'), rule('andExpr'))] },
  { name: 'andExpr', parts: [rule('notExpr'), repeat(lit('AND'), rule('notExpr'))] },
  { name: 'notExpr', parts: [choice([lit('NOT'), rule('notExpr')], [rule('predicate')])] },
  {
    name: 'predicate',
    parts: [
      rule('operand'),
      opt(
        choice(
          [rule('compareOp'), rule('operand')],
          [opt(lit('NOT')), lit('BETWEEN'), rule('operand'), lit('AND'), rule('operand')],
          [lit('IS'), opt(lit('NOT')), lit('NULL')],
          [
            opt(lit('NOT')),
            lit('IN'),
            lit('('),
            choice([rule('operand'), repeat(lit(','), rule('operand'))], [rule('inSubquery')]),
            lit(')'),
          ],
          [opt(lit('NOT')), lit('LIKE'), rule('operand')],
        ),
      ),
    ],
  },
  // The one shape IN accepts besides a literal list (plan.md §25.4 C3 slice c, closing C3) — always exactly one
  // plain column, uncorrelated, and much smaller than `select` itself: no JOIN/GROUP BY/HAVING/ORDER BY/LIMIT/
  // DISTINCT/aggregate, none of which could change *which* values end up in the set IN tests against.
  {
    name: 'inSubquery',
    parts: [lit('SELECT'), rule('qualifiedColumn'), lit('FROM'), rule('tableRef'), opt(lit('WHERE'), rule('expr'))],
  },
  // The subquery EXISTS takes (plan.md §27.5 S1): what it selects is never read, and its WHERE may name the outer
  // query's tables — every column there qualified. Only in a SELECT's WHERE, as a condition joined by AND.
  {
    name: 'existsSubquery',
    parts: [
      lit('SELECT'),
      choice([lit('*')], [rule('value')], [rule('qualifiedColumn')]),
      lit('FROM'),
      rule('tableRef'),
      opt(lit('WHERE'), rule('expr')),
    ],
  },
  {
    name: 'compareOp',
    parts: [choice([lit('=')], [lit('<>')], [lit('!=')], [lit('<')], [lit('>')], [lit('<=')], [lit('>=')])],
  },
  // Arithmetic (plan.md §25.4 B1b): `+ -` over `* / %` over unary minus over a primary.
  {
    name: 'operand',
    parts: [rule('multiplicative'), repeat(choice([lit('+')], [lit('-')]), rule('multiplicative'))],
  },
  {
    name: 'multiplicative',
    parts: [rule('concat'), repeat(choice([lit('*')], [lit('/')], [lit('%')]), rule('concat'))],
  },
  // Text joined end to end (plan.md §30 E5). Beside arithmetic it needs parentheses, since databases disagree on which goes first.
  { name: 'concat', parts: [rule('unary'), repeat(lit('||'), rule('unary'))] },
  { name: 'unary', parts: [choice([lit('-'), rule('unary')], [rule('primary')])] },
  {
    name: 'primary',
    parts: [
      choice(
        [rule('qualifiedColumn')],
        [rule('number')],
        [rule('string')],
        [lit('NULL')],
        [lit('TRUE')],
        [lit('FALSE')],
        [lit('('), rule('expr'), lit(')')],
        [rule('functionCall')],
        [rule('caseExpr')],
        // Only inside HAVING — an aggregate has no group to read in a WHERE.
        [rule('aggregateCall')],
        // Only in a SELECT's WHERE, as a condition joined by AND (plan.md §27.5 S1).
        [lit('EXISTS'), lit('('), rule('existsSubquery'), lit(')')],
        // A value worked out by a query of its own, run once before planning (plan.md §27.5 S6).
        [lit('('), rule('scalarSubquery'), lit(')')],
      ),
    ],
  },
  // One value from the values given (plan.md §30 E5); how many depends on the function.
  {
    name: 'functionCall',
    parts: [
      choice(...Object.keys(SCALAR_FUNCTIONS).map((fn) => [lit(fn)])),
      lit('('),
      rule('expr'),
      repeat(lit(','), rule('expr')),
      lit(')'),
    ],
  },
  // With an operand, the first WHEN equal to it; without one, the first WHEN that is TRUE (plan.md §30 E5).
  {
    name: 'caseExpr',
    parts: [
      lit('CASE'),
      opt(rule('operand')),
      rule('caseBranch'),
      repeat(opt(), rule('caseBranch')),
      opt(lit('ELSE'), rule('expr')),
      lit('END'),
    ],
  },
  { name: 'caseBranch', parts: [lit('WHEN'), rule('expr'), lit('THEN'), rule('expr')] },
  // One SELECT standing for one value (plan.md §27.5 S6): a single column, at most one row — the engine checks both —
  // and nothing from the outer query, which it runs before.
  {
    name: 'scalarSubquery',
    parts: [
      rule('selectCore'),
      opt(lit('ORDER'), lit('BY'), rule('orderKey'), repeat(lit(','), rule('orderKey'))),
      opt(lit('LIMIT'), rule('number'), opt(lit('OFFSET'), rule('number'))),
    ],
  },
  {
    name: 'qualifiedColumn',
    parts: [rule('identifier'), opt(lit('.'), rule('identifier'))],
  },
  // Terminals — lexical categories the tokenizer itself produces, not composed
  // of other rules. Each is its own trivial "rule" purely so a `rule()`
  // reference to it always resolves to something, the same as a real one.
  { name: 'identifier', parts: [lit('‹identifier›')] },
  { name: 'number', parts: [lit('‹number›')] },
  { name: 'string', parts: [lit('‹string›')] },
];

export function ruleNamed(name: string): GrammarRule | undefined {
  return GRAMMAR.find((r) => r.name === name);
}
