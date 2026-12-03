import { describe, expect, it } from 'vitest';
import {
  BLOB_CHUNK_BYTES,
  base64Bytes,
  chunkBlobs,
  rowTables,
  sourceBlobsStatement,
  sourceSnapshotStatements,
  targetStateStatements,
} from './sql-read';
import { COPIED_TABLES, userRefColumns } from './tables';

describe('source statements', () => {
  const all = sourceSnapshotStatements(true);

  it('are plain SELECTs, one statement each, through content_export only', () => {
    for (const { statement } of all) {
      expect(statement.text).toMatch(/^SELECT /);
      expect(statement.text).not.toContain(';');
      expect(statement.text).not.toMatch(/\bpublic\b/);
      expect(statement.text).not.toMatch(
        /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|GRANT|CREATE)\b/,
      );
      expect(statement.text).not.toMatch(/\bFOR\s+(UPDATE|SHARE)\b/i);
    }
  });

  it('never name a user-reference column', () => {
    const forbidden = COPIED_TABLES.flatMap((t) => userRefColumns(t).map((c) => c.name));
    expect(forbidden.length).toBeGreaterThan(0);
    for (const { statement } of all) {
      for (const column of forbidden) {
        expect(statement.text, column).not.toMatch(new RegExp(`\\b${column}\\b`));
      }
    }
  });

  it('cover every copied table: statistics for all, row texts for all but the blob bytes', () => {
    const names = all.map((s) => s.name);
    for (const spec of COPIED_TABLES) expect(names).toContain(`stats:${spec.name}`);
    for (const spec of rowTables()) expect(names).toContain(`rows:${spec.name}`);
    expect(names).not.toContain('rows:cms_media_blobs');
    expect(rowTables()).toHaveLength(COPIED_TABLES.length - 1);
    expect(new Set(names).size).toBe(names.length);
  });

  it('the dry run leaves out the row texts', () => {
    expect(sourceSnapshotStatements(false).some((s) => s.name.startsWith('rows:'))).toBe(false);
  });

  it('the settings projection carries a digest, never the value', () => {
    const settings = all.find((s) => s.name === 'settings')!.statement.text;
    expect(settings).toContain('md5(');
    expect(settings).not.toMatch(/SELECT t\.locale, t\.key, t\.value/);
  });

  it('read blobs by bound id list, as base64 without line breaks', () => {
    const statement = sourceBlobsStatement(['a', 'b']);
    expect(statement.params).toEqual(['["a","b"]']);
    expect(statement.text).toContain(`replace(encode(data, 'base64'), chr(10), '')`);
    expect(statement.text).toContain('$1::jsonb');
    expect(statement.text).not.toContain("'a'");
  });
});

describe('blob chunking and sizes', () => {
  it('groups blobs under the byte limit, and lets a larger blob go alone', () => {
    const blobs = [
      { mediaId: 'a', bytes: 4 },
      { mediaId: 'b', bytes: 4 },
      { mediaId: 'c', bytes: 20 },
      { mediaId: 'd', bytes: 1 },
    ];
    expect(chunkBlobs(blobs, 10)).toEqual([['a', 'b'], ['c'], ['d']]);
    expect(chunkBlobs([], 10)).toEqual([]);
    expect(BLOB_CHUNK_BYTES).toBe(4 * 1024 * 1024);
  });

  it('computes decoded length from base64 without decoding', () => {
    for (const n of [0, 1, 2, 3, 4, 5, 100, 1001]) {
      const b64 = Buffer.alloc(n, 7).toString('base64');
      expect(base64Bytes(b64)).toBe(n);
    }
  });
});

describe('staging state statements', () => {
  it('only read, and count every copied table', () => {
    const statements = targetStateStatements();
    for (const { statement } of statements) expect(statement.text).toMatch(/^SELECT /);
    const counts = statements.find((s) => s.name === 'counts')!.statement.text;
    for (const spec of COPIED_TABLES) expect(counts).toContain(`"public"."${spec.name}"`);
  });
});
