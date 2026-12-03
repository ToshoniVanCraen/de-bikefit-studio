import 'server-only';
import { z } from 'zod';
import type { CmsRedirect } from '@/db/cms-schema';
import { normalizeRedirectPath } from '@/lib/cms/content';
import { createRedirect, deleteRedirect, listAllRedirects, updateRedirect } from '@/lib/cms/repo';
import { defineTool, type McpTool } from '../types';
import { fromRepo, refuse } from './site-shared';

/**
 * Redirects (an old path that sends visitors elsewhere). Every write is live at
 * once, hence the `publish` scope. The path rules are the admin's
 * (`redirect-rules.ts`, called by `createRedirect()`/`updateRedirect()`).
 * A redirect is trivially re-created, so deleting is a plain `write`.
 */

function summary(row: CmsRedirect) {
  return {
    id: row.id,
    fromPath: row.fromPath,
    toPath: row.toPath,
    statusCode: row.statusCode,
    isEnabled: row.isEnabled,
    notes: row.notes ? row.notes : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const fromPathInput = z
  .string()
  .describe(
    'The old site path that visitors arrive on, starting with "/" (e.g. "/over-ons"). A query string is ignored.',
  );
const toPathInput = z
  .string()
  .describe(
    'Where they are sent: a site path starting with "/" (may carry ?query and #anchor) or a full https:// URL.',
  );
const statusInput = z
  .union([z.literal(301), z.literal(302)])
  .describe('301 = permanent (default), 302 = temporary.');
const redirectIdInput = z.string().min(1).describe('Id of the redirect, from redirects_list.');

export const redirectsTools: McpTool[] = [
  defineTool({
    name: 'redirects_list',
    title: 'List redirects',
    description:
      'Lists all redirects (enabled and disabled), ordered by source path. Each has an id, the source and target path, the status code, whether it is enabled and a note.',
    scope: null,
    kind: 'read',
    input: z.object({}),
    async run() {
      const rows = await listAllRedirects();
      return { ok: true, data: { redirects: rows.map(summary) } };
    },
  }),
  defineTool({
    name: 'redirect_create',
    title: 'Create a redirect',
    description:
      'Creates a redirect from an old path to a new one. Live on the website at once. Refused when the source already has a redirect or equals the target.',
    scope: 'publish',
    kind: 'write',
    input: z.object({
      fromPath: fromPathInput,
      toPath: toPathInput,
      statusCode: statusInput.optional(),
      isEnabled: z.boolean().optional().describe('Default true.'),
      notes: z
        .string()
        .max(500)
        .optional()
        .describe('Free note for the webmaster, e.g. why the redirect exists.'),
    }),
    async run({ fromPath, toPath, statusCode, isEnabled, notes }) {
      const result = await createRedirect({
        fromPath: fromPath.trim(),
        toPath: toPath.trim(),
        statusCode,
        isEnabled,
        notes: notes?.trim() || null,
      });
      return result.ok ? { ok: true, data: summary(result.data) } : fromRepo(result);
    },
  }),
  defineTool({
    name: 'redirect_update',
    title: 'Update or toggle a redirect',
    description:
      'Changes the given fields of a redirect; omitted fields keep their value. Set isEnabled to switch it on or off. Live on the website at once.',
    scope: 'publish',
    kind: 'write',
    input: z.object({
      redirectId: redirectIdInput,
      fromPath: fromPathInput.optional(),
      toPath: toPathInput.optional(),
      statusCode: statusInput.optional(),
      isEnabled: z
        .boolean()
        .optional()
        .describe('false disables the redirect without deleting it.'),
      notes: z
        .string()
        .max(500)
        .nullable()
        .optional()
        .describe('New note. null or an empty string clears the note.'),
    }),
    async run({ redirectId, fromPath, toPath, statusCode, isEnabled, notes }) {
      if (
        fromPath === undefined &&
        toPath === undefined &&
        statusCode === undefined &&
        isEnabled === undefined &&
        notes === undefined
      ) {
        return refuse('Give at least one field to change.');
      }
      const all = await listAllRedirects();
      const existing = all.find((row) => row.id === redirectId);
      if (!existing) return refuse('Redirect niet gevonden.');

      const from = fromPath?.trim() ?? existing.fromPath;
      const to = toPath?.trim() ?? existing.toPath;
      // The library does not check these two on update (it would hit the unique index).
      if (normalizeRedirectPath(from) === normalizeRedirectPath(to)) {
        return refuse('Bron en doel zijn identiek.');
      }
      if (fromPath !== undefined) {
        const taken = all.find(
          (row) => row.id !== redirectId && row.fromPath === normalizeRedirectPath(from),
        );
        if (taken) return refuse(`Er bestaat al een redirect voor ${taken.fromPath}.`);
      }

      const result = await updateRedirect(redirectId, {
        fromPath: fromPath?.trim(),
        toPath: toPath?.trim(),
        statusCode,
        isEnabled,
        // `updateRedirect()` keeps the old note for null/undefined; an empty string clears it.
        notes: notes === null ? '' : notes?.trim(),
      });
      return result.ok ? { ok: true, data: summary(result.data) } : fromRepo(result);
    },
  }),
  defineTool({
    name: 'redirect_delete',
    title: 'Delete a redirect',
    description:
      'Deletes a redirect for good; visitors on that old path get the normal not-found page again. Live at once. It can be re-created with redirect_create (the note and id are lost).',
    scope: 'publish',
    kind: 'write',
    input: z.object({ redirectId: redirectIdInput }),
    async run({ redirectId }) {
      const existing = (await listAllRedirects()).find((row) => row.id === redirectId);
      if (!existing) return refuse('Redirect niet gevonden.');
      const result = await deleteRedirect(redirectId);
      if (!result.ok) return fromRepo(result);
      return { ok: true, data: { deleted: summary(existing) } };
    },
  }),
];
