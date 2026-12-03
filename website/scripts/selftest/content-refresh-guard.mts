/**
 * Self-test section 22, parts 11 and 12 (`./content-refresh.mts`), on the
 * self-test's own database and request stubs:
 *
 * 11. the guarded entry points refuse here. This environment is no Vercel
 *     Preview on branch `staging` and has no source URL, so `refreshGuard()`
 *     refuses and `previewContentRefresh`, `applyContentRefresh` and
 *     `restoreLastContentBackup` return the one fixed Dutch sentence. The guard
 *     runs FIRST: with no session at all they still answer with that sentence
 *     (not `unauthenticated`), and neither database is touched. The pure
 *     decision is covered case by case (`decideRefresh`).
 * 12. an agent token can never apply or restore: inside `runWithCmsPrincipal`
 *     with the principal `resolveApiToken` gives, the entry points are refused,
 *     `requirePermission('content.refresh', { recentReauthentication: true })`
 *     throws `reauth_required`, and no MCP tool or module has to do with it.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { REFRESH_REFUSALS } from '@/lib/content-refresh/types';
import { withSession } from './email-access.mjs';
import { loadMcpKit, type McpSectionContext } from './mcp-kit.mjs';

const ALL_SCOPES = ['content', 'publish', 'settings', 'offer', 'bookings', 'insight'];
const FIXED = 'Verversen vanuit productie kan alleen op staging.';

export async function guardChecks(ctx: McpSectionContext): Promise<void> {
  const { check, db, admin, cookieJar } = ctx;
  const { decideRefresh, refreshGuard, REFRESH_REFUSAL_MESSAGE } =
    await import('@/lib/content-refresh/guard');
  const repo = await import('@/lib/content-refresh/repo');
  const { requirePermission } = await import('@/lib/cms/auth');

  // --- 11. the pure decision, case by case
  const ok = {
    vercelEnv: 'preview',
    gitRef: 'staging',
    sourceUrl: 'postgres://u:p@ep-prod-1.eu-central-1.aws.neon.tech/db',
    targetUrl: 'postgres://u:p@ep-stg-1-pooler.eu-central-1.aws.neon.tech/db',
    expectHost: 'ep-stg-1-pooler.eu-central-1.aws.neon.tech',
  };
  const reason = (patch: Partial<typeof ok>): string => {
    const d = decideRefresh({ ...ok, ...patch });
    return d.ok ? 'ok' : d.reason;
  };
  const cases: [string, string, string][] = [
    ['all conditions met', 'ok', reason({})],
    ['production', 'not_preview', reason({ vercelEnv: 'production' })],
    ['no VERCEL_ENV', 'not_preview', reason({ vercelEnv: undefined })],
    ['a generic preview (another branch)', 'not_staging_branch', reason({ gitRef: 'feat/x' })],
    ['no source URL', 'source_missing', reason({ sourceUrl: undefined })],
    ['no target URL', 'target_missing', reason({ targetUrl: undefined })],
    ['the same host twice', 'same_host', reason({ sourceUrl: ok.targetUrl })],
    [
      'the pooled twin of the source endpoint',
      'same_host',
      reason({
        sourceUrl: 'postgres://u:p@ep-stg-1.eu-central-1.aws.neon.tech/db',
        targetUrl: 'postgres://u:p@ep-stg-1-pooler.eu-central-1.aws.neon.tech/db',
      }),
    ],
    [
      'a wrong expected host',
      'unexpected_target_host',
      reason({ expectHost: 'ep-other.neon.tech' }),
    ],
    ['no expected host', 'unexpected_target_host', reason({ expectHost: undefined })],
  ];
  const wrong = cases
    .filter(([, want, got]) => want !== got)
    .map(([name, want, got]) => `${name}: ${got} (want ${want})`);
  check(
    `22.11 decideRefresh: ${cases.length} cases (${cases.map(([n]) => n).join('; ')})`,
    wrong.length === 0 && REFRESH_REFUSALS.length === 6,
    wrong.join('; '),
  );

  // --- 11. the guard here, and the three entry points
  const here = refreshGuard();
  check(
    '22.11 in the self-test environment (no VERCEL_ENV, no source URL, no DATABASE_URL) refreshGuard() refuses',
    !here.ok && (REFRESH_REFUSALS as readonly string[]).includes(here.reason),
    here.ok ? 'ok!' : here.reason,
  );
  const counters = async () => {
    const r = (await db.execute(sql`
      SELECT (SELECT count(*) FROM cms_content_refresh_backups)::int AS backups,
             (SELECT count(*) FROM cms_content_refresh_lock)::int AS locks,
             (SELECT count(*) FROM cms_audit_log)::int AS audit,
             (SELECT count(*) FROM cms_pages)::int AS pages`)) as unknown as {
      rows: Record<string, number>[];
    };
    return JSON.stringify(r.rows[0]);
  };
  const before = await counters();
  const answers = async () => [
    await repo.previewContentRefresh(),
    await repo.applyContentRefresh({ linkNewServices: true }),
    await repo.restoreLastContentBackup(),
  ];
  const fixed = (results: Awaited<ReturnType<typeof answers>>) =>
    results.every((r) => !r.ok && r.message === FIXED) && REFRESH_REFUSAL_MESSAGE === FIXED;

  cookieJar.delete('cms_session');
  const noSession = await answers().catch((error: unknown) =>
    error instanceof Error ? error.message : 'threw',
  );
  check(
    '22.11 with NO session at all the three entry points answer with the fixed sentence (the guard runs before the permission lookup), not `unauthenticated`',
    typeof noSession !== 'string' && fixed(noSession),
    typeof noSession === 'string' ? noSession : JSON.stringify(noSession[0]),
  );
  let signedIn: Awaited<ReturnType<typeof answers>> | null = null;
  let availability: unknown = null;
  await withSession(
    { db, cookieJar },
    admin.id,
    { mfaVerified: true, reauthenticated: true },
    async () => {
      signedIn = await answers();
      availability = await repo.getRefreshAvailability();
    },
  );
  check(
    '22.11 an admin with a fresh step-up gets the same sentence, and the page helper says why (reason code, for admins only)',
    signedIn !== null &&
      fixed(signedIn) &&
      (availability as { available?: boolean; reason?: string }).available === false &&
      (REFRESH_REFUSALS as readonly string[]).includes((availability as { reason: string }).reason),
    JSON.stringify(availability),
  );
  check(
    '22.11 neither database was touched: no backup, no lock row, no audit row, no page changed on the self-test database',
    (await counters()) === before,
    before,
  );

  // --- 12. an agent token
  const kit = await loadMcpKit(ctx);
  const agent = await kit.mint('selftest-onderhoud', ALL_SCOPES);
  const principal = await kit.apiTokens.resolveApiToken(db, agent.token);
  const asAgent = <T,>(run: () => Promise<T>) => kit.runWithCmsPrincipal(principal!, run);
  const underToken = principal ? await asAgent(answers) : null;
  check(
    '22.12 inside runWithCmsPrincipal with a token that has every scope, preview, apply and restore are refused (here by the environment guard)',
    underToken !== null && fixed(underToken),
    JSON.stringify(underToken?.[1]),
  );
  const stepUp = { recentReauthentication: true } as const;
  const asToken = await kit.outcome(() =>
    asAgent(() => requirePermission('content.refresh', stepUp)),
  );
  let withoutStepUp = '';
  let withStepUp = '';
  await withSession({ db, cookieJar }, admin.id, { mfaVerified: true }, async () => {
    withoutStepUp = await kit.outcome(() => requirePermission('content.refresh', stepUp));
  });
  await withSession(
    { db, cookieJar },
    admin.id,
    { mfaVerified: true, reauthenticated: true },
    async () => {
      withStepUp = await kit.outcome(() => requirePermission('content.refresh', stepUp));
    },
  );
  check(
    "22.12 library level: requirePermission('content.refresh', { recentReauthentication: true }) throws reauth_required under the token's principal and for an admin without a step-up; the same admin with one passes (so only a human with a fresh step-up can apply or restore)",
    asToken === 'reauth_required' && withoutStepUp === 'reauth_required' && withStepUp === 'ok',
    `token: ${asToken}; admin without step-up: ${withoutStepUp}; with: ${withStepUp}`,
  );

  const names = kit.MCP_TOOLS.map((tool) => tool.name);
  const related = names.filter(
    (name) =>
      /refresh|backup|onderhoud|content_restore|staging/i.test(name) ||
      (/restore/i.test(name) && name !== 'media_restore'),
  );
  const listed = await kit.listedNames(agent);
  const guesses = [
    'content_refresh',
    'refresh_content',
    'staging_refresh',
    'content_restore',
    'restore_content_backup',
    'onderhoud',
  ];
  const called = await Promise.all(guesses.map((name) => kit.call(agent, name)));
  check(
    '22.12 no MCP tool is about refreshing, backing up or restoring content (`media_restore`, the soft-deleted media, is the only name with "restore"); the token\'s tools/list shows none; guessed names are unknown tools',
    related.length === 0 &&
      listed.length === names.length &&
      listed.every((name) => !related.includes(name)) &&
      called.every((reply) => !reply.ok),
    related.join(', ') || `${names.length} tools`,
  );
  const offenders: string[] = [];
  const mcpDirs = [
    join(process.cwd(), 'src', 'lib', 'mcp'),
    join(process.cwd(), 'src', 'lib', 'mcp', 'tools'),
    join(process.cwd(), 'src', 'app', 'api', 'mcp'),
  ];
  for (const dir of mcpDirs) {
    for (const file of (await readdir(dir)).filter((f) => /\.(ts|tsx)$/.test(f))) {
      if ((await readFile(join(dir, file), 'utf8')).includes('content-refresh'))
        offenders.push(file);
    }
  }
  check(
    '22.12 static: no module of the MCP route or its tools imports or mentions content-refresh',
    offenders.length === 0,
    offenders.join(', '),
  );
  await kit.retireTokens();
}
