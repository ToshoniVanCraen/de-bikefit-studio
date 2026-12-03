import { describe, expect, it } from 'vitest';
import { withAuditOrigin } from './audit-origin';

const TOKEN = { id: 'tok-1', name: 'Webmaster-agent' };

describe('withAuditOrigin', () => {
  it('changes nothing without a token', () => {
    expect(withAuditOrigin({ summary: 'Pagina', metadata: { a: 1 } }, undefined)).toEqual({
      summary: 'Pagina',
      metadata: { a: 1 },
    });
    expect(withAuditOrigin({}, undefined)).toEqual({ summary: null, metadata: null });
  });

  it('adds the origin to metadata and appends the agent to the summary', () => {
    expect(
      withAuditOrigin({ summary: 'Pagina gepubliceerd', metadata: { slug: 'x' } }, TOKEN),
    ).toEqual({
      summary: 'Pagina gepubliceerd (agent: Webmaster-agent)',
      metadata: { slug: 'x', via: 'mcp', apiTokenId: 'tok-1', apiTokenName: 'Webmaster-agent' },
    });
  });

  it('sets the summary to the agent when there is none or it is empty', () => {
    expect(withAuditOrigin({}, TOKEN).summary).toBe('agent: Webmaster-agent');
    expect(withAuditOrigin({ summary: '' }, TOKEN).summary).toBe('agent: Webmaster-agent');
    expect(withAuditOrigin({ summary: null }, TOKEN).metadata).toEqual({
      via: 'mcp',
      apiTokenId: 'tok-1',
      apiTokenName: 'Webmaster-agent',
    });
  });

  it('lets the origin win over keys the entry set itself', () => {
    const { metadata } = withAuditOrigin(
      { metadata: { via: 'admin', apiTokenId: 'other', apiTokenName: 'other' } },
      TOKEN,
    );
    expect(metadata).toEqual({ via: 'mcp', apiTokenId: 'tok-1', apiTokenName: 'Webmaster-agent' });
  });

  it('does not change the input', () => {
    const metadata = { a: 1 };
    withAuditOrigin({ metadata }, TOKEN);
    expect(metadata).toEqual({ a: 1 });
  });
});
