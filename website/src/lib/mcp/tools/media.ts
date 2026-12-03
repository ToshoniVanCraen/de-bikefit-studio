import 'server-only';
import { z } from 'zod';
import { DEFAULT_LOCALE } from '@/db/cms-schema';
import { UPLOAD_MAX_BYTES } from '@/lib/cms/actions/media-limits';
import { createMedia, deleteMedia, listMedia, restoreMedia, updateMediaAlt } from '@/lib/cms/repo';
import { findMedia, toMediaJson } from '../media-lookup';
import { decodeBase64Strict, looksLikeSvg, safeMediaFilename, sniffImage } from '../media-sniff';
import { defineTool, type McpTool, type McpToolResult } from '../types';

/**
 * Media tools. Bytes never leave the server: lists return metadata and the
 * public URL path. Uploads are decoded strictly and typed by their content.
 */

/**
 * Largest image an agent may upload (decoded bytes). The platform's request
 * body limit is about 4.5 MB, this endpoint reads at most 4 MB
 * (`MCP_MAX_BODY_BYTES`) and base64 adds a third, so 2.5 MB of image is what
 * fits in one JSON-RPC request with room for the envelope. Bigger files go through
 * Beheer → Media. Never above the admin's own `UPLOAD_MAX_BYTES`.
 */
export const MCP_UPLOAD_MAX_BYTES = Math.min(2.5 * 1024 * 1024, UPLOAD_MAX_BYTES);

const mediaNotFound: McpToolResult = {
  ok: false,
  message: 'Media item not found. Use media_list (with includeDeleted) to find ids.',
};

const mediaId = z.string().min(1).describe('Media id, from media_list.');
const localeCode = z
  .string()
  .regex(/^[a-z]{2,3}(-[A-Za-z]{2})?$/)
  .describe('Locale of the alt text. Default "nl".');

export const mediaTools: McpTool[] = [
  defineTool({
    name: 'media_list',
    title: 'List media',
    description:
      "Lists media library items, newest first: id, filename, mimeType, sizeBytes, width, height, alt text per locale, the public URL path and deletedAt. Never returns image bytes. Use an item's id as mediaId in image fields of blocks. Read only.",
    scope: null,
    kind: 'read',
    input: z.object({
      includeDeleted: z
        .boolean()
        .optional()
        .describe('Also list soft-deleted items (they have deletedAt set). Default false.'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('Page size, default 50, max 200.'),
      offset: z.number().int().min(0).optional().describe('Items to skip, default 0.'),
    }),
    run: async (input) => {
      const limit = input.limit ?? 50;
      const offset = input.offset ?? 0;
      const rows = await listMedia(input.includeDeleted ?? false);
      return {
        ok: true,
        data: {
          total: rows.length,
          offset,
          hasMore: offset + limit < rows.length,
          media: rows.slice(offset, offset + limit).map(toMediaJson),
        },
      };
    },
  }),

  defineTool({
    name: 'media_upload',
    title: 'Upload image',
    description: `Uploads one image (JPEG, PNG, WebP or AVIF, at most ${MCP_UPLOAD_MAX_BYTES / 1024 / 1024} MB) given as base64, and returns the media item with its id. The type is detected from the bytes. SVG is not accepted here: upload SVG in Beheer → Media. Larger files also go through Beheer → Media. The image is available in the library at once but only shows on the site where a published block uses it.`,
    scope: 'content',
    kind: 'write',
    input: z.object({
      filename: z
        .string()
        .min(1)
        .max(500)
        .describe(
          'File name, for example "rutger-bikefit.jpg". Only the last path segment is kept.',
        ),
      dataBase64: z
        .string()
        .min(1)
        .describe(
          'The image bytes as standard base64 in one unbroken string, without a "data:" prefix.',
        ),
      alt: z
        .string()
        .max(500)
        .optional()
        .describe(
          'Dutch alt text describing the image for people who cannot see it. Optional (as in the admin) but strongly recommended: pages use it as the default alt text. Leave it out only for purely decorative images.',
        ),
    }),
    run: async (input) => {
      const decoded = decodeBase64Strict(input.dataBase64, MCP_UPLOAD_MAX_BYTES);
      if (!decoded.ok) {
        return {
          ok: false,
          message:
            decoded.reason === 'tooLarge'
              ? `The image is larger than ${MCP_UPLOAD_MAX_BYTES / 1024 / 1024} MB. Upload larger files in Beheer → Media.`
              : decoded.reason,
        };
      }

      const sniffed = sniffImage(decoded.bytes);
      if (!sniffed) {
        return {
          ok: false,
          message: looksLikeSvg(decoded.bytes)
            ? 'SVG is not accepted through the API: upload SVG in Beheer → Media.'
            : 'Unrecognised image format. Only JPEG, PNG, WebP and AVIF are accepted.',
        };
      }

      const alt = input.alt?.trim();
      const result = await createMedia({
        filename: safeMediaFilename(input.filename, sniffed.extension),
        mimeType: sniffed.mimeType,
        data: decoded.bytes,
        width: sniffed.width,
        height: sniffed.height,
        alt: alt ? { [DEFAULT_LOCALE]: alt } : {},
      });
      if (!result.ok) return result;
      return { ok: true, data: { media: toMediaJson(result.data) } };
    },
  }),

  defineTool({
    name: 'media_update_alt',
    title: 'Update alt text',
    description:
      'Sets the alt text of a media item for one locale (default "nl"); alt texts of other locales are kept. An empty alt removes the text for that locale. Takes effect at once wherever an image block falls back to the media item\'s own alt text.',
    scope: 'content',
    kind: 'write',
    input: z.object({
      mediaId,
      alt: z.string().max(500).describe('Alt text in the given locale; "" clears it.'),
      locale: localeCode.optional(),
    }),
    run: async (input) => {
      const media = await findMedia(input.mediaId);
      if (!media) return mediaNotFound;

      const locale = input.locale ?? DEFAULT_LOCALE;
      const next = { ...media.alt };
      const alt = input.alt.trim();
      if (alt) next[locale] = alt;
      else delete next[locale];

      const result = await updateMediaAlt(media.id, next);
      if (!result.ok) return result;
      return { ok: true, data: { media: toMediaJson({ ...media, alt: next }) } };
    },
  }),

  defineTool({
    name: 'media_delete',
    title: 'Delete media',
    description:
      'Soft-deletes a media item: it disappears from the library and stops being served on the site at once, including on published pages that use it. The bytes are kept and media_restore brings it back.',
    scope: 'content',
    kind: 'write',
    input: z.object({ mediaId }),
    run: async (input) => {
      const media = await findMedia(input.mediaId);
      if (!media) return mediaNotFound;
      if (media.deletedAt) {
        return { ok: true, data: { media: toMediaJson(media), changed: false } };
      }
      const result = await deleteMedia(media.id);
      if (!result.ok) return result;
      return {
        ok: true,
        data: { media: toMediaJson({ ...media, deletedAt: new Date() }), changed: true },
      };
    },
  }),

  defineTool({
    name: 'media_restore',
    title: 'Restore media',
    description:
      'Restores a soft-deleted media item to the library; it is served on the site again at once.',
    scope: 'content',
    kind: 'write',
    input: z.object({ mediaId }),
    run: async (input) => {
      const media = await findMedia(input.mediaId);
      if (!media) return mediaNotFound;
      if (!media.deletedAt) {
        return { ok: true, data: { media: toMediaJson(media), changed: false } };
      }
      const result = await restoreMedia(media.id);
      if (!result.ok) return result;
      return {
        ok: true,
        data: { media: toMediaJson({ ...media, deletedAt: null }), changed: true },
      };
    },
  }),
];
