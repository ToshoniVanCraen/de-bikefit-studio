/**
 * Shapes shared by the "refresh staging from production" engine
 * (`./repo.ts`), its server actions and the admin page `/admin/onderhoud`
 * (`docs/staging-content-refresh.md`). Pure and client-safe: counts and names
 * only, never content, never personal data.
 */

/** Why the refresh is not available in this environment; decided by `./guard.ts` before any database work. */
export const REFRESH_REFUSALS = [
  'not_preview',
  'not_staging_branch',
  'source_missing',
  'target_missing',
  'same_host',
  'unexpected_target_host',
] as const;

export type RefreshRefusal = (typeof REFRESH_REFUSALS)[number];

/** Rows per copied table, keyed by table name (`cms_pages`, …). */
export type TableCounts = Record<string, number>;

/** What a refresh would do; shown before the admin confirms. Read-only to produce. */
export type RefreshPreview = {
  /** Rows on production, per copied table. */
  source: TableCounts;
  /** Rows on staging now, per copied table. */
  current: TableCounts;
  media: { files: number; bytes: number };
  settings: {
    /** `locale:key` pairs that exist on production, are on the allowlist and differ from staging. */
    changed: string[];
    /** Allowlisted `locale:key` pairs that are already equal. */
    unchanged: string[];
    /** `locale:key` pairs on staging that the refresh leaves alone (not on production, or never copied). */
    kept: string[];
  };
  services: { updated: string[]; created: string[]; stagingOnly: string[] };
  locations: { updated: string[]; created: string[]; stagingOnly: string[] };
  /** `provider display name → service slug` links the option "link new services" would add. */
  providerLinks: string[];
};

/** What a refresh did. */
export type RefreshSummary = {
  backupId: string;
  applied: TableCounts;
  media: { files: number; bytes: number };
  settingsWritten: string[];
  services: { updated: string[]; created: string[] };
  locations: { updated: string[]; created: string[] };
  providerLinksAdded: string[];
  durationMs: number;
};

export type ContentBackupItem = {
  id: string;
  /** ISO 8601. */
  createdAt: string;
  /** The admin who ran the refresh, or null when that account is gone. */
  createdByEmail: string | null;
  counts: TableCounts;
  media: { files: number; bytes: number };
};

export type RestoreSummary = {
  backupId: string;
  restored: TableCounts;
  /** Services and locations the refresh had created: removed when unreferenced, otherwise switched off. */
  servicesRemoved: string[];
  servicesDeactivated: string[];
  locationsRemoved: string[];
  locationsDeactivated: string[];
  durationMs: number;
};

/** The page's view of this environment. */
export type RefreshAvailability =
  | { available: true; sourceHost: string; targetHost: string }
  | { available: false; reason: RefreshRefusal };
