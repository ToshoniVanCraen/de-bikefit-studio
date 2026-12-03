import { describe, expect, it } from 'vitest';
import type { OfferingSettings } from './offering';
import type { OfferingContent } from './offering-content';
import { mergeOfferingSave, offeringToSaveShape, type OfferingSaveShape } from './offering-patch';

const content: OfferingContent = {
  slug: 'bikefit-huidige-fiets',
  category: 'bikefit',
  sortOrder: 20,
  title: 'Bikefit – huidige fiets',
  summary: 'Comfortabeler fietsen.',
  intro: '',
  goal: '',
  contents: ['Een intake.', 'Een analyse.'],
  extras: ['Zoolplaatjes'],
  extrasNote: '',
  duration: '',
  priceText: '',
  ctaLabel: '',
  image: { mediaId: 'media-1', url: null, alt: 'Een fit', decorative: true },
  metaDescription: '',
};

const settings: OfferingSettings = {
  isListed: true,
  bookingMode: 'direct',
  variantMode: 'audience',
  variants: [
    { audience: 'adult', serviceId: 'svc-adult', priceCents: 27500 },
    { audience: 'youth', serviceId: 'svc-youth', priceCents: 15000 },
  ],
  isAddon: false,
  soldAlone: true,
  addonMinutes: null,
  addonIds: ['addon-1'],
  addonOptions: [],
};

const services = [
  { id: 'svc-adult', durationMinutes: 90, bufferAfterMinutes: null, locationId: 'loc-1' },
  { id: 'svc-youth', durationMinutes: 60, bufferAfterMinutes: 10, locationId: null },
];

const stored = offeringToSaveShape({ content, settings }, services);

function merged(
  patch: Parameters<typeof mergeOfferingSave>[1],
  base: OfferingSaveShape | null = stored,
) {
  const result = mergeOfferingSave(base, patch);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

describe('offeringToSaveShape', () => {
  it('is the shape a save takes: the copy, the settings and the service facts per variant', () => {
    expect(stored.settings.variants).toEqual([
      {
        audience: 'adult',
        serviceId: 'svc-adult',
        priceCents: 27500,
        service: { durationMinutes: 90, bufferAfterMinutes: null, locationId: 'loc-1' },
      },
      {
        audience: 'youth',
        serviceId: 'svc-youth',
        priceCents: 15000,
        service: { durationMinutes: 60, bufferAfterMinutes: 10, locationId: null },
      },
    ]);
    // The form has no "decorative" field: it reads as not decorative, like a save does.
    expect(stored.content.image).toEqual({
      mediaId: 'media-1',
      url: null,
      alt: 'Een fit',
      decorative: false,
    });
  });

  it('a variant without a known service has no service facts', () => {
    const shape = offeringToSaveShape(
      {
        content,
        settings: {
          ...settings,
          variants: [{ audience: 'all', serviceId: null, priceCents: null }],
          variantMode: 'single',
        },
      },
      services,
    );
    expect(shape.settings.variants[0].service).toBeNull();
  });
});

describe('mergeOfferingSave: updating', () => {
  it('an empty patch changes nothing', () => {
    expect(merged({})).toEqual(stored);
  });

  it('omitted fields keep their value; given ones replace it', () => {
    const result = merged({
      content: { title: 'Nieuwe titel', summary: '' },
      settings: { isListed: false },
    });
    expect(result.content.title).toBe('Nieuwe titel');
    expect(result.content.summary).toBe('');
    expect(result.content.slug).toBe('bikefit-huidige-fiets');
    expect(result.content.contents).toEqual(['Een intake.', 'Een analyse.']);
    expect(result.settings.isListed).toBe(false);
    expect(result.settings.bookingMode).toBe('direct');
  });

  it('lists are replaced as a whole when given', () => {
    const result = merged({
      content: { contents: ['Alleen dit.'], extras: [] },
      settings: { addonIds: [] },
    });
    expect(result.content.contents).toEqual(['Alleen dit.']);
    expect(result.content.extras).toEqual([]);
    expect(result.settings.addonIds).toEqual([]);
  });

  it('a new price keeps the variant on its booking service and its facts', () => {
    const result = merged({
      settings: { variants: [{ audience: 'adult', priceCents: 29000 }, { audience: 'youth' }] },
    });
    expect(result.settings.variants[0]).toEqual({
      audience: 'adult',
      serviceId: 'svc-adult',
      priceCents: 29000,
      service: { durationMinutes: 90, bufferAfterMinutes: null, locationId: 'loc-1' },
    });
    expect(result.settings.variants[1]).toEqual(stored.settings.variants[1]);
  });

  it('a price of null clears it; a service patch keeps the buffer and location it does not name', () => {
    const result = merged({
      settings: {
        variants: [
          { audience: 'adult', priceCents: null },
          { audience: 'youth', service: { durationMinutes: 45 } },
        ],
      },
    });
    expect(result.settings.variants[0].priceCents).toBeNull();
    expect(result.settings.variants[1].service).toEqual({
      durationMinutes: 45,
      bufferAfterMinutes: 10,
      locationId: null,
    });
  });

  it('variants come back in the order of the mode, whatever order they were given in', () => {
    const result = merged({
      settings: { variants: [{ audience: 'youth' }, { audience: 'adult' }] },
    });
    expect(result.settings.variants.map((variant) => variant.audience)).toEqual(['adult', 'youth']);
  });

  it('changing the variant mode without variants is refused', () => {
    const result = mergeOfferingSave(stored, { settings: { variantMode: 'single' } });
    expect(result).toEqual({
      ok: false,
      message: expect.stringContaining('settings.variants'),
    });
  });

  it('changing the variant mode with its variants works', () => {
    const result = merged({
      settings: { variantMode: 'single', variants: [{ audience: 'all', priceCents: 9500 }] },
    });
    expect(result.settings.variants).toEqual([
      { audience: 'all', serviceId: null, priceCents: 9500, service: null },
    ]);
  });
});

describe('mergeOfferingSave: the image', () => {
  it('a media item replaces a URL, a URL replaces a media item, the alt text alone keeps both', () => {
    expect(merged({ content: { image: { mediaId: 'media-2' } } }).content.image).toMatchObject({
      mediaId: 'media-2',
      url: null,
      alt: 'Een fit',
    });
    expect(merged({ content: { image: { url: '/brand/fit.jpg' } } }).content.image).toMatchObject({
      mediaId: null,
      url: '/brand/fit.jpg',
    });
    expect(merged({ content: { image: { alt: 'Andere tekst' } } }).content.image).toMatchObject({
      mediaId: 'media-1',
      alt: 'Andere tekst',
    });
  });

  it('null clears the image; decorative is never set', () => {
    const image = merged({ content: { image: { mediaId: null, url: null } } }).content.image;
    expect(image).toEqual({ mediaId: null, url: null, alt: 'Een fit', decorative: false });
  });
});

describe('mergeOfferingSave: extras', () => {
  it('an offering that is no extra loses minutes and choices, and is sold alone', () => {
    const result = merged({
      settings: {
        isAddon: false,
        soldAlone: false,
        addonMinutes: 30,
        addonOptions: [{ label: 'Zelfde', minutes: 30, priceCents: 7500 }],
      },
    });
    expect(result.settings).toMatchObject({
      isAddon: false,
      soldAlone: true,
      addonMinutes: null,
      addonOptions: [],
    });
  });

  it('choices keep a valid key, else get one from the label; empty names are no row', () => {
    const result = merged({
      settings: {
        isAddon: true,
        addonOptions: [
          { key: 'zelfde-type', label: 'Zelfde soort fiets', minutes: 30, priceCents: 7500 },
          { label: 'Ander type fiets', minutes: 60, priceCents: 15000 },
          { label: '  ', minutes: 60, priceCents: 100 },
          { key: 'Geen Slug!', label: 'Derde fiets', minutes: 90, priceCents: 20000 },
        ],
      },
    });
    expect(result.settings.addonOptions).toEqual([
      { key: 'zelfde-type', label: 'Zelfde soort fiets', minutes: 30, priceCents: 7500 },
      { key: 'ander-type-fiets', label: 'Ander type fiets', minutes: 60, priceCents: 15000 },
      { key: 'derde-fiets', label: 'Derde fiets', minutes: 90, priceCents: 20000 },
    ]);
  });

  it('stored choices stay when the patch does not name them', () => {
    const extra: OfferingSaveShape = {
      ...stored,
      settings: {
        ...stored.settings,
        isAddon: true,
        addonOptions: [{ key: 'a', label: 'A', minutes: 30, priceCents: 7500 }],
      },
    };
    expect(merged({ content: { title: 'X' } }, extra).settings.addonOptions).toHaveLength(1);
  });
});

describe('mergeOfferingSave: creating', () => {
  it('needs the booking mode and the variant mode', () => {
    expect(mergeOfferingSave(null, { content: { title: 'Nieuw' } })).toEqual({
      ok: false,
      message: expect.stringContaining('bookingMode'),
    });
  });

  it('starts hidden, with the slug of the title and one empty variant per audience', () => {
    const result = merged(
      {
        content: { title: 'Bikefit – tweede fiets' },
        settings: { bookingMode: 'enquiry', variantMode: 'single' },
      },
      null,
    );
    expect(result.content).toMatchObject({
      slug: 'bikefit-tweede-fiets',
      category: 'bikefit',
      sortOrder: 0,
      contents: [],
      image: { mediaId: null, url: null, alt: '', decorative: false },
    });
    expect(result.settings).toMatchObject({
      isListed: false,
      variants: [{ audience: 'all', serviceId: null, priceCents: null, service: null }],
      isAddon: false,
      soldAlone: true,
    });
  });

  it('a given slug is kept; an empty title stays empty for the library to refuse', () => {
    const result = merged(
      {
        content: { slug: 'eigen-slug' },
        settings: { bookingMode: 'enquiry', variantMode: 'audience' },
      },
      null,
    );
    expect(result.content.slug).toBe('eigen-slug');
    expect(result.content.title).toBe('');
    expect(result.settings.variants.map((variant) => variant.audience)).toEqual(['adult', 'youth']);
  });
});
