/**
 * "Restore last backup" as an ordered list of statements, sent as ONE
 * transaction like the apply (`./sql-apply.ts`). Pure. Driven by SQL from the
 * backup row (`jsonb_populate_recordset`), so every type comes back exactly:
 *
 *   - the replaced tables are deleted and re-inserted from the backup, with
 *     their original user references (nulled when that user has gone since);
 *   - services and locations in the backup are put back to their backed-up
 *     values, by id; the ones the refresh CREATED (named in the backup's `meta`)
 *     are deleted when nothing references them, otherwise switched off;
 *   - the allowlisted settings are put back exactly, and an allowlisted key that
 *     did not exist at backup time is removed;
 *   - provider links the refresh added go together with a removed service; a
 *     link someone added later keeps its service (switched off instead);
 *   - verification: every restored table is hashed against the backup rows with
 *     the same expression as the refresh (`./sql-hash.ts`); a mismatch raises a
 *     fixed `refresh_verify:…` code and rolls everything back.
 *
 * A restore writes no new backup and never deletes the backup it used.
 * `$1` is the backup id in every statement.
 */
import {
  assertStatement,
  AUDIT_ENTITY,
  VERIFY_PREFIX,
  relinkBookingAddonsStatement,
} from './sql-apply';
import { literal, tableStatsSql, type Lookups } from './sql-hash';
import { TARGET_LOOKUPS, publicRelation } from './sql-read';
import type { SqlParam, SqlStatement } from './sql-types';
import {
  COPIED_TABLES,
  REPLACED_TABLES,
  SETTINGS_ALLOWLIST,
  ident,
  tableSpec,
  type ColumnSpec,
  type TableSpec,
} from './tables';

export const AUDIT_ACTION_RESTORE = 'content.refresh_restore';

const T = (name: string) => publicRelation(name);
const stmt = (text: string, params: readonly SqlParam[] = []): SqlStatement => ({ text, params });

const BACKUPS = T('cms_content_refresh_backups');
const BLOBS = T('cms_content_refresh_backup_blobs');
const ALLOWLIST = SETTINGS_ALLOWLIST.map(literal).join(', ');

/** The rows of one table in the backup, as a relation with the table's columns. */
export function backupRows(table: string): string {
  return (
    `jsonb_populate_recordset(NULL::${T(table)}, ` +
    `(SELECT b.content -> '${table}' FROM ${BACKUPS} b WHERE b.id = $1::text))`
  );
}

/** `meta.<key>` of the backup: a JSON array. */
const meta = (key: string) =>
  `(SELECT b.content -> 'meta' -> '${key}' FROM ${BACKUPS} b WHERE b.id = $1::text)`;

/** The value of a column of a backup row: a user reference survives only while that user exists. */
function restoredValue(col: ColumnSpec): string {
  switch (col.role) {
    case 'userRef':
      return `(SELECT u.id FROM ${T('cms_users')} u WHERE u.id = r.${ident(col.name)})`;
    case 'remap': {
      const target = col.remap === 'service' ? 'cms_services' : 'cms_locations';
      return `(SELECT x.id FROM ${T(target)} x WHERE x.id = r.${ident(col.name)})`;
    }
    default:
      return `r.${ident(col.name)}`;
  }
}

function insertFromBackup(spec: TableSpec): string {
  const cols = spec.columns;
  return (
    `INSERT INTO ${T(spec.name)} (${cols.map((x) => ident(x.name)).join(', ')}) ` +
    `SELECT ${cols.map(restoredValue).join(', ')} FROM ${backupRows(spec.name)} r`
  );
}

/** Upserted tables: every backed-up row goes back by id. */
function upsertFromBackup(spec: TableSpec): SqlStatement {
  const sets = spec.columns
    .filter((x) => x.role !== 'mappedId')
    .map((x) => `${ident(x.name)} = excluded.${ident(x.name)}`)
    .join(', ');
  return stmt(`${insertFromBackup(spec)} ON CONFLICT (${ident('id')}) DO UPDATE SET ${sets}`, [
    '_',
  ]);
}

const REMOVABLE_SERVICE =
  `NOT EXISTS (SELECT 1 FROM ${T('cms_bookings')} bk WHERE bk.service_id = s.id) ` +
  `AND NOT EXISTS (SELECT 1 FROM ${T('cms_provider_services')} p WHERE p.service_id = s.id ` +
  `AND jsonb_build_object('providerId', p.provider_id, 'serviceId', p.service_id) ` +
  `NOT IN (SELECT jsonb_array_elements(${meta('links')})))`;

const CREATED_SERVICE = `s.id IN (SELECT e ->> 'id' FROM jsonb_array_elements(${meta('createdServices')}) e)`;
const CREATED_LOCATION = `l.id IN (SELECT e ->> 'id' FROM jsonb_array_elements(${meta('createdLocations')}) e)`;

const LOCATION_UNREFERENCED =
  `NOT EXISTS (SELECT 1 FROM ${T('cms_providers')} p WHERE p.default_location_id = l.id) ` +
  `AND NOT EXISTS (SELECT 1 FROM ${T('cms_business_hours')} h WHERE h.location_id = l.id) ` +
  `AND NOT EXISTS (SELECT 1 FROM ${T('cms_bookings')} bk WHERE bk.location_id = l.id) ` +
  `AND NOT EXISTS (SELECT 1 FROM ${T('cms_provider_services')} ps WHERE ps.location_id = l.id) ` +
  `AND NOT EXISTS (SELECT 1 FROM ${T('cms_services')} s WHERE s.location_id = l.id)`;

/** Labels of the refresh-created rows that are gone / still there, as a jsonb array expression. */
function createdLabels(key: 'createdServices' | 'createdLocations', exists: boolean): string {
  const table = key === 'createdServices' ? 'cms_services' : 'cms_locations';
  return (
    `(SELECT coalesce(jsonb_agg(e ->> 'label' ORDER BY e ->> 'label'), '[]'::jsonb) ` +
    `FROM jsonb_array_elements(${meta(key)}) e WHERE ${exists ? '' : 'NOT '}EXISTS ` +
    `(SELECT 1 FROM ${T(table)} x WHERE x.id = e ->> 'id'))`
  );
}

/** The four lists the summary and the audit row report. */
export const RESTORE_RESULT_COLUMNS = [
  'services_removed',
  'services_deactivated',
  'locations_removed',
  'locations_deactivated',
] as const;

export function restoreResultStatement(): SqlStatement {
  return stmt(
    `SELECT ${createdLabels('createdServices', false)}::text AS services_removed, ` +
      `${createdLabels('createdServices', true)}::text AS services_deactivated, ` +
      `${createdLabels('createdLocations', false)}::text AS locations_removed, ` +
      `${createdLabels('createdLocations', true)}::text AS locations_deactivated`,
    ['_'],
  );
}

export type RestoreInput = {
  backupId: string;
  auditId: string;
  actor: { id: string; email: string };
};

function restoreStatementsBody(): SqlStatement[] {
  const out: SqlStatement[] = [];
  const withId = (text: string): SqlStatement => stmt(text, ['_']);

  // Parents first: locations, services, then the replaced tables.
  out.push(
    upsertFromBackup(tableSpec('cms_locations')),
    upsertFromBackup(tableSpec('cms_services')),
  );
  for (const spec of REPLACED_TABLES) {
    if (spec.name === 'cms_media_blobs') {
      out.push(
        withId(
          `INSERT INTO ${T('cms_media_blobs')} (media_id, data, created_at) ` +
            `SELECT bb.media_id, bb.data, bb.created_at FROM ${BLOBS} bb WHERE bb.backup_id = $1::text`,
        ),
      );
    } else {
      out.push(withId(insertFromBackup(spec)));
    }
  }

  // Booking add-ons whose offering was replaced get their link back (same offering id as before).
  out.push(relinkBookingAddonsStatement('_'));

  // What the refresh created: remove when unreferenced, otherwise switch off.
  out.push(
    withId(
      `DELETE FROM ${T('cms_provider_services')} ps WHERE ps.service_id IN ` +
        `(SELECT s.id FROM ${T('cms_services')} s WHERE ${CREATED_SERVICE} AND ${REMOVABLE_SERVICE})`,
    ),
    withId(
      `DELETE FROM ${T('cms_services')} s WHERE ${CREATED_SERVICE} AND ` +
        `NOT EXISTS (SELECT 1 FROM ${T('cms_bookings')} bk WHERE bk.service_id = s.id) AND ` +
        `NOT EXISTS (SELECT 1 FROM ${T('cms_provider_services')} p WHERE p.service_id = s.id)`,
    ),
    withId(`UPDATE ${T('cms_services')} s SET is_active = false WHERE ${CREATED_SERVICE}`),
    withId(
      `DELETE FROM ${T('cms_locations')} l WHERE ${CREATED_LOCATION} AND ${LOCATION_UNREFERENCED}`,
    ),
    withId(`UPDATE ${T('cms_locations')} l SET is_active = false WHERE ${CREATED_LOCATION}`),
  );

  // Settings: only the allowlisted keys, exactly as they were.
  out.push(
    withId(
      `DELETE FROM ${T('cms_site_settings')} s WHERE s.key IN (${ALLOWLIST}) AND NOT EXISTS ` +
        `(SELECT 1 FROM ${backupRows('cms_site_settings')} r WHERE r.locale = s.locale AND r.key = s.key)`,
    ),
    withId(
      `INSERT INTO ${T('cms_site_settings')} (locale, key, value, updated_by, updated_at) ` +
        `SELECT r.locale, r.key, r.value, ${restoredValue({ name: 'updated_by', type: 'text', role: 'userRef' })}, r.updated_at ` +
        `FROM ${backupRows('cms_site_settings')} r WHERE r.key IN (${ALLOWLIST}) ` +
        `ON CONFLICT (locale, key) DO UPDATE SET value = excluded.value, ` +
        `updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ),
  );
  return out;
}

/** The relation a table has in the backup, for the verification hash. */
function backupRelation(table: string): string {
  if (table === 'cms_media_blobs') {
    return `(SELECT bb.media_id, bb.data, bb.created_at FROM ${BLOBS} bb WHERE bb.backup_id = $1::text)`;
  }
  return `(SELECT * FROM ${backupRows(table)})`;
}

const BACKUP_LOOKUPS: Lookups = {
  service: backupRelation('cms_services'),
  location: backupRelation('cms_locations'),
};

/** Hash of every restored table, live against the backup, with the same expression the refresh uses. */
export function restoreVerificationStatements(): SqlStatement[] {
  const out: SqlStatement[] = [];
  for (const spec of COPIED_TABLES) {
    const natural = spec.natural;
    const backupKeys = natural
      ? `SELECT jsonb_build_array(${natural.map((n) => `k.${ident(n)}`).join(', ')}) FROM ${backupRelation(spec.name)} k`
      : undefined;
    const live = tableStatsSql(spec, {
      relation: T(spec.name),
      lookups: TARGET_LOOKUPS,
      keySetSql: backupKeys,
      raw: true,
    });
    const backed = tableStatsSql(spec, {
      relation: backupRelation(spec.name),
      lookups: BACKUP_LOOKUPS,
      raw: true,
    });
    out.push(
      stmt(
        `SELECT ${T('cms_content_refresh_assert')}(live.n = bk.n, $2::text), ` +
          `${T('cms_content_refresh_assert')}(live.h = bk.h, $3::text) ` +
          `FROM (${live}) live, (${backed}) bk`,
        ['_', `${VERIFY_PREFIX}${spec.name}:count`, `${VERIFY_PREFIX}${spec.name}:hash`],
      ),
    );
  }
  out.push(
    assertStatement(
      `(SELECT count(*) FROM ${T('cms_site_settings')} s WHERE s.key IN (${ALLOWLIST})) = ` +
        `(SELECT count(*) FROM ${backupRows('cms_site_settings')} r WHERE r.key IN (${ALLOWLIST}))`,
      'cms_site_settings:allowlisted_count',
      ['_'],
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
  );
  return out;
}

/**
 * The whole restore batch. Every statement takes the backup id as `$1`; the
 * placeholder `'_'` in the parameter lists below is replaced by it in
 * {@link buildRestoreStatements}, so the generators above stay readable.
 */
export function buildRestoreStatements(input: RestoreInput): SqlStatement[] {
  const first = assertStatement(
    `EXISTS (SELECT 1 FROM ${BACKUPS} b WHERE b.id = $1::text)`,
    'backup:missing',
    ['_'],
  );
  const deletes = [...REPLACED_TABLES].reverse().map((spec) => stmt(`DELETE FROM ${T(spec.name)}`));
  const audit = stmt(
    `INSERT INTO ${T('cms_audit_log')} (id, user_id, user_email, action, entity_type, entity_id, summary, metadata) ` +
      `SELECT $2::text, (SELECT u.id FROM ${T('cms_users')} u WHERE u.id = $3::text), $4::text, $5::text, $6::text, $1::text, ` +
      `'restored from backup', jsonb_build_object('backupId', $1::text, ` +
      `'restored', (SELECT b.counts FROM ${BACKUPS} b WHERE b.id = $1::text), ` +
      `'servicesRemoved', ${createdLabels('createdServices', false)}, ` +
      `'servicesDeactivated', ${createdLabels('createdServices', true)}, ` +
      `'locationsRemoved', ${createdLabels('createdLocations', false)}, ` +
      `'locationsDeactivated', ${createdLabels('createdLocations', true)})`,
    ['_', input.auditId, input.actor.id, input.actor.email, AUDIT_ACTION_RESTORE, AUDIT_ENTITY],
  );
  const all = [
    first,
    ...deletes,
    ...restoreStatementsBody(),
    ...restoreVerificationStatements(),
    audit,
    restoreResultStatement(),
  ];
  // The generators mark "the backup id goes here" with '_' at parameter 1.
  return all.map((s) => ({
    text: s.text,
    params: s.params.map((p, i) => (i === 0 && p === '_' ? input.backupId : p)),
  }));
}
