import { BackupsPanel, type BackupRow } from '@/components/admin/content-refresh/backups-panel';
import {
  describeCounts,
  formatCount,
  formatMegabytes,
} from '@/components/admin/content-refresh/labels';
import { RefreshPanel } from '@/components/admin/content-refresh/refresh-panel';
import { ForbiddenNotice } from '@/components/admin/forbidden';
import { SectionCard } from '@/components/admin/form';
import { StepUpPanel } from '@/components/admin/mfa/step-up';
import { PageHeading } from '@/components/admin/shell';
import { FLASH_TONES } from '@/components/admin/tones';
import { requireCmsUser } from '@/lib/cms/auth';
import { getStepUpStatus } from '@/lib/cms/mfa/reauth';
import { can } from '@/lib/cms/permissions';
import { REFRESH_REFUSAL_HINTS } from '@/lib/content-refresh/guard';
import { getRefreshAvailability, listContentBackups } from '@/lib/content-refresh/repo';

export const metadata = { title: 'Onderhoud' };

/**
 * The server actions of a page run under the page's function time limit (Next:
 * route segment config `maxDuration`), and the refresh can take tens of
 * seconds. 60 is the most a Vercel Hobby function may use.
 */
export const maxDuration = 60;

const STAMP = new Intl.DateTimeFormat('nl-BE', {
  timeZone: 'Europe/Brussels',
  dateStyle: 'short',
  timeStyle: 'short',
});

/**
 * Beheer → Onderhoud (admins only, `content.refresh`): replaces staging's
 * public content with production's current content
 * (`docs/staging-content-refresh.md`). Dynamic without a `force-dynamic`:
 * `requireCmsUser()` reads the session cookie on every request.
 *
 * Where the environment guard refuses (production, local, a generic preview,
 * missing variables) the page shows one notice and the technical reason for the
 * admin, and renders no form at all. The guard, the permission and the step-up
 * are enforced again in the repo behind every action.
 */
export default async function AdminMaintenancePage() {
  const user = await requireCmsUser();
  if (!can(user.role, 'content.refresh')) return <ForbiddenNotice what="het onderhoud" />;

  const availability = await getRefreshAvailability();

  if (!availability.available) {
    return (
      <>
        <PageHeading
          title="Onderhoud"
          description="Staging bijwerken met de inhoud van productie."
        />
        <SectionCard title="Niet beschikbaar">
          <p role="status" className={`px-3 py-2 text-sm ${FLASH_TONES.info}`}>
            Dit is alleen beschikbaar op staging.
          </p>
          <p className="mt-3 text-sm text-muted-foreground">
            {REFRESH_REFUSAL_HINTS[availability.reason]}
          </p>
        </SectionCard>
      </>
    );
  }

  const [stepUp, items] = await Promise.all([getStepUpStatus(), listContentBackups()]);
  const backups: BackupRow[] = items.map((item) => ({
    id: item.id,
    createdLabel: STAMP.format(new Date(item.createdAt)),
    createdBy: item.createdByEmail ?? 'onbekende gebruiker',
    countsLabel: describeCounts(item.counts),
    mediaLabel: `${formatCount(item.media.files)} mediabestanden, ${formatMegabytes(item.media.bytes)}`,
  }));

  return (
    <>
      <PageHeading
        title="Onderhoud"
        description="Vervang de inhoud van staging door de huidige inhoud van productie, om nieuwe code met echte inhoud te testen."
      />
      <div className="flex flex-col gap-4">
        <SectionCard
          title="Wat gebeurt er"
          description={`Productie wordt enkel gelezen (${availability.sourceHost}). Staging (${availability.targetHost}) wordt aangepast.`}
        >
          <div className="grid gap-4 text-sm sm:grid-cols-2">
            <div>
              <h3 className="mb-1 font-medium">Wordt vervangen</h3>
              <p className="text-muted-foreground">
                Pagina’s en blokken, menu’s, redirects, media, het aanbod, diensten en locaties, en
                de instellingen voor site, organisatie, SEO, contact, boekingsregels,
                bedrijfsgegevens en regels.
              </p>
            </div>
            <div>
              <h3 className="mb-1 font-medium">Blijft zoals het is</h3>
              <p className="text-muted-foreground">
                Gebruikers, afspraken, aanbieders en hun uren, de e-mail- en Google-koppelingen, de
                Analytics-instelling, agent-tokens en de staging-toegang.
              </p>
            </div>
          </div>
          <p className="mt-4 text-sm text-muted-foreground">
            Indexeren blijft uit op staging, ook als het op productie aan staat. Diensten en
            locaties die enkel op staging bestaan, blijven staan. Na het verversen kan de website
            nog een paar minuten de oude inhoud tonen (cache).
          </p>
        </SectionCard>

        <SectionCard
          title="Bevestig je identiteit"
          description="Verversen en terugzetten vragen een recente bevestiging. Controleren kan zonder."
        >
          <StepUpPanel
            until={stepUp.until ? stepUp.until.toISOString() : null}
            needsCode={stepUp.needsCode}
            what="de inhoud van staging vervangen of terugzetten"
          />
        </SectionCard>

        <RefreshPanel sourceHost={availability.sourceHost} targetHost={availability.targetHost} />
        <BackupsPanel backups={backups} />
      </div>
    </>
  );
}
