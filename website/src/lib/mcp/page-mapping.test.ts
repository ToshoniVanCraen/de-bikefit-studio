import { describe, expect, it } from 'vitest';
import type { CmsBlock, CmsPage } from '@/db/cms-schema';
import { publishedSnapshotSchema, validateBlock } from '@/lib/cms/blocks';
import {
  firstDuplicate,
  hasUnpublishedChanges,
  mergePageMeta,
  slugProblem,
  stableStringify,
  toBlockJson,
  toPageDetail,
  toPageSummary,
} from './page-mapping';

const NOW = new Date('2026-12-01T10:00:00.000Z');

/** A richText block's data with every default spelled out. */
const BASE_DATA = { variant: 'default', eyebrow: '', title: '', html: '' };

function page(overrides: Partial<CmsPage> = {}): CmsPage {
  return {
    id: 'page-1',
    locale: 'nl',
    slug: 'bikefit',
    translationGroup: 'bikefit',
    title: 'Bikefit',
    kind: 'default',
    status: 'draft',
    publishedAt: null,
    publishedSnapshot: null,
    metaTitle: 'Meta titel',
    metaDescription: 'Meta beschrijving',
    canonicalOverride: null,
    ogTitle: null,
    ogDescription: null,
    ogImageMediaId: null,
    noIndex: false,
    structuredDataType: 'WebPage',
    structuredDataOverrides: { name: 'Bikefit' },
    updatedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function block(id: string, sortOrder: number, data?: Record<string, unknown>): CmsBlock {
  return {
    id,
    pageId: 'page-1',
    sortOrder,
    type: 'richText',
    data: data ?? { ...BASE_DATA },
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** Publishes the way `repo.publishPage()` freezes a page. */
function publish(source: CmsPage, blocks: CmsBlock[]): CmsPage {
  const normalised = blocks.map((b) => {
    const result = validateBlock(b.type, b.data);
    if (!result.ok) throw new Error(result.message);
    return { id: b.id, type: b.type, data: result.data };
  });
  const snapshot = publishedSnapshotSchema.parse({
    version: 1,
    locale: source.locale,
    slug: source.slug,
    translationGroup: source.translationGroup,
    title: source.title,
    kind: source.kind,
    publishedAt: NOW.toISOString(),
    seo: {
      metaTitle: source.metaTitle,
      metaDescription: source.metaDescription,
      canonicalOverride: source.canonicalOverride,
      ogTitle: source.ogTitle,
      ogDescription: source.ogDescription,
      ogImageMediaId: source.ogImageMediaId,
      noIndex: source.noIndex,
      structuredDataType: source.structuredDataType,
      structuredDataOverrides: source.structuredDataOverrides,
    },
    blocks: normalised,
  });
  return { ...source, status: 'published', publishedAt: NOW, publishedSnapshot: snapshot };
}

describe('toPageSummary / toPageDetail / toBlockJson', () => {
  it('serialises dates as ISO strings and adds the public path', () => {
    const summary = toPageSummary(page({ publishedAt: NOW }), '/bikefit');
    expect(summary).toMatchObject({
      id: 'page-1',
      path: '/bikefit',
      publishedAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(toPageSummary(page(), '/bikefit').publishedAt).toBeNull();
    expect(() => JSON.stringify(summary)).not.toThrow();
  });

  it('puts the SEO fields under `seo` and leaves the snapshot out', () => {
    const detail = toPageDetail(page({ publishedSnapshot: { big: 'snapshot' } }), '/bikefit');
    expect(detail.seo).toMatchObject({ metaTitle: 'Meta titel', structuredDataType: 'WebPage' });
    expect(detail).not.toHaveProperty('publishedSnapshot');
  });

  it('maps a block to id, type, order and data', () => {
    expect(toBlockJson(block('b1', 3))).toMatchObject({
      id: 'b1',
      type: 'richText',
      sortOrder: 3,
      updatedAt: '2026-12-01T10:00:00.000Z',
    });
  });
});

describe('mergePageMeta', () => {
  it('keeps every stored value when the patch is empty', () => {
    const existing = page({ canonicalOverride: 'https://example.test/x', ogTitle: 'OG' });
    expect(mergePageMeta(existing, {})).toEqual({
      title: 'Bikefit',
      slug: 'bikefit',
      kind: 'default',
      translationGroup: 'bikefit',
      metaTitle: 'Meta titel',
      metaDescription: 'Meta beschrijving',
      canonicalOverride: 'https://example.test/x',
      ogTitle: 'OG',
      ogDescription: null,
      ogImageMediaId: null,
      noIndex: false,
      structuredDataType: 'WebPage',
      structuredDataOverrides: { name: 'Bikefit' },
    });
  });

  it('changes only the given fields', () => {
    const merged = mergePageMeta(page(), { title: 'Nieuw', noIndex: true });
    expect(merged.title).toBe('Nieuw');
    expect(merged.noIndex).toBe(true);
    expect(merged.metaTitle).toBe('Meta titel');
    expect(merged.slug).toBe('bikefit');
  });

  it('clears a nullable field with null or an empty string', () => {
    const merged = mergePageMeta(page(), {
      metaTitle: null,
      metaDescription: '   ',
      structuredDataType: '',
      structuredDataOverrides: null,
    });
    expect(merged.metaTitle).toBeNull();
    expect(merged.metaDescription).toBeNull();
    expect(merged.structuredDataType).toBeNull();
    expect(merged.structuredDataOverrides).toBeNull();
  });

  it('trims text the way the admin form does', () => {
    expect(mergePageMeta(page(), { ogTitle: '  Titel  ' }).ogTitle).toBe('Titel');
  });
});

describe('slugProblem', () => {
  it.each(['', 'bikefit', 'bikefit/jeugd', 'a1-b2/c3'])('accepts %j', (slug) => {
    expect(slugProblem(slug)).toBeNull();
  });

  it.each(['Bikefit', 'bike fit', 'a//b', '-a', 'a-', 'a_b', 'a/../b', 'é', 'x'.repeat(121)])(
    'refuses %j',
    (slug) => {
      expect(slugProblem(slug)).not.toBeNull();
    },
  );
});

describe('firstDuplicate', () => {
  it('returns the first repeated id or null', () => {
    expect(firstDuplicate(['a', 'b', 'c'])).toBeNull();
    expect(firstDuplicate([])).toBeNull();
    expect(firstDuplicate(['a', 'b', 'b', 'a'])).toBe('b');
  });
});

describe('stableStringify', () => {
  it('ignores key order and undefined values', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 1, x: 2 }], c: undefined } })).toBe(
      stableStringify({ a: { c: undefined, d: [1, { x: 2, y: 1 }] }, b: 1 }),
    );
  });

  it('tells different values apart', () => {
    expect(stableStringify({ a: [1, 2] })).not.toBe(stableStringify({ a: [2, 1] }));
    expect(stableStringify({ a: null })).not.toBe(stableStringify({ a: 0 }));
  });
});

describe('hasUnpublishedChanges', () => {
  const blocks = [block('b1', 0), block('b2', 1)];

  it('is null for a page that is not published or has no readable snapshot', () => {
    expect(hasUnpublishedChanges(page(), blocks)).toBeNull();
    expect(
      hasUnpublishedChanges(page({ status: 'published', publishedSnapshot: { x: 1 } }), blocks),
    ).toBeNull();
  });

  it('is false right after publishing', () => {
    expect(hasUnpublishedChanges(publish(page(), blocks), blocks)).toBe(false);
  });

  it('is false when stored block data only lacks defaults', () => {
    const live = publish(page(), blocks);
    expect(hasUnpublishedChanges(live, [block('b1', 0, {}), block('b2', 1, {})])).toBe(false);
  });

  it('is true after a block edit', () => {
    const live = publish(page(), blocks);
    const edited = [block('b1', 0, { ...BASE_DATA, html: '<p>Nieuw</p>' }), blocks[1]];
    expect(hasUnpublishedChanges(live, edited)).toBe(true);
  });

  it('is true after adding, removing or reordering blocks', () => {
    const live = publish(page(), blocks);
    expect(hasUnpublishedChanges(live, [...blocks, block('b3', 2)])).toBe(true);
    expect(hasUnpublishedChanges(live, [blocks[0]])).toBe(true);
    expect(hasUnpublishedChanges(live, [blocks[1], blocks[0]])).toBe(true);
  });

  it('is true after a title, slug or SEO change', () => {
    const live = publish(page(), blocks);
    expect(hasUnpublishedChanges({ ...live, title: 'Anders' }, blocks)).toBe(true);
    expect(hasUnpublishedChanges({ ...live, slug: 'anders' }, blocks)).toBe(true);
    expect(hasUnpublishedChanges({ ...live, metaTitle: 'Anders' }, blocks)).toBe(true);
    expect(hasUnpublishedChanges({ ...live, noIndex: true }, blocks)).toBe(true);
  });
});
