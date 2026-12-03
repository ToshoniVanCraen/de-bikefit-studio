/**
 * The apply batch of a refresh as an ordered list of statements, built from a
 * plan (`./plan.ts`) and the source snapshot. Pure. The engine sends the list
 * as ONE non-interactive transaction (`./executor.ts`), so either everything
 * below happens or nothing does:
 *
 *   1. backup (INSERT … SELECT inside the database; no staging data makes a
 *      round trip through the function), prune to the last three;
 *   2. delete the replaced tables, children first;
 *   3. locations, then services: update the matched rows in place, create the
 *      new ones with production's id; references remapped through the mappings;
 *   4. insert the replaced tables from production (media bytes one blob per
 *      statement, as base64 text decoded in the database);
 *   5. upsert the allowlisted settings (`seo.allowIndexing` forced false);
 *   6. insert-only provider links;
 *   7. the audit row;
 *   8. verification: assertions that raise a FIXED code (`refresh_verify:…`)
 *      and abort the batch on any mismatch.
 *
 * Identifiers come from `./tables.ts`; every value is a bound parameter.
 */
import { literal, settingValueSql, tableStatsSql, type Lookups } from './sql-hash';
import { TARGET_LOOKUPS, publicRelation } from './sql-read';
import type { SqlParam, SqlStatement } from './sql-types';
import type { IdMapping, RefreshPlan, SourceSnapshot } from './plan-types';
import {
  BACKUPS_KEPT,
  COPIED_TABLES,
  REPLACED_TABLES,
  SEO_INDEXING_FIELD,
  SEO_SETTING_KEY,
  SETTINGS_ALLOWLIST,
  exportColumns,
  ident,
  tableSpec,
  type ColumnSpec,
  type RemapTarget,
  type TableSpec,
} from './tables';

export const AUDIT_ACTION_REFRESH = 'content.refresh';
export const AUDIT_ENTITY = 'content_refresh';

/** Prefix of every verification code; the engine recognises it in the database error. */
export const VERIFY_PREFIX = 'refresh_verify:';

export type FetchedBlob = { mediaId: string; dataB64: string; createdAt: string };

export type ApplyInput = {
  plan: RefreshPlan;
  source: SourceSnapshot;
  blobs: readonly FetchedBlob[];
  backupId: string;
  auditId: string;
  actor: { id: string; email: string };
};

const stmt = (text: string, params: readonly SqlParam[] = []): SqlStatement => ({ text, params });

const T = (name: string) => publicRelation(name);

export const mappingJson = (map: readonly IdMapping[]): string =>
  JSON.stringify(map.map((m) => ({ old_id: m.oldId, new_id: m.newId, existing: m.existing })));

// ---------------------------------------------------------------------------
// Backup and prune
// ---------------------------------------------------------------------------

/**
 * The rows a backup keeps of a table (aliased `t`): all of them, except for the
 * settings, where only the allowlisted keys are the refresh's business.
 */
export function backupRelation(spec: TableSpec): string {
  const base = `${T(spec.name)} t`;
  if (spec.mode !== 'settings') return base;
  return `${base} WHERE t.${ident('key')} IN (${SETTINGS_ALLOWLIST.map(literal).join(', ')})`;
}

/** `{ <table>: [row, …] }` of every copied table except the bytes, as one jsonb expression. */
export function backupContentSql(): string {
  const parts = COPIED_TABLES.filter((t) => t.name !== 'cms_media_blobs').map((spec) => {
    const order = spec.orderBy.map((c) => `t.${ident(c)}`).join(', ');
    return (
      `'${spec.name}', (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY ${order}), '[]'::jsonb) ` +
      `FROM ${backupRelation(spec)})`
    );
  });
  return parts.join(', ');
}

export function backupCountsSql(): string {
  return COPIED_TABLES.map(
    (spec) => `'${spec.name}', (SELECT count(*)::int FROM ${backupRelation(spec)})`,
  ).join(', ');
}

export function backupStatements(input: ApplyInput): SqlStatement[] {
  const { plan } = input;
  const meta = {
    createdServices: plan.serviceMap
      .filter((m) => !m.existing)
      .map((m) => ({ id: m.newId, label: m.label })),
    createdLocations: plan.locationMap
      .filter((m) => !m.existing)
      .map((m) => ({ id: m.newId, label: m.label })),
    links: plan.links.map((l) => ({ providerId: l.providerId, serviceId: l.serviceId })),
  };
  return [
    stmt(
      `INSERT INTO ${T('cms_content_refresh_backups')} ` +
        `(id, created_by, kind, counts, content, media_files, media_bytes) ` +
        `SELECT $1::text, (SELECT u.id FROM ${T('cms_users')} u WHERE u.id = $2::text), 'refresh', ` +
        `jsonb_build_object(${backupCountsSql()}), ` +
        `jsonb_build_object(${backupContentSql()}, 'meta', $3::jsonb || ${bookingAddonMetaSql()}), ` +
        `(SELECT count(*)::int FROM ${T('cms_media_blobs')}), ` +
        `(SELECT coalesce(sum(octet_length(b.data)), 0)::bigint FROM ${T('cms_media_blobs')} b)`,
      [input.backupId, input.actor.id, JSON.stringify(meta)],
    ),
    stmt(
      `INSERT INTO ${T('cms_content_refresh_backup_blobs')} (backup_id, media_id, data, created_at) ` +
        `SELECT $1, b.media_id, b.data, b.created_at FROM ${T('cms_media_blobs')} b`,
      [input.backupId],
    ),
    pruneStatement(),
  ];
}

/**
 * Which offering each booking add-on pointed at, ids only (no booking data): the
 * replaced offerings' `ON DELETE SET NULL` nulls that link, and the batch puts
 * it back wherever the offering exists again (same id), so the refresh only
 * leaves a link null when its offering is gone.
 */
export function bookingAddonMetaSql(): string {
  return (
    `jsonb_build_object('bookingAddonOfferings', (SELECT coalesce(jsonb_agg(jsonb_build_object(` +
    `'id', ba.id, 'offeringId', ba.offering_id)), '[]'::jsonb) FROM ${T('cms_booking_addons')} ba ` +
    `WHERE ba.offering_id IS NOT NULL))`
  );
}

/** Re-links booking add-ons to offerings of the same id as before (`$1` = the backup id). Only fills a null link. */
export function relinkBookingAddonsStatement(backupId: string): SqlStatement {
  return stmt(
    `UPDATE ${T('cms_booking_addons')} ba SET offering_id = x."offeringId" ` +
      `FROM jsonb_to_recordset((SELECT b.content -> 'meta' -> 'bookingAddonOfferings' ` +
      `FROM ${T('cms_content_refresh_backups')} b WHERE b.id = $1::text)) AS x(id text, "offeringId" text) ` +
      `WHERE ba.id = x.id AND ba.offering_id IS NULL AND EXISTS ` +
      `(SELECT 1 FROM ${T('cms_offerings')} o WHERE o.id = x."offeringId")`,
    [backupId],
  );
}

/** Keeps the newest {@link BACKUPS_KEPT} backups (their blobs cascade). */
export function pruneStatement(): SqlStatement {
  const backups = T('cms_content_refresh_backups');
  return stmt(
    `DELETE FROM ${backups} WHERE id NOT IN ` +
      `(SELECT k.id FROM ${backups} k ORDER BY k.created_at DESC, k.id DESC LIMIT $1::int)`,
    [BACKUPS_KEPT],
  );
}

// ---------------------------------------------------------------------------
// Delete and insert
// ---------------------------------------------------------------------------

/** `DELETE FROM` every replaced table, children first. Never settings, services or locations. */
export function deleteStatements(): SqlStatement[] {
  return [...REPLACED_TABLES].reverse().map((spec) => stmt(`DELETE FROM ${T(spec.name)}`));
}

const MAP_COLUMNS = `(old_id text, new_id text, existing boolean)`;

/** `r.<col>`, or the mapped id for a remapped reference. */
function valueExpr(col: ColumnSpec, mapAlias: Partial<Record<string, string>>): string {
  if (col.role === 'remap') return `${mapAlias[col.name]}.new_id`;
  return `r.${ident(col.name)}`;
}

/** Inserts one replaced table from the source rows (JSON text), remapping references. */
export function insertReplacedStatement(
  spec: TableSpec,
  rowsJson: string,
  maps: Record<RemapTarget, readonly IdMapping[]>,
): SqlStatement {
  const cols = exportColumns(spec);
  const params: SqlParam[] = [rowsJson];
  const joins: string[] = [];
  const alias: Record<string, string> = {};
  for (const col of cols.filter((x) => x.role === 'remap')) {
    if (!col.remap) throw new Error('content-refresh: remap column without target');
    params.push(mappingJson(maps[col.remap]));
    alias[col.name] = `m${params.length}`;
    joins.push(
      `LEFT JOIN jsonb_to_recordset($${params.length}::jsonb) AS ${alias[col.name]}${MAP_COLUMNS} ` +
        `ON ${alias[col.name]}.old_id = r.${ident(col.name)}`,
    );
  }
  return stmt(
    `INSERT INTO ${T(spec.name)} (${cols.map((x) => ident(x.name)).join(', ')}) ` +
      `SELECT ${cols.map((x) => valueExpr(x, alias)).join(', ')} ` +
      `FROM jsonb_populate_recordset(NULL::${T(spec.name)}, $1::jsonb) r ${joins.join(' ')}`,
    params,
  );
}

/** One blob: the bytes arrive as base64 text and are decoded in the database. */
export function insertBlobStatement(blob: FetchedBlob): SqlStatement {
  return stmt(
    `INSERT INTO ${T('cms_media_blobs')} (media_id, data, created_at) ` +
      `VALUES ($1, decode($2, 'base64'), $3::timestamptz)`,
    [blob.mediaId, blob.dataB64, blob.createdAt],
  );
}

// ---------------------------------------------------------------------------
// Services and locations: update the matched rows, create the new ones
// ---------------------------------------------------------------------------

/** UPDATE (matches) and INSERT (new rows) of an upserted table, as two statements. */
export function upsertStatements(
  spec: TableSpec,
  rowsJson: string,
  own: readonly IdMapping[],
  remapMaps: Partial<Record<RemapTarget, readonly IdMapping[]>>,
): SqlStatement[] {
  const cols = exportColumns(spec);
  const natural = new Set(spec.natural ?? []);
  const params: SqlParam[] = [rowsJson, mappingJson(own)];
  const remapJoins: string[] = [];
  const alias: Record<string, string> = {};
  for (const col of cols.filter((x) => x.role === 'remap')) {
    if (!col.remap) throw new Error('content-refresh: remap column without target');
    const map = remapMaps[col.remap];
    if (!map) throw new Error('content-refresh: missing mapping');
    params.push(mappingJson(map));
    alias[col.name] = `m${params.length}`;
    remapJoins.push(
      `LEFT JOIN jsonb_to_recordset($${params.length}::jsonb) AS ${alias[col.name]}${MAP_COLUMNS} ` +
        `ON ${alias[col.name]}.old_id = r.${ident(col.name)}`,
    );
  }
  const source =
    `FROM jsonb_populate_recordset(NULL::${T(spec.name)}, $1::jsonb) r ` +
    `JOIN jsonb_to_recordset($2::jsonb) AS own${MAP_COLUMNS} ON own.old_id = r.${ident('id')} `;

  const settable = cols.filter((x) => x.role !== 'mappedId' && !natural.has(x.name));
  const update = stmt(
    `UPDATE ${T(spec.name)} AS t SET ` +
      settable.map((x) => `${ident(x.name)} = ${valueExpr(x, alias)}`).join(', ') +
      ` ${source}AND own.existing ${remapJoins.join(' ')} WHERE t.${ident('id')} = own.new_id`,
    params,
  );
  const insert = stmt(
    `INSERT INTO ${T(spec.name)} (${cols.map((x) => ident(x.name)).join(', ')}) ` +
      `SELECT ${cols.map((x) => (x.role === 'mappedId' ? 'own.new_id' : valueExpr(x, alias))).join(', ')} ` +
      `${source}AND NOT own.existing ${remapJoins.join(' ')}`,
    params,
  );
  return [update, insert];
}

// ---------------------------------------------------------------------------
// Settings and provider links
// ---------------------------------------------------------------------------

/**
 * Upserts the allowlisted settings production has. Nothing is deleted;
 * `seo.allowIndexing` is forced false (`settingValueSql`); the user reference
 * is null (the refresh wrote it).
 */
export function settingsStatement(rowsJson: string): SqlStatement {
  const spec = tableSpec('cms_site_settings');
  return stmt(
    `INSERT INTO ${T(spec.name)} (locale, key, value, updated_by, updated_at) ` +
      `SELECT r.locale, r.key, ${settingValueSql('r')}, NULL, r.updated_at ` +
      `FROM jsonb_populate_recordset(NULL::${T(spec.name)}, $1::jsonb) r ` +
      `WHERE r.key IN (SELECT jsonb_array_elements_text($2::jsonb)) ` +
      `ON CONFLICT (locale, key) DO UPDATE SET value = excluded.value, ` +
      `updated_by = NULL, updated_at = excluded.updated_at`,
    [rowsJson, JSON.stringify(SETTINGS_ALLOWLIST)],
  );
}

/** Insert-only: an existing link is left as it is. */
export function linksStatement(plan: RefreshPlan): SqlStatement {
  return stmt(
    `INSERT INTO ${T('cms_provider_services')} (provider_id, service_id, location_id) ` +
      `SELECT l.provider_id, l.service_id, NULL ` +
      `FROM jsonb_to_recordset($1::jsonb) AS l(provider_id text, service_id text) ` +
      `ON CONFLICT (provider_id, service_id) DO NOTHING`,
    [
      JSON.stringify(
        plan.links.map((l) => ({ provider_id: l.providerId, service_id: l.serviceId })),
      ),
    ],
  );
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

/** Counts and names only, never content. */
export function auditStatement(input: ApplyInput): SqlStatement {
  const { plan, source } = input;
  const p = plan.preview;
  const pages = p.source.cms_pages ?? 0;
  const metadata = {
    backupId: input.backupId,
    applied: p.source,
    media: p.media,
    settingsWritten: plan.settingKeys.map(([locale, key]) => `${locale}:${key}`),
    services: { updated: p.services.updated, created: p.services.created },
    locations: { updated: p.locations.updated, created: p.locations.created },
    providerLinksAdded: plan.links.length,
    blobs: source.blobs.length,
  };
  return stmt(
    `INSERT INTO ${T('cms_audit_log')} (id, user_id, user_email, action, entity_type, entity_id, summary, metadata) ` +
      `VALUES ($1, (SELECT u.id FROM ${T('cms_users')} u WHERE u.id = $2), $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      input.auditId,
      input.actor.id,
      input.actor.email,
      AUDIT_ACTION_REFRESH,
      AUDIT_ENTITY,
      input.backupId,
      `${pages} pages, ${p.media.files} media files`,
      JSON.stringify(metadata),
    ],
  );
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** `SELECT cms_content_refresh_assert(<condition>, <fixed code>)`; the code is a bound parameter. */
export function assertStatement(
  condition: string,
  code: string,
  params: readonly SqlParam[] = [],
): SqlStatement {
  const next = params.length + 1;
  return stmt(`SELECT ${T('cms_content_refresh_assert')}((${condition}), $${next}::text)`, [
    ...params,
    `${VERIFY_PREFIX}${code}`,
  ]);
}

/**
 * The assertions that make the batch all-or-nothing. A mismatch raises
 * `refresh_verify:<table>:<what>` and rolls everything back.
 */
export function verificationStatements(
  input: ApplyInput,
  lookups: Lookups = TARGET_LOOKUPS,
): SqlStatement[] {
  const { plan, source } = input;
  const out: SqlStatement[] = [];
  for (const spec of COPIED_TABLES) {
    const expected = source.stats[spec.name];
    if (!expected) throw new Error('content-refresh: missing source statistics');
    const keys =
      spec.name === 'cms_services'
        ? plan.serviceKeys
        : spec.name === 'cms_locations'
          ? plan.locationKeys
          : spec.name === 'cms_site_settings'
            ? plan.settingKeys
            : undefined;
    const params: SqlParam[] = [expected.count, expected.hash];
    if (keys) params.push(JSON.stringify(keys));
    const stats = tableStatsSql(spec, {
      relation: T(spec.name),
      lookups,
      keyParam: keys ? 3 : undefined,
    });
    const countCode = params.length + 1;
    out.push(
      stmt(
        `SELECT ${T('cms_content_refresh_assert')}(s.n = $1::int, $${countCode}::text), ` +
          `${T('cms_content_refresh_assert')}(s.h = $2::text, $${countCode + 1}::text) FROM (${stats}) s`,
        [...params, `${VERIFY_PREFIX}${spec.name}:count`, `${VERIFY_PREFIX}${spec.name}:hash`],
      ),
    );
  }

  const bytes = source.blobs.reduce((n, b) => n + b.bytes, 0);
  out.push(
    assertStatement(
      `(SELECT coalesce(sum(octet_length(b.data)), 0)::bigint FROM ${T('cms_media_blobs')} b) = $1::bigint`,
      'cms_media_blobs:bytes',
      [String(bytes)],
    ),
    assertStatement(
      `NOT EXISTS (SELECT 1 FROM ${T('cms_offering_variants')} v WHERE v.service_id IS NOT NULL AND NOT EXISTS ` +
        `(SELECT 1 FROM ${T('cms_services')} s WHERE s.id = v.service_id))`,
      'cms_offering_variants:service_ref',
    ),
    assertStatement(
      `NOT EXISTS (SELECT 1 FROM ${T('cms_blocks')} b WHERE NOT EXISTS ` +
        `(SELECT 1 FROM ${T('cms_pages')} p WHERE p.id = b.page_id))`,
      'cms_blocks:page_ref',
    ),
    assertStatement(
      `NOT EXISTS (SELECT 1 FROM ${T('cms_offering_variants')} v WHERE NOT EXISTS ` +
        `(SELECT 1 FROM ${T('cms_offerings')} o WHERE o.id = v.offering_id))`,
      'cms_offering_variants:offering_ref',
    ),
    assertStatement(
      `NOT EXISTS (SELECT 1 FROM ${T('cms_site_settings')} s WHERE s.key = $1::text ` +
        `AND jsonb_build_array(s.locale, s.key) IN (SELECT jsonb_array_elements($2::jsonb)) ` +
        `AND s.value -> $3::text IS DISTINCT FROM 'false'::jsonb)`,
      'cms_site_settings:seo_indexing',
      [SEO_SETTING_KEY, JSON.stringify(plan.settingKeys), SEO_INDEXING_FIELD],
    ),
    assertStatement(
      `(SELECT count(*) FROM ${T('cms_content_refresh_backups')} WHERE id = $1::text) = 1`,
      'backup:missing',
      [input.backupId],
    ),
    assertStatement(
      `(SELECT media_files FROM ${T('cms_content_refresh_backups')} WHERE id = $1::text) = ` +
        `(SELECT count(*) FROM ${T('cms_content_refresh_backup_blobs')} WHERE backup_id = $1::text)`,
      'backup:blobs',
      [input.backupId],
    ),
  );
  return out;
}

// ---------------------------------------------------------------------------
// The whole batch
// ---------------------------------------------------------------------------

export function buildApplyStatements(input: ApplyInput): SqlStatement[] {
  const { plan, source } = input;
  const rows = (table: string): string => {
    const text = source.rows[table];
    if (text === undefined) throw new Error('content-refresh: source rows missing');
    return text;
  };
  const maps = { service: plan.serviceMap, location: plan.locationMap };
  const out: SqlStatement[] = [...backupStatements(input), ...deleteStatements()];

  out.push(
    ...upsertStatements(tableSpec('cms_locations'), rows('cms_locations'), plan.locationMap, {}),
    ...upsertStatements(tableSpec('cms_services'), rows('cms_services'), plan.serviceMap, {
      location: plan.locationMap,
    }),
  );
  for (const spec of REPLACED_TABLES) {
    if (spec.name === 'cms_media_blobs') {
      out.push(...input.blobs.map(insertBlobStatement));
    } else {
      out.push(insertReplacedStatement(spec, rows(spec.name), maps));
    }
  }
  out.push(
    relinkBookingAddonsStatement(input.backupId),
    settingsStatement(rows('cms_site_settings')),
  );
  if (plan.links.length > 0) out.push(linksStatement(plan));
  out.push(auditStatement(input), ...verificationStatements(input));
  return out;
}
