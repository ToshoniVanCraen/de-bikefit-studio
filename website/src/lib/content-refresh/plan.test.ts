import { describe, expect, it } from 'vitest';
import { planRefresh, serviceLabel } from './plan';
import type { RefreshPlan, SourceSnapshot, TargetState } from './plan-types';
import { COPIED_TABLES } from './tables';

const hashOf = (value: string) => `h-${value}`;

function source(overrides: Partial<SourceSnapshot> = {}): SourceSnapshot {
  const stats: SourceSnapshot['stats'] = {};
  for (const t of COPIED_TABLES) stats[t.name] = { count: 1, hash: 'x' };
  return {
    stats,
    rows: {},
    services: [],
    locations: [],
    variants: [],
    settings: [],
    blobs: [],
    ...overrides,
  };
}

function target(overrides: Partial<TargetState> = {}): TargetState {
  const counts: Record<string, number> = {};
  for (const t of COPIED_TABLES) counts[t.name] = 0;
  return { counts, services: [], locations: [], providers: [], settings: [], ...overrides };
}

function plan(s: SourceSnapshot, t: TargetState, linkNewServices = true): RefreshPlan {
  const result = planRefresh(s, t, { linkNewServices });
  if (!result.ok) throw new Error(`refused: ${result.code}`);
  return result.plan;
}

function refused(s: SourceSnapshot, t: TargetState): string {
  const result = planRefresh(s, t, { linkNewServices: true });
  if (result.ok) throw new Error('expected a refusal');
  return result.code;
}

const svc = (id: string, slug: string, locationId: string | null = null, locale = 'nl') => ({
  id,
  locale,
  slug,
  locationId,
});

describe('an empty source', () => {
  it('refuses an export without pages: a blank or wrong production must not wipe staging', () => {
    const empty = source();
    empty.stats.cms_pages = { count: 0, hash: 'x' };
    expect(refused(empty, target())).toBe('plan_source_empty');
  });
});

describe('services: matched by locale + slug', () => {
  it('a match keeps its staging id, a new service takes production id, a staging-only one is left alone', () => {
    const p = plan(
      source({ services: [svc('p1', 'fit'), svc('p2', 'nieuw')] }),
      target({
        services: [
          { id: 's1', locale: 'nl', slug: 'fit' },
          { id: 's9', locale: 'nl', slug: 'oud' },
        ],
      }),
    );
    expect(p.serviceMap).toEqual([
      { oldId: 'p1', newId: 's1', existing: true, label: 'fit' },
      { oldId: 'p2', newId: 'p2', existing: false, label: 'nieuw' },
    ]);
    expect(p.preview.services).toEqual({
      updated: ['fit'],
      created: ['nieuw'],
      stagingOnly: ['oud'],
    });
  });

  it('the same slug in another locale is a different service', () => {
    const p = plan(
      source({ services: [svc('p1', 'fit', null, 'en')] }),
      target({ services: [{ id: 's1', locale: 'nl', slug: 'fit' }] }),
    );
    expect(p.serviceMap[0]).toMatchObject({ newId: 'p1', existing: false, label: 'fit (en)' });
    expect(p.preview.services.stagingOnly).toEqual(['fit']);
  });

  it('refuses when a new production id is already used by an unrelated staging service', () => {
    expect(
      refused(
        source({ services: [svc('x1', 'nieuw')] }),
        target({ services: [{ id: 'x1', locale: 'nl', slug: 'iets-anders' }] }),
      ),
    ).toBe('plan_id_collision_service');
  });

  it('refuses when a new production id is used by the staging service another production service matches', () => {
    expect(
      refused(
        source({ services: [svc('p1', 'a'), svc('s1', 'nieuw')] }),
        target({ services: [{ id: 's1', locale: 'nl', slug: 'a' }] }),
      ),
    ).toBe('plan_id_collision_service');
  });

  it('an existing match never collides with its own id', () => {
    expect(() =>
      plan(
        source({ services: [svc('same', 'fit')] }),
        target({ services: [{ id: 'same', locale: 'nl', slug: 'fit' }] }),
      ),
    ).not.toThrow();
  });

  it('refuses a service that points at a location missing from the export (no dangling id is written)', () => {
    expect(refused(source({ services: [svc('p1', 'fit', 'ghost')] }), target())).toBe(
      'plan_location_ref_missing',
    );
  });

  it('refuses a variant that points at a service missing from the export', () => {
    expect(
      refused(
        source({
          services: [svc('p1', 'fit')],
          variants: [{ offeringId: 'o1', audience: 'adult', serviceId: 'ghost' }],
        }),
        target(),
      ),
    ).toBe('plan_variant_service_missing');
  });

  it('accepts variants without a service and variants that point at exported services', () => {
    expect(() =>
      plan(
        source({
          services: [svc('p1', 'fit')],
          variants: [
            { offeringId: 'o1', audience: 'adult', serviceId: 'p1' },
            { offeringId: 'o2', audience: 'all', serviceId: null },
          ],
        }),
        target(),
      ),
    ).not.toThrow();
  });
});

describe('locations: matched by name', () => {
  it('a match keeps its staging id, a new one is created with production id, a staging-only one stays', () => {
    const p = plan(
      source({
        locations: [
          { id: 'lp1', name: 'Studio' },
          { id: 'lp2', name: 'Aan huis' },
        ],
      }),
      target({
        locations: [
          { id: 'ls1', name: 'Studio' },
          { id: 'ls9', name: 'Kantoor' },
        ],
      }),
    );
    expect(p.locationMap).toEqual([
      { oldId: 'lp1', newId: 'ls1', existing: true, label: 'Studio' },
      { oldId: 'lp2', newId: 'lp2', existing: false, label: 'Aan huis' },
    ]);
    expect(p.preview.locations).toEqual({
      updated: ['Studio'],
      created: ['Aan huis'],
      stagingOnly: ['Kantoor'],
    });
  });

  it('refuses ambiguous names on either side and id collisions', () => {
    expect(
      refused(
        source({
          locations: [
            { id: 'a', name: 'Studio' },
            { id: 'b', name: 'Studio' },
          ],
        }),
        target(),
      ),
    ).toBe('plan_duplicate_location_source');
    expect(
      refused(
        source({ locations: [{ id: 'a', name: 'Studio' }] }),
        target({
          locations: [
            { id: 'x', name: 'Studio' },
            { id: 'y', name: 'Studio' },
          ],
        }),
      ),
    ).toBe('plan_duplicate_location_target');
    expect(
      refused(
        source({ locations: [{ id: 'taken', name: 'Nieuw' }] }),
        target({ locations: [{ id: 'taken', name: 'Iets anders' }] }),
      ),
    ).toBe('plan_id_collision_location');
  });

  it('the service map and the location map are independent id spaces', () => {
    expect(() =>
      plan(
        source({ services: [svc('same', 'a', 'loc')], locations: [{ id: 'loc', name: 'L' }] }),
        target({ locations: [{ id: 'same', name: 'Andere' }] }),
      ),
    ).not.toThrow();
  });
});

describe('settings', () => {
  const setting = (key: string, vhash: string, vtype: string | null = 'object', locale = 'nl') => ({
    locale,
    key,
    vtype,
    vhash,
  });

  it('writes only what production has, keeps staging-only keys, never lists analytics as written', () => {
    const p = plan(
      source({
        settings: [
          setting('site', hashOf('a')),
          setting('seo', hashOf('b')),
          setting('contact', hashOf('c')),
        ],
      }),
      target({
        settings: [
          { locale: 'nl', key: 'site', vhash: hashOf('a') },
          { locale: 'nl', key: 'seo', vhash: hashOf('other') },
          { locale: 'nl', key: 'analytics', vhash: 'z' },
          { locale: 'nl', key: 'rules', vhash: 'z' },
          { locale: 'nl', key: 'stagingonly', vhash: 'z' },
        ],
      }),
    );
    expect(p.settingKeys).toEqual([
      ['nl', 'site'],
      ['nl', 'seo'],
      ['nl', 'contact'],
    ]);
    expect(p.preview.settings.changed).toEqual(['nl:contact', 'nl:seo']);
    expect(p.preview.settings.unchanged).toEqual(['nl:site']);
    expect(p.preview.settings.kept).toEqual(['nl:analytics', 'nl:rules', 'nl:stagingonly']);
  });

  it('refuses a key that is not on the allowlist, and analytics, even if the export ever carried them', () => {
    expect(refused(source({ settings: [setting('mystery', 'x')] }), target())).toBe(
      'plan_setting_not_allowed',
    );
    expect(refused(source({ settings: [setting('analytics', 'x')] }), target())).toBe(
      'plan_setting_not_allowed',
    );
  });

  it('seo must be a JSON object: the allowIndexing flag can only be forced on an object', () => {
    expect(refused(source({ settings: [setting('seo', 'x', 'string')] }), target())).toBe(
      'plan_seo_not_object',
    );
    expect(refused(source({ settings: [setting('seo', 'x', null)] }), target())).toBe(
      'plan_seo_not_object',
    );
    expect(() =>
      plan(source({ settings: [setting('seo', 'x', 'object')] }), target()),
    ).not.toThrow();
  });

  it('a non-object value is fine for the other keys', () => {
    expect(() =>
      plan(source({ settings: [setting('site', 'x', 'string')] }), target()),
    ).not.toThrow();
  });
});

describe('provider links', () => {
  const providers = [
    { id: 'pr1', displayName: 'Anna', offered: 2 },
    { id: 'pr2', displayName: 'Bram', offered: 0 },
    { id: 'pr3', displayName: 'Cato', offered: 1 },
  ];
  const s = source({ services: [svc('p1', 'fit'), svc('p2', 'nieuw'), svc('p3', 'nog-een')] });
  const t = target({ services: [{ id: 's1', locale: 'nl', slug: 'fit' }], providers });

  it('links only NEWLY created services, only to providers that already offer something, location null', () => {
    const p = plan(s, t);
    expect(p.links).toEqual([
      { providerId: 'pr1', serviceId: 'p2', label: 'Anna → nieuw' },
      { providerId: 'pr1', serviceId: 'p3', label: 'Anna → nog-een' },
      { providerId: 'pr3', serviceId: 'p2', label: 'Cato → nieuw' },
      { providerId: 'pr3', serviceId: 'p3', label: 'Cato → nog-een' },
    ]);
    expect(p.preview.providerLinks).toEqual([
      'Anna → nieuw',
      'Anna → nog-een',
      'Cato → nieuw',
      'Cato → nog-een',
    ]);
    expect(p.links.some((l) => l.providerId === 'pr2')).toBe(false);
    expect(p.links.some((l) => l.serviceId === 's1' || l.serviceId === 'p1')).toBe(false);
  });

  it('never duplicates a link', () => {
    const keys = plan(s, t).links.map((l) => `${l.providerId}/${l.serviceId}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('adds none when the option is off, and none when nothing is new', () => {
    expect(plan(s, t, false).links).toEqual([]);
    expect(
      plan(source({ services: [svc('p1', 'fit')] }), target({ services: t.services, providers }))
        .links,
    ).toEqual([]);
  });
});

describe('preview', () => {
  it('reports source and staging counts per copied table and the media totals', () => {
    const s = source({
      blobs: [
        { mediaId: 'm1', bytes: 100 },
        { mediaId: 'm2', bytes: 50 },
      ],
    });
    s.stats.cms_pages = { count: 7, hash: 'h' };
    const t = target();
    t.counts.cms_pages = 3;
    const p = plan(s, t);
    expect(p.preview.source.cms_pages).toBe(7);
    expect(p.preview.current.cms_pages).toBe(3);
    expect(p.preview.media).toEqual({ files: 2, bytes: 150 });
    expect(Object.keys(p.preview.source).sort()).toEqual(COPIED_TABLES.map((x) => x.name).sort());
  });

  it('labels default-locale services by slug and others with the locale', () => {
    expect(serviceLabel('nl', 'fit')).toBe('fit');
    expect(serviceLabel('en', 'fit')).toBe('fit (en)');
  });

  it('keys for the staging hashes are the production natural keys', () => {
    const p = plan(
      source({
        services: [svc('p1', 'fit')],
        locations: [{ id: 'l1', name: 'Studio' }],
        settings: [{ locale: 'nl', key: 'site', vtype: 'object', vhash: 'x' }],
      }),
      target(),
    );
    expect(p.serviceKeys).toEqual([['nl', 'fit']]);
    expect(p.locationKeys).toEqual([['Studio']]);
    expect(p.settingKeys).toEqual([['nl', 'site']]);
  });
});
