/**
 * The read statements of the refresh: the source export (always through the
 * `content_export` views, in ONE read-only repeatable-read request so every
 * number comes from one snapshot) and the state of staging the plan needs.
 * Pure: builds statements, runs nothing. Identifiers come from `./tables.ts`.
 *
 * Nothing here parses content in JavaScript. A table's rows travel as one
 * `jsonb_agg(...)::text` string that is bound, untouched, to a
 * `jsonb_populate_recordset` on the way in, so numbers, timestamps (an instant
 * with microseconds), nested JSON and key order survive exactly. Only small
 * projections (ids, slugs, names, digests) are read as values.
 */
import { settingValueSql, tableStatsStatement, type Lookups } from './sql-hash';
import type { SqlStatement } from './sql-types';
import { COPIED_TABLES, EXPORT_SCHEMA, ident, type TableSpec } from './tables';

/** The view a source table is read from. */
export function exportRelation(table: string): string {
  return `${ident(EXPORT_SCHEMA)}.${ident(table)}`;
}

export const SOURCE_LOOKUPS: Lookups = {
  service: exportRelation('cms_services'),
  location: exportRelation('cms_locations'),
};

/** Staging's own tables. */
export function publicRelation(table: string): string {
  return `${ident('public')}.${ident(table)}`;
}

export const TARGET_LOOKUPS: Lookups = {
  service: publicRelation('cms_services'),
  location: publicRelation('cms_locations'),
};

export type NamedStatement = { name: string; statement: SqlStatement };

/** The tables whose rows are exported as JSON text (everything but the bytes). */
export function rowTables(): TableSpec[] {
  return COPIED_TABLES.filter((t) => t.name !== 'cms_media_blobs');
}

/** All rows of one view as a single JSON array text, in the table's order. */
export function exportRowsStatement(spec: TableSpec): SqlStatement {
  const order = spec.orderBy.map((c) => `t.${ident(c)}`).join(', ');
  return {
    text:
      `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY ${order}), '[]'::jsonb)::text AS rows ` +
      `FROM ${exportRelation(spec.name)} t`,
    params: [],
  };
}

/**
 * Everything the plan and the verification need from production, as named
 * statements for ONE snapshot request. `withRows: false` (the dry run) leaves the
 * row texts out.
 */
export function sourceSnapshotStatements(withRows: boolean): NamedStatement[] {
  const out: NamedStatement[] = [];
  for (const spec of COPIED_TABLES) {
    out.push({
      name: `stats:${spec.name}`,
      statement: tableStatsStatement(spec, exportRelation(spec.name), SOURCE_LOOKUPS),
    });
  }
  if (withRows) {
    for (const spec of rowTables()) {
      out.push({ name: `rows:${spec.name}`, statement: exportRowsStatement(spec) });
    }
  }
  const s = (name: string, text: string): void => {
    out.push({ name, statement: { text, params: [] } });
  };
  s(
    'services',
    `SELECT id, locale, slug, location_id FROM ${exportRelation('cms_services')} ORDER BY locale, slug, id`,
  );
  s('locations', `SELECT id, name FROM ${exportRelation('cms_locations')} ORDER BY name, id`);
  s(
    'variants',
    `SELECT offering_id, audience, service_id FROM ${exportRelation('cms_offering_variants')} ` +
      `ORDER BY offering_id, audience`,
  );
  s(
    'settings',
    `SELECT t.locale, t.key, jsonb_typeof(t.value) AS vtype, ` +
      `md5((${settingValueSql('t')})::text) AS vhash ` +
      `FROM ${exportRelation('cms_site_settings')} t ORDER BY t.locale, t.key`,
  );
  s(
    'blobs',
    `SELECT media_id, octet_length(data)::bigint::text AS bytes ` +
      `FROM ${exportRelation('cms_media_blobs')} ORDER BY media_id`,
  );
  return out;
}

/** Raw bytes per request when fetching blobs (a single larger blob goes alone). */
export const BLOB_CHUNK_BYTES = 4 * 1024 * 1024;

/** The bytes of some blobs as base64 text (no line breaks), read outside the snapshot and verified by the hash later. */
export function sourceBlobsStatement(mediaIds: readonly string[]): SqlStatement {
  return {
    text:
      `SELECT media_id, replace(encode(data, 'base64'), chr(10), '') AS data_b64, ` +
      `(to_jsonb(created_at) #>> '{}') AS created_at ` +
      `FROM ${exportRelation('cms_media_blobs')} ` +
      `WHERE media_id IN (SELECT jsonb_array_elements_text($1::jsonb)) ORDER BY media_id`,
    params: [JSON.stringify(mediaIds)],
  };
}

/** Blob ids in groups of at most {@link BLOB_CHUNK_BYTES} raw bytes. */
export function chunkBlobs(
  blobs: readonly { mediaId: string; bytes: number }[],
  limit: number = BLOB_CHUNK_BYTES,
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const blob of blobs) {
    if (current.length > 0 && size + blob.bytes > limit) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(blob.mediaId);
    size += blob.bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The decoded length of a base64 text without decoding it. */
export function base64Bytes(b64: string): number {
  let padding = 0;
  if (b64.endsWith('==')) padding = 2;
  else if (b64.endsWith('=')) padding = 1;
  return Math.floor((b64.length * 3) / 4) - padding;
}

/** What the plan needs to know about staging, as named statements (read under the lock, before the batch). */
export function targetStateStatements(): NamedStatement[] {
  const counts = COPIED_TABLES.map(
    (t) => `(SELECT count(*)::int FROM ${publicRelation(t.name)}) AS ${ident(t.name)}`,
  ).join(', ');
  const s = (name: string, text: string): NamedStatement => ({
    name,
    statement: { text, params: [] },
  });
  return [
    s('counts', `SELECT ${counts}`),
    s(
      'services',
      `SELECT id, locale, slug FROM ${publicRelation('cms_services')} ORDER BY locale, slug, id`,
    ),
    s('locations', `SELECT id, name FROM ${publicRelation('cms_locations')} ORDER BY name, id`),
    s(
      'providers',
      `SELECT p.id, p.display_name, ` +
        `(SELECT count(*)::int FROM ${publicRelation('cms_provider_services')} ps WHERE ps.provider_id = p.id) AS offered ` +
        `FROM ${publicRelation('cms_providers')} p ORDER BY p.sort_order, p.display_name, p.id`,
    ),
    s(
      'settings',
      `SELECT locale, key, md5(value::text) AS vhash FROM ${publicRelation('cms_site_settings')} ORDER BY locale, key`,
    ),
  ];
}
