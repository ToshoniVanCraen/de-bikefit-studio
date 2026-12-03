import 'server-only';
import { z } from 'zod';
import { DEFAULT_LOCALE } from '@/db/cms-schema';
import {
  DEEP_DIVE_PERIODS,
  parsePeriod,
  type DeepDivePeriod,
} from '@/lib/analytics/deep-dive-shape';
import { readAnalyticsDeepDive, readAnalyticsOverview } from '@/lib/analytics/guarded';
import { API_TOKEN_SCOPES, type ApiTokenScope } from '@/lib/cms/api-token-scopes';
import { BLOCK_TYPES, NAVIGATION_KEYS } from '@/lib/cms/blocks';
import { listMfaEnrolledUserIds } from '@/lib/cms/mfa/manage';
import { listPageLocales } from '@/lib/cms/repo-admin';
import { getAdminStats, listAuditLog, listCmsUsers, listPages } from '@/lib/cms/repo';
import { getSiteSettingsForEdit } from '@/lib/cms/site-settings-admin';
import { SITE_SETTING_KEYS } from '@/lib/cms/site-settings';
import { defineTool, type McpTool } from '../types';

/**
 * Orientation and read-only insight. `site_overview` is for any token and holds
 * no personal data; the audit log, the user list and Google Analytics need the
 * `insight` scope. Analytics readers carry no permission check of their own, so
 * they are reached through `analytics/guarded.ts`.
 */

const SCOPE_MEANING: Readonly<Record<ApiTokenScope, string>> = {
  content:
    'Create, edit and delete draft pages and blocks; upload media, set alt text, delete and restore media. Drafts are not visible on the website.',
  publish:
    'Publish and unpublish pages, delete a published page, change the slug of a published page, edit menus and redirects. Everything here is live at once.',
  settings: 'Change the site settings (contact, SEO, business identity, rules, booking rules).',
  offer: 'Manage the offer (prices), locations, and providers with their hours and exceptions.',
  bookings: "Read and handle bookings and reviews. Gives access to customers' personal data.",
  insight: 'Read the audit log, Google Analytics and the user list.',
};

const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;

/** `7`, `28` or `90`: the periods the admin's analytics page offers (`DEEP_DIVE_PERIODS`). */
const periodInput = z.union(
  DEEP_DIVE_PERIODS.map((days) => z.literal(days)) as unknown as [
    z.ZodLiteral<DeepDivePeriod>,
    z.ZodLiteral<DeepDivePeriod>,
    ...Array<z.ZodLiteral<DeepDivePeriod>>,
  ],
);

export const insightTools: McpTool[] = [
  defineTool({
    name: 'site_overview',
    title: 'Site overview',
    description:
      'A compact orientation: site name, languages, page counts by status, the available block types, the menus and settings groups, and which scopes this token has with what each allows. Contains no personal data. Call it first.',
    scope: null,
    kind: 'read',
    input: z.object({}),
    async run(_input, context) {
      const [stats, locales, settings] = await Promise.all([
        getAdminStats(),
        listPageLocales(),
        getSiteSettingsForEdit(DEFAULT_LOCALE),
      ]);
      const pageLists = await Promise.all(locales.map((locale) => listPages(locale)));
      const pagesByLocale = Object.fromEntries(
        locales.map((locale, index) => {
          const counts: Record<string, number> = {};
          for (const page of pageLists[index]) counts[page.status] = (counts[page.status] ?? 0) + 1;
          return [locale, counts];
        }),
      );
      return {
        ok: true,
        data: {
          site: { name: settings.site.name, tagline: settings.site.tagline },
          defaultLocale: DEFAULT_LOCALE,
          locales,
          counts: stats,
          pagesByStatus: pagesByLocale,
          blockTypes: [...BLOCK_TYPES],
          menus: [...NAVIGATION_KEYS],
          settingKeys: [...SITE_SETTING_KEYS],
          token: {
            scopes: API_TOKEN_SCOPES.filter((scope) => context.scopes.has(scope)).map((scope) => ({
              scope,
              allows: SCOPE_MEANING[scope],
            })),
            withoutScope:
              'Reading non-personal site data: pages, blocks, block types, media list, menus, settings, redirects, offer, locations, services and provider profiles.',
            neverThroughAnAgent:
              'Creating users or tokens, roles, passwords, MFA, the e-mail service key and sender addresses, and the Google connection stay with a person in the admin.',
          },
        },
      };
    },
  }),
  defineTool({
    name: 'audit_list',
    title: 'List the audit log',
    description:
      'Returns the most recent audit entries (who changed what, newest first). Entries carry the e-mail address of the admin or the agent token that acted. No filters or paging: raise limit to see further back.',
    scope: 'insight',
    kind: 'read',
    input: z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(AUDIT_MAX_LIMIT)
        .optional()
        .describe(`How many entries, default ${AUDIT_DEFAULT_LIMIT}, at most ${AUDIT_MAX_LIMIT}.`),
    }),
    async run({ limit }) {
      const count = Math.min(Math.max(limit ?? AUDIT_DEFAULT_LIMIT, 1), AUDIT_MAX_LIMIT);
      const rows = await listAuditLog(count);
      return {
        ok: true,
        data: {
          entries: rows.map((row) => ({
            id: row.id,
            at: row.createdAt.toISOString(),
            user: row.userEmail,
            action: row.action,
            entityType: row.entityType,
            entityId: row.entityId,
            summary: row.summary,
            metadata: row.metadata,
          })),
        },
      };
    },
  }),
  defineTool({
    name: 'users_list',
    title: 'List the admin users',
    description:
      'Lists the people who can sign in to the admin: name, e-mail, role, whether the account is active and whether two-step login is set up. Read only: users cannot be created or changed through the API.',
    scope: 'insight',
    kind: 'read',
    input: z.object({}),
    async run() {
      const [users, enrolled] = await Promise.all([listCmsUsers(), listMfaEnrolledUserIds()]);
      return {
        ok: true,
        data: {
          users: users.map((user) => ({
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            isActive: user.isActive,
            mfaEnrolled: enrolled.has(user.id),
            lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
          })),
        },
      };
    },
  }),
  defineTool({
    name: 'analytics_overview',
    title: 'Analytics overview',
    description:
      'Visitors, sessions and page views of the last full days with the top pages and sources, from Google Analytics. Returns {connected:false, reason, message} when Google Analytics is not set up.',
    scope: 'insight',
    kind: 'read',
    input: z.object({}),
    async run() {
      return { ok: true, data: await readAnalyticsOverview() };
    },
  }),
  defineTool({
    name: 'analytics_deep_dive',
    title: 'Analytics deep dive',
    description:
      'Totals compared with the previous period, daily series, top pages, channels, sources and devices for the last 7, 28 or 90 full days, from Google Analytics. Returns {connected:false, reason, message} when Google Analytics is not set up.',
    scope: 'insight',
    kind: 'read',
    input: z.object({
      period: periodInput
        .optional()
        .describe(
          `Number of days: ${DEEP_DIVE_PERIODS.join(', ')}. Default ${parsePeriod(undefined)}.`,
        ),
    }),
    async run({ period }) {
      return { ok: true, data: await readAnalyticsDeepDive(period ?? parsePeriod(undefined)) };
    },
  }),
];
