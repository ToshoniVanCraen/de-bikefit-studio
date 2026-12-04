/**
 * The decision of a refresh, from what production and staging look like:
 * the id mappings of services and locations, the settings that change, the
 * provider links, and the preview. Pure; refuses (fixed code) rather than
 * writing anything it cannot account for. `./sql-apply.ts` turns a plan into
 * statements.
 *
 * Rules (decided with the owner, 3 Dec 2026):
 *  - an export without any page refuses (a wrong or blank source must never wipe staging);
 *  - a service matches by `locale` + `slug`: it keeps its staging id and is
 *    updated; no match → created with production's id; staging-only services
 *    stay untouched;
 *  - a location matches by `name`, the same way; a name that is not unique on
 *    either side is ambiguous and refuses;
 *  - a new row takes production's id, which must not already be used by ANY
 *    staging row of that table (a collision refuses);
 *  - a reference that points at a row not in the export refuses instead of
 *    writing a dangling id;
 *  - settings: only keys that production has and the allowlist names; `seo`
 *    must be a JSON object (`allowIndexing` is forced false); staging-only keys
 *    are kept; nothing is deleted;
 *  - links: only when asked, only for NEWLY created services, only to providers
 *    that already offer at least one service; location null; never twice.
 */
import type {
  PlanResult,
  RefreshOptions,
  RefreshPlan,
  SourceSnapshot,
  TargetState,
} from './plan-types';
import {
  COPIED_TABLES,
  NEVER_COPY_SETTING_KEYS,
  SEO_SETTING_KEY,
  SETTINGS_ALLOWLIST,
} from './tables';
import type { RefreshPreview } from './types';

/** `slug` for the default locale, `slug (locale)` otherwise: the name admins and the audit log see. */
export function serviceLabel(locale: string, slug: string): string {
  return locale === 'nl' ? slug : `${slug} (${locale})`;
}

const settingLabel = (locale: string, key: string) => `${locale}:${key}`;
const sorted = (values: string[]) => [...values].sort((a, b) => a.localeCompare(b, 'en'));

function duplicates(values: string[]): boolean {
  return new Set(values).size !== values.length;
}

export function planRefresh(
  source: SourceSnapshot,
  target: TargetState,
  options: RefreshOptions,
): PlanResult {
  // A production export without a single page is a wrong or blank source, never a reason to wipe staging.
  if ((source.stats.cms_pages?.count ?? 0) === 0) return { ok: false, code: 'plan_source_empty' };

  // --- locations -----------------------------------------------------------
  if (duplicates(source.locations.map((l) => l.name))) {
    return { ok: false, code: 'plan_duplicate_location_source' };
  }
  if (duplicates(target.locations.map((l) => l.name))) {
    return { ok: false, code: 'plan_duplicate_location_target' };
  }
  const targetLocationByName = new Map(target.locations.map((l) => [l.name, l.id]));
  const targetLocationIds = new Set(target.locations.map((l) => l.id));
  const locationMap = [];
  for (const l of source.locations) {
    const match = targetLocationByName.get(l.name);
    if (match === undefined && targetLocationIds.has(l.id)) {
      return { ok: false, code: 'plan_id_collision_location' };
    }
    locationMap.push({
      oldId: l.id,
      newId: match ?? l.id,
      existing: match !== undefined,
      label: l.name,
    });
  }
  const matchedLocationNames = new Set(source.locations.map((l) => l.name));

  // --- services ------------------------------------------------------------
  const serviceKey = (locale: string, slug: string) => JSON.stringify([locale, slug]);
  if (duplicates(source.services.map((s) => serviceKey(s.locale, s.slug)))) {
    return { ok: false, code: 'plan_duplicate_service_source' };
  }
  const targetServiceByKey = new Map(
    target.services.map((s) => [serviceKey(s.locale, s.slug), s.id]),
  );
  const targetServiceIds = new Set(target.services.map((s) => s.id));
  const sourceLocationIds = new Set(source.locations.map((l) => l.id));
  const serviceMap = [];
  for (const s of source.services) {
    if (s.locationId !== null && !sourceLocationIds.has(s.locationId)) {
      return { ok: false, code: 'plan_location_ref_missing' };
    }
    const match = targetServiceByKey.get(serviceKey(s.locale, s.slug));
    if (match === undefined && targetServiceIds.has(s.id)) {
      return { ok: false, code: 'plan_id_collision_service' };
    }
    serviceMap.push({
      oldId: s.id,
      newId: match ?? s.id,
      existing: match !== undefined,
      label: serviceLabel(s.locale, s.slug),
    });
  }
  const sourceServiceIds = new Set(source.services.map((s) => s.id));
  for (const v of source.variants) {
    if (v.serviceId !== null && !sourceServiceIds.has(v.serviceId)) {
      return { ok: false, code: 'plan_variant_service_missing' };
    }
  }

  // --- settings ------------------------------------------------------------
  const allowed = new Set(SETTINGS_ALLOWLIST);
  for (const s of source.settings) {
    if (!allowed.has(s.key) || NEVER_COPY_SETTING_KEYS.includes(s.key)) {
      return { ok: false, code: 'plan_setting_not_allowed' };
    }
    if (s.key === SEO_SETTING_KEY && s.vtype !== 'object') {
      return { ok: false, code: 'plan_seo_not_object' };
    }
  }
  const targetSetting = new Map(
    target.settings.map((s) => [settingLabel(s.locale, s.key), s.vhash]),
  );
  const written = new Set(source.settings.map((s) => settingLabel(s.locale, s.key)));
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const s of source.settings) {
    const label = settingLabel(s.locale, s.key);
    (targetSetting.get(label) === s.vhash ? unchanged : changed).push(label);
  }
  const kept = target.settings
    .map((s) => settingLabel(s.locale, s.key))
    .filter((label) => !written.has(label));

  // --- provider links ------------------------------------------------------
  const created = serviceMap.filter((m) => !m.existing);
  const links = options.linkNewServices
    ? target.providers
        .filter((p) => p.offered > 0)
        .flatMap((p) =>
          created.map((m) => ({
            providerId: p.id,
            serviceId: m.newId,
            label: `${p.displayName} → ${m.label}`,
          })),
        )
    : [];

  // --- preview -------------------------------------------------------------
  const sourceKeys = new Set(source.services.map((s) => serviceKey(s.locale, s.slug)));
  const stagingOnlyServices = target.services
    .filter((s) => !sourceKeys.has(serviceKey(s.locale, s.slug)))
    .map((s) => serviceLabel(s.locale, s.slug));
  const sourceCounts: Record<string, number> = {};
  const currentCounts: Record<string, number> = {};
  for (const t of COPIED_TABLES) {
    sourceCounts[t.name] = source.stats[t.name]?.count ?? 0;
    currentCounts[t.name] = target.counts[t.name] ?? 0;
  }
  const preview: RefreshPreview = {
    source: sourceCounts,
    current: currentCounts,
    media: { files: source.blobs.length, bytes: source.blobs.reduce((n, b) => n + b.bytes, 0) },
    settings: { changed: sorted(changed), unchanged: sorted(unchanged), kept: sorted(kept) },
    services: {
      updated: sorted(serviceMap.filter((m) => m.existing).map((m) => m.label)),
      created: sorted(created.map((m) => m.label)),
      stagingOnly: sorted(stagingOnlyServices),
    },
    locations: {
      updated: sorted(locationMap.filter((m) => m.existing).map((m) => m.label)),
      created: sorted(locationMap.filter((m) => !m.existing).map((m) => m.label)),
      stagingOnly: sorted(
        target.locations.filter((l) => !matchedLocationNames.has(l.name)).map((l) => l.name),
      ),
    },
    providerLinks: sorted(links.map((l) => l.label)),
  };

  const plan: RefreshPlan = {
    serviceMap,
    locationMap,
    links,
    serviceKeys: source.services.map((s) => [s.locale, s.slug]),
    locationKeys: source.locations.map((l) => [l.name]),
    settingKeys: source.settings.map((s) => [s.locale, s.key]),
    preview,
  };
  return { ok: true, plan };
}
