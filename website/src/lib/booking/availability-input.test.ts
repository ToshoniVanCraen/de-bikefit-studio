import { describe, expect, it } from 'vitest';
import {
  checkAvailabilityExceptions,
  checkBusinessHours,
  MAX_EXCEPTION_ROWS,
  MAX_HOURS_ROWS,
  parseJsonArray,
} from './availability-input';

const hour = (
  weekday: number,
  startMinute: number,
  endMinute: number,
  locationId?: string | null,
) => ({
  weekday,
  startMinute,
  endMinute,
  locationId,
});

describe('parseJsonArray', () => {
  it('reads an array, an empty string as an empty array, nothing else', () => {
    expect(parseJsonArray('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(parseJsonArray('')).toEqual([]);
    expect(parseJsonArray('{"a":1}')).toBeNull();
    expect(parseJsonArray('not json')).toBeNull();
  });
});

describe('checkBusinessHours', () => {
  it('sorts the ranges and fills in a missing location as null', () => {
    expect(
      checkBusinessHours([hour(2, 780, 1020), hour(1, 540, 720, 'loc-1'), hour(2, 540, 720)]),
    ).toEqual({
      ok: true,
      rows: [
        { weekday: 1, startMinute: 540, endMinute: 720, locationId: 'loc-1' },
        { weekday: 2, startMinute: 540, endMinute: 720, locationId: null },
        { weekday: 2, startMinute: 780, endMinute: 1020, locationId: null },
      ],
    });
  });

  it('an empty list is fine: the provider is closed all week', () => {
    expect(checkBusinessHours([])).toEqual({ ok: true, rows: [] });
  });

  it('refuses an unknown weekday', () => {
    expect(checkBusinessHours([hour(7, 540, 720)])).toEqual({
      ok: false,
      message: 'Onbekende weekdag.',
    });
    expect(checkBusinessHours([hour(1.5, 540, 720)]).ok).toBe(false);
    expect(checkBusinessHours([{ startMinute: 1, endMinute: 2 }]).ok).toBe(false);
  });

  it('refuses minutes that are not whole numbers within a day', () => {
    expect(checkBusinessHours([hour(1, -1, 720)])).toEqual({
      ok: false,
      message: 'Ongeldig uur op maandag.',
    });
    expect(checkBusinessHours([hour(1, 540, 1441)]).ok).toBe(false);
    expect(checkBusinessHours([hour(3, 540.5, 720)]).ok).toBe(false);
  });

  it('refuses an end that is not after the start', () => {
    expect(checkBusinessHours([hour(5, 720, 720)])).toEqual({
      ok: false,
      message: 'Op vrijdag ligt een einduur vóór het beginuur.',
    });
  });

  it('refuses overlapping ranges on a weekday, not touching ones', () => {
    expect(checkBusinessHours([hour(1, 540, 720), hour(1, 700, 800)])).toEqual({
      ok: false,
      message: 'Op maandag overlappen tijdvakken.',
    });
    expect(checkBusinessHours([hour(1, 540, 720), hour(1, 720, 800)]).ok).toBe(true);
  });

  it('refuses a location id that is too long and too many ranges', () => {
    expect(checkBusinessHours([hour(1, 540, 720, 'x'.repeat(65))])).toEqual({
      ok: false,
      message: 'Onbekende locatie op maandag.',
    });
    const many = Array.from({ length: MAX_HOURS_ROWS + 1 }, () => hour(1, 0, 1));
    expect(checkBusinessHours(many)).toEqual({ ok: false, message: 'Te veel tijdvakken.' });
  });
});

describe('checkAvailabilityExceptions', () => {
  const today = '2026-12-03';

  it('keeps a whole-day closure, trims the note, sorts by date', () => {
    expect(
      checkAvailabilityExceptions(
        [
          { date: '2026-12-25', kind: 'closed', note: '  Kerst ' },
          { date: '2026-12-10', kind: 'open', startMinute: 600, endMinute: 720 },
        ],
        today,
      ),
    ).toEqual({
      ok: true,
      rows: [
        { date: '2026-12-10', kind: 'open', startMinute: 600, endMinute: 720, note: null },
        { date: '2026-12-25', kind: 'closed', startMinute: null, endMinute: null, note: 'Kerst' },
      ],
    });
  });

  it('today is allowed; a past date is rejected, not dropped', () => {
    expect(checkAvailabilityExceptions([{ date: today, kind: 'closed' }], today).ok).toBe(true);
    expect(checkAvailabilityExceptions([{ date: '2026-12-02', kind: 'closed' }], today)).toEqual({
      ok: false,
      message: '2026-12-02 ligt in het verleden.',
    });
  });

  it('refuses an invalid date and an unknown kind', () => {
    expect(checkAvailabilityExceptions([{ date: '2026-02-30', kind: 'closed' }], today)).toEqual({
      ok: false,
      message: 'Een uitzondering heeft geen geldige datum.',
    });
    expect(checkAvailabilityExceptions([{ kind: 'closed' }], today).ok).toBe(false);
    expect(checkAvailabilityExceptions([{ date: '2026-12-10', kind: 'half' }], today)).toEqual({
      ok: false,
      message: '2026-12-10: onbekende soort uitzondering.',
    });
  });

  it('hours come in pairs, end after start, and an open range needs them', () => {
    expect(
      checkAvailabilityExceptions(
        [{ date: '2026-12-10', kind: 'closed', startMinute: 600 }],
        today,
      ),
    ).toEqual({ ok: false, message: '2026-12-10: vul beide uren in, of geen van beide.' });
    expect(
      checkAvailabilityExceptions(
        [{ date: '2026-12-10', kind: 'closed', startMinute: 700, endMinute: 600 }],
        today,
      ),
    ).toEqual({ ok: false, message: '2026-12-10: het einduur moet na het beginuur liggen.' });
    expect(checkAvailabilityExceptions([{ date: '2026-12-10', kind: 'open' }], today)).toEqual({
      ok: false,
      message: '2026-12-10: een extra open tijdvak heeft uren nodig.',
    });
  });

  it('refuses the same exception twice, accepts different ranges on one date', () => {
    expect(
      checkAvailabilityExceptions(
        [
          { date: '2026-12-10', kind: 'closed' },
          { date: '2026-12-10', kind: 'closed' },
        ],
        today,
      ),
    ).toEqual({ ok: false, message: '2026-12-10: dezelfde uitzondering staat er twee keer in.' });
    expect(
      checkAvailabilityExceptions(
        [
          { date: '2026-12-10', kind: 'closed', startMinute: 600, endMinute: 660 },
          { date: '2026-12-10', kind: 'closed', startMinute: 700, endMinute: 760 },
        ],
        today,
      ).ok,
    ).toBe(true);
  });

  it('refuses too many rows; cuts a long note at 300 characters', () => {
    const many = Array.from({ length: MAX_EXCEPTION_ROWS + 1 }, () => ({
      date: '2026-12-10',
      kind: 'closed',
    }));
    expect(checkAvailabilityExceptions(many, today)).toEqual({
      ok: false,
      message: 'Te veel uitzonderingen.',
    });
    const result = checkAvailabilityExceptions(
      [{ date: '2026-12-10', kind: 'closed', note: 'x'.repeat(400) }],
      today,
    );
    expect(result.ok && result.rows[0].note).toHaveLength(300);
  });
});
