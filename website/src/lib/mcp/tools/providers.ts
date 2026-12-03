import 'server-only';
import { z } from 'zod';
import { checkAvailabilityExceptions, checkBusinessHours } from '@/lib/booking/availability-input';
import {
  createProvider,
  disconnectGoogle,
  getProvider,
  listProviders,
  setAvailabilityExceptions,
  setBusinessHours,
  setProviderServices,
  updateProvider,
  type ProviderDetail,
  type ProviderProfileInput,
  type ProviderSummary,
} from '@/lib/booking/repo';
import { todayYmd } from '@/lib/booking/time';
import { defineTool, type McpTool, type McpToolResult } from '../types';

/**
 * MCP tools for Beheer → Aanbieders (providers, their services, weekly hours,
 * date exceptions, Google disconnect). Thin wrappers around `booking/repo.ts`:
 * the library keeps the permission check (`provider.read` / `provider.manage`),
 * the audit entry and the cache bust.
 *
 * Output is built field by field, never spread from the row: a provider row
 * carries the Google tokens (encrypted) and the Google account, and the
 * personal data of staff (login e-mail, contact e-mail, phone) leaves only
 * through `provider_get` for a token with the `offer` scope.
 *
 * Not here, on purpose: creating a provider with a NEW login (it needs the
 * step-up and returns a temporary password) and connecting Google (a browser
 * redirect flow).
 */

const fail = (message: string): McpToolResult => ({ ok: false, message });
const done = (data: unknown): McpToolResult => ({ ok: true, data });

const iso = (value: Date | string | null): string | null =>
  value ? new Date(value).toISOString() : null;

/** What a provider list shows: the public profile and its subscriptions. No contact data. */
function summaryOut(provider: ProviderSummary) {
  return {
    id: provider.id,
    displayName: provider.displayName,
    bio: provider.bio,
    isActive: provider.isActive,
    accountActive: provider.userActive,
    sortOrder: provider.sortOrder,
    timezone: provider.timezone,
    defaultLocationId: provider.defaultLocationId,
    defaultLocationName: provider.defaultLocationName,
    googleConnected: provider.googleConnected,
    googleConnectedAt: iso(provider.googleConnectedAt),
    services: provider.services.map((service) => ({
      serviceId: service.serviceId,
      serviceName: service.serviceName,
      serviceActive: service.serviceActive,
      locationId: service.locationId,
    })),
  };
}

type HoursOut = {
  weekday: number;
  startMinute: number;
  endMinute: number;
  locationId: string | null;
};

const hoursOut = (rows: ProviderDetail['hours']): HoursOut[] =>
  rows.map((row) => ({
    weekday: row.weekday,
    startMinute: row.startMinute,
    endMinute: row.endMinute,
    locationId: row.locationId,
  }));

const exceptionsOut = (rows: ProviderDetail['exceptions'], withNotes: boolean) =>
  rows.map((row) => ({
    date: row.date,
    kind: row.kind,
    startMinute: row.startMinute,
    endMinute: row.endMinute,
    ...(withNotes ? { note: row.note } : {}),
  }));

const providerId = z.string().describe('Id of the provider (providers_list).');

const providersList = defineTool({
  name: 'providers_list',
  title: 'List providers',
  description:
    'Lists the providers (people who take appointments) with their public profile, whether they are active, whether Google Calendar is connected and the services they offer. No contact data; use provider_get for hours and exceptions.',
  scope: null,
  kind: 'read',
  input: z.object({
    includeInactive: z
      .boolean()
      .optional()
      .describe('Also list inactive providers. Default true, like the admin screen.'),
  }),
  run: async ({ includeInactive }) => {
    const providers = await listProviders({ includeInactive: includeInactive ?? true });
    return done({ providers: providers.map(summaryOut) });
  },
});

const providerGet = defineTool({
  name: 'provider_get',
  title: 'Get a provider',
  description:
    'Returns one provider with the profile, subscribed services, weekly hours (weekday 0 is Sunday, minutes since local midnight) and the exceptions from today onward. With the offer scope the result also holds `contact` (e-mail, phone, login e-mail, Google account) and the exception notes; without it those personal fields are left out.',
  scope: null,
  kind: 'read',
  input: z.object({ providerId }),
  run: async (input, context) => {
    const provider = await getProvider(input.providerId);
    if (!provider) return fail('Aanbieder niet gevonden.');
    const personal = context.scopes.has('offer');
    return done({
      ...summaryOut(provider),
      hours: hoursOut(provider.hours),
      exceptions: exceptionsOut(provider.exceptions, personal),
      ...(personal
        ? {
            contact: {
              name: provider.userName,
              loginEmail: provider.userEmail,
              contactEmail: provider.email,
              phone: provider.phone,
              googleEmail: provider.googleEmail,
            },
          }
        : {}),
    });
  },
});

const providerUpdate = defineTool({
  name: 'provider_update',
  title: 'Update a provider profile',
  description:
    'Updates the profile of a provider (name, bio, contact details, time zone, default location, active, order). Takes effect at once: an inactive provider cannot be booked. Omitted fields keep their value; null clears phone, email and defaultLocationId.',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    providerId,
    displayName: z.string().optional().describe('Name shown to visitors (max 120), not empty.'),
    bio: z.string().optional().describe('Short bio (max 2000).'),
    phone: z.string().nullable().optional().describe('Phone number (max 40); null clears it.'),
    email: z
      .string()
      .nullable()
      .optional()
      .describe('Public contact e-mail address; null or empty clears it.'),
    timezone: z.string().optional().describe('IANA time zone, e.g. Europe/Brussels.'),
    defaultLocationId: z
      .string()
      .nullable()
      .optional()
      .describe('Id of a location (locations_list); null clears it.'),
    isActive: z.boolean().optional().describe('Whether the provider can be booked.'),
    sortOrder: z.number().int().optional().describe('Order in lists, lower first.'),
  }),
  run: async ({ providerId: id, ...changes }) => {
    const result = await updateProvider(id, changes as Partial<ProviderProfileInput>);
    if (!result.ok) return fail(result.message);
    return done(summaryOut(result.data));
  },
});

const providerSetServices = defineTool({
  name: 'provider_set_services',
  title: 'Set the services of a provider',
  description:
    "FULL REPLACE of the services a provider offers: services not in the list are removed from the provider (an empty list removes all), at once. Existing bookings are not touched. Each row may name a location that overrides the service's default.",
  scope: 'offer',
  kind: 'write',
  input: z.object({
    providerId,
    services: z
      .array(
        z.object({
          serviceId: z.string().describe('Id of a service (services_list).'),
          locationId: z
            .string()
            .nullable()
            .optional()
            .describe('Location for this provider and service; null or omitted uses the default.'),
        }),
      )
      .describe('Every service the provider should offer afterwards.'),
  }),
  run: async ({ providerId: id, services }) => {
    const result = await setProviderServices(
      id,
      services.map((service) => ({
        serviceId: service.serviceId,
        locationId: service.locationId ?? null,
      })),
    );
    if (!result.ok) return fail(result.message);
    return done({ providerId: id, serviceCount: new Set(services.map((s) => s.serviceId)).size });
  },
});

const providerSetHours = defineTool({
  name: 'provider_set_hours',
  title: 'Set the weekly hours of a provider',
  description:
    'FULL REPLACE of the weekly opening hours of a provider, at once: ranges not in the list are removed (an empty list closes the provider all week) and the available slots change immediately. Several ranges per weekday are fine but may not overlap.',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    providerId,
    hours: z
      .array(
        z.object({
          weekday: z.number().int().describe('0 = Sunday, 1 = Monday, … 6 = Saturday.'),
          startMinute: z
            .number()
            .int()
            .describe('Start in minutes since local midnight, 0 to 1439 (540 is 09:00).'),
          endMinute: z
            .number()
            .int()
            .describe(
              'End in minutes since local midnight, after the start, at most 1440 (1020 is 17:00).',
            ),
          locationId: z
            .string()
            .nullable()
            .optional()
            .describe(
              'Where the provider is in this range; null or omitted is the default location.',
            ),
        }),
      )
      .describe('At most 70 ranges.'),
  }),
  run: async ({ providerId: id, hours }) => {
    const checked = checkBusinessHours(hours);
    if (!checked.ok) return fail(checked.message);
    const result = await setBusinessHours(id, checked.rows);
    if (!result.ok) return fail(result.message);
    return done({ providerId: id, hours: hoursOut(result.data) });
  },
});

const providerSetExceptions = defineTool({
  name: 'provider_set_exceptions',
  title: 'Set the date exceptions of a provider',
  description:
    'FULL REPLACE of the exceptions from today onward (closed days or extra open ranges), at once; exceptions of past dates are kept as history. Rows with a date in the past are REJECTED, like in the admin. A closed row without hours closes the whole day.',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    providerId,
    exceptions: z
      .array(
        z.object({
          date: z.string().describe('Date as YYYY-MM-DD, today or later.'),
          kind: z
            .enum(['closed', 'open'])
            .describe('closed = not available; open = an extra range (needs hours).'),
          startMinute: z
            .number()
            .int()
            .nullable()
            .optional()
            .describe('Start in minutes since local midnight; give both hours or neither.'),
          endMinute: z
            .number()
            .int()
            .nullable()
            .optional()
            .describe('End in minutes since local midnight, after the start.'),
          note: z.string().nullable().optional().describe('Short note (max 300).'),
        }),
      )
      .describe('At most 500 exceptions.'),
  }),
  run: async ({ providerId: id, exceptions }) => {
    const checked = checkAvailabilityExceptions(exceptions, todayYmd());
    if (!checked.ok) return fail(checked.message);
    const result = await setAvailabilityExceptions(id, checked.rows);
    if (!result.ok) return fail(result.message);
    return done({ providerId: id, exceptions: exceptionsOut(result.data, true) });
  },
});

const providerGoogleDisconnect = defineTool({
  name: 'provider_google_disconnect',
  title: 'Disconnect Google Calendar of a provider',
  description:
    "Revokes and forgets the Google Calendar connection of a provider, at once: new bookings no longer create calendar events and the provider's Google busy times stop blocking slots. Connecting again is only possible in the browser (Beheer → Aanbieders), not through this API.",
  scope: 'offer',
  kind: 'write',
  input: z.object({ providerId }),
  run: async ({ providerId: id }) => {
    const result = await disconnectGoogle(id);
    if (!result.ok) return fail(result.message);
    return done({ providerId: id, googleConnected: false });
  },
});

const providerCreateForUser = defineTool({
  name: 'provider_create_for_user',
  title: 'Make an existing user a provider',
  description:
    'Links an EXISTING user account (users_list needs the insight scope) to a new provider profile; the account and its role are not changed. It cannot create a new login: that needs the identity step-up in the browser. The provider starts with no services or hours.',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    userId: z.string().describe('Id of an existing user who is not a provider yet.'),
    displayName: z
      .string()
      .optional()
      .describe('Name shown to visitors; defaults to the name of the user.'),
    defaultLocationId: z
      .string()
      .nullable()
      .optional()
      .describe('Id of a location (locations_list).'),
  }),
  run: async ({ userId, displayName, defaultLocationId }) => {
    // Only the "existing user" path of `createProvider`: it neither needs the step-up nor returns a password.
    const result = await createProvider({
      userId,
      displayName: displayName || undefined,
      defaultLocationId: defaultLocationId ?? null,
    });
    if (!result.ok) return fail(result.message);
    return done(summaryOut(result.data.provider));
  },
});

export const providersTools: McpTool[] = [
  providersList,
  providerGet,
  providerUpdate,
  providerSetServices,
  providerSetHours,
  providerSetExceptions,
  providerGoogleDisconnect,
  providerCreateForUser,
];
