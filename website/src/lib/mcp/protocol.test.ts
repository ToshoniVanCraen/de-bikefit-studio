import { describe, expect, it } from 'vitest';

import {
  JSON_RPC_ERROR,
  LATEST_PROTOCOL_VERSION,
  MCP_INSTRUCTIONS,
  SERVER_INFO,
  LEGACY_PROTOCOL_VERSIONS,
  MODERN_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  decodeJson,
  isLegacyProtocolVersion,
  isSupportedProtocolVersion,
  modernResult,
  negotiateProtocolVersion,
  parseErrorResponse,
  parseJsonRpcMessage,
  rpcError,
  rpcResult,
  unsupportedVersionError,
} from './protocol';

describe('protocol versions', () => {
  it('speaks the two handshake-era revisions, newest first', () => {
    expect(LEGACY_PROTOCOL_VERSIONS).toEqual(['2025-11-25', '2025-06-18']);
    expect(LATEST_PROTOCOL_VERSION).toBe('2025-11-25');
  });

  it('answers the requested version when it is supported', () => {
    expect(negotiateProtocolVersion('2025-06-18')).toBe('2025-06-18');
    expect(negotiateProtocolVersion('2025-11-25')).toBe('2025-11-25');
  });

  it('answers the newest supported version otherwise', () => {
    expect(negotiateProtocolVersion('2024-11-05')).toBe('2025-11-25');
    expect(negotiateProtocolVersion('2026-07-28')).toBe('2025-11-25');
    expect(negotiateProtocolVersion(42)).toBe('2025-11-25');
  });

  it('recognises supported versions only', () => {
    expect(isLegacyProtocolVersion('2025-06-18')).toBe(true);
    expect(isLegacyProtocolVersion('2025-03-26')).toBe(false);
    expect(isLegacyProtocolVersion('2026-07-28')).toBe(false);
    expect(isLegacyProtocolVersion(undefined)).toBe(false);
    expect(isSupportedProtocolVersion('2026-07-28')).toBe(true);
    expect(isSupportedProtocolVersion('2025-11-25')).toBe(true);
    expect(isSupportedProtocolVersion('2025-03-26')).toBe(false);
  });

  it('lists the modern revision first among everything it speaks', () => {
    expect(MODERN_PROTOCOL_VERSION).toBe('2026-07-28');
    expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(['2026-07-28', '2025-11-25', '2025-06-18']);
  });
});

describe('server identity', () => {
  it('has the agreed name and a version', () => {
    expect(SERVER_INFO.name).toBe('de-bikefit-studio-admin');
    expect(SERVER_INFO.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('tells agents the rules that matter', () => {
    for (const phrase of [
      'page_publish',
      'copy_tokens_list',
      'block_types_list',
      'block_type_get',
      'scope',
    ]) {
      expect(MCP_INSTRUCTIONS).toContain(phrase);
    }
    expect(MCP_INSTRUCTIONS).toContain('Dutch (Belgium)');
  });
});

describe('builders', () => {
  it('builds a result', () => {
    expect(rpcResult(1, { ok: true })).toEqual({ jsonrpc: '2.0', id: 1, result: { ok: true } });
  });

  it('builds an error with and without data', () => {
    expect(rpcError('a', JSON_RPC_ERROR.methodNotFound, 'nope')).toEqual({
      jsonrpc: '2.0',
      id: 'a',
      error: { code: -32601, message: 'nope' },
    });
    expect(rpcError(null, JSON_RPC_ERROR.internal, 'x', { a: 1 }).error.data).toEqual({ a: 1 });
  });

  it('uses the standard codes', () => {
    expect(JSON_RPC_ERROR).toMatchObject({
      parse: -32700,
      invalidRequest: -32600,
      methodNotFound: -32601,
      invalidParams: -32602,
      internal: -32603,
    });
    expect(parseErrorResponse().error.code).toBe(-32700);
  });
});

describe('parseJsonRpcMessage', () => {
  it('reads a request, with params defaulting to an empty object', () => {
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'ping' })).toEqual({
      kind: 'request',
      id: 1,
      method: 'ping',
      params: {},
      jsonrpc: '2.0',
    });
    const withParams = parseJsonRpcMessage({
      jsonrpc: '2.0',
      id: 'x',
      method: 'tools/call',
      params: { name: 'a' },
    });
    expect(withParams).toMatchObject({ kind: 'request', id: 'x', params: { name: 'a' } });
  });

  it('reads a notification (no id)', () => {
    expect(
      parseJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).toMatchObject({ kind: 'notification', method: 'notifications/initialized' });
  });

  it('reads a client response', () => {
    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, result: {} })).toEqual({
      kind: 'response',
    });
    expect(
      parseJsonRpcMessage({ jsonrpc: '2.0', id: 1, error: { code: 1, message: 'x' } }),
    ).toEqual({ kind: 'response' });
  });

  it('rejects batches', () => {
    const parsed = parseJsonRpcMessage([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(parsed.kind).toBe('invalid');
    if (parsed.kind === 'invalid') {
      expect(parsed.response.error.code).toBe(-32600);
      expect(parsed.response.error.message).toMatch(/batch/i);
      expect(parsed.response.id).toBeNull();
    }
  });

  it('rejects other malformed messages, keeping a readable id', () => {
    for (const bad of [null, 'text', 3, {}, { jsonrpc: '1.0', id: 1, method: 'ping' }]) {
      expect(parseJsonRpcMessage(bad).kind).toBe('invalid');
    }
    const noMethod = parseJsonRpcMessage({ jsonrpc: '2.0', id: 7 });
    expect(noMethod.kind).toBe('invalid');
    if (noMethod.kind === 'invalid') expect(noMethod.response.id).toBe(7);

    const badParams = parseJsonRpcMessage({ jsonrpc: '2.0', id: 8, method: 'x', params: [1] });
    expect(badParams.kind).toBe('invalid');
    if (badParams.kind === 'invalid') expect(badParams.response.id).toBe(8);

    expect(parseJsonRpcMessage({ jsonrpc: '2.0', id: null, method: 'x' }).kind).toBe('invalid');
  });
});

describe('decodeJson', () => {
  it('decodes JSON and reports garbage', () => {
    expect(decodeJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(decodeJson('{nope')).toEqual({ ok: false });
    expect(decodeJson('')).toEqual({ ok: false });
  });
});

describe('modern builders', () => {
  it('builds the unsupported version error as the revision defines it', () => {
    expect(unsupportedVersionError(3, '1900-01-01')).toEqual({
      jsonrpc: '2.0',
      id: 3,
      error: {
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18'], requested: '1900-01-01' },
      },
    });
    expect(unsupportedVersionError(null, 5).error.data).toMatchObject({ requested: '' });
  });

  it('adds resultType and the server identity to a result', () => {
    const response = modernResult(1, { tools: [] });
    expect(response.result).toEqual({
      resultType: 'complete',
      tools: [],
      _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
    });
  });

  it('keeps _meta keys a result already has', () => {
    const response = modernResult(1, { _meta: { a: 1 } });
    expect(response.result._meta).toMatchObject({ a: 1 });
  });
});
