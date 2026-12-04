import 'server-only';

import { getCmsDb, cmsDriver } from '@/db/cms';
import { requirePermission } from '@/lib/cms/auth';
import { CMS_TAGS } from '@/lib/cms/content';
import { revalidateContent, type RepoResult } from '@/lib/cms/repo';
import { BOOKING_TAG } from '@/lib/booking/content';
import {
  listBackups,
  runPreview,
  runRefresh,
  runRestore,
  type EngineContext,
  type EngineFailure,
  type EngineResult,
} from './engine';
import { contentSqlForDatabase, sourceContentSql, type ContentSql } from './executor';
import { REFRESH_REFUSAL_MESSAGE, refreshGuard } from './guard';
import { failureMessage, type RefreshActionKind } from './messages';
import type { RefreshOptions } from './plan-types';
import type {
  ContentBackupItem,
  RefreshAvailability,
  RefreshPreview,
  RefreshSummary,
  RestoreSummary,
} from './types';

/**
 * Entry points of "refresh staging from production" for the admin page and its
 * actions (`/admin/onderhoud`, `docs/staging-content-refresh.md`). The order in
 * the dry run, the apply and the restore is fixed:
 *
 *  1. the environment guard (`./guard.ts`): Preview on branch `staging`, a
 *     source URL, a target URL, two different hosts, the expected target host.
 *     It reads configuration only, so where the refresh cannot exist (production,
 *     any other preview, a local machine) the call ends before ANY database
 *     work, the session lookup included, with one fixed message;
 *  2. the permission `content.refresh` (apply and restore also need a recent
 *     step-up, so an agent token, which never has one, can never run them);
 *  3. only then the engine (`./engine.ts`), which holds the real logic.
 *
 * `getRefreshAvailability()` alone checks the permission first: it tells the
 * page WHY the refresh is not available, which is for admins only.
 *
 * Errors a visitor-facing message may carry are fixed Dutch sentences
 * (`./messages.ts`); the server log gets a fixed code only
 * (`[content-refresh] <code>`), never an error object, SQL, content or a host.
 * There is no MCP tool for any of this.
 */

const PERMISSION = 'content.refresh' as const;

function refused<T>(): RepoResult<T> {
  return { ok: false, message: REFRESH_REFUSAL_MESSAGE };
}

/** The staging database (the app's own client, no second pool) and, if wanted, production. */
async function target(): Promise<ContentSql> {
  return contentSqlForDatabase(await getCmsDb(), cmsDriver());
}

function logFailure(failure: EngineFailure): void {
  console.error(
    failure.detail === undefined
      ? `[content-refresh] ${failure.code}`
      : `[content-refresh] ${failure.code} ${failure.detail}`,
  );
}

function toResult<T>(result: EngineResult<T>, kind: RefreshActionKind): RepoResult<T> {
  if (result.ok) return { ok: true, data: result.data };
  logFailure(result);
  return { ok: false, message: failureMessage(result.code, kind) };
}

/** Everything the content readers cache: busts it so staging shows the new content at once. */
function bustContentCaches(): void {
  revalidateContent({
    tags: [
      CMS_TAGS.pages,
      CMS_TAGS.navigation,
      CMS_TAGS.settings,
      CMS_TAGS.redirects,
      CMS_TAGS.media,
      BOOKING_TAG,
    ],
  });
}

/** What the admin page shows: available here, or why not (the reason is for admins only). */
export async function getRefreshAvailability(): Promise<RefreshAvailability> {
  await requirePermission(PERMISSION);
  const guard = refreshGuard();
  if (!guard.ok) return { available: false, reason: guard.reason };
  return { available: true, sourceHost: guard.sourceHost, targetHost: guard.targetHost };
}

/** The dry run: counts and names of what a refresh would do. Reads only. */
export async function previewContentRefresh(): Promise<RepoResult<RefreshPreview>> {
  const guard = refreshGuard();
  if (!guard.ok) return refused();
  await requirePermission(PERMISSION);
  const result = await runPreview({
    target: await target(),
    source: sourceContentSql(guard.sourceUrl),
  });
  return toResult(result, 'refresh');
}

/** Replaces staging's public content with production's, in one transaction. */
export async function applyContentRefresh(
  options: RefreshOptions,
): Promise<RepoResult<RefreshSummary>> {
  const guard = refreshGuard();
  if (!guard.ok) return refused();
  const user = await requirePermission(PERMISSION, { recentReauthentication: true });
  const ctx: EngineContext = {
    target: await target(),
    source: sourceContentSql(guard.sourceUrl),
    actor: { id: user.id, email: user.email },
    now: new Date(),
  };
  const result = await runRefresh(ctx, options);
  if (result.ok) bustContentCaches();
  return toResult(result, 'refresh');
}

/** The kept backups, newest first. No environment guard: the tables are empty wherever no refresh ever ran. */
export async function listContentBackups(): Promise<ContentBackupItem[]> {
  await requirePermission(PERMISSION);
  try {
    return await listBackups(await target());
  } catch {
    console.error('[content-refresh] list_backups_failed');
    return [];
  }
}

/** Puts the newest backup back, in one transaction. */
export async function restoreLastContentBackup(): Promise<RepoResult<RestoreSummary>> {
  const guard = refreshGuard();
  if (!guard.ok) return refused();
  const user = await requirePermission(PERMISSION, { recentReauthentication: true });
  // A restore reads nothing from production: no source connection is built.
  const result = await runRestore({
    target: await target(),
    actor: { id: user.id, email: user.email },
    now: new Date(),
  });
  if (result.ok) bustContentCaches();
  return toResult(result, 'restore');
}
