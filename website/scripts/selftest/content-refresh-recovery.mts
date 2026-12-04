/**
 * Self-test section 22, parts 3 and 4 (`./content-refresh.mts`): a failed
 * verification rolls everything back, and the restore.
 */
import type { PGlite } from '@electric-sql/pglite';
import { readOnlySource, type ContentSql } from '@/lib/content-refresh/executor';
import { listBackups, runRefresh, runRestore } from '@/lib/content-refresh/engine';
import { failureMessage } from '@/lib/content-refresh/messages';
import {
  changedTables,
  count,
  ctxOf,
  hashWithout,
  settingJson,
  tableFingerprints,
  withWorld,
  type Check,
  type Shared,
} from './content-refresh-kit.mjs';
import { SECRETS, type World } from './content-refresh-fixture.mjs';

// ---------------------------------------------------------------------------
// 4. restore
// ---------------------------------------------------------------------------

export async function restoreChecks(check: Check, w: World, before: Record<string, string>) {
  const mid = await tableFingerprints(w.stg);
  const first = await runRestore(ctxOf(w));
  check('22.4 restore: the last backup is put back', first.ok, first.ok ? '' : first.code);
  if (!first.ok) return;
  const back = async (label: string) => {
    const now = await tableFingerprints(w.stg);
    const differing = changedTables(before, now).filter(
      (t) =>
        ![
          'cms_audit_log',
          'cms_content_refresh_backups',
          'cms_content_refresh_backup_blobs',
        ].includes(t),
    );
    check(
      `22.4 ${label}: every table (copied tables with their original user references, services, locations, allowlisted settings, provider links, booking add-ons, every never-touch table) is identical to the state before the refresh`,
      differing.length === 0 && changedTables(mid, now).length > 0,
      differing.join(', '),
    );
  };
  await back('after the restore');
  const d = first.data;
  check(
    '22.4 the restore reports what the refresh had created: two services and the location removed (nothing referenced them), nothing deactivated',
    [...d.servicesRemoved].sort().join() === 'jeugdfit (en),nieuw' &&
      d.servicesDeactivated.length === 0 &&
      d.locationsRemoved.join() === 'Fit aan huis' &&
      d.locationsDeactivated.length === 0,
    JSON.stringify(d),
  );
  const pagesBy = await count(w.stg, `SELECT 1 FROM cms_pages WHERE updated_by = 'u-s-admin'`);
  check(
    '22.4 original user references are back (cms_pages.updated_by)',
    pagesBy === 1,
    String(pagesBy),
  );
  const second = await runRestore(ctxOf(w));
  check(
    '22.4 a second restore from the same backup is ok',
    second.ok,
    second.ok ? '' : second.code,
  );
  await back('after the second restore');
  const audit = (
    await w.stg.query<{ action: string; summary: string; metadata: unknown }>(
      `SELECT action, summary, metadata FROM cms_audit_log WHERE action LIKE 'content.%' ORDER BY action`,
    )
  ).rows;
  const text = JSON.stringify(audit.map((r) => [r.summary, r.metadata]));
  check(
    '22.4 audit: one `content.refresh` and one `content.refresh_restore` per restore, counts and names only',
    audit.map((r) => r.action).join() ===
      'content.refresh,content.refresh_restore,content.refresh_restore' &&
      [...Object.values(SECRETS), 'example.test'].every((s) => !text.includes(s)),
    audit.map((r) => r.action).join(),
  );
  check(
    '22.4 the backup is kept (a restore writes no new backup and deletes none)',
    (await listBackups(w.target)).length === 1,
  );
  check(
    '22.4 the lock is released after the refresh and both restores',
    (await count(w.stg, `SELECT 1 FROM cms_content_refresh_lock`)) === 0,
  );
}

// ---------------------------------------------------------------------------
// 3. a failed verification rolls everything back
// ---------------------------------------------------------------------------

type Rows = Record<string, unknown>[];

export async function failedVerification({ check, tally, templates }: Shared): Promise<void> {
  await withWorld(templates, tally, 'failed verification', {}, async (w) => {
    const before = await tableFingerprints(w.stg);
    const tamper = (name: string, wrap: (inner: ContentSql) => ContentSql, expected: RegExp) =>
      verifyFails(check, w, before, name, readOnlySource(wrap(w.rawSource)), expected);

    await tamper(
      'a blob changed between the export and the apply',
      (inner) => ({
        atomic: (s, o) => inner.atomic(s, o),
        query: async (text, params) =>
          (await inner.query(text, params)).map((r) =>
            typeof r.data_b64 === 'string'
              ? { ...r, data_b64: (r.data_b64[0] === 'A' ? 'B' : 'A') + r.data_b64.slice(1) }
              : r,
          ),
      }),
      /^refresh_verify:cms_media_blobs:hash$/,
    );
    await tamper(
      'a row text changed (a page title)',
      (inner) => ({
        query: (t, p) => inner.query(t, p),
        atomic: async (s, o) =>
          (await inner.atomic(s, o)).map((rows: Rows) =>
            rows.map((r) =>
              typeof r.rows === 'string' && r.rows.includes(SECRETS.pageTitle)
                ? {
                    ...r,
                    rows: r.rows.replace(SECRETS.pageTitle, `${SECRETS.pageTitle.slice(0, -1)}_`),
                  }
                : r,
            ),
          ),
      }),
      /^refresh_verify:cms_pages:hash$/,
    );
    await tamper(
      'a row went missing (the last block)',
      (inner) => ({
        query: (t, p) => inner.query(t, p),
        atomic: async (s, o) =>
          (await inner.atomic(s, o)).map((rows: Rows) =>
            rows.map((r) => {
              if (typeof r.rows !== 'string') return r;
              const parsed = JSON.parse(r.rows) as Record<string, unknown>[];
              const first = parsed[0] ?? {};
              return 'page_id' in first && 'data' in first && 'type' in first
                ? { ...r, rows: JSON.stringify(parsed.slice(0, -1)) }
                : r;
            }),
          ),
      }),
      /^refresh_verify:cms_blocks:count$/,
    );

    const ok = await runRefresh(ctxOf(w), { linkNewServices: true });
    check(
      '22.3 the same staging then refreshes fine (the lock was released, nothing was left behind by the failures)',
      ok.ok,
      ok.ok ? '' : ok.code,
    );
  });
}

async function verifyFails(
  check: Check,
  w: World,
  before: Record<string, string>,
  name: string,
  source: ContentSql,
  expected: RegExp,
): Promise<void> {
  const result = await runRefresh(ctxOf(w, source), { linkNewServices: true });
  const after = await tableFingerprints(w.stg);
  const shown = JSON.stringify(result);
  const message = result.ok ? '' : failureMessage(result.code, 'refresh');
  check(
    `22.3 ${name}: refused with verify_failed and a fixed code; the result carries no content, the message is the fixed Dutch sentence`,
    !result.ok &&
      result.code === 'verify_failed' &&
      expected.test(result.detail ?? '') &&
      Object.keys(result).sort().join() === 'code,detail,ok' &&
      Object.values(SECRETS).every((s) => !shown.includes(s) && !message.includes(s)) &&
      message.includes('teruggedraaid'),
    shown,
  );
  check(
    `22.3 ${name}: every table on staging is byte-identical to before (copied, never-touch, backups, audit, lock), no backup row, no audit row, the lock is released`,
    changedTables(before, after).length === 0 &&
      (await count(w.stg, `SELECT 1 FROM cms_content_refresh_backups`)) === 0 &&
      (await count(w.stg, `SELECT 1 FROM cms_content_refresh_backup_blobs`)) === 0 &&
      (await count(w.stg, `SELECT 1 FROM cms_audit_log WHERE action LIKE 'content.%'`)) === 0 &&
      (await count(w.stg, `SELECT 1 FROM cms_content_refresh_lock`)) === 0,
    changedTables(before, after).join(', '),
  );
}

// ---------------------------------------------------------------------------
// 4 (variant): a booking on a service the refresh created
// ---------------------------------------------------------------------------

export async function restoreWithBooking({ check, tally, templates }: Shared): Promise<void> {
  const tweak = {
    stg: async (db: PGlite) => {
      await db.query(
        `UPDATE cms_site_settings SET value = '{"allowIndexing": false}'::jsonb WHERE key = 'seo'`,
      );
    },
  };
  await withWorld(templates, tally, 'restore with a booking', tweak, async (w) => {
    const before = await tableFingerprints(w.stg);
    const refreshed = await runRefresh(ctxOf(w), { linkNewServices: true });
    check(
      '22.4 booking variant: the refresh succeeds (seo.allowIndexing false on staging, true on production)',
      refreshed.ok &&
        (await settingJson(w.stg, 'seo')) !== null &&
        ((await settingJson(w.stg, 'seo')) as { allowIndexing: unknown }).allowIndexing === false,
      refreshed.ok ? '' : refreshed.code,
    );
    // a customer books the service the refresh created (fake data)
    await w.stg.query(
      `INSERT INTO cms_bookings (id, service_id, provider_id, starts_at, ends_at, customer_name, customer_email)
       VALUES ('bk-late', 'svc-p3', 'pr-s1', '2026-12-20T09:00:00Z', '2026-12-20T10:00:00Z', 'Fake Klant', 'laat@example.test')`,
    );
    const bookings = await hashWithout(w.stg, 'cms_bookings', 'nothing');
    const restored = await runRestore(ctxOf(w));
    check('22.4 booking variant: restore is ok', restored.ok, restored.ok ? '' : restored.code);
    if (!restored.ok) return;
    const d = restored.data;
    const active = (
      await w.stg.query<{ is_active: boolean }>(
        `SELECT is_active FROM cms_services WHERE id = 'svc-p3'`,
      )
    ).rows[0]?.is_active;
    check(
      '22.4 booking variant: the created service with a booking is deactivated, not removed, and reported; the unreferenced one is removed; the booking is untouched',
      d.servicesDeactivated.join() === 'nieuw' &&
        d.servicesRemoved.join() === 'jeugdfit (en)' &&
        active === false &&
        (await hashWithout(w.stg, 'cms_bookings', 'nothing')) === bookings &&
        (await count(w.stg, `SELECT 1 FROM cms_bookings WHERE id = 'bk-late'`)) === 1,
      JSON.stringify(d),
    );
    const after = await tableFingerprints(w.stg);
    const differing = changedTables(before, after).filter(
      (t) =>
        ![
          'cms_audit_log',
          'cms_content_refresh_backups',
          'cms_content_refresh_backup_blobs',
          'cms_services',
          'cms_locations',
          'cms_bookings',
          'cms_provider_services',
        ].includes(t),
    );
    check(
      '22.4 booking variant: every other table is back as before the refresh',
      differing.length === 0,
      differing.join(', '),
    );
  });
}
