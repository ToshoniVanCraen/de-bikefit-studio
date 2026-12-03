/**
 * "Refresh staging from production" (Beheer → Onderhoud), created by
 * `drizzle/0019_cms_content_refresh.sql`. Kept apart from `./cms-schema.ts`,
 * which is already past the file-size limit; the same `cms_` prefix and
 * conventions apply, and `drizzle.config.ts` and `./cms.ts` list this file too.
 * Architecture: docs/staging-content-refresh.md, engine in
 * `src/lib/content-refresh/`.
 *
 * These tables exist on every environment (the migration runs everywhere) but
 * are only ever written on staging, by the refresh itself.
 */
import {
  bigint,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { cmsUsers } from './cms-schema';

/** Raw bytes, as `cms_media_blobs.data`. */
const bytea = customType<{ data: Buffer; notNull: false; default: false }>({
  dataType: () => 'bytea',
});

/**
 * One row per refresh: what the copied tables and the allowlisted settings
 * held on staging just before the refresh replaced them. The last three are
 * kept (the refresh prunes the rest in the same transaction as it writes the
 * new one). Never holds personal data: bookings, reviews and users are not
 * copied, and the copied tables contain none.
 *
 *  - `content`: `{ <table>: [row, …], … }` as `to_jsonb(row)`, every column
 *    (user references included), WITHOUT media bytes (those are in
 *    `cms_content_refresh_backup_blobs`), plus `meta` (the ids of the services
 *    and locations the refresh created and the provider links it added, so a
 *    restore undoes exactly those);
 *  - `counts`: rows per copied table;
 *  - `media_files`, `media_bytes`: what the blob backup holds.
 */
export const cmsContentRefreshBackups = pgTable(
  'cms_content_refresh_backups',
  {
    id: text('id').primaryKey(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    createdBy: text('created_by').references(() => cmsUsers.id, { onDelete: 'set null' }),
    /** `refresh` today; a column so a later kind needs no migration. */
    kind: text('kind').default('refresh').notNull(),
    counts: jsonb('counts').$type<Record<string, number>>().default({}).notNull(),
    content: jsonb('content').$type<Record<string, unknown>>().default({}).notNull(),
    mediaFiles: integer('media_files').default(0).notNull(),
    mediaBytes: bigint('media_bytes', { mode: 'number' }).default(0).notNull(),
  },
  (t) => [index('cms_content_refresh_backups_created_at_idx').on(t.createdAt)],
);

/**
 * The bytes of `cms_media_blobs` as they were, one row per blob, mirroring the
 * live table (`created_at` is the blob's own). Cascades with its backup.
 */
export const cmsContentRefreshBackupBlobs = pgTable(
  'cms_content_refresh_backup_blobs',
  {
    backupId: text('backup_id')
      .notNull()
      .references(() => cmsContentRefreshBackups.id, { onDelete: 'cascade' }),
    mediaId: text('media_id').notNull(),
    data: bytea('data').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.backupId, t.mediaId] })],
);

/**
 * The "one refresh at a time" lock: a single row (`id = 'refresh'`) taken by one
 * conditional upsert (`src/lib/content-refresh/lock.ts`), expiring by itself
 * after ten minutes and released when the run ends. An advisory lock would not
 * survive across the separate HTTP statements of the neon-http driver.
 */
export const cmsContentRefreshLock = pgTable('cms_content_refresh_lock', {
  id: text('id').primaryKey(),
  /** Random per run: only the run that took the lock may release it. */
  runId: text('run_id').notNull(),
  lockedAt: timestamp('locked_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export type CmsContentRefreshBackup = typeof cmsContentRefreshBackups.$inferSelect;
