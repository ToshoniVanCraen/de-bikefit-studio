import 'server-only';
import { z } from 'zod';
import { NAVIGATION_KEYS } from '@/lib/cms/blocks';
import { getNavigationForEdit } from '@/lib/cms/navigation-admin';
import { updateNavigation } from '@/lib/cms/repo';
import { defineTool, type McpTool } from '../types';
import { fromRepo, localeInput, localeOrDefault } from './site-shared';

/**
 * The two menus (`main`, `footer`). Reads go through the guarded uncached
 * reader; the write is `updateNavigation()`, the function the admin's menu editor
 * calls (shape check, link-scheme check, audit entry, cache bust). A menu change
 * is live at once, hence the `publish` scope.
 */

const childInput = z.object({
  label: z.string().min(1).describe('Text of the link.'),
  href: z
    .string()
    .min(1)
    .describe(
      'Site path ("/bikefit", "/bikefit#jeugd") or a full URL. javascript:, data:, vbscript: and file: are refused.',
    ),
  external: z
    .boolean()
    .optional()
    .describe('true opens the link as an external site. Default false.'),
});

const itemInput = childInput.extend({
  group: z
    .string()
    .optional()
    .describe(
      'Footer only: the column heading this item belongs to (e.g. "Juridisch"). Default "".',
    ),
  children: z
    .array(childInput)
    .optional()
    .describe('Sub-items shown under this item. One level only: children cannot have children.'),
});

const menuInput = z
  .enum(NAVIGATION_KEYS)
  .describe('"main" is the header menu, "footer" the footer menu.');

export const navigationTools: McpTool[] = [
  defineTool({
    name: 'navigation_get',
    title: 'Get the menus',
    description:
      'Returns both menus ("main" and "footer") of a language as ordered lists of items with their children. Read this before navigation_update, which replaces a whole menu.',
    scope: null,
    kind: 'read',
    input: z.object({ locale: localeInput }),
    async run({ locale }) {
      const language = localeOrDefault(locale);
      const [main, footer] = await Promise.all(
        NAVIGATION_KEYS.map((key) => getNavigationForEdit(language, key)),
      );
      return { ok: true, data: { locale: language, menus: { main, footer } } };
    },
  }),
  defineTool({
    name: 'navigation_update',
    title: 'Replace a menu',
    description:
      'Replaces the WHOLE menu with the given items, so always send the complete list (read it with navigation_get first); items you leave out are removed. Live on the website at once. Returns the menu as stored.',
    scope: 'publish',
    kind: 'write',
    input: z.object({
      locale: localeInput,
      menu: menuInput,
      items: z
        .array(itemInput)
        .describe('The complete, ordered list of top-level items. May be empty to clear the menu.'),
    }),
    async run({ locale, menu, items }) {
      const language = localeOrDefault(locale);
      const result = await updateNavigation(language, menu, items);
      if (!result.ok) return fromRepo(result);
      const stored = await getNavigationForEdit(language, menu);
      return { ok: true, data: { locale: language, menu, items: stored } };
    },
  }),
];
