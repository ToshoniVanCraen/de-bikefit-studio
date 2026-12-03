'use server';

import { revalidatePath } from 'next/cache';
import { DEFAULT_LOCALE } from '@/db/cms-schema';
import { isSiteSettingKey, type SiteSettingKey } from '@/lib/cms/blocks';
import { updateSiteSetting } from '@/lib/cms/repo';
import { bookingProblem, schemaProblem, unsafeLinkProblem } from '@/lib/cms/site-setting-rules';
import { runAction } from './run';
import { actionError, actionOk, boolField, field, type ActionState } from './state';

/** Site-settings server actions — admin only (`settings.update` in `repo.ts`). */

function lines(form: FormData, name: string): string[] {
  return field(form, name)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function numberOrNull(form: FormData, name: string): number | null {
  const raw = field(form, name).replace(',', '.');
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Whole number from a form field, or `undefined` when empty or not a number so
 * the schema default applies. Out-of-range values are left for zod to refuse.
 */
function intOrUndefined(form: FormData, name: string): number | undefined {
  const raw = field(form, name);
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) ? value : undefined;
}

function valueFor(key: SiteSettingKey, form: FormData): unknown {
  switch (key) {
    case 'site':
      return {
        name: field(form, 'name'),
        tagline: field(form, 'tagline'),
        mission: field(form, 'mission'),
        logoMediaId: field(form, 'logoMediaId') || null,
      };
    case 'contact':
      return {
        phoneLabel: field(form, 'phoneLabel'),
        phoneHref: field(form, 'phoneHref'),
        email: field(form, 'email'),
        addressLines: lines(form, 'addressLines'),
        postalCode: field(form, 'postalCode'),
        city: field(form, 'city'),
        country: field(form, 'country'),
        hours: field(form, 'hours'),
        website: field(form, 'website'),
      };
    case 'seo':
      return {
        defaultMetaTitle: field(form, 'defaultMetaTitle'),
        titleTemplate: field(form, 'titleTemplate'),
        defaultMetaDescription: field(form, 'defaultMetaDescription'),
        defaultOgImageMediaId: field(form, 'defaultOgImageMediaId') || null,
        allowIndexing: boolField(form, 'allowIndexing'),
      };
    case 'organization':
      return {
        type: field(form, 'type') || 'LocalBusiness',
        sameAs: lines(form, 'sameAs'),
        priceRange: field(form, 'priceRange'),
        areaServed: lines(form, 'areaServed'),
        latitude: numberOrNull(form, 'latitude'),
        longitude: numberOrNull(form, 'longitude'),
      };
    case 'analytics':
      return {
        ga4PropertyId: field(form, 'ga4PropertyId').replace(/^properties\//, ''),
        enabled: boolField(form, 'enabled'),
      };
    case 'booking':
      return {
        slotStepMinutes: intOrUndefined(form, 'slotStepMinutes'),
        minNoticeHours: intOrUndefined(form, 'minNoticeHours'),
        horizonDays: intOrUndefined(form, 'horizonDays'),
        defaultBufferAfterMinutes: intOrUndefined(form, 'defaultBufferAfterMinutes'),
        cancelUntilHours: intOrUndefined(form, 'cancelUntilHours'),
        timezone: field(form, 'timezone') || undefined,
        introTitle: field(form, 'introTitle') || undefined,
        introText: field(form, 'introText'),
        confirmationText: field(form, 'confirmationText') || undefined,
        showProviderChoice: boolField(form, 'showProviderChoice'),
      };
    case 'business':
      return {
        legalName: field(form, 'legalName'),
        seatAddressLines: lines(form, 'seatAddressLines'),
        seatPostalCode: field(form, 'seatPostalCode'),
        seatCity: field(form, 'seatCity'),
        seatCountry: field(form, 'seatCountry').toUpperCase(),
        enterpriseNumber: field(form, 'enterpriseNumber'),
        vatNumber: field(form, 'vatNumber'),
      };
    case 'rules':
      return {
        followUpMonthsAdult: monthsOrUndefined(form, 'followUpMonthsAdult'),
        secondVisitFreeMonths: monthsOrUndefined(form, 'secondVisitFreeMonths'),
        voucherValidityMonths: monthsOrUndefined(form, 'voucherValidityMonths'),
      };
  }
}

/**
 * A number of months from a form field: `undefined` when empty (the default
 * applies), the typed number otherwise: a decimal or a word reaches the schema
 * as it is and is refused there with a Dutch message.
 */
function monthsOrUndefined(form: FormData, name: string): number | undefined {
  const raw = field(form, name).replace(',', '.');
  return raw ? Number(raw) : undefined;
}

/**
 * `parseSiteSetting()` in the repo falls back to the defaults for the WHOLE key
 * when a value does not validate, which would silently reset every booking rule,
 * the legal identity or every length in the copy. So the checks run first
 * (`site-setting-rules.ts`, shared with the MCP tool): out-of-range booking
 * numbers and the time zone from the raw form, and for the two groups of
 * 27 Oct 2026 (`business`, `rules`) the schema itself, in Dutch, with the field named.
 */
const BOOKING_FIELDS = [
  'slotStepMinutes',
  'minNoticeHours',
  'horizonDays',
  'defaultBufferAfterMinutes',
  'cancelUntilHours',
  'timezone',
] as const;

function bookingFormProblem(form: FormData): string | null {
  return bookingProblem(
    Object.fromEntries(BOOKING_FIELDS.map((name) => [name, field(form, name)])),
  );
}

export async function updateSettingAction(
  _prevState: ActionState,
  form: FormData,
): Promise<ActionState> {
  return runAction(async () => {
    const key = field(form, 'key');
    if (!isSiteSettingKey(key)) return actionError('Onbekende instelling.');

    const locale = field(form, 'locale') || DEFAULT_LOCALE;
    if (key === 'booking') {
      const problem = bookingFormProblem(form);
      if (problem) return actionError(problem);
    }
    const value = valueFor(key, form);
    const problem = key === 'business' || key === 'rules' ? schemaProblem(key, value) : null;
    if (problem) return actionError(problem);

    const linkProblem = unsafeLinkProblem({
      phoneHref: field(form, 'phoneHref'),
      website: field(form, 'website'),
    });
    if (linkProblem) return actionError(linkProblem);

    const result = await updateSiteSetting(locale, key, value);
    if (!result.ok) return actionError(result.message);

    revalidatePath('/admin/settings');
    return actionOk('Instellingen opgeslagen.');
  });
}
