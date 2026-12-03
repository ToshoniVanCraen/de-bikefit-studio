/**
 * Self-test section 22, the fixture ("Refresh staging from production",
 * `src/lib/content-refresh`): two realistically seeded throwaway PGlite
 * databases that stand for production (read only) and for staging (the
 * target), both migrated with the real `./drizzle` folder.
 *
 * Strategy: the migrations run ONCE; the two seeded databases are dumped as
 * templates and every scenario opens its own pair from them (a clone is
 * ~5x faster than migrating again). The databases are in memory: nothing on
 * disk to clean up, nothing to gitignore. They are separate from the
 * self-test's own database (`.pglite-selftest/`), so a refresh, which replaces
 * all pages and offerings, can never disturb another section.
 *
 * Everything in the fixture is an obvious fake: ids start with `u-p-`/`u-s-`
 * (production / staging), e-mail addresses end in `@example.test`, and the
 * strings that must never reach an audit row or a backup are marked
 * `GEHEIM-` so the checks can search for them.
 */
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { pgliteContentSql, readOnlySource, type ContentSql } from '@/lib/content-refresh/executor';
import {
  SECRETS,
  ins,
  json,
  seedNeverTouched,
  type Side,
} from './content-refresh-fixture-never.mjs';

export { SECRETS, type Side };

export type Dump = Awaited<ReturnType<PGlite['dumpDataDir']>>;
export type Templates = { prod: Dump; stg: Dump };

/** Deterministic distinct bytes, including 0x00 and 0xFF. */
export function bytes(length: number, seed: number): Buffer {
  return Buffer.from(Array.from({ length }, (_, i) => (i * 31 + seed * 7 + (i >> 3)) % 256));
}

/** A migrated, empty database. */
export async function migratedDump(): Promise<Dump> {
  const db = new PGlite();
  await migrate(drizzle(db), { migrationsFolder: './drizzle' });
  const dump = await db.dumpDataDir('none');
  await db.close();
  return dump;
}

export async function openDump(dump: Dump): Promise<PGlite> {
  const db = new PGlite({ loadDataDir: dump });
  await db.waitReady;
  return db;
}

/** What is common to both sides and what differs; see the numbered notes in the section. */
export async function seed(db: PGlite, side: Side): Promise<void> {
  const prod = side === 'prod';
  const p = prod ? 'p' : 's';

  // users (never copied): different on both sides
  for (const [suffix, role] of [
    ['admin', 'admin'],
    ['prov', 'provider'],
    ...(prod ? [] : [['editor', 'provider']]),
  ] as const) {
    await ins(db, 'cms_users', {
      id: `u-${p}-${suffix}`,
      email: `${suffix}-${p}@example.test`,
      name: `Fake ${suffix} ${p}`,
      role,
      password_hash: `${SECRETS.passwordHash}-${p}-${suffix}`,
    });
  }
  const admin = `u-${p}-admin`;

  // locations: "Studio Gent" matches by name; one is only on production, one only on staging
  await ins(db, 'cms_locations', {
    id: `loc-${p}1`,
    name: 'Studio Gent',
    kind: 'studio',
    address_lines: json([`Teststraat ${prod ? 1 : 99}`]),
    city: prod ? 'Gent' : 'Oudestad',
    is_default: true,
    updated_at: '2026-11-01T10:00:00.123456Z',
  });
  if (prod) {
    await ins(db, 'cms_locations', { id: 'loc-p2', name: 'Fit aan huis', kind: 'customer' });
  } else {
    await ins(db, 'cms_locations', { id: 'loc-s9', name: 'Kantoor', kind: 'studio' });
  }

  // services: two match by slug+locale, production has two new ones (one only by locale), staging one of its own
  await ins(db, 'cms_services', {
    id: `svc-${p}1`,
    locale: 'nl',
    slug: 'bikefit-volwassene',
    name: prod ? 'Bikefit volwassene' : 'Oude naam',
    description: '',
    duration_minutes: 90,
    price_cents: prod ? 15000 : 12000,
    location_id: `loc-${p}1`,
    created_by: admin,
    updated_at: '2026-11-02T09:00:00.654321Z',
  });
  await ins(db, 'cms_services', {
    id: `svc-${p}2`,
    locale: 'nl',
    slug: 'jeugdfit',
    name: 'Jeugdfit',
    duration_minutes: 60,
    price_cents: 9000,
    requires_guardian: !prod,
  });
  if (prod) {
    await ins(db, 'cms_services', {
      id: 'svc-p3',
      locale: 'nl',
      slug: 'nieuw',
      name: 'Nieuwe dienst',
      duration_minutes: 30,
      location_id: 'loc-p2',
      created_by: admin,
    });
    await ins(db, 'cms_services', {
      id: 'svc-p4',
      locale: 'en',
      slug: 'jeugdfit',
      name: 'Youth fit',
      duration_minutes: 60,
    });
  } else {
    await ins(db, 'cms_services', {
      id: 'svc-s9',
      locale: 'nl',
      slug: 'oud',
      name: 'Oude dienst',
      duration_minutes: 30,
    });
  }

  // media with real bytes (and one external file without bytes on production)
  const blobs: [string, number, number][] = prod
    ? [
        ['m-p1', 96, 1],
        ['m-p2', 300, 2],
      ]
    : [
        ['m-s1', 64, 3],
        ['m-s2', 10, 4],
      ];
  for (const [id, size, salt] of blobs) {
    await ins(db, 'cms_media', {
      id,
      filename: `${id}.png`,
      mime: 'image/png',
      size_bytes: size,
      alt: json({ nl: `Alt ${id}` }),
      storage: 'db',
      created_by: admin,
      created_at: '2026-10-05T12:00:00.111222Z',
    });
    await ins(db, 'cms_media_blobs', {
      media_id: id,
      data: bytes(size, salt),
      created_at: '2026-10-05T12:00:01.333444Z',
    });
  }
  if (prod) {
    await ins(db, 'cms_media', {
      id: 'm-p3',
      filename: 'extern.jpg',
      mime: 'image/jpeg',
      size_bytes: 1,
      alt: json({}),
      storage: 'url',
      url: 'https://example.test/extern.jpg',
    });
  }

  // pages and blocks
  await ins(db, 'cms_pages', {
    id: `pg-${p}1`,
    locale: 'nl',
    slug: '',
    translation_group: 'home',
    title: prod ? SECRETS.pageTitle : SECRETS.stagingTitle,
    kind: 'home',
    status: 'published',
    published_at: '2026-10-01T08:00:00.987654Z',
    published_snapshot: json({ blocks: [{ type: 'hero', n: 1.0, big: 12345678901234567890 }] }),
    og_image_media_id: `m-${p}1`,
    updated_by: admin,
    meta_title: prod ? 'Meta é€ "x"' : null,
  });
  await ins(db, 'cms_pages', {
    id: `pg-${p}2`,
    locale: 'nl',
    slug: prod ? 'bikefit' : 'alleen-staging',
    translation_group: prod ? 'bikefit' : 'alleen-staging',
    title: 'Pagina twee',
    status: 'draft',
  });
  if (prod) {
    await ins(db, 'cms_pages', {
      id: 'pg-p3',
      locale: 'nl',
      slug: 'contact',
      translation_group: 'contact',
      title: 'Contact',
      status: 'published',
      published_at: '2026-10-02T08:00:00Z',
      published_snapshot: json({ blocks: [] }),
    });
  }
  const blockCount = prod ? 5 : 2;
  for (let i = 0; i < blockCount; i += 1) {
    await ins(db, 'cms_blocks', {
      id: `bl-${p}${i + 1}`,
      page_id: i < 3 ? `pg-${p}1` : `pg-${p}2`,
      sort_order: i,
      type: i === 0 ? 'hero' : 'text',
      data: json({
        body: `${prod ? SECRETS.blockText : 'Staging-tekst'} ${i}`,
        a: [1, 2, { b: null }],
      }),
    });
  }
  await ins(db, 'cms_navigation', {
    id: `nav-${p}1`,
    locale: 'nl',
    menu_key: 'main',
    items: json([{ label: prod ? 'Home' : 'Start', href: '/' }]),
    updated_by: admin,
  });
  if (prod) {
    await ins(db, 'cms_navigation', {
      id: 'nav-p2',
      locale: 'nl',
      menu_key: 'footer',
      items: json([{ label: 'Contact', href: '/contact' }]),
    });
  }
  for (let i = 0; i < (prod ? 2 : 1); i += 1) {
    await ins(db, 'cms_redirects', {
      id: `rd-${p}${i + 1}`,
      from_path: `/oud-${p}-${i}`,
      to_path: '/nieuw',
    });
  }

  // offerings with variants and add-ons; `of-shared` has the same id on both sides
  await ins(db, 'cms_offerings', {
    id: 'of-shared',
    locale: 'nl',
    slug: 'bikefit',
    title: prod ? 'Bikefit (productie)' : 'Bikefit (staging)',
    page_id: `pg-${p}1`,
    contents: json(['a', 'b']),
    image: json({ mediaId: `m-${p}1`, alt: '' }),
    updated_by: admin,
  });
  await ins(db, 'cms_offerings', {
    id: `of-${p}2`,
    locale: 'nl',
    slug: 'extra',
    title: 'Extra',
    is_addon: true,
    sold_alone: false,
    addon_minutes: 15,
    addon_options: json([{ label: 'Kort', minutes: 10 }]),
  });
  if (prod) {
    await ins(db, 'cms_offerings', { id: 'of-p3', locale: 'nl', slug: 'jeugd', title: 'Jeugd' });
  }
  await ins(db, 'cms_offering_variants', {
    offering_id: 'of-shared',
    audience: 'adult',
    service_id: `svc-${p}1`,
    price_cents: prod ? 15000 : 12000,
  });
  if (prod) {
    await ins(db, 'cms_offering_variants', {
      offering_id: 'of-shared',
      audience: 'youth',
      service_id: 'svc-p2',
    });
    await ins(db, 'cms_offering_variants', {
      offering_id: 'of-p3',
      audience: 'youth',
      service_id: 'svc-p3',
      price_cents: 5000,
    });
  }
  await ins(db, 'cms_offering_addons', {
    offering_id: 'of-shared',
    addon_id: `of-${p}2`,
    sort_order: 0,
  });

  // settings: `site` differs, `seo` has a staging-only field, `analytics` differs on both sides,
  // `mystery` is production-only and not allowlisted, `stagingonly` and `rules` are staging-only
  await ins(db, 'cms_site_settings', {
    locale: 'nl',
    key: 'site',
    value: json({ name: prod ? 'Productie' : 'Staging' }),
    updated_by: admin,
    updated_at: '2026-09-01T00:00:00.555666Z',
  });
  await ins(db, 'cms_site_settings', {
    locale: 'nl',
    key: 'seo',
    value: json(
      prod ? { allowIndexing: true, title: 'T' } : { allowIndexing: true, alleenStaging: 'x' },
    ),
  });
  await ins(db, 'cms_site_settings', {
    locale: 'nl',
    key: 'analytics',
    value: json({ id: `${SECRETS.analytics}-${p}` }),
  });
  if (prod) {
    await ins(db, 'cms_site_settings', {
      locale: 'nl',
      key: 'contact',
      value: json({ email: 'productie@example.test' }),
    });
    await ins(db, 'cms_site_settings', { locale: 'nl', key: 'mystery', value: json({ x: 1 }) });
  } else {
    await ins(db, 'cms_site_settings', { locale: 'nl', key: 'stagingonly', value: json({ x: 2 }) });
    await ins(db, 'cms_site_settings', { locale: 'nl', key: 'rules', value: json({ r: 1 }) });
  }

  await seedNeverTouched(db, side);
}

/** The two seeded databases as templates (one migration run, two dumps). */
export async function buildTemplates(): Promise<Templates> {
  const base = await migratedDump();
  const out: Partial<Templates> = {};
  for (const side of ['prod', 'stg'] as const) {
    const db = await openDump(base);
    await seed(db, side);
    out[side] = await db.dumpDataDir('none');
    await db.close();
  }
  return out as Templates;
}

export type World = {
  prod: PGlite;
  stg: PGlite;
  /** Staging as the engine sees it. */
  target: ContentSql;
  /** Production as the engine sees it: read only, every statement sent is logged. */
  source: ContentSql;
  /** Production without the read-only wrapper (for tampering wrappers that are wrapped again). */
  rawSource: ContentSql;
  /** Every statement text sent to the source. */
  log: string[];
  close(): Promise<void>;
};

export type Tweak = {
  prod?: (db: PGlite) => Promise<void>;
  stg?: (db: PGlite) => Promise<void>;
};

export async function openWorld(templates: Templates, tweak: Tweak = {}): Promise<World> {
  const prod = await openDump(templates.prod);
  const stg = await openDump(templates.stg);
  await tweak.prod?.(prod);
  await tweak.stg?.(stg);
  const raw = pgliteContentSql(prod);
  const log: string[] = [];
  const rawSource: ContentSql = {
    query: (text, params) => {
      log.push(text);
      return raw.query(text, params);
    },
    atomic: (statements, options) => {
      for (const s of statements) log.push(s.text);
      return raw.atomic(statements, options);
    },
  };
  return {
    prod,
    stg,
    target: pgliteContentSql(stg),
    source: readOnlySource(rawSource),
    rawSource,
    log,
    close: async () => {
      await prod.close();
      await stg.close();
    },
  };
}
