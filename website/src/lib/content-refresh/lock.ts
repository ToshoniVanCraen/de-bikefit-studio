/**
 * The "one refresh at a time" lock: the single row `refresh` of
 * `cms_content_refresh_lock`, taken by ONE conditional upsert (the same idea as
 * the rate-limit reservation in `src/lib/rate-limit.ts`: Postgres locks the
 * conflicting row and evaluates the WHERE on its latest committed version, so
 * two parallel requests cannot both win) and expiring by itself after ten
 * minutes, so a crashed run never blocks staging for good. An advisory lock
 * would not survive across the separate HTTP statements of neon-http.
 *
 * Not `server-only`: the self-test loads it.
 */
import type { ContentSql } from './executor';
import { publicRelation } from './sql-read';

export const LOCK_ID = 'refresh';
export const LOCK_MINUTES = 10;

const LOCK = publicRelation('cms_content_refresh_lock');

/** True when this run now holds the lock; false while another live run holds it. */
export async function acquireRefreshLock(
  sql: ContentSql,
  runId: string,
  now: Date,
): Promise<boolean> {
  const lockedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString();
  const rows = await sql.query(
    `INSERT INTO ${LOCK} (id, run_id, locked_at, expires_at) ` +
      `VALUES ($1::text, $2::text, $3::timestamptz, $4::timestamptz) ` +
      `ON CONFLICT (id) DO UPDATE SET run_id = excluded.run_id, ` +
      `locked_at = excluded.locked_at, expires_at = excluded.expires_at ` +
      `WHERE ${LOCK}.expires_at <= $3::timestamptz ` +
      `RETURNING run_id`,
    [LOCK_ID, runId, lockedAt, expiresAt],
  );
  return rows.length === 1;
}

/** Releases the lock when this run still holds it (a taken-over lock is left alone). */
export async function releaseRefreshLock(sql: ContentSql, runId: string): Promise<void> {
  await sql.query(`DELETE FROM ${LOCK} WHERE id = $1::text AND run_id = $2::text`, [
    LOCK_ID,
    runId,
  ]);
}
