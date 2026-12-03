'use server';

import { revalidatePath } from 'next/cache';
import {
  checkAvailabilityExceptions,
  checkBusinessHours,
  parseJsonArray,
} from '@/lib/booking/availability-input';
import { setAvailabilityExceptions, setBusinessHours } from '@/lib/booking/repo';
import { todayYmd } from '@/lib/booking/time';
import { runAction } from './run';
import { actionError, actionOk, field, type ActionState } from './state';

/**
 * Business hours and date exceptions. The editors post the whole list as JSON
 * (`hours` / `exceptions`); it is re-validated here (`availability-input.ts`,
 * shared with the MCP tools) and then replaces the provider's rows through
 * `repo.ts`, which enforces `provider.manage` (any provider) or `provider.self`
 * (only the caller's own provider row).
 */

function revalidateAvailabilityViews(providerId: string): void {
  revalidatePath('/admin/agenda');
  revalidatePath(`/admin/providers/${providerId}`);
}

export async function setBusinessHoursAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    const providerId = field(form, 'providerId');
    if (!providerId) return actionError('Onbekende aanbieder.');

    const list = parseJsonArray(field(form, 'hours'));
    if (!list) return actionError('De openingsuren konden niet gelezen worden.');
    const parsed = checkBusinessHours(list);
    if (!parsed.ok) return actionError(parsed.message);

    const result = await setBusinessHours(providerId, parsed.rows);
    if (!result.ok) return actionError(result.message);

    revalidateAvailabilityViews(providerId);
    return actionOk('Openingsuren opgeslagen.');
  });
}

export async function setAvailabilityExceptionsAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    const providerId = field(form, 'providerId');
    if (!providerId) return actionError('Onbekende aanbieder.');

    const list = parseJsonArray(field(form, 'exceptions'));
    if (!list) return actionError('De uitzonderingen konden niet gelezen worden.');
    const parsed = checkAvailabilityExceptions(list, todayYmd());
    if (!parsed.ok) return actionError(parsed.message);

    const result = await setAvailabilityExceptions(providerId, parsed.rows);
    if (!result.ok) return actionError(result.message);

    revalidateAvailabilityViews(providerId);
    return actionOk('Uitzonderingen opgeslagen.');
  });
}
