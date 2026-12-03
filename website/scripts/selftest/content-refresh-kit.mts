/**
 * Self-test section 22, shared helpers ("Refresh staging from production"):
 *
 *  - {@link tableFingerprints}: an own hash of every table, over the FULL row
 *    content (`row::text`), independent of the engine's hash;
 *  - {@link compareContent}: an independent row-by-row comparison of what
 *    production exports and what staging holds, column by column as text, with
 *    the documented differences applied in plain code (matched services and
 *    locations keep their staging id, references compare by natural key,
 *    `seo.allowIndexing` is false) and none of the engine's SQL;
 *  - {@link engineStats}: the engine's own count and hash of both sides;
 *  - {@link withWorld}: opens a pair of databases, and proves production was
 *    not changed by whatever the scenario did (item 7).
 */
import type { PGlite } from '@electric-sql/pglite';
import type { ContentSql } from '@/lib/content-refresh/executor';
import { tableStatsSql } from '@/lib/content-refresh/sql-hash';
import {
  SOURCE_LOOKUPS,
  TARGET_LOOKUPS,
  exportRelation,
  publicRelation,
} from '@/lib/content-refresh/sql-read';
import { COPIED_TABLES, type TableSpec } from '@/lib/content-refresh/tables';
import { openWorld, type Templates, type Tweak, type World } from './content-refresh-fixture.mjs';

export type Check = (label: string, condition: boolean, detail?: string) => void;

export const ACTOR = { id: 'u-s-admin', email: 'admin-s@example.test' };

/** What every part of the section shares. */
export type Shared = {
  check: Check;
  tally: SourceTally;
  templates: Templates;
  /** Staging exactly as the fixture seeds it, for comparing rows the refresh must have left alone. */
  pristine: PGlite;
};

/** The engine's context over a world; `now` is the lock's clock. */
export const ctxOf = (w: World, source: ContentSql = w.source, now: Date = new Date()) => ({
  target: w.target,
  source,
  actor: ACTOR,
  now,
});

type Fingerprints = Record<string, string>;

/** Every base table of `public`, with the md5 of its rows (order independent, full row text). */
export async function tableFingerprints(
  db: PGlite,
  only?: readonly string[],
  where: Record<string, string> = {},
): Promise<Fingerprints> {
  const names =
    only ??
    (
      await db.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
      )
    ).rows.map((r) => r.table_name);
  const out: Fingerprints = {};
  for (const name of names) {
    const filter = where[name] ? ` WHERE ${where[name]}` : '';
    const r = await db.query<{ h: string; n: number }>(
      `SELECT md5(coalesce(string_agg(md5(x::text), '' ORDER BY md5(x::text)), '')) AS h, count(*)::int AS n
       FROM "public"."${name}" x${filter}`,
    );
    out[name] = `${r.rows[0]!.n}:${r.rows[0]!.h}`;
  }
  return out;
}

/** Table names whose fingerprints differ (or exist on one side only). */
export function changedTables(before: Fingerprints, after: Fingerprints): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((name) => before[name] !== after[name])
    .sort();
}

export async function count(db: PGlite, sqlText: string, params: unknown[] = []): Promise<number> {
  const r = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sqlText}) q`, params);
  return r.rows[0]!.n;
}

// ---------------------------------------------------------------------------
// The independent comparison
// ---------------------------------------------------------------------------

type TextRow = Record<string, string | null>;

async function viewColumns(prod: PGlite, table: string): Promise<string[]> {
  const r = await prod.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'content_export' AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return r.rows.map((x) => x.column_name);
}

/** Every column as text (bytes as hex). Both sessions run in UTC, so timestamps print alike. */
async function textRows(
  db: PGlite,
  schema: string,
  table: string,
  columns: string[],
): Promise<TextRow[]> {
  const select = columns
    .map((c) =>
      table === 'cms_media_blobs' && c === 'data'
        ? `encode("data", 'hex') AS "data"`
        : `"${c}"::text AS "${c}"`,
    )
    .join(', ');
  return (await db.query<TextRow>(`SELECT ${select} FROM "${schema}"."${table}"`)).rows;
}

const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, v]) => [k, sortKeys(v)]),
        )
      : value;

const canonicalJson = (text: string | null): string =>
  JSON.stringify(sortKeys(text === null ? null : (JSON.parse(text) as unknown)));

type Lookup = { serviceKey: Map<string, string>; locationName: Map<string, string> };

async function lookups(db: PGlite, schema: string): Promise<Lookup> {
  const services = await db.query<{ id: string; locale: string; slug: string }>(
    `SELECT id, locale, slug FROM "${schema}"."cms_services"`,
  );
  const locations = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM "${schema}"."cms_locations"`,
  );
  return {
    serviceKey: new Map(services.rows.map((s) => [s.id, `${s.locale}/${s.slug}`])),
    locationName: new Map(locations.rows.map((l) => [l.id, l.name])),
  };
}

/** A row in the form both sides must agree on: ids of matched rows and references become natural keys. */
function normalise(table: string, row: TextRow, look: Lookup, onProd: boolean): TextRow {
  const out: TextRow = { ...row };
  if (table === 'cms_services' || table === 'cms_locations') delete out.id;
  if (table === 'cms_services' && out.location_id !== null && out.location_id !== undefined) {
    out.location_id = look.locationName.get(out.location_id) ?? `?${out.location_id}`;
  }
  if (
    table === 'cms_offering_variants' &&
    out.service_id !== null &&
    out.service_id !== undefined
  ) {
    out.service_id = look.serviceKey.get(out.service_id) ?? `?${out.service_id}`;
  }
  if (table === 'cms_site_settings') {
    const value = JSON.parse(out.value ?? 'null') as Record<string, unknown>;
    // staging holds production's value with allowIndexing false; production's own is the source of it
    out.value = canonicalJson(
      JSON.stringify(out.key === 'seo' && onProd ? { ...value, allowIndexing: false } : value),
    );
  }
  return out;
}

const signature = (row: TextRow): string =>
  JSON.stringify(
    Object.keys(row)
      .sort()
      .map((k) => [k, row[k]]),
  );

/**
 * What differs between production's export and staging's copied tables, as
 * `table: reason` lines; empty when staging equals production apart from the
 * documented differences. Rows are compared column by column as text.
 */
export async function compareContent(prod: PGlite, stg: PGlite): Promise<string[]> {
  const problems: string[] = [];
  const prodLook = await lookups(prod, 'content_export');
  const stgLook = await lookups(stg, 'public');
  for (const spec of COPIED_TABLES) {
    const table = spec.name;
    const columns = await viewColumns(prod, table);
    const prodRows = (await textRows(prod, 'content_export', table, columns)).map((r) =>
      normalise(table, r, prodLook, true),
    );
    let stgRows = (await textRows(stg, 'public', table, columns)).map((r) =>
      normalise(table, r, stgLook, false),
    );
    // Staging keeps rows production does not have: compare only what production has.
    const keyOf = (r: TextRow): string | null =>
      table === 'cms_services'
        ? `${r.locale}/${r.slug}`
        : table === 'cms_locations'
          ? (r.name ?? null)
          : table === 'cms_site_settings'
            ? `${r.locale}/${r.key}`
            : null;
    if (spec.mode !== 'replace') {
      const wanted = new Set(prodRows.map(keyOf));
      stgRows = stgRows.filter((r) => wanted.has(keyOf(r)));
    }
    const a = prodRows.map(signature).sort();
    const b = stgRows.map(signature).sort();
    if (a.length !== b.length) {
      problems.push(`${table}: ${a.length} rows on production, ${b.length} on staging`);
    } else {
      const at = a.findIndex((s, i) => s !== b[i]);
      if (at >= 0) problems.push(`${table}: row ${at} differs`);
    }
  }
  const sizes = async (db: PGlite, schema: string) =>
    (
      await db.query<{ n: number; b: string }>(
        `SELECT count(*)::int AS n, coalesce(sum(octet_length(data)), 0)::text AS b FROM "${schema}"."cms_media_blobs"`,
      )
    ).rows[0]!;
  const [ps, ss] = [await sizes(prod, 'content_export'), await sizes(stg, 'public')];
  if (ps.n !== ss.n || ps.b !== ss.b) {
    problems.push(
      `blobs: ${ps.n} files / ${ps.b} bytes on production, ${ss.n} / ${ss.b} on staging`,
    );
  }
  return problems;
}

/** The engine's own `{ n, h }` of every copied table, production through the views, staging through `public`. */
export async function engineStats(prod: PGlite, stg: PGlite) {
  const out: { table: string; prod: string; stg: string }[] = [];
  for (const spec of COPIED_TABLES) {
    const prodStat = (
      await prod.query<{ n: number; h: string }>(
        tableStatsSql(spec, { relation: exportRelation(spec.name), lookups: SOURCE_LOOKUPS }),
      )
    ).rows[0]!;
    const keys = await naturalKeys(prod, spec);
    const stgSql = tableStatsSql(spec, {
      relation: publicRelation(spec.name),
      lookups: TARGET_LOOKUPS,
      keyParam: keys ? 1 : undefined,
    });
    const stgStat = (await stg.query<{ n: number; h: string }>(stgSql, keys ? [keys] : []))
      .rows[0]!;
    out.push({
      table: spec.name,
      prod: `${prodStat.n}:${prodStat.h}`,
      stg: `${stgStat.n}:${stgStat.h}`,
    });
  }
  return out;
}

async function naturalKeys(prod: PGlite, spec: TableSpec): Promise<string | undefined> {
  if (!spec.natural) return undefined;
  const cols = spec.natural.map((c) => `"${c}"`).join(', ');
  const r = await prod.query<{ k: string }>(
    `SELECT coalesce(jsonb_agg(jsonb_build_array(${cols})), '[]'::jsonb)::text AS k FROM "content_export"."${spec.name}"`,
  );
  return r.rows[0]!.k;
}

// ---------------------------------------------------------------------------
// Worlds that prove production is not written
// ---------------------------------------------------------------------------

/** What every scenario's production looked like before and after (item 7). */
export type SourceTally = {
  scenarios: number;
  violations: string[];
  statements: number;
  nonSelect: string[];
};

export function newTally(): SourceTally {
  return { scenarios: 0, violations: [], statements: 0, nonSelect: [] };
}

export async function withWorld(
  templates: Templates,
  tally: SourceTally,
  name: string,
  tweak: Tweak,
  run: (world: World) => Promise<void>,
): Promise<void> {
  const world = await openWorld(templates, tweak);
  try {
    const before = await tableFingerprints(world.prod);
    await run(world);
    const after = await tableFingerprints(world.prod);
    // A scenario that changes production on purpose (a tweak after this point) is not allowed: tweaks run before.
    const changed = changedTables(before, after);
    tally.scenarios += 1;
    tally.statements += world.log.length;
    tally.nonSelect.push(...world.log.filter((text) => !/^\s*select\s/i.test(text)));
    if (changed.length > 0) tally.violations.push(`${name}: ${changed.join(', ')}`);
  } finally {
    await world.close();
  }
}

// ---------------------------------------------------------------------------
// Small queries
// ---------------------------------------------------------------------------

export const value = async <T,>(db: PGlite, sqlText: string, params: unknown[] = []): Promise<T> =>
  (await db.query<{ v: T }>(sqlText, params)).rows[0]!.v;

export const settingJson = (db: PGlite, key: string) =>
  value<unknown>(db, `SELECT value AS v FROM cms_site_settings WHERE key = $1`, [key]);

export const ids = async (db: PGlite, sqlText: string): Promise<string[]> =>
  (await db.query<{ v: string }>(sqlText)).rows.map((r) => r.v);

/** Hash of a table without one column (the column a documented rule may change). */
export const hashWithout = (db: PGlite, table: string, column: string) =>
  value<string>(
    db,
    `SELECT md5(coalesce(string_agg(md5((to_jsonb(x) - $1)::text), '' ORDER BY md5((to_jsonb(x) - $1)::text)), '')) AS v FROM "${table}" x`,
    [column],
  );
