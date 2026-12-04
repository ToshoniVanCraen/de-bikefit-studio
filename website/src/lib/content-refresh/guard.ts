import 'server-only';

import { env, nodeEnv } from '@/lib/env';
import type { RefreshRefusal } from './types';

/**
 * The environment guard of "refresh staging from production"
 * (`docs/staging-content-refresh.md`). Every entry point of the refresh calls
 * {@link refreshGuard} FIRST, before any database work; this module imports no
 * database code on purpose (a test reads the source to keep it that way).
 *
 * Fail closed: a missing, malformed or unexpected value is a refusal, never an
 * exception and never a guess. The rules, in this order (the first failing one
 * names the reason):
 *  1. `VERCEL_ENV` is `preview`;
 *  2. `VERCEL_GIT_COMMIT_REF` is `staging`;
 *  3. the source URL (`CONTENT_SOURCE_DATABASE_URL`) is set and parseable;
 *  4. the target URL (`DATABASE_URL`) is set and parseable;
 *  5. the two hosts differ, also when they are the pooled and unpooled name
 *     of the same Neon endpoint;
 *  6. `STAGING_DATABASE_EXPECT_HOST` equals the target host (exact,
 *     case-insensitive, no wildcard).
 *
 * A connection string holds a password: only host names ever leave this
 * module for a user or a log, and the source URL only travels in the `ok`
 * result to the code that opens the read-only connection.
 */

export type RefreshGuardInput = {
  vercelEnv?: string;
  gitRef?: string;
  sourceUrl?: string;
  targetUrl?: string;
  expectHost?: string;
};

export type RefreshDecision =
  | { ok: true; sourceUrl: string; sourceHost: string; targetHost: string }
  | { ok: false; reason: RefreshRefusal };

/** The one sentence every user sees, whatever the reason. */
export const REFRESH_REFUSAL_MESSAGE = 'Verversen vanuit productie kan alleen op staging.';

/** Technical hint per reason, for the admin page only. Names variables, never values. */
export const REFRESH_REFUSAL_HINTS: Record<RefreshRefusal, string> = {
  not_preview: 'Deze omgeving is geen Vercel Preview (VERCEL_ENV is niet "preview").',
  not_staging_branch:
    'Deze Preview draait niet op de branch "staging" (VERCEL_GIT_COMMIT_REF is niet "staging").',
  source_missing:
    'De omgevingsvariabele CONTENT_SOURCE_DATABASE_URL ontbreekt of is geen geldige verbindingsstring.',
  target_missing:
    'De omgevingsvariabele DATABASE_URL ontbreekt of is geen geldige verbindingsstring.',
  same_host:
    'CONTENT_SOURCE_DATABASE_URL en DATABASE_URL wijzen naar dezelfde database (ook als gepoolde en ongepoolde naam van hetzelfde endpoint).',
  unexpected_target_host:
    'De omgevingsvariabele STAGING_DATABASE_EXPECT_HOST ontbreekt of is niet gelijk aan de host van DATABASE_URL.',
};

/** Lower-cased host name of a connection string, or null when it is missing, malformed or has no host. */
function hostOf(url: string | undefined): string | null {
  if (url === undefined || url.trim() === '') return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

/**
 * Neon serves one endpoint under two names: `ep-xxx.region.aws.neon.tech`
 * (direct) and `ep-xxx-pooler.region.aws.neon.tech` (PgBouncer). Both reach the
 * same database, so for the "different databases" rule the `-pooler` form is
 * the same host as the direct one. Other hosts are compared as they are.
 */
function endpointKey(host: string): string {
  if (!host.endsWith('.neon.tech')) return host;
  const dot = host.indexOf('.');
  const first = host.slice(0, dot).replace(/-pooler$/, '');
  return `${first}${host.slice(dot)}`;
}

/** Pure decision; see the module comment for the rules and their order. */
export function decideRefresh(input: RefreshGuardInput): RefreshDecision {
  if (input.vercelEnv !== 'preview') return { ok: false, reason: 'not_preview' };
  if (input.gitRef !== 'staging') return { ok: false, reason: 'not_staging_branch' };

  const sourceHost = hostOf(input.sourceUrl);
  if (sourceHost === null || input.sourceUrl === undefined) {
    return { ok: false, reason: 'source_missing' };
  }
  const targetHost = hostOf(input.targetUrl);
  if (targetHost === null) return { ok: false, reason: 'target_missing' };

  if (endpointKey(sourceHost) === endpointKey(targetHost)) {
    return { ok: false, reason: 'same_host' };
  }

  const expected = input.expectHost;
  if (expected === undefined || expected.trim() === '' || expected.toLowerCase() !== targetHost) {
    return { ok: false, reason: 'unexpected_target_host' };
  }

  return { ok: true, sourceUrl: input.sourceUrl, sourceHost, targetHost };
}

/** {@link decideRefresh} over this deployment's environment. Never throws. */
export function refreshGuard(): RefreshDecision {
  try {
    return decideRefresh({
      vercelEnv: env.VERCEL_ENV,
      gitRef: env.VERCEL_GIT_COMMIT_REF,
      sourceUrl: env.CONTENT_SOURCE_DATABASE_URL,
      targetUrl: env.DATABASE_URL,
      expectHost: env.STAGING_DATABASE_EXPECT_HOST,
    });
  } catch {
    // An unreadable variable (`env` throws on an invalid value): refuse, say nothing about it.
    return { ok: false, reason: 'source_missing' };
  }
}

/**
 * Whether the refresh can exist in this deployment at all (Preview on branch
 * `staging`), or the app runs in development so the page can be looked at.
 * Cosmetic: shows or hides the "Onderhoud" navigation entry. The guard above is
 * the protection.
 */
export function refreshPageVisible(): boolean {
  try {
    if (env.VERCEL_ENV === 'preview') return env.VERCEL_GIT_COMMIT_REF === 'staging';
    return env.VERCEL_ENV !== 'production' && nodeEnv() === 'development';
  } catch {
    return false;
  }
}
