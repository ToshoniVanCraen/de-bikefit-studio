/**
 * Self-test section 21, parts 1 to 4 (`./mcp.mts` runs them first): the HTTP
 * transport and the authentication of the real route handler, the limit on
 * failed authentication, the two protocol eras and what the scopes of a token
 * allow. Every call is `POST|GET|DELETE /api/mcp` with `new Request(…)`.
 */
import { UNKNOWN_TOOL_MESSAGE } from '@/lib/mcp/dispatch-core';
import type { McpKit } from './mcp-kit.mjs';

const BAD_TOKEN = `dbs_${'A'.repeat(43)}`;
const ping = (id = 1) => ({ jsonrpc: '2.0', id, method: 'ping' });

export async function transportChecks(kit: McpKit) {
  const { check, send, rpc, call, modern, freshIp, clearLimiter, mint, MCP_TOOLS, listedNames } =
    kit;

  // --- 1. transport and authentication -----------------------------------------------------------
  const transport = await mint('selftest-transport', []);
  const failIp = freshIp();
  const code = (reply: { json: { error?: { code?: number } } | null }) => reply.json?.error?.code;

  const noToken = await send({ ip: failIp, body: ping() });
  check(
    '21.1 no token: 401 with WWW-Authenticate: Bearer',
    noToken.status === 401 && noToken.headers.get('www-authenticate') === 'Bearer',
    `${noToken.status}`,
  );
  const malformed = await send({ ip: failIp, token: 'abc', body: ping() });
  const wrongScheme = await send({
    ip: failIp,
    headers: { Authorization: `Basic ${transport.token}` },
    body: ping(),
  });
  const unknown = await send({ ip: failIp, token: BAD_TOKEN, body: ping() });
  check(
    '21.1 malformed, wrong-scheme and unknown tokens: 401 each, with WWW-Authenticate',
    [malformed, wrongScheme, unknown].every(
      (reply) => reply.status === 401 && reply.headers.get('www-authenticate') === 'Bearer',
    ),
    [malformed, wrongScheme, unknown].map((reply) => reply.status).join(' '),
  );
  const inQuery = await send({
    ip: failIp,
    url: `http://localhost/api/mcp?token=${transport.token}&access_token=${transport.token}`,
    body: ping(),
  });
  const inCookie = await send({
    ip: failIp,
    headers: { Cookie: `token=${transport.token}; cms_session=${transport.token}` },
    body: ping(),
  });
  check(
    '21.1 a valid token in the query string or in a cookie is ignored (401)',
    inQuery.status === 401 && inCookie.status === 401,
    `${inQuery.status} ${inCookie.status}`,
  );
  const good = await rpc(transport, 'ping');
  check(
    '21.1 the same token as a bearer header works (200)',
    good.status === 200,
    `${good.status}`,
  );

  const foreign = await send({
    token: transport.token,
    ip: transport.ip,
    headers: { Origin: 'https://evil.example', 'X-Forwarded-Host': 'studio.test' },
    body: ping(),
  });
  const nullOrigin = await send({
    token: transport.token,
    ip: transport.ip,
    headers: { Origin: 'null', 'X-Forwarded-Host': 'studio.test' },
    body: ping(),
  });
  const sameOrigin = await send({
    token: transport.token,
    ip: transport.ip,
    headers: { Origin: 'https://studio.test', 'X-Forwarded-Host': 'studio.test' },
    body: ping(),
  });
  check(
    '21.1 a foreign Origin (and "null") is refused with 403, even with a valid token; the own origin passes',
    foreign.status === 403 && nullOrigin.status === 403 && sameOrigin.status === 200,
    `${foreign.status} ${nullOrigin.status} ${sameOrigin.status}`,
  );
  const wrongType = await send({
    token: transport.token,
    ip: transport.ip,
    contentType: 'text/plain',
    body: ping(),
  });
  const wrongAccept = await send({
    token: transport.token,
    ip: transport.ip,
    accept: 'text/html',
    body: ping(),
  });
  check(
    '21.1 a wrong content type is 415, an Accept without JSON is 406',
    wrongType.status === 415 && wrongAccept.status === 406,
    `${wrongType.status} ${wrongAccept.status}`,
  );
  const declared = await send({
    token: transport.token,
    ip: transport.ip,
    headers: { 'Content-Length': String(5 * 1024 * 1024) },
    body: ping(),
  });
  const oversized = await send({
    token: transport.token,
    ip: transport.ip,
    body: `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'x'.repeat(4 * 1024 * 1024)}"}}`,
  });
  check(
    '21.1 a body over 4 MB is 413, announced by Content-Length or only found while reading',
    declared.status === 413 && oversized.status === 413,
    `${declared.status} ${oversized.status}`,
  );
  const get = await send({ method: 'GET' });
  const del = await send({ method: 'DELETE' });
  check(
    '21.1 GET and DELETE are 405 (Allow: POST): no SSE stream, no session to end',
    get.status === 405 && del.status === 405 && get.headers.get('allow') === 'POST',
    `${get.status} ${del.status}`,
  );
  const notJson = await send({ token: transport.token, ip: transport.ip, body: '{not json' });
  const batch = await send({ token: transport.token, ip: transport.ip, body: [ping(1), ping(2)] });
  check(
    '21.1 invalid JSON is 400 (-32700), a batch is 400 (-32600)',
    notJson.status === 400 &&
      code(notJson) === -32700 &&
      batch.status === 400 &&
      code(batch) === -32600,
    `${notJson.status} ${batch.status}`,
  );
  await clearLimiter();

  // --- 2. failed-authentication limit ------------------------------------------------------------
  const limited = await mint('selftest-limit', []);
  const limitIp = freshIp();
  const firstTen: number[] = [];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    firstTen.push((await send({ ip: limitIp, token: BAD_TOKEN, body: ping() })).status);
  }
  const eleventh = await send({ ip: limitIp, token: BAD_TOKEN, body: ping() });
  const retryAfter = Number(eleventh.headers.get('retry-after'));
  check(
    '21.2 ten failures from one address are 401, the eleventh is 429 with Retry-After',
    firstTen.every((status) => status === 401) &&
      eleventh.status === 429 &&
      Number.isInteger(retryAfter) &&
      retryAfter > 0,
    `${firstTen.join(',')} then ${eleventh.status}, Retry-After ${eleventh.headers.get('retry-after')}`,
  );
  const validFromLimited = await send({ ip: limitIp, token: limited.token, body: ping() });
  const validElsewhere = await send({ ip: freshIp(), token: limited.token, body: ping() });
  check(
    '21.2 intended: a VALID token from the limited address is refused too (429), the same token from another address works',
    validFromLimited.status === 429 && validElsewhere.status === 200,
    `${validFromLimited.status} ${validElsewhere.status}`,
  );
  await clearLimiter();

  const spared = freshIp();
  const valid: number[] = [];
  for (let n = 0; n < 12; n += 1) {
    valid.push((await send({ ip: spared, token: limited.token, body: ping() })).status);
  }
  const failures: number[] = [];
  for (let n = 0; n < 10; n += 1) {
    failures.push((await send({ ip: spared, token: BAD_TOKEN, body: ping() })).status);
  }
  const eleventhFailure = await send({ ip: spared, token: BAD_TOKEN, body: ping() });
  check(
    '21.2 successful calls do not use the failure budget: after 12 valid calls, ten failures are 401 and only the eleventh is 429',
    valid.every((status) => status === 200) &&
      failures.every((status) => status === 401) &&
      eleventhFailure.status === 429,
    `${valid.length} valid, ${failures.join(',')}, then ${eleventhFailure.status}`,
  );
  await clearLimiter();

  // --- 3. the two protocol eras ----------------------------------------------------------------------
  const era = await mint('selftest-eras', []);
  const versions: string[] = [];
  for (const requested of ['2025-11-25', '2025-06-18', '1999-01-01']) {
    const reply = await rpc(era, 'initialize', {
      protocolVersion: requested,
      capabilities: {},
      clientInfo: { name: 'selftest', version: '0' },
    });
    versions.push(reply.json?.result?.protocolVersion);
  }
  check(
    '21.3 initialize: each handshake version is answered as asked, an unknown one with the newest (2025-11-25)',
    versions.join(' ') === '2025-11-25 2025-06-18 2025-11-25',
    versions.join(' '),
  );
  const initialised = await rpc(era, 'initialize', { protocolVersion: '2025-11-25' });
  check(
    '21.3 initialize names the server, offers tools only and gives instructions',
    initialised.json?.result?.serverInfo?.name === 'de-bikefit-studio-admin' &&
      initialised.json?.result?.capabilities?.tools !== undefined &&
      Object.keys(initialised.json.result.capabilities).join() === 'tools' &&
      typeof initialised.json.result.instructions === 'string',
  );
  const notified = await send({
    token: era.token,
    ip: era.ip,
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  check(
    '21.3 notifications/initialized: 202 with an empty body',
    notified.status === 202 && notified.text === '',
    `${notified.status}`,
  );
  const pinged = await rpc(era, 'ping');
  const listed = await rpc(era, 'tools/list');
  const tools = (listed.json?.result?.tools ?? []) as { name: string; inputSchema?: unknown }[];
  check(
    '21.3 legacy ping, tools/list and tools/call work (a JSON Schema per tool, no resultType)',
    pinged.status === 200 &&
      JSON.stringify(pinged.json?.result) === '{}' &&
      tools.length > 0 &&
      tools.every((tool) => typeof tool.inputSchema === 'object') &&
      listed.json?.result?.resultType === undefined &&
      (await call(era, 'pages_list')).ok,
    `${tools.length} tools`,
  );
  const oldHeader = await send({
    token: era.token,
    ip: era.ip,
    headers: { 'MCP-Protocol-Version': '1999-01-01' },
    body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
  });
  check(
    '21.3 a legacy request with an unknown protocol version header is 400 (-32022) with the supported list',
    oldHeader.status === 400 &&
      code(oldHeader) === -32022 &&
      oldHeader.json?.error?.data?.supported?.length === 3,
    `${oldHeader.status}`,
  );

  const discover = await modern(era, 'server/discover');
  const modernList = await modern(era, 'tools/list');
  const modernCall = await modern(era, 'tools/call', { name: 'pages_list', arguments: {} });
  check(
    '21.3 modern era: server/discover, tools/list and tools/call (Mcp-Method, Mcp-Name, _meta) answer 200 with resultType "complete"',
    [discover, modernList, modernCall].every(
      (reply) => reply.status === 200 && reply.json?.result?.resultType === 'complete',
    ) &&
      discover.json.result.supportedVersions.length === 3 &&
      discover.json.result.capabilities?.tools !== undefined &&
      modernList.json.result.tools.length === tools.length &&
      modernCall.json.result.isError !== true,
    [discover, modernList, modernCall].map((reply) => reply.status).join(' '),
  );
  const wrongMethod = await modern(
    era,
    'server/discover',
    {},
    { headers: { 'Mcp-Method': 'tools/list' } },
  );
  const wrongName = await modern(
    era,
    'tools/call',
    { name: 'pages_list', arguments: {} },
    { headers: { 'Mcp-Name': 'page_get' } },
  );
  const wrongVersionHeader = await modern(
    era,
    'tools/list',
    {},
    { headers: { 'MCP-Protocol-Version': '2025-11-25' } },
  );
  check(
    '21.3 modern era: a header that differs from the body (Mcp-Method, Mcp-Name, protocol version) is 400 (-32020)',
    [wrongMethod, wrongName, wrongVersionHeader].every(
      (reply) => reply.status === 400 && code(reply) === -32020,
    ),
    [wrongMethod, wrongName, wrongVersionHeader].map((reply) => reply.status).join(' '),
  );
  const unknownVersion = await modern(era, 'tools/list', {}, { version: '2099-01-01' });
  check(
    '21.3 modern era: an unknown protocol version is 400 (-32022) listing every supported version',
    unknownVersion.status === 400 &&
      code(unknownVersion) === -32022 &&
      JSON.stringify(unknownVersion.json?.error?.data?.supported) ===
        JSON.stringify(['2026-07-28', '2025-11-25', '2025-06-18']),
    `${unknownVersion.status}`,
  );
  const unknownMethod = await modern(era, 'resources/list');
  check(
    '21.3 modern era: an unknown method is 404 (-32601)',
    unknownMethod.status === 404 && code(unknownMethod) === -32601,
    `${unknownMethod.status}`,
  );
  await clearLimiter();

  // --- 4. scopes ------------------------------------------------------------------------------------------
  const bare = await mint('selftest-geen-scope', []);
  const drafter = await mint('selftest-concepten', ['content']);
  const openNames = MCP_TOOLS.filter((tool) => tool.scope === null).map((tool) => tool.name);
  const bareNames = await listedNames(bare);
  check(
    '21.4 a token with no scope lists exactly the scope-free (read) tools',
    bareNames.length === openNames.length && openNames.every((name) => bareNames.includes(name)),
    `${bareNames.length} of ${MCP_TOOLS.length}`,
  );
  const bareRead = await call(bare, 'pages_list');
  const refusedWrite = await call(bare, 'page_create', { title: 'Nee', slug: 'nee' });
  const ghost = await call(bare, 'no_such_tool');
  check(
    '21.4 it can read pages; a write tool gets the very same error as a tool that does not exist',
    bareRead.ok &&
      refusedWrite.rpcError?.code === -32602 &&
      refusedWrite.rpcError.message === UNKNOWN_TOOL_MESSAGE &&
      ghost.rpcError?.code === refusedWrite.rpcError.code &&
      ghost.rpcError.message === refusedWrite.rpcError.message,
    refusedWrite.rpcError?.message ?? refusedWrite.message,
  );

  const draftNames = await listedNames(drafter);
  check(
    '21.4 a token with "content" lists the content tools but not page_publish, settings, offer, bookings or insight tools',
    draftNames.includes('page_create') &&
      draftNames.includes('block_add') &&
      draftNames.includes('media_upload') &&
      !draftNames.includes('page_publish') &&
      !draftNames.includes('setting_update') &&
      !draftNames.includes('offering_save') &&
      !draftNames.includes('bookings_list') &&
      !draftNames.includes('audit_list'),
    `${draftNames.length} tools`,
  );
  const draft = await call(drafter, 'page_create', {
    title: 'Scope-test',
    slug: 'selftest-mcp-scope',
  });
  const draftId = draft.data?.page?.id as string;
  const block = await call(drafter, 'block_add', { pageId: draftId, type: 'hero' });
  const noPublish = await call(drafter, 'page_publish', { pageId: draftId });
  const noConfirm = await call(drafter, 'page_delete', { pageId: draftId });
  const removed = await call(drafter, 'page_delete', { pageId: draftId, confirm: true });
  check(
    '21.4 with "content" a draft page and block are made; page_publish is refused like an unknown tool; page_delete needs confirm',
    draft.ok &&
      draft.data.page.status === 'draft' &&
      block.ok &&
      noPublish.rpcError?.message === UNKNOWN_TOOL_MESSAGE &&
      !noConfirm.ok &&
      noConfirm.message.startsWith('Invalid input') &&
      removed.ok,
    `${draft.message || noConfirm.message}`,
  );
  await clearLimiter();
}
