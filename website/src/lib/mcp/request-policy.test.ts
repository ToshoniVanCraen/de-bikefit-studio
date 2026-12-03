import { describe, expect, it } from 'vitest';

import {
  MCP_MAX_BODY_BYTES,
  acceptsJson,
  bearerToken,
  decodeMcpNameHeader,
  declaredBodyTooLarge,
  isJsonContentType,
  mcpAuthFailureScope,
  mcpTokenScope,
  originAllowed,
  readLimitedText,
  requestHost,
  resolveEra,
  retryAfterSeconds,
} from './request-policy';
import type { McpNotification, McpRequest } from './protocol';

describe('bearerToken', () => {
  it('reads one token after a case-insensitive scheme', () => {
    expect(bearerToken('Bearer dbs_abc')).toBe('dbs_abc');
    expect(bearerToken('bearer dbs_abc')).toBe('dbs_abc');
    expect(bearerToken('  BEARER   dbs_abc  ')).toBe('dbs_abc');
  });

  it('refuses anything else', () => {
    expect(bearerToken(null)).toBeNull();
    expect(bearerToken(undefined)).toBeNull();
    expect(bearerToken('')).toBeNull();
    expect(bearerToken('Bearer')).toBeNull();
    expect(bearerToken('Bearer a b')).toBeNull();
    expect(bearerToken('Basic dbs_abc')).toBeNull();
    expect(bearerToken('dbs_abc')).toBeNull();
    expect(bearerToken(`Bearer ${'x'.repeat(513)}`)).toBeNull();
  });
});

describe('originAllowed', () => {
  it('allows a request without Origin (agents send none)', () => {
    expect(originAllowed(null, 'example.com')).toBe(true);
    expect(originAllowed(undefined, 'example.com')).toBe(true);
    expect(originAllowed('', 'example.com')).toBe(true);
  });

  it('allows an Origin that is this host', () => {
    expect(originAllowed('https://example.com', 'example.com')).toBe(true);
    expect(originAllowed('https://Example.com', 'example.com')).toBe(true);
    expect(originAllowed('http://localhost:3000', 'localhost:3000')).toBe(true);
  });

  it('refuses any other Origin', () => {
    expect(originAllowed('https://evil.example', 'example.com')).toBe(false);
    expect(originAllowed('https://example.com.evil.example', 'example.com')).toBe(false);
    expect(originAllowed('https://example.com:8443', 'example.com')).toBe(false);
    expect(originAllowed('null', 'example.com')).toBe(false);
    expect(originAllowed('not a url', 'example.com')).toBe(false);
    expect(originAllowed('file:///x', 'example.com')).toBe(false);
    expect(originAllowed('https://example.com', null)).toBe(false);
  });
});

describe('requestHost', () => {
  const headers = (entries: Record<string, string>) => ({
    get: (name: string) => entries[name] ?? null,
  });

  it('prefers the first forwarded host', () => {
    expect(requestHost(headers({ 'x-forwarded-host': 'a.example, b.example', host: 'c' }))).toBe(
      'a.example',
    );
  });

  it('falls back to host', () => {
    expect(requestHost(headers({ host: 'c.example' }))).toBe('c.example');
    expect(requestHost(headers({}))).toBeNull();
  });
});

describe('content negotiation', () => {
  it('accepts JSON content types', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('Application/JSON')).toBe(true);
    expect(isJsonContentType('application/vnd.api+json')).toBe(true);
    expect(isJsonContentType('text/plain')).toBe(false);
    expect(isJsonContentType('application/x-www-form-urlencoded')).toBe(false);
    expect(isJsonContentType(null)).toBe(false);
  });

  it('accepts when Accept is absent or names JSON', () => {
    expect(acceptsJson(null)).toBe(true);
    expect(acceptsJson('application/json, text/event-stream')).toBe(true);
    expect(acceptsJson('text/event-stream, */*;q=0.1')).toBe(true);
    expect(acceptsJson('text/event-stream')).toBe(false);
    expect(acceptsJson('text/html')).toBe(false);
  });
});

describe('body limits', () => {
  it('reads the declared length', () => {
    expect(declaredBodyTooLarge(String(MCP_MAX_BODY_BYTES))).toBe(false);
    expect(declaredBodyTooLarge(String(MCP_MAX_BODY_BYTES + 1))).toBe(true);
    expect(declaredBodyTooLarge(null)).toBe(false);
    expect(declaredBodyTooLarge('abc')).toBe(false);
  });

  it('reads a body within the limit as text', async () => {
    const response = new Response('{"a":"é"}');
    expect(await readLimitedText(response.body, 100)).toBe('{"a":"é"}');
    expect(await readLimitedText(null, 100)).toBe('');
  });

  it('stops at the limit by actual length, whatever Content-Length said', async () => {
    const response = new Response('x'.repeat(101));
    expect(await readLimitedText(response.body, 100)).toBeNull();
    expect(await readLimitedText(new Response('x'.repeat(100)).body, 100)).toHaveLength(100);
  });
});

describe('rate limit scopes', () => {
  it('limits failed authentications per IP', () => {
    expect(mcpAuthFailureScope('203.0.113.7')).toEqual({
      key: 'mcp:auth:ip:203.0.113.7',
      limit: 10,
      windowMs: 15 * 60 * 1000,
    });
    expect(mcpAuthFailureScope(null).key).toBe('mcp:auth:ip:unknown');
  });

  it('limits calls per token', () => {
    expect(mcpTokenScope('tok-1')).toEqual({
      key: 'mcp:token:tok-1',
      limit: 240,
      windowMs: 5 * 60 * 1000,
    });
  });

  it('tells a refused client to wait the whole window', () => {
    expect(retryAfterSeconds(mcpAuthFailureScope('x'))).toBe(900);
    expect(retryAfterSeconds(mcpTokenScope('x'))).toBe(300);
  });
});

// ---------------------------------------------------------------------------
// resolveEra
// ---------------------------------------------------------------------------

const META = 'io.modelcontextprotocol/protocolVersion';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';

function headersOf(entries: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name: string) => lower[name.toLowerCase()] ?? null };
}

function modernRequest(
  method: string,
  params: Record<string, unknown> = {},
  meta: Record<string, unknown> = { [META]: '2026-07-28', [CAPS]: {} },
): McpRequest {
  return { kind: 'request', id: 9, method, params: { ...params, _meta: meta } };
}

const modernHeaders = (method: string, extra: Record<string, string> = {}) =>
  headersOf({ 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...extra });

function failure(decision: ReturnType<typeof resolveEra>) {
  if (decision.ok) throw new Error('expected a rejection');
  expect(decision.status).toBe(400);
  return decision.response;
}

describe('resolveEra: legacy requests', () => {
  const legacy = (method: string): McpRequest => ({ kind: 'request', id: 1, method, params: {} });

  it('treats initialize and plain requests as legacy, with or without a handshake-era header', () => {
    expect(resolveEra(legacy('initialize'), headersOf({}))).toEqual({ ok: true, era: 'legacy' });
    expect(resolveEra(legacy('tools/list'), headersOf({}))).toEqual({ ok: true, era: 'legacy' });
    for (const version of ['2025-11-25', '2025-06-18']) {
      expect(
        resolveEra(legacy('tools/list'), headersOf({ 'MCP-Protocol-Version': version })),
      ).toEqual({ ok: true, era: 'legacy' });
    }
  });

  it('does not take a progressToken-only _meta for a modern request', () => {
    const request: McpRequest = {
      kind: 'request',
      id: 1,
      method: 'tools/call',
      params: { name: 'x', _meta: { progressToken: 't' } },
    };
    expect(resolveEra(request, headersOf({ 'MCP-Protocol-Version': '2025-06-18' }))).toEqual({
      ok: true,
      era: 'legacy',
    });
  });

  it('refuses an unknown header version with -32022 and the supported list', () => {
    const response = failure(
      resolveEra(legacy('tools/list'), headersOf({ 'MCP-Protocol-Version': '2024-11-05' })),
    );
    expect(response).toMatchObject({
      id: 1,
      error: {
        code: -32022,
        data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18'], requested: '2024-11-05' },
      },
    });
  });
});

describe('resolveEra: modern requests', () => {
  it('accepts a complete tools/list', () => {
    expect(resolveEra(modernRequest('tools/list'), modernHeaders('tools/list'))).toEqual({
      ok: true,
      era: 'modern',
    });
  });

  it('is modern when only the header says so, and then asks for _meta (-32602)', () => {
    const request: McpRequest = { kind: 'request', id: 2, method: 'tools/list', params: {} };
    const response = failure(resolveEra(request, modernHeaders('tools/list')));
    expect(response.error.code).toBe(-32602);
    expect(response.id).toBe(2);
  });

  it('is modern for server/discover', () => {
    const request = modernRequest('server/discover');
    expect(resolveEra(request, modernHeaders('server/discover'))).toEqual({
      ok: true,
      era: 'modern',
    });
    const bare: McpRequest = { kind: 'request', id: 1, method: 'server/discover', params: {} };
    expect(failure(resolveEra(bare, headersOf({}))).error.code).toBe(-32020);
  });

  it('requires the MCP-Protocol-Version header (-32020)', () => {
    const response = failure(
      resolveEra(modernRequest('tools/list'), headersOf({ 'Mcp-Method': 'tools/list' })),
    );
    expect(response.error.code).toBe(-32020);
  });

  it('rejects a header that differs from _meta (-32020)', () => {
    const headers = headersOf({ 'MCP-Protocol-Version': '2025-11-25', 'Mcp-Method': 'tools/list' });
    expect(failure(resolveEra(modernRequest('tools/list'), headers)).error.code).toBe(-32020);
  });

  it('rejects an unsupported modern version with -32022', () => {
    const request = modernRequest('tools/list', {}, { [META]: '2099-01-01', [CAPS]: {} });
    const headers = headersOf({ 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' });
    expect(failure(resolveEra(request, headers)).error).toMatchObject({
      code: -32022,
      data: { requested: '2099-01-01' },
    });
  });

  it('requires the client capabilities in _meta (-32602)', () => {
    const request = modernRequest('tools/list', {}, { [META]: '2026-07-28' });
    expect(failure(resolveEra(request, modernHeaders('tools/list'))).error.code).toBe(-32602);
    const badCaps = modernRequest('tools/list', {}, { [META]: '2026-07-28', [CAPS]: [] });
    expect(failure(resolveEra(badCaps, modernHeaders('tools/list'))).error.code).toBe(-32602);
  });

  it('requires the protocol version in _meta to be a string (-32602)', () => {
    const request = modernRequest('tools/list', {}, { [META]: 5, [CAPS]: {} });
    expect(failure(resolveEra(request, modernHeaders('tools/list'))).error.code).toBe(-32602);
  });

  it('requires Mcp-Method to equal the method (-32020)', () => {
    const missing = headersOf({ 'MCP-Protocol-Version': '2026-07-28' });
    expect(failure(resolveEra(modernRequest('tools/list'), missing)).error.code).toBe(-32020);
    expect(
      failure(resolveEra(modernRequest('tools/list'), modernHeaders('tools/call'))).error.code,
    ).toBe(-32020);
  });

  it('requires Mcp-Name to equal the tool name for tools/call (-32020)', () => {
    const request = modernRequest('tools/call', { name: 'page_get' });
    expect(resolveEra(request, modernHeaders('tools/call', { 'Mcp-Name': 'page_get' }))).toEqual({
      ok: true,
      era: 'modern',
    });
    expect(failure(resolveEra(request, modernHeaders('tools/call'))).error.code).toBe(-32020);
    expect(
      failure(resolveEra(request, modernHeaders('tools/call', { 'Mcp-Name': 'page_list' }))).error
        .code,
    ).toBe(-32020);
  });

  it('decodes a base64 Mcp-Name', () => {
    const request = modernRequest('tools/call', { name: 'é' });
    const encoded = `=?base64?${Buffer.from('é', 'utf8').toString('base64')}?=`;
    expect(resolveEra(request, modernHeaders('tools/call', { 'Mcp-Name': encoded }))).toEqual({
      ok: true,
      era: 'modern',
    });
    expect(decodeMcpNameHeader('plain')).toBe('plain');
    expect(decodeMcpNameHeader('=?base64?/w==?=')).toBeNull();
  });

  it('does not require Mcp-Name for other methods', () => {
    expect(resolveEra(modernRequest('tools/list'), modernHeaders('tools/list'))).toMatchObject({
      ok: true,
    });
  });
});

describe('resolveEra: notifications', () => {
  const note = (params: Record<string, unknown> = {}): McpNotification => ({
    kind: 'notification',
    method: 'notifications/initialized',
    params,
  });

  it('accepts a legacy notification and a modern one without header rules', () => {
    expect(resolveEra(note(), headersOf({}))).toEqual({ ok: true, era: 'legacy' });
    expect(resolveEra(note({ _meta: { [META]: '2026-07-28' } }), headersOf({}))).toEqual({
      ok: true,
      era: 'modern',
    });
  });

  it('still refuses an unknown protocol version header', () => {
    expect(
      failure(resolveEra(note(), headersOf({ 'MCP-Protocol-Version': '1999-01-01' }))).error.code,
    ).toBe(-32022);
  });
});
