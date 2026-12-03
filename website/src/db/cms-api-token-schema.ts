/**
 * Agent tokens for the MCP endpoint (Beheer → Agent-toegang), created by
 * `drizzle/0018_cms_api_tokens.sql`. Kept apart from `./cms-schema.ts`, which
 * is already past the file-size limit; the same `cms_` prefix and conventions
 * apply, and `drizzle.config.ts` and `./cms.ts` list this file too.
 * Architecture: docs/cms-architecture.md §4 and docs/mcp.md.
 */
import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { cmsUsers } from './cms-schema';

/**
 * One row per agent token. The token itself (`dbs_` + 32 random bytes) is shown
 * once and never stored: `token_hash` is its HMAC-SHA256 under a key derived
 * from the CMS secret (`derivedSecret('cms-api-token')`), `token_hint` the last
 * four characters, so the owner can tell tokens apart in the list.
 *
 * The token acts as `user_id` (the admin who created it), limited to `scopes`
 * (`src/lib/cms/api-token-scopes.ts`). Expiry is mandatory. Revoking sets
 * `revoked_at` (the row stays, so the list and the audit log keep making
 * sense); deleting the user deletes their tokens.
 */
export const cmsApiTokens = pgTable(
  'cms_api_tokens',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id')
      .notNull()
      .references(() => cmsUsers.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    scopes: text('scopes')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenHint: text('token_hint').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [index('cms_api_tokens_user_id_idx').on(t.userId)],
);

export type CmsApiToken = typeof cmsApiTokens.$inferSelect;
