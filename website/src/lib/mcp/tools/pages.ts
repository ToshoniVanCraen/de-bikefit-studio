import 'server-only';
import { z } from 'zod';
import { DEFAULT_LOCALE } from '@/db/cms-schema';
import { normalizeSlug } from '@/lib/cms/content';
import {
  createPage,
  deletePage,
  getPageForEdit,
  listPages,
  publicPathFor,
  publishPage,
  unpublishPage,
} from '@/lib/cms/repo';
import { listPageLocales, updatePageMeta } from '@/lib/cms/repo-admin';
import { findMedia } from '../media-lookup';
import {
  hasUnpublishedChanges,
  mergePageMeta,
  slugProblem,
  toBlockJson,
  toPageDetail,
  toPageSummary,
} from '../page-mapping';
import { defineTool, type McpTool, type McpToolResult } from '../types';

/**
 * Page tools. Thin wrappers over the library functions the admin's server
 * actions call (`repo.ts`, `repo-admin.ts`); the library keeps the permission
 * check, the audit entry and the cache bust.
 */

const pageNotFound: McpToolResult = {
  ok: false,
  message: 'Page not found. Use pages_list to find page ids.',
};

const pageId = z.string().min(1).describe('Page id, from pages_list.');
const locale = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Za-z]{2})?$/)
  .describe('Locale code. The site is Dutch only for now: "nl", the default.');

const pathOf = (page: { locale: string; slug: string }) => publicPathFor(page.locale, page.slug);

export const pagesTools: McpTool[] = [
  defineTool({
    name: 'pages_list',
    title: 'List pages',
    description:
      'Lists the pages of one locale (default "nl") with id, slug, public path, title, kind, status (draft or published) and timestamps. Also returns the locales that have pages. Read only.',
    scope: null,
    kind: 'read',
    input: z.object({ locale: locale.optional() }),
    run: async (input) => {
      const wanted = input.locale ?? DEFAULT_LOCALE;
      const [rows, locales] = await Promise.all([listPages(wanted), listPageLocales()]);
      return {
        ok: true,
        data: {
          locale: wanted,
          locales,
          pages: rows.map((row) => toPageSummary(row, pathOf(row))),
        },
      };
    },
  }),

  defineTool({
    name: 'page_get',
    title: 'Get page',
    description:
      'Returns one page with its metadata, SEO fields, status and the DRAFT blocks in order (id, type, sortOrder, data). hasUnpublishedChanges compares the draft with what is live: true or false for a published page, null for a page that is not published. Read only.',
    scope: null,
    kind: 'read',
    input: z.object({ pageId }),
    run: async (input) => {
      const found = await getPageForEdit(input.pageId);
      if (!found) return pageNotFound;
      return {
        ok: true,
        data: {
          page: toPageDetail(found.page, pathOf(found.page)),
          hasUnpublishedChanges: hasUnpublishedChanges(found.page, found.blocks),
          blocks: found.blocks.map(toBlockJson),
        },
      };
    },
  }),

  defineTool({
    name: 'page_create',
    title: 'Create page',
    description:
      'Creates a new DRAFT page with no blocks; nothing is visible to visitors until page_publish. The slug is the URL path without a leading slash ("bikefit", "bikefit/jeugd"; "" is the home page); the translationGroup defaults to the slug. Returns the page, including its id.',
    scope: 'content',
    kind: 'write',
    input: z.object({
      title: z.string().min(1).max(200).describe('Page title, in Dutch.'),
      slug: z
        .string()
        .max(120)
        .describe(
          'URL path without a leading slash, lower-case letters, digits and hyphens, "/" between segments. "" is the home page.',
        ),
      locale: locale.optional(),
      kind: z
        .string()
        .min(1)
        .max(40)
        .optional()
        .describe('Rendering template, for example "default" (the default), "home" or "landing".'),
      translationGroup: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe(
          'Links the same page across locales. Defaults to the slug ("home" for the home page).',
        ),
    }),
    run: async (input) => {
      const title = input.title.trim();
      if (!title) return { ok: false, message: 'Give the page a title.' };
      const slug = normalizeSlug(input.slug);
      const problem = slugProblem(slug);
      if (problem) return { ok: false, message: problem };

      const pageLocale = input.locale ?? DEFAULT_LOCALE;
      const translationGroup = input.translationGroup?.trim() || slug || 'home';

      // `createPage` checks the slug but not the translation group, which has a
      // unique index per locale: answer clearly instead of failing in the database.
      const existing = await listPages(pageLocale);
      if (existing.some((row) => row.slug === slug)) {
        return { ok: false, message: `Er bestaat al een pagina met het pad “/${slug}”.` };
      }
      if (existing.some((row) => row.translationGroup === translationGroup)) {
        return {
          ok: false,
          message: `De vertaalgroep “${translationGroup}” is al in gebruik in deze taal.`,
        };
      }

      const result = await createPage({
        locale: pageLocale,
        slug,
        title,
        kind: input.kind?.trim() || 'default',
        translationGroup,
      });
      if (!result.ok) return result;
      return { ok: true, data: { page: toPageDetail(result.data, pathOf(result.data)) } };
    },
  }),

  defineTool({
    name: 'page_update',
    title: 'Update page metadata and SEO',
    description:
      'Updates a page\'s title, slug, kind, translationGroup and SEO fields; an omitted field keeps its value and null clears a nullable one. Blocks are not touched. For a published page, title and SEO changes reach visitors with the next page_publish, but a changed slug takes effect at once and needs the "publish" scope.',
    scope: 'content',
    kind: 'write',
    input: z.object({
      pageId,
      title: z.string().min(1).max(200).optional().describe('New page title.'),
      slug: z
        .string()
        .max(120)
        .optional()
        .describe(
          'New URL path without a leading slash. Changing it on a page that is not a draft needs the "publish" scope.',
        ),
      kind: z.string().min(1).max(40).optional().describe('Rendering template, e.g. "default".'),
      translationGroup: z.string().max(120).optional().describe('Translation group key.'),
      metaTitle: z.string().max(200).nullable().optional().describe('SEO title; null clears.'),
      metaDescription: z
        .string()
        .max(400)
        .nullable()
        .optional()
        .describe('SEO description; null clears.'),
      canonicalOverride: z
        .string()
        .max(500)
        .nullable()
        .optional()
        .describe(
          'Canonical URL (a path or https:// URL); null clears. javascript:, data: and similar schemes are refused.',
        ),
      ogTitle: z.string().max(200).nullable().optional().describe('Open Graph title; null clears.'),
      ogDescription: z
        .string()
        .max(400)
        .nullable()
        .optional()
        .describe('Open Graph description; null clears.'),
      ogImageMediaId: z
        .string()
        .nullable()
        .optional()
        .describe('Media id (from media_list) for the Open Graph image; null clears.'),
      noIndex: z.boolean().optional().describe('true asks search engines not to index the page.'),
      structuredDataType: z
        .string()
        .nullable()
        .optional()
        .describe(
          'Schema.org type: none, WebPage, LocalBusiness, Service, FAQPage, AboutPage or ContactPage; null clears.',
        ),
      structuredDataOverrides: z
        .record(z.string(), z.unknown())
        .nullable()
        .optional()
        .describe('A JSON object merged into the structured data; null clears.'),
    }),
    run: async ({ pageId: id, ...patch }, context) => {
      const found = await getPageForEdit(id);
      if (!found) return pageNotFound;
      const current = found.page;

      let nextSlug: string | undefined;
      if (patch.slug !== undefined) {
        nextSlug = normalizeSlug(patch.slug);
        if (nextSlug !== current.slug) {
          const problem = slugProblem(nextSlug);
          if (problem) return { ok: false, message: problem };
          if (current.status !== 'draft' && !context.scopes.has('publish')) {
            return {
              ok: false,
              message:
                'Changing the slug of a page that is not a draft changes the live site at once and needs the "publish" scope on this token.',
            };
          }
        }
      }

      const mediaId = patch.ogImageMediaId?.trim();
      if (mediaId && mediaId !== current.ogImageMediaId) {
        const media = await findMedia(mediaId);
        if (!media || media.deletedAt) {
          return {
            ok: false,
            message: 'ogImageMediaId does not match a media item. Use media_list.',
          };
        }
      }

      const merged = mergePageMeta(current, { ...patch, slug: nextSlug });
      const result = await updatePageMeta(id, merged);
      if (!result.ok) return result;
      return { ok: true, data: { page: toPageDetail(result.data, pathOf(result.data)) } };
    },
  }),

  defineTool({
    name: 'page_publish',
    title: 'Publish page',
    description:
      'Publishes the page: the draft blocks and SEO are validated and frozen, and the page goes live on the public site at once. Fails with a "Publiceren geblokkeerd" message listing every invalid block, in which case nothing changes.',
    scope: 'publish',
    kind: 'write',
    input: z.object({ pageId }),
    run: async (input) => {
      const result = await publishPage(input.pageId);
      if (!result.ok) return result;
      return { ok: true, data: { page: toPageSummary(result.data, pathOf(result.data)) } };
    },
  }),

  defineTool({
    name: 'page_unpublish',
    title: 'Unpublish page',
    description:
      'Takes a published page offline at once: visitors get a 404 for its path. The page becomes a draft and its last published version is kept, so page_publish brings it back.',
    scope: 'publish',
    kind: 'write',
    input: z.object({ pageId }),
    run: async (input) => {
      const result = await unpublishPage(input.pageId);
      if (!result.ok) return result;
      return { ok: true, data: { page: toPageSummary(result.data, pathOf(result.data)) } };
    },
  }),

  defineTool({
    name: 'page_delete',
    title: 'Delete page',
    description:
      'PERMANENTLY deletes a page, its draft blocks and its published version. There is no trash: it can only be restored from a database backup. A page that is not a draft also needs the "publish" scope, because deleting it takes it off the live site at once.',
    scope: 'content',
    kind: 'destructive',
    input: z.object({
      pageId,
      confirm: z.literal(true).describe('Must be true: confirms the page is deleted permanently.'),
    }),
    run: async (input, context) => {
      const found = await getPageForEdit(input.pageId);
      if (!found) return pageNotFound;
      if (found.page.status !== 'draft' && !context.scopes.has('publish')) {
        return {
          ok: false,
          message:
            'Deleting a page that is not a draft takes it off the live site and needs the "publish" scope on this token.',
        };
      }
      const result = await deletePage(input.pageId);
      if (!result.ok) return result;
      return {
        ok: true,
        data: { deleted: { id: found.page.id, path: pathOf(found.page), title: found.page.title } },
      };
    },
  }),
];
