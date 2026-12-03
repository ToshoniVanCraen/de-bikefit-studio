import { describe, expect, it } from 'vitest';
import {
  API_TOKEN_EXPIRY_DAYS,
  API_TOKEN_PREFIX,
  DEFAULT_API_TOKEN_EXPIRY_DAYS,
  MAX_ACTIVE_API_TOKENS_PER_USER,
  apiTokenClientConfig,
  apiTokenExpiry,
  apiTokenHashMatches,
  apiTokenHint,
  apiTokenNameProblem,
  apiTokenState,
  generateApiToken,
  hashApiToken,
  isApiTokenExpiryDays,
  looksLikeApiToken,
} from './api-token-format';

const KEY = Buffer.alloc(32, 7);
const NOW = new Date('2026-12-03T10:00:00.000Z');
const VALID = `${API_TOKEN_PREFIX}${'A'.repeat(43)}`;

describe('generateApiToken', () => {
  it('makes the documented shape', () => {
    const token = generateApiToken();
    expect(token.startsWith('dbs_')).toBe(true);
    expect(token).toHaveLength(4 + 43);
    expect(looksLikeApiToken(token)).toBe(true);
  });

  it('never repeats', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateApiToken()));
    expect(tokens.size).toBe(200);
  });
});

describe('looksLikeApiToken', () => {
  it('accepts exactly prefix plus 43 base64url characters', () => {
    expect(looksLikeApiToken(VALID)).toBe(true);
    expect(looksLikeApiToken(`dbs_${'a-_9'.repeat(10)}abc`)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['no prefix', 'A'.repeat(47)],
    ['wrong prefix', `dbx_${'A'.repeat(43)}`],
    ['upper-case prefix', `DBS_${'A'.repeat(43)}`],
    ['too short', `dbs_${'A'.repeat(42)}`],
    ['too long', `dbs_${'A'.repeat(44)}`],
    ['padding', `dbs_${'A'.repeat(42)}=`],
    ['plus sign', `dbs_${'A'.repeat(42)}+`],
    ['slash', `dbs_${'A'.repeat(42)}/`],
    ['space', `dbs_${'A'.repeat(42)} `],
    ['trailing newline', `${VALID}\n`],
    ['leading space', ` ${VALID}`],
    ['bearer scheme', `Bearer ${VALID}`],
  ])('rejects %s', (_label, value) => {
    expect(looksLikeApiToken(value)).toBe(false);
  });

  it('rejects anything that is not a string', () => {
    for (const value of [undefined, null, 42, {}, [VALID], Buffer.from(VALID)]) {
      expect(looksLikeApiToken(value)).toBe(false);
    }
  });
});

describe('hashApiToken', () => {
  it('is a 64 character hex HMAC, stable for the same token and key', () => {
    const hash = hashApiToken(VALID, KEY);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashApiToken(VALID, KEY)).toBe(hash);
  });

  it('differs per token and per key, and does not contain the token', () => {
    const other = `${API_TOKEN_PREFIX}${'B'.repeat(43)}`;
    expect(hashApiToken(other, KEY)).not.toBe(hashApiToken(VALID, KEY));
    expect(hashApiToken(VALID, Buffer.alloc(32, 8))).not.toBe(hashApiToken(VALID, KEY));
    expect(hashApiToken(VALID, KEY)).not.toContain('AAAA');
  });
});

describe('apiTokenHashMatches', () => {
  const hash = hashApiToken(VALID, KEY);

  it('matches the same digest only', () => {
    expect(apiTokenHashMatches(hash, hash)).toBe(true);
    expect(apiTokenHashMatches(hash, hashApiToken(VALID, Buffer.alloc(32, 9)))).toBe(false);
  });

  it('never matches a digest of another length or a non-hex string', () => {
    expect(apiTokenHashMatches(hash, hash.slice(0, 62))).toBe(false);
    expect(apiTokenHashMatches(hash, '')).toBe(false);
    expect(apiTokenHashMatches('', '')).toBe(false);
    expect(apiTokenHashMatches(hash, 'zz'.repeat(32))).toBe(false);
  });
});

describe('apiTokenHint', () => {
  it('is the last four characters', () => {
    expect(apiTokenHint(`${API_TOKEN_PREFIX}${'A'.repeat(39)}wxyz`)).toBe('wxyz');
  });
});

describe('expiry', () => {
  it('offers 30, 90 and 365 days with 90 as the default', () => {
    expect([...API_TOKEN_EXPIRY_DAYS]).toEqual([30, 90, 365]);
    expect(DEFAULT_API_TOKEN_EXPIRY_DAYS).toBe(90);
  });

  it('accepts only the offered numbers', () => {
    for (const days of API_TOKEN_EXPIRY_DAYS) expect(isApiTokenExpiryDays(days)).toBe(true);
    for (const value of [0, 1, 7, 31, 91, 366, 1000, -90, NaN, Infinity, '90', null, undefined]) {
      expect(isApiTokenExpiryDays(value), String(value)).toBe(false);
    }
  });

  it('adds whole days to now', () => {
    expect(apiTokenExpiry(30, NOW).toISOString()).toBe('2027-01-02T10:00:00.000Z');
    expect(apiTokenExpiry(90, NOW).toISOString()).toBe('2027-03-03T10:00:00.000Z');
    expect(apiTokenExpiry(365, NOW).toISOString()).toBe('2027-12-03T10:00:00.000Z');
  });
});

describe('apiTokenState', () => {
  const future = new Date(NOW.getTime() + 1000);
  const past = new Date(NOW.getTime() - 1000);

  it('is active before the end and not revoked', () => {
    expect(apiTokenState({ expiresAt: future, revokedAt: null }, NOW)).toBe('active');
  });

  it('is expired at the very moment of expiry and after', () => {
    expect(apiTokenState({ expiresAt: NOW, revokedAt: null }, NOW)).toBe('expired');
    expect(apiTokenState({ expiresAt: past, revokedAt: null }, NOW)).toBe('expired');
  });

  it('is revoked whenever revoked_at is set, expired or not', () => {
    expect(apiTokenState({ expiresAt: future, revokedAt: past }, NOW)).toBe('revoked');
    expect(apiTokenState({ expiresAt: past, revokedAt: past }, NOW)).toBe('revoked');
  });

  it('is expired for an invalid date (fails closed)', () => {
    expect(apiTokenState({ expiresAt: new Date('nope'), revokedAt: null }, NOW)).toBe('expired');
  });
});

describe('apiTokenNameProblem', () => {
  it('accepts 2 to 60 characters after trimming', () => {
    expect(apiTokenNameProblem('Webmaster-agent')).toBeNull();
    expect(apiTokenNameProblem('ab')).toBeNull();
    expect(apiTokenNameProblem('  ab  ')).toBeNull();
    expect(apiTokenNameProblem('x'.repeat(60))).toBeNull();
  });

  it('refuses too short, too long and empty with a Dutch message', () => {
    for (const name of ['', ' ', 'a', '  a  ', 'x'.repeat(61)]) {
      expect(apiTokenNameProblem(name), JSON.stringify(name)).toMatch(/naam/);
    }
  });

  it('refuses line breaks and control characters', () => {
    expect(apiTokenNameProblem('agent\nzwei')).not.toBeNull();
    expect(apiTokenNameProblem('agent\u0000')).not.toBeNull();
  });
});

it('caps active tokens per user at ten', () => {
  expect(MAX_ACTIVE_API_TOKENS_PER_USER).toBe(10);
});

describe('apiTokenClientConfig', () => {
  it('is valid JSON with the endpoint and the bearer header', () => {
    const parsed = JSON.parse(apiTokenClientConfig('https://example.test/api/mcp', VALID));
    expect(parsed.mcpServers['de-bikefit-studio']).toEqual({
      type: 'http',
      url: 'https://example.test/api/mcp',
      headers: { Authorization: `Bearer ${VALID}` },
    });
  });
});
