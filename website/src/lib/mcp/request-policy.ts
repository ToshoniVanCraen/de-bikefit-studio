import type { RateLimitScope } from '@/lib/rate-limit';

import {
  JSON_RPC_ERROR,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  MODERN_PROTOCOL_VERSION,
  isLegacyProtocolVersion,
  isSupportedProtocolVersion,
  rpcError,
  unsupportedVersionError,
  type JsonRpcFailure,
  type McpNotification,
  type McpRequest,
  type ProtocolEra,
} from './protocol';

/**
 * The HTTP rules of `POST /api/mcp` that need no Next runtime and no database:
 * the bearer token, the Origin rule, content negotiation, body limits and the
 * rate limit scopes, and which protocol era a request belongs to
 * ({@link resolveEra}). Pure; `src/app/api/mcp/route.ts` and
 * `src/lib/mcp/authenticate.ts` apply them.
 */

/** A request body is read up to this many bytes. */
export const MCP_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The longest `Authorization` token we look at; real tokens are 47 characters. */
const MAX_TOKEN_LENGTH = 512;

/**
 * The token of `Authorization: Bearer <token>`: the scheme is case-insensitive
 * and there is exactly one token. A token is never read from the query string
 * or a cookie, so it cannot end up in a URL log or ride along on a browser
 * request.
 */
export function bearerToken(authorization: string | null | undefined): string | null {
  if (!authorization) return null;
  const parts = authorization.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const [scheme, token] = parts;
  if (scheme.toLowerCase() !== 'bearer') return null;
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  return token;
}

/** The host the client addressed: the first `x-forwarded-host` entry (as Next's own Origin check), else `host`. */
export function requestHost(headers: { get(name: string): string | null }): string | null {
  const forwarded = headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  return forwarded || headers.get('host')?.trim() || null;
}

/**
 * The DNS-rebinding and cross-site rule the MCP transport asks for: an agent
 * sends no `Origin`; a browser always does. An `Origin` that is not this very
 * host (`null` included) is refused.
 */
export function originAllowed(
  originHeader: string | null | undefined,
  hostHeader: string | null | undefined,
): boolean {
  if (originHeader === null || originHeader === undefined || originHeader.trim() === '')
    return true;
  if (!hostHeader) return false;
  let origin: URL;
  try {
    origin = new URL(originHeader.trim());
  } catch {
    return false;
  }
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return false;
  return origin.host.toLowerCase() === hostHeader.trim().toLowerCase();
}

/** `application/json`, with or without parameters, or a `+json` type. */
export function isJsonContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

/**
 * We always answer `application/json`. A missing `Accept` is fine; one that
 * names nothing we can send is not (HTTP 406).
 */
export function acceptsJson(accept: string | null | undefined): boolean {
  if (!accept || accept.trim() === '') return true;
  return accept
    .split(',')
    .map((range) => range.split(';')[0].trim().toLowerCase())
    .some((range) => range === 'application/json' || range === 'application/*' || range === '*/*');
}

/** True when `Content-Length` announces more than `maxBytes`; an absent or unreadable header says nothing. */
export function declaredBodyTooLarge(
  contentLength: string | null | undefined,
  maxBytes: number = MCP_MAX_BODY_BYTES,
): boolean {
  if (!contentLength || !/^\d+$/.test(contentLength.trim())) return false;
  return Number(contentLength.trim()) > maxBytes;
}

/** Reads a body as UTF-8 text; `null` as soon as it is larger than `maxBytes` (the rest is not read). */
export async function readLimitedText(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number = MCP_MAX_BODY_BYTES,
): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

// ---------------------------------------------------------------------------
// Rate limits (`src/lib/rate-limit.ts`)
// ---------------------------------------------------------------------------

const MINUTE_MS = 60 * 1000;

/** Failed authentications per client address: 10 per 15 minutes. */
export function mcpAuthFailureScope(ip: string | null | undefined): RateLimitScope {
  return { key: `mcp:auth:ip:${ip || 'unknown'}`, limit: 10, windowMs: 15 * MINUTE_MS };
}

/** Calls per agent token: 240 per 5 minutes. */
export function mcpTokenScope(tokenId: string): RateLimitScope {
  return { key: `mcp:token:${tokenId}`, limit: 240, windowMs: 5 * MINUTE_MS };
}

/** The `Retry-After` value for a refused scope: its whole window, in seconds (a safe upper bound). */
export function retryAfterSeconds(scope: RateLimitScope): number {
  return Math.ceil(scope.windowMs / 1000);
}

// ---------------------------------------------------------------------------
// Which era a request belongs to (`./protocol.ts`)
// ---------------------------------------------------------------------------

export type EraDecision =
  { ok: true; era: ProtocolEra } | { ok: false; status: 400; response: JsonRpcFailure };

const BASE64_SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;

/** An `Mcp-Name` value: plain, or `=?base64?<UTF-8 in base64>?=`; `null` when it cannot be decoded. */
export function decodeMcpNameHeader(value: string): string | null {
  const encoded = BASE64_SENTINEL.exec(value);
  if (!encoded) return value;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(atob(encoded[1]), (character) => character.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

function metaOf(message: McpRequest | McpNotification): Record<string, unknown> {
  const meta = message.params._meta;
  return typeof meta === 'object' && meta !== null && !Array.isArray(meta)
    ? (meta as Record<string, unknown>)
    : {};
}

function reject(response: JsonRpcFailure): EraDecision {
  return { ok: false, status: 400, response };
}

/**
 * Decides which revision's rules apply to one message, and checks what those
 * rules require of the headers (all failures are HTTP 400).
 *
 * A request is MODERN only when it says so: its `params._meta` carries the
 * `io.modelcontextprotocol/protocolVersion` key, or `MCP-Protocol-Version` is
 * 2026-07-28, or the method is `server/discover` (which exists only there).
 * Everything else is LEGACY, as before: `initialize`, then requests with an
 * optional `MCP-Protocol-Version` of a handshake revision.
 *
 * Modern, in this order: the header must be present (-32020); `_meta` must
 * carry a string protocol version (-32602); header and `_meta` must agree
 * (-32020); the version must be 2026-07-28 (-32022 with `supported`);
 * `_meta` must carry the client capabilities object (-32602); `Mcp-Method`
 * must equal the method (-32020); for `tools/call`, `Mcp-Name` must equal
 * `params.name` (-32020). Notifications only get the version check: the
 * revision defines no header rules for them.
 */
export function resolveEra(
  message: McpRequest | McpNotification,
  headers: { get(name: string): string | null },
): EraDecision {
  const id = message.kind === 'request' ? message.id : null;
  const headerVersion = headers.get('mcp-protocol-version')?.trim() || null;
  const meta = metaOf(message);
  const metaVersion = meta[META_PROTOCOL_VERSION];
  const modern =
    META_PROTOCOL_VERSION in meta ||
    headerVersion === MODERN_PROTOCOL_VERSION ||
    message.method === 'server/discover';

  if (!modern) {
    return headerVersion !== null && !isLegacyProtocolVersion(headerVersion)
      ? reject(unsupportedVersionError(id, headerVersion))
      : { ok: true, era: 'legacy' };
  }
  if (message.kind === 'notification') {
    return headerVersion !== null && !isSupportedProtocolVersion(headerVersion)
      ? reject(unsupportedVersionError(id, headerVersion))
      : { ok: true, era: 'modern' };
  }

  const mismatch = (text: string) =>
    reject(rpcError(id, JSON_RPC_ERROR.headerMismatch, `Header mismatch: ${text}`));
  const invalidParams = (text: string) => reject(rpcError(id, JSON_RPC_ERROR.invalidParams, text));

  if (headerVersion === null) return mismatch('the MCP-Protocol-Version header is missing.');
  if (typeof metaVersion !== 'string') {
    return invalidParams(`_meta.${META_PROTOCOL_VERSION} is required.`);
  }
  if (headerVersion !== metaVersion) {
    return mismatch('MCP-Protocol-Version differs from the protocol version in _meta.');
  }
  if (metaVersion !== MODERN_PROTOCOL_VERSION) {
    return reject(unsupportedVersionError(id, metaVersion));
  }
  const capabilities = meta[META_CLIENT_CAPABILITIES];
  if (typeof capabilities !== 'object' || capabilities === null || Array.isArray(capabilities)) {
    return invalidParams(`_meta.${META_CLIENT_CAPABILITIES} is required.`);
  }
  if (headers.get('mcp-method') !== message.method) {
    return mismatch('the Mcp-Method header is missing or differs from the method.');
  }
  if (message.method === 'tools/call') {
    const rawName = headers.get('mcp-name');
    const headerName = rawName === null ? null : decodeMcpNameHeader(rawName);
    if (headerName === null || headerName !== message.params.name) {
      return mismatch('the Mcp-Name header is missing or differs from the tool name.');
    }
  }
  return { ok: true, era: 'modern' };
}
