import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getTableColumns, is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  COPIED_TABLES,
  EXPORT_SCHEMA,
  NEVER_COPY_SETTING_KEYS,
  NEVER_TOUCH_TABLES,
  REFRESH_OWN_TABLES,
  REMAP_TABLE,
  SETTINGS_ALLOWLIST,
  exportColumns,
  hashColumns,
  ident,
  tableSpec,
  userRefColumns,
  type ColumnType,
} from './tables';

/**
 * This file is what keeps `tables.ts` honest: it reads the REAL Drizzle schema
 * and the real migrations, so it fails when a column, a table or a view is
 * added without a decision here.
 */

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DB_DIR = join(ROOT, 'src', 'db');

/** The SQL without its comment lines (comments may name what the file must not do). */
function code(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--') || line.includes('statement-breakpoint'))
    .join('\n');
}

async function loadSchemaTables(): Promise<Map<string, PgTable>> {
  const files = readdirSync(DB_DIR).filter((f) => /schema\.ts$/.test(f));
  const tables = new Map<string, PgTable>();
  for (const file of files) {
    const mod = (await import(/* @vite-ignore */ pathToFileURL(join(DB_DIR, file)).href)) as Record<
      string,
      unknown
    >;
    for (const value of Object.values(mod)) {
      if (is(value, PgTable)) tables.set(getTableConfig(value).name, value);
    }
  }
  return tables;
}

const SQL_TYPE: Record<string, ColumnType> = {
  text: 'text',
  integer: 'int',
  boolean: 'bool',
  jsonb: 'json',
  'timestamp with time zone': 'ts',
  bytea: 'bytea',
};

function columnType(column: { columnType: string; getSQLType(): string }): ColumnType {
  if (column.columnType === 'PgEnumColumn') return 'enum';
  const mapped = SQL_TYPE[column.getSQLType()];
  if (!mapped) throw new Error(`unclassified SQL type ${column.getSQLType()}`);
  return mapped;
}

describe('tables.ts against the Drizzle schema', () => {
  it('finds the schema tables (sanity)', async () => {
    const tables = await loadSchemaTables();
    expect(tables.has('cms_pages')).toBe(true);
    expect(tables.has('users')).toBe(true);
    expect(tables.has('cms_content_refresh_lock')).toBe(true);
    expect(tables.size).toBeGreaterThan(40);
  });

  it('every table of the schema is copied, never touched, or the refresh own: a new table forces a decision', async () => {
    const tables = await loadSchemaTables();
    const copied = COPIED_TABLES.map((t) => t.name);
    const classified = [...copied, ...NEVER_TOUCH_TABLES, ...REFRESH_OWN_TABLES];
    expect(new Set(classified).size).toBe(classified.length); // no table in two lists
    const unclassified = [...tables.keys()].filter((name) => !classified.includes(name));
    expect(unclassified).toEqual([]);
    const stale = classified.filter((name) => !tables.has(name));
    expect(stale).toEqual([]);
  });

  it('every column of every copied table is classified, with the right type, and nothing classified is missing', async () => {
    const tables = await loadSchemaTables();
    for (const spec of COPIED_TABLES) {
      const table = tables.get(spec.name);
      expect(table, spec.name).toBeDefined();
      const real = Object.values(getTableColumns(table!));
      const realByName = new Map(real.map((c) => [c.name, c]));
      expect(spec.columns.map((c) => c.name).sort(), spec.name).toEqual(
        [...realByName.keys()].sort(),
      );
      for (const col of spec.columns) {
        expect(columnType(realByName.get(col.name)!), `${spec.name}.${col.name}`).toBe(col.type);
      }
    }
  });

  it('user references are exactly the columns with a foreign key to cms_users', async () => {
    const tables = await loadSchemaTables();
    for (const spec of COPIED_TABLES) {
      const config = getTableConfig(tables.get(spec.name)!);
      const toUsers = new Set<string>();
      for (const fk of config.foreignKeys) {
        const ref = fk.reference();
        if (getTableConfig(ref.foreignTable).name === 'cms_users') {
          for (const c of ref.columns) toUsers.add(c.name);
        }
      }
      const classified = userRefColumns(spec).map((c) => c.name);
      expect(classified.sort(), spec.name).toEqual([...toUsers].sort());
    }
  });

  it('remapped columns point at the table their mapping names; no other column references a mapped table', async () => {
    const tables = await loadSchemaTables();
    for (const spec of COPIED_TABLES) {
      const config = getTableConfig(tables.get(spec.name)!);
      const remapped = new Map<string, string>();
      for (const fk of config.foreignKeys) {
        const ref = fk.reference();
        const foreign = getTableConfig(ref.foreignTable).name;
        if (foreign === 'cms_services' || foreign === 'cms_locations') {
          for (const c of ref.columns) remapped.set(c.name, foreign);
        }
      }
      const classified = new Map(
        spec.columns
          .filter((c) => c.role === 'remap')
          .map((c) => [c.name, REMAP_TABLE[c.remap!]] as const),
      );
      expect([...classified.entries()].sort(), spec.name).toEqual([...remapped.entries()].sort());
    }
  });

  it('role invariants: ordering and natural keys exist, ids are mapped only in upserted tables, bytes only in the blob table', () => {
    for (const spec of COPIED_TABLES) {
      const names = spec.columns.map((c) => c.name);
      for (const o of spec.orderBy) expect(names, `${spec.name} orderBy ${o}`).toContain(o);
      for (const n of spec.natural ?? []) expect(names, `${spec.name} natural ${n}`).toContain(n);
      const mapped = spec.columns.filter((c) => c.role === 'mappedId');
      expect(mapped.length, spec.name).toBe(spec.mode === 'upsert' ? 1 : 0);
      if (spec.mode !== 'replace') expect(spec.natural?.length, spec.name).toBeGreaterThan(0);
      expect(spec.columns.length).toBeLessThanOrEqual(90);
      for (const c of spec.columns) {
        if (c.type === 'bytea') expect(spec.name).toBe('cms_media_blobs');
        ident(c.name);
      }
      ident(spec.name);
    }
  });

  it('the natural keys of the upserted tables are backed by a unique index or key', async () => {
    const tables = await loadSchemaTables();
    const services = getTableConfig(tables.get('cms_services')!);
    expect(
      services.indexes.some(
        (i) =>
          i.config.unique &&
          i.config.columns.map((c) => (c as { name: string }).name).join() === 'locale,slug',
      ),
    ).toBe(true);
    const settings = getTableConfig(tables.get('cms_site_settings')!);
    expect(settings.primaryKeys[0]?.columns.map((c) => c.name)).toEqual(['locale', 'key']);
    // `cms_locations.name` is NOT unique in the schema: the plan refuses duplicate names instead.
    const locations = getTableConfig(tables.get('cms_locations')!);
    expect(locations.indexes.some((i) => i.config.unique)).toBe(false);
  });

  it('the settings allowlist and the never-copy keys are what the owner decided', () => {
    expect(SETTINGS_ALLOWLIST).toEqual([
      'site',
      'organization',
      'seo',
      'contact',
      'booking',
      'business',
      'rules',
    ]);
    expect(NEVER_COPY_SETTING_KEYS).toEqual(['analytics']);
    for (const key of NEVER_COPY_SETTING_KEYS) expect(SETTINGS_ALLOWLIST).not.toContain(key);
  });

  it('personal data and credentials are in the never-touch list', () => {
    for (const t of [
      'cms_users',
      'cms_sessions',
      'cms_bookings',
      'cms_reviews',
      'cms_integration_settings',
      'cms_api_tokens',
      'cms_staging_gate_accounts',
      'cms_audit_log',
    ]) {
      expect(NEVER_TOUCH_TABLES).toContain(t);
    }
  });

  it('hash columns exclude user references and the id of upserted tables', () => {
    for (const spec of COPIED_TABLES) {
      const hashed = hashColumns(spec).map((c) => c.name);
      for (const c of userRefColumns(spec)) expect(hashed).not.toContain(c.name);
      for (const c of spec.columns.filter((x) => x.role === 'mappedId')) {
        expect(hashed).not.toContain(c.name);
      }
    }
    expect(exportColumns(tableSpec('cms_pages')).some((c) => c.name === 'updated_by')).toBe(false);
  });
});

describe('0020_content_export_views.sql against tables.ts', () => {
  const sql = readFileSync(join(ROOT, 'drizzle', '0020_content_export_views.sql'), 'utf8');
  const views = [
    ...sql.matchAll(
      /CREATE OR REPLACE VIEW "content_export"\."(\w+)"(?: WITH \(security_barrier = true\))? AS\s+SELECT\s+([\s\S]*?)\s+FROM public\.(\w+)(?:\s+WHERE ([^;]+))?;/g,
    ),
  ].map((m) => ({
    name: m[1]!,
    columns: m[2]!.split(',').map((c) => c.trim()),
    from: m[3]!,
    where: m[4]?.trim(),
  }));

  it('has exactly one view per copied table, reading that table', () => {
    expect(views.map((v) => v.name).sort()).toEqual(COPIED_TABLES.map((t) => t.name).sort());
    for (const v of views) expect(v.from).toBe(v.name);
  });

  it('each view selects exactly the non-user-reference columns, in order, explicitly', () => {
    for (const spec of COPIED_TABLES) {
      const view = views.find((v) => v.name === spec.name)!;
      expect(view.columns, spec.name).toEqual(exportColumns(spec).map((c) => c.name));
      expect(view.columns).not.toContain('*');
      expect(view.columns.join()).not.toMatch(/created_by|updated_by|decided_by/);
    }
  });

  it('only the settings view filters, and its key list equals the allowlist', () => {
    for (const v of views) {
      if (v.name !== 'cms_site_settings') expect(v.where, v.name).toBeUndefined();
    }
    const settings = views.find((v) => v.name === 'cms_site_settings')!;
    const keys = [...settings.where!.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect(keys).toEqual([...SETTINGS_ALLOWLIST]);
    expect(settings.where).toMatch(/^key IN \(/);
  });

  it('grants USAGE and SELECT on exactly these views, only when the role exists, and nothing on public', () => {
    const body = code(sql);
    const block = body.slice(body.lastIndexOf('DO $$'));
    expect(block).toMatch(
      /IF EXISTS \(SELECT 1 FROM pg_catalog\.pg_roles WHERE rolname = 'staging_content_reader'\)/,
    );
    expect(block).toMatch(/GRANT USAGE ON SCHEMA "content_export" TO "staging_content_reader"/);
    const granted = [...block.matchAll(/"content_export"\."(\w+)"/g)].map((m) => m[1]).sort();
    expect(granted).toEqual(COPIED_TABLES.map((t) => t.name).sort());
    expect(block).not.toMatch(/public/i);
    expect(body).not.toMatch(/CREATE ROLE|ALTER ROLE|PASSWORD|security_invoker|REVOKE/i);
    expect(body).not.toMatch(/GRANT[^;]*public\./i);
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS "${EXPORT_SCHEMA}"`);
  });

  it('can be run twice without dropping views or changing tables', () => {
    for (const spec of COPIED_TABLES) {
      expect(sql).toContain(`CREATE OR REPLACE VIEW "content_export"."${spec.name}"`);
    }
    expect(code(sql)).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bALTER TABLE\b/i);
    expect(sql).toContain(
      'VIEW "content_export"."cms_site_settings" WITH (security_barrier = true) AS',
    );
  });
});

describe('0019 and the journal', () => {
  it('registers both migrations in order and guards the tables and the function', () => {
    const journal = JSON.parse(
      readFileSync(join(ROOT, 'drizzle', 'meta', '_journal.json'), 'utf8'),
    ) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf('0019_cms_content_refresh')).toBe(19);
    expect(tags.indexOf('0020_content_export_views')).toBe(20);
    const whens = journal.entries.map((e) => e.when);
    expect([...whens].sort((a, b) => a - b)).toEqual(whens);
    const sql = readFileSync(join(ROOT, 'drizzle', '0019_cms_content_refresh.sql'), 'utf8');
    for (const t of REFRESH_OWN_TABLES) expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "${t}"`);
    expect(code(sql)).not.toMatch(
      /\bDROP\b|\bTRUNCATE\b|^\s*DELETE\b|ALTER TABLE "cms_(?!content_refresh)/m,
    );
    expect(sql).toContain('CREATE OR REPLACE FUNCTION "cms_content_refresh_assert"');
  });

  it('drizzle.config.ts and src/db/cms.ts list every schema file', () => {
    const files = readdirSync(DB_DIR).filter((f) => /schema\.ts$/.test(f));
    const config = readFileSync(join(ROOT, 'drizzle.config.ts'), 'utf8');
    const cms = readFileSync(join(DB_DIR, 'cms.ts'), 'utf8');
    for (const file of files) {
      expect(config, file).toContain(`./src/db/${file}`);
      expect(cms, file).toContain(`./${file.replace(/\.ts$/, '')}`);
    }
  });
});
