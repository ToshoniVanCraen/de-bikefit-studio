import { describe, expect, it } from 'vitest';
import { planRefresh } from './plan';
import type { SourceSnapshot, TargetState } from './plan-types';
import { VERIFY_PREFIX, buildApplyStatements, type ApplyInput } from './sql-apply';
import { placeholdersMatch, type SqlStatement } from './sql-types';
import {
  BACKUPS_KEPT,
  COPIED_TABLES,
  NEVER_TOUCH_TABLES,
  REFRESH_OWN_TABLES,
  REPLACED_TABLES,
  SETTINGS_ALLOWLIST,
} from './tables';

/** A recognisable marker: it must reach the database as a parameter and never as SQL text. */
const MARKER = 'ZZ-CONTENT-MARKER-ZZ';

function fixture(withLinks = true): ApplyInput {
  const stats: SourceSnapshot['stats'] = {};
  const rows: Record<string, string> = {};
  for (const t of COPIED_TABLES) {
    stats[t.name] = { count: 1, hash: `hash-${t.name}` };
    if (t.name !== 'cms_media_blobs') rows[t.name] = JSON.stringify([{ id: 'x', title: MARKER }]);
  }
  const source: SourceSnapshot = {
    stats,
    rows,
    services: [
      { id: 'p1', locale: 'nl', slug: 'fit', locationId: 'l1' },
      { id: 'p2', locale: 'nl', slug: 'nieuw', locationId: null },
    ],
    locations: [{ id: 'l1', name: 'Studio' }],
    variants: [{ offeringId: 'o1', audience: 'adult', serviceId: 'p1' }],
    settings: [{ locale: 'nl', key: 'seo', vtype: 'object', vhash: 'v' }],
    blobs: [{ mediaId: 'm1', bytes: 3 }],
  };
  const target: TargetState = {
    counts: {},
    services: [{ id: 's1', locale: 'nl', slug: 'fit' }],
    locations: [{ id: 'ls1', name: 'Studio' }],
    providers: withLinks ? [{ id: 'pr1', displayName: 'Anna', offered: 1 }] : [],
    settings: [],
  };
  const planned = planRefresh(source, target, { linkNewServices: true });
  if (!planned.ok) throw new Error('fixture refused');
  return {
    plan: planned.plan,
    source,
    blobs: [{ mediaId: 'm1', dataB64: 'AQID', createdAt: '2026-01-01T00:00:00.000000+00:00' }],
    backupId: 'backup-1',
    auditId: 'audit-1',
    actor: { id: 'u1', email: 'admin@example.test' },
  };
}

const statements = buildApplyStatements(fixture());

/** `INSERT INTO "public"."x"`, `UPDATE "public"."x"`, `DELETE FROM "public"."x"` → [verb, table]. */
function writeTarget(s: SqlStatement): [string, string] | null {
  const m = /^(INSERT INTO|UPDATE|DELETE FROM) "public"\."(\w+)"/.exec(s.text);
  return m ? [m[1]!, m[2]!] : null;
}

describe('the apply batch', () => {
  it('binds every value: parameters are primitives, placeholders and parameters match exactly', () => {
    for (const s of statements) {
      expect(placeholdersMatch(s), s.text.slice(0, 120)).toBe(true);
      for (const p of s.params) {
        expect(['string', 'number', 'boolean'].includes(typeof p) || p === null).toBe(true);
      }
    }
  });

  it('never puts content into SQL text', () => {
    for (const s of statements) expect(s.text).not.toContain(MARKER);
    expect(
      statements.some((s) => s.params.some((p) => typeof p === 'string' && p.includes(MARKER))),
    ).toBe(true);
    for (const s of statements) {
      expect(s.text).not.toContain('admin@example.test');
      expect(s.text).not.toContain('backup-1');
    }
  });

  it('writes only the copied tables, the refresh own tables, the audit log, insert-only links and the booking add-on re-link', () => {
    const allowed = new Set([
      ...COPIED_TABLES.map((t) => t.name),
      ...REFRESH_OWN_TABLES,
      'cms_audit_log',
      'cms_provider_services',
      'cms_booking_addons',
    ]);
    for (const s of statements) {
      const target = writeTarget(s);
      if (target) expect(allowed.has(target[1]), `${target[0]} ${target[1]}`).toBe(true);
    }
    const written = new Set(
      statements
        .map(writeTarget)
        .filter((t): t is [string, string] => t !== null)
        .map((t) => t[1]),
    );
    const neverTouched = NEVER_TOUCH_TABLES.filter((t) => written.has(t));
    expect(neverTouched.sort()).toEqual([
      'cms_audit_log',
      'cms_booking_addons',
      'cms_provider_services',
    ]);
  });

  it('only inserts into the audit log and the provider links, and only fills a null booking add-on link', () => {
    const audit = statements.filter((s) => writeTarget(s)?.[1] === 'cms_audit_log');
    expect(audit).toHaveLength(1);
    expect(writeTarget(audit[0]!)![0]).toBe('INSERT INTO');
    const links = statements.filter((s) => writeTarget(s)?.[1] === 'cms_provider_services');
    expect(links).toHaveLength(1);
    expect(links[0]!.text).toContain('INSERT INTO');
    expect(links[0]!.text).toContain('ON CONFLICT (provider_id, service_id) DO NOTHING');
    const addons = statements.filter((s) => writeTarget(s)?.[1] === 'cms_booking_addons');
    expect(addons).toHaveLength(1);
    expect(addons[0]!.text).toContain('ba.offering_id IS NULL');
    expect(addons[0]!.text).toContain('SET offering_id = x."offeringId"');
  });

  it('adds no links statement when there is nothing to link', () => {
    const none = buildApplyStatements(fixture(false));
    expect(none.some((s) => writeTarget(s)?.[1] === 'cms_provider_services')).toBe(false);
  });

  it('never deletes a setting, a service, a location, a user, a booking or a provider', () => {
    const deletes = statements.filter((s) => s.text.startsWith('DELETE'));
    const tables = deletes.map((s) => writeTarget(s)![1]);
    for (const t of [
      'cms_site_settings',
      'cms_services',
      'cms_locations',
      'cms_users',
      'cms_bookings',
      'cms_providers',
      'cms_provider_services',
    ]) {
      expect(tables).not.toContain(t);
    }
    expect(statements.some((s) => /TRUNCATE|DROP /.test(s.text))).toBe(false);
  });

  it('order: backup, prune, deletes children first, locations, services, replaced tables parents first, settings, audit, assertions', () => {
    const idx = (pred: (s: SqlStatement) => boolean) => statements.findIndex(pred);
    const insertInto = (t: string) => idx((s) => s.text.startsWith(`INSERT INTO "public"."${t}"`));
    const deleteFrom = (t: string) => idx((s) => s.text === `DELETE FROM "public"."${t}"`);
    const update = (t: string) => idx((s) => s.text.startsWith(`UPDATE "public"."${t}"`));

    expect(insertInto('cms_content_refresh_backups')).toBe(0);
    expect(insertInto('cms_content_refresh_backup_blobs')).toBe(1);
    expect(statements[2]!.text).toContain('DELETE FROM "public"."cms_content_refresh_backups"');
    expect(statements[2]!.params).toEqual([BACKUPS_KEPT]);

    const replaced = REPLACED_TABLES.map((t) => t.name);
    const deleteOrder = [...replaced].reverse().map(deleteFrom);
    expect(deleteOrder.every((n) => n > 2)).toBe(true);
    expect([...deleteOrder].sort((a, b) => a - b)).toEqual(deleteOrder);
    // every delete precedes every insert into the replaced tables
    const lastDelete = Math.max(...deleteOrder);
    for (const t of replaced) expect(insertInto(t)).toBeGreaterThan(lastDelete);
    // locations before services before the tables that reference them
    expect(update('cms_locations')).toBeGreaterThan(lastDelete);
    expect(update('cms_services')).toBeGreaterThan(update('cms_locations'));
    expect(insertInto('cms_services')).toBeGreaterThan(insertInto('cms_locations'));
    expect(insertInto('cms_offering_variants')).toBeGreaterThan(insertInto('cms_services'));
    expect(insertInto('cms_offering_variants')).toBeGreaterThan(insertInto('cms_offerings'));
    expect(insertInto('cms_blocks')).toBeGreaterThan(insertInto('cms_pages'));
    expect(insertInto('cms_media_blobs')).toBeGreaterThan(insertInto('cms_media'));
    // parents first among the replaced tables
    const insertOrder = replaced.map(insertInto);
    expect([...insertOrder].sort((a, b) => a - b)).toEqual(insertOrder);
    // settings after the content, audit and assertions last
    const settings = insertInto('cms_site_settings');
    const audit = insertInto('cms_audit_log');
    const firstAssert = idx((s) => s.text.includes('cms_content_refresh_assert'));
    expect(settings).toBeGreaterThan(insertInto('cms_offering_addons'));
    expect(audit).toBeGreaterThan(settings);
    expect(firstAssert).toBeGreaterThan(audit);
    expect(
      statements.slice(firstAssert).every((s) => s.text.includes('cms_content_refresh_assert')),
    ).toBe(true);
  });

  it('copies media bytes from base64 text, one statement per blob', () => {
    const blobs = statements.filter((s) =>
      s.text.startsWith('INSERT INTO "public"."cms_media_blobs"'),
    );
    expect(blobs).toHaveLength(1);
    expect(blobs[0]!.text).toContain(`decode($2, 'base64')`);
    expect(blobs[0]!.params).toEqual(['m1', 'AQID', '2026-01-01T00:00:00.000000+00:00']);
  });

  it('remaps references through the mappings and creates new rows with production id', () => {
    const variants = statements.find((s) =>
      s.text.startsWith('INSERT INTO "public"."cms_offering_variants"'),
    )!;
    expect(variants.text).toContain('LEFT JOIN jsonb_to_recordset($2::jsonb)');
    expect(JSON.parse(String(variants.params[1]))).toEqual([
      { old_id: 'p1', new_id: 's1', existing: true },
      { old_id: 'p2', new_id: 'p2', existing: false },
    ]);
    const services = statements.filter((s) => writeTarget(s)?.[1] === 'cms_services');
    expect(services).toHaveLength(2);
    expect(services[0]!.text.startsWith('UPDATE')).toBe(true);
    expect(services[0]!.text).toContain('AND own.existing');
    expect(services[1]!.text).toContain('AND NOT own.existing');
    expect(services[1]!.text).toContain('own.new_id');
  });

  it('never writes a user reference: the columns are not in any insert or update', () => {
    for (const s of statements) {
      const target = writeTarget(s)?.[1];
      if (!target || target.startsWith('cms_content_refresh') || target === 'cms_audit_log')
        continue;
      expect(s.text, s.text.slice(0, 80)).not.toMatch(/"(created_by|updated_by)"\s*(=|,|\))/);
    }
    const settings = statements.find((s) => s.text.includes('ON CONFLICT (locale, key)'))!;
    expect(settings.text).toContain('updated_by = NULL');
  });

  it('settings: allowlist as a parameter, indexing forced off, nothing deleted', () => {
    const settings = statements.find((s) => s.text.includes('ON CONFLICT (locale, key)'))!;
    expect(JSON.parse(String(settings.params[1]))).toEqual([...SETTINGS_ALLOWLIST]);
    expect(settings.text).toContain(
      `jsonb_set(r."value", '{allowIndexing}', 'false'::jsonb, true)`,
    );
    expect(settings.text).toContain('WHERE r.key IN (SELECT jsonb_array_elements_text($2::jsonb))');
    expect(settings.text).not.toContain('analytics');
  });

  it('backs up before it deletes, inside the database (INSERT … SELECT), with the ids it will create', () => {
    const backup = statements[0]!;
    expect(backup.text).toContain('INSERT INTO "public"."cms_content_refresh_backups"');
    expect(backup.text).toContain('SELECT $1::text');
    for (const t of COPIED_TABLES.filter((x) => x.name !== 'cms_media_blobs')) {
      expect(backup.text).toContain(`'${t.name}'`);
    }
    // only the allowlisted settings are backed up
    expect(backup.text).toContain(
      `WHERE t."key" IN ('site', 'organization', 'seo', 'contact', 'booking', 'business', 'rules')`,
    );
    const meta = JSON.parse(String(backup.params[2])) as Record<string, unknown>;
    expect(meta).toEqual({
      createdServices: [{ id: 'p2', label: 'nieuw' }],
      createdLocations: [],
      links: [{ providerId: 'pr1', serviceId: 'p2' }],
    });
    expect(statements[1]!.text).toContain('FROM "public"."cms_media_blobs" b');
  });

  it('the audit row carries counts and names, never rows', () => {
    const audit = statements.find((s) => writeTarget(s)?.[1] === 'cms_audit_log')!;
    const metadata = JSON.parse(String(audit.params[7])) as Record<string, unknown>;
    expect(Object.keys(metadata).sort()).toEqual([
      'applied',
      'backupId',
      'blobs',
      'locations',
      'media',
      'providerLinksAdded',
      'services',
      'settingsWritten',
    ]);
    expect(JSON.stringify(audit.params)).not.toContain(MARKER);
    expect(audit.params.slice(3, 6)).toEqual(['content.refresh', 'content_refresh', 'backup-1']);
  });

  it('verifies every copied table (count and hash), the blob bytes, the references, indexing and the backup, with fixed codes', () => {
    const asserts = statements.filter((s) => s.text.includes('cms_content_refresh_assert'));
    const codes = asserts.flatMap((s) =>
      s.params.filter((p) => typeof p === 'string' && p.startsWith(VERIFY_PREFIX)),
    ) as string[];
    for (const t of COPIED_TABLES) {
      expect(codes).toContain(`${VERIFY_PREFIX}${t.name}:count`);
      expect(codes).toContain(`${VERIFY_PREFIX}${t.name}:hash`);
    }
    for (const extra of [
      'cms_media_blobs:bytes',
      'cms_offering_variants:service_ref',
      'cms_blocks:page_ref',
      'cms_offering_variants:offering_ref',
      'cms_site_settings:seo_indexing',
      'backup:missing',
      'backup:blobs',
    ]) {
      expect(codes).toContain(`${VERIFY_PREFIX}${extra}`);
    }
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).toMatch(/^refresh_verify:[a-z_]+:[a-z_]+$/);
    // the expected numbers and digests of production go in as parameters
    const pages = asserts.find((s) => s.params.includes(`${VERIFY_PREFIX}cms_pages:count`))!;
    expect(pages.params.slice(0, 2)).toEqual([1, 'hash-cms_pages']);
    // services, locations and settings are checked over the production keys only
    const services = asserts.find((s) => s.params.includes(`${VERIFY_PREFIX}cms_services:count`))!;
    expect(services.text).toContain('IN (SELECT jsonb_array_elements($3::jsonb))');
    expect(services.params[2]).toBe('[["nl","fit"],["nl","nieuw"]]');
  });

  it('a verification statement raises through the database function, not through content', () => {
    for (const s of statements.filter((x) => x.text.includes('cms_content_refresh_assert'))) {
      expect(s.text).toContain('"public"."cms_content_refresh_assert"');
      expect(s.text).not.toMatch(/RAISE|EXCEPTION/);
    }
  });
});
