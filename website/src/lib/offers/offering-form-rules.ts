import { slugify } from '@/lib/booking/format';
import type { AddonChoice } from './offering';
import { OFFERING_SLUG_PATTERN } from './offering-content';

/**
 * The rules Beheer → Aanbod applies on top of `validateOfferingContent()` /
 * `validateOfferingInput()` before a save: integer ranges, the couplings
 * between the extra fields, the key of a choice within an extra, the image
 * reference. One implementation for the server action
 * (`src/lib/cms/actions/offerings.ts`) and the MCP tool `offering_save`
 * (`src/lib/mcp/tools/offer.ts`), so both paths save the same thing.
 *
 * Plain module: no I/O, no Next, no `server-only`. Unit-tested in
 * `offering-form-rules.test.ts`.
 */

/** Inclusive integer ranges of the numbers an offering form sends. */
export const OFFERING_RANGES = {
  sortOrder: { min: 0, max: 999 },
  durationMinutes: { min: 5, max: 720 },
  bufferMinutes: { min: 0, max: 240 },
  addonMinutes: { min: 5, max: 720 },
} as const;

/** A whole number from form text within `min`..`max`, else `null`. */
export function intIn(raw: string, min: number, max: number): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/**
 * The key of a choice within an extra. A choice that exists keeps its key when
 * its label changes: bookings and the copy token `{{extra:<slug>:<key>}}` refer
 * to it. Only a new row (no valid kept key) gets a key from its label, or
 * `keuze-<row + 1>` when the label has no usable characters.
 */
export function addonChoiceKey(keptKey: string, label: string, row: number): string {
  return OFFERING_SLUG_PATTERN.test(keptKey) ? keptKey : slugify(label) || `keuze-${row + 1}`;
}

export type AddonFields = {
  isAddon: boolean;
  soldAlone: boolean;
  addonMinutes: number | null;
  addonOptions: AddonChoice[];
};

/**
 * The minutes and choices only matter for an extra; "ook apart te boeken" is
 * only a choice for an extra (anything else is sold alone).
 */
export function applyAddonCouplings<T extends AddonFields>(fields: T): T {
  return {
    ...fields,
    soldAlone: fields.isAddon ? fields.soldAlone : true,
    addonMinutes: fields.isAddon ? fields.addonMinutes : null,
    addonOptions: fields.isAddon ? fields.addonOptions : [],
  };
}

/**
 * The image reference of an offering. A media item wins over a URL (an editorial
 * image from `/public` stays until a media item replaces it); an offering image
 * is never marked decorative (the form has no such field).
 */
export function offeringImage(input: {
  mediaId?: string | null;
  url?: string | null;
  alt?: string;
}): { mediaId: string | null; url: string | null; alt: string; decorative: false } {
  const mediaId = input.mediaId || null;
  return {
    mediaId,
    url: mediaId ? null : input.url || null,
    alt: input.alt ?? '',
    decorative: false,
  };
}

/** The slug of a new offering: the one given, else the title's. */
export function offeringSlugFor(slug: string | null | undefined, title: string): string {
  return slug || slugify(title);
}
