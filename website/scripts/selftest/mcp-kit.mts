/**
 * Shared set-up of self-test section 21 (`./mcp.mts` and its parts): the real
 * route handler of `POST /api/mcp` called with `new Request(…)`, minted agent
 * tokens (created the way the admin does, as a signed-in admin with a fresh
 * step-up), and the bookkeeping the sweeps at the end need (every response
 * status and `Cache-Control`, every tool response body, every token created).
 * A token is never printed.
 */
import type { CmsDatabase } from '@/db/cms';
import { withSession } from './email-access.mjs';

export type Check = (label: string, condition: boolean, detail?: string) => void;

export type McpSectionContext = {
  db: CmsDatabase;
  admin: { id: string; email: string };
  check: Check;
  section: (title: string) => void;
  cookieJar: Map<string, string>;
};

export const ENDPOINT = 'http://localhost/api/mcp';

export type Reply = {
  status: number;
  headers: Headers;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
};

export type SendOptions = {
  method?: 'POST' | 'GET' | 'DELETE';
  token?: string | null;
  ip?: string | null;
  /** A JSON-RPC message (serialised), or raw text. */
  body?: unknown;
  contentType?: string | null;
  accept?: string | null;
  headers?: Record<string, string>;
  url?: string;
};

export type ToolReply = {
  status: number;
  /** The tool ran and did not report an error. */
  ok: boolean;
  /** The tool's error text (`isError`), else ''. */
  message: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
  /** The JSON-RPC error when the call was refused before the tool (unknown tool, bad params). */
  rpcError: { code: number; message: string } | null;
  text: string;
};

export type Minted = {
  token: string;
  id: string;
  name: string;
  owner: string;
  /** The address its calls come from (its own failed-authentication budget). */
  ip: string;
};

const MODERN_VERSION = '2026-07-28';

export async function loadMcpKit(ctx: McpSectionContext) {
  const { db, admin, cookieJar } = ctx;
  const orm = await import('drizzle-orm');
  const schema = await import('@/db/cms-schema');
  const { cmsApiTokens } = await import('@/db/cms-api-token-schema');
  const { cmsRateLimits } = await import('@/db/cms-rate-limit-schema');
  const { CmsAuthError } = await import('@/lib/cms/auth');
  const apiTokens = await import('@/lib/cms/api-tokens');
  const { runWithCmsPrincipal } = await import('@/lib/cms/principal');
  const route = await import('@/app/api/mcp/route');
  const { MCP_TOOLS } = await import('@/lib/mcp/tools');

  /** Status and Cache-Control of every response the route gave (checked in the final sweep). */
  const responses: { status: number; cacheControl: string | null }[] = [];
  /** The body of every `tools/call` response (checked for secrets in the final sweep). */
  const toolBodies: string[] = [];
  /** Every plaintext token this section created (must appear in no response and no table). */
  const secrets: string[] = [];

  let ipCounter = 0;
  /** An address no other check shares, so one group's failures never limit another's. */
  const freshIp = () => {
    ipCounter += 1;
    return `10.77.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
  };
  /** Test-only: stands for the 15-minute windows passing between groups of checks. */
  const clearLimiter = async () => {
    await db.delete(cmsRateLimits);
  };

  /**
   * Test-only housekeeping: ends every active token of `ownerId`, so a long section never runs
   * into the limit of ten active tokens (which has its own check, with its own user).
   */
  const retireTokens = async (ownerId: string = admin.id) => {
    await db
      .update(cmsApiTokens)
      .set({ revokedAt: new Date() })
      .where(orm.and(orm.eq(cmsApiTokens.userId, ownerId), orm.isNull(cmsApiTokens.revokedAt)));
  };

  async function send(options: SendOptions = {}): Promise<Reply> {
    const method = options.method ?? 'POST';
    const headers = new Headers();
    if (options.contentType !== null) {
      headers.set('Content-Type', options.contentType ?? 'application/json');
    }
    if (options.accept !== null) headers.set('Accept', options.accept ?? 'application/json');
    if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
    if (options.ip) headers.set('X-Forwarded-For', options.ip);
    for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
    const init: RequestInit = { method, headers };
    if (method === 'POST') {
      init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }
    const response = await route[method](new Request(options.url ?? ENDPOINT, init));
    const text = await response.text();
    responses.push({
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
    });
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // an empty body (202, 405) is not JSON
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  let rpcId = 0;
  const message = (method: string, params?: Record<string, unknown>) => ({
    jsonrpc: '2.0',
    id: (rpcId += 1),
    method,
    ...(params ? { params } : {}),
  });

  /** One legacy-era JSON-RPC request. */
  const rpc = (
    agent: Pick<Minted, 'token' | 'ip'>,
    method: string,
    params?: Record<string, unknown>,
  ) => send({ token: agent.token, ip: agent.ip, body: message(method, params) });

  /** One modern-era (2026-07-28) request with the headers and `_meta` the revision requires. */
  const modern = (
    agent: Pick<Minted, 'token' | 'ip'>,
    method: string,
    params: Record<string, unknown> = {},
    overrides: { headers?: Record<string, string>; version?: string } = {},
  ) => {
    const version = overrides.version ?? MODERN_VERSION;
    const headers: Record<string, string> = {
      'MCP-Protocol-Version': version,
      'Mcp-Method': method,
      ...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
      ...overrides.headers,
    };
    return send({
      token: agent.token,
      ip: agent.ip,
      headers,
      body: message(method, {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      }),
    });
  };

  /** `tools/call` over the legacy era, the answer unpacked. */
  async function call(
    agent: Pick<Minted, 'token' | 'ip'>,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolReply> {
    const reply = await rpc(agent, 'tools/call', { name, arguments: args });
    toolBodies.push(reply.text);
    const result = reply.json?.result;
    if (!result) {
      return {
        status: reply.status,
        ok: false,
        message: '',
        data: null,
        rpcError: reply.json?.error ?? null,
        text: reply.text,
      };
    }
    const text: string = result.content?.[0]?.text ?? '';
    let data = result.structuredContent ?? null;
    if (data === null) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return {
      status: reply.status,
      ok: result.isError !== true,
      message: result.isError === true ? text : '',
      data,
      rpcError: null,
      text: reply.text,
    };
  }

  /** The names `tools/list` shows this token. */
  async function listedNames(agent: Pick<Minted, 'token' | 'ip'>): Promise<string[]> {
    const reply = await rpc(agent, 'tools/list');
    return ((reply.json?.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
  }

  /** Runs `work` as a signed-in admin (cookie session) with a fresh step-up, like the admin UI after "Bevestig je identiteit". */
  const asSteppedUp = (userId: string, work: () => Promise<void>) =>
    withSession({ db, cookieJar }, userId, { mfaVerified: true, reauthenticated: true }, work);
  /** The same without a recent step-up. */
  const asSignedIn = (userId: string, work: () => Promise<void>) =>
    withSession({ db, cookieJar }, userId, { mfaVerified: true }, work);

  /** Creates a token for `owner` through the real `createApiToken` (the admin UI's path). */
  async function mint(
    name: string,
    scopes: string[],
    options: { owner?: string; days?: number } = {},
  ): Promise<Minted> {
    const owner = options.owner ?? admin.id;
    let result: Awaited<ReturnType<typeof apiTokens.createApiToken>> | null = null;
    await asSteppedUp(owner, async () => {
      result = await apiTokens.createApiToken({ name, scopes, expiryDays: options.days ?? 90 });
    });
    const made = result as Awaited<ReturnType<typeof apiTokens.createApiToken>> | null;
    if (!made || !made.ok) {
      throw new Error(
        `mcp set-up, token ${name}: ${made && !made.ok ? made.message : 'no result'}`,
      );
    }
    secrets.push(made.data.token);
    return { token: made.data.token, id: made.data.item.id, name, owner, ip: freshIp() };
  }

  /** The refusal code of a guarded library call, `ok`, `invalid: <message>` or `other: …`. */
  async function outcome(run: () => Promise<unknown>): Promise<string> {
    try {
      const value = (await run()) as { ok?: boolean; message?: string } | undefined;
      return value && value.ok === false ? `invalid: ${value.message}` : 'ok';
    } catch (error) {
      if (error instanceof CmsAuthError) return error.code;
      return `other: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  return {
    ...ctx,
    orm,
    schema,
    cmsApiTokens,
    cmsRateLimits,
    CmsAuthError,
    apiTokens,
    runWithCmsPrincipal,
    MCP_TOOLS,
    responses,
    toolBodies,
    secrets,
    freshIp,
    clearLimiter,
    retireTokens,
    send,
    rpc,
    modern,
    call,
    listedNames,
    asSteppedUp,
    asSignedIn,
    mint,
    outcome,
  };
}

export type McpKit = Awaited<ReturnType<typeof loadMcpKit>>;
