import { z } from 'zod';
import type { ActionState } from '@/lib/cms/actions/state';
import type { RefreshPreview, RefreshSummary, RestoreSummary } from '@/lib/content-refresh/types';

/**
 * The server actions of `/admin/onderhoud` hand their result back as one JSON
 * string in `ActionState.payload` (`src/lib/content-refresh/actions.ts`). These
 * schemas check that string again in the browser, so a malformed payload shows
 * nothing instead of crashing the page. Counts and names only. Client-safe.
 */

const counts = z.record(z.string(), z.number());
const media = z.object({ files: z.number(), bytes: z.number() });
const names = z.array(z.string());
const created = z.object({ updated: names, created: names });

const previewSchema = z.object({
  source: counts,
  current: counts,
  media,
  settings: z.object({ changed: names, unchanged: names, kept: names }),
  services: created.extend({ stagingOnly: names }),
  locations: created.extend({ stagingOnly: names }),
  providerLinks: names,
}) satisfies z.ZodType<RefreshPreview>;

const summarySchema = z.object({
  backupId: z.string(),
  applied: counts,
  media,
  settingsWritten: names,
  services: created,
  locations: created,
  providerLinksAdded: names,
  durationMs: z.number(),
}) satisfies z.ZodType<RefreshSummary>;

const restoreSchema = z.object({
  backupId: z.string(),
  restored: counts,
  servicesRemoved: names,
  servicesDeactivated: names,
  locationsRemoved: names,
  locationsDeactivated: names,
  durationMs: z.number(),
}) satisfies z.ZodType<RestoreSummary>;

function parsePayload<T>(schema: z.ZodType<T>, raw: string | undefined): T | null {
  if (!raw) return null;
  try {
    const result = schema.safeParse(JSON.parse(raw));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** The dry run of a successful preview action, or null. */
export function parsePreview(state: ActionState): RefreshPreview | null {
  return state.ok ? parsePayload(previewSchema, state.payload?.preview) : null;
}

/** The summary of a successful apply action, or null. */
export function parseSummary(state: ActionState): RefreshSummary | null {
  return state.ok ? parsePayload(summarySchema, state.payload?.summary) : null;
}

/** The summary of a successful restore action, or null. */
export function parseRestore(state: ActionState): RestoreSummary | null {
  return state.ok ? parsePayload(restoreSchema, state.payload?.restore) : null;
}
