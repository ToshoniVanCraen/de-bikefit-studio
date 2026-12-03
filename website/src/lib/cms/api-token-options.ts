/**
 * What the admin form needs to know about agent tokens, kept apart from
 * `./api-token-format.ts` (which imports `node:crypto`) so client components
 * can import it. `./api-token-format.ts` re-exports all of it.
 */

/** The lifetimes an admin may choose, in days. */
export const API_TOKEN_EXPIRY_DAYS = [30, 90, 365] as const;
export type ApiTokenExpiryDays = (typeof API_TOKEN_EXPIRY_DAYS)[number];
export const DEFAULT_API_TOKEN_EXPIRY_DAYS: ApiTokenExpiryDays = 90;

/** At most this many tokens per user may be active (not revoked, not expired) at once. */
export const MAX_ACTIVE_API_TOKENS_PER_USER = 10;

export function isApiTokenExpiryDays(value: unknown): value is ApiTokenExpiryDays {
  return (API_TOKEN_EXPIRY_DAYS as readonly unknown[]).includes(value);
}

export type ApiTokenState = 'active' | 'expired' | 'revoked';

export const API_TOKEN_NAME_MIN = 2;
export const API_TOKEN_NAME_MAX = 60;

/**
 * The configuration an MCP client needs (the `.mcp.json` shape of Claude Code):
 * the endpoint and the token as a bearer header. Shown once, next to the token.
 */
export function apiTokenClientConfig(endpoint: string, token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        'de-bikefit-studio': {
          type: 'http',
          url: endpoint,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}
