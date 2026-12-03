import type { CmsAvailabilityExceptionKind } from '@/db/cms-schema';
import { isValidYmd } from './time';

/**
 * The checks Beheer → Agenda / Aanbieders runs on the weekly hours and the date
 * exceptions before `setBusinessHours()` / `setAvailabilityExceptions()`
 * (`./repo.ts`) see them, with the Dutch messages the editor shows. One
 * implementation for the server actions
 * (`src/lib/cms/actions/availability.ts`) and the MCP tools
 * `provider_set_hours` / `provider_set_exceptions`.
 *
 * It differs from the repo on purpose in one place: a date in the past is
 * REJECTED here (the repo silently drops such rows), so an editor or an agent
 * learns that the row was not saved.
 *
 * Plain module: no I/O, no Next, no `server-only`. Unit-tested in
 * `availability-input.test.ts`.
 */

const WEEKDAY_NAMES = [
  'zondag',
  'maandag',
  'dinsdag',
  'woensdag',
  'donderdag',
  'vrijdag',
  'zaterdag',
];

export const MAX_HOURS_ROWS = 70;
export const MAX_EXCEPTION_ROWS = 500;

export type HoursInput = {
  weekday: number;
  startMinute: number;
  endMinute: number;
  locationId: string | null;
};

export type ExceptionInput = {
  date: string;
  kind: CmsAvailabilityExceptionKind;
  startMinute: number | null;
  endMinute: number | null;
  note: string | null;
};

type Checked<T> = { ok: true; rows: T[] } | { ok: false; message: string };

function isMinute(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440;
}

/** The posted JSON of an editor: an array, else `null`. */
export function parseJsonArray(raw: string): unknown[] | null {
  try {
    const value: unknown = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Weekly hours: at most 70 ranges, valid minutes, end after start, no overlap per weekday; sorted. */
export function checkBusinessHours(list: unknown[]): Checked<HoursInput> {
  if (list.length > MAX_HOURS_ROWS) return { ok: false, message: 'Te veel tijdvakken.' };

  const rows: HoursInput[] = [];
  for (const item of list) {
    const row = item as Partial<HoursInput>;
    const weekday = row.weekday;
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      return { ok: false, message: 'Onbekende weekdag.' };
    }
    if (!isMinute(row.startMinute) || !isMinute(row.endMinute)) {
      return { ok: false, message: `Ongeldig uur op ${WEEKDAY_NAMES[weekday]}.` };
    }
    if (row.endMinute <= row.startMinute) {
      return {
        ok: false,
        message: `Op ${WEEKDAY_NAMES[weekday]} ligt een einduur vóór het beginuur.`,
      };
    }
    const locationId = row.locationId ?? null;
    if (locationId !== null && (typeof locationId !== 'string' || locationId.length > 64)) {
      return { ok: false, message: `Onbekende locatie op ${WEEKDAY_NAMES[weekday]}.` };
    }
    rows.push({
      weekday,
      startMinute: row.startMinute,
      endMinute: row.endMinute,
      locationId: locationId || null,
    });
  }

  rows.sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute);
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1];
    const current = rows[index];
    if (previous.weekday === current.weekday && current.startMinute < previous.endMinute) {
      return { ok: false, message: `Op ${WEEKDAY_NAMES[current.weekday]} overlappen tijdvakken.` };
    }
  }
  return { ok: true, rows };
}

/**
 * Date exceptions: at most 500, valid dates, none before `today` (`YYYY-MM-DD`;
 * the repo keeps past exceptions as history and ignores past dates it is
 * sent), a known kind, both or neither hour, an `open` range has hours, no
 * duplicates; the note trimmed to 300 characters; sorted by date.
 */
export function checkAvailabilityExceptions(
  list: unknown[],
  today: string,
): Checked<ExceptionInput> {
  if (list.length > MAX_EXCEPTION_ROWS) return { ok: false, message: 'Te veel uitzonderingen.' };

  const rows: ExceptionInput[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const row = item as Partial<ExceptionInput>;
    if (typeof row.date !== 'string' || !isValidYmd(row.date)) {
      return { ok: false, message: 'Een uitzondering heeft geen geldige datum.' };
    }
    if (row.date < today) {
      return { ok: false, message: `${row.date} ligt in het verleden.` };
    }
    if (row.kind !== 'closed' && row.kind !== 'open') {
      return { ok: false, message: `${row.date}: onbekende soort uitzondering.` };
    }
    const start = row.startMinute ?? null;
    const end = row.endMinute ?? null;
    if ((start === null) !== (end === null)) {
      return { ok: false, message: `${row.date}: vul beide uren in, of geen van beide.` };
    }
    if (start !== null && end !== null) {
      if (!isMinute(start) || !isMinute(end) || end <= start) {
        return { ok: false, message: `${row.date}: het einduur moet na het beginuur liggen.` };
      }
    } else if (row.kind === 'open') {
      return { ok: false, message: `${row.date}: een extra open tijdvak heeft uren nodig.` };
    }
    const key = `${row.date}|${row.kind}|${start ?? ''}`;
    if (seen.has(key)) {
      return { ok: false, message: `${row.date}: dezelfde uitzondering staat er twee keer in.` };
    }
    seen.add(key);
    const note = typeof row.note === 'string' ? row.note.trim().slice(0, 300) : '';
    rows.push({
      date: row.date,
      kind: row.kind,
      startMinute: start,
      endMinute: end,
      note: note || null,
    });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date));
  return { ok: true, rows };
}
