/**
 * Self-test section 21: MCP access to the admin ("Agent-toegang", `POST
 * /api/mcp`) on the throwaway PGlite of `cms-selftest.mts`, after the staging
 * gate section. The REAL route handler is called with `new Request(…)`; tokens
 * are made through the real `createApiToken` as a signed-in admin with a fresh
 * step-up, the way the admin UI does. No token is ever printed.
 *
 *  0. creating a token needs the step-up (`reauth_required`), checks its input,
 *     and lists no secret;
 *  1. transport and authentication (`./mcp-transport.mts`): 401, query string
 *     and cookie ignored, Origin, content type, size, GET and DELETE;
 *  2. the limit on failed authentication, per address;
 *  3. both protocol eras (2025-11-25 and 2025-06-18 `initialize`; 2026-07-28
 *     stateless), version and header checks;
 *  4. scopes: what a token without scope, with "content", and with "publish" sees;
 *  5. the webmaster flow through tools only, verified on the public reader
 *     (`./mcp-flow.mts`);
 *  6. audit entries: owner as actor, `via: mcp`, token, suffix (`./mcp-flow.mts`);
 *  7. what a token can never do, at the library level, plus static checks
 *     (`./mcp-never.mts`);
 *  8. token lifecycle: revoked, expired, deactivated, demoted, password reset,
 *     `last_used_at`, ten active tokens, no plaintext (`./mcp-never.mts`);
 *  9. settings safety, and 10. a sample of every other area (`./mcp-areas.mts`);
 * 11. secret hygiene over every tool response, and `Cache-Control: no-store`
 *     over every response;
 * 12. the two library holes found while building it: `createPage` and a
 *     translation group already taken, `reorderBlocks` with a duplicate id.
 *
 * Everything it creates is removed again (pages, media, users, providers,
 * locations, tokens) and the settings and menus are put back.
 *
 * Imported lazily by `cms-selftest.mts` after its request-context stubs.
 */
import { inArray } from 'drizzle-orm';
import { leakedFragments } from '../lib/mcp-selftest-checks.mjs';
import { areaChecks, type Fixtures } from './mcp-areas.mjs';
import { flowChecks } from './mcp-flow.mjs';
import { loadMcpKit, type McpKit, type McpSectionContext } from './mcp-kit.mjs';
import { lifecycleChecks, neverChecks } from './mcp-never.mjs';
import { transportChecks } from './mcp-transport.mjs';

const EMAILS = {
  lifecycle: 'mcp-lifecycle@selftest.local',
  capped: 'mcp-capped@selftest.local',
  provider: 'mcp-provider@selftest.local',
};

export async function mcpSection(ctx: McpSectionContext) {
  const { db, check, section } = ctx;
  section('21. MCP access to the admin: agent tokens and POST /api/mcp');
  const started = Date.now();
  const kit = await loadMcpKit(ctx);
  const { schema } = kit;

  // What the checks touch outside their own rows, put back at the end.
  const settingsBefore = await db.select().from(schema.cmsSiteSettings);
  const navigationBefore = await db.select().from(schema.cmsNavigation);

  const [lifecycle, capped, provider] = await db
    .insert(schema.cmsUsers)
    .values(
      (['lifecycle', 'capped', 'provider'] as const).map((who) => ({
        email: EMAILS[who],
        name: `MCP ${who}`,
        role: who === 'provider' ? ('provider' as const) : ('admin' as const),
        passwordHash: 'no-login',
      })),
    )
    .returning();
  const fixtures: Fixtures = { lifecycle, capped, provider };
  const cleanups: Array<() => Promise<void>> = [];
  const laps: string[] = [];
  let lapAt = Date.now();
  const lap = (name: string) => {
    laps.push(`${name} ${((Date.now() - lapAt) / 1000).toFixed(1)}`);
    lapAt = Date.now();
  };
  let mediaIds: string[] = [];

  try {
    await stepUpChecks(kit);
    lap('0');
    await transportChecks(kit);
    lap('1-4');
    await kit.retireTokens();
    const flow = await flowChecks(kit);
    mediaIds = flow.mediaIds;
    await kit.clearLimiter();
    lap('5-6');
    await kit.retireTokens();
    const areas = await areaChecks(kit, fixtures, flow);
    cleanups.push(...areas.cleanup);
    lap('9-10');
    await kit.retireTokens();
    await neverChecks(kit, fixtures);
    lap('7');
    await lifecycleChecks(kit, fixtures);
    lap('8');
    await kit.clearLimiter();
    await libraryHoleChecks(kit);
    lap('12');
    sweeps(kit);
  } finally {
    for (const undo of cleanups.reverse()) await undo().catch(() => undefined);
    if (mediaIds.length) {
      await db.delete(schema.cmsMedia).where(inArray(schema.cmsMedia.id, mediaIds));
    }
    await db
      .delete(schema.cmsUsers)
      .where(inArray(schema.cmsUsers.id, [lifecycle.id, capped.id, provider.id]));
    await db.delete(schema.cmsSiteSettings);
    if (settingsBefore.length) await db.insert(schema.cmsSiteSettings).values(settingsBefore);
    await db.delete(schema.cmsNavigation);
    if (navigationBefore.length) await db.insert(schema.cmsNavigation).values(navigationBefore);
    await kit.clearLimiter();
    kit.cookieJar.delete('cms_session');
  }

  const left = await db
    .select({ id: schema.cmsUsers.id })
    .from(schema.cmsUsers)
    .where(inArray(schema.cmsUsers.email, Object.values(EMAILS)));
  const seconds = (Date.now() - started) / 1000;
  check(
    '21.13 tidy: the fixture users (and with them their tokens and provider) are removed again',
    left.length === 0,
  );
  check(
    `21.13 the section ran in ${seconds.toFixed(1)} s (budget: under 20 s)`,
    seconds < 20,
    `parts, seconds: ${laps.join(', ')}`,
  );
}

/** Part 0: creating a token is a sensitive change. */
async function stepUpChecks(kit: McpKit) {
  const { check, db, admin, cmsApiTokens, apiTokens, asSignedIn, asSteppedUp, outcome } = kit;
  const count = async () => (await db.select().from(cmsApiTokens)).length;
  const before = await count();
  let without = '';
  await asSignedIn(admin.id, async () => {
    without = await outcome(() =>
      apiTokens.createApiToken({ name: 'zonder step-up', scopes: ['content'], expiryDays: 30 }),
    );
  });
  check(
    '21.0 createApiToken without a recent step-up is refused (reauth_required) and stores nothing',
    without === 'reauth_required' && (await count()) === before,
    without,
  );
  const refused: string[] = [];
  let listing = '';
  await asSteppedUp(admin.id, async () => {
    refused.push(
      await outcome(() => apiTokens.createApiToken({ name: 'x', scopes: [], expiryDays: 30 })),
      await outcome(() =>
        apiTokens.createApiToken({ name: 'tokenmaker', scopes: ['root'], expiryDays: 30 }),
      ),
      await outcome(() =>
        apiTokens.createApiToken({ name: 'tokenmaker', scopes: [], expiryDays: 7 as never }),
      ),
    );
  });
  await kit.mint('selftest-lijst', ['content']);
  await asSteppedUp(admin.id, async () => {
    listing = JSON.stringify(await apiTokens.listOwnApiTokens());
  });
  check(
    '21.0 with the step-up: a too short name, an unknown scope and an odd lifetime are refused; the browser list shows no hash and no token',
    refused.every((result) => result.startsWith('invalid: ')) &&
      (await count()) === before + 1 &&
      !listing.includes('tokenHash') &&
      !listing.includes('dbs_') &&
      listing.includes('"hint"'),
    refused.join(' | '),
  );
}

/** Part 12: the two holes in `repo.ts`, called as the admin's browser session would. */
async function libraryHoleChecks(kit: McpKit) {
  const { check, db, admin, schema, asSteppedUp, orm } = kit;
  const { eq, asc } = orm;
  const repo = await import('@/lib/cms/repo');
  const { updatePageMeta } = await import('@/lib/cms/repo-admin');
  const seo = {
    metaTitle: null,
    metaDescription: null,
    canonicalOverride: null,
    ogTitle: null,
    ogDescription: null,
    ogImageMediaId: null,
    noIndex: false,
    structuredDataType: null,
    structuredDataOverrides: null,
  };
  const results: Record<string, string> = {};
  let groupMessageA = '';
  let groupMessageB = '';
  let duplicateOrder = '';
  let afterValid = '';
  await asSteppedUp(admin.id, async () => {
    const a = await repo.createPage({ slug: 'selftest-gat-a', title: 'Gat A' });
    const c = await repo.createPage({ slug: 'selftest-gat-c', title: 'Gat C' });
    if (!a.ok || !c.ok) throw new Error('library holes: set-up failed');

    // createPage and a translation group that is taken (a unique index per locale).
    const clash = await repo.createPage({
      slug: 'selftest-gat-b',
      title: 'Gat B',
      translationGroup: 'selftest-gat-a',
    });
    groupMessageA = clash.ok ? '' : clash.message;
    // The message the admin's own page-settings form gives for the same clash.
    const reference = await updatePageMeta(c.data.id, {
      slug: 'selftest-gat-c',
      title: 'Gat C',
      kind: 'default',
      translationGroup: 'selftest-gat-a',
      ...seo,
    });
    groupMessageB = reference.ok ? '' : reference.message;
    const created = await db
      .select({ id: schema.cmsPages.id })
      .from(schema.cmsPages)
      .where(eq(schema.cmsPages.slug, 'selftest-gat-b'));
    results.noRow = String(created.length);

    // reorderBlocks with a duplicate id (`[x, x]` for blocks {x, y}).
    const x = await repo.addBlock(a.data.id, 'hero');
    const y = await repo.addBlock(a.data.id, 'faq');
    if (!x.ok || !y.ok) throw new Error('library holes: blocks set-up failed');
    const order = async () =>
      (
        await db
          .select({ id: schema.cmsBlocks.id })
          .from(schema.cmsBlocks)
          .where(eq(schema.cmsBlocks.pageId, a.data.id))
          .orderBy(asc(schema.cmsBlocks.sortOrder))
      )
        .map((row) => (row.id === x.data.id ? 'x' : 'y'))
        .join('');
    const twice = await repo.reorderBlocks(a.data.id, [x.data.id, x.data.id]);
    const twiceY = await repo.reorderBlocks(a.data.id, [y.data.id, y.data.id]);
    duplicateOrder = `${twice.ok ? 'ok' : twice.message} | ${twiceY.ok ? 'ok' : twiceY.message} | ${await order()}`;
    const valid = await repo.reorderBlocks(a.data.id, [y.data.id, x.data.id]);
    afterValid = `${valid.ok} ${await order()}`;

    await repo.deletePage(a.data.id);
    await repo.deletePage(c.data.id);
  });
  check(
    '21.12 createPage with a translation group that is taken: the same Dutch message as the page-settings form, no database error, no page made',
    groupMessageA !== '' &&
      groupMessageA === groupMessageB &&
      groupMessageA.startsWith('De vertaalgroep') &&
      results.noRow === '0',
    groupMessageA,
  );
  const wrongList = 'De nieuwe volgorde bevat niet alle blokken van deze pagina.';
  check(
    '21.12 reorderBlocks refuses a list with a duplicate id (the message of a wrong list) and keeps the order; a valid list still works',
    duplicateOrder === `${wrongList} | ${wrongList} | xy` && afterValid === 'true yx',
    `${duplicateOrder} / ${afterValid}`,
  );
}

/** Parts 1 and 11: every response said no-store; no tool response held a secret. */
function sweeps(kit: McpKit) {
  const { check, responses, toolBodies, secrets } = kit;
  const stored = responses.filter((entry) => entry.cacheControl !== 'no-store');
  check(
    `21.1 every response of the section (${responses.length}, all statuses) carries Cache-Control: no-store`,
    responses.length > 100 && stored.length === 0,
    stored.map((entry) => entry.status).join(','),
  );
  const leaks = toolBodies
    .map((body) => leakedFragments(body, secrets))
    .filter((found) => found.length > 0);
  check(
    `21.11 secret hygiene: none of ${toolBodies.length} tools/call bodies holds a token, passwordHash, password_hash, tokenHash, token_hash, cancelTokenHash, refreshToken, accessToken or "secret"`,
    toolBodies.length > 60 && leaks.length === 0,
    leaks.flat().join(', '),
  );
}
