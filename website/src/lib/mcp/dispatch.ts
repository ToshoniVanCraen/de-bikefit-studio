import 'server-only';

import type { CmsPrincipal } from '@/lib/cms/principal';

import { dispatchMessage } from './dispatch-core';
import type { JsonRpcResponse, McpNotification, McpRequest, ProtocolEra } from './protocol';
import { MCP_TOOLS } from './tools';

/**
 * Binds the dispatcher (`./dispatch-core.ts`) to the real tool list and the
 * scopes of the authenticated token. The route calls this inside
 * `runWithCmsPrincipal`, so every library function a tool runs sees the
 * token's owner. `era` is the protocol era `resolveEra` decided.
 */
export function dispatchForPrincipal(
  message: McpRequest | McpNotification,
  principal: CmsPrincipal,
  era: ProtocolEra,
): Promise<JsonRpcResponse | null> {
  return dispatchMessage(message, {
    tools: MCP_TOOLS,
    scopes: principal.apiToken.scopes,
    era,
  });
}
