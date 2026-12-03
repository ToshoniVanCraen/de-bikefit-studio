/**
 * The shapes the refresh's SQL generators and executors share. Pure.
 *
 * A statement is text with `$n` placeholders plus its parameters. Identifiers
 * inside the text come from `./tables.ts` constants only; every value is a
 * bound parameter. Parameters are strings, numbers, booleans or null, never
 * objects or arrays: JSON travels as an already stringified text bound to a
 * `$n::jsonb` placeholder, bytes as base64 text bound to `decode($n, 'base64')`.
 */

export type SqlParam = string | number | boolean | null;

export type SqlStatement = { text: string; params: readonly SqlParam[] };

export type SqlRow = Record<string, unknown>;

/** The relation a generated query reads from, as a SQL fragment (a table, a view or a parenthesised subquery). */
export type Relation = string;

/**
 * Every `$n` of the text is bound and every bound parameter is used. PostgreSQL
 * cannot type a parameter the statement never mentions, so a mismatch is a bug
 * that would only show against a real database; the tests check it for every
 * generated statement.
 */
export function placeholdersMatch(statement: SqlStatement): boolean {
  const used = new Set([...statement.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const expected = new Set(statement.params.map((_, i) => i + 1));
  return used.size === expected.size && [...used].every((n) => expected.has(n));
}
