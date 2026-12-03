import { CreateTokenForm } from '@/components/admin/api-tokens/create-token-form';
import { TokenList, type TokenRow } from '@/components/admin/api-tokens/token-list';
import { ForbiddenNotice } from '@/components/admin/forbidden';
import { SectionCard } from '@/components/admin/form';
import { StepUpPanel } from '@/components/admin/mfa/step-up';
import { PageHeading } from '@/components/admin/shell';
import { listOwnApiTokens } from '@/lib/cms/api-tokens';
import { requireCmsUser } from '@/lib/cms/auth';
import { getStepUpStatus } from '@/lib/cms/mfa/reauth';
import { can } from '@/lib/cms/permissions';
import { siteUrl } from '@/lib/env';

export const metadata = { title: 'Agent-toegang' };

const DAY = new Intl.DateTimeFormat('nl-BE', { timeZone: 'Europe/Brussels', dateStyle: 'medium' });
const STAMP = new Intl.DateTimeFormat('nl-BE', {
  timeZone: 'Europe/Brussels',
  dateStyle: 'short',
  timeStyle: 'short',
});

/**
 * Beheer → Agent-toegang (admins only, `apiToken.manage`): the agent tokens
 * an admin creates for himself, for the MCP endpoint `POST /api/mcp`
 * (`docs/mcp.md`). Dynamic without a `force-dynamic`: `requireCmsUser()` reads
 * the session cookie on every request.
 *
 * Creating a token needs a recent step-up, enforced in
 * `src/lib/cms/api-tokens.ts`; the panel above the form is only the way to get
 * it. The list never carries a token or its hash.
 */
export default async function AdminAgentsPage() {
  const user = await requireCmsUser();
  if (!can(user.role, 'apiToken.manage')) return <ForbiddenNotice what="de agent-toegang" />;

  const stepUp = await getStepUpStatus();
  const tokens: TokenRow[] = (await listOwnApiTokens()).map((token) => ({
    id: token.id,
    name: token.name,
    scopes: token.scopes,
    hint: token.hint,
    createdLabel: DAY.format(token.createdAt),
    expiresLabel: DAY.format(token.expiresAt),
    lastUsedLabel: token.lastUsedAt ? STAMP.format(token.lastUsedAt) : null,
    state: token.state,
  }));
  const endpoint = `${siteUrl().replace(/\/+$/, '')}/api/mcp`;

  return (
    <>
      <PageHeading
        title="Agent-toegang"
        description="Met een token kan een AI-agent via MCP het beheer van de website doen. De agent werkt als jij: met jouw rol en binnen de toegang die je kiest. Het token zie je één keer; de website bewaart enkel een vingerafdruk. Gebruikers, wachtwoorden, tweestapsverificatie en de e-maildienst kunnen nooit met een token beheerd worden."
      />
      <div className="mb-4">
        <SectionCard
          title="Bevestig je identiteit"
          description="Een token aanmaken vraagt een recente bevestiging. Intrekken kan altijd meteen."
        >
          <StepUpPanel
            until={stepUp.until ? stepUp.until.toISOString() : null}
            needsCode={stepUp.needsCode}
            what="een token aanmaken"
          />
        </SectionCard>
      </div>
      <div className="flex flex-col gap-4">
        <SectionCard
          title="Nieuw token"
          description="Geef alleen toegang tot wat de agent nodig heeft. Je kan maximaal 10 actieve tokens hebben."
        >
          <CreateTokenForm endpoint={endpoint} />
        </SectionCard>
        <SectionCard title="Je tokens" description={`${tokens.length} token(s).`}>
          <TokenList tokens={tokens} />
        </SectionCard>
      </div>
    </>
  );
}
