import { isUnsafeUrl } from './actions/sanitize';
import { STRUCTURED_DATA_TYPES } from './blocks';

/**
 * Rules for the SEO part of a page that the database does not enforce: the
 * canonical URL scheme, the structured-data type and the shape of its
 * overrides. Pure (no database, cookies or Next runtime) so one implementation
 * serves every writer: `repo-admin.updatePageMeta()` calls it, which covers the
 * admin form and the agent API alike.
 *
 * Returns the Dutch problem to show, or `null` when the input is fine. The
 * messages are the ones the admin form has always shown.
 */

export const PAGE_META_PROBLEMS = {
  canonicalScheme: 'De canonical-URL gebruikt een niet-toegelaten schema.',
  structuredDataType: 'Onbekend type structured data.',
  structuredDataOverrides: 'Structured data-overrides moeten een JSON-object zijn.',
} as const;

export type PageMetaRuleInput = {
  canonicalOverride?: string | null;
  structuredDataType?: string | null;
  /** Typed `unknown` on purpose: a JSON body can carry anything. */
  structuredDataOverrides?: unknown;
};

export function pageMetaProblem(input: PageMetaRuleInput): string | null {
  const canonical = input.canonicalOverride;
  if (canonical && isUnsafeUrl(canonical)) return PAGE_META_PROBLEMS.canonicalScheme;

  const type = input.structuredDataType;
  if (
    type !== undefined &&
    type !== null &&
    !(STRUCTURED_DATA_TYPES as readonly string[]).includes(type)
  ) {
    return PAGE_META_PROBLEMS.structuredDataType;
  }

  const overrides = input.structuredDataOverrides;
  if (overrides !== undefined && overrides !== null) {
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      return PAGE_META_PROBLEMS.structuredDataOverrides;
    }
  }
  return null;
}
