import 'server-only';
import { z } from 'zod';
import {
  createLocation,
  deleteLocation,
  listLocations,
  updateLocation,
  type LocationInput,
} from '@/lib/booking/repo';
import { listServices } from '@/lib/booking/repo-services';
import { defineTool, type McpTool, type McpToolResult } from '../types';

/**
 * MCP tools for Beheer → Locaties and the read-only list of booking services,
 * split from `./offer.ts` (file size). Thin wrappers around `booking/repo.ts`:
 * the library keeps the permission check (`location.manage`, `service.read`),
 * the audit entry and the cache bust.
 */

const fail = (message: string): McpToolResult => ({ ok: false, message });
const done = (data: unknown): McpToolResult => ({ ok: true, data });

type LocationRow = Awaited<ReturnType<typeof listLocations>>[number];

function locationOut(location: LocationRow) {
  return {
    id: location.id,
    name: location.name,
    kind: location.kind,
    addressLines: location.addressLines,
    postalCode: location.postalCode,
    city: location.city,
    country: location.country,
    notes: location.notes,
    isDefault: location.isDefault,
    isActive: location.isActive,
    sortOrder: location.sortOrder,
  };
}

const locationFields = {
  name: z.string().describe('Name of the location (max 120).'),
  kind: z
    .enum(['studio', 'customer'])
    .describe(
      "studio = a place of the studio; customer = at the customer's address (Fit aan huis).",
    ),
  addressLines: z.array(z.string()).describe('Address lines, at most 4 of 200 characters.'),
  postalCode: z.string().describe('Postal code (max 20).'),
  city: z.string().describe('Municipality (max 120).'),
  country: z.string().describe('Two-letter country code, e.g. BE (stored uppercase).'),
  notes: z.string().nullable().describe('Notes, max 1000; null clears them.'),
  isDefault: z
    .boolean()
    .describe('The default location. Setting it clears the default of the others.'),
  isActive: z.boolean().describe('Active locations can be used by services and hours.'),
  sortOrder: z.number().int().describe('Order in lists, lower first.'),
};

function upperCountry<T extends { country?: string }>(input: T): T {
  return input.country === undefined ? input : { ...input, country: input.country.toUpperCase() };
}

const locationsList = defineTool({
  name: 'locations_list',
  title: 'List locations',
  description:
    'Lists the locations (studio and customer locations) used by services, hours and bookings.',
  scope: null,
  kind: 'read',
  input: z.object({
    includeInactive: z
      .boolean()
      .optional()
      .describe('Also list deactivated locations. Default false.'),
  }),
  run: async ({ includeInactive }) => {
    const locations = await listLocations({ includeInactive: includeInactive ?? false });
    return done({ locations: locations.map(locationOut) });
  },
});

const locationCreate = defineTool({
  name: 'location_create',
  title: 'Create a location',
  description:
    'Creates a location. Takes effect at once; only the name is required, the rest has defaults (kind studio, country BE, active).',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    ...locationFields,
    kind: locationFields.kind.optional(),
    addressLines: locationFields.addressLines.optional(),
    postalCode: locationFields.postalCode.optional(),
    city: locationFields.city.optional(),
    country: locationFields.country.optional(),
    notes: locationFields.notes.optional(),
    isDefault: locationFields.isDefault.optional(),
    isActive: locationFields.isActive.optional(),
    sortOrder: locationFields.sortOrder.optional(),
  }),
  run: async (input) => {
    const result = await createLocation(upperCountry(input) as LocationInput);
    if (!result.ok) return fail(result.message);
    return done(locationOut(result.data));
  },
});

const locationUpdate = defineTool({
  name: 'location_update',
  title: 'Update a location',
  description:
    'Updates a location. Takes effect at once; omitted fields keep their value, null clears notes.',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    locationId: z.string().describe('Id of the location (locations_list).'),
    name: locationFields.name.optional(),
    kind: locationFields.kind.optional(),
    addressLines: locationFields.addressLines.optional(),
    postalCode: locationFields.postalCode.optional(),
    city: locationFields.city.optional(),
    country: locationFields.country.optional(),
    notes: locationFields.notes.optional(),
    isDefault: locationFields.isDefault.optional(),
    isActive: locationFields.isActive.optional(),
    sortOrder: locationFields.sortOrder.optional(),
  }),
  run: async ({ locationId, ...changes }) => {
    const result = await updateLocation(
      locationId,
      upperCountry(changes) as Partial<LocationInput>,
    );
    if (!result.ok) return fail(result.message);
    return done(locationOut(result.data));
  },
});

const locationDeactivate = defineTool({
  name: 'location_deactivate',
  title: 'Deactivate a location',
  description:
    'Deactivates a location (it also stops being the default). Bookings that point at it keep it; it is not deleted and can be reactivated with location_reactivate.',
  scope: 'offer',
  kind: 'write',
  input: z.object({ locationId: z.string().describe('Id of the location (locations_list).') }),
  run: async ({ locationId }) => {
    const result = await deleteLocation(locationId);
    if (!result.ok) return fail(result.message);
    return done({ locationId, isActive: false });
  },
});

const locationReactivate = defineTool({
  name: 'location_reactivate',
  title: 'Reactivate a location',
  description: 'Makes a deactivated location active again. It does not become the default again.',
  scope: 'offer',
  kind: 'write',
  input: z.object({
    locationId: z.string().describe('Id of the location (locations_list with includeInactive).'),
  }),
  run: async ({ locationId }) => {
    const result = await updateLocation(locationId, { isActive: true });
    if (!result.ok) return fail(result.message);
    return done(locationOut(result.data));
  },
});

// ---------------------------------------------------------------------------
// Services (read only)
// ---------------------------------------------------------------------------

const servicesList = defineTool({
  name: 'services_list',
  title: 'List booking services',
  description:
    'Lists the booking services (duration, buffer, location, number of providers). Read only: services are written through offering_save (its variants own them), and a direct edit would be overwritten by the next offering save, so there is no service write tool.',
  scope: null,
  kind: 'read',
  input: z.object({
    includeInactive: z
      .boolean()
      .optional()
      .describe('Also list deactivated services. Default false.'),
  }),
  run: async ({ includeInactive }) => {
    const services = await listServices({ includeInactive: includeInactive ?? false });
    return done({
      services: services.map((service) => ({
        id: service.id,
        slug: service.slug,
        name: service.name,
        choiceLabel: service.choiceLabel,
        durationMinutes: service.durationMinutes,
        bufferAfterMinutes: service.bufferAfterMinutes,
        locationId: service.locationId,
        locationName: service.locationName,
        isActive: service.isActive,
        sortOrder: service.sortOrder,
        providerCount: service.providerCount,
      })),
    });
  },
});

export const locationTools: McpTool[] = [
  locationsList,
  locationCreate,
  locationUpdate,
  locationDeactivate,
  locationReactivate,
  servicesList,
];
