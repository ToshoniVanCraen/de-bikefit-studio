import { isUnsafeUrl } from './actions/sanitize';

/**
 * The rule the admin's menu editor and the MCP tool share, on top of the shape
 * check in `blocks.ts` (`validateNavigationItems`): a menu link may not use a
 * scheme that must never be rendered (`javascript:`, `data:`, `vbscript:`,
 * `file:`). `updateNavigation()` in `repo.ts` calls it, so every writer is
 * held to it. Plain module (no I/O): unit-tested in `navigation-rules.test.ts`.
 */

export const UNSAFE_MENU_HREF_MESSAGE = 'Een menulink gebruikt een niet-toegelaten schema.';

/** `true` when any `href` anywhere in the (raw, unvalidated) menu uses a refused scheme. */
export function hasUnsafeHref(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasUnsafeHref);
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([key, child]) =>
      key === 'href' && typeof child === 'string' ? isUnsafeUrl(child) : hasUnsafeHref(child),
    );
  }
  return false;
}

/** The Dutch message for the first problem in a menu, or `null` when it is fine. */
export function navigationRuleProblem(items: unknown): string | null {
  return hasUnsafeHref(items) ? UNSAFE_MENU_HREF_MESSAGE : null;
}
