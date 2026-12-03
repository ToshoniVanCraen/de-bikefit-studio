/**
 * What `recordAudit()` (`./auth`) adds to an entry written while an agent token
 * is the caller (`./principal`, `docs/mcp.md`): where the change came from, so
 * the audit log tells a webmaster-agent from the admin's own click. Pure, so
 * `audit-origin.test.ts` covers it; `recordAudit` only calls it.
 */

export type AuditOriginInput = {
  summary?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** The token behind a request, as far as the audit log needs it. */
export type AuditApiToken = { id: string; name: string };

/**
 * The entry's summary and metadata with the origin added. The origin keys win
 * over anything the caller put under the same names, so an entry cannot claim
 * to have come from somewhere else; with no token nothing changes.
 */
export function withAuditOrigin(
  entry: AuditOriginInput,
  apiToken: AuditApiToken | undefined,
): { summary: string | null; metadata: Record<string, unknown> | null } {
  const summary = entry.summary ?? null;
  const metadata = entry.metadata ?? null;
  if (!apiToken) return { summary, metadata };
  return {
    summary: summary ? `${summary} (agent: ${apiToken.name})` : `agent: ${apiToken.name}`,
    metadata: {
      ...metadata,
      via: 'mcp',
      apiTokenId: apiToken.id,
      apiTokenName: apiToken.name,
    },
  };
}
