import { describe, expect, it } from 'vitest';
import {
  addonChoiceKey,
  applyAddonCouplings,
  intIn,
  OFFERING_RANGES,
  offeringImage,
  offeringSlugFor,
} from './offering-form-rules';

describe('intIn', () => {
  it('accepts whole numbers within the range, ends included', () => {
    expect(intIn('5', 5, 720)).toBe(5);
    expect(intIn('720', 5, 720)).toBe(720);
    expect(intIn('0', 0, 10)).toBe(0);
    expect(intIn('-3', -10, 10)).toBe(-3);
  });

  it('refuses text, decimals, empty and out of range', () => {
    expect(intIn('', 5, 720)).toBeNull();
    expect(intIn('abc', 5, 720)).toBeNull();
    expect(intIn('7.5', 5, 720)).toBeNull();
    expect(intIn('4', 5, 720)).toBeNull();
    expect(intIn('721', 5, 720)).toBeNull();
  });

  it('the ranges are the ones the admin form shows', () => {
    expect(OFFERING_RANGES.sortOrder).toEqual({ min: 0, max: 999 });
    expect(OFFERING_RANGES.durationMinutes).toEqual({ min: 5, max: 720 });
    expect(OFFERING_RANGES.bufferMinutes).toEqual({ min: 0, max: 240 });
    expect(OFFERING_RANGES.addonMinutes).toEqual({ min: 5, max: 720 });
  });
});

describe('addonChoiceKey', () => {
  it('keeps a valid key when the label changes', () => {
    expect(addonChoiceKey('zelfde-type', 'Zelfde soort fiets', 0)).toBe('zelfde-type');
  });

  it('derives the key from the label for a new row or a key that is no slug', () => {
    expect(addonChoiceKey('', 'Ander type fiets', 1)).toBe('ander-type-fiets');
    expect(addonChoiceKey('Geen Slug!', 'Derde fiets', 2)).toBe('derde-fiets');
  });

  it('falls back to keuze-<row + 1> for a label without usable characters', () => {
    expect(addonChoiceKey('', '???', 0)).toBe('keuze-1');
    expect(addonChoiceKey('', '!!', 3)).toBe('keuze-4');
  });
});

describe('applyAddonCouplings', () => {
  const choice = { key: 'a', label: 'A', minutes: 30, priceCents: 7500 };

  it('an offering that is no extra is sold alone, without minutes or choices', () => {
    expect(
      applyAddonCouplings({
        isAddon: false,
        soldAlone: false,
        addonMinutes: 30,
        addonOptions: [choice],
        other: 'kept',
      }),
    ).toEqual({
      isAddon: false,
      soldAlone: true,
      addonMinutes: null,
      addonOptions: [],
      other: 'kept',
    });
  });

  it('an extra keeps its minutes, choices and whether it is sold alone', () => {
    const fields = { isAddon: true, soldAlone: false, addonMinutes: 30, addonOptions: [choice] };
    expect(applyAddonCouplings(fields)).toEqual(fields);
  });
});

describe('offeringImage', () => {
  it('a media item wins over a URL', () => {
    expect(offeringImage({ mediaId: 'm1', url: '/a.jpg', alt: 'Alt' })).toEqual({
      mediaId: 'm1',
      url: null,
      alt: 'Alt',
      decorative: false,
    });
  });

  it('a URL stays when there is no media item; never decorative', () => {
    expect(offeringImage({ mediaId: null, url: '/a.jpg' })).toEqual({
      mediaId: null,
      url: '/a.jpg',
      alt: '',
      decorative: false,
    });
    expect(offeringImage({ mediaId: '', url: '' })).toEqual({
      mediaId: null,
      url: null,
      alt: '',
      decorative: false,
    });
  });
});

describe('offeringSlugFor', () => {
  it('uses the given slug, else the slug of the title', () => {
    expect(offeringSlugFor('mijn-slug', 'Titel')).toBe('mijn-slug');
    expect(offeringSlugFor('', 'Bikefit – huidige fiets')).toBe('bikefit-huidige-fiets');
    expect(offeringSlugFor(undefined, 'Coaching')).toBe('coaching');
  });
});
