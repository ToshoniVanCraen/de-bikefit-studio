import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REFRESH_REFUSAL_HINTS,
  REFRESH_REFUSAL_MESSAGE,
  decideRefresh,
  refreshGuard,
  refreshPageVisible,
  type RefreshGuardInput,
} from './guard';
import { REFRESH_REFUSALS } from './types';

// Obvious fakes: no real host, no real password.
const SOURCE =
  'postgresql://reader:source-fake-pw@ep-prod-123-pooler.eu-central-1.aws.neon.tech/db';
const TARGET =
  'postgresql://owner:target-fake-pw@ep-stage-456-pooler.eu-central-1.aws.neon.tech/db';
const TARGET_HOST = 'ep-stage-456-pooler.eu-central-1.aws.neon.tech';

const VALID: RefreshGuardInput = {
  vercelEnv: 'preview',
  gitRef: 'staging',
  sourceUrl: SOURCE,
  targetUrl: TARGET,
  expectHost: TARGET_HOST,
};

function refusal(overrides: Partial<RefreshGuardInput>) {
  const result = decideRefresh({ ...VALID, ...overrides });
  if (result.ok) throw new Error('expected a refusal');
  return result.reason;
}

describe('decideRefresh', () => {
  it('accepts the one fully valid input, with host names only', () => {
    expect(decideRefresh(VALID)).toEqual({
      ok: true,
      sourceUrl: SOURCE,
      sourceHost: 'ep-prod-123-pooler.eu-central-1.aws.neon.tech',
      targetHost: TARGET_HOST,
    });
  });

  it('refuses on production', () => {
    expect(refusal({ vercelEnv: 'production' })).toBe('not_preview');
  });

  it('refuses in development and when VERCEL_ENV is unset', () => {
    expect(refusal({ vercelEnv: 'development' })).toBe('not_preview');
    expect(refusal({ vercelEnv: undefined })).toBe('not_preview');
  });

  it('refuses a generic preview on another branch', () => {
    expect(refusal({ gitRef: 'feat/something' })).toBe('not_staging_branch');
    expect(refusal({ gitRef: 'main' })).toBe('not_staging_branch');
    expect(refusal({ gitRef: undefined })).toBe('not_staging_branch');
    expect(refusal({ gitRef: 'Staging' })).toBe('not_staging_branch');
    expect(refusal({ gitRef: 'staging-2' })).toBe('not_staging_branch');
  });

  it('refuses a missing or empty source URL', () => {
    expect(refusal({ sourceUrl: undefined })).toBe('source_missing');
    expect(refusal({ sourceUrl: '' })).toBe('source_missing');
    expect(refusal({ sourceUrl: '   ' })).toBe('source_missing');
  });

  it('refuses a missing or empty target URL', () => {
    expect(refusal({ targetUrl: undefined })).toBe('target_missing');
    expect(refusal({ targetUrl: '' })).toBe('target_missing');
    expect(refusal({ targetUrl: '  ' })).toBe('target_missing');
  });

  it('refuses malformed URLs', () => {
    expect(refusal({ sourceUrl: 'not a url' })).toBe('source_missing');
    expect(refusal({ sourceUrl: 'postgresql://' })).toBe('source_missing');
    expect(refusal({ sourceUrl: '://missing-scheme' })).toBe('source_missing');
    expect(refusal({ targetUrl: 'not a url' })).toBe('target_missing');
    expect(refusal({ targetUrl: 'postgresql://' })).toBe('target_missing');
    expect(refusal({ targetUrl: 'ep-stage-456.neon.tech' })).toBe('target_missing');
  });

  it('refuses equal hosts, whatever the case, credentials, port or database', () => {
    expect(refusal({ sourceUrl: TARGET })).toBe('same_host');
    expect(
      refusal({
        sourceUrl:
          'postgresql://other:pw@EP-STAGE-456-POOLER.eu-central-1.aws.neon.tech:5432/other',
      }),
    ).toBe('same_host');
    expect(
      refusal({
        sourceUrl: 'postgresql://a:b@db.example.test/x',
        targetUrl: 'postgresql://c:d@DB.example.TEST/y',
        expectHost: 'db.example.test',
      }),
    ).toBe('same_host');
  });

  it('refuses the pooled and unpooled name of the same Neon endpoint, both ways', () => {
    const pooled = 'postgresql://u:p@ep-same-789-pooler.eu-central-1.aws.neon.tech/db';
    const direct = 'postgresql://u:p@ep-same-789.eu-central-1.aws.neon.tech/db';
    expect(
      refusal({
        sourceUrl: pooled,
        targetUrl: direct,
        expectHost: 'ep-same-789.eu-central-1.aws.neon.tech',
      }),
    ).toBe('same_host');
    expect(
      refusal({
        sourceUrl: direct,
        targetUrl: pooled,
        expectHost: 'ep-same-789-pooler.eu-central-1.aws.neon.tech',
      }),
    ).toBe('same_host');
  });

  it('keeps different Neon endpoints apart, and only folds -pooler on neon.tech', () => {
    expect(
      decideRefresh({
        ...VALID,
        sourceUrl: 'postgresql://u:p@ep-prod-123.eu-central-1.aws.neon.tech/db',
      }).ok,
    ).toBe(true);
    // A non-Neon host named like a pooler is not folded.
    expect(
      decideRefresh({
        ...VALID,
        sourceUrl: 'postgresql://u:p@db-pooler.example.test/db',
        targetUrl: 'postgresql://u:p@db.example.test/db',
        expectHost: 'db.example.test',
      }).ok,
    ).toBe(true);
  });

  it('refuses a wrong expected host', () => {
    expect(refusal({ expectHost: 'ep-other-000-pooler.eu-central-1.aws.neon.tech' })).toBe(
      'unexpected_target_host',
    );
    // The unpooled twin of the target is not the target's host.
    expect(refusal({ expectHost: 'ep-stage-456.eu-central-1.aws.neon.tech' })).toBe(
      'unexpected_target_host',
    );
  });

  it('refuses a missing, empty or whitespace expected host', () => {
    expect(refusal({ expectHost: undefined })).toBe('unexpected_target_host');
    expect(refusal({ expectHost: '' })).toBe('unexpected_target_host');
    expect(refusal({ expectHost: '   ' })).toBe('unexpected_target_host');
    expect(refusal({ expectHost: ` ${TARGET_HOST} ` })).toBe('unexpected_target_host');
  });

  it('does not accept wildcards or partial hosts as the expected host', () => {
    expect(refusal({ expectHost: '*' })).toBe('unexpected_target_host');
    expect(refusal({ expectHost: '*.aws.neon.tech' })).toBe('unexpected_target_host');
    expect(refusal({ expectHost: 'neon.tech' })).toBe('unexpected_target_host');
    expect(refusal({ expectHost: 'ep-stage-456-pooler' })).toBe('unexpected_target_host');
  });

  it('compares hosts case-insensitively', () => {
    expect(
      decideRefresh({
        ...VALID,
        targetUrl: 'postgresql://owner:pw@EP-Stage-456-Pooler.EU-central-1.aws.neon.tech/db',
        expectHost: 'EP-STAGE-456-POOLER.eu-central-1.aws.NEON.tech',
      }),
    ).toMatchObject({ ok: true, targetHost: TARGET_HOST });
  });

  it('reports the first failing rule when several fail', () => {
    expect(decideRefresh({ vercelEnv: 'production', gitRef: 'main' } as RefreshGuardInput)).toEqual(
      { ok: false, reason: 'not_preview' },
    );
    expect(decideRefresh({ vercelEnv: 'preview', gitRef: 'main' })).toEqual({
      ok: false,
      reason: 'not_staging_branch',
    });
    expect(decideRefresh({ vercelEnv: 'preview', gitRef: 'staging' })).toEqual({
      ok: false,
      reason: 'source_missing',
    });
    expect(decideRefresh({ vercelEnv: 'preview', gitRef: 'staging', sourceUrl: SOURCE })).toEqual({
      ok: false,
      reason: 'target_missing',
    });
    expect(
      decideRefresh({
        vercelEnv: 'preview',
        gitRef: 'staging',
        sourceUrl: SOURCE,
        targetUrl: SOURCE,
      }),
    ).toEqual({ ok: false, reason: 'same_host' });
    expect(
      decideRefresh({
        vercelEnv: 'preview',
        gitRef: 'staging',
        sourceUrl: SOURCE,
        targetUrl: TARGET,
      }),
    ).toEqual({ ok: false, reason: 'unexpected_target_host' });
  });

  it('never puts a password or a full URL in a refusal, and only the source URL in the ok result', () => {
    const refusals = [
      decideRefresh({ ...VALID, vercelEnv: 'production' }),
      decideRefresh({ ...VALID, gitRef: 'x' }),
      decideRefresh({ ...VALID, sourceUrl: 'postgresql://reader:source-fake-pw@' }),
      decideRefresh({ ...VALID, targetUrl: 'postgresql://owner:target-fake-pw@' }),
      decideRefresh({ ...VALID, sourceUrl: TARGET }),
      decideRefresh({ ...VALID, expectHost: 'nope' }),
    ];
    for (const result of refusals) {
      expect(result.ok).toBe(false);
      const text = JSON.stringify(result);
      expect(text).not.toContain('fake-pw');
      expect(text).not.toContain('postgresql://');
      expect(Object.keys(result).sort()).toEqual(['ok', 'reason']);
    }

    const ok = decideRefresh(VALID);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(Object.keys(ok).sort()).toEqual(['ok', 'sourceHost', 'sourceUrl', 'targetHost']);
    expect(ok.sourceHost).not.toContain('@');
    expect(ok.targetHost).not.toContain('@');
    // The target URL (owner password) is never part of the result.
    expect(JSON.stringify(ok)).not.toContain('target-fake-pw');
  });
});

describe('refusal texts', () => {
  it('has one Dutch sentence for users and a hint per reason, without values', () => {
    expect(REFRESH_REFUSAL_MESSAGE).toMatch(/staging/);
    expect(Object.keys(REFRESH_REFUSAL_HINTS).sort()).toEqual([...REFRESH_REFUSALS].sort());
    for (const hint of Object.values(REFRESH_REFUSAL_HINTS)) {
      expect(hint.length).toBeGreaterThan(10);
      expect(hint).not.toMatch(/postgres|:\/\/|@/);
    }
  });
});

describe('refreshGuard / refreshPageVisible (environment)', () => {
  afterEach(() => vi.unstubAllEnvs());

  function stub(values: Record<string, string>) {
    for (const key of [
      'VERCEL_ENV',
      'VERCEL_GIT_COMMIT_REF',
      'CONTENT_SOURCE_DATABASE_URL',
      'DATABASE_URL',
      'STAGING_DATABASE_EXPECT_HOST',
    ]) {
      vi.stubEnv(key, values[key] ?? '');
    }
  }

  it('reads the five variables and accepts the valid set', () => {
    stub({
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'staging',
      CONTENT_SOURCE_DATABASE_URL: SOURCE,
      DATABASE_URL: TARGET,
      STAGING_DATABASE_EXPECT_HOST: TARGET_HOST,
    });
    expect(refreshGuard()).toMatchObject({ ok: true, targetHost: TARGET_HOST });
  });

  it('refuses with nothing set (local, production)', () => {
    stub({});
    expect(refreshGuard()).toEqual({ ok: false, reason: 'not_preview' });
    stub({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main' });
    expect(refreshGuard()).toEqual({ ok: false, reason: 'not_preview' });
  });

  it('refuses a preview that has no expected host', () => {
    stub({
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'staging',
      CONTENT_SOURCE_DATABASE_URL: SOURCE,
      DATABASE_URL: TARGET,
    });
    expect(refreshGuard()).toEqual({ ok: false, reason: 'unexpected_target_host' });
  });

  it('shows the page only on staging, or in development', () => {
    stub({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'staging' });
    expect(refreshPageVisible()).toBe(true);
    stub({ VERCEL_ENV: 'preview', VERCEL_GIT_COMMIT_REF: 'feat/x' });
    expect(refreshPageVisible()).toBe(false);
    stub({ VERCEL_ENV: 'production', VERCEL_GIT_COMMIT_REF: 'main' });
    expect(refreshPageVisible()).toBe(false);
    stub({});
    vi.stubEnv('NODE_ENV', 'development');
    expect(refreshPageVisible()).toBe(true);
    vi.stubEnv('NODE_ENV', 'production');
    expect(refreshPageVisible()).toBe(false);
  });
});

describe('guard module', () => {
  it('imports no database code: refusal happens before any database work', () => {
    const source = readFileSync(fileURLToPath(new URL('./guard.ts', import.meta.url)), 'utf8');
    const imports = source
      .split('\n')
      .filter((line) => /^\s*(import|export)\b.*\bfrom\b/.test(line));
    expect(imports.length).toBeGreaterThan(0);
    for (const line of imports) {
      expect(line).not.toMatch(/@\/db|drizzle|\.\/repo|\.\/engine|\.\/executor|neon|pglite/i);
    }
    expect(source).not.toMatch(/getCmsDb/);
  });
});
