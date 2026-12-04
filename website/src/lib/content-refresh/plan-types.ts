/**
 * What the engine reads before it writes (`./sql-read.ts`) and what it decides
 * from that (`./plan.ts`). Pure types, plus the fixed codes of a refused plan.
 */
import type { RefreshPreview } from './types';

/** Digest and size of one copied table on one side. */
export type TableStats = { count: number; hash: string };

/** Production, read in ONE snapshot through the `content_export` views. */
export type SourceSnapshot = {
  stats: Record<string, TableStats>;
  /** `jsonb_agg` text per table (not for the blobs); empty for a dry run. */
  rows: Record<string, string>;
  services: { id: string; locale: string; slug: string; locationId: string | null }[];
  locations: { id: string; name: string }[];
  variants: { offeringId: string; audience: string; serviceId: string | null }[];
  settings: { locale: string; key: string; vtype: string | null; vhash: string }[];
  blobs: { mediaId: string; bytes: number }[];
};

/** Staging, read under the lock just before the batch. */
export type TargetState = {
  counts: Record<string, number>;
  services: { id: string; locale: string; slug: string }[];
  locations: { id: string; name: string }[];
  providers: { id: string; displayName: string; offered: number }[];
  settings: { locale: string; key: string; vhash: string }[];
};

export type RefreshOptions = { linkNewServices: boolean };

/** `oldId` is production's id, `newId` the id the row has on staging. */
export type IdMapping = { oldId: string; newId: string; existing: boolean; label: string };

export type ProviderLink = { providerId: string; serviceId: string; label: string };

export type RefreshPlan = {
  serviceMap: IdMapping[];
  locationMap: IdMapping[];
  links: ProviderLink[];
  /** Natural keys of the production rows, for the key-filtered hashes on staging. */
  serviceKeys: [string, string][];
  locationKeys: [string][];
  settingKeys: [string, string][];
  /** What the preview shows and the audit row records. */
  preview: RefreshPreview;
};

/** A plan that refuses to write, with a fixed code (never content). */
export const PLAN_REFUSALS = [
  'plan_source_empty',
  'plan_duplicate_service_source',
  'plan_duplicate_location_source',
  'plan_duplicate_location_target',
  'plan_location_ref_missing',
  'plan_variant_service_missing',
  'plan_id_collision_service',
  'plan_id_collision_location',
  'plan_setting_not_allowed',
  'plan_seo_not_object',
] as const;

export type PlanRefusal = (typeof PLAN_REFUSALS)[number];

export type PlanResult = { ok: true; plan: RefreshPlan } | { ok: false; code: PlanRefusal };

/** Every fixed code the engine can end a run with, besides success. */
export const ENGINE_FAILURES = [
  ...PLAN_REFUSALS,
  'locked',
  'source_unreadable',
  'source_changed',
  'target_unreadable',
  'batch_too_large',
  'verify_failed',
  'apply_failed',
  'no_backup',
] as const;

export type EngineFailureCode = (typeof ENGINE_FAILURES)[number];
