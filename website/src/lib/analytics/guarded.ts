import 'server-only';
import { requirePermission } from '@/lib/cms/auth';
import { getAnalyticsOverview, type AnalyticsOverview } from './ga4';
import { getAnalyticsDeepDive, type AnalyticsDeepDive } from './ga4-deep-dive';
import type { DeepDivePeriod } from './deep-dive-shape';

/**
 * The analytics readers have no permission check of their own (the admin page
 * gates on `analytics.read`, admins only). A caller that is not that page (the
 * MCP tools) goes through these. Both answer `{ connected: false, … }` when GA4
 * is not configured and never throw for that.
 */

export async function readAnalyticsOverview(): Promise<AnalyticsOverview> {
  await requirePermission('analytics.read');
  return getAnalyticsOverview();
}

export async function readAnalyticsDeepDive(period: DeepDivePeriod): Promise<AnalyticsDeepDive> {
  await requirePermission('analytics.read');
  return getAnalyticsDeepDive(period);
}
