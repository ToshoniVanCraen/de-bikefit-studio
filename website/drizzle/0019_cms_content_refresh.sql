-- "Refresh staging from production" (Beheer → Onderhoud), docs/staging-content-refresh.md.
--
-- ADDITIVE. Creates THREE new tables and ONE helper function, and changes nothing else:
--  * `cms_content_refresh_backups`: one row per refresh, what the copied content looked like on
--    staging just before it was replaced (`content` jsonb, counts, who ran it). The refresh keeps
--    the last three. Never holds bookings, reviews or users.
--  * `cms_content_refresh_backup_blobs`: the media bytes of that backup, cascaded with it.
--  * `cms_content_refresh_lock`: the one-row "one refresh at a time" lock (conditional upsert,
--    expires after ten minutes).
--  * `cms_content_refresh_assert(ok, code)`: raises the fixed error `code` unless `ok` is true.
--    The refresh's verification statements call it inside the single batch transaction, so a
--    mismatch aborts and rolls the whole refresh back.
-- The tables are created on every environment (the migration is the same everywhere) but only
-- the refresh on staging ever writes them. No row is created, updated or removed; no existing
-- table is altered (only the backups table's foreign key points at `cms_users`); nothing touches
-- a webshop table.
--
-- Every statement is guarded (IF NOT EXISTS, duplicate_object, CREATE OR REPLACE) so the file is
-- safe to re-run; on neon-http each statement commits on its own, and a run that failed
-- half-way is simply repeated.
--
-- Apply BEFORE deploying a build that contains it: without the tables the refresh page shows no
-- backups and the refresh fails closed.
CREATE TABLE IF NOT EXISTS "cms_content_refresh_backup_blobs" (
	"backup_id" text NOT NULL,
	"media_id" text NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "cms_content_refresh_backup_blobs_backup_id_media_id_pk" PRIMARY KEY("backup_id","media_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cms_content_refresh_backups" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"kind" text DEFAULT 'refresh' NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"content" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"media_files" integer DEFAULT 0 NOT NULL,
	"media_bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cms_content_refresh_lock" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"locked_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cms_content_refresh_backup_blobs" ADD CONSTRAINT "cms_content_refresh_backup_blobs_backup_id_cms_content_refresh_backups_id_fk" FOREIGN KEY ("backup_id") REFERENCES "public"."cms_content_refresh_backups"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cms_content_refresh_backups" ADD CONSTRAINT "cms_content_refresh_backups_created_by_cms_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."cms_users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cms_content_refresh_backups_created_at_idx" ON "cms_content_refresh_backups" USING btree ("created_at");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "cms_content_refresh_assert"("ok" boolean, "code" text) RETURNS boolean
LANGUAGE plpgsql
AS $fn$
BEGIN
 IF "ok" IS NOT TRUE THEN
  RAISE EXCEPTION '%', "code";
 END IF;
 RETURN true;
END;
$fn$;
