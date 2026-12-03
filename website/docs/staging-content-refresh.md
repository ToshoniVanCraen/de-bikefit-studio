# Refresh staging from production (Beheer → Onderhoud)

An admin on **staging** presses a button and staging's public content becomes production's
current public content: pages, menus, media, the offer, the services and locations, and a small
set of settings. Production is only read, through a read-only database login that can see
views of public content and nothing else. Nothing else on staging changes: no user, session,
booking, provider, token, e-mail setting or staging access account.

This document is the design contract. The operational steps (migrations, the production login,
variables, the first run, rollback, incidents) are in `staging-runbook.md` §29; the two
variables in `../DEPLOYMENT.md` §5 and §7. The code is `src/lib/content-refresh/`; the table
and column lists live in ONE file, `src/lib/content-refresh/tables.ts`, and everything below
that names a table, a column or a setting is generated from it or tested against it.

## 1. What it is, and when to use it

Use it to test new code against real content: after a release candidate is on staging, or when
the staging content has drifted from the studio's. It replaces the old way of refreshing
content (`scripts/reset-staging.sh`, `../DEPLOYMENT.md` §7), which resets the whole Neon
branch and so also copies production's users and bookings. The button copies content only.

It works only where all of these hold (§4): a Vercel Preview deployment of the branch
`staging`, with the two variables of §10 set, pointing at two different databases. Everywhere
else (production, other previews, a local machine) the page shows one notice and no form, and
every entry point refuses before it does any database work.

The three lists below come from `tables.ts` (`COPIED_TABLES`, `SETTINGS_ALLOWLIST`,
`NEVER_COPY_SETTING_KEYS`, `NEVER_TOUCH_TABLES`).

### 1.1 What it replaces

| Table | How |
| --- | --- |
| `cms_pages`, `cms_blocks`, `cms_navigation`, `cms_redirects`, `cms_media`, `cms_media_blobs`, `cms_offerings`, `cms_offering_variants`, `cms_offering_addons` | Replaced: every row on staging is deleted and production's rows are inserted. Media bytes are copied byte for byte. |
| `cms_services` | Upserted by `(locale, slug)`; see §2. |
| `cms_locations` | Upserted by `name`; see §2. |
| `cms_site_settings` | Only the keys `site`, `organization`, `seo`, `contact`, `booking`, `business` and `rules`, and only the keys production has. See §1.2. |

### 1.2 Settings

- The allowlist is exactly the seven keys above. A key is overwritten only when it exists on
  production **and** is on the allowlist. The view that exposes the settings (§8) filters to the
  same list, so `analytics` and every other key are invisible to the refresh.
- **No settings row is ever deleted by a refresh.** A staging-only key, an allowlisted key that
  production does not have, and `analytics` all stay as they are.
- `analytics` is never copied and never deleted (`NEVER_COPY_SETTING_KEYS`); the plan refuses a
  run whose export contains any key that is not allowed.
- **`seo.allowIndexing` is forced to `false` on staging**, whatever production says, in the same
  statement that writes the setting (the field is added when production's value lacks it). The
  verification (§6) asserts it for every `seo` row the run wrote. A `seo` value that is not a
  JSON object stops the run (`plan_seo_not_object`).
- A written setting gets `updated_by = NULL` (§2).

### 1.3 What it never touches

Byte-identical before and after, except the three documented exceptions below the list:

`users`, `products`, `orders`, `order_items` (the webshop); `cms_users`, `cms_sessions`,
`cms_login_attempts`, `cms_audit_log`, `cms_integration_settings`, `cms_providers`,
`cms_provider_services`, `cms_business_hours`, `cms_availability_exceptions`, `cms_bookings`,
`cms_booking_addons`, `cms_reviews`, `cms_booking_rate_limit`, `cms_rate_limits`,
`cms_mfa_factors`, `cms_mfa_recovery_codes`, `cms_mfa_challenges`, `cms_mfa_rate_limits`,
`cms_mfa_attempts`, `cms_staging_gate_accounts`, `cms_staging_gate_sessions`, `cms_api_tokens`;
and every staging-only service, location and setting key.

The exceptions:

1. `cms_audit_log` gains exactly one row per refresh (`content.refresh`) or restore
   (`content.refresh_restore`).
2. `cms_booking_addons.offering_id` is `ON DELETE SET NULL`, so deleting the offerings nulls
   that link on staging bookings. The batch puts it back wherever an offering with the same id
   exists again (§2). The only change that can remain in that table is a link left null because
   its offering is no longer on production.
3. `cms_provider_services` gains the insert-only links of the option "Nieuwe diensten koppelen"
   (§2).

The refresh's own tables (`cms_content_refresh_backups`, `cms_content_refresh_backup_blobs`,
`cms_content_refresh_lock`) are written by design (§7, §6).

### 1.4 What is never copied

Personal data: `cms_reviews`, bookings and users are not copied to staging, are not in the
backup and are not in any log. The export views (§8) do not contain a single user-reference
column, and the audit rows and the log lines carry counts and names of services, locations and
settings keys, never content.

## 2. Mapping rules

The two databases do not share ids for services and locations, and staging has its own users.
The plan (`plan.ts`, pure) decides the mapping from what both sides look like, before anything
is written.

- **Services** match by `(locale, slug)`. A match keeps its **staging id** and is updated in
  place (every exported column except `id`, `locale` and `slug`); no match creates the service
  with **production's id**. Staging-only services stay untouched.
- **Locations** match by `name`, the same way. A name that occurs twice on either side is
  ambiguous and stops the run.
- A new row takes production's id, which must not already belong to a different staging row
  (`plan_id_collision_service`, `plan_id_collision_location`).
- **Remapped references:** `cms_services.location_id` and `cms_offering_variants.service_id`
  are rewritten through those two mappings. A reference to a row that is not in the export
  stops the run instead of writing a dangling id (`plan_location_ref_missing`,
  `plan_variant_service_missing`).
- **User references** (`created_by`, `updated_by`) are not exported, so they are `NULL` on new
  and replaced rows. An updated service or location keeps the user reference it already had on
  staging.
- **Option "Nieuwe diensten koppelen aan de aanbieders van staging"** (default on). Every
  service the run *creates* is linked to each staging provider that already offers at least one
  service, with location null. Insert-only (`ON CONFLICT DO NOTHING`): an existing link is never
  changed. The links are listed in the result. The dry run always lists them as if the option
  were on.
- **Booking add-ons.** Before the offerings are deleted, the backup records, per
  `cms_booking_addons` row that has one, `{ id, offeringId }` (ids only, no booking data).
  After the new offerings are inserted, a single `UPDATE` sets `offering_id` back from that
  record for every add-on whose link is currently null **and** whose offering id exists again.
  A link that is not null is never changed. A restore does the same from the backup it
  restores (§7).

## 3. The environment guard

`src/lib/content-refresh/guard.ts`. Every entry point calls it **first** (§5 for the order
against the permission) and the module imports no database code (a test reads its source to
keep it that way), so where the refresh cannot exist, a call ends before any database work.
Fail closed: a missing, malformed or unreadable value is a refusal, never an exception.

The rules, in this order; the first failing one names the reason:

| # | Rule | Reason code |
| --- | --- | --- |
| 1 | `VERCEL_ENV` is `preview` | `not_preview` |
| 2 | `VERCEL_GIT_COMMIT_REF` is `staging` | `not_staging_branch` |
| 3 | `CONTENT_SOURCE_DATABASE_URL` is set and a parseable URL with a host (also the code when `env` cannot read a variable) | `source_missing` |
| 4 | `DATABASE_URL` is set and a parseable URL with a host | `target_missing` |
| 5 | The two hosts differ; on `neon.tech` the `-pooler` name and the direct name of one endpoint count as the same host | `same_host` |
| 6 | `STAGING_DATABASE_EXPECT_HOST` equals `DATABASE_URL`'s host (exact, case-insensitive, no wildcard, not empty) | `unexpected_target_host` |

What a user sees is **one** sentence for every reason: "Verversen vanuit productie kan alleen
op staging." (`REFRESH_REFUSAL_MESSAGE`). The page `/admin/onderhoud` shows an admin "Dit is
alleen beschikbaar op staging." plus a technical hint per reason that names the variable and
never a value (`REFRESH_REFUSAL_HINTS`). A connection string holds a password: only host
names ever leave the guard, and the source URL only travels in the `ok` result to the code that
opens the read-only connection. The sidebar entry "Onderhoud" is shown only on Preview with
the branch `staging` (or in local development, to look at the page); that is cosmetic, the
guard is the protection.

## 4. Who may do it

- **Permission `content.refresh`**, admin only (`src/lib/cms/permissions.ts`; matrix in
  `cms-architecture.md` §4). The dry run and the list of backups need only this.
- **Applying and restoring also need the step-up** ("Bevestig je identiteit",
  `cms-architecture.md` §4): `requirePermission('content.refresh', { recentReauthentication:
  true })`. The page shows the step-up panel above the forms.
- **An agent token can never do it.** A token's principal has no recent re-authentication, so
  both calls answer `reauth_required`, and no MCP tool exists for any of it (`mcp.md` §2.3).
- The typed words `VERVERS` and `HERSTEL` in the forms are a guard against a stray click, not
  a security control.

## 5. How it works

### 5.1 Order of every call

`src/lib/content-refresh/repo.ts` is the only door (page and actions go through it). In the dry
run, the apply and the restore the order is fixed:

1. the environment guard (§3), which reads configuration only: where the refresh cannot exist
   the call ends with the one message, before any database work, the session lookup included;
2. the permission `content.refresh` (with the step-up for apply and restore);
3. the engine.

`getRefreshAvailability()` alone checks the permission first: it tells the page *why* the
refresh is not available, which is for admins only. `listContentBackups()` needs the
permission and has no guard (the backup tables are empty wherever no refresh ever ran).

### 5.2 Reading production

The source is a separate client built from `CONTENT_SOURCE_DATABASE_URL` (`executor.ts`); the
app's own database is reached through the client its Drizzle instance already holds.

- Everything is read through the `content_export.*` views (§8), never from `public`.
- Every statement sent to production is checked to be one plain `SELECT` (no `;`, no
  `FOR UPDATE`) before it leaves, on top of what the login can do.
- **One snapshot:** the counts, hashes and row texts of every table, plus the small projections
  the plan needs (ids, slugs, names, the blob manifest), go in ONE request that Neon runs as a
  read-only `REPEATABLE READ` transaction. A table's rows travel as one `jsonb_agg(...)::text`
  string and are bound unchanged to `jsonb_populate_recordset` on the way in, so types,
  timestamps and nested JSON survive exactly; no content is parsed in JavaScript.
- **Media bytes** are fetched afterwards, in chunks of at most 4 MiB of raw bytes (a larger
  single blob goes alone), as base64 text. Each blob must have the size the snapshot's manifest
  announced; a missing or different one stops the run (`source_changed`). A blob that changed
  with the same size is caught later by the hash assertion (§6).
- The dry run reads the same snapshot without the row texts and without any bytes.

### 5.3 The plan and its refusals

`planRefresh()` refuses with a fixed code rather than write anything it cannot account for. The
user sees the same sentence for all of them ("De inhoud van productie past niet bij die van
staging (een id of verwijzing klopt niet). Er is niets veranderd. Meld dit aan de beheerder.");
the code is in the server log as `[content-refresh] <code>`. Nothing was changed in any case.

| Code | Meaning for the operator |
| --- | --- |
| `plan_source_empty` | Production's export has no page at all. A blank or wrong source must never wipe staging: check the source URL and that production is current. |
| `plan_duplicate_service_source` | Two production services share one `(locale, slug)`. Fix on production. |
| `plan_duplicate_location_source` | Two production locations share one `name`. Fix on production. |
| `plan_duplicate_location_target` | Two staging locations share one `name`. Fix on staging (Beheer → Locaties). |
| `plan_location_ref_missing` | A production service points at a location that is not in the export. |
| `plan_variant_service_missing` | A production offering variant points at a service that is not in the export. |
| `plan_id_collision_service` | A production service that does not match a staging service by key has an id that a different staging service already uses. |
| `plan_id_collision_location` | The same for a location. |
| `plan_setting_not_allowed` | The export contains a settings key that is not allowlisted or is `analytics`. The view in `0020` and `SETTINGS_ALLOWLIST` have drifted apart. |
| `plan_seo_not_object` | Production's `seo` setting is not a JSON object. |

### 5.4 The single atomic batch

The app's driver cannot hold a transaction (`cms-architecture.md` §2, "Transactions":
neon-http runs every statement as its own transaction). The apply is therefore ONE
non-interactive batch of statements, built in pure code (`sql-apply.ts`) and sent with
`sql.transaction([...])` in a single HTTP request that Neon runs in one transaction; on PGlite
it is a real transaction. Everything the batch needs to know is read **before** it, under the
lock. All values are bound parameters; identifiers come from `tables.ts` only.

Inside the batch, in order:

1. **Backup**: `INSERT … SELECT` inside the database (no staging data makes a round trip through
   the function), the blob copy, and the pruning to the last three (§7).
2. Delete the replaced tables, children first.
3. Locations, then services: update the matched rows, create the new ones, references remapped.
4. Insert the replaced tables from production (media first, blobs one statement each).
5. Re-link booking add-ons (§2), upsert the allowlisted settings (§1.2), insert the provider
   links (§2).
6. The audit row `content.refresh`: counts and names only.
7. **Verification** (§6).

A batch above 50 MB (`MAX_BATCH_BYTES`, statement text plus parameters) is refused up front
with `batch_too_large` and nothing written; Neon's HTTP API documents a 64 MB request limit
(not verifiable from the library source, so it is a limit to measure, §11).

### 5.5 The lock

One run at a time: the row `refresh` of `cms_content_refresh_lock`, taken by ONE conditional
upsert (the same idea as the rate-limit reservation, `cms-architecture.md` §4: Postgres locks the
conflicting row and evaluates the `WHERE` on its latest committed version, so two parallel
requests cannot both win). It expires after **10 minutes**, so a crashed run never blocks
staging for good, and it is released in `finally` by the run that holds it (a taken-over lock is
left alone). An advisory lock would not survive across the separate HTTP statements of
neon-http. A second run meanwhile gets `locked`. The dry run takes no lock.

### 5.6 Failure codes

Every end of a run is a fixed code; a message to the user (Dutch, always saying whether
anything changed) and a log line `[content-refresh] <code>` (never an error object, SQL,
content or host).

| Code | Meaning | State |
| --- | --- | --- |
| `locked` | Another refresh or restore holds the lock | unchanged |
| `source_unreadable` | Production could not be read (URL, login, grant, network) | unchanged |
| `source_changed` | Production changed while it was read (a blob missing or of another size) | unchanged |
| `target_unreadable` | Staging could not be read, or the lock could not be taken | unchanged |
| `batch_too_large` | The batch is over 50 MB | unchanged |
| `verify_failed` | A verification assertion failed; the log line adds the fixed `refresh_verify:<table>:<what>` code | rolled back, unchanged |
| `apply_failed` | Any other database error inside the batch | rolled back, unchanged |
| `no_backup` | A restore with no backup | unchanged |
| the ten `plan_*` codes | §5.3 | unchanged |

## 6. Verification

The last statements of the batch are SQL assertions: `cms_content_refresh_assert(ok, code)`
(created by `0019`) raises the fixed error `refresh_verify:<table>:<what>` unless `ok` is true,
which aborts and rolls back the whole batch. After a successful batch the content on staging is
therefore proven equal to what production's snapshot said, inside the same transaction.

- **Per copied table:** the row count and a content hash. The hash is ONE SQL expression
  generated from the column classification in `tables.ts` (`sql-hash.ts`) and run unchanged on
  production (through the views), on staging after the apply and on a backup during a restore:
  `md5` of the sorted `md5` digests of the canonical text of every row. It does not depend on
  the session time zone (timestamps in UTC with microseconds, `jsonb` as canonical text, `bytea`
  as its own `md5`), on row order, on collation or on physical column order, and it cannot be
  confused by separators (a row is a JSON array). It covers the copied and key columns, and a
  remapped reference **by value** (the natural key of what it points at, looked up in the same
  database). It never covers the `id` of services and locations (they differ by design) or user
  references. For services, locations and settings only the rows whose key is in the source
  are hashed (staging-only rows are not part of the comparison); the settings value is hashed
  with the `allowIndexing` override applied on both sides.
- **Media:** the total number of bytes in `cms_media_blobs` (the per-blob content is in the
  hash).
- **References:** no variant points at a missing service or offering
  (`cms_offering_variants:service_ref`, `:offering_ref`), no block points at a missing page
  (`cms_blocks:page_ref`).
- **Indexing:** every `seo` row the run wrote has `allowIndexing = false`
  (`cms_site_settings:seo_indexing`).
- **Backup:** the backup row exists (`backup:missing`) and the number of backed-up blobs equals
  its `media_files` (`backup:blobs`).

**What a failure looks like.** The admin reads "De controle na het kopiëren klopte niet. Alles
is teruggedraaid, er is niets veranderd." The server log has
`[content-refresh] verify_failed refresh_verify:cms_pages:hash` (or the other code). Nothing
changed: not the content, not the backup, not the audit row (a failed run leaves no audit row;
the log line is its trace). The lock is released. Run the dry run again; a repeated failure on
the same code is an incident (`staging-runbook.md` §29).

## 7. Backup and restore

### 7.1 Backups

Two tables, created on every environment by `0019` but written only by a refresh on staging:

- `cms_content_refresh_backups`: one row per refresh: `id`, `created_at`, `created_by`
  (`cms_users`, set null on delete), `kind` (`refresh`), `counts` (rows per copied table),
  `content` (jsonb), `media_files`, `media_bytes`.
- `cms_content_refresh_backup_blobs`: the media bytes of that backup (`backup_id` with cascade,
  `media_id`, `data`, `created_at`).

`content` holds `{ <table>: [row, …] }` as `to_jsonb(row)` for every copied table except the
blobs: **every** row and column as it was on staging, user references included, and for
`cms_site_settings` only the allowlisted keys. That includes staging-only services and
locations. It also holds `meta`: the ids and labels of the services and locations the refresh
created, the provider links it added (provider id and service id) and the booking add-on
offering ids of §2.

It does **not** hold bookings, reviews, users, sessions, providers, any non-allowlisted setting
(`analytics`), or anything else of §1.3: they are not copied by a refresh and so need no backup.

The last **3** backups are kept: the new one is inserted and the older ones are pruned inside
the apply batch (the blobs go with their backup by cascade). The page lists them newest first
with date, admin, row counts and media size.

### 7.2 Restore last backup

"Laatste back-up terugzetten" puts the **newest** backup back (the older ones are listed but
not restorable from the page). Same guards as the apply (§3, §4, the lock), same kind of
atomic batch (`sql-restore.ts`), driven by SQL from the backup row (`jsonb_populate_recordset`)
so every type comes back exactly:

- the replaced tables are deleted and re-inserted from the backup, with their original user
  references (nulled when that user has gone since); media bytes come from the backup blobs;
- services and locations in the backup are updated back to their backed-up values, by id;
- booking add-ons get their offering link back (§2);
- the services and locations the refresh **created** (named in `meta`): a service is deleted
  when no booking uses it and no provider link other than the ones the refresh added points
  at it (those links go with it), otherwise it is switched off (`is_active = false`); a
  location is deleted when no provider default, business hours, booking, provider link or
  service references it, otherwise switched off. Both lists are reported;
- the allowlisted settings are put back exactly as they were (including the old
  `allowIndexing`), and an allowlisted key that did not exist at backup time is removed;
- verification: every restored table is hashed against the backup rows with the same
  expression as the refresh; a mismatch rolls everything back with a fixed
  `refresh_verify:…` code. The restore asserts the backup exists, the allowlisted settings
  count, and the service and page references.

A restore writes **no new backup** and never deletes the backup it used, so it can be repeated.
It writes one audit row `content.refresh_restore` with counts and the names of removed and
switched-off services and locations.

### 7.3 Limits of a restore

- It undoes the content, not what happened around it. Anything edited on staging in the
  replaced tables, in services and locations that were in the backup, or in the allowlisted
  settings **after** the refresh is replaced by the backup.
- Booking add-ons created after the refresh are not in the backup's record; one whose offering
  is deleted by the restore and not recorded stays unlinked.
- A refresh-created service or location that a booking or a provider has started to use since
  is kept but switched off, not deleted. Provider links someone added to a refresh-created
  service by hand keep that service alive (switched off).
- It never touches users, bookings or any other table of §1.3.
- It fails closed: no backup gives `no_backup`; any assertion failure, a missing backup
  included, rolls back and changes nothing.
- For anything older than the last refresh, restore a Neon snapshot instead
  (`staging-runbook.md` §29).

## 8. The read-only production login

Production is read through a login that can see views and nothing else.

- **`0020_content_export_views.sql`** creates the schema `content_export` and one view per copied
  table, with **explicit columns** only: the non-user-reference columns of `tables.ts`
  (`tables.test.ts` fails when the two drift apart). The settings view filters to the seven
  allowlisted keys. The migration is idempotent (each view is dropped and re-created) and runs
  harmlessly everywhere, so the views exist on staging and on PGlite too; the engine always
  reads the source through `content_export.*`.
- **Default view security.** The views run with the rights of their owner (the migrating role),
  so the reader needs no privilege on the tables behind them and can read neither `cms_users`,
  `cms_bookings`, `cms_reviews` nor `cms_integration_settings`. Do **not** add
  `security_invoker`.
- **The grants are conditional.** The last statement of `0020` is a `DO` block that grants
  `USAGE` on the schema and `SELECT` on the twelve views to `staging_content_reader` **only if
  that role exists**. Nothing is granted on `public`. A dropped view loses its grants, so
  running `0020` again re-creates the views and grants again.
- **The role is created by the operator, with SQL, and with no other grant.** The migration
  never creates it and never revokes anything.

The operator (Arend, on the owner's go) runs on **production**, as the owner role:

```sql
CREATE ROLE staging_content_reader LOGIN PASSWORD '<from 1Password>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
```

then makes sure the views exist (`db:migrate`, `staging-runbook.md` §29) and, if the role was
created after the migration ran, re-runs the grant block:

```sql
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'staging_content_reader') THEN
  GRANT USAGE ON SCHEMA "content_export" TO "staging_content_reader";
  GRANT SELECT ON
   "content_export"."cms_locations", "content_export"."cms_services",
   "content_export"."cms_media", "content_export"."cms_media_blobs",
   "content_export"."cms_pages", "content_export"."cms_blocks",
   "content_export"."cms_navigation", "content_export"."cms_redirects",
   "content_export"."cms_offerings", "content_export"."cms_offering_variants",
   "content_export"."cms_offering_addons", "content_export"."cms_site_settings"
  TO "staging_content_reader";
 END IF;
END $$;
```

(The same block is the last statement of `drizzle/0020_content_export_views.sql`; copy it from
there if it ever changes.)

**The role must not be a member of `neon_superuser`.** Nothing in this repository says how a
role created through the Neon console or API is set up, so do not assume: create it with SQL as
above and **check** its memberships (expect zero rows):

```sql
SELECT g.rolname AS member_of
FROM pg_catalog.pg_auth_members m
JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
JOIN pg_catalog.pg_roles u ON u.oid = m.member
WHERE u.rolname = 'staging_content_reader';
```

If `neon_superuser` (or any role) shows up, revoke it (`REVOKE <role> FROM staging_content_reader;`)
before the login is used.

**The four checks that must fail.** Connect **as the login** (never as the owner) and run each;
every one must end in a permission error. If any succeeds, stop, fix the grants, and do not set
the variable:

1. `SELECT 1 FROM public.cms_users LIMIT 1;` (no access to the tables behind the views: users).
2. `SELECT 1 FROM public.cms_site_settings LIMIT 1;` (the unfiltered settings, `analytics` included).
3. `UPDATE content_export.cms_redirects SET notes = notes;` (a view is not writable by it).
4. `CREATE TABLE public.refresh_probe (i integer);` (no creation in `public`; if it succeeds,
   drop the table at once and revoke `CREATE` on `public` from the role).

And one that must work: `SELECT count(*) FROM content_export.cms_pages;`, and
`SELECT DISTINCT key FROM content_export.cms_site_settings;` returns at most the seven
allowlisted keys.

## 9. Audit rows

One row per apply (`content.refresh`) and one per restore (`content.refresh_restore`), entity
type `content_refresh`, entity id the backup id, written inside the same batch as the change.
`metadata` holds counts per table, media files and bytes, the names of services and locations
updated or created, the settings keys written (`<locale>:<key>`), the number of provider links
added, and for a restore the names of removed and switched-off services and locations. Never
content, never personal data. The row carries the acting admin's id and e-mail like any other
audit row.

## 10. Environment variables

Both are read only through `src/lib/env.ts`, both are optional, and both are set **only** in
Vercel → Environment Variables → **Preview with the branch `staging`** (never Production, never
generic Preview, never in a local `.env` file; `../DEPLOYMENT.md` §5, `.env.example`).

| Variable | Value | Sensitive |
| --- | --- | :-: |
| `CONTENT_SOURCE_DATABASE_URL` | Pooled connection string of the read-only production login (`staging_content_reader`). From 1Password. | yes |
| `STAGING_DATABASE_EXPECT_HOST` | The host name of `DATABASE_URL` on staging. A second lock against pointing the refresh at the wrong database. | no |

A missing or invalid value switches the feature **off**: the guard refuses (`source_missing`
or `unexpected_target_host`), the page names the reason, and nothing else crashes or changes. A
build never needs them.

## 11. Limits, and what to measure on staging

The code is written against library facts, not run against Neon. Measure on the first run
(`staging-runbook.md` §29 says what to record):

- **Function time limit.** The server actions run under the page's `maxDuration`, which
  `onderhoud/page.tsx` sets to 60 seconds, the most a Vercel Hobby function may use. Record
  the duration of the dry run and of the apply (the result shows it). A run killed by the limit
  leaves the lock for up to 10 minutes and, because the batch is one transaction, either the
  whole refresh or nothing.
- **The 50 MB batch guard** and Neon's documented 64 MB HTTP request limit. About 24 MB of media
  makes about 31 MB of batch (base64 plus the row texts). Record the media size and the
  batch size (media megabytes in the preview); a `batch_too_large` means the media must shrink or
  the transport must change.
- **Memory.** The function holds, at once, the source rows of every table as text, the media
  as base64, the statements built from them and the request body (one more copy of the
  parameters). Record the function's peak memory from Vercel for the first run.
- **Database storage.** Up to three backups sit next to the live content: each holds the
  copied tables as jsonb and a full copy of the media bytes. Check the Neon branch size
  before and after.
- **Cache delay.** The refresh busts every content tag (pages, navigation, settings, redirects,
  media, booking) through `revalidateContent`, but a page the CDN already holds can lag. The
  page tells the admin it can take a few minutes; record how long it really takes until `/`
  shows the new content.

## 12. Adding a column or a table later

`tables.ts` is the single source of truth, and `tables.test.ts` fails until everything agrees.

- **A new column on a copied table:** add it to the Drizzle schema, classify it in `tables.ts`
  (`copy`, `remap` or `userRef`), and ship a new migration that drops and re-creates the
  views of `0020`'s kind with the column added (a new `00NN_content_export_views_*.sql`,
  hand-written, idempotent, with the same conditional grant block). The test "every column of
  every copied table is classified" fails after the schema change, and "each view selects
  exactly the non-user-reference columns" fails until the view migration is there.
  Apply the view migration on **production first**, or the refresh reads a view without the
  column and the hash assertions fail.
- **A new table:** the test "every table of the schema is copied, never touched, or the refresh
  own" fails until it is added to `COPIED_TABLES`, `NEVER_TOUCH_TABLES` or `REFRESH_OWN_TABLES`.
  Copying a new table also needs a view, a place in the dependency order (parents before
  children) and a look at what references it.
- **A new settings key to copy:** add it to `SETTINGS_ALLOWLIST` and to the key list of the
  settings view in a new view migration; the test "the settings allowlist ... is what the owner
  decided" fails first on purpose, because the list is the owner's decision.
- **A new table with personal data:** keep it out of the refresh (`NEVER_TOUCH_TABLES`) and
  add it to `scripts/anonymize-staging.sql` as `../DEPLOYMENT.md` §7 says.
- Update this document and `staging-runbook.md` in the same branch.

## 13. Known gaps

- **Only the newest backup can be restored from the page.** An older one needs a Neon snapshot.
- **A failed run has no audit row**; the log line `[content-refresh] <code>` is its only trace.
- **The dry run lists the provider links as if the option were on**, even when the box is
  cleared for the real run.
- **`seo.allowIndexing` is only forced for what a run writes.** When production has no `seo`
  row, staging's own `seo` stays as it is.
- **A restore does not recover booking add-on links** created after the refresh (§7.3).
- **Media is copied whole**, so the size of the batch grows with the media library (§11).
- **The `batch_too_large` and function limits are untested on Neon** until the first run
  (§11).
- **No MCP tool and no CLI** exist for the refresh by design; the page is the only door.
