import { describe, expect, it } from 'vitest';
import { VERIFY_PREFIX } from './sql-apply';
import { AUDIT_ACTION_RESTORE, buildRestoreStatements } from './sql-restore';
import { placeholdersMatch, type SqlStatement } from './sql-types';
import { COPIED_TABLES, NEVER_TOUCH_TABLES, REFRESH_OWN_TABLES, REPLACED_TABLES } from './tables';

const statements = buildRestoreStatements({
  backupId: 'backup-1',
  auditId: 'audit-1',
  actor: { id: 'u1', email: 'admin@example.test' },
});

function writeTarget(s: SqlStatement): [string, string] | null {
  const m = /^(INSERT INTO|UPDATE|DELETE FROM) "public"\."(\w+)"/.exec(s.text);
  return m ? [m[1]!, m[2]!] : null;
}

describe('the restore batch', () => {
  it('binds the backup id (and only values) as parameters; placeholders and parameters match', () => {
    for (const s of statements) {
      expect(placeholdersMatch(s), s.text.slice(0, 100)).toBe(true);
      expect(s.text).not.toContain('backup-1');
      expect(s.text).not.toContain('admin@example.test');
      expect(
        s.params.every((p) => ['string', 'number', 'boolean'].includes(typeof p) || p === null),
      ).toBe(true);
    }
    const withId = statements.filter(
      (s) => s.params.length > 0 && !String(s.params[0]).startsWith(VERIFY_PREFIX),
    );
    for (const s of withId) expect(s.params[0]).toBe('backup-1');
  });

  it('starts by checking the backup exists, before it deletes anything', () => {
    expect(statements[0]!.text).toContain('cms_content_refresh_assert');
    expect(statements[0]!.params).toEqual(['backup-1', `${VERIFY_PREFIX}backup:missing`]);
    const firstDelete = statements.findIndex((s) => s.text.startsWith('DELETE'));
    expect(firstDelete).toBeGreaterThan(0);
  });

  it('writes a new backup never, deletes no backup, and touches only the allowed tables', () => {
    const allowed = new Set([
      ...COPIED_TABLES.map((t) => t.name),
      'cms_audit_log',
      'cms_provider_services',
      'cms_booking_addons',
    ]);
    for (const s of statements) {
      const t = writeTarget(s);
      if (!t) continue;
      expect(allowed.has(t[1]), `${t[0]} ${t[1]}`).toBe(true);
      expect(REFRESH_OWN_TABLES).not.toContain(t[1]);
    }
    const written = new Set(
      statements
        .map(writeTarget)
        .filter((t): t is [string, string] => t !== null)
        .map((t) => t[1]),
    );
    expect(NEVER_TOUCH_TABLES.filter((t) => written.has(t)).sort()).toEqual([
      'cms_audit_log',
      'cms_booking_addons',
      'cms_provider_services',
    ]);
  });

  it('puts the replaced tables back parents first after deleting them children first', () => {
    const idx = (prefix: string) => statements.findIndex((s) => s.text.startsWith(prefix));
    const replaced = REPLACED_TABLES.map((t) => t.name);
    const deletes = [...replaced].reverse().map((t) => idx(`DELETE FROM "public"."${t}"`));
    expect(deletes.every((n) => n > 0)).toBe(true);
    expect([...deletes].sort((a, b) => a - b)).toEqual(deletes);
    const inserts = replaced.map((t) => idx(`INSERT INTO "public"."${t}"`));
    expect(inserts.every((n) => n > Math.max(...deletes))).toBe(true);
    expect([...inserts].sort((a, b) => a - b)).toEqual(inserts);
    expect(idx('INSERT INTO "public"."cms_locations"')).toBeLessThan(
      idx('INSERT INTO "public"."cms_services"'),
    );
    expect(idx('INSERT INTO "public"."cms_services"')).toBeLessThan(
      idx('INSERT INTO "public"."cms_offering_variants"'),
    );
  });

  it('restores user references only while the user still exists, and references by existence', () => {
    const pages = statements.find((s) => s.text.startsWith('INSERT INTO "public"."cms_pages"'))!;
    expect(pages.text).toContain(
      `(SELECT u.id FROM "public"."cms_users" u WHERE u.id = r."updated_by")`,
    );
    const variants = statements.find((s) =>
      s.text.startsWith('INSERT INTO "public"."cms_offering_variants"'),
    )!;
    expect(variants.text).toContain(
      `(SELECT x.id FROM "public"."cms_services" x WHERE x.id = r."service_id")`,
    );
  });

  it('services and locations go back by id; the ones the refresh created are removed when unreferenced, else switched off', () => {
    const services = statements
      .filter((s) => writeTarget(s)?.[1] === 'cms_services')
      .map((s) => s.text);
    expect(services[0]).toContain('ON CONFLICT ("id") DO UPDATE SET');
    const del = services.find((t) => t.startsWith('DELETE'))!;
    expect(del).toContain('cms_bookings');
    expect(del).toContain('cms_provider_services');
    const off = services.find((t) => t.startsWith('UPDATE'))!;
    expect(off).toContain('SET is_active = false');
    expect(off).toContain(`'createdServices'`);
    const locations = statements
      .filter((s) => writeTarget(s)?.[1] === 'cms_locations')
      .map((s) => s.text);
    const delLocation = locations.find((t) => t.startsWith('DELETE'))!;
    for (const ref of [
      'cms_providers',
      'cms_business_hours',
      'cms_bookings',
      'cms_provider_services',
      'cms_services',
    ]) {
      expect(delLocation).toContain(`"public"."${ref}"`);
    }
    // the refresh-added links go with a removed service, never a link somebody added later
    const links = statements.find((s) =>
      s.text.startsWith('DELETE FROM "public"."cms_provider_services"'),
    )!;
    expect(links.text).toContain(`'links'`);
  });

  it('settings: only allowlisted keys are touched; one missing at backup time is removed; the value is restored exactly', () => {
    const del = statements.find((s) =>
      s.text.startsWith('DELETE FROM "public"."cms_site_settings"'),
    )!;
    expect(del.text).toContain(
      `s.key IN ('site', 'organization', 'seo', 'contact', 'booking', 'business', 'rules')`,
    );
    expect(del.text).toContain('NOT EXISTS');
    const put = statements.find((s) =>
      s.text.startsWith('INSERT INTO "public"."cms_site_settings"'),
    )!;
    expect(put.text).toContain('r.value');
    expect(put.text).not.toContain('jsonb_set');
    expect(put.text).toContain(
      `r.key IN ('site', 'organization', 'seo', 'contact', 'booking', 'business', 'rules')`,
    );
  });

  it('verifies every table against the backup, with the same fixed codes as the refresh, in raw (exact) mode', () => {
    const codes = statements.flatMap((s) =>
      s.params.filter((p): p is string => typeof p === 'string' && p.startsWith(VERIFY_PREFIX)),
    );
    for (const t of COPIED_TABLES) {
      expect(codes).toContain(`${VERIFY_PREFIX}${t.name}:count`);
      expect(codes).toContain(`${VERIFY_PREFIX}${t.name}:hash`);
    }
    const settings = statements.find((s) =>
      s.params.includes(`${VERIFY_PREFIX}cms_site_settings:hash`),
    )!;
    expect(settings.text).not.toContain('jsonb_set');
  });

  it('ends with the audit row and the lists the summary reports', () => {
    const audit = statements.find((s) => writeTarget(s)?.[1] === 'cms_audit_log')!;
    expect(audit.params).toContain(AUDIT_ACTION_RESTORE);
    expect(audit.text).toContain(`'servicesRemoved'`);
    const last = statements[statements.length - 1]!;
    expect(last.text).toMatch(
      /^SELECT .* AS services_removed, .* AS services_deactivated, .* AS locations_removed, .* AS locations_deactivated$/,
    );
    expect(statements.indexOf(audit)).toBe(statements.length - 2);
  });
});
