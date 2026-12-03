import { describe, expect, it } from 'vitest';
import {
  literal,
  rowTextSql,
  settingValueSql,
  tableStatsSql,
  tableStatsStatement,
} from './sql-hash';
import { SOURCE_LOOKUPS, TARGET_LOOKUPS, exportRelation, publicRelation } from './sql-read';
import { COPIED_TABLES, hashColumns, tableSpec, userRefColumns } from './tables';

describe('the content hash expression', () => {
  it('is the same SQL on every side: only the relation (and the remap lookups) differ', () => {
    for (const spec of COPIED_TABLES) {
      const source = tableStatsSql(spec, {
        relation: exportRelation(spec.name),
        lookups: SOURCE_LOOKUPS,
      });
      const target = tableStatsSql(spec, {
        relation: publicRelation(spec.name),
        lookups: TARGET_LOOKUPS,
      });
      const normalised = source.replaceAll('"content_export"', '"X"').replaceAll('"public"', '"X"');
      expect(target.replaceAll('"public"', '"X"')).toBe(normalised);
    }
  });

  it('does not depend on the session time zone, row order, collation or physical column order', () => {
    const sql = tableStatsSql(tableSpec('cms_pages'), {
      relation: publicRelation('cms_pages'),
      lookups: TARGET_LOOKUPS,
    });
    // timestamps rendered in UTC with microseconds, never through the session zone
    expect(sql).toContain(`AT TIME ZONE 'UTC'`);
    expect(sql).toContain('HH24:MI:SS.US');
    // rows ordered by their own digest, byte-wise
    expect(sql).toContain(`ORDER BY x.h COLLATE "C"`);
    // jsonb through its canonical text (inside a JSON array), bytea through md5, enum as text
    expect(sql).toContain('jsonb_build_array(');
    expect(sql).toContain('"status"::text');
    const blobs = tableStatsSql(tableSpec('cms_media_blobs'), {
      relation: publicRelation('cms_media_blobs'),
      lookups: TARGET_LOOKUPS,
    });
    expect(blobs).toContain('md5(t."data")');
    // columns are named, in the order of tables.ts
    const names = hashColumns(tableSpec('cms_pages')).map((c) => c.name);
    const positions = names.map((n) => sql.indexOf(`t."${n}"`));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('hashes copied and key columns only: no user reference, no id of an upserted table', () => {
    for (const spec of COPIED_TABLES) {
      const row = rowTextSql(spec, 't', TARGET_LOOKUPS);
      for (const c of userRefColumns(spec))
        expect(row, `${spec.name}.${c.name}`).not.toContain(`t."${c.name}"`);
      for (const c of spec.columns.filter((x) => x.role === 'mappedId')) {
        expect(row, `${spec.name}.${c.name}`).not.toContain(`t."${c.name}"`);
      }
      for (const c of hashColumns(spec).filter((x) => x.role !== 'remap')) {
        expect(row, `${spec.name}.${c.name}`).toContain(`t."${c.name}"`);
      }
    }
  });

  it('hashes a remapped reference by VALUE: the natural key of what it points at', () => {
    const variants = rowTextSql(tableSpec('cms_offering_variants'), 't', TARGET_LOOKUPS);
    expect(variants).toContain(
      `(SELECT jsonb_build_array(r."locale", r."slug") FROM "public"."cms_services" r WHERE r."id" = t."service_id")`,
    );
    const services = rowTextSql(tableSpec('cms_services'), 't', SOURCE_LOOKUPS);
    expect(services).toContain(
      `(SELECT jsonb_build_array(r."name") FROM "content_export"."cms_locations" r WHERE r."id" = t."location_id")`,
    );
  });

  it('the empty set has one hash, on every side (md5 of the empty string)', () => {
    const sql = tableStatsSql(tableSpec('cms_redirects'), {
      relation: publicRelation('cms_redirects'),
      lookups: TARGET_LOOKUPS,
    });
    expect(sql).toContain(`coalesce(string_agg(x.h, '' ORDER BY x.h COLLATE "C"), '')`);
  });

  it('restricts to a key set only on request, through a bound parameter', () => {
    const plain = tableStatsStatement(
      tableSpec('cms_services'),
      publicRelation('cms_services'),
      TARGET_LOOKUPS,
    );
    expect(plain.text).not.toContain('jsonb_array_elements');
    expect(plain.params).toEqual([]);
    const keyed = tableStatsStatement(
      tableSpec('cms_services'),
      publicRelation('cms_services'),
      TARGET_LOOKUPS,
      '[["nl","fit"]]',
    );
    expect(keyed.text).toContain(
      `WHERE jsonb_build_array(t."locale", t."slug") IN (SELECT jsonb_array_elements($1::jsonb))`,
    );
    expect(keyed.params).toEqual(['[["nl","fit"]]']);
    expect(() =>
      tableStatsSql(tableSpec('cms_pages'), {
        relation: publicRelation('cms_pages'),
        lookups: TARGET_LOOKUPS,
        keyParam: 1,
      }),
    ).toThrow();
  });

  it('forces seo.allowIndexing to false on the settings value, on every use', () => {
    const value = settingValueSql('t');
    expect(value).toContain(`t."key" = 'seo'`);
    expect(value).toContain(`jsonb_set(t."value", '{allowIndexing}', 'false'::jsonb, true)`);
    const hash = rowTextSql(tableSpec('cms_site_settings'), 't', TARGET_LOOKUPS);
    expect(hash).toContain(value);
    // a restore compares the value exactly as stored
    expect(rowTextSql(tableSpec('cms_site_settings'), 't', TARGET_LOOKUPS, true)).not.toContain(
      'jsonb_set',
    );
  });

  it('only interpolates safe literals', () => {
    expect(literal('seo')).toBe("'seo'");
    expect(() => literal(`x'; DROP TABLE cms_users; --`)).toThrow();
    expect(() => literal('')).toThrow();
  });
});
