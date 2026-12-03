import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSiteSettings } from '@/lib/cms/site-settings';
import type { McpTool } from '../types';

/**
 * The site tools (menus, redirects, settings, insight) with the library
 * doubled: what is under test is what each tool hands to the library, what it
 * refuses first and what it returns. The library's own checks have their own
 * tests (`navigation-rules`, `redirect-rules`, `site-setting-rules`).
 */

const lib = vi.hoisted(() => ({
  updateNavigation: vi.fn(),
  getNavigationForEdit: vi.fn(),
  updateSiteSetting: vi.fn(),
  getSiteSettingsForEdit: vi.fn(),
  listAllRedirects: vi.fn(),
  createRedirect: vi.fn(),
  updateRedirect: vi.fn(),
  deleteRedirect: vi.fn(),
  listAuditLog: vi.fn(),
  getAdminStats: vi.fn(),
  listCmsUsers: vi.fn(),
  listPages: vi.fn(),
  listPageLocales: vi.fn(),
  listMfaEnrolledUserIds: vi.fn(),
  readAnalyticsOverview: vi.fn(),
  readAnalyticsDeepDive: vi.fn(),
}));

vi.mock('@/lib/cms/repo', () => ({
  updateNavigation: lib.updateNavigation,
  updateSiteSetting: lib.updateSiteSetting,
  listAllRedirects: lib.listAllRedirects,
  createRedirect: lib.createRedirect,
  updateRedirect: lib.updateRedirect,
  deleteRedirect: lib.deleteRedirect,
  listAuditLog: lib.listAuditLog,
  getAdminStats: lib.getAdminStats,
  listCmsUsers: lib.listCmsUsers,
  listPages: lib.listPages,
}));
vi.mock('@/lib/cms/repo-admin', () => ({ listPageLocales: lib.listPageLocales }));
vi.mock('@/lib/cms/navigation-admin', () => ({ getNavigationForEdit: lib.getNavigationForEdit }));
vi.mock('@/lib/cms/site-settings-admin', () => ({
  getSiteSettingsForEdit: lib.getSiteSettingsForEdit,
}));
vi.mock('@/lib/cms/mfa/manage', () => ({ listMfaEnrolledUserIds: lib.listMfaEnrolledUserIds }));
vi.mock('@/lib/analytics/guarded', () => ({
  readAnalyticsOverview: lib.readAnalyticsOverview,
  readAnalyticsDeepDive: lib.readAnalyticsDeepDive,
}));
vi.mock('@/lib/cms/content', () => ({
  normalizeRedirectPath: (path: string) => (path.length > 1 ? path.replace(/\/+$/, '') : path),
}));

import { insightTools } from './insight';
import { navigationTools } from './navigation';
import { redirectsTools } from './redirects';
import { settingsTools } from './settings';

const NONE = { scopes: new Set<never>() };

function tool(list: McpTool[], name: string): McpTool {
  const found = list.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

function call(list: McpTool[], name: string, args: Record<string, unknown>, ctx = NONE) {
  const found = tool(list, name);
  const parsed = found.input.safeParse(args);
  if (!parsed.success) return Promise.resolve({ ok: false as const, message: 'invalid input' });
  return found.run(parsed.data as never, ctx as never);
}

const redirectRow = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  fromPath: '/over-ons',
  toPath: '/ons-team',
  statusCode: 301,
  isEnabled: true,
  notes: 'oude pagina',
  createdAt: new Date('2026-10-13T08:00:00Z'),
  updatedAt: new Date('2026-10-13T08:00:00Z'),
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  lib.getSiteSettingsForEdit.mockResolvedValue(defaultSiteSettings());
});

describe('tool metadata', () => {
  it('scopes: reads need none, menus and redirects publish, settings settings, insight insight', () => {
    const scopes = Object.fromEntries(
      [...navigationTools, ...redirectsTools, ...settingsTools, ...insightTools].map((t) => [
        t.name,
        [t.scope, t.kind],
      ]),
    );
    expect(scopes).toEqual({
      navigation_get: [null, 'read'],
      navigation_update: ['publish', 'write'],
      redirects_list: [null, 'read'],
      redirect_create: ['publish', 'write'],
      redirect_update: ['publish', 'write'],
      redirect_delete: ['publish', 'write'],
      settings_get: [null, 'read'],
      setting_schema_get: [null, 'read'],
      setting_update: ['settings', 'write'],
      site_overview: [null, 'read'],
      audit_list: ['insight', 'read'],
      users_list: ['insight', 'read'],
      analytics_overview: ['insight', 'read'],
      analytics_deep_dive: ['insight', 'read'],
    });
  });
});

describe('navigation tools', () => {
  it('navigation_get returns both menus of the language', async () => {
    lib.getNavigationForEdit.mockImplementation(async (_l: string, key: string) => [
      { label: key, href: '/x', external: false, group: '', children: [] },
    ]);
    const result = await call(navigationTools, 'navigation_get', {});
    expect(result).toMatchObject({
      ok: true,
      data: { locale: 'nl', menus: { main: [{ label: 'main' }], footer: [{ label: 'footer' }] } },
    });
  });

  it('navigation_update hands the list over and returns the stored menu', async () => {
    lib.updateNavigation.mockResolvedValue({ ok: true, data: true });
    lib.getNavigationForEdit.mockResolvedValue([{ label: 'A', href: '/a' }]);
    const items = [{ label: 'A', href: '/a', children: [{ label: 'B', href: '/b' }] }];
    const result = await call(navigationTools, 'navigation_update', { menu: 'main', items });
    expect(lib.updateNavigation).toHaveBeenCalledWith('nl', 'main', items);
    expect(result).toEqual({
      ok: true,
      data: { locale: 'nl', menu: 'main', items: [{ label: 'A', href: '/a' }] },
    });
  });

  it('navigation_update passes the library refusal through and returns no menu', async () => {
    lib.updateNavigation.mockResolvedValue({
      ok: false,
      message: 'Een menulink gebruikt een niet-toegelaten schema.',
    });
    const result = await call(navigationTools, 'navigation_update', {
      menu: 'footer',
      items: [{ label: 'X', href: 'javascript:alert(1)' }],
    });
    expect(result).toEqual({
      ok: false,
      message: 'Een menulink gebruikt een niet-toegelaten schema.',
    });
    expect(lib.getNavigationForEdit).not.toHaveBeenCalled();
  });

  it('refuses an unknown menu and a malformed language code before anything runs', async () => {
    expect((await call(navigationTools, 'navigation_update', { menu: 'side', items: [] })).ok).toBe(
      false,
    );
    expect((await call(navigationTools, 'navigation_get', { locale: 'NL' })).ok).toBe(false);
    expect(lib.updateNavigation).not.toHaveBeenCalled();
  });
});

describe('redirect tools', () => {
  it('redirects_list returns summaries with ISO dates and null for an empty note', async () => {
    lib.listAllRedirects.mockResolvedValue([redirectRow({ notes: '' })]);
    const result = await call(redirectsTools, 'redirects_list', {});
    expect(result).toEqual({
      ok: true,
      data: {
        redirects: [
          {
            id: 'r1',
            fromPath: '/over-ons',
            toPath: '/ons-team',
            statusCode: 301,
            isEnabled: true,
            notes: null,
            updatedAt: '2026-10-13T08:00:00.000Z',
          },
        ],
      },
    });
  });

  it('redirect_create trims, defaults and returns the row', async () => {
    lib.createRedirect.mockResolvedValue({ ok: true, data: redirectRow() });
    const result = await call(redirectsTools, 'redirect_create', {
      fromPath: ' /over-ons ',
      toPath: '/ons-team',
    });
    expect(lib.createRedirect).toHaveBeenCalledWith({
      fromPath: '/over-ons',
      toPath: '/ons-team',
      statusCode: undefined,
      isEnabled: undefined,
      notes: null,
    });
    expect(result).toMatchObject({ ok: true, data: { id: 'r1' } });
  });

  it('redirect_create passes a path refusal of the library through', async () => {
    lib.createRedirect.mockResolvedValue({
      ok: false,
      message: 'Het bronpad moet met “/” beginnen.',
    });
    expect(await call(redirectsTools, 'redirect_create', { fromPath: 'x', toPath: '/y' })).toEqual({
      ok: false,
      message: 'Het bronpad moet met “/” beginnen.',
    });
  });

  it('redirect_create refuses a status code other than 301 or 302', async () => {
    const result = await call(redirectsTools, 'redirect_create', {
      fromPath: '/a',
      toPath: '/b',
      statusCode: 307,
    });
    expect(result.ok).toBe(false);
    expect(lib.createRedirect).not.toHaveBeenCalled();
  });

  it('redirect_update clears the note with an empty string (the library keeps null), and can disable', async () => {
    lib.listAllRedirects.mockResolvedValue([redirectRow()]);
    lib.updateRedirect.mockResolvedValue({
      ok: true,
      data: redirectRow({ isEnabled: false, notes: '' }),
    });
    const result = await call(redirectsTools, 'redirect_update', {
      redirectId: 'r1',
      isEnabled: false,
      notes: null,
    });
    expect(lib.updateRedirect).toHaveBeenCalledWith('r1', {
      fromPath: undefined,
      toPath: undefined,
      statusCode: undefined,
      isEnabled: false,
      notes: '',
    });
    expect(result).toMatchObject({ ok: true, data: { isEnabled: false, notes: null } });
  });

  it('redirect_update leaves the note alone when it is not given', async () => {
    lib.listAllRedirects.mockResolvedValue([redirectRow()]);
    lib.updateRedirect.mockResolvedValue({ ok: true, data: redirectRow() });
    await call(redirectsTools, 'redirect_update', { redirectId: 'r1', statusCode: 302 });
    expect(lib.updateRedirect).toHaveBeenCalledWith(
      'r1',
      expect.objectContaining({ statusCode: 302, notes: undefined }),
    );
  });

  it('redirect_update refuses: nothing to change, unknown id, a source another redirect owns, source equal to target', async () => {
    lib.listAllRedirects.mockResolvedValue([
      redirectRow(),
      redirectRow({ id: 'r2', fromPath: '/contact', toPath: '/afspraak' }),
    ]);
    expect(await call(redirectsTools, 'redirect_update', { redirectId: 'r1' })).toEqual({
      ok: false,
      message: 'Give at least one field to change.',
    });
    expect(
      await call(redirectsTools, 'redirect_update', { redirectId: 'zzz', isEnabled: true }),
    ).toEqual({ ok: false, message: 'Redirect niet gevonden.' });
    expect(
      await call(redirectsTools, 'redirect_update', { redirectId: 'r1', fromPath: '/contact/' }),
    ).toEqual({ ok: false, message: 'Er bestaat al een redirect voor /contact.' });
    expect(
      await call(redirectsTools, 'redirect_update', { redirectId: 'r1', toPath: '/over-ons' }),
    ).toEqual({ ok: false, message: 'Bron en doel zijn identiek.' });
    expect(lib.updateRedirect).not.toHaveBeenCalled();
  });

  it('redirect_delete checks it exists, deletes and returns what was removed', async () => {
    lib.listAllRedirects.mockResolvedValue([redirectRow()]);
    lib.deleteRedirect.mockResolvedValue({ ok: true, data: true });
    expect(await call(redirectsTools, 'redirect_delete', { redirectId: 'nope' })).toEqual({
      ok: false,
      message: 'Redirect niet gevonden.',
    });
    expect(lib.deleteRedirect).not.toHaveBeenCalled();
    const result = await call(redirectsTools, 'redirect_delete', { redirectId: 'r1' });
    expect(lib.deleteRedirect).toHaveBeenCalledWith('r1');
    expect(result).toMatchObject({
      ok: true,
      data: { deleted: { id: 'r1', fromPath: '/over-ons' } },
    });
  });
});

describe('settings tools', () => {
  it('settings_get returns every group', async () => {
    const result = await call(settingsTools, 'settings_get', {});
    expect(result).toMatchObject({ ok: true, data: { locale: 'nl' } });
    expect(Object.keys((result as { data: { settings: object } }).data.settings)).toContain(
      'rules',
    );
  });

  it('setting_schema_get describes every group with an explanation, a schema and the defaults', async () => {
    const result = (await call(settingsTools, 'setting_schema_get', {})) as {
      ok: true;
      data: {
        keys: Array<{ key: string; drives: string; schema: { type: string }; defaults: unknown }>;
      };
    };
    expect(result.data.keys.map((entry) => entry.key)).toEqual([
      'site',
      'contact',
      'seo',
      'organization',
      'analytics',
      'booking',
      'business',
      'rules',
    ]);
    for (const entry of result.data.keys) {
      expect(entry.drives.length).toBeGreaterThan(20);
      expect(entry.schema.type).toBe('object');
      expect(entry.defaults).toBeTruthy();
    }
  });

  it('setting_update merges the given fields into the stored group and returns the stored value', async () => {
    const stored = { ...defaultSiteSettings().contact, city: 'Asse', phoneLabel: '+32 1' };
    lib.getSiteSettingsForEdit.mockResolvedValue({ ...defaultSiteSettings(), contact: stored });
    lib.updateSiteSetting.mockImplementation(async (_l: string, _k: string, value: unknown) => ({
      ok: true,
      data: value,
    }));
    const result = await call(settingsTools, 'setting_update', {
      key: 'contact',
      value: { city: ' Ninove ', addressLines: ['Straat 1', ' '] },
    });
    expect(lib.updateSiteSetting).toHaveBeenCalledWith('nl', 'contact', {
      ...stored,
      city: 'Ninove',
      addressLines: ['Straat 1'],
    });
    expect(result).toMatchObject({
      ok: true,
      data: { key: 'contact', locale: 'nl', value: { city: 'Ninove', phoneLabel: '+32 1' } },
    });
  });

  it('setting_update never calls the library with a value that would reset the key', async () => {
    const attempts: Array<[string, Record<string, unknown>, string]> = [
      ['contact', { phonelabel: 'typo' }, 'Onbekend veld'],
      ['business', { legalName: 'x'.repeat(121) }, 'Juridische naam'],
      ['rules', { voucherValidityMonths: 61 }, 'Geldigheid cadeaubon'],
      ['rules', { voucherValidityMonths: '12' }, 'Geldigheid cadeaubon'],
      ['booking', { slotStepMinutes: 3 }, 'Tijdsraster'],
      ['booking', { timezone: 'Nowhere/Land' }, 'Tijdzone'],
      ['contact', { website: 'javascript:alert(1)' }, 'niet-toegelaten schema'],
    ];
    for (const [key, value, expected] of attempts) {
      const result = await call(settingsTools, 'setting_update', { key, value });
      expect(result.ok, `${key} ${JSON.stringify(value)}`).toBe(false);
      expect((result as { message: string }).message).toContain(expected);
    }
    expect(lib.updateSiteSetting).not.toHaveBeenCalled();
  });

  it('setting_update refuses an empty value, an unknown key and a malformed language', async () => {
    expect((await call(settingsTools, 'setting_update', { key: 'rules', value: {} })).ok).toBe(
      false,
    );
    expect(
      (await call(settingsTools, 'setting_update', { key: 'legal', value: { a: 1 } })).ok,
    ).toBe(false);
    expect(
      (
        await call(settingsTools, 'setting_update', {
          key: 'rules',
          locale: 'xx-yy',
          value: { a: 1 },
        })
      ).ok,
    ).toBe(false);
    expect(lib.updateSiteSetting).not.toHaveBeenCalled();
  });

  it('setting_update normalises like the admin form (country in capitals, GA4 id without prefix)', async () => {
    lib.updateSiteSetting.mockImplementation(async (_l: string, _k: string, value: unknown) => ({
      ok: true,
      data: value,
    }));
    await call(settingsTools, 'setting_update', { key: 'business', value: { seatCountry: 'be' } });
    expect(lib.updateSiteSetting).toHaveBeenLastCalledWith(
      'nl',
      'business',
      expect.objectContaining({ seatCountry: 'BE' }),
    );
    await call(settingsTools, 'setting_update', {
      key: 'analytics',
      value: { ga4PropertyId: 'properties/123' },
    });
    expect(lib.updateSiteSetting).toHaveBeenLastCalledWith(
      'nl',
      'analytics',
      expect.objectContaining({ ga4PropertyId: '123' }),
    );
  });
});

describe('insight tools', () => {
  it('audit_list clamps the limit and returns ISO dates', async () => {
    lib.listAuditLog.mockResolvedValue([
      {
        id: 'a1',
        createdAt: new Date('2026-11-01T10:00:00Z'),
        userEmail: 'admin@example.com',
        action: 'page.publish',
        entityType: 'cms_page',
        entityId: 'p1',
        summary: 'x (agent: bot)',
        metadata: { via: 'mcp' },
        userId: 'u1',
      },
    ]);
    const result = await call(insightTools, 'audit_list', {});
    expect(lib.listAuditLog).toHaveBeenLastCalledWith(50);
    expect(result).toMatchObject({
      ok: true,
      data: { entries: [{ id: 'a1', at: '2026-11-01T10:00:00.000Z', user: 'admin@example.com' }] },
    });
    await call(insightTools, 'audit_list', { limit: 200 });
    expect(lib.listAuditLog).toHaveBeenLastCalledWith(200);
    // out of range is refused by the schema, so the library is never asked for more
    expect((await call(insightTools, 'audit_list', { limit: 5000 })).ok).toBe(false);
    expect((await call(insightTools, 'audit_list', { limit: 0 })).ok).toBe(false);
  });

  it('users_list returns no hash and marks who has two-step login', async () => {
    lib.listCmsUsers.mockResolvedValue([
      {
        id: 'u1',
        name: 'Admin',
        email: 'admin@example.com',
        role: 'admin',
        isActive: true,
        passwordHash: 'scrypt$secret',
        mustChangePassword: false,
        lastLoginAt: new Date('2026-11-02T09:00:00Z'),
      },
      {
        id: 'u2',
        name: 'Editor',
        email: 'editor@example.com',
        role: 'editor',
        isActive: false,
        lastLoginAt: null,
      },
    ]);
    lib.listMfaEnrolledUserIds.mockResolvedValue(new Set(['u1']));
    const result = await call(insightTools, 'users_list', {});
    expect(JSON.stringify(result)).not.toContain('scrypt');
    expect(result).toEqual({
      ok: true,
      data: {
        users: [
          {
            id: 'u1',
            name: 'Admin',
            email: 'admin@example.com',
            role: 'admin',
            isActive: true,
            mfaEnrolled: true,
            lastLoginAt: '2026-11-02T09:00:00.000Z',
          },
          {
            id: 'u2',
            name: 'Editor',
            email: 'editor@example.com',
            role: 'editor',
            isActive: false,
            mfaEnrolled: false,
            lastLoginAt: null,
          },
        ],
      },
    });
  });

  it('analytics tools pass "not connected" through; the period is 7, 28 or 90 (default 28)', async () => {
    const notConnected = {
      connected: false,
      reason: 'not_configured',
      message: 'GA4 is niet gekoppeld.',
    };
    lib.readAnalyticsOverview.mockResolvedValue(notConnected);
    lib.readAnalyticsDeepDive.mockResolvedValue(notConnected);
    expect(await call(insightTools, 'analytics_overview', {})).toEqual({
      ok: true,
      data: notConnected,
    });
    expect(await call(insightTools, 'analytics_deep_dive', {})).toEqual({
      ok: true,
      data: notConnected,
    });
    expect(lib.readAnalyticsDeepDive).toHaveBeenLastCalledWith(28);
    await call(insightTools, 'analytics_deep_dive', { period: 90 });
    expect(lib.readAnalyticsDeepDive).toHaveBeenLastCalledWith(90);
    expect((await call(insightTools, 'analytics_deep_dive', { period: 5 })).ok).toBe(false);
    expect((await call(insightTools, 'analytics_deep_dive', { period: '28' })).ok).toBe(false);
  });

  it("site_overview is compact, names this token's scopes and holds no personal data", async () => {
    lib.getAdminStats.mockResolvedValue({ pages: 12, published: 9, media: 30, redirects: 2 });
    lib.listPageLocales.mockResolvedValue(['nl']);
    lib.listPages.mockResolvedValue([
      { status: 'published' },
      { status: 'published' },
      { status: 'draft' },
    ]);
    const result = (await call(insightTools, 'site_overview', {}, {
      scopes: new Set(['content', 'publish']),
    } as never)) as { ok: true; data: Record<string, unknown> };
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      site: { name: 'De Bikefit Studio' },
      locales: ['nl'],
      counts: { pages: 12, published: 9, media: 30, redirects: 2 },
      pagesByStatus: { nl: { published: 2, draft: 1 } },
      menus: ['main', 'footer'],
    });
    expect(result.data.blockTypes).toContain('hero');
    const token = result.data.token as { scopes: Array<{ scope: string }> };
    expect(token.scopes.map((entry) => entry.scope)).toEqual(['content', 'publish']);
  });
});
