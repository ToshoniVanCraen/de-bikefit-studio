import 'server-only';
import { and, count, desc, eq, gt, isNull, lt, or } from 'drizzle-orm';
import { getCmsDb, type CmsDatabase } from '@/db/cms';
import { cmsApiTokens, type CmsApiToken } from '@/db/cms-api-token-schema';
import { cmsUsers } from '@/db/cms-schema';
import { derivedSecret } from '@/lib/secrets';
import {
  apiTokenExpiry,
  apiTokenHashMatches,
  apiTokenHint,
  apiTokenNameProblem,
  apiTokenState,
  generateApiToken,
  hashApiToken,
  isApiTokenExpiryDays,
  looksLikeApiToken,
  MAX_ACTIVE_API_TOKENS_PER_USER,
  type ApiTokenState,
} from './api-token-format';
import { isApiTokenScope, normalizeApiTokenScopes, type ApiTokenScope } from './api-token-scopes';
import { CmsAuthError, recordAudit, requirePermission } from './auth';
import { can } from './permissions';
import { currentCmsPrincipal, type CmsPrincipal } from './principal';
import type { RepoResult } from './repo';
import { toPublicUser } from './session';

/**
 * Agent tokens for the MCP endpoint (`docs/mcp.md`): the admin creates and
 * revokes his own in Beheer → Agent-toegang, and `POST /api/mcp` turns a
 * bearer token into a principal with {@link resolveApiToken}.
 *
 * The plaintext token exists once, in the result of {@link createApiToken}.
 * The database keeps only its HMAC-SHA256 under a key derived from the CMS
 * secret (`derivedSecret('cms-api-token')`), so rotating `CMS_SESSION_SECRET`
 * also ends every token, and a leaked database hands out no token.
 *
 * Managing tokens is human-only: the three management functions refuse while a
 * principal is active (a token never lists, creates or revokes tokens), on top
 * of the permission and, for creating, the step-up that a token principal can
 * never have (`reauthenticatedAt: null`).
 */

const TOKEN_KEY_PURPOSE = 'cms-api-token';
/** `last_used_at` moves forward at most this often. */
const TOUCH_INTERVAL_MS = 60 * 1000;

function tokenKey(): Buffer {
  return derivedSecret(TOKEN_KEY_PURPOSE);
}

export type ApiTokenListItem = {
  id: string;
  name: string;
  scopes: ApiTokenScope[];
  /** The last four characters of the token. */
  hint: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  state: ApiTokenState;
};

/** Never includes the hash. */
function toListItem(row: CmsApiToken, now: Date): ApiTokenListItem {
  return {
    id: row.id,
    name: row.name,
    scopes: normalizeApiTokenScopes(row.scopes),
    hint: row.tokenHint,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    state: apiTokenState(row, now),
  };
}

/** Token management is for a signed-in human, never for a token. */
function refuseUnderPrincipal(): void {
  if (currentCmsPrincipal()) throw new CmsAuthError('forbidden');
}

/** The signed-in admin's own tokens, newest first. */
export async function listOwnApiTokens(): Promise<ApiTokenListItem[]> {
  refuseUnderPrincipal();
  const user = await requirePermission('apiToken.manage');
  const db = await getCmsDb();
  const rows = await db
    .select()
    .from(cmsApiTokens)
    .where(eq(cmsApiTokens.userId, user.id))
    .orderBy(desc(cmsApiTokens.createdAt));
  const now = new Date();
  return rows.map((row) => toListItem(row, now));
}

export type CreateApiTokenInput = {
  name: string;
  scopes: unknown[];
  expiryDays: number;
};

/**
 * Creates a token for the signed-in admin and returns its plaintext once.
 * Needs a recent step-up. No scope is allowed (a read-only token); an unknown
 * scope is refused, never silently dropped.
 */
export async function createApiToken(
  input: CreateApiTokenInput,
): Promise<RepoResult<{ token: string; item: ApiTokenListItem }>> {
  refuseUnderPrincipal();
  const user = await requirePermission('apiToken.manage', { recentReauthentication: true });

  const name = input.name.trim();
  const nameProblem = apiTokenNameProblem(name);
  if (nameProblem) return { ok: false, message: nameProblem };
  if (!Array.isArray(input.scopes) || !input.scopes.every(isApiTokenScope)) {
    return { ok: false, message: 'Kies alleen uit de getoonde toegangen.' };
  }
  if (!isApiTokenExpiryDays(input.expiryDays)) {
    return { ok: false, message: 'Kies een geldige looptijd.' };
  }
  const scopes = normalizeApiTokenScopes(input.scopes);

  const db = await getCmsDb();
  const now = new Date();
  const [active] = await db
    .select({ total: count() })
    .from(cmsApiTokens)
    .where(
      and(
        eq(cmsApiTokens.userId, user.id),
        isNull(cmsApiTokens.revokedAt),
        gt(cmsApiTokens.expiresAt, now),
      ),
    );
  if (Number(active?.total ?? 0) >= MAX_ACTIVE_API_TOKENS_PER_USER) {
    return {
      ok: false,
      message: `Je hebt al ${MAX_ACTIVE_API_TOKENS_PER_USER} actieve tokens. Trek er eerst een in.`,
    };
  }

  const token = generateApiToken();
  const expiresAt = apiTokenExpiry(input.expiryDays, now);
  const [row] = await db
    .insert(cmsApiTokens)
    .values({
      userId: user.id,
      name,
      scopes,
      tokenHash: hashApiToken(token, tokenKey()),
      tokenHint: apiTokenHint(token),
      createdAt: now,
      expiresAt,
    })
    .returning();

  // Never the token, not even in part beyond what the list shows anyway.
  await recordAudit(db, user, {
    action: 'api_token.create',
    entityType: 'cms_api_token',
    entityId: row.id,
    summary: name,
    metadata: { name, scopes, expiresAt: expiresAt.toISOString() },
  });

  return { ok: true, data: { token, item: toListItem(row, now) } };
}

/**
 * Revokes one of the signed-in admin's own tokens. Quick on purpose (no
 * step-up) and idempotent: revoking a revoked token is a success. Another
 * user's token and an unknown id answer the same.
 */
export async function revokeApiToken(tokenId: string): Promise<RepoResult<true>> {
  refuseUnderPrincipal();
  const user = await requirePermission('apiToken.manage');
  if (typeof tokenId !== 'string' || tokenId === '') {
    return { ok: false, message: 'Token niet gevonden.' };
  }

  const db = await getCmsDb();
  const [revoked] = await db
    .update(cmsApiTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(cmsApiTokens.id, tokenId),
        eq(cmsApiTokens.userId, user.id),
        isNull(cmsApiTokens.revokedAt),
      ),
    )
    .returning({ id: cmsApiTokens.id, name: cmsApiTokens.name });

  if (revoked) {
    await recordAudit(db, user, {
      action: 'api_token.revoke',
      entityType: 'cms_api_token',
      entityId: revoked.id,
      summary: revoked.name,
      metadata: { name: revoked.name },
    });
    return { ok: true, data: true };
  }

  const [own] = await db
    .select({ id: cmsApiTokens.id })
    .from(cmsApiTokens)
    .where(and(eq(cmsApiTokens.id, tokenId), eq(cmsApiTokens.userId, user.id)))
    .limit(1);
  return own ? { ok: true, data: true } : { ok: false, message: 'Token niet gevonden.' };
}

/**
 * Authenticates a bearer token for `POST /api/mcp`: the principal of its owner,
 * or null. No guard: this IS the authentication.
 *
 * Null for every way of not being valid (not shaped like a token, unknown,
 * revoked, expired, owner gone, deactivated or no longer an admin), so the answer never tells one
 * from another; the caller counts failures and answers 401 for all of them.
 * The principal is the owner as he is now (role and password state read at this
 * moment), MFA-verified because the token is the credential, and never
 * recently re-authenticated, so every step-up requirement refuses it.
 */
export async function resolveApiToken(
  db: CmsDatabase,
  token: string,
  now: Date = new Date(),
): Promise<CmsPrincipal | null> {
  if (!looksLikeApiToken(token)) return null;

  const hash = hashApiToken(token, tokenKey());
  const [row] = await db
    .select({ token: cmsApiTokens, owner: cmsUsers })
    .from(cmsApiTokens)
    .innerJoin(cmsUsers, eq(cmsApiTokens.userId, cmsUsers.id))
    .where(eq(cmsApiTokens.tokenHash, hash))
    .limit(1);

  if (!row || !apiTokenHashMatches(hash, row.token.tokenHash)) return null;
  if (apiTokenState(row.token, now) !== 'active') return null;
  if (!row.owner.isActive) return null;
  // Tokens are an admin's: an owner who lost the role could not even revoke it.
  if (!can(row.owner.role, 'apiToken.manage')) return null;

  await touchApiToken(db, row.token, now);

  return {
    session: {
      user: { ...toPublicUser(row.owner), mfaVerified: true, reauthenticatedAt: null },
      sessionId: `api-token:${row.token.id}`,
      absoluteExpiresAt: row.token.expiresAt,
    },
    apiToken: {
      id: row.token.id,
      name: row.token.name,
      scopes: new Set(normalizeApiTokenScopes(row.token.scopes)),
    },
  };
}

/**
 * Moves `last_used_at` forward at most once a minute, with one conditional
 * UPDATE that cannot rewind it or touch a token that has ended meanwhile.
 * Bookkeeping only: a failure is logged with a fixed code and never refuses a
 * valid token.
 */
async function touchApiToken(db: CmsDatabase, row: CmsApiToken, now: Date): Promise<void> {
  try {
    await db
      .update(cmsApiTokens)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(cmsApiTokens.id, row.id),
          isNull(cmsApiTokens.revokedAt),
          gt(cmsApiTokens.expiresAt, now),
          or(
            isNull(cmsApiTokens.lastUsedAt),
            lt(cmsApiTokens.lastUsedAt, new Date(now.getTime() - TOUCH_INTERVAL_MS)),
          ),
        ),
      );
  } catch {
    console.error('[api-token] touch_failed');
  }
}
