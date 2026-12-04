/**
 * Self-test section 22, parts 8 and 9 (`./content-refresh.mts`):
 *
 *  8. the read-only login: on the production PGlite the role
 *     `staging_content_reader` is created with NOTHING else, the grant block of
 *     `drizzle/0020_content_export_views.sql` (taken from the file, not copied
 *     here) is run, and `SET ROLE` proves what it can and cannot do;
 *  9. migrations 0019 and 0020 run a second time on both databases without an
 *     error and without changing anything (data, columns, constraints, views,
 *     function, grants).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { fetchBlobs, readSource, runPreview } from '@/lib/content-refresh/engine';
import { pgliteContentSql, readOnlySource } from '@/lib/content-refresh/executor';
import { COPIED_TABLES, userRefColumns } from '@/lib/content-refresh/tables';
import {
  changedTables,
  tableFingerprints,
  withWorld,
  type Shared,
} from './content-refresh-kit.mjs';

const ROLE = 'staging_content_reader';
const MIGRATIONS = ['0019_cms_content_refresh.sql', '0020_content_export_views.sql'];

async function statementsOf(file: string): Promise<string[]> {
  const text = await readFile(join(process.cwd(), 'drizzle', file), 'utf8');
  return text
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function message(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'allowed';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function sourceChecks(shared: Shared): Promise<void> {
  await readerRole(shared);
  await migrationsTwice(shared);
}

// ---------------------------------------------------------------------------
// 8. the read-only login
// ---------------------------------------------------------------------------

async function readerRole({ check, tally, templates }: Shared): Promise<void> {
  await withWorld(templates, tally, 'reader role', {}, async (w) => {
    const db = w.prod;
    const grant = (await statementsOf(MIGRATIONS[1]!)).find(
      (s) => s.startsWith('DO $$') && s.includes(ROLE),
    );
    check('22.8 the grant block is found in 0020_content_export_views.sql', grant !== undefined);
    if (!grant) return;

    await db.exec(`CREATE ROLE ${ROLE}`);
    try {
      await db.exec(`SET ROLE ${ROLE}`);
      const bare = await message(() => db.query(`SELECT 1 FROM content_export.cms_pages`));
      await db.exec(`RESET ROLE`);
      check(
        '22.8 control: the new role, with nothing else granted, reads no view yet',
        /permission denied/i.test(bare),
        bare.slice(0, 80),
      );

      await db.exec(grant);
      await db.exec(`SET ROLE ${ROLE}`);

      const views = (
        await db.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.views WHERE table_schema = 'content_export' ORDER BY 1`,
        )
      ).rows.map((r) => r.table_name);
      const denied: string[] = [];
      for (const view of views) {
        const outcome = await message(() =>
          db.query(`SELECT * FROM content_export."${view}" LIMIT 1`),
        );
        if (outcome !== 'allowed') denied.push(`${view}: ${outcome}`);
      }
      check(
        '22.8 as that role, SELECT from every content_export view works (one view per copied table)',
        views.join() ===
          COPIED_TABLES.map((t) => t.name)
            .sort()
            .join() && denied.length === 0,
        denied.join('; ') || `${views.length} views`,
      );

      const source = readOnlySource(pgliteContentSql(db));
      const snapshot = await readSource(source, true).then(
        (s) => s,
        () => null,
      );
      const blobs = snapshot ? await fetchBlobs(source, snapshot.blobs).catch(() => null) : null;
      const preview = await runPreview({ target: w.target, source });
      check(
        "22.8 as that role, the engine's whole source read works (snapshot of every table, the media bytes, the dry run)",
        snapshot !== null &&
          Object.keys(snapshot.rows).length === 11 &&
          blobs?.length === 2 &&
          preview.ok,
        preview.ok ? '' : preview.code,
      );

      const forbidden = [
        'cms_users',
        'cms_bookings',
        'cms_integration_settings',
        'cms_reviews',
        'cms_pages',
        'cms_site_settings',
        'cms_audit_log',
        'cms_api_tokens',
        'cms_sessions',
      ];
      const notDenied: string[] = [];
      for (const table of forbidden) {
        const outcome = await message(() => db.query(`SELECT * FROM public."${table}" LIMIT 1`));
        if (!/permission denied/i.test(outcome))
          notDenied.push(`${table}: ${outcome.slice(0, 60)}`);
      }
      check(
        `22.8 as that role, SELECT from public.${forbidden.join(', ')} fails with a permission error`,
        notDenied.length === 0,
        notDenied.join('; ') || `${forbidden.length} refused`,
      );

      const writes = [
        `INSERT INTO content_export.cms_redirects (id, from_path, to_path) VALUES ('x', '/a', '/b')`,
        `UPDATE content_export.cms_pages SET title = 'x'`,
        `DELETE FROM content_export.cms_pages`,
        `CREATE TABLE public.selftest_probe (a int)`,
        `CREATE TABLE content_export.selftest_probe (a int)`,
      ];
      const allowed: string[] = [];
      for (const text of writes) {
        const outcome = await message(() => db.query(text));
        if (!/permission denied/i.test(outcome))
          allowed.push(`${text.slice(0, 30)}: ${outcome.slice(0, 50)}`);
      }
      check(
        '22.8 as that role, no write is possible: insert, update and delete on a view, create a table in public or in content_export, all permission errors',
        allowed.length === 0,
        allowed.join('; '),
      );

      const keys = (
        await db.query<{ key: string }>(
          `SELECT DISTINCT key FROM content_export.cms_site_settings ORDER BY 1`,
        )
      ).rows.map((r) => r.key);
      check(
        '22.8 the settings view shows only allowlisted keys and never `analytics` or the production-only `mystery`',
        keys.join() === 'contact,seo,site',
        keys.join(),
      );
    } finally {
      await db.exec(`RESET ROLE`);
    }

    const userColumns = (
      await db.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = 'content_export'
           AND (column_name IN ('created_by', 'updated_by', 'decided_by', 'user_id') OR column_name LIKE '%\\_by' OR column_name LIKE '%user%')`,
      )
    ).rows;
    const exported = new Map<string, string[]>();
    for (const row of (
      await db.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'content_export'`,
      )
    ).rows) {
      exported.set(row.table_name, [...(exported.get(row.table_name) ?? []), row.column_name]);
    }
    const stillThere = COPIED_TABLES.flatMap((spec) =>
      userRefColumns(spec)
        .filter((col) => exported.get(spec.name)?.includes(col.name))
        .map((col) => `${spec.name}.${col.name}`),
    );
    check(
      '22.8 no view has a user-reference column (created_by, updated_by, anything named like a user), checked against the table list',
      userColumns.length === 0 && stillThere.length === 0,
      [...userColumns.map((c) => `${c.table_name}.${c.column_name}`), ...stillThere].join(', '),
    );
    const current = (await db.query<{ r: string }>(`SELECT current_user AS r`)).rows[0]!.r;
    check('22.8 RESET ROLE: the session is back to its own login', current !== ROLE, current);
  });
}

// ---------------------------------------------------------------------------
// 9. migrations twice
// ---------------------------------------------------------------------------

/** Everything the two migrations create, as one digest: columns, constraints, indexes, views, the function, grants. */
async function catalogDigest(db: PGlite): Promise<string> {
  const r = await db.query<{ h: string; n: number }>(`
    SELECT md5(string_agg(x, '|' ORDER BY x)) AS h, count(*)::int AS n FROM (
      SELECT 'view:' || viewname || ':' || definition FROM pg_views WHERE schemaname = 'content_export'
      UNION ALL SELECT 'col:' || table_schema || '.' || table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '')
        FROM information_schema.columns WHERE table_schema IN ('public', 'content_export')
      UNION ALL SELECT 'idx:' || indexdef FROM pg_indexes WHERE schemaname IN ('public', 'content_export')
      UNION ALL SELECT 'con:' || conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid)
        FROM pg_constraint WHERE connamespace = 'public'::regnamespace
      UNION ALL SELECT 'fn:' || proname || ':' || prosrc FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      UNION ALL SELECT 'acl:' || c.relname || ':' || coalesce(c.relacl::text, '') || ':' || coalesce(c.reloptions::text, '') FROM pg_class c WHERE c.relnamespace = 'content_export'::regnamespace
      UNION ALL SELECT 'schema-acl:' || coalesce(nspacl::text, '') FROM pg_namespace WHERE nspname = 'content_export'
    ) q(x)`);
  return `${r.rows[0]!.n}:${r.rows[0]!.h}`;
}

async function migrationsTwice({ check, tally, templates }: Shared): Promise<void> {
  const statements = (await Promise.all(MIGRATIONS.map(statementsOf))).flat();
  await withWorld(templates, tally, 'migrations twice', {}, async (w) => {
    // production also has the login and its grants (re-run of the whole 0020 must give them back)
    await w.prod.exec(`CREATE ROLE ${ROLE}`);
    await w.prod.exec((await statementsOf(MIGRATIONS[1]!)).find((s) => s.startsWith('DO $$'))!);
    for (const [name, db] of [
      ['production', w.prod],
      ['staging', w.stg],
    ] as const) {
      const data = await tableFingerprints(db);
      const catalog = await catalogDigest(db);
      const errors: string[] = [];
      for (let round = 1; round <= 2; round += 1) {
        for (const text of statements) {
          const outcome = await message(() => db.exec(text));
          if (outcome !== 'allowed') errors.push(`round ${round}: ${outcome.slice(0, 80)}`);
        }
      }
      const views = (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.views WHERE table_schema = 'content_export'`,
        )
      ).rows[0]!.n;
      check(
        `22.9 migrations 0019 and 0020 run twice more on ${name}: no error (${statements.length} statements each time), nothing changed (rows of every table, columns, constraints, indexes, the 12 views' definitions, the assert function, the grants)`,
        errors.length === 0 &&
          views === 12 &&
          changedTables(data, await tableFingerprints(db)).length === 0 &&
          catalog === (await catalogDigest(db)),
        errors.slice(0, 2).join('; '),
      );
    }
    const settingsBarrier = (
      await w.prod.query<{ options: string[] | null }>(
        `SELECT reloptions AS options FROM pg_class WHERE relname = 'cms_site_settings' AND relnamespace = 'content_export'::regnamespace`,
      )
    ).rows[0]?.options;
    check(
      '22.9 settings view retains its security barrier',
      settingsBarrier?.includes('security_barrier=true') === true,
      JSON.stringify(settingsBarrier),
    );
    const granted = (
      await w.prod.query<{ acl: string }>(
        `SELECT relacl::text AS acl FROM pg_class WHERE relname = 'cms_pages' AND relnamespace = 'content_export'::regnamespace`,
      )
    ).rows[0]?.acl;
    check(
      '22.9 after the re-run the reader role still has SELECT on the view (the grant block is part of the file)',
      granted?.includes(`${ROLE}=r/`) === true,
      granted,
    );
  });
}
