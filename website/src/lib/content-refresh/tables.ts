/**
 * THE single source of truth of "refresh staging from production"
 * (`docs/staging-content-refresh.md`): which tables are copied, how, which
 * column is what, which settings travel, and which tables the refresh must
 * never touch. Everything else (the export views in
 * `drizzle/0020_content_export_views.sql`, the export queries, the hashes, the
 * apply, the backup and the restore statements) is generated from, or checked
 * against, this file. `tables.test.ts` fails when the Drizzle schema changes
 * without this file (a new column, a new table), and when the views drift.
 *
 * Pure: no imports, no I/O, client-safe.
 *
 * Column roles:
 *  - `key`      primary-key (or natural-key) column of a REPLACED table: copied as is.
 *  - `mappedId` the `id` of an upserted table (services, locations): a match keeps the
 *               staging id, a new row takes production's; never part of a hash.
 *  - `copy`     copied as is, part of the content hash.
 *  - `remap`    a reference to a service or a location, rewritten through the id mapping;
 *               hashed through the natural key of what it points at (verified by value).
 *  - `userRef`  a reference to a CMS user: NOT exported by the views, null on staging
 *               (production's user ids do not exist there).
 */

export type ColumnType = 'text' | 'int' | 'bool' | 'json' | 'ts' | 'bytea' | 'enum';
export type ColumnRole = 'key' | 'mappedId' | 'copy' | 'remap' | 'userRef';
export type RemapTarget = 'service' | 'location';

export type ColumnSpec = {
  name: string;
  type: ColumnType;
  role: ColumnRole;
  /** Only for `remap`. */
  remap?: RemapTarget;
};

/**
 *  - `replace`  the whole table is deleted and re-inserted from production;
 *  - `upsert`   services and locations: matched by a natural key, updated in place or created;
 *  - `settings` `cms_site_settings`: allowlisted keys present on production are upserted,
 *               nothing is ever deleted.
 */
export type TableMode = 'replace' | 'upsert' | 'settings';

export type TableSpec = {
  name: string;
  mode: TableMode;
  columns: readonly ColumnSpec[];
  /** Deterministic order of exports (also the order rows are inserted in). */
  orderBy: readonly string[];
  /** `upsert` and `settings`: the columns identifying a row across the two databases. */
  natural?: readonly string[];
};

const c = (
  name: string,
  type: ColumnType,
  role: ColumnRole = 'copy',
  remap?: RemapTarget,
): ColumnSpec => (remap ? { name, type, role, remap } : { name, type, role });

const createdAt = () => c('created_at', 'ts');
const updatedAt = () => c('updated_at', 'ts');

export const EXPORT_SCHEMA = 'content_export';

/** Tables in dependency order: parents before children (inserts); deletes run in reverse. */
export const COPIED_TABLES: readonly TableSpec[] = [
  {
    name: 'cms_locations',
    mode: 'upsert',
    natural: ['name'],
    orderBy: ['name', 'id'],
    columns: [
      c('id', 'text', 'mappedId'),
      c('name', 'text'),
      c('kind', 'text'),
      c('address_lines', 'json'),
      c('postal_code', 'text'),
      c('city', 'text'),
      c('country', 'text'),
      c('notes', 'text'),
      c('is_default', 'bool'),
      c('is_active', 'bool'),
      c('sort_order', 'int'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_services',
    mode: 'upsert',
    natural: ['locale', 'slug'],
    orderBy: ['locale', 'slug', 'id'],
    columns: [
      c('id', 'text', 'mappedId'),
      c('locale', 'text'),
      c('slug', 'text'),
      c('name', 'text'),
      c('choice_label', 'text'),
      c('description', 'text'),
      c('duration_minutes', 'int'),
      c('buffer_after_minutes', 'int'),
      c('price_cents', 'int'),
      c('show_price', 'bool'),
      c('location_id', 'text', 'remap', 'location'),
      c('requires_guardian', 'bool'),
      c('is_active', 'bool'),
      c('sort_order', 'int'),
      c('color', 'text'),
      c('created_by', 'text', 'userRef'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_media',
    mode: 'replace',
    orderBy: ['id'],
    columns: [
      c('id', 'text', 'key'),
      c('filename', 'text'),
      c('mime', 'text'),
      c('size_bytes', 'int'),
      c('width', 'int'),
      c('height', 'int'),
      c('alt', 'json'),
      c('storage', 'text'),
      c('storage_key', 'text'),
      c('url', 'text'),
      c('created_by', 'text', 'userRef'),
      createdAt(),
      c('deleted_at', 'ts'),
    ],
  },
  {
    name: 'cms_media_blobs',
    mode: 'replace',
    orderBy: ['media_id'],
    columns: [c('media_id', 'text', 'key'), c('data', 'bytea'), createdAt()],
  },
  {
    name: 'cms_pages',
    mode: 'replace',
    orderBy: ['id'],
    columns: [
      c('id', 'text', 'key'),
      c('locale', 'text'),
      c('slug', 'text'),
      c('translation_group', 'text'),
      c('title', 'text'),
      c('kind', 'text'),
      c('status', 'enum'),
      c('published_at', 'ts'),
      c('published_snapshot', 'json'),
      c('meta_title', 'text'),
      c('meta_description', 'text'),
      c('canonical_override', 'text'),
      c('og_title', 'text'),
      c('og_description', 'text'),
      c('og_image_media_id', 'text'),
      c('no_index', 'bool'),
      c('structured_data_type', 'text'),
      c('structured_data_overrides', 'json'),
      c('updated_by', 'text', 'userRef'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_blocks',
    mode: 'replace',
    orderBy: ['page_id', 'sort_order', 'id'],
    columns: [
      c('id', 'text', 'key'),
      c('page_id', 'text'),
      c('sort_order', 'int'),
      c('type', 'text'),
      c('data', 'json'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_navigation',
    mode: 'replace',
    orderBy: ['id'],
    columns: [
      c('id', 'text', 'key'),
      c('locale', 'text'),
      c('menu_key', 'text'),
      c('items', 'json'),
      c('updated_by', 'text', 'userRef'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_redirects',
    mode: 'replace',
    orderBy: ['id'],
    columns: [
      c('id', 'text', 'key'),
      c('from_path', 'text'),
      c('to_path', 'text'),
      c('status_code', 'int'),
      c('is_enabled', 'bool'),
      c('notes', 'text'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_offerings',
    mode: 'replace',
    orderBy: ['id'],
    columns: [
      c('id', 'text', 'key'),
      c('locale', 'text'),
      c('slug', 'text'),
      c('category', 'text'),
      c('sort_order', 'int'),
      c('title', 'text'),
      c('summary', 'text'),
      c('intro', 'text'),
      c('goal', 'text'),
      c('contents', 'json'),
      c('extras', 'json'),
      c('extras_note', 'text'),
      c('duration', 'text'),
      c('price_text', 'text'),
      c('cta_label', 'text'),
      c('image', 'json'),
      c('meta_description', 'text'),
      c('page_id', 'text'),
      c('is_listed', 'bool'),
      c('booking_mode', 'text'),
      c('variant_mode', 'text'),
      c('is_addon', 'bool'),
      c('sold_alone', 'bool'),
      c('addon_minutes', 'int'),
      c('addon_options', 'json'),
      c('updated_by', 'text', 'userRef'),
      createdAt(),
      updatedAt(),
    ],
  },
  {
    name: 'cms_offering_variants',
    mode: 'replace',
    orderBy: ['offering_id', 'audience'],
    columns: [
      c('offering_id', 'text', 'key'),
      c('audience', 'text', 'key'),
      c('service_id', 'text', 'remap', 'service'),
      c('price_cents', 'int'),
    ],
  },
  {
    name: 'cms_offering_addons',
    mode: 'replace',
    orderBy: ['offering_id', 'addon_id'],
    columns: [
      c('offering_id', 'text', 'key'),
      c('addon_id', 'text', 'key'),
      c('sort_order', 'int'),
    ],
  },
  {
    name: 'cms_site_settings',
    mode: 'settings',
    natural: ['locale', 'key'],
    orderBy: ['locale', 'key'],
    columns: [
      c('locale', 'text', 'key'),
      c('key', 'text', 'key'),
      c('value', 'json'),
      c('updated_by', 'text', 'userRef'),
      updatedAt(),
    ],
  },
];

/** Site settings the refresh may overwrite (only keys that also exist on production). */
export const SETTINGS_ALLOWLIST: readonly string[] = [
  'site',
  'organization',
  'seo',
  'contact',
  'booking',
  'business',
  'rules',
];

/** The setting key whose `allowIndexing` flag is forced to false on staging. */
export const SEO_SETTING_KEY = 'seo';
export const SEO_INDEXING_FIELD = 'allowIndexing';

/** Settings that are never copied and never deleted, whatever the allowlist says. */
export const NEVER_COPY_SETTING_KEYS: readonly string[] = ['analytics'];

/**
 * Every other table of the schema. A refresh leaves them byte-identical, with
 * the documented exceptions: `cms_audit_log` gains exactly one row per refresh or
 * restore; `cms_booking_addons.offering_id` is set to null by its
 * `ON DELETE SET NULL` when an offering is replaced; `cms_provider_services`
 * gains the insert-only links of the option "link new services".
 */
export const NEVER_TOUCH_TABLES: readonly string[] = [
  'users',
  'products',
  'orders',
  'order_items',
  'cms_users',
  'cms_sessions',
  'cms_login_attempts',
  'cms_audit_log',
  'cms_integration_settings',
  'cms_providers',
  'cms_provider_services',
  'cms_business_hours',
  'cms_availability_exceptions',
  'cms_bookings',
  'cms_booking_addons',
  'cms_reviews',
  'cms_booking_rate_limit',
  'cms_rate_limits',
  'cms_mfa_factors',
  'cms_mfa_recovery_codes',
  'cms_mfa_challenges',
  'cms_mfa_rate_limits',
  'cms_mfa_attempts',
  'cms_staging_gate_accounts',
  'cms_staging_gate_sessions',
  'cms_api_tokens',
];

/** The refresh's own tables (`src/db/cms-content-refresh-schema.ts`). */
export const REFRESH_OWN_TABLES: readonly string[] = [
  'cms_content_refresh_backups',
  'cms_content_refresh_backup_blobs',
  'cms_content_refresh_lock',
];

/** How many backups are kept. */
export const BACKUPS_KEPT = 3;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BY_NAME = new Map(COPIED_TABLES.map((t) => [t.name, t]));

export function tableSpec(name: string): TableSpec {
  const spec = BY_NAME.get(name);
  if (!spec) throw new Error(`content-refresh: unknown table ${name}`);
  return spec;
}

export const REPLACED_TABLES = COPIED_TABLES.filter((t) => t.mode === 'replace');

/** The table a `remap` column points at. */
export const REMAP_TABLE: Record<RemapTarget, string> = {
  service: 'cms_services',
  location: 'cms_locations',
};

/** Columns the export view of a table selects: everything except user references. */
export function exportColumns(spec: TableSpec): ColumnSpec[] {
  return spec.columns.filter((col) => col.role !== 'userRef');
}

export function userRefColumns(spec: TableSpec): ColumnSpec[] {
  return spec.columns.filter((col) => col.role === 'userRef');
}

/** Columns that enter the content hash (see `./sql-hash.ts`): copied, keyed and remapped, never ids of upserted tables or user references. */
export function hashColumns(spec: TableSpec): ColumnSpec[] {
  return spec.columns.filter((col) => col.role !== 'userRef' && col.role !== 'mappedId');
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** Identifiers in generated SQL come from this file only; this is the belt to that brace. */
export function ident(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error('content-refresh: unsafe identifier');
  return `"${name}"`;
}

/** Table names of everything the refresh may write (copied tables and its own), for tests and docs. */
export const WRITTEN_TABLES: readonly string[] = [
  ...COPIED_TABLES.map((t) => t.name),
  ...REFRESH_OWN_TABLES,
];
