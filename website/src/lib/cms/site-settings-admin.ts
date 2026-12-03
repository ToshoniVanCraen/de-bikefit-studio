import 'server-only';
import { eq } from 'drizzle-orm';
import { getCmsDb } from '@/db/cms';
import { cmsSiteSettings, DEFAULT_LOCALE } from '@/db/cms-schema';
import { requirePermission } from './auth';
import {
  defaultSiteSettings,
  isSiteSettingKey,
  parseSiteSetting,
  type SiteSettings,
} from './site-settings';

/**
 * Guarded, uncached read of a locale's site settings for a writer (the MCP
 * tools). The public reader `getSiteSettings()` (`content.ts`) is cached and
 * has no permission check; after a write from a route handler its tag is only
 * revalidated stale-while-revalidate, so a writer reading it back could see the
 * old values. Same result shape: defaults filled in for a missing key, a stored
 * value that no longer validates reads as the defaults of that key.
 */
export async function getSiteSettingsForEdit(
  locale: string = DEFAULT_LOCALE,
): Promise<SiteSettings> {
  await requirePermission('settings.read');
  const db = await getCmsDb();
  const rows = await db
    .select({ key: cmsSiteSettings.key, value: cmsSiteSettings.value })
    .from(cmsSiteSettings)
    .where(eq(cmsSiteSettings.locale, locale));

  const settings = defaultSiteSettings();
  for (const row of rows) {
    if (isSiteSettingKey(row.key)) assignSetting(settings, row.key, row.value);
  }
  return settings;
}

function assignSetting<K extends keyof SiteSettings>(
  settings: SiteSettings,
  key: K,
  value: unknown,
): void {
  settings[key] = parseSiteSetting(key, value);
}
