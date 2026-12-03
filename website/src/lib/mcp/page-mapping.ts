import type { CmsBlock, CmsPage } from '@/db/cms-schema';
import { pageSeoSchema, publishedSnapshotSchema, validateBlock } from '@/lib/cms/blocks';
import type { UpdatePageMetaInput } from '@/lib/cms/repo-admin';

/**
 * Pure mapping for the page tools (`tools/pages.ts`): JSON-safe output shapes,
 * the read-merge for partial page updates and the "has this page changed since
 * it was published" comparison. No database, cookies or Next runtime.
 */

const iso = (value: Date | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

// ---------------------------------------------------------------------------
// Output shapes
// ---------------------------------------------------------------------------

export type PageSummaryRow = Pick<
  CmsPage,
  'id' | 'locale' | 'slug' | 'translationGroup' | 'title' | 'kind' | 'status' | 'noIndex'
> & { publishedAt: Date | null; updatedAt: Date };

export function toPageSummary(row: PageSummaryRow, path: string) {
  return {
    id: row.id,
    locale: row.locale,
    slug: row.slug,
    path,
    translationGroup: row.translationGroup,
    title: row.title,
    kind: row.kind,
    status: row.status,
    publishedAt: iso(row.publishedAt),
    updatedAt: iso(row.updatedAt),
    noIndex: row.noIndex,
  };
}

export function toPageDetail(page: CmsPage, path: string) {
  return {
    ...toPageSummary(page, path),
    seo: {
      metaTitle: page.metaTitle,
      metaDescription: page.metaDescription,
      canonicalOverride: page.canonicalOverride,
      ogTitle: page.ogTitle,
      ogDescription: page.ogDescription,
      ogImageMediaId: page.ogImageMediaId,
      noIndex: page.noIndex,
      structuredDataType: page.structuredDataType,
      structuredDataOverrides: page.structuredDataOverrides,
    },
  };
}

export function toBlockJson(block: CmsBlock) {
  return {
    id: block.id,
    type: block.type,
    sortOrder: block.sortOrder,
    data: block.data,
    updatedAt: iso(block.updatedAt),
  };
}

// ---------------------------------------------------------------------------
// Partial update (read-merge-write)
// ---------------------------------------------------------------------------

/** What `page_update` accepts: an omitted field keeps its value, `null` clears (where allowed). */
export type PageMetaPatch = {
  title?: string;
  slug?: string;
  kind?: string;
  translationGroup?: string;
  metaTitle?: string | null;
  metaDescription?: string | null;
  canonicalOverride?: string | null;
  ogTitle?: string | null;
  ogDescription?: string | null;
  ogImageMediaId?: string | null;
  noIndex?: boolean;
  structuredDataType?: string | null;
  structuredDataOverrides?: Record<string, unknown> | null;
};

/** The admin form turns an empty text field into `null`; an agent sending "" means the same. */
const textOrNull = (value: string | null): string | null => {
  if (value === null) return null;
  return value.trim() === '' ? null : value.trim();
};

/**
 * Merges `patch` onto the stored page into the full input `updatePageMeta()`
 * wants (which treats every key as authoritative). Pure.
 */
export function mergePageMeta(
  existing: Pick<
    CmsPage,
    | 'slug'
    | 'title'
    | 'kind'
    | 'translationGroup'
    | 'metaTitle'
    | 'metaDescription'
    | 'canonicalOverride'
    | 'ogTitle'
    | 'ogDescription'
    | 'ogImageMediaId'
    | 'noIndex'
    | 'structuredDataType'
    | 'structuredDataOverrides'
  >,
  patch: PageMetaPatch,
): UpdatePageMetaInput {
  const pick = <T>(next: T | undefined, current: T): T => (next === undefined ? current : next);
  const text = (next: string | null | undefined, current: string | null): string | null =>
    next === undefined ? current : textOrNull(next);

  return {
    title: pick(patch.title, existing.title),
    slug: pick(patch.slug, existing.slug),
    kind: pick(patch.kind, existing.kind),
    translationGroup: pick(patch.translationGroup, existing.translationGroup),
    metaTitle: text(patch.metaTitle, existing.metaTitle),
    metaDescription: text(patch.metaDescription, existing.metaDescription),
    canonicalOverride: text(patch.canonicalOverride, existing.canonicalOverride),
    ogTitle: text(patch.ogTitle, existing.ogTitle),
    ogDescription: text(patch.ogDescription, existing.ogDescription),
    ogImageMediaId: text(patch.ogImageMediaId, existing.ogImageMediaId),
    noIndex: pick(patch.noIndex, existing.noIndex),
    structuredDataType: text(patch.structuredDataType, existing.structuredDataType),
    structuredDataOverrides: pick(patch.structuredDataOverrides, existing.structuredDataOverrides),
  };
}

// ---------------------------------------------------------------------------
// Slugs (API only: the admin form accepts any text, an agent gets a stricter rule)
// ---------------------------------------------------------------------------

const SLUG_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `null` when `slug` (already without surrounding slashes) is empty (home) or a clean path. */
export function slugProblem(slug: string): string | null {
  if (slug === '') return null;
  if (slug.length > 120) return 'The slug is too long (max 120 characters).';
  const clean = slug.split('/').every((segment) => SLUG_SEGMENT.test(segment));
  return clean
    ? null
    : 'The slug may only contain lower-case letters, digits and hyphens, with "/" between segments (for example "bikefit/jeugd"). Use "" for the home page.';
}

/** The first id that appears more than once, or `null`. */
export function firstDuplicate(ids: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Unpublished changes
// ---------------------------------------------------------------------------

/** Key-sorted JSON, so two equal values compare equal whatever order jsonb returned the keys in. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${entries.join(',')}}`;
}

type PageForComparison = Pick<
  CmsPage,
  | 'status'
  | 'publishedSnapshot'
  | 'locale'
  | 'slug'
  | 'translationGroup'
  | 'title'
  | 'kind'
  | 'metaTitle'
  | 'metaDescription'
  | 'canonicalOverride'
  | 'ogTitle'
  | 'ogDescription'
  | 'ogImageMediaId'
  | 'noIndex'
  | 'structuredDataType'
  | 'structuredDataOverrides'
>;

/**
 * Whether the draft differs from what is live: title, slug, kind, translation
 * group, SEO or the ordered blocks (id, type, data) against the frozen
 * snapshot. Draft block data is normalised through the block schema first (the
 * same step publishing applies), so stored data that merely lacks a default is
 * not reported as a change.
 *
 * `null` when it cannot be said: the page is not published, or its snapshot
 * cannot be read.
 */
export function hasUnpublishedChanges(
  page: PageForComparison,
  blocks: ReadonlyArray<Pick<CmsBlock, 'id' | 'type' | 'data'>>,
): boolean | null {
  if (page.status !== 'published') return null;
  const snapshot = publishedSnapshotSchema.safeParse(page.publishedSnapshot);
  if (!snapshot.success) return null;
  const live = snapshot.data;

  const seo = pageSeoSchema.parse({
    metaTitle: page.metaTitle,
    metaDescription: page.metaDescription,
    canonicalOverride: page.canonicalOverride,
    ogTitle: page.ogTitle,
    ogDescription: page.ogDescription,
    ogImageMediaId: page.ogImageMediaId,
    noIndex: page.noIndex,
    structuredDataType: page.structuredDataType,
    structuredDataOverrides: page.structuredDataOverrides,
  });

  const draft = {
    locale: page.locale,
    slug: page.slug,
    translationGroup: page.translationGroup,
    title: page.title,
    kind: page.kind,
    seo,
    blocks: blocks.map((block) => {
      const validated = validateBlock(block.type, block.data);
      return { id: block.id, type: block.type, data: validated.ok ? validated.data : block.data };
    }),
  };
  const published = {
    locale: live.locale,
    slug: live.slug,
    translationGroup: live.translationGroup,
    title: live.title,
    kind: live.kind,
    seo: live.seo,
    blocks: live.blocks.map((block) => ({ id: block.id, type: block.type, data: block.data })),
  };
  return stableStringify(draft) !== stableStringify(published);
}
