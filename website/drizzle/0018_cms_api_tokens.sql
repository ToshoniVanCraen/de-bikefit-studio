-- Agent tokens for the MCP endpoint (Beheer → Agent-toegang), docs/mcp.md.
--
-- ADDITIVE. Creates ONE new table, `cms_api_tokens`: one row per agent token an
-- admin created for himself. The token is shown once and never stored; the row
-- keeps its HMAC-SHA256 (`token_hash`, unique), the last four characters
-- (`token_hint`), the owner (`user_id`, ON DELETE cascade), a name, the scopes
-- (text[], empty = read-only), the mandatory expiry, and when it was last used
-- and revoked. One index on `user_id` for the owner's list.
-- No row is created, updated or removed; no existing table is altered (only the
-- new table's foreign key points at `cms_users`); nothing touches a webshop table.
--
-- Every statement is guarded (IF NOT EXISTS, duplicate_object) so the file is
-- safe to re-run; on neon-http each statement commits on its own, and a run
-- that failed half-way is simply repeated.
--
-- Apply BEFORE deploying a build that contains it: until the table exists the
-- token screen and `POST /api/mcp` answer with an error (fail closed).
CREATE TABLE IF NOT EXISTS "cms_api_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"token_hash" text NOT NULL,
	"token_hint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "cms_api_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cms_api_tokens" ADD CONSTRAINT "cms_api_tokens_user_id_cms_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."cms_users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cms_api_tokens_user_id_idx" ON "cms_api_tokens" USING btree ("user_id");
