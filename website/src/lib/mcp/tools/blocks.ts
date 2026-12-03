import 'server-only';
import { z } from 'zod';
import {
  sanitizeBlockData,
  RICH_TEXT_ALLOWED_SCHEMES,
  RICH_TEXT_ALLOWED_TAGS,
} from '@/lib/cms/actions/sanitize';
import {
  BLOCK_TYPES,
  defaultDataFor,
  getBlockDefinition,
  imageRefSchema,
  linkSchema,
  validateBlock,
  type BlockType,
} from '@/lib/cms/blocks';
import { addBlock, deleteBlock, getPageForEdit, reorderBlocks, updateBlock } from '@/lib/cms/repo';
import { COPY_TOKEN_HELP } from '@/lib/studio/copy-token-catalogue';
import { describeSchema } from '../json-schema';
import { firstDuplicate, toBlockJson } from '../page-mapping';
import { defineTool, type McpTool, type McpToolResult } from '../types';

/**
 * Block tools. Blocks belong to a page's DRAFT; nothing here changes the live
 * site until `page_publish`. The library (`repo.ts`) sanitises and validates
 * every block write, so a tool that writes block data cannot store anything the
 * admin editor could not.
 */

const pageNotFound: McpToolResult = {
  ok: false,
  message: 'Page not found. Use pages_list to find page ids.',
};

const blockType = z
  .enum(BLOCK_TYPES as [BlockType, ...BlockType[]])
  .describe('Block type, from block_types_list.');
const blockData = z
  .record(z.string(), z.unknown())
  .describe('The block data object. Its shape is block_type_get(type).dataSchema.');

const BLOCK_NOTES: readonly string[] = [
  'Content is Dutch (Belgium), informal "je". Block data is a draft until page_publish.',
  'block_update REPLACES the whole data object: send every field you want to keep (read the current data with page_get first). Omitted optional fields fall back to their defaults and unknown fields are dropped, so check the data in the response.',
  `Rich text: a field named "html" holds HTML that is sanitised on save to these tags only: ${RICH_TEXT_ALLOWED_TAGS.join(', ')}. Links (a) keep href, title, rel and target; href may be http, https, mailto or tel (${RICH_TEXT_ALLOWED_SCHEMES.join(', ')}), a relative path (/pagina) or an anchor (#id). target="_blank" gets rel="noopener noreferrer". Other tags are removed (their text stays), scripts, styles and iframes are removed with their content, attributes other than the link ones are removed, and empty p, h2, h3 and h4 elements are dropped. Every other string field is plain text, not HTML.`,
  "Images are references: see shapes.image. Prefer mediaId (an id from media_list, uploaded with media_upload); url is only for assets outside the media library such as /brand/... files. alt is a per-image override that falls back to the media item's own alt text; set decorative to true (and leave alt empty) for purely decorative images.",
  'Links are objects: see shapes.link. href is an internal path (/bikefit), an anchor (#contact), a tel: URI or an absolute https:// URL; set external to true for links that leave the site.',
  'Fields named href, url, mapEmbedUrl, phoneHref and website must not start with javascript:, data:, vbscript: or file: (the save is refused).',
  'Facts such as prices, durations, the phone number, the address, company details and follow-up periods must be written as copy tokens ({{prijs:...}}, {{duur:...}}, {{telefoon}}, ...), never typed. Every string of a block is resolved at render time; see copy_tokens_list.',
];

export const blocksTools: McpTool[] = [
  defineTool({
    name: 'block_types_list',
    title: 'List block types',
    description:
      'Lists every block type a page can contain with its label, description and an editor hint. Use block_type_get for the data shape of one type. Read only.',
    scope: null,
    kind: 'read',
    input: z.object({}),
    run: async () => ({
      ok: true,
      data: {
        blockTypes: BLOCK_TYPES.map((type) => {
          const definition = getBlockDefinition(type);
          return {
            type,
            label: definition.label,
            description: definition.description,
            editorHint: definition.editorHint ?? null,
          };
        }),
      },
    }),
  }),

  defineTool({
    name: 'block_type_get',
    title: 'Get block type',
    description:
      'Returns one block type: label, description, editor hint, the JSON Schema of its data, its default data, the shapes of image and link fields and the rules an agent must follow (rich text sanitising, copy tokens). Read this before writing block data. Read only.',
    scope: null,
    kind: 'read',
    input: z.object({ type: blockType }),
    run: async (input) => {
      const definition = getBlockDefinition(input.type);
      return {
        ok: true,
        data: {
          type: input.type,
          label: definition.label,
          description: definition.description,
          editorHint: definition.editorHint ?? null,
          dataSchema: describeSchema(definition.schema),
          defaultData: defaultDataFor(input.type),
          shapes: { image: describeSchema(imageRefSchema), link: describeSchema(linkSchema) },
          notes: BLOCK_NOTES,
        },
      };
    },
  }),

  defineTool({
    name: 'copy_tokens_list',
    title: 'List copy tokens',
    description:
      'Lists the copy tokens such as {{telefoon}} and {{prijs:<aanbod>}} with what each prints. Facts like prices, durations, the phone number, the address, company details and follow-up periods must be written as tokens in page, block and SEO text, never typed: the site fills them in from their master at render time. Read only.',
    scope: null,
    kind: 'read',
    input: z.object({}),
    run: async () => ({
      ok: true,
      data: {
        tokens: COPY_TOKEN_HELP.map((entry) => ({
          token: entry.token,
          prints: entry.description,
          example: entry.example,
        })),
        rules: [
          'Write a token exactly as shown, in lower case; `<...>` marks the part you fill in (a slug). An unknown or misspelled token is left as typed and shows up on the live page.',
          'Slugs: a service slug for {{duur:...}} (per variant, Beheer → Aanbod), an offering slug for {{prijs:...}} and {{extra:...}} (the last part of /aanbod/<slug>), a choice key for {{extra:<aanbod>:<keuze>}} (the choice label in lower case with hyphens).',
          'Tokens are resolved in every string of a block (link labels and hrefs included), in the meta title and description, the Open Graph texts and in e-mails. When the master changes, the text follows.',
          'Never copy a printed value (a price, "2 uur", a phone number) into text: write the token.',
        ],
      },
    }),
  }),

  defineTool({
    name: 'block_add',
    title: 'Add block',
    description:
      "Adds a block of the given type to a page's draft, at the end or at a position (0 is first). Without data the block gets its default content; with data it is created with that content in one call (nothing is left behind if the data is invalid). Draft only: the live site changes with page_publish.",
    scope: 'content',
    kind: 'write',
    input: z.object({
      pageId: z.string().min(1).describe('Page id, from pages_list.'),
      type: blockType,
      position: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Zero-based position among the page's blocks. Omit to add at the end."),
      data: blockData.optional(),
    }),
    run: async (input) => {
      const found = await getPageForEdit(input.pageId);
      if (!found) return pageNotFound;
      const count = found.blocks.length;
      if (input.position !== undefined && input.position > count) {
        return { ok: false, message: `position must be between 0 and ${count} for this page.` };
      }

      // Check the data first, with the same functions the library applies, so a
      // bad payload never creates (and audits) a block only to delete it again.
      if (input.data !== undefined) {
        const sanitized = sanitizeBlockData(input.data);
        if (!sanitized.ok) return sanitized;
        const validated = validateBlock(input.type, sanitized.data);
        if (!validated.ok) return validated;
      }

      const added = await addBlock(input.pageId, input.type, input.position);
      if (!added.ok) return added;
      if (input.data === undefined) return { ok: true, data: { block: toBlockJson(added.data) } };

      const updated = await updateBlock(added.data.id, input.data);
      if (updated.ok) return { ok: true, data: { block: toBlockJson(updated.data) } };

      // Race or library difference: do not leave a half-made block behind.
      const removed = await deleteBlock(added.data.id);
      return {
        ok: false,
        message: removed.ok
          ? updated.message
          : `${updated.message} The new block ${added.data.id} (default content) could not be removed again; delete it with block_delete.`,
      };
    },
  }),

  defineTool({
    name: 'block_update',
    title: 'Update block data',
    description:
      'Replaces the data of a block as a whole (not a merge): send every field you want to keep. The data is sanitised (rich text allowlist, unsafe links refused) and validated against the block type; the response shows what was stored, defaults applied. Draft only until page_publish.',
    scope: 'content',
    kind: 'write',
    input: z.object({
      blockId: z.string().min(1).describe('Block id, from page_get.'),
      data: blockData,
    }),
    run: async (input) => {
      const result = await updateBlock(input.blockId, input.data);
      if (!result.ok) return result;
      return { ok: true, data: { block: toBlockJson(result.data) } };
    },
  }),

  defineTool({
    name: 'block_delete',
    title: 'Delete block',
    description:
      "Removes a block from a page's draft and renumbers the rest. It only affects the draft: a published page keeps showing the block until page_publish. The block's content is gone afterwards.",
    scope: 'content',
    kind: 'write',
    input: z.object({ blockId: z.string().min(1).describe('Block id, from page_get.') }),
    run: async (input) => {
      const result = await deleteBlock(input.blockId);
      if (!result.ok) return result;
      return { ok: true, data: { deleted: { id: input.blockId } } };
    },
  }),

  defineTool({
    name: 'blocks_reorder',
    title: 'Reorder blocks',
    description:
      "Sets the order of a page's draft blocks. orderedBlockIds must list every block id of the page exactly once, in the new order. Returns the blocks in their new order. Draft only until page_publish.",
    scope: 'content',
    kind: 'write',
    input: z.object({
      pageId: z.string().min(1).describe('Page id, from pages_list.'),
      orderedBlockIds: z
        .array(z.string().min(1))
        .describe('All block ids of the page, in the desired order.'),
    }),
    run: async (input) => {
      const duplicate = firstDuplicate(input.orderedBlockIds);
      if (duplicate) {
        return {
          ok: false,
          message: `Block ${duplicate} appears more than once in orderedBlockIds.`,
        };
      }
      const before = await getPageForEdit(input.pageId);
      if (!before) return pageNotFound;

      const result = await reorderBlocks(input.pageId, input.orderedBlockIds);
      if (!result.ok) return result;

      const after = await getPageForEdit(input.pageId);
      return {
        ok: true,
        data: {
          blocks: (after?.blocks ?? []).map((block) => ({
            id: block.id,
            type: block.type,
            sortOrder: block.sortOrder,
          })),
        },
      };
    },
  }),
];
