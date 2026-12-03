import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The pure half of the agent tokens (`./api-tokens.ts`, `docs/mcp.md`): the
 * shape of a token, its fingerprint, its expiry and its state. No database,
 * cookies or Next runtime, so `api-token-format.test.ts` covers all of it. It
 * imports `node:crypto`, so a client component imports `./api-token-options`
 * (the expiry choices, the name limits, the client configuration) instead.
 */
import {
  API_TOKEN_NAME_MAX,
  API_TOKEN_NAME_MIN,
  type ApiTokenExpiryDays,
  type ApiTokenState,
} from './api-token-options';

export {
  apiTokenClientConfig,
  API_TOKEN_EXPIRY_DAYS,
  API_TOKEN_NAME_MAX,
  API_TOKEN_NAME_MIN,
  DEFAULT_API_TOKEN_EXPIRY_DAYS,
  isApiTokenExpiryDays,
  MAX_ACTIVE_API_TOKENS_PER_USER,
  type ApiTokenExpiryDays,
  type ApiTokenState,
} from './api-token-options';

export const API_TOKEN_PREFIX = 'dbs_';

const TOKEN_BYTES = 32;
/** 32 bytes as unpadded base64url. */
const TOKEN_BODY_LENGTH = 43;
const TOKEN_SHAPE = new RegExp(`^${API_TOKEN_PREFIX}[A-Za-z0-9_-]{${TOKEN_BODY_LENGTH}}$`);

/** A new token: the prefix plus 32 random bytes, base64url. */
export function generateApiToken(): string {
  return API_TOKEN_PREFIX + randomBytes(TOKEN_BYTES).toString('base64url');
}

/**
 * Whether `value` has exactly the shape {@link generateApiToken} makes. The MCP
 * route calls it first, so garbage is turned away before any database work.
 */
export function looksLikeApiToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_SHAPE.test(value);
}

/** The stored fingerprint: HMAC-SHA256 hex of the token under `key`. */
export function hashApiToken(token: string, key: Buffer): string {
  return createHmac('sha256', key).update(token).digest('hex');
}

/** Constant-time compare of two hex digests; anything of another length or not hex never matches. */
export function apiTokenHashMatches(hash: string, storedHash: string): boolean {
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === 32 && a.length === b.length && timingSafeEqual(a, b);
}

/** The last four characters, kept so an owner can tell tokens apart. */
export function apiTokenHint(token: string): string {
  return token.slice(-4);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** When a token created at `now` for `days` days ends. */
export function apiTokenExpiry(days: ApiTokenExpiryDays, now: Date): Date {
  return new Date(now.getTime() + days * DAY_MS);
}

/** Revoked wins over expired; a token is expired from the very moment `expiresAt` is reached. */
export function apiTokenState(
  row: { expiresAt: Date; revokedAt: Date | null },
  now: Date,
): ApiTokenState {
  if (row.revokedAt !== null) return 'revoked';
  return row.expiresAt.getTime() > now.getTime() ? 'active' : 'expired';
}

/** A Dutch message when `name` is not acceptable (2 to 60 characters after trimming, one line), else null. */
export function apiTokenNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.length < API_TOKEN_NAME_MIN || trimmed.length > API_TOKEN_NAME_MAX) {
    return `Geef het token een naam van ${API_TOKEN_NAME_MIN} tot ${API_TOKEN_NAME_MAX} tekens.`;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    return 'De naam mag geen regeleinden of stuurtekens bevatten.';
  return null;
}
