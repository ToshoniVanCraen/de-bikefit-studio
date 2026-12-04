'use server';

import { revalidatePath } from 'next/cache';
import { runAction } from '@/lib/cms/actions/run';
import { actionError, actionOk, boolField, field, type ActionState } from '@/lib/cms/actions/state';
import { applyContentRefresh, previewContentRefresh, restoreLastContentBackup } from './repo';

/**
 * `/admin/onderhoud` actions ("Refresh staging from production",
 * `docs/staging-content-refresh.md`). The environment guard, the permission
 * (`content.refresh`) and, for apply and restore, the recent step-up are
 * enforced in `./repo.ts`, first and before any database work;
 * `runAction` turns a refusal into a Dutch message ("Bevestig eerst je
 * identiteit …" for a missing step-up).
 *
 * The typed confirmation words (`VERVERS`, `HERSTEL`) are checked here, like
 * `VERWIJDER` on a page delete: a guard against a stray click, not a security
 * control. Results go back as one JSON string in `payload` (counts and names
 * only, never content); the client parses it with `components/admin/
 * content-refresh/payload.ts`.
 */

const PATH = '/admin/onderhoud';

/** Takes no input: the dry run has nothing to read from the form. */
export async function previewContentRefreshAction(): Promise<ActionState> {
  return runAction(async () => {
    const result = await previewContentRefresh();
    if (!result.ok) return actionError(result.message);
    return actionOk('Controle klaar. Kijk de aantallen na voor je ververst.', {
      preview: JSON.stringify(result.data),
    });
  });
}

export async function applyContentRefreshAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    if (field(form, 'confirm') !== 'VERVERS') {
      return actionError('Typ VERVERS om de inhoud van staging te vervangen.');
    }
    const result = await applyContentRefresh({
      linkNewServices: boolField(form, 'linkNewServices'),
    });
    if (!result.ok) return actionError(result.message);
    revalidatePath(PATH);
    return actionOk('Staging is ververst met de inhoud van productie.', {
      summary: JSON.stringify(result.data),
    });
  });
}

export async function restoreContentBackupAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    if (field(form, 'confirm') !== 'HERSTEL') {
      return actionError('Typ HERSTEL om de laatste back-up terug te zetten.');
    }
    const result = await restoreLastContentBackup();
    if (!result.ok) return actionError(result.message);
    revalidatePath(PATH);
    return actionOk('De laatste back-up is teruggezet.', {
      restore: JSON.stringify(result.data),
    });
  });
}
