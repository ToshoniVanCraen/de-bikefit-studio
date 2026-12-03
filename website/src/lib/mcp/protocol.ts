import { z } from 'zod';

/**
 * The MCP wire protocol, as much of it as this server speaks: JSON-RPC 2.0
 * messages, the protocol versions, the result and error builders, the server
 * identity and the `initialize` instructions. Pure (no Next, no database).
 *
 * Checked against modelcontextprotocol.io on 3 Dec 2026. Two eras are served on
 * one endpoint (a "dual-era" server in the spec's words):
 *  - legacy, the handshake revisions 2025-11-25 and 2025-06-18: `initialize`,
 *    then plain requests, `ping`;
 *  - modern, revision 2026-07-28: stateless, no `initialize`; every request
 *    carries its protocol version and client capabilities in `params._meta`,
 *    `server/discover` replaces the handshake, every result has `resultType`.
 * Which era a request belongs to is decided in `./request-policy.ts`
 * (`resolveEra`). All revisions served here forbid JSON-RPC batches (2025-06-18
 * removed them), so an array body is an invalid request.
 */

/** The handshake revisions, newest first. `initialize` answers the requested one when listed, else the first. */
export const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
export type McpLegacyProtocolVersion = (typeof LEGACY_PROTOCOL_VERSIONS)[number];
export const LATEST_PROTOCOL_VERSION: McpLegacyProtocolVersion = LEGACY_PROTOCOL_VERSIONS[0];

/** The stateless revision. */
export const MODERN_PROTOCOL_VERSION = '2026-07-28';

/** Every revision this server speaks, newest first (what an unsupported-version error lists). */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS,
] as const;

export type ProtocolEra = 'legacy' | 'modern';

export function isLegacyProtocolVersion(value: unknown): value is McpLegacyProtocolVersion {
  return (
    typeof value === 'string' && (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(value)
  );
}

export function isSupportedProtocolVersion(value: unknown): boolean {
  return value === MODERN_PROTOCOL_VERSION || isLegacyProtocolVersion(value);
}

/** Legacy `initialize`: the same version when we speak it, otherwise the newest handshake revision. */
export function negotiateProtocolVersion(requested: unknown): McpLegacyProtocolVersion {
  return isLegacyProtocolVersion(requested) ? requested : LATEST_PROTOCOL_VERSION;
}

/** `_meta` keys of the modern revision (reserved `io.modelcontextprotocol/` prefix). */
export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

export const MCP_SERVER_VERSION = '1.0.0';

export const SERVER_INFO = {
  name: 'de-bikefit-studio-admin',
  title: 'De Bikefit Studio admin',
  version: MCP_SERVER_VERSION,
} as const;

/** Returned by `initialize`. English: it is read by agents, not by visitors. */
export const MCP_INSTRUCTIONS = [
  'This server lets you do the webmaster work of the website of De Bikefit Studio (a bike fitting studio in Belgium) through the same functions its admin uses.',
  'What you may do depends on the scopes the token owner granted; a tool that is refused for a missing scope was not granted, and a tool you do not see is not available to this token.',
  'Drafts versus live: block and page edits are drafts until you call page_publish. Media, menus, redirects, settings and the offer (Aanbod) change the live site at once.',
  'All copy on the site is Dutch (Belgium), informal "je". Facts such as prices, durations, the phone number, the address and the company identity must not be typed into text: write the copy token instead (see the tool copy_tokens_list), so the master value is shown everywhere.',
  'Before you write block data, call block_types_list and block_type_get to learn the fields a block type accepts.',
  'Identity confirmation, passwords, users, roles and agent tokens are not available to agents; ask the owner to do those in the admin.',
].join('\n');

// ---------------------------------------------------------------------------
// JSON-RPC 2.0
// ---------------------------------------------------------------------------

export const JSON_RPC_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** Defined by revision 2026-07-28 (HTTP 400): the headers and the body disagree, or a required header is missing. */
  headerMismatch: -32020,
  /** Defined by revision 2026-07-28 (HTTP 400): `data` is `{ supported, requested }`. */
  unsupportedProtocolVersion: -32022,
  /**
   * Refusals before the dispatcher (HTTP 401, 429, 503). The spec keeps -32000
   * to -32099 for itself and asks implementations for codes outside the
   * JSON-RPC range, so these mirror the HTTP status.
   */
  unauthorized: 40100,
  rateLimited: 42900,
  unavailable: 50300,
} as const;

export type JsonRpcId = string | number;

export type JsonRpcSuccess = { jsonrpc: '2.0'; id: JsonRpcId; result: Record<string, unknown> };
export type JsonRpcFailure = {
  jsonrpc: '2.0';
  /** `null` when the request id could not be read. */
  id: JsonRpcId | null;
  error: { code: number; message: string; data?: unknown };
};
export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export function rpcResult(id: JsonRpcId, result: Record<string, unknown>): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

export function rpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcFailure {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

const idSchema = z.union([z.string(), z.number()]);
const paramsSchema = z.record(z.string(), z.unknown());

const requestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: idSchema,
  method: z.string().min(1).max(200),
  params: paramsSchema.optional(),
});
const notificationSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1).max(200),
  params: paramsSchema.optional(),
});
/** A client answering a server request. This server sends none, so it is only acknowledged. */
const responseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: idSchema.nullable(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

export type McpRequest = {
  kind: 'request';
  id: JsonRpcId;
  method: string;
  params: Record<string, unknown>;
};
export type McpNotification = {
  kind: 'notification';
  method: string;
  params: Record<string, unknown>;
};
export type McpClientResponse = { kind: 'response' };
export type McpInvalid = { kind: 'invalid'; response: JsonRpcFailure };
export type ParsedMessage = McpRequest | McpNotification | McpClientResponse | McpInvalid;

function invalid(id: JsonRpcId | null, message: string): McpInvalid {
  return { kind: 'invalid', response: rpcError(id, JSON_RPC_ERROR.invalidRequest, message) };
}

function readableId(value: unknown): JsonRpcId | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const parsed = idSchema.safeParse((value as { id?: unknown }).id);
  return parsed.success ? parsed.data : null;
}

/** Classifies one decoded JSON value as a JSON-RPC request, notification, response or an invalid message. */
export function parseJsonRpcMessage(value: unknown): ParsedMessage {
  if (Array.isArray(value)) return invalid(null, 'JSON-RPC batches are not supported.');
  if (typeof value !== 'object' || value === null)
    return invalid(null, 'Invalid JSON-RPC message.');

  const record = value as Record<string, unknown>;
  const isMethodCall = typeof record.method === 'string';
  if (!isMethodCall && ('result' in record || 'error' in record)) {
    return responseSchema.safeParse(record).success
      ? { kind: 'response' }
      : invalid(readableId(record), 'Invalid JSON-RPC response.');
  }

  if ('id' in record) {
    const request = requestSchema.safeParse(record);
    return request.success
      ? { kind: 'request', ...request.data, params: request.data.params ?? {} }
      : invalid(readableId(record), 'Invalid JSON-RPC request.');
  }
  const notification = notificationSchema.safeParse(record);
  return notification.success
    ? { kind: 'notification', ...notification.data, params: notification.data.params ?? {} }
    : invalid(null, 'Invalid JSON-RPC message.');
}

/** Decodes request text; `null` when it is not JSON (answer with the parse error). */
export function decodeJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function parseErrorResponse(): JsonRpcFailure {
  return rpcError(null, JSON_RPC_ERROR.parse, 'The request body is not valid JSON.');
}

// ---------------------------------------------------------------------------
// Modern revision (2026-07-28)
// ---------------------------------------------------------------------------

/** `UnsupportedProtocolVersionError`: the versions we speak, and the one that was asked for. */
export function unsupportedVersionError(id: JsonRpcId | null, requested: unknown): JsonRpcFailure {
  return rpcError(id, JSON_RPC_ERROR.unsupportedProtocolVersion, 'Unsupported protocol version', {
    supported: [...SUPPORTED_PROTOCOL_VERSIONS],
    requested: typeof requested === 'string' ? requested.slice(0, 64) : '',
  });
}

/** A modern result: `resultType: "complete"` and the server's identity in `_meta`. */
export function modernResult(id: JsonRpcId, result: Record<string, unknown>): JsonRpcSuccess {
  const meta = (result._meta ?? {}) as Record<string, unknown>;
  return rpcResult(id, {
    resultType: 'complete',
    ...result,
    _meta: { ...meta, [META_SERVER_INFO]: SERVER_INFO },
  });
}
