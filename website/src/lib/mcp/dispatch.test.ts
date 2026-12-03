import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { ApiTokenScope } from '@/lib/cms/api-token-scopes';
import { CmsAuthError } from '@/lib/cms/guard';

import {
  GENERIC_FAILURE_MESSAGE,
  MAX_RESULT_BYTES,
  TOO_LARGE_MESSAGE,
  UNKNOWN_TOOL_MESSAGE,
  dispatchMessage,
  toolAllowed,
  type DispatchContext,
} from './dispatch-core';
import type { McpNotification, McpRequest } from './protocol';
import { defineTool, type McpTool } from './types';

const readTool = defineTool({
  name: 'thing_get',
  title: 'Get a thing',
  description: 'Reads a thing.',
  scope: null,
  kind: 'read',
  input: z.object({ id: z.string().describe('The id.'), limit: z.number().int().default(5) }),
  run: async (input) => ({ ok: true, data: { id: input.id, limit: input.limit } }),
});
const writeTool = defineTool({
  name: 'thing_update',
  title: 'Update a thing',
  description: 'Updates a thing.',
  scope: 'content',
  kind: 'write',
  input: z.object({ id: z.string() }),
  run: async () => ({ ok: true, data: undefined }),
});
const destructiveTool = defineTool({
  name: 'thing_delete',
  title: 'Delete a thing',
  description: 'Deletes a thing.',
  scope: 'publish',
  kind: 'destructive',
  input: z.object({ id: z.string(), confirm: z.literal(true) }),
  run: async () => ({ ok: false, message: 'Dit bestaat niet meer.' }),
});
const listTool = defineTool({
  name: 'things_list',
  title: 'List',
  description: 'Lists.',
  scope: null,
  kind: 'read',
  input: z.object({}),
  run: async () => ({ ok: true, data: [1, 2, 3] }),
});

function make(run: McpTool['run'], scope: ApiTokenScope | null = null): McpTool {
  return { ...readTool, name: 'custom', scope, input: z.object({}), run };
}

function context(
  scopes: ApiTokenScope[],
  tools: McpTool[] = [readTool, writeTool, destructiveTool, listTool],
): DispatchContext {
  return { tools, scopes: new Set(scopes) };
}

function request(
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): McpRequest {
  return { kind: 'request', id, method, params };
}

function call(name: string, args?: unknown): McpRequest {
  return request('tools/call', args === undefined ? { name } : { name, arguments: args });
}

type CallResult = {
  content: { type: string; text: string }[];
  structuredContent?: unknown;
  isError?: boolean;
};

async function result(message: McpRequest, ctx: DispatchContext): Promise<CallResult> {
  const response = await dispatchMessage(message, ctx);
  if (!response || !('result' in response)) throw new Error('expected a result');
  return response.result as unknown as CallResult;
}

afterEach(() => vi.restoreAllMocks());

describe('initialize and ping', () => {
  it('negotiates the version and declares tools only', async () => {
    const response = await dispatchMessage(
      request('initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
      context([]),
    );
    expect(response).toMatchObject({
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'de-bikefit-studio-admin' },
      },
    });
    expect(
      Object.keys(
        (response as unknown as { result: { capabilities: object } }).result.capabilities,
      ),
    ).toEqual(['tools']);
    expect(
      (response as unknown as { result: { instructions: string } }).result.instructions,
    ).toContain('page_publish');
  });

  it('answers an unknown version with the newest supported one', async () => {
    const response = await dispatchMessage(
      request('initialize', { protocolVersion: '1999-01-01' }),
      context([]),
    );
    expect(response).toMatchObject({ result: { protocolVersion: '2025-11-25' } });
  });

  it('refuses an initialize without a version', async () => {
    expect(await dispatchMessage(request('initialize'), context([]))).toMatchObject({
      error: { code: -32602 },
    });
  });

  it('answers ping with an empty result', async () => {
    expect(await dispatchMessage(request('ping', {}, 'p'), context([]))).toEqual({
      jsonrpc: '2.0',
      id: 'p',
      result: {},
    });
  });
});

describe('notifications and unknown methods', () => {
  it('gives no response to a notification', async () => {
    const note: McpNotification = {
      kind: 'notification',
      method: 'notifications/initialized',
      params: {},
    };
    expect(await dispatchMessage(note, context([]))).toBeNull();
    expect(
      await dispatchMessage({ ...note, method: 'notifications/whatever' }, context([])),
    ).toBeNull();
  });

  it('answers an unknown method with -32601', async () => {
    for (const method of ['resources/list', 'prompts/list', 'nope']) {
      expect(await dispatchMessage(request(method), context([]))).toMatchObject({
        error: { code: -32601 },
      });
    }
  });
});

describe('tools/list', () => {
  const listed = async (scopes: ApiTokenScope[]) => {
    const response = await dispatchMessage(request('tools/list'), context(scopes));
    return (response as unknown as { result: { tools: { name: string }[] } }).result.tools;
  };

  it('lists only the tools the token may call, in the given order', async () => {
    expect((await listed([])).map((t) => t.name)).toEqual(['thing_get', 'things_list']);
    expect((await listed(['content'])).map((t) => t.name)).toEqual([
      'thing_get',
      'thing_update',
      'things_list',
    ]);
    expect((await listed(['content', 'publish'])).map((t) => t.name)).toEqual([
      'thing_get',
      'thing_update',
      'thing_delete',
      'things_list',
    ]);
  });

  it('describes a tool with its schema and annotations from its kind', async () => {
    const tools = (await listed(['content', 'publish'])) as unknown as Record<string, unknown>[];
    const byName = Object.fromEntries(tools.map((t) => [t.name as string, t]));
    expect(byName.thing_get).toMatchObject({
      title: 'Get a thing',
      description: 'Reads a thing.',
      inputSchema: { type: 'object', required: ['id'] },
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
    expect(byName.thing_update).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: false },
    });
    expect(byName.thing_delete).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: true },
    });
    expect(byName.things_list).toMatchObject({ inputSchema: { type: 'object' } });
  });
});

describe('tools/call: access', () => {
  it('answers an unknown tool and a tool outside the scopes the same way', async () => {
    const unknown = await dispatchMessage(call('nope'), context([]));
    const notGranted = await dispatchMessage(call('thing_update', { id: 'a' }), context([]));
    expect(unknown).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: UNKNOWN_TOOL_MESSAGE },
    });
    expect(notGranted).toEqual(unknown);
  });

  it('refuses malformed call params with -32602', async () => {
    for (const params of [
      {},
      { name: 5 },
      { name: 'thing_get', arguments: [1] },
      { name: 'thing_get', arguments: 'x' },
    ]) {
      expect(await dispatchMessage(request('tools/call', params), context([]))).toMatchObject({
        error: { code: -32602 },
      });
    }
  });

  it('knows which scopes allow a tool', () => {
    expect(toolAllowed(readTool, new Set())).toBe(true);
    expect(toolAllowed(writeTool, new Set())).toBe(false);
    expect(toolAllowed(writeTool, new Set<ApiTokenScope>(['content']))).toBe(true);
  });
});

describe('tools/call: input', () => {
  it('validates, applies defaults and returns text plus structured content', async () => {
    const out = await result(call('thing_get', { id: 'abc' }), context([]));
    expect(out.isError).toBeUndefined();
    expect(JSON.parse(out.content[0].text)).toEqual({ id: 'abc', limit: 5 });
    expect(out.structuredContent).toEqual({ id: 'abc', limit: 5 });
  });

  it('treats missing arguments as an empty object', async () => {
    const out = await result(call('things_list'), context([]));
    expect(out.isError).toBeUndefined();
  });

  it('returns invalid input as a tool error listing path and message, never the values', async () => {
    const out = await result(call('thing_get', { id: 42, limit: 'secret-value' }), context([]));
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/^Invalid input\./);
    expect(out.content[0].text).toContain('id:');
    expect(out.content[0].text).toContain('limit:');
    expect(out.content[0].text).not.toContain('secret-value');
  });

  it('caps the number of issues shown', async () => {
    const tool = defineTool({
      name: 'many',
      title: 'Many',
      description: 'Many.',
      scope: null,
      kind: 'read',
      input: z.object(
        Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`f${i}`, z.string()])),
      ),
      run: async () => ({ ok: true, data: {} }),
    });
    const out = await result(call('many', {}), context([], [tool]));
    expect(out.content[0].text).toContain('(5 more)');
  });
});

describe('tools/call: results', () => {
  it('maps ok:false to a tool error with the message', async () => {
    const out = await result(
      call('thing_delete', { id: 'a', confirm: true }),
      context(['publish']),
    );
    expect(out).toEqual({
      content: [{ type: 'text', text: 'Dit bestaat niet meer.' }],
      isError: true,
    });
  });

  it('returns arrays as text only and undefined data as ok', async () => {
    const list = await result(call('things_list', {}), context([]));
    expect(JSON.parse(list.content[0].text)).toEqual([1, 2, 3]);
    expect(list.structuredContent).toBeUndefined();

    const update = await result(call('thing_update', { id: 'a' }), context(['content']));
    expect(JSON.parse(update.content[0].text)).toEqual({ ok: true });
  });

  it('asks the agent to narrow a result that is too large', async () => {
    const big = make(async () => ({ ok: true, data: { text: 'x'.repeat(MAX_RESULT_BYTES) } }));
    const out = await result(call('custom', {}), context([], [big]));
    expect(out).toEqual({ content: [{ type: 'text', text: TOO_LARGE_MESSAGE }], isError: true });
  });

  it('passes the token scopes to the tool', async () => {
    const run = vi.fn(async () => ({ ok: true as const, data: {} }));
    await result(call('custom', {}), context(['content'], [make(run)]));
    expect(run).toHaveBeenCalledWith({}, { scopes: new Set(['content']) });
  });
});

describe('tools/call: exceptions', () => {
  const failing = (error: unknown) =>
    make(async () => {
      throw error;
    });

  it.each([
    ['forbidden', "The token's owner does not have the permission for this action."],
    [
      'reauth_required',
      "This action needs the owner's identity confirmation in the admin and cannot be done by an agent.",
    ],
    ['password_change_required', "The token's owner cannot act right now."],
    ['mfa_required', "The token's owner cannot act right now."],
    ['unauthenticated', "The token's owner cannot act right now."],
  ] as const)('maps CmsAuthError %s to a fixed sentence', async (code, sentence) => {
    const out = await result(call('custom', {}), context([], [failing(new CmsAuthError(code))]));
    expect(out).toEqual({ content: [{ type: 'text', text: sentence }], isError: true });
  });

  it('hides anything else behind a generic message and logs a fixed code', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await result(
      call('custom', {}),
      context([], [failing(new Error('select * from users where email = secret@example.com'))]),
    );
    expect(out).toEqual({
      content: [{ type: 'text', text: GENERIC_FAILURE_MESSAGE }],
      isError: true,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('[mcp] tool_failed custom');
  });

  it('survives a result that cannot be serialised', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const out = await result(
      call('custom', {}),
      context([], [make(async () => ({ ok: true, data: cyclic }))]),
    );
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toBe(GENERIC_FAILURE_MESSAGE);
    expect(spy).toHaveBeenCalledWith('[mcp] tool_failed custom');
  });
});

// ---------------------------------------------------------------------------
// Revision 2026-07-28
// ---------------------------------------------------------------------------

describe('modern era', () => {
  const modern = (scopes: ApiTokenScope[]): DispatchContext => ({
    ...context(scopes),
    era: 'modern',
  });
  const META = {
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  };
  const modernCall = (name: string, args?: unknown): McpRequest =>
    request('tools/call', { ...META, name, ...(args === undefined ? {} : { arguments: args }) });

  type Modern = { result: Record<string, unknown> & { _meta: Record<string, unknown> } };
  const asModern = (response: unknown) => response as Modern;

  it('answers server/discover with versions, capabilities, instructions and cache hints', async () => {
    const { result } = asModern(
      await dispatchMessage(request('server/discover', META), modern([])),
    );
    expect(result).toMatchObject({
      resultType: 'complete',
      supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18'],
      capabilities: { tools: {} },
      cacheScope: 'private',
    });
    expect(result.ttlMs).toBeGreaterThanOrEqual(0);
    expect(result.instructions).toContain('page_publish');
    expect(result._meta['io.modelcontextprotocol/serverInfo']).toMatchObject({
      name: 'de-bikefit-studio-admin',
    });
  });

  it('declares no resources, prompts or listChanged', async () => {
    const { result } = asModern(
      await dispatchMessage(request('server/discover', META), modern([])),
    );
    expect(Object.keys(result.capabilities as object)).toEqual(['tools']);
  });

  it('lists only the tools the token may call, with resultType and a private, uncacheable hint', async () => {
    const { result } = asModern(
      await dispatchMessage(request('tools/list', META), modern(['content'])),
    );
    expect((result.tools as { name: string }[]).map((t) => t.name)).toEqual([
      'thing_get',
      'thing_update',
      'things_list',
    ]);
    expect(result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' });
    expect((result.tools as { annotations: object }[])[0].annotations).toMatchObject({
      readOnlyHint: true,
    });
  });

  it('calls a tool and adds resultType to the usual payload', async () => {
    const { result } = asModern(
      await dispatchMessage(modernCall('thing_get', { id: 'abc' }), modern([])),
    );
    expect(result.resultType).toBe('complete');
    expect(result.structuredContent).toEqual({ id: 'abc', limit: 5 });
    expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual({
      id: 'abc',
      limit: 5,
    });
    expect(result.isError).toBeUndefined();
  });

  it('keeps tool errors as isError results with resultType', async () => {
    const invalid = asModern(await dispatchMessage(modernCall('thing_get', { id: 1 }), modern([])));
    expect(invalid.result).toMatchObject({ resultType: 'complete', isError: true });
    const refused = asModern(
      await dispatchMessage(
        modernCall('thing_delete', { id: 'a', confirm: true }),
        modern(['publish']),
      ),
    );
    expect(refused.result).toMatchObject({ isError: true });
  });

  it('answers an unknown tool and a tool outside the scopes the same way', async () => {
    const unknown = await dispatchMessage(modernCall('nope'), modern([]));
    const notGranted = await dispatchMessage(modernCall('thing_update', { id: 'a' }), modern([]));
    expect(unknown).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: UNKNOWN_TOOL_MESSAGE },
    });
    expect(notGranted).toEqual(unknown);
  });

  it('has no initialize and no ping: method not found', async () => {
    for (const method of ['initialize', 'ping', 'resources/list', 'prompts/list']) {
      expect(await dispatchMessage(request(method, META), modern([]))).toMatchObject({
        error: { code: -32601 },
      });
    }
  });

  it('keeps the legacy answers for a context without an era', async () => {
    const response = await dispatchMessage(request('tools/list'), context([]));
    expect(response).not.toHaveProperty('result.resultType');
    expect(response).not.toHaveProperty('result.ttlMs');
  });
});
