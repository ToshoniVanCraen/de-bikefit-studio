import type { z } from 'zod';
import type { ApiTokenScope } from '@/lib/cms/api-token-scopes';

/**
 * The shape of one MCP tool (`docs/mcp.md`). A tool is a thin, typed wrapper
 * around the library function the admin's server action calls: the library
 * keeps the permission check, the audit entry and the cache bust.
 */

/** What a tool run may know about the caller. Identity comes from the principal, not from here. */
export type McpToolContext = {
  scopes: ReadonlySet<ApiTokenScope>;
};

/** `message` is short, safe to show to the agent, and never carries internals. */
export type McpToolResult = { ok: true; data: unknown } | { ok: false; message: string };

export type McpToolKind = 'read' | 'write' | 'destructive';

export type McpTool = {
  /** snake_case, `<noun>_<verb>`. */
  name: string;
  /** Short human title (English). */
  title: string;
  /** What it does, when it takes effect, side effects. English, 1 to 3 sentences. */
  description: string;
  /** The scope a token needs; `null` for reads of non-personal site data. */
  scope: ApiTokenScope | null;
  kind: McpToolKind;
  /** A `z.object`; JSON-Schema-friendly zod only. */
  input: z.ZodType;
  run: (input: never, context: McpToolContext) => Promise<McpToolResult>;
};

/** Declares a tool with its input type inferred from the schema. */
export function defineTool<S extends z.ZodType>(tool: {
  name: string;
  title: string;
  description: string;
  scope: ApiTokenScope | null;
  kind: McpToolKind;
  input: S;
  run: (input: z.output<S>, context: McpToolContext) => Promise<McpToolResult>;
}): McpTool {
  return tool as unknown as McpTool;
}
