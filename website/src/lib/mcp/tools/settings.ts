import 'server-only';
import { z } from 'zod';
import { updateSiteSetting } from '@/lib/cms/repo';
import { getSiteSettingsForEdit } from '@/lib/cms/site-settings-admin';
import {
  mergeSettingValue,
  normalizeSettingPatch,
  siteSettingProblem,
} from '@/lib/cms/site-setting-rules';
import {
  defaultSiteSettings,
  SITE_SETTING_KEYS,
  siteSettingSchemas,
  type SiteSettingKey,
} from '@/lib/cms/site-settings';
import { describeSchema } from '../json-schema';
import { defineTool, type McpTool } from '../types';
import { fromRepo, localeInput, localeOrDefault, refuse } from './site-shared';

/**
 * Site settings, one JSON object per key. The write is `updateSiteSetting()`,
 * which RESETS THE WHOLE KEY to its defaults when it is given a value that does
 * not validate (seeds and scripts rely on that). The update tool therefore
 * never hands it anything it has not checked with `siteSettingProblem()`, the
 * check the admin's settings action uses too.
 */

/** What each key drives on the site, one line for an agent. */
const KEY_EXPLANATIONS: Readonly<Record<SiteSettingKey, string>> = {
  site: 'Site name, tagline (also the share image and the JSON-LD slogan), mission text and the logo (a media id).',
  contact:
    'MASTER of the copy tokens {{telefoon}}, {{telefoon-href}}, {{e-mail}} and {{adres}}: phone, e-mail, address, opening hours, website. Change it here, never retype it in page copy.',
  seo: 'Default meta title and description, the title template ("%s · …"), default share image, and allowIndexing (search engines may index the site; keep false on staging).',
  organization:
    'The Organization / LocalBusiness JSON-LD for search engines: schema.org type, sameAs links (the first instagram.com URL also drives the footer icon), price range, areas served, coordinates.',
  analytics:
    'Google Analytics: ga4PropertyId (numeric property for the admin statistics) and enabled (the tracking tag and cookie banner load only when true).',
  booking:
    'Booking rules: slot step, minimum notice, horizon, default buffer, cancel-until hours, time zone, and the intro and confirmation texts of the booking page.',
  business:
    'MASTER of the copy tokens {{bedrijf}}, {{zetel}}, {{kbo}} and {{btw}}: legal name, registered office, enterprise (KBO) number and VAT number, used by the legal pages, e-mails and JSON-LD.',
  rules:
    'MASTER of the copy tokens {{opvolging:volwassene}}, {{tweede-bezoek-gratis}} and {{cadeaubon-geldigheid}}: whole months (1 to 60) of follow-up, of the free second visit and of gift voucher validity.',
};

const keyInput = z
  .enum(SITE_SETTING_KEYS as [SiteSettingKey, ...SiteSettingKey[]])
  .describe('The settings group; setting_schema_get lists them with their fields.');

export const settingsTools: McpTool[] = [
  defineTool({
    name: 'settings_get',
    title: 'Get the site settings',
    description:
      'Returns every settings group (site, contact, seo, organization, analytics, booking, business, rules) of a language as stored, with defaults filled in for what was never set.',
    scope: null,
    kind: 'read',
    input: z.object({ locale: localeInput }),
    async run({ locale }) {
      const language = localeOrDefault(locale);
      return {
        ok: true,
        data: { locale: language, settings: await getSiteSettingsForEdit(language) },
      };
    },
  }),
  defineTool({
    name: 'setting_schema_get',
    title: 'Describe the settings groups',
    description:
      'Returns, per settings group, what it drives on the site, its JSON Schema and its defaults. Use it to know which fields setting_update accepts.',
    scope: null,
    kind: 'read',
    input: z.object({}),
    async run() {
      const defaults = defaultSiteSettings();
      return {
        ok: true,
        data: {
          keys: SITE_SETTING_KEYS.map((key) => ({
            key,
            drives: KEY_EXPLANATIONS[key],
            schema: describeSchema(siteSettingSchemas[key]),
            defaults: defaults[key],
          })),
        },
      };
    },
  }),
  defineTool({
    name: 'setting_update',
    title: 'Update a settings group',
    description:
      'Changes the given fields of one settings group; fields you omit keep their stored value, a list you give replaces the stored list. The whole group is checked first and nothing is saved when anything is wrong (unknown field names are refused, not ignored). Live on the website at once. Returns the stored group.',
    scope: 'settings',
    kind: 'write',
    input: z.object({
      key: keyInput,
      locale: localeInput,
      value: z
        .record(z.string(), z.unknown())
        .describe(
          'The fields to change, e.g. {"city": "Asse"}. Field names and types: see setting_schema_get.',
        ),
    }),
    async run({ key, locale, value }) {
      if (Object.keys(value).length === 0) return refuse('Give at least one field to change.');
      const language = localeOrDefault(locale);

      const current = (await getSiteSettingsForEdit(language))[key];
      const merged = mergeSettingValue(current, normalizeSettingPatch(key, value));
      const problem = siteSettingProblem(key, merged);
      if (problem) return refuse(problem);

      const result = await updateSiteSetting(language, key, merged);
      return result.ok
        ? { ok: true, data: { key, locale: language, value: result.data } }
        : fromRepo(result);
    },
  }),
];
