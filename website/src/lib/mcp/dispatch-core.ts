import type { z } from 'zod';

import type { ApiTokenScope } from '@/lib/cms/api-token-scopes';
import { CmsAuthError, type CmsAuthErrorCode } from '@/lib/cms/guard';

import { toolInputSchema, type JsonSchemaObject } from './json-schema';
import {
  JSON_RPC_ERROR,
  MCP_INSTRUCTIONS,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  modernResult,
  negotiateProtocolVersion,
  rpcError,
  rpcResult,
  type JsonRpcId,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpNotification,
  type McpRequest,
  type ProtocolEra,
} from './protocol';
import type { McpTool } from './types';

/**
 * The MCP method dispatcher. Legacy era (2025-11-25, 2025-06-18):
 * `initialize`, `ping`, `tools/list`, `tools/call`. Modern era (2026-07-28):
 * `server/discover`, `tools/list`, `tools/call`.
 * Pure but for `console.error` of fixed codes: the tools and the token's
 * scopes are passed in, and the caller (`dispatch.ts`) has already put the
 * token's principal in place. Tools only: no resources, prompts, sampling or
 * list-changed notifications, so the capabilities say exactly that.
 */

export type DispatchContext = {
  /** Every tool, in the order `tools/list` shows them. */
  tools: readonly McpTool[];
  /** The scopes of the authenticated token. */
  scopes: ReadonlySet<ApiTokenScope>;
  /** Which revision's shapes to answer in; legacy when absent. */
  era?: ProtocolEra;
};

/** A tool is offered to a token when it needs no scope or the token has it. */
export function toolAllowed(tool: McpTool, scopes: ReadonlySet<ApiTokenScope>): boolean {
  return tool.scope === null || scopes.has(tool.scope);
}

/** Over this many bytes of serialised result, the agent is asked to narrow the request. */
export const MAX_RESULT_BYTES = 1_000_000;
const MAX_ISSUES_SHOWN = 10;
const MAX_ISSUE_TEXT = 1_500;

export const UNKNOWN_TOOL_MESSAGE = 'Unknown tool or not allowed for this token';
export const GENERIC_FAILURE_MESSAGE = 'Something went wrong.';
export const TOO_LARGE_MESSAGE =
  'The result is too large to return. Narrow the request (a smaller limit, a filter or one item at a time) and try again.';

const AUTH_ERROR_MESSAGES: Record<CmsAuthErrorCode, string> = {
  forbidden: "The token's owner does not have the permission for this action.",
  reauth_required:
    "This action needs the owner's identity confirmation in the admin and cannot be done by an agent.",
  password_change_required: "The token's owner cannot act right now.",
  mfa_required: "The token's owner cannot act right now.",
  unauthenticated: "The token's owner cannot act right now.",
};

type ToolResultPayload = {
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function toolError(message: string): ToolResultPayload {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** `path: message` lines the agent can act on; never the received values. */
export function formatIssues(error: z.ZodError): string {
  const lines = error.issues.slice(0, MAX_ISSUES_SHOWN).map((issue) => {
    const path = issue.path.map(String).join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  const more = error.issues.length - lines.length;
  if (more > 0) lines.push(`(${more} more)`);
  return `Invalid input. ${lines.join('; ')}`.slice(0, MAX_ISSUE_TEXT);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function successPayload(data: unknown): ToolResultPayload {
  const text = JSON.stringify(data === undefined ? { ok: true } : data);
  if (byteLength(text) > MAX_RESULT_BYTES) return toolError(TOO_LARGE_MESSAGE);
  const payload: ToolResultPayload = { content: [{ type: 'text', text }] };
  if (isPlainObject(data)) payload.structuredContent = data;
  return payload;
}

async function callTool(
  tool: McpTool,
  args: unknown,
  scopes: ReadonlySet<ApiTokenScope>,
): Promise<ToolResultPayload> {
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) return toolError(formatIssues(parsed.error));
  try {
    const result = await tool.run(parsed.data as never, { scopes });
    return result.ok ? successPayload(result.data) : toolError(result.message);
  } catch (error) {
    if (error instanceof CmsAuthError) return toolError(AUTH_ERROR_MESSAGES[error.code]);
    // The tool name comes from our own registry; the error and the arguments can hold SQL or personal data.
    console.error(`[mcp] tool_failed ${tool.name}`);
    return toolError(GENERIC_FAILURE_MESSAGE);
  }
}

const inputSchemaCache = new WeakMap<McpTool, JsonSchemaObject>();

/** A tool whose schema cannot be described is still listed (open object) rather than hiding every tool. */
function describeToolInput(tool: McpTool): JsonSchemaObject {
  const cached = inputSchemaCache.get(tool);
  if (cached) return cached;
  let schema: JsonSchemaObject;
  try {
    schema = toolInputSchema(tool.input);
  } catch {
    console.error(`[mcp] schema_failed ${tool.name}`);
    schema = { type: 'object' };
  }
  inputSchemaCache.set(tool, schema);
  return schema;
}

function describeTool(tool: McpTool): Record<string, unknown> {
  const annotations =
    tool.kind === 'read'
      ? { title: tool.title, readOnlyHint: true, openWorldHint: false }
      : {
          title: tool.title,
          readOnlyHint: false,
          destructiveHint: tool.kind === 'destructive',
          openWorldHint: false,
        };
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: describeToolInput(tool),
    annotations,
  };
}

type Answer = (id: JsonRpcId, result: Record<string, unknown>) => JsonRpcSuccess;

function handleToolsCall(
  request: McpRequest,
  context: DispatchContext,
  answer: Answer,
): Promise<JsonRpcResponse> {
  const { name, arguments: args } = request.params;
  if (typeof name !== 'string' || (args !== undefined && !isPlainObject(args))) {
    return Promise.resolve(
      rpcError(request.id, JSON_RPC_ERROR.invalidParams, 'Invalid params for tools/call.'),
    );
  }
  const tool = context.tools.find((candidate) => candidate.name === name);
  // One answer for "does not exist" and "not granted": the scopes must not map the tool set.
  if (!tool || !toolAllowed(tool, context.scopes)) {
    return Promise.resolve(
      rpcError(request.id, JSON_RPC_ERROR.invalidParams, UNKNOWN_TOOL_MESSAGE),
    );
  }
  return callTool(tool, args, context.scopes).then((payload) => answer(request.id, payload));
}

function listedTools(context: DispatchContext): Record<string, unknown>[] {
  return context.tools.filter((tool) => toolAllowed(tool, context.scopes)).map(describeTool);
}

function methodNotFound(request: McpRequest): JsonRpcResponse {
  return rpcError(
    request.id,
    JSON_RPC_ERROR.methodNotFound,
    `Method not found: ${request.method}`.slice(0, 250),
  );
}

/**
 * Revision 2026-07-28: no `initialize` and no `ping`; `server/discover`
 * replaces the handshake. Every result is `resultType: "complete"` with the
 * server's identity in `_meta`. `tools/list` and `server/discover` carry the
 * caching hints the revision requires: both are `private` (the tool list
 * depends on the token's scopes), the list is never reused (`ttlMs` 0).
 */
async function dispatchModern(
  request: McpRequest,
  context: DispatchContext,
): Promise<JsonRpcResponse> {
  switch (request.method) {
    case 'server/discover':
      return modernResult(request.id, {
        supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        capabilities: { tools: {} },
        instructions: MCP_INSTRUCTIONS,
        ttlMs: 300_000,
        cacheScope: 'private',
      });
    case 'tools/list':
      return modernResult(request.id, {
        tools: listedTools(context),
        ttlMs: 0,
        cacheScope: 'private',
      });
    case 'tools/call':
      return handleToolsCall(request, context, modernResult);
    default:
      return methodNotFound(request);
  }
}

/**
 * Answers one message. Resolves to `null` for a notification (and a client
 * response), which the transport acknowledges with an empty 202. The era
 * (`context.era`, default legacy) comes from `resolveEra` in `./request-policy.ts`.
 */
export async function dispatchMessage(
  message: McpRequest | McpNotification,
  context: DispatchContext,
): Promise<JsonRpcResponse | null> {
  if (message.kind === 'notification') return null;
  if (context.era === 'modern') return dispatchModern(message, context);

  switch (message.method) {
    case 'initialize': {
      const requested = message.params.protocolVersion;
      if (typeof requested !== 'string') {
        return rpcError(message.id, JSON_RPC_ERROR.invalidParams, 'protocolVersion is required.');
      }
      return rpcResult(message.id, {
        protocolVersion: negotiateProtocolVersion(requested),
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(message.id, {});
    case 'tools/list':
      return rpcResult(message.id, { tools: listedTools(context) });
    case 'tools/call':
      return handleToolsCall(message, context, rpcResult);
    default:
      return methodNotFound(message);
  }
}
