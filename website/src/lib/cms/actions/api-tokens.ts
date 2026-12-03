'use server';

import { revalidatePath } from 'next/cache';
import { createApiToken, revokeApiToken } from '@/lib/cms/api-tokens';
import { runAction } from './run';
import { actionError, actionOk, field, type ActionState } from './state';

/**
 * Agent tokens (Beheer → Agent-toegang), admin only. `createApiToken()` and
 * `revokeApiToken()` check the permission themselves; creating also needs a
 * recent step-up, and `runAction` turns a refusal into a Dutch form message.
 *
 * The new token goes back once, in `payload.token`; it is not stored anywhere
 * in plain text and cannot be shown again.
 */

export async function createApiTokenAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    const result = await createApiToken({
      name: field(form, 'name'),
      scopes: form.getAll('scopes'),
      expiryDays: Number(field(form, 'expiryDays')),
    });
    if (!result.ok) return actionError(result.message);

    revalidatePath('/admin/agents');
    return actionOk('Token aangemaakt. Kopieer het nu: je ziet het maar één keer.', {
      token: result.data.token,
      tokenName: result.data.item.name,
    });
  });
}

export async function revokeApiTokenAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    const result = await revokeApiToken(field(form, 'tokenId'));
    if (!result.ok) return actionError(result.message);

    revalidatePath('/admin/agents');
    return actionOk('Token ingetrokken.');
  });
}
