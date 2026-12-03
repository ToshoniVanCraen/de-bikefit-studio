/**
 * The booking statuses an admin may SET by hand ("Afgerond", "Niet verschenen",
 * back to "Bevestigd"). `cancelled` is not among them: cancelling has its own
 * action (it removes the calendar event and e-mails the customer), and a
 * cancelled booking cannot be revived. One list for the server action
 * (`src/lib/cms/actions/bookings.ts`) and the MCP tool `booking_set_status`.
 *
 * Plain module: no I/O, no Next, no `server-only`. Unit-tested in
 * `booking-status-rules.test.ts`.
 */

export const ADMIN_SETTABLE_BOOKING_STATUSES = ['completed', 'no_show', 'confirmed'] as const;

export type AdminSettableBookingStatus = (typeof ADMIN_SETTABLE_BOOKING_STATUSES)[number];

export function isAdminSettableBookingStatus(value: string): value is AdminSettableBookingStatus {
  return (ADMIN_SETTABLE_BOOKING_STATUSES as readonly string[]).includes(value);
}
