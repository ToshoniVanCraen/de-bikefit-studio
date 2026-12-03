import { describe, expect, it } from 'vitest';
import {
  fetchBlobs,
  MAX_BATCH_BYTES,
  batchBytes,
  listBackups,
  runPreview,
  runRefresh,
  runRestore,
  verifyCodeOf,
  type EngineContext,
} from './engine';
import type { ContentSql } from './executor';
import { base64Bytes, sourceSnapshotStatements, targetStateStatements } from './sql-read';
import type { SqlRow, SqlStatement } from './sql-types';
import { COPIED_TABLES } from './tables';

// --- fakes --------------------------------------------------------------------

type SourceData = {
  services: SqlRow[];
  locations: SqlRow[];
  variants: SqlRow[];
  settings: SqlRow[];
  blobs: SqlRow[];
  blobBytes: Record<string, string>;
};

const EMPTY_SOURCE: SourceData = {
  services: [{ id: 'p1', locale: 'nl', slug: 'fit', location_id: null }],
  locations: [],
  variants: [],
  settings: [{ locale: 'nl', key: 'site', vtype: 'object', vhash: 'h' }],
  blobs: [{ media_id: 'm1', bytes: '3' }],
  blobBytes: { m1: 'AQID' },
};

function fakeSource(data: SourceData = EMPTY_SOURCE, fail = false) {
  const log: string[] = [];
  const named = new Map(sourceSnapshotStatements(true).map((n) => [n.statement.text, n.name]));
  const sql: ContentSql = {
    async query(text, params = []) {
      log.push('query');
      if (fail) throw new Error('source down');
      const ids = JSON.parse(String(params[0])) as string[];
      return ids.map((id) => ({
        media_id: id,
        data_b64: data.blobBytes[id],
        created_at: '2026-01-01T00:00:00+00:00',
      }));
    },
    async atomic(statements) {
      log.push('atomic');
      if (fail) throw new Error('source down');
      return statements.map((s) => {
        const name = named.get(s.text)!;
        if (name.startsWith('stats:')) return [{ n: 1, h: `hash-${name.slice(6)}` }];
        if (name.startsWith('rows:')) return [{ rows: '[]' }];
        if (name === 'services') return data.services;
        if (name === 'locations') return data.locations;
        if (name === 'variants') return data.variants;
        if (name === 'settings') return data.settings;
        if (name === 'blobs') return data.blobs;
        throw new Error(`unexpected ${name}`);
      });
    },
  };
  return { sql, log };
}

type TargetOptions = {
  lockTaken?: boolean;
  applyError?: Error;
  state?: { providers?: SqlRow[] };
  backup?: SqlRow | undefined;
  restoreResult?: SqlRow;
};

function fakeTarget(options: TargetOptions = {}) {
  const calls: string[] = [];
  const applied: SqlStatement[][] = [];
  const stateTexts = new Map(targetStateStatements().map((n) => [n.statement.text, n.name]));
  const sql: ContentSql = {
    async query(text) {
      if (text.includes('cms_content_refresh_lock') && text.startsWith('INSERT')) {
        calls.push('lock');
        return options.lockTaken ? [] : [{ run_id: 'x' }];
      }
      if (text.startsWith('DELETE FROM "public"."cms_content_refresh_lock"')) {
        calls.push('unlock');
        return [];
      }
      if (
        text.includes('FROM "public"."cms_content_refresh_backups"') &&
        text.includes('LIMIT 1')
      ) {
        calls.push('latest');
        return options.backup ? [options.backup] : [];
      }
      if (text.includes('FROM "public"."cms_content_refresh_backups" b ORDER BY')) {
        calls.push('list');
        return [
          {
            id: 'b2',
            created_at: '2026-12-03T10:00:00.000Z',
            created_by_email: 'a@example.test',
            counts: { cms_pages: 2 },
            media_files: 1,
            media_bytes: '5000',
          },
          {
            id: 'b1',
            created_at: '2026-12-02T10:00:00.000Z',
            created_by_email: null,
            counts: '{"cms_pages":1}',
            media_files: 0,
            media_bytes: '0',
          },
        ];
      }
      throw new Error(`unexpected query ${text.slice(0, 60)}`);
    },
    async atomic(statements) {
      const first = statements[0]!.text;
      if (stateTexts.has(first)) {
        calls.push('state');
        return statements.map((s) => {
          const name = stateTexts.get(s.text)!;
          if (name === 'counts') return [Object.fromEntries(COPIED_TABLES.map((t) => [t.name, 0]))];
          if (name === 'services') return [{ id: 's1', locale: 'nl', slug: 'fit' }];
          if (name === 'providers') return options.state?.providers ?? [];
          return [];
        });
      }
      calls.push('apply');
      applied.push([...statements]);
      if (options.applyError) throw options.applyError;
      return statements.map((_, i) =>
        i === statements.length - 1 && options.restoreResult ? [options.restoreResult] : [],
      );
    },
  };
  return { sql, calls, applied };
}

const actor = { id: 'u1', email: 'admin@example.test' };

function ctx(target: ContentSql, source: ContentSql): EngineContext {
  return { target, source, actor, now: new Date('2026-12-03T10:00:00Z') };
}

// --- tests --------------------------------------------------------------------

describe('runPreview', () => {
  it('reads both sides and reports the plan; takes no lock and writes nothing', async () => {
    const source = fakeSource();
    const target = fakeTarget();
    const result = await runPreview({ target: target.sql, source: source.sql });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.services.updated).toEqual(['fit']);
      expect(result.data.media).toEqual({ files: 1, bytes: 3 });
    }
    expect(target.calls).toEqual(['state']);
    expect(source.log).toEqual(['atomic']);
  });

  it('fails closed with a fixed code when either side cannot be read', async () => {
    expect(
      await runPreview({ target: fakeTarget().sql, source: fakeSource(EMPTY_SOURCE, true).sql }),
    ).toEqual({
      ok: false,
      code: 'source_unreadable',
    });
  });
});

describe('runRefresh', () => {
  it('takes the lock, reads, plans, sends ONE atomic batch that starts with the backup, then releases', async () => {
    const source = fakeSource();
    const target = fakeTarget({
      state: { providers: [{ id: 'pr1', display_name: 'Anna', offered: 1 }] },
    });
    const result = await runRefresh(ctx(target.sql, source.sql), { linkNewServices: true });
    expect(result.ok).toBe(true);
    expect(target.calls).toEqual(['lock', 'state', 'apply', 'unlock']);
    expect(target.applied).toHaveLength(1);
    const batch = target.applied[0]!;
    expect(batch[0]!.text).toContain('INSERT INTO "public"."cms_content_refresh_backups"');
    if (result.ok) {
      expect(batch[0]!.params[0]).toBe(result.data.backupId);
      expect(result.data.services.updated).toEqual(['fit']);
      expect(result.data.settingsWritten).toEqual(['nl:site']);
      expect(result.data.applied.cms_pages).toBe(1);
    }
    // production: one snapshot, then the blob bytes
    expect(source.log).toEqual(['atomic', 'query']);
  });

  it('is refused while another run holds the lock, before production is read', async () => {
    const source = fakeSource();
    const target = fakeTarget({ lockTaken: true });
    expect(await runRefresh(ctx(target.sql, source.sql), { linkNewServices: true })).toEqual({
      ok: false,
      code: 'locked',
    });
    expect(source.log).toEqual([]);
    expect(target.calls).toEqual(['lock']);
  });

  it('a verification failure is reported with the fixed code only, the lock is released, nothing else is sent', async () => {
    const target = fakeTarget({
      applyError: new Error('refresh_verify:cms_pages:hash secret detail SELECT * FROM cms_users'),
    });
    const result = await runRefresh(ctx(target.sql, fakeSource().sql), { linkNewServices: false });
    expect(result).toEqual({
      ok: false,
      code: 'verify_failed',
      detail: 'refresh_verify:cms_pages:hash',
    });
    expect(JSON.stringify(result)).not.toContain('SELECT');
    expect(target.calls).toEqual(['lock', 'state', 'apply', 'unlock']);
  });

  it('any other apply error is a generic failure without its message', async () => {
    const target = fakeTarget({
      applyError: new Error(
        'duplicate key value violates unique constraint "x" Detail: Key (a)=(secret)',
      ),
    });
    const result = await runRefresh(ctx(target.sql, fakeSource().sql), { linkNewServices: false });
    expect(result).toEqual({ ok: false, code: 'apply_failed' });
    expect(target.calls.at(-1)).toBe('unlock');
  });

  it('a source that cannot be read stops the run before staging is read, and releases the lock', async () => {
    const target = fakeTarget();
    const result = await runRefresh(ctx(target.sql, fakeSource(EMPTY_SOURCE, true).sql), {
      linkNewServices: false,
    });
    expect(result).toEqual({ ok: false, code: 'source_unreadable' });
    expect(target.calls).toEqual(['lock', 'unlock']);
  });

  it('a blob whose size differs from the snapshot stops the run: the source changed under us', async () => {
    const target = fakeTarget();
    const changed: SourceData = { ...EMPTY_SOURCE, blobBytes: { m1: 'AQIDBA==' } };
    expect(
      await runRefresh(ctx(target.sql, fakeSource(changed).sql), { linkNewServices: false }),
    ).toEqual({
      ok: false,
      code: 'source_changed',
    });
    expect(target.calls).toEqual(['lock', 'unlock']);
  });

  it('refuses a batch that would not fit one request, before anything is written', async () => {
    const target = fakeTarget();
    const b64 = 'A'.repeat(MAX_BATCH_BYTES + 4);
    const big: SourceData = {
      ...EMPTY_SOURCE,
      blobs: [{ media_id: 'm1', bytes: String(base64Bytes(b64)) }],
      blobBytes: { m1: b64 },
    };
    expect(
      await runRefresh(ctx(target.sql, fakeSource(big).sql), { linkNewServices: false }),
    ).toEqual({
      ok: false,
      code: 'batch_too_large',
    });
    expect(target.calls).toEqual(['lock', 'state', 'unlock']);
  });

  it('a plan refusal stops the run before anything is written', async () => {
    const target = fakeTarget();
    const dangling: SourceData = {
      ...EMPTY_SOURCE,
      services: [{ id: 'p1', locale: 'nl', slug: 'fit', location_id: 'ghost' }],
    };
    expect(
      await runRefresh(ctx(target.sql, fakeSource(dangling).sql), { linkNewServices: false }),
    ).toEqual({
      ok: false,
      code: 'plan_location_ref_missing',
    });
    expect(target.calls).toEqual(['lock', 'state', 'unlock']);
  });

  it('only ever sends SELECTs to production', async () => {
    const sent: string[] = [];
    const inner = fakeSource().sql;
    const spy: ContentSql = {
      query: (t, p) => {
        sent.push(t);
        return inner.query(t, p);
      },
      atomic: (s, o) => {
        s.forEach((x) => sent.push(x.text));
        return inner.atomic(s, o);
      },
    };
    await runRefresh(ctx(fakeTarget().sql, spy), { linkNewServices: false });
    expect(sent.length).toBeGreaterThan(5);
    expect(sent.every((t) => /^SELECT /.test(t))).toBe(true);
  });
});

describe('fetchBlobs', () => {
  it('fetches in chunks and checks every blob against the manifest', async () => {
    const source = fakeSource();
    const blobs = await fetchBlobs(source.sql, [{ mediaId: 'm1', bytes: 3 }]);
    expect(blobs).toEqual([
      { mediaId: 'm1', dataB64: 'AQID', createdAt: '2026-01-01T00:00:00+00:00' },
    ]);
    expect(await fetchBlobs(source.sql, [])).toEqual([]);
  });
});

describe('batchBytes', () => {
  it('counts text and string parameters', () => {
    expect(batchBytes([{ text: 'abc', params: ['de', 1, null] }])).toBe(3 + 2 + 8 + 8);
  });
});

describe('verifyCodeOf', () => {
  it('extracts only the fixed code', () => {
    expect(verifyCodeOf(new Error('refresh_verify:cms_pages:count'))).toBe(
      'refresh_verify:cms_pages:count',
    );
    expect(verifyCodeOf(new Error('error: refresh_verify:backup:missing CONTEXT: stuff'))).toBe(
      'refresh_verify:backup:missing',
    );
    expect(verifyCodeOf(new Error('boom'))).toBeUndefined();
    expect(verifyCodeOf('refresh_verify:x:y')).toBeUndefined();
  });
});

describe('runRestore and listBackups', () => {
  it('has nothing to do without a backup', async () => {
    const target = fakeTarget();
    expect(await runRestore(ctx(target.sql, fakeSource().sql))).toEqual({
      ok: false,
      code: 'no_backup',
    });
    expect(target.calls).toEqual(['lock', 'latest', 'unlock']);
  });

  it('restores the newest backup in one batch and reports what was removed or switched off', async () => {
    const target = fakeTarget({
      backup: { id: 'b2', counts: { cms_pages: 2, cms_services: 3 } },
      restoreResult: {
        services_removed: '["nieuw"]',
        services_deactivated: '[]',
        locations_removed: '[]',
        locations_deactivated: '["Fit aan huis"]',
      },
    });
    const source = fakeSource();
    const result = await runRestore(ctx(target.sql, source.sql));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data).toMatchObject({
        backupId: 'b2',
        restored: { cms_pages: 2, cms_services: 3 },
        servicesRemoved: ['nieuw'],
        servicesDeactivated: [],
        locationsRemoved: [],
        locationsDeactivated: ['Fit aan huis'],
      });
    }
    expect(target.calls).toEqual(['lock', 'latest', 'apply', 'unlock']);
    expect(source.log).toEqual([]); // a restore reads nothing from production
    expect(target.applied[0]![0]!.params[0]).toBe('b2');
  });

  it('a failed restore batch is a fixed code, with the verification code when that was the reason', async () => {
    const target = fakeTarget({
      backup: { id: 'b2', counts: {} },
      applyError: new Error('refresh_verify:cms_pages:hash'),
    });
    expect(await runRestore(ctx(target.sql, fakeSource().sql))).toEqual({
      ok: false,
      code: 'verify_failed',
      detail: 'refresh_verify:cms_pages:hash',
    });
    expect(target.calls.at(-1)).toBe('unlock');
  });

  it('lists the backups newest first with counts and media', async () => {
    const list = await listBackups(fakeTarget().sql);
    expect(list).toEqual([
      {
        id: 'b2',
        createdAt: '2026-12-03T10:00:00.000Z',
        createdByEmail: 'a@example.test',
        counts: { cms_pages: 2 },
        media: { files: 1, bytes: 5000 },
      },
      {
        id: 'b1',
        createdAt: '2026-12-02T10:00:00.000Z',
        createdByEmail: null,
        counts: { cms_pages: 1 },
        media: { files: 0, bytes: 0 },
      },
    ]);
  });
});
