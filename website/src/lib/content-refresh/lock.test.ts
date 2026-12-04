import { describe, expect, it } from 'vitest';
import type { ContentSql } from './executor';
import { LOCK_ID, LOCK_MINUTES, acquireRefreshLock, releaseRefreshLock } from './lock';
import { placeholdersMatch } from './sql-types';

function recorder(rows: Record<string, unknown>[] = []) {
  const calls: { text: string; params: readonly unknown[] }[] = [];
  const sql: ContentSql = {
    async query(text, params = []) {
      calls.push({ text, params });
      return rows;
    },
    async atomic() {
      throw new Error('not used');
    },
  };
  return { sql, calls };
}

describe('the refresh lock', () => {
  it('is ONE conditional upsert that only takes over an expired row', async () => {
    const { sql, calls } = recorder([{ run_id: 'r1' }]);
    const now = new Date('2026-12-03T10:00:00.000Z');
    expect(await acquireRefreshLock(sql, 'r1', now)).toBe(true);
    expect(calls).toHaveLength(1);
    const { text, params } = calls[0]!;
    expect(text).toContain('INSERT INTO "public"."cms_content_refresh_lock"');
    expect(text).toContain('ON CONFLICT (id) DO UPDATE');
    expect(text).toContain(
      'WHERE "public"."cms_content_refresh_lock".expires_at <= $3::timestamptz',
    );
    expect(text).toContain('RETURNING run_id');
    expect(placeholdersMatch({ text, params: params as string[] })).toBe(true);
    expect(params).toEqual([LOCK_ID, 'r1', '2026-12-03T10:00:00.000Z', '2026-12-03T10:10:00.000Z']);
    expect(LOCK_MINUTES).toBe(10);
  });

  it('is refused while another live run holds the row (no row returned)', async () => {
    expect(await acquireRefreshLock(recorder([]).sql, 'r2', new Date())).toBe(false);
  });

  it('releases only its own row', async () => {
    const { sql, calls } = recorder();
    await releaseRefreshLock(sql, 'r1');
    expect(calls[0]!.text).toContain('DELETE FROM "public"."cms_content_refresh_lock"');
    expect(calls[0]!.text).toContain('run_id = $2::text');
    expect(calls[0]!.params).toEqual([LOCK_ID, 'r1']);
  });
});
