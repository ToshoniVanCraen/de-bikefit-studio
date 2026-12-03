import 'server-only';

import { getCmsDb } from '@/db/cms';
import { resolveApiToken } from '@/lib/cms/api-tokens';
import type { CmsPrincipal } from '@/lib/cms/principal';
import { clientIpFromHeaders } from '@/lib/request-ip';
import { releaseRateLimit, reserveRateLimit } from '@/lib/rate-limit';

import {
  bearerToken,
  mcpAuthFailureScope,
  mcpTokenScope,
  retryAfterSeconds,
} from './request-policy';

/**
 * Authenticates `POST /api/mcp` and applies both rate limits (`docs/mcp.md`).
 *
 * Reserve-then-check on the shared limiter (`src/lib/rate-limit.ts`): one hit
 * is reserved in the caller's failed-authentication scope BEFORE the token is
 * looked at. A bad or missing token keeps that hit; an accepted token gives it
 * back, so only failures count against the address. Then one hit is reserved
 * in the token's own scope (every accepted call counts).
 *
 * The result carries no detail beyond the status: the route answers with it.
 */

export type McpAuthOutcome =
  | { ok: true; principal: CmsPrincipal }
  | { ok: false; status: 401 }
  | { ok: false; status: 429; retryAfter: number }
  | { ok: false; status: 503 };

export async function authenticateMcpRequest(headers: {
  get(name: string): string | null;
}): Promise<McpAuthOutcome> {
  try {
    const db = await getCmsDb();

    const failureScope = mcpAuthFailureScope(clientIpFromHeaders(headers));
    const failureHit = await reserveRateLimit(db, [failureScope]);
    if (!failureHit.ok)
      return { ok: false, status: 429, retryAfter: retryAfterSeconds(failureScope) };

    const token = bearerToken(headers.get('authorization'));
    const principal = token ? await resolveApiToken(db, token) : null;
    if (!principal) return { ok: false, status: 401 };

    await releaseRateLimit(db, failureHit.reservation);

    const tokenScope = mcpTokenScope(principal.apiToken.id);
    const tokenHit = await reserveRateLimit(db, [tokenScope]);
    if (!tokenHit.ok) return { ok: false, status: 429, retryAfter: retryAfterSeconds(tokenScope) };

    return { ok: true, principal };
  } catch {
    // The error can carry SQL; a fixed code only.
    console.error('[mcp] auth_unavailable');
    return { ok: false, status: 503 };
  }
}
