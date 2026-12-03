/**
 * Self-test section 21, parts 7 and 8 (`./mcp.mts`): what an agent token can
 * never do, and the life of a token.
 *
 *  7. Each human-only library function is run inside `runWithCmsPrincipal` with
 *     the principal `resolveApiToken()` gives for a token with EVERY scope (no
 *     tool exists for them, so this is the only way a token could reach them);
 *     none changes anything. A static check shows the tool modules cannot
 *     import them either, and no tool is named after them.
 *  8. Revoked, expired, deactivated, demoted and password-reset owners end
 *     their tokens; `last_used_at` moves; at most ten tokens are active; the
 *     table holds no plaintext.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deniedToolNames, forbiddenToolImports } from '../lib/mcp-selftest-checks.mjs';
import type { Fixtures } from './mcp-areas.mjs';
import type { McpKit } from './mcp-kit.mjs';

const ALL_SCOPES = ['content', 'publish', 'settings', 'offer', 'bookings', 'insight'];

export async function neverChecks(kit: McpKit, fixtures: Fixtures) {
  const { check, db, admin, schema, apiTokens, runWithCmsPrincipal, mint, outcome, MCP_TOOLS } =
    kit;
  const { eq } = kit.orm;
  const users = await import('@/lib/cms/users');
  const auth = await import('@/lib/cms/auth');
  const emailRepo = await import('@/lib/email/repo');
  const mfaManage = await import('@/lib/cms/mfa/manage');

  // --- 7. what a token can never do ----------------------------------------------------------------------
  const agent = await mint('selftest-alle-rechten', ALL_SCOPES);
  const principal = await apiTokens.resolveApiToken(db, agent.token);
  check(
    '21.7 resolveApiToken gives the owner as principal: MFA-verified, never recently re-authenticated',
    principal !== null &&
      principal.session.user.id === admin.id &&
      principal.session.user.mfaVerified === true &&
      principal.session.user.reauthenticatedAt === null,
  );
  const asAgent = <T,>(run: () => Promise<T>) => runWithCmsPrincipal(principal!, run);
  const target = fixtures.capped;
  const userRow = async () =>
    (await db.select().from(schema.cmsUsers).where(eq(schema.cmsUsers.id, target.id)))[0];
  const targetBefore = await userRow();
  const auditIds = async () =>
    new Set(
      (await db.select({ id: schema.cmsAuditLog.id }).from(schema.cmsAuditLog)).map((r) => r.id),
    );
  const auditBefore = await auditIds();

  const results: Record<string, [string, string]> = {
    createUser: [
      'reauth_required',
      await outcome(() =>
        asAgent(() =>
          users.createUser({ email: 'nieuw@selftest.local', name: 'Nieuw', role: 'editor' }),
        ),
      ),
    ],
    setUserRole: [
      'reauth_required',
      await outcome(() => asAgent(() => users.setUserRole(target.id, 'editor'))),
    ],
    setUserActive: [
      'reauth_required',
      await outcome(() => asAgent(() => users.setUserActive(target.id, false))),
    ],
    resetUserPassword: [
      'reauth_required',
      await outcome(() => asAgent(() => users.resetUserPassword(target.id))),
    ],
    changePassword: [
      'forbidden',
      await outcome(() =>
        asAgent(() =>
          auth.changePassword({ currentPassword: 'x', newPassword: 'Nieuw-Wachtwoord-2026!' }),
        ),
      ),
    ],
    createApiToken: [
      'forbidden',
      await outcome(() =>
        asAgent(() => apiTokens.createApiToken({ name: 'door agent', scopes: [], expiryDays: 30 })),
      ),
    ],
    listOwnApiTokens: [
      'forbidden',
      await outcome(() => asAgent(() => apiTokens.listOwnApiTokens())),
    ],
    revokeApiToken: [
      'forbidden',
      await outcome(() => asAgent(() => apiTokens.revokeApiToken(agent.id))),
    ],
    saveEmailServiceConfig: [
      'reauth_required',
      await outcome(() =>
        asAgent(() =>
          emailRepo.saveEmailServiceConfig({
            from: 'Indringer <x@evil.test>',
            replyTo: '',
            giftVoucherRecipient: 'x@evil.test',
          }),
        ),
      ),
    ],
    setEmailApiKey: [
      'reauth_required',
      await outcome(() =>
        asAgent(() => emailRepo.setEmailApiKey('re_SelftestAgentKey_0123456789')),
      ),
    ],
    clearEmailApiKey: [
      'reauth_required',
      await outcome(() => asAgent(() => emailRepo.clearEmailApiKey())),
    ],
  };
  const wrong = Object.entries(results)
    .filter(([, [expected, got]]) => expected !== got)
    .map(([name, [expected, got]]) => `${name}: ${got} (expected ${expected})`);
  check(
    '21.7 under a token principal with every scope: createUser, setUserRole, setUserActive, resetUserPassword and the e-mail service writes need the step-up (reauth_required); changePassword and the token functions are forbidden',
    wrong.length === 0,
    wrong.join('; ') || `${Object.keys(results).length} functions refused`,
  );
  // The second-factor reset asks for the actor's own password and code. Under a token the
  // check does not even run (`reauthenticate()` refuses a principal), so nothing is counted.
  const mfaReset = await outcome(() =>
    asAgent(() =>
      mfaManage.adminResetUserMfa(
        target.id,
        { password: 'geen-wachtwoord', code: '000000' },
        { ipAddress: '10.88.0.1', userAgent: 'selftest-mcp' },
      ),
    ),
  );
  const targetAfter = await userRow();
  const added = (await db.select().from(schema.cmsAuditLog))
    .filter((row) => !auditBefore.has(row.id))
    .map((row) => row.action);
  check(
    '21.7 adminResetUserMfa under a token is refused before any password or code is checked: no user, role or password changed, no audit entry written',
    mfaReset === 'invalid: Deze stap is nu niet mogelijk.' &&
      targetAfter.role === targetBefore.role &&
      targetAfter.isActive === targetBefore.isActive &&
      targetAfter.passwordHash === targetBefore.passwordHash &&
      added.length === 0 &&
      (await apiTokens.resolveApiToken(db, agent.token)) !== null,
    `${mfaReset}; new audit entries: ${added.join(', ') || 'none'}`,
  );

  const toolsDir = join(process.cwd(), 'src', 'lib', 'mcp', 'tools');
  const files = (await readdir(toolsDir)).filter(
    (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
  );
  const offenders: string[] = [];
  for (const file of files) {
    const found = forbiddenToolImports(await readFile(join(toolsDir, file), 'utf8'));
    offenders.push(...found.map((entry) => `${file}: ${entry}`));
  }
  check(
    '21.7 static: no tool module imports user, password, session, auth, agent-token or e-mail-service code, or the database handle',
    files.length >= 10 && offenders.length === 0,
    offenders.join('; ') || `${files.length} files`,
  );
  const names = MCP_TOOLS.map((tool) => tool.name);
  check(
    '21.7 no tool is named after user, password, MFA, token or e-mail-service management (users_list and provider_create_for_user are the two documented exceptions)',
    deniedToolNames(names).length === 0 && new Set(names).size === names.length,
    `${deniedToolNames(names).join(', ')} (${names.length} tools)`,
  );
}

export async function lifecycleChecks(kit: McpKit, fixtures: Fixtures) {
  const {
    check,
    db,
    admin,
    schema,
    rpc,
    mint,
    apiTokens,
    asSteppedUp,
    cmsApiTokens,
    secrets,
    orm,
  } = kit;
  const { eq } = orm;
  const users = await import('@/lib/cms/users');
  const status = async (token: { token: string; ip: string }) => (await rpc(token, 'ping')).status;
  const row = async (id: string) =>
    (await db.select().from(cmsApiTokens).where(eq(cmsApiTokens.id, id)))[0];
  const owner = fixtures.lifecycle;

  // revoked, expired
  const revoked = await mint('selftest-ingetrokken', []);
  const beforeRevoke = await status(revoked);
  await asSteppedUp(admin.id, async () => {
    await apiTokens.revokeApiToken(revoked.id);
  });
  const expired = await mint('selftest-verlopen', []);
  const beforeExpiry = await status(expired);
  await db
    .update(cmsApiTokens)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(cmsApiTokens.id, expired.id));
  check(
    '21.8 a revoked token and an expired token (expires_at moved into the past) are 401; before that they worked',
    beforeRevoke === 200 &&
      (await status(revoked)) === 401 &&
      beforeExpiry === 200 &&
      (await status(expired)) === 401 &&
      (await row(expired.id)).revokedAt === null,
    `${beforeRevoke} -> 401, ${beforeExpiry} -> 401`,
  );

  // last_used_at
  const used = await mint('selftest-gebruikt', []);
  const unusedRow = await row(used.id);
  await status(used);
  const usedRow = await row(used.id);
  check(
    '21.8 last_used_at is empty at first and set after the token was used',
    unusedRow.lastUsedAt === null && usedRow.lastUsedAt !== null,
  );

  // owner deactivated
  const theirs = await mint('selftest-deactivatie', [], { owner: owner.id });
  const alive = await status(theirs);
  await asSteppedUp(admin.id, async () => {
    await users.setUserActive(owner.id, false);
  });
  const whileInactive = await status(theirs);
  const inactiveRow = await row(theirs.id);
  await asSteppedUp(admin.id, async () => {
    await users.setUserActive(owner.id, true);
  });
  check(
    '21.8 an owner who is deactivated: the token is 401 and revoked, and stays dead when the account is reactivated',
    alive === 200 &&
      whileInactive === 401 &&
      inactiveRow.revokedAt !== null &&
      (await status(theirs)) === 401,
    `${alive} -> ${whileInactive}`,
  );

  // owner demoted: first the live check, then the real action
  const demoted = await mint('selftest-degradatie', [], { owner: owner.id });
  await db.update(schema.cmsUsers).set({ role: 'editor' }).where(eq(schema.cmsUsers.id, owner.id));
  const quietDemotion = await status(demoted);
  const quietRow = await row(demoted.id);
  await db.update(schema.cmsUsers).set({ role: 'admin' }).where(eq(schema.cmsUsers.id, owner.id));
  const restored = await status(demoted);
  await asSteppedUp(admin.id, async () => {
    await users.setUserRole(owner.id, 'editor');
  });
  const afterAction = await status(demoted);
  const actionRow = await row(demoted.id);
  await asSteppedUp(admin.id, async () => {
    await users.setUserRole(owner.id, 'admin');
  });
  check(
    '21.8 an owner who is no longer an admin: the token is 401 at once (the role is read live, the row is not touched), works again when the role returns; losing the role through setUserRole also revokes the row',
    quietDemotion === 401 &&
      quietRow.revokedAt === null &&
      restored === 200 &&
      afterAction === 401 &&
      actionRow.revokedAt !== null,
    `${quietDemotion}, ${restored}, ${afterAction}`,
  );

  // password reset
  const reset = await mint('selftest-wachtwoord', [], { owner: owner.id });
  const beforeReset = await status(reset);
  await asSteppedUp(admin.id, async () => {
    await users.resetUserPassword(owner.id);
  });
  const afterReset = await status(reset);
  check(
    '21.8 an admin resetting the owner’s password revokes the owner’s tokens',
    beforeReset === 200 && afterReset === 401 && (await row(reset.id)).revokedAt !== null,
    `${beforeReset} -> ${afterReset}`,
  );

  // at most ten active tokens
  const created: string[] = [];
  let eleventh = '';
  await asSteppedUp(fixtures.capped.id, async () => {
    for (let n = 1; n <= 11; n += 1) {
      const made = await apiTokens.createApiToken({
        name: `limiet ${n}`,
        scopes: [],
        expiryDays: 30,
      });
      if (made.ok) {
        created.push(made.data.token);
        secrets.push(made.data.token);
      } else eleventh = made.message;
    }
  });
  check(
    '21.8 the eleventh active token of one user is refused (ten are made)',
    created.length === 10 && eleventh.includes('10 actieve tokens'),
    `${created.length} made; ${eleventh}`,
  );

  // no plaintext anywhere in the table
  const rows = await db.select().from(cmsApiTokens);
  const dump = JSON.stringify(rows);
  const sample = rows.find((entry) => entry.id === used.id)!;
  const audits = JSON.stringify(await db.select().from(schema.cmsAuditLog));
  check(
    '21.8 the table stores only the HMAC (64 hex) and the last four characters: no token appears in cms_api_tokens or the audit log',
    secrets.length >= 20 &&
      secrets.every((secret) => !dump.includes(secret) && !audits.includes(secret)) &&
      /^[0-9a-f]{64}$/.test(sample.tokenHash) &&
      sample.tokenHint === used.token.slice(-4) &&
      sample.tokenHash !== used.token,
    `${rows.length} rows, ${secrets.length} tokens checked`,
  );
}
