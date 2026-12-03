import { runWithCmsPrincipal } from '@/lib/cms/principal';
import { authenticateMcpRequest } from '@/lib/mcp/authenticate';
import { dispatchForPrincipal } from '@/lib/mcp/dispatch';
import {
  JSON_RPC_ERROR,
  decodeJson,
  parseErrorResponse,
  parseJsonRpcMessage,
  rpcError,
  type JsonRpcResponse,
} from '@/lib/mcp/protocol';
import {
  MCP_MAX_BODY_BYTES,
  acceptsJson,
  declaredBodyTooLarge,
  isJsonContentType,
  originAllowed,
  readLimitedText,
  requestHost,
  resolveEra,
} from '@/lib/mcp/request-policy';

/**
 * `POST /api/mcp` — the MCP server of the admin (`docs/mcp.md`): the
 * "Streamable HTTP" transport, stateless, tools only, one JSON answer per
 * request (no SSE stream, no session). The caller is an agent token
 * (`Authorization: Bearer dbs_…`, `src/lib/mcp/authenticate.ts`) that acts as
 * its owner through `runWithCmsPrincipal`.
 *
 * Two protocol eras share the endpoint (`src/lib/mcp/protocol.ts`): the
 * handshake revisions 2025-11-25 and 2025-06-18, and the stateless 2026-07-28.
 *
 * Order: Origin (403), content type (415), Accept (406), declared size (413),
 * authentication and rate limits (401, 429, 503), body read with a hard cap
 * (413), JSON (400), message shape (400), era, protocol version and header
 * checks (400, `resolveEra`), then the dispatcher (200; 404 for an unknown
 * method in the modern era, as that revision prescribes). A notification gets
 * an empty 202. GET and DELETE are 405: this server offers no SSE stream and
 * no session to end.
 */

// Authenticates and reads the database on every request; never cached.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function json(status: number, body: JsonRpcResponse, extra: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...BASE_HEADERS, ...extra } });
}

function refuse(status: number, code: number, message: string, extra: Record<string, string> = {}) {
  return json(status, rpcError(null, code, message), extra);
}

export async function POST(request: Request): Promise<Response> {
  const { headers } = request;

  if (!originAllowed(headers.get('origin'), requestHost(headers))) {
    return refuse(403, JSON_RPC_ERROR.invalidRequest, 'Forbidden origin.');
  }
  if (!isJsonContentType(headers.get('content-type'))) {
    return refuse(415, JSON_RPC_ERROR.invalidRequest, 'Content-Type must be application/json.');
  }
  if (!acceptsJson(headers.get('accept'))) {
    return refuse(406, JSON_RPC_ERROR.invalidRequest, 'Accept must allow application/json.');
  }
  if (declaredBodyTooLarge(headers.get('content-length'))) {
    return refuse(413, JSON_RPC_ERROR.invalidRequest, 'Request body too large.');
  }

  const auth = await authenticateMcpRequest(headers);
  if (!auth.ok) {
    if (auth.status === 401) {
      return refuse(401, JSON_RPC_ERROR.unauthorized, 'Unauthorized.', {
        'WWW-Authenticate': 'Bearer',
      });
    }
    if (auth.status === 429) {
      return refuse(429, JSON_RPC_ERROR.rateLimited, 'Too many requests.', {
        'Retry-After': String(auth.retryAfter),
      });
    }
    return refuse(503, JSON_RPC_ERROR.unavailable, 'Service unavailable.');
  }

  const text = await readLimitedText(request.body, MCP_MAX_BODY_BYTES);
  if (text === null) return refuse(413, JSON_RPC_ERROR.invalidRequest, 'Request body too large.');

  const decoded = decodeJson(text);
  if (!decoded.ok) return json(400, parseErrorResponse());

  const message = parseJsonRpcMessage(decoded.value);
  if (message.kind === 'invalid') return json(400, message.response);
  if (message.kind === 'response')
    return new Response(null, { status: 202, headers: BASE_HEADERS });

  const era = resolveEra(message, headers);
  if (!era.ok) return json(era.status, era.response);

  try {
    const answer = await runWithCmsPrincipal(auth.principal, () =>
      dispatchForPrincipal(message, auth.principal, era.era),
    );
    if (answer === null) return new Response(null, { status: 202, headers: BASE_HEADERS });
    const unknownMethod =
      era.era === 'modern' &&
      'error' in answer &&
      answer.error.code === JSON_RPC_ERROR.methodNotFound;
    return json(unknownMethod ? 404 : 200, answer);
  } catch {
    console.error('[mcp] dispatch_failed');
    const id = message.kind === 'request' ? message.id : null;
    return json(500, rpcError(id, JSON_RPC_ERROR.internal, 'Internal error.'));
  }
}

// No SSE stream to open (GET) and no session to end (DELETE): 405 for both.
function notAllowed(): Response {
  return new Response(null, { status: 405, headers: { ...BASE_HEADERS, Allow: 'POST' } });
}

export const GET = notAllowed;
export const DELETE = notAllowed;
