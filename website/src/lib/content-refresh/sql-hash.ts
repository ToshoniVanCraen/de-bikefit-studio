/**
 * The content hash of a copied table: ONE SQL expression, generated from the
 * column classification in `./tables.ts`, run unchanged on production (through
 * `content_export.*`), on staging after the apply, and on a backup during a
 * restore. Equal content gives equal hashes; one changed character in any
 * hashed column changes it.
 *
 *   md5( string_agg( md5(<canonical row text>) ORDER BY md5 COLLATE "C" ) )
 *
 *  - Independent of the session time zone: timestamps are rendered in UTC
 *    with microseconds; `jsonb` prints canonically (`::text` of a jsonb);
 *    bytea enters as its own md5; enums as text.
 *  - Independent of row order and of the collation of either database: rows
 *    are ordered by their own hex digest, byte-wise (`COLLATE "C"`).
 *  - Independent of physical column order: columns are named, in the order of
 *    `tables.ts`.
 *  - A row is a JSON array of its canonical values (`jsonb_build_array`), so no
 *    separator can be forged by content ("a|b" + "c" never equals "a" + "b|c")
 *    and SQL NULL, JSON null, '' and 'null' all differ.
 *  - Columns hashed: copied and key columns, plus remapped references by
 *    VALUE: the natural key (`[locale, slug]`, `[name]`) of what they point
 *    at, looked up in the same database. The `id` of an upserted table and the
 *    user references are not hashed (they differ by design).
 *
 * Pure: builds text and parameters, runs nothing.
 */
import {
  REMAP_TABLE,
  SEO_INDEXING_FIELD,
  SEO_SETTING_KEY,
  hashColumns,
  ident,
  tableSpec,
  type ColumnSpec,
  type RemapTarget,
  type TableSpec,
} from './tables';
import type { Relation, SqlStatement } from './sql-types';

const SAFE_LITERAL = /^[A-Za-z0-9_]+$/;

/** A SQL string literal for a constant of this module (never data). */
export function literal(value: string): string {
  if (!SAFE_LITERAL.test(value)) throw new Error('content-refresh: unsafe literal');
  return `'${value}'`;
}

/**
 * The value a `cms_site_settings` row has on staging: production's value, with
 * `seo.allowIndexing` forced to false (added when production's value lacks it).
 * A `seo` value that is not a JSON object stays as it is here; the plan refuses
 * it before anything is written.
 */
export function settingValueSql(alias: string): string {
  const key = `${alias}.${ident('key')}`;
  const value = `${alias}.${ident('value')}`;
  return (
    `CASE WHEN ${key} = ${literal(SEO_SETTING_KEY)} AND jsonb_typeof(${value}) = 'object' ` +
    `THEN jsonb_set(${value}, '{${SEO_INDEXING_FIELD}}', 'false'::jsonb, true) ELSE ${value} END`
  );
}

/** Where a remapped reference is looked up, per target, for one hash. */
export type Lookups = Record<RemapTarget, Relation>;

function canonicalColumn(
  spec: TableSpec,
  col: ColumnSpec,
  alias: string,
  lookups: Lookups,
  raw: boolean,
): string {
  const ref = `${alias}.${ident(col.name)}`;
  if (col.role === 'remap') {
    if (!col.remap) throw new Error('content-refresh: remap column without target');
    const target = tableSpec(REMAP_TABLE[col.remap]);
    const natural = (target.natural ?? []).map((n) => `r.${ident(n)}`).join(', ');
    return `(SELECT jsonb_build_array(${natural}) FROM ${lookups[col.remap]} r WHERE r.${ident('id')} = ${ref})`;
  }
  if (spec.mode === 'settings' && col.name === 'value' && !raw) return settingValueSql(alias);
  switch (col.type) {
    case 'text':
    case 'int':
    case 'bool':
    case 'json':
      return ref;
    case 'enum':
      return `${ref}::text`;
    case 'ts':
      return `to_char(${ref} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;
    case 'bytea':
      return `md5(${ref})`;
  }
}

/** The canonical text of one row (SQL expression over `alias`). */
export function rowTextSql(spec: TableSpec, alias: string, lookups: Lookups, raw = false): string {
  const cols = hashColumns(spec).map((col) => canonicalColumn(spec, col, alias, lookups, raw));
  if (cols.length > 90) throw new Error('content-refresh: too many columns for one hash row');
  return `jsonb_build_array(${cols.join(', ')})::text`;
}

export type StatsOptions = {
  /** The rows to hash: a table, a view or a parenthesised subquery, aliased `t` here. */
  relation: Relation;
  lookups: Lookups;
  /**
   * Restrict to the rows whose natural key is in the JSON array of key arrays
   * bound to this `$n` (staging holds staging-only rows the refresh must not
   * hash). Only for tables with a natural key.
   */
  keyParam?: number;
  /** Alternatively: a SQL set of jsonb key arrays (a restore filters staging by the keys of the backup). */
  keySetSql?: string;
  /**
   * Hash a settings value as it is stored, without the `seo.allowIndexing`
   * override (a restore brings back exactly what was there).
   */
  raw?: boolean;
};

/**
 * `SELECT count, hash` over the relation. Columns: `n` (int) and `h` (md5 hex).
 * The empty set has the hash of the empty string, on every side.
 */
export function tableStatsSql(spec: TableSpec, options: StatsOptions): string {
  let where = '';
  if (options.keyParam !== undefined || options.keySetSql !== undefined) {
    if (!spec.natural) throw new Error('content-refresh: key filter needs a natural key');
    const natural = spec.natural.map((n) => `t.${ident(n)}`).join(', ');
    const set = options.keySetSql ?? `SELECT jsonb_array_elements($${options.keyParam}::jsonb)`;
    where = ` WHERE jsonb_build_array(${natural}) IN (${set})`;
  }
  const row = rowTextSql(spec, 't', options.lookups, options.raw ?? false);
  return (
    `SELECT count(*)::int AS n, ` +
    `md5(coalesce(string_agg(x.h, '' ORDER BY x.h COLLATE "C"), '')) AS h ` +
    `FROM (SELECT md5(${row}) AS h FROM ${options.relation} t${where}) x`
  );
}

/** {@link tableStatsSql} as a statement with its (optional) key-set parameter. */
export function tableStatsStatement(
  spec: TableSpec,
  relation: Relation,
  lookups: Lookups,
  keys?: string,
): SqlStatement {
  if (keys === undefined) {
    return { text: tableStatsSql(spec, { relation, lookups }), params: [] };
  }
  return { text: tableStatsSql(spec, { relation, lookups, keyParam: 1 }), params: [keys] };
}
