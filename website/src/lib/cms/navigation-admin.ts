import 'server-only';
import { and, eq } from 'drizzle-orm';
import { getCmsDb } from '@/db/cms';
import { cmsNavigation } from '@/db/cms-schema';
import { validateNavigationItems, type NavigationItem, type NavigationKey } from './blocks';
import { requirePermission } from './auth';

/**
 * Guarded, uncached read of one menu for a writer (the MCP tools). The public
 * reader `getNavigation()` (`content.ts`) is cached and has no permission
 * check; after a write from a route handler its tag is only revalidated
 * stale-while-revalidate, so a writer reading it back could see the old menu.
 * Returns `[]` for a menu that is unset or no longer validates, like the
 * public reader.
 */
export async function getNavigationForEdit(
  locale: string,
  key: NavigationKey,
): Promise<NavigationItem[]> {
  await requirePermission('navigation.read');
  const db = await getCmsDb();
  const [row] = await db
    .select({ items: cmsNavigation.items })
    .from(cmsNavigation)
    .where(and(eq(cmsNavigation.locale, locale), eq(cmsNavigation.menuKey, key)))
    .limit(1);
  if (!row) return [];
  const parsed = validateNavigationItems(row.items);
  return parsed.ok ? parsed.items : [];
}
