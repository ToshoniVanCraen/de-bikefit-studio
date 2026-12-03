import { and, eq, isNull } from 'drizzle-orm';
import type { CmsDatabase } from '@/db/cms';
import { cmsApiTokens } from '@/db/cms-api-token-schema';

/**
 * Ends every agent token of a user, next to `revokeAllUserSessions()`: when an
 * admin resets the user's password or second factor, deactivates the account
 * or takes the admin role away. Those are the moments an account is taken
 * back; a token created before must not outlive them (`docs/mcp.md`).
 *
 * No guard and no audit entry of its own: the caller is the guarded, audited
 * account change.
 */
export async function revokeAllUserApiTokens(db: CmsDatabase, userId: string): Promise<void> {
  await db
    .update(cmsApiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(cmsApiTokens.userId, userId), isNull(cmsApiTokens.revokedAt)));
}
