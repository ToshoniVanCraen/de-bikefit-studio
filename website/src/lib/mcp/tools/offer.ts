import 'server-only';
import { z } from 'zod';
import { OFFER_CATEGORIES, offerPagePath } from '@/lib/offers/catalogue';
import { OFFERING_BOOKING_MODES, OFFERING_VARIANT_MODES } from '@/lib/offers/offering';
import { OFFERING_AUDIENCES } from '@/lib/offers/offering-audience';
import { OFFERING_RANGES } from '@/lib/offers/offering-form-rules';
import {
  mergeOfferingSave,
  offeringToSaveShape,
  type OfferingContentPatch,
  type OfferingSaveShape,
  type OfferingSettingsPatch,
} from '@/lib/offers/offering-patch';
import {
  createOffering,
  deleteOffering,
  getOfferingForAdmin,
  listOfferingsForAdmin,
  updateOffering,
} from '@/lib/offers/repo';
import { defineTool, type McpTool, type McpToolResult } from '../types';
import { locationTools } from './offer-locations';

/**
 * MCP tools for Beheer → Aanbod (the offer); the locations and the service
 * list are in `./offer-locations.ts` and join `offerTools` below. Thin
 * wrappers around the library functions the admin's server actions call
 * (`src/lib/offers/repo.ts`): the library keeps the permission check
 * (`offering.manage`), the audit entry and the cache bust. The offering save
 * shares its couplings with the admin form (`offering-form-rules.ts`).
 */

const fail = (message: string): McpToolResult => ({ ok: false, message });
const done = (data: unknown): McpToolResult => ({ ok: true, data });
const none = z.object({});

// ---------------------------------------------------------------------------
// Offerings
// ---------------------------------------------------------------------------

const imagePatch = z
  .object({
    mediaId: z
      .string()
      .nullable()
      .optional()
      .describe('Id of a media item (media_list). Replaces a url; null clears it.'),
    url: z
      .string()
      .nullable()
      .optional()
      .describe(
        'A path of an asset outside the media library, e.g. /brand/fit.jpg. Used only when there is no mediaId.',
      ),
    alt: z.string().optional().describe('Alt text of the image (Dutch).'),
  })
  .describe(
    'The offering photograph. Omit to keep it; give mediaId: null and url: null to remove it.',
  );

const contentPatch = z
  .object({
    title: z.string().optional().describe('Title, at most 120 characters. Required when creating.'),
    slug: z
      .string()
      .optional()
      .describe(
        'Last part of /aanbod/<slug>: lowercase letters, digits and hyphens. On create it defaults to the slug of the title; changing it changes the live URL.',
      ),
    category: z
      .enum(OFFER_CATEGORIES)
      .optional()
      .describe('Group on the overview. Default bikefit on create.'),
    sortOrder: z
      .number()
      .int()
      .min(OFFERING_RANGES.sortOrder.min)
      .max(OFFERING_RANGES.sortOrder.max)
      .optional()
      .describe('Position inside its category, 0 to 999, lower first.'),
    summary: z
      .string()
      .optional()
      .describe('One or two sentences for the overview card (max 300).'),
    intro: z.string().optional().describe('Introduction on the offer page (max 1000).'),
    goal: z.string().optional().describe('"Doel" (max 300).'),
    contents: z
      .array(z.string())
      .optional()
      .describe(
        '"Inhoud", one item per entry (max 20 of 300 characters). Replaces the whole list.',
      ),
    extras: z
      .array(z.string())
      .optional()
      .describe('"Mogelijke extra\'s", one item per entry (max 20). Replaces the whole list.'),
    extrasNote: z.string().optional().describe('Note under the extras (max 300).'),
    duration: z
      .string()
      .optional()
      .describe(
        'Free-text duration, public only for an offering that is asked for (bookingMode enquiry). Max 120.',
      ),
    priceText: z
      .string()
      .optional()
      .describe(
        'Free-text price, public only for an offering that is asked for (bookingMode enquiry). Max 120.',
      ),
    ctaLabel: z
      .string()
      .optional()
      .describe('Text of the booking button; empty uses the default (max 80).'),
    image: imagePatch.optional(),
    metaDescription: z.string().optional().describe('SEO meta description (max 320).'),
  })
  .describe(
    'The copy of the offering, in Dutch. Omitted fields keep their value. Use copy tokens such as {{prijs:<slug>:<audience>}} instead of typing a price or duration in the text.',
  );

const servicePatch = z
  .object({
    durationMinutes: z
      .number()
      .int()
      .min(OFFERING_RANGES.durationMinutes.min)
      .max(OFFERING_RANGES.durationMinutes.max)
      .describe('Appointment length in minutes, 5 to 720.'),
    bufferAfterMinutes: z
      .number()
      .int()
      .min(OFFERING_RANGES.bufferMinutes.min)
      .max(OFFERING_RANGES.bufferMinutes.max)
      .nullable()
      .optional()
      .describe(
        'Minutes blocked after the appointment, 0 to 240; null uses the default of the booking rules.',
      ),
    locationId: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Id of a location (locations_list); null uses the default location of the provider.',
      ),
  })
  .nullable()
  .optional()
  .describe(
    "The booking facts written to the variant's service. Required for every variant when bookingMode is direct. Omitted keeps the current facts; null gives none.",
  );

const variantPatch = z.object({
  audience: z
    .enum(OFFERING_AUDIENCES)
    .describe('single option: all. Split by audience: adult and youth (Jeugd – eenmalig).'),
  serviceId: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Existing booking service of this variant (services_list). Omit to keep the current one; null makes a new one on the first save with service facts.',
    ),
  priceCents: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe(
      'Public price in cents (27500 is EUR 275). At least 1, at most 1000000. null means "Prijs op aanvraag". Omit to keep.',
    ),
  service: servicePatch,
});

const addonOptionPatch = z.object({
  key: z
    .string()
    .optional()
    .describe(
      'Stable key of an existing choice (from offering_get). Give it back so renaming the label keeps bookings and copy tokens working; omit for a new choice.',
    ),
  label: z.string().describe('Name of the choice (max 60). An empty name drops the row.'),
  minutes: z
    .number()
    .int()
    .min(OFFERING_RANGES.addonMinutes.min)
    .max(OFFERING_RANGES.addonMinutes.max)
    .describe('Minutes this choice adds to the appointment.'),
  priceCents: z.number().int().describe('Price of this choice in cents, at least 1.'),
});

const settingsPatch = z
  .object({
    isListed: z
      .boolean()
      .optional()
      .describe('Shown on the website. A new offering is hidden unless you set this to true.'),
    bookingMode: z
      .enum(OFFERING_BOOKING_MODES)
      .optional()
      .describe(
        'direct = booked online through /afspraak; enquiry = visitors fill in the enquiry form. Required when creating.',
      ),
    variantMode: z
      .enum(OFFERING_VARIANT_MODES)
      .optional()
      .describe(
        'single = one option (variant all); audience = Volwassene (adult) and Jeugd – eenmalig (youth). Required when creating. Changing it requires variants.',
      ),
    variants: z
      .array(variantPatch)
      .optional()
      .describe(
        'Exactly the audiences of variantMode. Replaces the list; inside a variant an omitted field keeps the current value of that audience.',
      ),
    isAddon: z
      .boolean()
      .optional()
      .describe('Can be ticked as an extra when booking another offering.'),
    soldAlone: z
      .boolean()
      .optional()
      .describe(
        'Can also be booked on its own. Only meaningful for an extra: an offering that is no extra is always sold alone.',
      ),
    addonMinutes: z
      .number()
      .int()
      .min(OFFERING_RANGES.addonMinutes.min)
      .max(OFFERING_RANGES.addonMinutes.max)
      .nullable()
      .optional()
      .describe(
        'Minutes an extra adds, 5 to 720. Only for an extra without choices; cleared when the offering is no extra.',
      ),
    addonIds: z
      .array(z.string())
      .optional()
      .describe(
        'Ids of the extras (offerings with isAddon) a visitor may add to this offering, at most 12. Replaces the whole list.',
      ),
    addonOptions: z
      .array(addonOptionPatch)
      .optional()
      .describe(
        'Choices within an extra, at most 4. Replaces the whole list; cleared when the offering is no extra.',
      ),
  })
  .describe('How the offering is shown and booked. Omitted fields keep their value.');

const saveInput = z.object({
  offeringId: z
    .string()
    .optional()
    .describe('Id of the offering to update (offerings_list). Omit to create a new offering.'),
  content: contentPatch.optional(),
  settings: settingsPatch.optional(),
});

function toImage(image: { mediaId: string | null; url: string | null; alt: string }) {
  return { mediaId: image.mediaId, url: image.url, alt: image.alt };
}

const offeringsList = defineTool({
  name: 'offerings_list',
  title: 'List offerings',
  description:
    'Lists every offering of the offer (Aanbod), shown or hidden, with its category, booking mode, status and the price per variant in cents. Use offering_get for the full content of one.',
  scope: null,
  kind: 'read',
  input: none,
  run: async () => {
    const overview = await listOfferingsForAdmin();
    return done({
      offerings: overview.offerings.map((offering) => ({
        id: offering.id,
        slug: offering.content.slug,
        title: offering.content.title,
        category: offering.content.category,
        sortOrder: offering.content.sortOrder,
        isListed: offering.settings.isListed,
        bookingMode: offering.settings.bookingMode,
        variantMode: offering.settings.variantMode,
        status: offering.resolved.status,
        isAddon: offering.settings.isAddon,
        variants: offering.settings.variants.map((variant) => ({
          audience: variant.audience,
          priceCents: variant.priceCents,
        })),
      })),
    });
  },
});

const offeringGet = defineTool({
  name: 'offering_get',
  title: 'Get an offering',
  description:
    'Returns one offering: `content` and `settings` are in exactly the shape offering_save accepts (read, change, save), plus its public path, status, the services behind its variants and the offerings that can be linked as extras.',
  scope: null,
  kind: 'read',
  input: z.object({ offeringId: z.string().describe('Id of the offering (offerings_list).') }),
  run: async ({ offeringId }) => {
    const found = await getOfferingForAdmin(offeringId);
    if (!found) return fail('Dit aanbod bestaat niet (meer).');
    const { offering, services, offerings } = found;
    const shape = offeringToSaveShape(offering, services);
    return done({
      id: offering.id,
      path: offering.path,
      updatedAt: offering.updatedAt,
      status: offering.resolved.status,
      content: { ...shape.content, image: toImage(shape.content.image) },
      settings: shape.settings,
      variantServices: offering.settings.variants.map((variant) => {
        const service = services.find((entry) => entry.id === variant.serviceId);
        return {
          audience: variant.audience,
          serviceId: variant.serviceId,
          serviceName: service?.name ?? null,
          serviceActive: service?.isActive ?? null,
          providerNames: service?.providerNames ?? [],
        };
      }),
      addonCandidates: offerings
        .filter((entry) => entry.settings.isAddon && entry.id !== offering.id)
        .map((entry) => ({ id: entry.id, title: entry.content.title })),
    });
  },
});

const offeringSave = defineTool({
  name: 'offering_save',
  title: 'Create or update an offering',
  description:
    'Creates (no offeringId) or updates an offering. LIVE AT ONCE: there is no draft, a listed offering changes on the website, in the booking widget and in e-mails immediately; a save with service facts also writes the booking services behind its variants. Read the current state with offering_get first; omitted fields keep their value, lists are replaced as a whole. Prices are in cents.',
  scope: 'offer',
  kind: 'write',
  input: saveInput,
  run: async (input) => {
    let current: OfferingSaveShape | null = null;
    if (input.offeringId) {
      const found = await getOfferingForAdmin(input.offeringId);
      if (!found) return fail('Dit aanbod bestaat niet (meer).');
      current = offeringToSaveShape(found.offering, found.services);
    }
    const merged = mergeOfferingSave(current, {
      content: input.content as OfferingContentPatch | undefined,
      settings: input.settings as OfferingSettingsPatch | undefined,
    });
    if (!merged.ok) return fail(merged.message);

    const result = input.offeringId
      ? await updateOffering(input.offeringId, merged.data)
      : await createOffering(merged.data);
    if (!result.ok) return fail(result.message);
    return done({
      id: result.data.id,
      slug: result.data.slug,
      path: offerPagePath(result.data.slug),
      created: !input.offeringId,
      live: merged.data.settings.isListed,
    });
  },
});

const offeringDelete = defineTool({
  name: 'offering_delete',
  title: 'Delete an offering',
  description:
    'Permanently deletes an offering: it disappears from the website at once, its variants go with it, and the booking services behind it are deactivated unless another offering still uses them (existing bookings and provider subscriptions are kept). It cannot be undone.',
  scope: 'offer',
  kind: 'destructive',
  input: z.object({
    offeringId: z.string().describe('Id of the offering (offerings_list).'),
    confirm: z.literal(true).describe('Must be true: confirms the permanent deletion.'),
  }),
  run: async ({ offeringId }) => {
    const result = await deleteOffering(offeringId);
    if (!result.ok) return fail(result.message);
    return done({ deleted: true, offeringId });
  },
});

export const offerTools: McpTool[] = [
  offeringsList,
  offeringGet,
  offeringSave,
  offeringDelete,
  ...locationTools,
];
