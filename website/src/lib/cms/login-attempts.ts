import { and, eq, gte, sql } from 'drizzle-orm';
import type { CmsDatabase } from '@/db/cms';
import { cmsLoginAttempts } from '@/db/cms-schema';

/**
 * The sign-in attempt log behind the rate limit in `login()` / `verifyCredentials()`
 * (`./auth`), split out of it (file-size rule). The limit itself
 * (`LOGIN_MAX_ATTEMPTS`) stays in `./auth`.
 */

export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

export async function recentFailedAttempts(
  db: CmsDatabase,
  email: string,
  ip: string,
): Promise<number> {
  const since = new Date(Date.now() - LOGIN_WINDOW_MS);
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(cmsLoginAttempts)
    .where(
      and(
        eq(cmsLoginAttempts.successful, false),
        gte(cmsLoginAttempts.attemptedAt, since),
        sql`(${cmsLoginAttempts.email} = ${email} OR ${cmsLoginAttempts.ipAddress} = ${ip})`,
      ),
    );
  return Number(rows[0]?.count ?? 0);
}

export async function recordAttempt(
  db: CmsDatabase,
  email: string,
  ip: string,
  successful: boolean,
): Promise<void> {
  await db.insert(cmsLoginAttempts).values({ email, ipAddress: ip, successful });
  // Opportunistic pruning keeps the table from growing without a cron job.
  await db
    .delete(cmsLoginAttempts)
    .where(sql`${cmsLoginAttempts.attemptedAt} < now() - interval '1 day'`);
}
