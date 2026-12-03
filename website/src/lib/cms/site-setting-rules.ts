import type { z } from 'zod';
import { isValidTimeZone } from '@/lib/booking/time';
import { isUnsafeUrl } from './actions/sanitize';
import { isSiteSettingKey, siteSettingSchemas, type SiteSettingKey } from './site-settings';

/**
 * The checks a site-setting value must pass BEFORE it is saved, shared by the
 * admin's settings action and the MCP `setting_update` tool.
 *
 * Why they exist: `updateSiteSetting()` (`repo.ts`) runs `parseSiteSetting()`,
 * which falls back to the defaults of the WHOLE key when a value does not
 * validate (seeds and scripts rely on that). A writer that does not check first
 * would silently reset, say, the legal identity or every booking rule. Plain
 * module (zod types, `isValidTimeZone` and the URL scheme check; no I/O):
 * unit-tested in `site-setting-rules.test.ts`.
 */

/** What the admin form calls each field of the two groups the schema checks for us. */
const FIELD_LABELS: Readonly<Record<string, string>> = {
  legalName: 'Juridische naam',
  seatAddressLines: 'Adresregels',
  seatPostalCode: 'Postcode',
  seatCity: 'Gemeente',
  seatCountry: 'Land',
  enterpriseNumber: 'Ondernemingsnummer',
  vatNumber: 'Btw-nummer',
  followUpMonthsAdult: 'Probleemopvolging volwassene',
  secondVisitFreeMonths: 'Gratis tweede bezoek',
  voucherValidityMonths: 'Geldigheid cadeaubon',
};

type ObjectSchema = z.ZodObject;

function objectSchema(key: SiteSettingKey): ObjectSchema {
  return siteSettingSchemas[key] as unknown as ObjectSchema;
}

/** The field names a key knows, in schema order. */
export function siteSettingFields(key: SiteSettingKey): string[] {
  return Object.keys(objectSchema(key).shape);
}

/**
 * The first problem the key's schema finds, in Dutch, with the field named.
 * With `strict`, a field the schema does not know is a problem too (zod would
 * otherwise drop it without a word, so a typo would "succeed").
 */
export function schemaProblem(
  key: SiteSettingKey,
  value: unknown,
  options: { strict?: boolean } = {},
): string | null {
  const schema = options.strict ? objectSchema(key).strict() : objectSchema(key);
  const parsed = schema.safeParse(value);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  if (issue.code === 'unrecognized_keys') {
    return `Onbekend veld ${issue.keys.map((name) => `“${name}”`).join(', ')} in “${key}”. Bekende velden: ${siteSettingFields(key).join(', ')}.`;
  }
  const name = String(issue.path[0] ?? '');
  const label = FIELD_LABELS[name];
  if (label) return `${label}: ${issue.message}`;
  return issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message;
}

/** The booking numbers: field, label, smallest, largest (the schema's own ranges). */
const BOOKING_RANGES: ReadonlyArray<readonly [string, string, number, number]> = [
  ['slotStepMinutes', 'Tijdsraster', 5, 240],
  ['minNoticeHours', 'Minimale voorafgaande termijn', 0, 1440],
  ['horizonDays', 'Boekingshorizon', 1, 730],
  ['defaultBufferAfterMinutes', 'Standaard buffer', 0, 240],
  ['cancelUntilHours', 'Annuleren tot', 0, 1440],
];

/**
 * Readable messages for the booking rules before the schema's terse ones: whole
 * numbers within range and an IANA time zone. Takes numbers or the raw strings
 * of a form; an empty or missing field is not checked (the default applies).
 */
export function bookingProblem(input: Readonly<Record<string, unknown>>): string | null {
  for (const [name, label, min, max] of BOOKING_RANGES) {
    const raw = input[name];
    if (raw === undefined || raw === null || raw === '') continue;
    const value =
      typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
    if (!Number.isInteger(value) || value < min || value > max) {
      return `${label}: geef een geheel getal tussen ${min} en ${max}.`;
    }
  }
  const timezone = input.timezone;
  if (typeof timezone === 'string' && timezone && !isValidTimeZone(timezone)) {
    return 'Tijdzone: gebruik een IANA-naam zoals Europe/Brussels.';
  }
  return null;
}

/** `phoneHref` and `website` may not use a scheme that must never be rendered. */
export function unsafeLinkProblem(input: Readonly<Record<string, unknown>>): string | null {
  for (const candidate of [input.phoneHref, input.website]) {
    if (typeof candidate === 'string' && candidate && isUnsafeUrl(candidate)) {
      return 'Een van de links gebruikt een niet-toegelaten schema.';
    }
  }
  return null;
}

/**
 * Everything the API checks before a write: the value is an object, booking
 * numbers and time zone are sane, the key's schema accepts it with no unknown
 * field, and the links are safe. `null` means it is safe to save as it is.
 */
export function siteSettingProblem(key: string, value: unknown): string | null {
  if (!isSiteSettingKey(key)) return `Onbekende instelling: ${key}`;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'De waarde van een instelling moet een object zijn.';
  }
  const record = value as Record<string, unknown>;
  if (key === 'booking') {
    const problem = bookingProblem(record);
    if (problem) return problem;
  }
  return schemaProblem(key, record, { strict: true }) ?? unsafeLinkProblem(record);
}

/**
 * The tidying the admin form does on what it posts, for a value that arrives as
 * JSON: text is trimmed, list entries are trimmed and empty ones dropped, the
 * GA4 property id loses a `properties/` prefix, a country code is upper-cased.
 * Fields are only touched when they are given; anything else passes unchanged.
 */
export function normalizeSettingPatch(
  key: SiteSettingKey,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(patch)) {
    if (typeof value === 'string') {
      out[name] = value.trim();
    } else if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
      out[name] = value.map((entry: string) => entry.trim()).filter(Boolean);
    } else {
      out[name] = value;
    }
  }
  if (key === 'analytics' && typeof out.ga4PropertyId === 'string') {
    out.ga4PropertyId = out.ga4PropertyId.replace(/^properties\//, '');
  }
  if (key === 'business' && typeof out.seatCountry === 'string') {
    out.seatCountry = out.seatCountry.toUpperCase();
  }
  return out;
}

/**
 * Lays a partial value over the stored one: a given field replaces the stored
 * field as a whole (a list is replaced, not appended to); an omitted field
 * keeps its value; `undefined` counts as omitted.
 */
export function mergeSettingValue(
  current: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current };
  for (const [name, value] of Object.entries(patch)) {
    if (value !== undefined) merged[name] = value;
  }
  return merged;
}
