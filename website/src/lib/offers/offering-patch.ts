import {
  audiencesFor,
  type AddonChoice,
  type OfferingAudience,
  type OfferingBookingMode,
  type OfferingVariantMode,
  type VariantServiceInput,
} from './offering';
import {
  EMPTY_OFFERING_CONTENT,
  type OfferingContent,
  type OfferingRecord,
} from './offering-content';
import {
  addonChoiceKey,
  applyAddonCouplings,
  offeringImage,
  offeringSlugFor,
} from './offering-form-rules';

/**
 * Read, merge, write for an offering saved as structured JSON (the MCP tool
 * `offering_save`): what `updateOffering()` takes is the whole copy and the
 * whole settings, so a partial change is merged onto what is stored first.
 * Omitted fields keep their value; the lists (`contents`, `extras`, `addonIds`,
 * `addonOptions`, `variants`) are replaced as a whole when given. Inside a
 * variant, an omitted field keeps the value of the same audience, so a new
 * price does not detach the variant's booking service.
 *
 * Plain module: no I/O, no Next, no `server-only`. Unit-tested in
 * `offering-patch.test.ts`. The couplings between the extra fields and the key
 * of a choice come from `./offering-form-rules.ts`, like the admin form.
 */

export type VariantSaveInput = {
  audience: OfferingAudience;
  serviceId: string | null;
  priceCents: number | null;
  service: VariantServiceInput | null;
};

export type OfferingSettingsSaveInput = {
  isListed: boolean;
  bookingMode: OfferingBookingMode;
  variantMode: OfferingVariantMode;
  variants: VariantSaveInput[];
  isAddon: boolean;
  soldAlone: boolean;
  addonMinutes: number | null;
  addonIds: string[];
  addonOptions: AddonChoice[];
};

/** Exactly what `createOffering()` / `updateOffering()` take (`SaveOfferingInput`). */
export type OfferingSaveShape = { content: OfferingContent; settings: OfferingSettingsSaveInput };

export type OfferingContentPatch = Partial<Omit<OfferingContent, 'image'>> & {
  image?: { mediaId?: string | null; url?: string | null; alt?: string };
};

export type VariantPatch = {
  audience: OfferingAudience;
  serviceId?: string | null;
  priceCents?: number | null;
  service?: {
    durationMinutes: number;
    bufferAfterMinutes?: number | null;
    locationId?: string | null;
  } | null;
};

export type AddonChoicePatch = { key?: string; label: string; minutes: number; priceCents: number };

export type OfferingSettingsPatch = {
  isListed?: boolean;
  bookingMode?: OfferingBookingMode;
  variantMode?: OfferingVariantMode;
  variants?: VariantPatch[];
  isAddon?: boolean;
  soldAlone?: boolean;
  addonMinutes?: number | null;
  addonIds?: string[];
  addonOptions?: AddonChoicePatch[];
};

export type OfferingPatch = { content?: OfferingContentPatch; settings?: OfferingSettingsPatch };

/** The booking facts of a service row, as the admin form pre-fills them. */
export type ServiceFacts = {
  id: string;
  durationMinutes: number;
  bufferAfterMinutes: number | null;
  locationId: string | null;
};

/** A stored offering in the shape the save takes: read, change, save. */
export function offeringToSaveShape(
  record: Pick<OfferingRecord, 'content' | 'settings'>,
  services: readonly ServiceFacts[],
): OfferingSaveShape {
  const { settings } = record;
  return {
    content: { ...record.content, image: offeringImage(record.content.image) },
    settings: {
      isListed: settings.isListed,
      bookingMode: settings.bookingMode,
      variantMode: settings.variantMode,
      variants: settings.variants.map((variant) => {
        const service = variant.serviceId
          ? services.find((entry) => entry.id === variant.serviceId)
          : undefined;
        return {
          audience: variant.audience,
          serviceId: variant.serviceId,
          priceCents: variant.priceCents,
          service: service
            ? {
                durationMinutes: service.durationMinutes,
                bufferAfterMinutes: service.bufferAfterMinutes,
                locationId: service.locationId,
              }
            : null,
        };
      }),
      isAddon: settings.isAddon,
      soldAlone: settings.soldAlone,
      addonMinutes: settings.addonMinutes,
      addonIds: [...settings.addonIds],
      addonOptions: settings.addonOptions.map((choice) => ({ ...choice })),
    },
  };
}

function mergeImage(
  base: OfferingContent['image'],
  patch: OfferingContentPatch['image'],
): OfferingContent['image'] {
  if (!patch) return offeringImage(base);
  // Giving a media item replaces a URL and the other way round; giving neither keeps both.
  const mediaId = patch.mediaId !== undefined ? patch.mediaId : patch.url ? null : base.mediaId;
  const url = patch.url !== undefined ? patch.url : patch.mediaId ? null : base.url;
  return offeringImage({ mediaId, url, alt: patch.alt ?? base.alt });
}

function mergeContent(current: OfferingContent | null, patch: OfferingContentPatch = {}) {
  const base = current ?? EMPTY_OFFERING_CONTENT;
  const { image, ...fields } = patch;
  const given = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Omit<OfferingContentPatch, 'image'>;
  const merged: OfferingContent = { ...base, ...given, image: mergeImage(base.image, image) };
  // A new offering without a slug gets the title's; an existing one keeps its slug.
  if (!current) merged.slug = offeringSlugFor(given.slug, merged.title);
  return merged;
}

function mergeVariant(patch: VariantPatch, base: VariantSaveInput | undefined): VariantSaveInput {
  let service: VariantSaveInput['service'];
  if (patch.service === undefined) service = base?.service ?? null;
  else if (patch.service === null) service = null;
  else {
    service = {
      durationMinutes: patch.service.durationMinutes,
      bufferAfterMinutes:
        patch.service.bufferAfterMinutes !== undefined
          ? patch.service.bufferAfterMinutes
          : (base?.service?.bufferAfterMinutes ?? null),
      locationId:
        patch.service.locationId !== undefined
          ? patch.service.locationId
          : (base?.service?.locationId ?? null),
    };
  }
  return {
    audience: patch.audience,
    serviceId: patch.serviceId !== undefined ? patch.serviceId : (base?.serviceId ?? null),
    priceCents: patch.priceCents !== undefined ? patch.priceCents : (base?.priceCents ?? null),
    service,
  };
}

function mergeVariants(
  current: OfferingSaveShape | null,
  patch: VariantPatch[] | undefined,
  variantMode: OfferingVariantMode,
): { ok: true; data: VariantSaveInput[] } | { ok: false; message: string } {
  const order = audiencesFor(variantMode);
  const rank = (audience: OfferingAudience) => {
    const index = order.indexOf(audience);
    return index < 0 ? order.length : index;
  };
  if (patch) {
    const stored = current?.settings.variants ?? [];
    const merged = patch.map((variant) =>
      mergeVariant(
        variant,
        stored.find((entry) => entry.audience === variant.audience),
      ),
    );
    return { ok: true, data: merged.sort((a, b) => rank(a.audience) - rank(b.audience)) };
  }
  if (!current) {
    return {
      ok: true,
      data: order.map((audience) => ({
        audience,
        serviceId: null,
        priceCents: null,
        service: null,
      })),
    };
  }
  const stored = current.settings.variants;
  const sameSet =
    stored.length === order.length &&
    stored.every((entry, index) => entry.audience === order[index]);
  if (!sameSet) {
    return {
      ok: false,
      message: `variantMode ${variantMode} needs variants for: ${order.join(', ')}. Give them in settings.variants.`,
    };
  }
  return { ok: true, data: stored };
}

/**
 * The input for `createOffering()` (`current` is `null`) or `updateOffering()`:
 * the stored shape with the patch laid over it. Creating needs `bookingMode`
 * and `variantMode`; a new offering is hidden (`isListed` false) unless the
 * patch says otherwise. Validation proper stays in the library.
 */
export function mergeOfferingSave(
  current: OfferingSaveShape | null,
  patch: OfferingPatch,
): { ok: true; data: OfferingSaveShape } | { ok: false; message: string } {
  const given = patch.settings ?? {};
  const bookingMode = given.bookingMode ?? current?.settings.bookingMode;
  const variantMode = given.variantMode ?? current?.settings.variantMode;
  if (!bookingMode || !variantMode) {
    return {
      ok: false,
      message: 'A new offering needs settings.bookingMode and settings.variantMode.',
    };
  }
  const variants = mergeVariants(current, given.variants, variantMode);
  if (!variants.ok) return variants;

  const base = current?.settings;
  const addonOptions: AddonChoice[] = given.addonOptions
    ? given.addonOptions.flatMap((choice, row) => {
        const label = choice.label.trim();
        // An empty name is no row (the admin form skips it too).
        if (!label) return [];
        return [
          {
            key: addonChoiceKey(choice.key ?? '', label, row),
            label,
            minutes: choice.minutes,
            priceCents: choice.priceCents,
          },
        ];
      })
    : (base?.addonOptions ?? []);

  const settings = applyAddonCouplings({
    isListed: given.isListed ?? base?.isListed ?? false,
    bookingMode,
    variantMode,
    variants: variants.data,
    isAddon: given.isAddon ?? base?.isAddon ?? false,
    soldAlone: given.soldAlone ?? base?.soldAlone ?? true,
    addonMinutes:
      given.addonMinutes !== undefined ? given.addonMinutes : (base?.addonMinutes ?? null),
    addonIds: given.addonIds ?? base?.addonIds ?? [],
    addonOptions,
  });
  return {
    ok: true,
    data: { content: mergeContent(current?.content ?? null, patch.content), settings },
  };
}
