/**
 * The refresh engine: preview, apply, list backups, restore. It takes the two
 * databases as abstract executors (`./executor.ts`) and knows nothing about
 * the environment, permissions, sessions or Next, so the self-test drives this
 * very code with two PGlite databases. `./repo.ts` is the thin guarded wrapper
 * the pages and actions call (permission, environment guard, cache bust).
 *
 * What it guarantees, in this order:
 *  1. one run at a time (`./lock.ts`);
 *  2. production is only read, in ONE repeatable-read snapshot, through the
 *     `content_export` views; staging is only read until the single batch;
 *  3. everything staging needs to know is read BEFORE the batch; the plan
 *     (`./plan.ts`) refuses with a fixed code rather than write anything it
 *     cannot account for;
 *  4. the write is ONE transaction (`./sql-apply.ts`): backup, prune, apply,
 *     audit row, and SQL assertions that raise a fixed code on any mismatch,
 *     which rolls the whole refresh back (no backup row, no audit row, nothing);
 *  5. failures are fixed codes; nothing in an error, SQL or content is ever
 *     returned or logged by this module.
 *
 * Memory: the source's rows of every table (text) and the media bytes (base64)
 * are held at once, and so are the statements built from them; the neon
 * request body is one more copy of those parameters. See the report of
 * `docs/staging-content-refresh.md` for the numbers to measure on staging.
 */
import { errorMessage, type ContentSql } from './executor';
import { acquireRefreshLock, releaseRefreshLock } from './lock';
import { planRefresh } from './plan';
import {
  type EngineFailureCode,
  type PlanRefusal,
  type RefreshOptions,
  type RefreshPlan,
  type SourceSnapshot,
  type TableStats,
  type TargetState,
} from './plan-types';
import { VERIFY_PREFIX, buildApplyStatements, type FetchedBlob } from './sql-apply';
import {
  base64Bytes,
  chunkBlobs,
  rowTables,
  sourceBlobsStatement,
  sourceSnapshotStatements,
  targetStateStatements,
  publicRelation,
} from './sql-read';
import { RESTORE_RESULT_COLUMNS, buildRestoreStatements } from './sql-restore';
import type { SqlRow, SqlStatement } from './sql-types';
import { COPIED_TABLES } from './tables';
import type {
  ContentBackupItem,
  RefreshPreview,
  RefreshSummary,
  RestoreSummary,
  TableCounts,
} from './types';

export type Actor = { id: string; email: string };

export type EngineContext = {
  /** Staging, the app's own database. */
  target: ContentSql;
  /** Production, read only. */
  source: ContentSql;
  actor: Actor;
  /** Used for the lock; the database clock stamps everything else. */
  now: Date;
};

/** A refusal or failure: a fixed code and, for a verification failure, the fixed `refresh_verify:…` code. */
export type EngineFailure = { ok: false; code: EngineFailureCode; detail?: string };
export type EngineResult<T> = { ok: true; data: T } | EngineFailure;

const fail = (code: EngineFailureCode, detail?: string): EngineFailure =>
  detail === undefined ? { ok: false, code } : { ok: false, code, detail };

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const str = (value: unknown): string => String(value);
const num = (value: unknown): number => Number(value);
const nullableStr = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** A source that changed between the snapshot and the byte fetch, or returned something unexpected. */
class SourceChanged extends Error {}

/** Production in one snapshot. `withRows: false` (the dry run) skips the row texts. */
export async function readSource(source: ContentSql, withRows: boolean): Promise<SourceSnapshot> {
  const named = sourceSnapshotStatements(withRows);
  const results = await source.atomic(
    named.map((n) => n.statement),
    { snapshot: true },
  );
  const byName = new Map<string, SqlRow[]>();
  named.forEach((n, i) => byName.set(n.name, results[i] ?? []));
  const rows = (name: string): SqlRow[] => byName.get(name) ?? [];

  const stats: Record<string, TableStats> = {};
  for (const spec of COPIED_TABLES) {
    const row = rows(`stats:${spec.name}`)[0];
    if (!row) throw new SourceChanged();
    stats[spec.name] = { count: num(row.n), hash: str(row.h) };
  }
  const tableRows: Record<string, string> = {};
  if (withRows) {
    for (const spec of rowTables()) {
      const row = rows(`rows:${spec.name}`)[0];
      if (!row) throw new SourceChanged();
      tableRows[spec.name] = str(row.rows);
    }
  }
  return {
    stats,
    rows: tableRows,
    services: rows('services').map((r) => ({
      id: str(r.id),
      locale: str(r.locale),
      slug: str(r.slug),
      locationId: nullableStr(r.location_id),
    })),
    locations: rows('locations').map((r) => ({ id: str(r.id), name: str(r.name) })),
    variants: rows('variants').map((r) => ({
      offeringId: str(r.offering_id),
      audience: str(r.audience),
      serviceId: nullableStr(r.service_id),
    })),
    settings: rows('settings').map((r) => ({
      locale: str(r.locale),
      key: str(r.key),
      vtype: nullableStr(r.vtype),
      vhash: str(r.vhash),
    })),
    blobs: rows('blobs').map((r) => ({ mediaId: str(r.media_id), bytes: num(r.bytes) })),
  };
}

/**
 * The media bytes as base64, a few MB per request (outside the snapshot: the
 * hash assertions in the batch catch a blob that changed since). A blob that is
 * missing or has a different size than the snapshot's manifest stops the run.
 */
export async function fetchBlobs(
  source: ContentSql,
  manifest: SourceSnapshot['blobs'],
): Promise<FetchedBlob[]> {
  const expected = new Map(manifest.map((b) => [b.mediaId, b.bytes]));
  const out: FetchedBlob[] = [];
  for (const chunk of chunkBlobs(manifest)) {
    const statement = sourceBlobsStatement(chunk);
    const rows = await source.query(statement.text, statement.params);
    if (rows.length !== chunk.length) throw new SourceChanged();
    for (const row of rows) {
      const mediaId = str(row.media_id);
      const dataB64 = str(row.data_b64);
      if (expected.get(mediaId) !== base64Bytes(dataB64)) throw new SourceChanged();
      out.push({ mediaId, dataB64, createdAt: str(row.created_at) });
    }
  }
  return out;
}

export async function readTarget(target: ContentSql): Promise<TargetState> {
  const named = targetStateStatements();
  const results = await target.atomic(named.map((n) => n.statement));
  const byName = new Map<string, SqlRow[]>();
  named.forEach((n, i) => byName.set(n.name, results[i] ?? []));
  const rows = (name: string): SqlRow[] => byName.get(name) ?? [];
  const counts: Record<string, number> = {};
  const countRow = rows('counts')[0] ?? {};
  for (const spec of COPIED_TABLES) counts[spec.name] = num(countRow[spec.name]);
  return {
    counts,
    services: rows('services').map((r) => ({
      id: str(r.id),
      locale: str(r.locale),
      slug: str(r.slug),
    })),
    locations: rows('locations').map((r) => ({ id: str(r.id), name: str(r.name) })),
    providers: rows('providers').map((r) => ({
      id: str(r.id),
      displayName: str(r.display_name),
      offered: num(r.offered),
    })),
    settings: rows('settings').map((r) => ({
      locale: str(r.locale),
      key: str(r.key),
      vhash: str(r.vhash),
    })),
  };
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/** What a refresh would do. Reads only; takes no lock. */
export async function runPreview(
  ctx: Pick<EngineContext, 'target' | 'source'>,
): Promise<EngineResult<RefreshPreview>> {
  let source: SourceSnapshot;
  try {
    source = await readSource(ctx.source, false);
  } catch (error) {
    return fail(error instanceof SourceChanged ? 'source_changed' : 'source_unreadable');
  }
  let target: TargetState;
  try {
    target = await readTarget(ctx.target);
  } catch {
    return fail('target_unreadable');
  }
  const planned = planRefresh(source, target, { linkNewServices: true });
  return planned.ok ? { ok: true, data: planned.plan.preview } : fail(planned.code);
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * The largest apply batch (statement text plus parameters, in characters) the
 * engine sends. The batch travels as ONE HTTP request and Neon's HTTP API
 * documents a 64 MB request limit (not verifiable from the library source); a
 * bigger batch is refused up front, with nothing written, instead of failing
 * half-way through an upload. About 24 MB of media makes about 31 MB.
 */
export const MAX_BATCH_BYTES = 50 * 1024 * 1024;

export function batchBytes(statements: readonly SqlStatement[]): number {
  let total = 0;
  for (const s of statements) {
    total += s.text.length;
    for (const p of s.params) total += typeof p === 'string' ? p.length : 8;
  }
  return total;
}

const VERIFY_CODE = new RegExp(`${VERIFY_PREFIX}[a-z0-9_]+(?::[a-z0-9_]+)?`);

/** The fixed `refresh_verify:…` code inside a database error, or undefined. */
export function verifyCodeOf(error: unknown): string | undefined {
  return VERIFY_CODE.exec(errorMessage(error))?.[0];
}

function toSummary(plan: RefreshPlan, backupId: string, startedAt: number): RefreshSummary {
  const p = plan.preview;
  return {
    backupId,
    applied: { ...p.source },
    media: p.media,
    settingsWritten: plan.settingKeys.map(([locale, key]) => `${locale}:${key}`),
    services: { updated: p.services.updated, created: p.services.created },
    locations: { updated: p.locations.updated, created: p.locations.created },
    providerLinksAdded: p.providerLinks,
    durationMs: Date.now() - startedAt,
  };
}

/** Releases the lock; a failure here is harmless (the lock expires by itself). */
async function release(target: ContentSql, runId: string): Promise<void> {
  try {
    await releaseRefreshLock(target, runId);
  } catch {
    /* expires after ten minutes */
  }
}

export async function runRefresh(
  ctx: EngineContext,
  options: RefreshOptions,
): Promise<EngineResult<RefreshSummary>> {
  const startedAt = Date.now();
  const runId = crypto.randomUUID();
  try {
    if (!(await acquireRefreshLock(ctx.target, runId, ctx.now))) return fail('locked');
  } catch {
    return fail('target_unreadable');
  }
  try {
    let source: SourceSnapshot;
    let blobs: FetchedBlob[];
    try {
      source = await readSource(ctx.source, true);
      blobs = await fetchBlobs(ctx.source, source.blobs);
    } catch (error) {
      return fail(error instanceof SourceChanged ? 'source_changed' : 'source_unreadable');
    }
    let target: TargetState;
    try {
      target = await readTarget(ctx.target);
    } catch {
      return fail('target_unreadable');
    }
    const planned = planRefresh(source, target, options);
    if (!planned.ok) return fail(planned.code);

    const backupId = crypto.randomUUID();
    const statements = buildApplyStatements({
      plan: planned.plan,
      source,
      blobs,
      backupId,
      auditId: crypto.randomUUID(),
      actor: ctx.actor,
    });
    if (batchBytes(statements) > MAX_BATCH_BYTES) return fail('batch_too_large');
    try {
      await ctx.target.atomic(statements);
    } catch (error) {
      const detail = verifyCodeOf(error);
      return detail === undefined ? fail('apply_failed') : fail('verify_failed', detail);
    }
    return { ok: true, data: toSummary(planned.plan, backupId, startedAt) };
  } finally {
    await release(ctx.target, runId);
  }
}

// ---------------------------------------------------------------------------
// Backups and restore
// ---------------------------------------------------------------------------

const BACKUPS = publicRelation('cms_content_refresh_backups');

function parseCounts(value: unknown): TableCounts {
  const raw = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  const counts: TableCounts = {};
  if (raw && typeof raw === 'object') {
    for (const [key, n] of Object.entries(raw)) counts[key] = Number(n);
  }
  return counts;
}

/** The kept backups, newest first. */
export async function listBackups(target: ContentSql): Promise<ContentBackupItem[]> {
  const rows = await target.query(
    `SELECT b.id, to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at, ` +
      `(SELECT u.email FROM ${publicRelation('cms_users')} u WHERE u.id = b.created_by) AS created_by_email, ` +
      `b.counts, b.media_files, b.media_bytes::text AS media_bytes ` +
      `FROM ${BACKUPS} b ORDER BY b.created_at DESC, b.id DESC`,
  );
  return rows.map((r) => ({
    id: str(r.id),
    createdAt: str(r.created_at),
    createdByEmail: nullableStr(r.created_by_email),
    counts: parseCounts(r.counts),
    media: { files: num(r.media_files), bytes: num(r.media_bytes) },
  }));
}

/** Puts the newest backup back, in one transaction. */
export async function runRestore(
  ctx: Omit<EngineContext, 'source'>,
): Promise<EngineResult<RestoreSummary>> {
  const startedAt = Date.now();
  const runId = crypto.randomUUID();
  try {
    if (!(await acquireRefreshLock(ctx.target, runId, ctx.now))) return fail('locked');
  } catch {
    return fail('target_unreadable');
  }
  try {
    let backup: SqlRow | undefined;
    try {
      [backup] = await ctx.target.query(
        `SELECT id, counts FROM ${BACKUPS} ORDER BY created_at DESC, id DESC LIMIT 1`,
      );
    } catch {
      return fail('target_unreadable');
    }
    if (!backup) return fail('no_backup');
    const backupId = str(backup.id);
    const statements = buildRestoreStatements({
      backupId,
      auditId: crypto.randomUUID(),
      actor: ctx.actor,
    });
    let results: SqlRow[][];
    try {
      results = await ctx.target.atomic(statements);
    } catch (error) {
      const detail = verifyCodeOf(error);
      return detail === undefined ? fail('apply_failed') : fail('verify_failed', detail);
    }
    const last = results[results.length - 1]?.[0] ?? {};
    const list = (column: (typeof RESTORE_RESULT_COLUMNS)[number]): string[] => {
      const raw = last[column];
      const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return Array.isArray(parsed) ? parsed.map(String) : [];
    };
    return {
      ok: true,
      data: {
        backupId,
        restored: parseCounts(backup.counts),
        servicesRemoved: list('services_removed'),
        servicesDeactivated: list('services_deactivated'),
        locationsRemoved: list('locations_removed'),
        locationsDeactivated: list('locations_deactivated'),
        durationMs: Date.now() - startedAt,
      },
    };
  } finally {
    await release(ctx.target, runId);
  }
}

export type { EngineFailureCode, PlanRefusal };
