'use client';

import { useActionState, useState } from 'react';

import { Input } from '@/components/ui/input';
import {
  CheckboxField,
  Field,
  SectionCard,
  StatusMessage,
  SubmitButton,
} from '@/components/admin/form';
import { FLASH_TONES } from '@/components/admin/tones';
import { IDLE_STATE, type ActionState } from '@/lib/cms/actions/state';
import {
  applyContentRefreshAction,
  previewContentRefreshAction,
} from '@/lib/content-refresh/actions';
import { parsePreview, parseSummary } from './payload';
import { PreviewView } from './preview-view';
import { SummaryView } from './summary-view';

/**
 * Step 1 "Controleer" (dry run) and step 2 "Ververs" of `/admin/onderhoud`.
 * Step 2 only exists after a dry run in this page view, and is gone again
 * once a refresh succeeded (a new dry run brings it back). The server checks
 * everything itself (guard, permission, step-up, lock); this only guides.
 * The identity confirmation (`StepUpPanel`) sits above, at page level.
 */
export function RefreshPanel({
  sourceHost,
  targetHost,
}: {
  sourceHost: string;
  targetHost: string;
}) {
  const [applied, setApplied] = useState(false);

  const [previewState, previewAction] = useActionState(async () => {
    const next = await previewContentRefreshAction();
    setApplied(false);
    return next;
  }, IDLE_STATE);
  const [applyState, applyAction] = useActionState(async (prev: ActionState, form: FormData) => {
    const next = await applyContentRefreshAction(prev, form);
    if (next.ok) setApplied(true);
    return next;
  }, IDLE_STATE);

  const preview = parsePreview(previewState);
  const summary = applied ? parseSummary(applyState) : null;

  return (
    <div className="flex flex-col gap-4">
      <SectionCard
        title="Stap 1: Controleer"
        description={`Toont wat er zou veranderen, zonder iets te wijzigen. Bron: ${sourceHost} (alleen lezen). Doel: ${targetHost}.`}
      >
        <form action={previewAction} className="flex flex-col gap-4">
          <div>
            <SubmitButton variant="outline">Controleer</SubmitButton>
          </div>
          <StatusMessage state={previewState} />
        </form>
        {preview ? (
          <div className="mt-4">
            <PreviewView preview={preview} />
          </div>
        ) : null}
      </SectionCard>

      {preview && !summary ? (
        <SectionCard
          title="Stap 2: Ververs"
          description="Vervangt de inhoud van staging door die van productie, in één keer: lukt iets niet, dan blijft staging zoals het was."
        >
          <p role="note" className={`mb-4 px-3 py-2 text-sm ${FLASH_TONES.warning}`}>
            De huidige inhoud van staging wordt vervangen. Vooraf wordt een back-up bewaard (de
            laatste 3 blijven staan), die je hieronder kan terugzetten. Bevestig eerst je identiteit
            bovenaan de pagina.
          </p>
          <form action={applyAction} className="flex max-w-md flex-col gap-4">
            <CheckboxField
              name="linkNewServices"
              label="Nieuwe diensten koppelen aan de aanbieders van staging"
              hint="Anders zijn nieuwe diensten op staging nog niet te boeken."
              defaultChecked
            />
            <Field label="Typ VERVERS om te bevestigen" htmlFor="refresh-confirm">
              <Input
                id="refresh-confirm"
                name="confirm"
                placeholder="VERVERS"
                autoComplete="off"
                spellCheck={false}
                required
              />
            </Field>
            <div>
              <SubmitButton>Ververs staging</SubmitButton>
            </div>
            {/* A success is shown under "Resultaat"; do not repeat a stale one after a new dry run. */}
            <StatusMessage state={applyState.ok ? IDLE_STATE : applyState} />
          </form>
        </SectionCard>
      ) : null}

      {summary ? (
        <SectionCard title="Resultaat">
          <StatusMessage state={applyState} />
          <div className="mt-4">
            <SummaryView summary={summary} />
          </div>
        </SectionCard>
      ) : null}
    </div>
  );
}
