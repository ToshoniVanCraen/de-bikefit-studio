/**
 * Self-test section 22, parts 5, 6, 7 and 10 (`./content-refresh.mts`):
 *
 *  5. backups: four refreshes leave three, the oldest's blobs are gone, a backup
 *     holds no row of a never-copied table and no blob bytes inside its JSON;
 *  6. the lock: refused while held, expires after `LOCK_MINUTES`, a stranger
 *     cannot release it, one winner among parallel acquisitions;
 *  7. the source is never written: `readOnlySource` refuses every kind of
 *     write before it is sent (the tally of every scenario is checked by the
 *     caller);
 * 10. a plan that must refuse leaves both databases untouched.
 */
import type { PGlite } from '@electric-sql/pglite';
import { listBackups, runPreview, runRefresh, runRestore } from '@/lib/content-refresh/engine';
import { SourceWriteRefused } from '@/lib/content-refresh/executor';
import { LOCK_MINUTES, acquireRefreshLock, releaseRefreshLock } from '@/lib/content-refresh/lock';
import { COPIED_TABLES } from '@/lib/content-refresh/tables';
import {
  changedTables,
  count,
  ctxOf,
  tableFingerprints,
  withWorld,
  type Shared,
} from './content-refresh-kit.mjs';
import { SECRETS, bytes } from './content-refresh-fixture.mjs';

export async function moreChecks(shared: Shared): Promise<void> {
  await backupChecks(shared);
  await lockChecks(shared);
  await writeRefusals(shared);
  await planRefusals(shared);
}

// ---------------------------------------------------------------------------
// 5. backups
// ---------------------------------------------------------------------------

/** Searched for in every backup: the personal data and secrets of the fixture, and the media bytes. */
function forbiddenInBackups(): string[] {
  const media = [bytes(96, 1), bytes(300, 2), bytes(64, 3), bytes(10, 4)];
  return [
    SECRETS.customerEmail,
    SECRETS.customerName,
    SECRETS.reviewBody,
    SECRETS.analytics,
    SECRETS.passwordHash,
    'se-hash-',
    'at-hash-',
    'rv-hash-',
    ...media.flatMap((b) => [
      b.subarray(0, 24).toString('base64'),
      b.subarray(0, 24).toString('hex'),
    ]),
  ];
}

async function backupChecks({ check, tally, templates }: Shared): Promise<void> {
  await withWorld(templates, tally, 'four refreshes', {}, async (w) => {
    const backupIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await runRefresh(ctxOf(w), { linkNewServices: true });
      if (!r.ok) check(`22.5 refresh ${i + 1} of 4`, false, r.code);
      else backupIds.push(r.data.backupId);
    }
    const listed = await listBackups(w.target);
    const withBlobs = (
      await w.stg.query<{ backup_id: string }>(
        `SELECT DISTINCT backup_id FROM cms_content_refresh_backup_blobs`,
      )
    ).rows.map((r) => r.backup_id);
    check(
      "22.5 four refreshes leave three backups (the newest), and the oldest backup's blobs are gone with it",
      backupIds.length === 4 &&
        listed.map((b) => b.id).join() === [...backupIds].slice(1).reverse().join() &&
        withBlobs.sort().join() === backupIds.slice(1).sort().join() &&
        (await count(w.stg, `SELECT 1 FROM cms_content_refresh_backups WHERE id = $1`, [
          backupIds[0],
        ])) === 0 &&
        (await count(w.stg, `SELECT 1 FROM cms_content_refresh_backup_blobs WHERE backup_id = $1`, [
          backupIds[0],
        ])) === 0,
      `${listed.length} listed, ${withBlobs.length} with blobs`,
    );
    const newest = listed[0];
    check(
      "22.5 the backup list reports counts, media files and bytes (the second backup holds the first refresh's result: production's 2 files, 396 bytes)",
      newest !== undefined &&
        listed[2]?.media.files === 2 &&
        listed[2]?.media.bytes === 396 &&
        newest.counts.cms_pages === 3 &&
        newest.createdByEmail === 'admin-s@example.test',
      JSON.stringify(listed[2]?.media),
    );

    const rows = (
      await w.stg.query<{ content: Record<string, unknown>; text: string }>(
        `SELECT content, content::text AS text FROM cms_content_refresh_backups`,
      )
    ).rows;
    const copiedWithoutBytes = COPIED_TABLES.map((t) => t.name).filter(
      (n) => n !== 'cms_media_blobs',
    );
    const keysOk = rows.every((r) => {
      const keys = Object.keys(r.content).sort();
      return keys.join() === [...copiedWithoutBytes, 'meta'].sort().join();
    });
    const metaOk = rows.every(
      (r) =>
        Object.keys(r.content.meta as object)
          .sort()
          .join() === 'bookingAddonOfferings,createdLocations,createdServices,links',
    );
    const found = forbiddenInBackups().filter((needle) =>
      rows.some((r) => r.text.includes(needle)),
    );
    const emails = rows.filter((r) => /(admin|prov|editor)-[ps]@example\.test/.test(r.text)).length;
    check(
      '22.5 a backup holds the copied tables and the add-on link ids and nothing else: no row of a never-copied table (users, bookings, reviews, sessions, tokens, analytics), no e-mail of a user, no blob bytes (not as base64, not as hex)',
      rows.length === 3 && keysOk && metaOk && found.length === 0 && emails === 0,
      `${found.length} forbidden strings found, ${emails} user e-mails`,
    );
    const first = rows[0]!;
    const addonMeta = JSON.stringify(
      (first.content.meta as { bookingAddonOfferings: unknown }).bookingAddonOfferings,
    );
    check(
      '22.5 the booking add-on part of a backup is ids only (add-on id and offering id)',
      /^\[(\{"id": ?"ba-s\d", ?"offeringId": ?"[a-z0-9-]+"\},?)*\]$/.test(addonMeta),
      addonMeta,
    );
    const restored = await runRestore(ctxOf(w));
    check(
      '22.5 the newest of the three kept backups can still be restored',
      restored.ok,
      restored.ok ? '' : restored.code,
    );
  });
}

// ---------------------------------------------------------------------------
// 6. lock
// ---------------------------------------------------------------------------

async function lockChecks({ check, tally, templates }: Shared): Promise<void> {
  await withWorld(templates, tally, 'lock', {}, async (w) => {
    const t0 = new Date('2026-12-03T10:00:00Z');
    const at = (ms: number) => new Date(t0.getTime() + ms);
    const rows = () => count(w.stg, `SELECT 1 FROM cms_content_refresh_lock`);

    check('22.6 the first run takes the lock', await acquireRefreshLock(w.target, 'run-a', t0));
    check(
      '22.6 a second run is refused while it is held',
      !(await acquireRefreshLock(w.target, 'run-b', at(1000))),
    );
    const before = await tableFingerprints(w.stg);
    const refresh = await runRefresh(ctxOf(w, w.source, at(2000)), { linkNewServices: true });
    const restore = await runRestore(ctxOf(w, w.source, at(2000)));
    check(
      '22.6 a refresh and a restore started while it is held end with `locked` and change nothing',
      !refresh.ok &&
        refresh.code === 'locked' &&
        !restore.ok &&
        restore.code === 'locked' &&
        changedTables(before, await tableFingerprints(w.stg)).length === 0,
      `${refresh.ok ? 'ok' : refresh.code}/${restore.ok ? 'ok' : restore.code}`,
    );
    await releaseRefreshLock(w.target, 'run-b');
    check('22.6 a different run id cannot release it', (await rows()) === 1);
    check(
      `22.6 it is still held just before ${LOCK_MINUTES} minutes have passed`,
      !(await acquireRefreshLock(w.target, 'run-c', at(LOCK_MINUTES * 60_000 - 1000))),
    );
    check(
      `22.6 it expires after ${LOCK_MINUTES} minutes (a crashed run never blocks staging for good)`,
      await acquireRefreshLock(w.target, 'run-d', at(LOCK_MINUTES * 60_000 + 1000)),
    );
    await releaseRefreshLock(w.target, 'run-d');
    check('22.6 the holder releases it', (await rows()) === 0);
    const wins = await Promise.all(
      Array.from({ length: 8 }, (_, i) => acquireRefreshLock(w.target, `race-${i}`, new Date())),
    );
    check(
      '22.6 of eight acquisitions started together exactly one wins',
      wins.filter(Boolean).length === 1 && (await rows()) === 1,
    );
    await w.stg.query(`DELETE FROM cms_content_refresh_lock`);
    const done = await runRefresh(ctxOf(w), { linkNewServices: true });
    check('22.6 a refresh releases the lock when it is done', done.ok && (await rows()) === 0);
  });
}

// ---------------------------------------------------------------------------
// 7. the source is never written
// ---------------------------------------------------------------------------

const WRITES: [string, string][] = [
  ['INSERT', `INSERT INTO cms_redirects (id, from_path, to_path) VALUES ('x', '/a', '/b')`],
  ['UPDATE', `UPDATE cms_pages SET title = 'x'`],
  ['DELETE', `DELETE FROM cms_pages`],
  ['DDL (CREATE)', `CREATE TABLE selftest_x (a int)`],
  ['DDL (DROP)', `DROP TABLE cms_pages`],
  ['DDL (TRUNCATE)', `TRUNCATE cms_pages`],
  ['multi-statement', `SELECT 1; DROP TABLE cms_pages`],
  ['writing CTE', `WITH x AS (DELETE FROM cms_pages RETURNING id) SELECT * FROM x`],
  ['SELECT … FOR UPDATE', `SELECT * FROM cms_pages FOR UPDATE`],
  ['SELECT … FOR SHARE', `SELECT * FROM cms_pages FOR SHARE`],
];

async function writeRefusals({ check, tally, templates }: Shared): Promise<void> {
  await withWorld(templates, tally, 'write refusals', {}, async (w) => {
    const sent = () => w.log.length;
    const start = sent();
    const outcomes: string[] = [];
    for (const [kind, text] of WRITES) {
      for (const how of ['query', 'atomic', 'snapshot'] as const) {
        const fresh = w.log.length;
        let refused = false;
        try {
          if (how === 'query') await w.source.query(text);
          else await w.source.atomic([{ text, params: [] }], { snapshot: how === 'snapshot' });
        } catch (e) {
          refused = e instanceof SourceWriteRefused && w.log.length === fresh;
        }
        if (!refused) outcomes.push(`${kind} via ${how}`);
      }
    }
    check(
      `22.7 readOnlySource refuses before sending: ${WRITES.map(([k]) => k).join(', ')} (each through query, atomic and the read-only snapshot)`,
      outcomes.length === 0 && sent() === start,
      outcomes.join('; ') || `${WRITES.length * 3} attempts, nothing sent`,
    );
    const logged = sent();
    const ok = await w.source.query(`SELECT count(*)::int AS n FROM content_export.cms_pages`);
    check(
      '22.7 a plain SELECT goes through (and is the one statement sent)',
      Number(ok[0]?.n) === 3 && sent() === logged + 1,
    );
    const leftovers = await count(
      w.prod,
      `SELECT 1 FROM information_schema.tables WHERE table_name = 'selftest_x'`,
    );
    check(
      '22.7 no table was created on production by any of them',
      leftovers === 0,
      String(leftovers),
    );

    // SELECT … INTO starts with SELECT but creates a table: it must be refused up front as well.
    const into = `SELECT * INTO selftest_copy FROM cms_pages`;
    const passed: string[] = [];
    for (const how of ['query', 'atomic', 'snapshot'] as const) {
      const fresh = w.log.length;
      try {
        if (how === 'query') await w.source.query(into);
        else await w.source.atomic([{ text: into, params: [] }], { snapshot: how === 'snapshot' });
        passed.push(how);
      } catch (e) {
        if (!(e instanceof SourceWriteRefused) || w.log.length !== fresh) {
          passed.push(`${how} (not refused up front)`);
        }
      }
    }
    const created = await count(
      w.prod,
      `SELECT 1 FROM information_schema.tables WHERE table_name = 'selftest_copy'`,
    );
    check(
      '22.7 readOnlySource refuses SELECT … INTO before sending (it creates a table)',
      passed.length === 0 && created === 0,
      `passed through: ${passed.join(', ') || 'none'}; table created on production: ${created}`,
    );
    await w.prod.exec(`DROP TABLE IF EXISTS selftest_copy`);
  });
}

// ---------------------------------------------------------------------------
// 10. plan refusals
// ---------------------------------------------------------------------------

type Case = {
  name: string;
  code: string;
  prod?: (db: PGlite) => Promise<void>;
  stg?: (db: PGlite) => Promise<void>;
};

const replica = async (db: PGlite, sqlText: string) => {
  await db.exec(`SET session_replication_role = replica`);
  try {
    await db.query(sqlText);
  } finally {
    await db.exec(`SET session_replication_role = DEFAULT`);
  }
};

const CASES: Case[] = [
  {
    name: 'an empty production export (no page)',
    code: 'plan_source_empty',
    prod: async (db) =>
      void (await db.exec(`TRUNCATE cms_pages, cms_blocks, cms_offerings CASCADE`)),
  },
  {
    name: 'a production service whose id is used by another staging service',
    code: 'plan_id_collision_service',
    stg: async (db) =>
      void (await db.query(
        `INSERT INTO cms_services (id, locale, slug, name, duration_minutes) VALUES ('svc-p3', 'nl', 'heel-iets-anders', 'X', 10)`,
      )),
  },
  {
    name: 'a production location whose id is used by another staging location',
    code: 'plan_id_collision_location',
    stg: async (db) =>
      void (await db.query(
        `INSERT INTO cms_locations (id, name, kind) VALUES ('loc-p2', 'Heel iets anders', 'studio')`,
      )),
  },
  {
    name: 'two staging locations with the same name',
    code: 'plan_duplicate_location_target',
    stg: async (db) =>
      void (await db.query(
        `INSERT INTO cms_locations (id, name, kind) VALUES ('loc-dubbel', 'Kantoor', 'studio')`,
      )),
  },
  {
    name: 'a production `seo` setting that is not a JSON object',
    code: 'plan_seo_not_object',
    prod: async (db) =>
      void (await db.query(
        `UPDATE cms_site_settings SET value = '"een tekst"'::jsonb WHERE key = 'seo'`,
      )),
  },
  {
    name: 'a production variant that points at a service not in the export',
    code: 'plan_variant_service_missing',
    prod: (db) =>
      replica(
        db,
        `UPDATE cms_offering_variants SET service_id = 'svc-bestaat-niet' WHERE offering_id = 'of-p3'`,
      ),
  },
  {
    name: 'a production service that points at a location not in the export',
    code: 'plan_location_ref_missing',
    prod: (db) =>
      replica(db, `UPDATE cms_services SET location_id = 'loc-bestaat-niet' WHERE id = 'svc-p3'`),
  },
];

async function planRefusals({ check, tally, templates }: Shared): Promise<void> {
  for (const c of CASES) {
    await withWorld(
      templates,
      tally,
      `refusal: ${c.code}`,
      { prod: c.prod, stg: c.stg },
      async (w) => {
        const before = await tableFingerprints(w.stg);
        const preview = await runPreview(w);
        const result = await runRefresh(ctxOf(w), { linkNewServices: true });
        const after = await tableFingerprints(w.stg);
        check(
          `22.10 ${c.name}: the dry run and the refresh both refuse with ${c.code}; every table on staging is byte-identical (no backup, no audit row, lock released)`,
          !preview.ok &&
            preview.code === c.code &&
            !result.ok &&
            result.code === c.code &&
            result.detail === undefined &&
            changedTables(before, after).length === 0 &&
            (await count(w.stg, `SELECT 1 FROM cms_content_refresh_lock`)) === 0 &&
            (await count(w.stg, `SELECT 1 FROM cms_content_refresh_backups`)) === 0,
          `${preview.ok ? 'preview ok' : preview.code} / ${result.ok ? 'refresh ok' : result.code}`,
        );
      },
    );
  }
}
