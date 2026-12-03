/**
 * Self-test section 22: "Refresh staging from production"
 * (`src/lib/content-refresh`, `docs/staging-content-refresh.md`). The REAL
 * engine runs between two throwaway PGlite databases that stand for production
 * (read only, through the `content_export` views) and for staging; see
 * `./content-refresh-fixture.mts` for how they are built and why they are not
 * the self-test's own database.
 *
 *  1. a full refresh: staging's copied tables equal production's (the engine's
 *     own hash AND an independent row-by-row comparison), blobs byte for byte,
 *     services and locations matched or created, settings;
 *  2. the tables the refresh must never touch are identical before and after,
 *     except the documented three; the audit row holds counts and names only;
 *  3. a failed verification (a blob, a row text, a row count that changed
 *     between the export and the apply) rolls everything back;
 *  4. restore: the pre-refresh state comes back, a second restore is still
 *     correct, a booking on a created service deactivates it instead.
 *
 * Parts 5 to 7 and 10 (backups, lock, the source is never written, refusals):
 * `./content-refresh-more.mts`; 8 and 9 (the read-only login, the migrations
 * twice): `./content-refresh-source.mts`; 11 and 12 (the guard, agent tokens):
 * `./content-refresh-guard.mts`.
 */
import type { PGlite } from '@electric-sql/pglite';
import { runPreview, runRefresh } from '@/lib/content-refresh/engine';
import {
  COPIED_TABLES,
  NEVER_TOUCH_TABLES,
  REFRESH_OWN_TABLES,
  userRefColumns,
} from '@/lib/content-refresh/tables';
import {
  changedTables,
  ctxOf,
  compareContent,
  count,
  engineStats,
  hashWithout,
  ids,
  settingJson,
  newTally,
  tableFingerprints,
  withWorld,
  type Check,
  type Shared,
} from './content-refresh-kit.mjs';
import {
  SECRETS,
  buildTemplates,
  bytes,
  openDump,
  type World,
} from './content-refresh-fixture.mjs';
import {
  failedVerification,
  restoreChecks,
  restoreWithBooking,
} from './content-refresh-recovery.mjs';
import type { McpSectionContext } from './mcp-kit.mjs';

/** The three never-touch tables the refresh may change, each in a documented way. */
const DOCUMENTED = new Set(['cms_audit_log', 'cms_provider_services', 'cms_booking_addons']);
const ALLOWED_TO_CHANGE = new Set([
  ...COPIED_TABLES.map((t) => t.name),
  ...REFRESH_OWN_TABLES,
  ...DOCUMENTED,
]);

export async function contentRefreshSection(ctx: McpSectionContext): Promise<void> {
  const { check, section } = ctx;
  section('22. refresh staging from production: two throwaway databases, the real engine');
  const started = Date.now();
  const tally = newTally();
  await engineChecks(check, tally);
  const { guardChecks } = await import('./content-refresh-guard.mjs');
  await guardChecks(ctx);

  check(
    `22.7 production was not changed by any of the ${tally.scenarios} scenarios (own hash of every table, before and after)`,
    tally.scenarios >= 10 && tally.violations.length === 0,
    tally.violations.join('; ') || `${tally.statements} statements sent to the source`,
  );
  check(
    '22.7 every statement the engine sent to production was a plain SELECT',
    tally.statements > 50 && tally.nonSelect.length === 0,
    tally.nonSelect.slice(0, 2).join(' | '),
  );
  console.log(`  (section 22 took ${((Date.now() - started) / 1000).toFixed(1)} s)`);
}

/** Parts 1 to 10: everything that needs only the two throwaway databases (no request stubs). */
export async function engineChecks(check: Check, tally: Shared['tally']): Promise<void> {
  const templates = await buildTemplates();
  const pristine = await openDump(templates.stg);
  const shared: Shared = { check, tally, templates, pristine };
  try {
    await fullRefresh(shared);
    await withoutLinks(shared);
    await failedVerification(shared);
    await restoreWithBooking(shared);

    const { moreChecks } = await import('./content-refresh-more.mjs');
    await moreChecks(shared);
    const { sourceChecks } = await import('./content-refresh-source.mjs');
    await sourceChecks(shared);
  } finally {
    await pristine.close();
  }
}

// ---------------------------------------------------------------------------
// 1 + 2 + 4: a full refresh, the never-touch tables, the restore
// ---------------------------------------------------------------------------

async function fullRefresh(shared: Shared): Promise<void> {
  const { check, tally, templates, pristine } = shared;
  await withWorld(templates, tally, 'full refresh', {}, async (w) => {
    const prodUserIds = await ids(w.prod, `SELECT id AS v FROM cms_users`);
    const before = await tableFingerprints(w.stg);
    const differs = await compareContent(w.prod, w.stg);
    check(
      '22.1 control: before the refresh the independent comparison reports every copied content table as different',
      [
        'cms_pages',
        'cms_blocks',
        'cms_media_blobs',
        'cms_offerings',
        'cms_services',
        'cms_locations',
      ].every((t) => differs.some((line) => line.startsWith(`${t}:`) || line.startsWith('blobs:'))),
      `${differs.length} differences`,
    );

    // the dry run reads only: no row, no lock, no backup
    const preview = await runPreview(w);
    check(
      '22.1 the dry run names what will happen and writes nothing',
      preview.ok &&
        preview.data.services.created.join() === 'jeugdfit (en),nieuw' &&
        preview.data.services.updated.join() === 'bikefit-volwassene,jeugdfit' &&
        preview.data.services.stagingOnly.join() === 'oud' &&
        preview.data.locations.created.join() === 'Fit aan huis' &&
        preview.data.locations.stagingOnly.join() === 'Kantoor' &&
        preview.data.settings.kept.includes('nl:analytics') &&
        changedTables(before, await tableFingerprints(w.stg)).length === 0,
      preview.ok ? '' : preview.code,
    );

    const result = await runRefresh(ctxOf(w), { linkNewServices: true });
    check(
      '22.1 the refresh succeeds',
      result.ok,
      result.ok ? '' : `${result.code} ${result.detail ?? ''}`,
    );
    if (!result.ok) return;
    const summary = result.data;
    const after = await tableFingerprints(w.stg);

    // --- 1. the copied tables equal production's
    const stats = await engineStats(w.prod, w.stg);
    const unequal = stats.filter((s) => s.prod !== s.stg).map((s) => s.table);
    check(
      "22.1 the engine's own count and hash: all 12 copied tables equal production's export",
      stats.length === 12 && unequal.length === 0 && stats.every((s) => !s.prod.startsWith('0:')),
      unequal.join(', ') || stats.map((s) => `${s.table}=${s.prod.split(':')[0]}`).join(' '),
    );
    const problems = await compareContent(w.prod, w.stg);
    check(
      '22.1 independent row-by-row comparison (every column as text, references by natural key, bytes as hex): staging equals production',
      problems.length === 0,
      problems.join('; '),
    );
    const blobRows = (
      await w.stg.query<{ media_id: string; data: Uint8Array }>(
        `SELECT media_id, data FROM cms_media_blobs ORDER BY media_id`,
      )
    ).rows;
    check(
      '22.1 the media bytes are the production bytes (compared with the bytes the fixture generated, not with a database)',
      blobRows.length === 2 &&
        Buffer.from(blobRows[0]!.data).equals(bytes(96, 1)) &&
        Buffer.from(blobRows[1]!.data).equals(bytes(300, 2)) &&
        summary.media.files === 2 &&
        summary.media.bytes === 396,
      blobRows.map((b) => `${b.media_id}:${b.data.length}`).join(' '),
    );
    const services = (
      await w.stg.query<{
        id: string;
        slug: string;
        locale: string;
        name: string;
        location_id: string | null;
        created_by: string | null;
      }>(`SELECT id, slug, locale, name, location_id, created_by FROM cms_services ORDER BY id`)
    ).rows;
    const svc = (id: string) => services.find((s) => s.id === id);
    check(
      "22.1 services: a slug+locale match keeps its staging id, a new one takes production's id (also when only the locale differs), a staging-only one stays",
      services.map((s) => s.id).join() === 'svc-p3,svc-p4,svc-s1,svc-s2,svc-s9' &&
        svc('svc-s1')?.name === 'Bikefit volwassene' &&
        svc('svc-p3')?.slug === 'nieuw' &&
        svc('svc-p4')?.locale === 'en' &&
        svc('svc-s9')?.name === 'Oude dienst',
      services.map((s) => s.id).join(),
    );
    const locations = (
      await w.stg.query<{ id: string; name: string; city: string }>(
        `SELECT id, name, city FROM cms_locations ORDER BY id`,
      )
    ).rows;
    check(
      "22.1 locations: matched by name (keeps loc-s1, takes production's city), a new one takes production's id, a staging-only one stays",
      locations.map((l) => l.id).join() === 'loc-p2,loc-s1,loc-s9' &&
        locations.find((l) => l.id === 'loc-s1')?.city === 'Gent',
      locations.map((l) => `${l.id}:${l.city}`).join(),
    );
    const variants = (
      await w.stg.query<{ k: string }>(
        `SELECT offering_id || '/' || audience || '>' || coalesce(service_id, '-') AS k FROM cms_offering_variants ORDER BY 1`,
      )
    ).rows.map((r) => r.k);
    check(
      '22.1 references are remapped: service.location_id and variant.service_id point at the staging ids of what they meant',
      svc('svc-s1')?.location_id === 'loc-s1' &&
        svc('svc-p3')?.location_id === 'loc-p2' &&
        variants.join() === 'of-p3/youth>svc-p3,of-shared/adult>svc-s1,of-shared/youth>svc-s2',
      variants.join(),
    );
    const seo = (await settingJson(w.stg, 'seo')) as Record<string, unknown>;
    check(
      "22.1 settings: seo.allowIndexing is false (production true, staging true); production's seo replaces staging's whole value; `site` and the new `contact` arrive; `mystery` does not",
      seo.allowIndexing === false &&
        seo.title === 'T' &&
        !('alleenStaging' in seo) &&
        ((await settingJson(w.stg, 'site')) as { name?: string }).name === 'Productie' &&
        (await count(w.stg, `SELECT 1 FROM cms_site_settings WHERE key = 'contact'`)) === 1 &&
        (await count(w.stg, `SELECT 1 FROM cms_site_settings WHERE key = 'mystery'`)) === 0,
      JSON.stringify(seo),
    );
    const keep = await tableFingerprints(w.stg, ['cms_site_settings'], {
      cms_site_settings: `key IN ('analytics', 'stagingonly', 'rules')`,
    });
    const keepBefore = await tableFingerprints(pristine, ['cms_site_settings'], {
      cms_site_settings: `key IN ('analytics', 'stagingonly', 'rules')`,
    });
    check(
      '22.1 `analytics` (different on both sides), the staging-only key and the staging-only `rules` are untouched, nothing was deleted from the settings',
      keep.cms_site_settings === keepBefore.cms_site_settings &&
        keep.cms_site_settings?.startsWith('3:') === true,
      keep.cms_site_settings,
    );
    let leaked = 0;
    for (const spec of COPIED_TABLES) {
      for (const col of userRefColumns(spec)) {
        leaked += await count(
          w.stg,
          `SELECT 1 FROM "${spec.name}" WHERE "${col.name}" = ANY($1::text[])`,
          [prodUserIds],
        );
      }
    }
    check(
      '22.1 no user-reference column of a copied table holds a production user id; rows created from production have none (null), matched services keep their staging creator',
      leaked === 0 &&
        svc('svc-p3')?.created_by === null &&
        svc('svc-s1')?.created_by === 'u-s-admin',
      `${leaked} leaked`,
    );

    // --- 2. never touch
    never22(check, 'with links', before, after);
    await neverDetails(shared, w, summary.providerLinksAdded, true);
    await restoreChecks(check, w, before);
  });
}

/** The never-touch tables, by table, before and after (full row content). */
function never22(
  check: Check,
  label: string,
  before: Record<string, string>,
  after: Record<string, string>,
) {
  const never = [...NEVER_TOUCH_TABLES];
  const identical = never.filter(
    (t) => !DOCUMENTED.has(t) && before[t] !== undefined && before[t] === after[t],
  );
  const unexpected = changedTables(before, after).filter((t) => !ALLOWED_TO_CHANGE.has(t));
  const empty = never.filter((t) => before[t] === undefined || before[t].startsWith('0:'));
  check(
    `22.2 ${label}: every table the refresh must never touch had rows in the fixture`,
    never.length === 26 && empty.length === 0,
    empty.join(', ') || `${never.length} tables`,
  );
  check(
    `22.2 ${label}: ${never.length - DOCUMENTED.size} never-touch tables are identical before and after (own hash of the full rows); nothing outside the copied tables, the refresh's own tables and the documented three changed`,
    identical.length === never.length - DOCUMENTED.size && unexpected.length === 0,
    unexpected.join(', '),
  );
}

async function neverDetails(
  { check, pristine }: Shared,
  w: World,
  links: string[],
  linked: boolean,
): Promise<void> {
  const audit = (
    await w.stg.query<{ action: string; summary: string; metadata: unknown; user_email: string }>(
      `SELECT action, summary, metadata, user_email FROM cms_audit_log WHERE action = 'content.refresh'`,
    )
  ).rows;
  const text = JSON.stringify(audit.map((r) => [r.summary, r.metadata]));
  const leaks = [...Object.values(SECRETS), 'example.test', '@'].filter((s) => text.includes(s));
  const metadata = (audit[0]?.metadata ?? {}) as {
    applied?: Record<string, number>;
    services?: { created?: string[] };
  };
  const kept = await tableFingerprints(w.stg, ['cms_audit_log'], {
    cms_audit_log: `action NOT LIKE 'content.%'`,
  });
  const keptBefore = await tableFingerprints(pristine, ['cms_audit_log']);
  check(
    '22.2 cms_audit_log: exactly one new row `content.refresh`, the old row untouched, and its summary and metadata hold counts and names only (no page title, block text, e-mail address or personal data)',
    audit.length === 1 &&
      kept.cms_audit_log === keptBefore.cms_audit_log &&
      leaks.length === 0 &&
      /^\d+ pages, \d+ media files$/.test(audit[0]!.summary) &&
      metadata.applied?.cms_pages === 3 &&
      metadata.services?.created?.join() === 'jeugdfit (en),nieuw',
    `${audit.length} rows; leaks: ${leaks.join(', ') || 'none'}`,
  );

  const rows = (
    await w.stg.query<{ p: string; s: string; l: string | null }>(
      `SELECT provider_id AS p, service_id AS s, location_id AS l FROM cms_provider_services ORDER BY 1, 2`,
    )
  ).rows;
  const oldLinks = rows.filter((r) => !['svc-p3', 'svc-p4'].includes(r.s));
  const newLinks = rows.filter((r) => ['svc-p3', 'svc-p4'].includes(r.s));
  check(
    linked
      ? '22.2 cms_provider_services (links on): only the reported insert-only links are new (the provider that offers services, for each created service, location null); the provider without services gets none; the old links are as before'
      : '22.2 cms_provider_services (links off): identical to before, no link is reported',
    linked
      ? oldLinks.length === 2 &&
          (await count(pristine, `SELECT 1 FROM cms_provider_services`)) === 2 &&
          newLinks.map((r) => `${r.p}>${r.s}:${r.l}`).join() ===
            'pr-s1>svc-p3:null,pr-s1>svc-p4:null' &&
          links.join() === 'Aanbieder s → jeugdfit (en),Aanbieder s → nieuw'
      : rows.length === 2 && newLinks.length === 0 && links.length === 0,
    rows.map((r) => `${r.p}>${r.s}`).join(),
  );

  const addons = (
    await w.stg.query<{ id: string; o: string | null }>(
      `SELECT id, offering_id AS o FROM cms_booking_addons ORDER BY id`,
    )
  ).rows;
  check(
    '22.2 cms_booking_addons: only offering_id changes (a removed offering ends the link, an offering that exists again keeps it, an empty link stays empty); every other column is identical',
    (await hashWithout(w.stg, 'cms_booking_addons', 'offering_id')) ===
      (await hashWithout(pristine, 'cms_booking_addons', 'offering_id')) &&
      addons.map((a) => `${a.id}:${a.o}`).join() === 'ba-s1:null,ba-s2:of-shared,ba-s3:null',
    addons.map((a) => `${a.id}:${a.o}`).join(),
  );
}

// ---------------------------------------------------------------------------
// 1 + 2: links off, seo without allowIndexing on production
// ---------------------------------------------------------------------------

async function withoutLinks(shared: Shared): Promise<void> {
  const { check, tally, templates } = shared;
  const tweak = {
    prod: async (db: PGlite) => {
      await db.query(
        `UPDATE cms_site_settings SET value = '{"title":"T"}'::jsonb WHERE key = 'seo'`,
      );
    },
  };
  await withWorld(templates, tally, 'links off', tweak, async (w) => {
    const before = await tableFingerprints(w.stg);
    const result = await runRefresh(ctxOf(w), { linkNewServices: false });
    check('22.1 links off: the refresh succeeds', result.ok, result.ok ? '' : result.code);
    if (!result.ok) return;
    const after = await tableFingerprints(w.stg);
    const seo = await settingJson(w.stg, 'seo');
    const problems = await compareContent(w.prod, w.stg);
    check(
      "22.1 seo: production has no allowIndexing, staging had true: staging ends with allowIndexing false added to production's value; independent comparison and engine hash still equal",
      Object.keys(seo as object)
        .sort()
        .join() === 'allowIndexing,title' &&
        (seo as { allowIndexing: unknown; title: unknown }).allowIndexing === false &&
        (seo as { title: unknown }).title === 'T' &&
        problems.length === 0 &&
        (await engineStats(w.prod, w.stg)).every((s) => s.prod === s.stg),
      `${JSON.stringify(seo)} ${problems.join('; ')}`,
    );
    never22(check, 'without links', before, after);
    await neverDetails(shared, w, result.data.providerLinksAdded, false);
  });
}
