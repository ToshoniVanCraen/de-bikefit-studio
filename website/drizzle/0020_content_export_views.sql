-- Read-only export of the public content, for "refresh staging from production"
-- (docs/staging-content-refresh.md).
--
-- ADDITIVE. Creates ONE schema, `content_export`, with one VIEW per table the refresh copies,
-- and nothing else: no table is created or altered, no row is written, no webshop table is
-- touched. Each view selects EXPLICIT columns only: no column that references a CMS user
-- (created_by, updated_by) is exported, and the settings view carries only the allowlisted keys
-- (site, organization, seo, contact, booking, business, rules), so `analytics` and every other
-- key stay invisible. The columns of every view are the non-user-reference columns of
-- `src/lib/content-refresh/tables.ts`; `tables.test.ts` fails when the two drift apart.
--
-- Why views: the production login of the refresh (`staging_content_reader`, created by the
-- DevOps agent, NOT by this migration) gets USAGE on the schema and SELECT on these views and
-- on NOTHING in `public`. The views use the default security (they run with the rights of their
-- owner, the migrating role), so the reader needs no privilege on the tables behind them and can
-- read neither `cms_users`, `cms_bookings`, `cms_reviews` nor `cms_integration_settings`. Do not
-- add `security_invoker`. The role must be created WITHOUT any other grant and must not be a
-- member of `neon_superuser`; this migration never creates it and never revokes anything.
--
-- The grants run only when the role exists (so the same file is harmless on staging, on local
-- PGlite and before the role is created; run it again, or the DO block alone, after creating
-- it). Each view is dropped and re-created so a later migration can change the column list the
-- same way, and so the file can run twice (a dropped view loses its grants; the last statement
-- grants them again).
--
-- Apply on production BEFORE the first refresh on staging; the engine always reads the source
-- through `content_export.*`.
CREATE SCHEMA IF NOT EXISTS "content_export";
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_locations";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_locations" AS
SELECT
  id,
  name,
  kind,
  address_lines,
  postal_code,
  city,
  country,
  notes,
  is_default,
  is_active,
  sort_order,
  created_at,
  updated_at
FROM public.cms_locations;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_services";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_services" AS
SELECT
  id,
  locale,
  slug,
  name,
  choice_label,
  description,
  duration_minutes,
  buffer_after_minutes,
  price_cents,
  show_price,
  location_id,
  requires_guardian,
  is_active,
  sort_order,
  color,
  created_at,
  updated_at
FROM public.cms_services;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_media";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_media" AS
SELECT
  id,
  filename,
  mime,
  size_bytes,
  width,
  height,
  alt,
  storage,
  storage_key,
  url,
  created_at,
  deleted_at
FROM public.cms_media;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_media_blobs";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_media_blobs" AS
SELECT
  media_id,
  data,
  created_at
FROM public.cms_media_blobs;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_pages";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_pages" AS
SELECT
  id,
  locale,
  slug,
  translation_group,
  title,
  kind,
  status,
  published_at,
  published_snapshot,
  meta_title,
  meta_description,
  canonical_override,
  og_title,
  og_description,
  og_image_media_id,
  no_index,
  structured_data_type,
  structured_data_overrides,
  created_at,
  updated_at
FROM public.cms_pages;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_blocks";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_blocks" AS
SELECT
  id,
  page_id,
  sort_order,
  type,
  data,
  created_at,
  updated_at
FROM public.cms_blocks;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_navigation";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_navigation" AS
SELECT
  id,
  locale,
  menu_key,
  items,
  created_at,
  updated_at
FROM public.cms_navigation;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_redirects";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_redirects" AS
SELECT
  id,
  from_path,
  to_path,
  status_code,
  is_enabled,
  notes,
  created_at,
  updated_at
FROM public.cms_redirects;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_offerings";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_offerings" AS
SELECT
  id,
  locale,
  slug,
  category,
  sort_order,
  title,
  summary,
  intro,
  goal,
  contents,
  extras,
  extras_note,
  duration,
  price_text,
  cta_label,
  image,
  meta_description,
  page_id,
  is_listed,
  booking_mode,
  variant_mode,
  is_addon,
  sold_alone,
  addon_minutes,
  addon_options,
  created_at,
  updated_at
FROM public.cms_offerings;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_offering_variants";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_offering_variants" AS
SELECT
  offering_id,
  audience,
  service_id,
  price_cents
FROM public.cms_offering_variants;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_offering_addons";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_offering_addons" AS
SELECT
  offering_id,
  addon_id,
  sort_order
FROM public.cms_offering_addons;
--> statement-breakpoint
DROP VIEW IF EXISTS "content_export"."cms_site_settings";
--> statement-breakpoint
CREATE VIEW "content_export"."cms_site_settings" AS
SELECT
  locale,
  key,
  value,
  updated_at
FROM public.cms_site_settings
WHERE key IN ('site', 'organization', 'seo', 'contact', 'booking', 'business', 'rules');
--> statement-breakpoint
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'staging_content_reader') THEN
  GRANT USAGE ON SCHEMA "content_export" TO "staging_content_reader";
  GRANT SELECT ON
   "content_export"."cms_locations",
   "content_export"."cms_services",
   "content_export"."cms_media",
   "content_export"."cms_media_blobs",
   "content_export"."cms_pages",
   "content_export"."cms_blocks",
   "content_export"."cms_navigation",
   "content_export"."cms_redirects",
   "content_export"."cms_offerings",
   "content_export"."cms_offering_variants",
   "content_export"."cms_offering_addons",
   "content_export"."cms_site_settings"
  TO "staging_content_reader";
 END IF;
END $$;
