import { describe, expect, it } from 'vitest';
import {
  bookingProblem,
  mergeSettingValue,
  normalizeSettingPatch,
  schemaProblem,
  siteSettingFields,
  siteSettingProblem,
  unsafeLinkProblem,
} from './site-setting-rules';
import { defaultSiteSettings, SITE_SETTING_KEYS } from './site-settings';

describe('siteSettingProblem', () => {
  it('accepts the defaults of every key, as they are stored', () => {
    const defaults = defaultSiteSettings();
    for (const key of SITE_SETTING_KEYS) {
      expect(siteSettingProblem(key, defaults[key]), key).toBeNull();
    }
  });

  it('refuses an unknown key and a value that is not an object', () => {
    expect(siteSettingProblem('legal', {})).toBe('Onbekende instelling: legal');
    for (const value of [null, undefined, 'x', 5, ['a']]) {
      expect(siteSettingProblem('site', value)).toBe(
        'De waarde van een instelling moet een object zijn.',
      );
    }
  });

  it('refuses a field the key does not know instead of dropping it', () => {
    const message = siteSettingProblem('contact', { phoneLabel: '+32', phonelabel: 'typo' });
    expect(message).toContain('“phonelabel”');
    expect(message).toContain('Bekende velden: phoneLabel, phoneHref');
    // the retired organization fields are unknown now, too
    expect(siteSettingProblem('organization', { legalName: 'X' })).toContain('“legalName”');
  });

  it('names the field and says why, in Dutch for the masters', () => {
    expect(siteSettingProblem('business', { legalName: 'x'.repeat(121) })).toBe(
      'Juridische naam: De naam is te lang (max. 120 tekens).',
    );
    expect(siteSettingProblem('business', { seatCountry: 'BEL' })).toBe(
      'Land: Gebruik een landcode van 2 letters, bv. BE.',
    );
    expect(siteSettingProblem('rules', { voucherValidityMonths: 61 })).toBe(
      'Geldigheid cadeaubon: Maximaal 60 maanden.',
    );
    expect(siteSettingProblem('rules', { followUpMonthsAdult: 6.5 })).toBe(
      'Probleemopvolging volwassene: Geef een geheel aantal maanden.',
    );
  });

  it('names an unlabelled field by its path', () => {
    expect(siteSettingProblem('seo', { allowIndexing: 'yes' })).toMatch(/^allowIndexing: /);
    expect(siteSettingProblem('contact', { addressLines: ['ok', 5] })).toMatch(
      /^addressLines\.1: /,
    );
  });

  it('checks the booking numbers and the time zone with readable messages', () => {
    expect(siteSettingProblem('booking', { slotStepMinutes: 4 })).toBe(
      'Tijdsraster: geef een geheel getal tussen 5 en 240.',
    );
    expect(siteSettingProblem('booking', { horizonDays: 731 })).toBe(
      'Boekingshorizon: geef een geheel getal tussen 1 en 730.',
    );
    expect(siteSettingProblem('booking', { cancelUntilHours: 1.5 })).toBe(
      'Annuleren tot: geef een geheel getal tussen 0 en 1440.',
    );
    expect(siteSettingProblem('booking', { timezone: 'Mars/Olympus' })).toBe(
      'Tijdzone: gebruik een IANA-naam zoals Europe/Brussels.',
    );
    expect(
      siteSettingProblem('booking', { timezone: 'Europe/Brussels', minNoticeHours: 0 }),
    ).toBeNull();
  });

  it('refuses unsafe links in phoneHref and website', () => {
    const message = 'Een van de links gebruikt een niet-toegelaten schema.';
    expect(siteSettingProblem('contact', { phoneHref: 'javascript:alert(1)' })).toBe(message);
    expect(siteSettingProblem('contact', { website: 'data:text/html,x' })).toBe(message);
    expect(siteSettingProblem('contact', { phoneHref: 'tel:+32473952633' })).toBeNull();
    expect(siteSettingProblem('contact', { website: 'https://example.com' })).toBeNull();
  });
});

describe('schemaProblem', () => {
  it('is lenient about unknown fields unless asked to be strict (the admin form never sends one)', () => {
    expect(schemaProblem('rules', { followUpMonthsAdult: 6, extra: 1 })).toBeNull();
    expect(
      schemaProblem('rules', { followUpMonthsAdult: 6, extra: 1 }, { strict: true }),
    ).toContain('“extra”');
  });
});

describe('bookingProblem', () => {
  it('takes the raw strings of a form; empty fields are skipped', () => {
    expect(bookingProblem({ slotStepMinutes: '', timezone: '' })).toBeNull();
    expect(bookingProblem({ slotStepMinutes: '30', horizonDays: '56' })).toBeNull();
    expect(bookingProblem({ slotStepMinutes: '30.5' })).toBe(
      'Tijdsraster: geef een geheel getal tussen 5 en 240.',
    );
    expect(bookingProblem({ minNoticeHours: 'veel' })).toBe(
      'Minimale voorafgaande termijn: geef een geheel getal tussen 0 en 1440.',
    );
  });
});

describe('unsafeLinkProblem', () => {
  it('looks at phoneHref and website only, and only at text', () => {
    expect(unsafeLinkProblem({ phoneHref: '', website: '' })).toBeNull();
    expect(unsafeLinkProblem({ hours: 'javascript:x' })).toBeNull();
    expect(unsafeLinkProblem({ website: ' vbscript:x' })).not.toBeNull();
  });
});

describe('mergeSettingValue', () => {
  it('replaces given fields, keeps omitted ones, replaces lists whole, ignores undefined', () => {
    const current = { phoneLabel: 'a', city: 'Asse', addressLines: ['x', 'y'] };
    expect(
      mergeSettingValue(current, { city: 'Ninove', addressLines: ['z'], phoneLabel: undefined }),
    ).toEqual({ phoneLabel: 'a', city: 'Ninove', addressLines: ['z'] });
    expect(current.city).toBe('Asse');
  });

  it('lets null clear a nullable field', () => {
    expect(mergeSettingValue({ logoMediaId: 'm1' }, { logoMediaId: null })).toEqual({
      logoMediaId: null,
    });
  });
});

describe('normalizeSettingPatch', () => {
  it('trims text and lists like the admin form, and drops empty list entries', () => {
    expect(
      normalizeSettingPatch('contact', {
        city: '  Asse ',
        addressLines: [' Weversstraat 7 ', '  ', 'Bus 2'],
        hours: '',
      }),
    ).toEqual({ city: 'Asse', addressLines: ['Weversstraat 7', 'Bus 2'], hours: '' });
  });

  it('applies the two field rules of the admin form', () => {
    expect(normalizeSettingPatch('analytics', { ga4PropertyId: 'properties/123456' })).toEqual({
      ga4PropertyId: '123456',
    });
    expect(normalizeSettingPatch('business', { seatCountry: 'be' })).toEqual({ seatCountry: 'BE' });
    // only for their own key
    expect(normalizeSettingPatch('contact', { country: 'be' })).toEqual({ country: 'be' });
  });

  it('passes numbers, booleans, null and mixed lists on untouched', () => {
    const patch = { latitude: 50.9, allowIndexing: true, logoMediaId: null, mixed: ['a', 1] };
    expect(normalizeSettingPatch('organization', patch)).toEqual(patch);
  });
});

describe('siteSettingFields', () => {
  it('lists the fields of a key', () => {
    expect(siteSettingFields('rules')).toEqual([
      'followUpMonthsAdult',
      'secondVisitFreeMonths',
      'voucherValidityMonths',
    ]);
  });
});
