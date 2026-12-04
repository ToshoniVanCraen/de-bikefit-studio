'use client';

import { useActionState } from 'react';

import { Input } from '@/components/ui/input';
import { Field, SectionCard, StatusMessage, SubmitButton } from '@/components/admin/form';
import { IDLE_STATE } from '@/lib/cms/actions/state';
import { restoreContentBackupAction } from '@/lib/content-refresh/actions';
import { parseRestore } from './payload';
import { RestoreView } from './summary-view';

export type BackupRow = {
  id: string;
  /** Date and time in Europe/Brussels, formatted on the server. */
  createdLabel: string;
  createdBy: string;
  /** One line with the row counts. */
  countsLabel: string;
  mediaLabel: string;
};

/**
 * "Back-ups": the kept back-ups (newest first) and "Laatste back-up
 * terugzetten". A restore needs the same recent identity confirmation as a
 * refresh (the panel at the top of the page) and the typed word HERSTEL.
 */
export function BackupsPanel({ backups }: { backups: BackupRow[] }) {
  const [state, action] = useActionState(restoreContentBackupAction, IDLE_STATE);
  const restored = parseRestore(state);

  return (
    <SectionCard
      title="Back-ups"
      description="Voor elke verversing bewaart staging de inhoud die vervangen wordt. De laatste 3 blijven staan."
    >
      {backups.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nog geen back-up.</p>
      ) : (
        <>
          <ul className="flex flex-col divide-y divide-border text-sm">
            {backups.map((backup) => (
              <li key={backup.id} className="py-2">
                <p className="font-medium">
                  {backup.createdLabel}
                  <span className="font-normal text-muted-foreground"> · {backup.createdBy}</span>
                </p>
                <p className="text-muted-foreground">
                  {backup.countsLabel} · {backup.mediaLabel}
                </p>
              </li>
            ))}
          </ul>
          <form
            action={action}
            className="mt-5 flex max-w-md flex-col gap-3 border-t border-border pt-4"
          >
            <p className="text-sm text-muted-foreground">
              Zet de inhoud terug zoals die vlak voor de laatste verversing was. Dat vraagt dezelfde
              recente bevestiging van je identiteit als verversen (bovenaan de pagina). Diensten en
              locaties die de verversing maakte, worden verwijderd of uitgezet.
            </p>
            <Field label="Typ HERSTEL om te bevestigen" htmlFor="restore-confirm">
              <Input
                id="restore-confirm"
                name="confirm"
                placeholder="HERSTEL"
                autoComplete="off"
                spellCheck={false}
                required
              />
            </Field>
            <div>
              <SubmitButton variant="outline">Laatste back-up terugzetten</SubmitButton>
            </div>
            <StatusMessage state={state} />
          </form>
          {restored ? (
            <div className="mt-4">
              <RestoreView summary={restored} />
            </div>
          ) : null}
        </>
      )}
    </SectionCard>
  );
}
