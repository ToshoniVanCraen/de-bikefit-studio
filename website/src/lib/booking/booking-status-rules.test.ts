import { describe, expect, it } from 'vitest';
import {
  ADMIN_SETTABLE_BOOKING_STATUSES,
  isAdminSettableBookingStatus,
} from './booking-status-rules';

describe('isAdminSettableBookingStatus', () => {
  it('accepts completed, no_show and confirmed', () => {
    for (const status of ['completed', 'no_show', 'confirmed']) {
      expect(isAdminSettableBookingStatus(status)).toBe(true);
    }
    expect([...ADMIN_SETTABLE_BOOKING_STATUSES].sort()).toEqual([
      'completed',
      'confirmed',
      'no_show',
    ]);
  });

  it('refuses cancelled (it has its own action) and anything unknown', () => {
    expect(isAdminSettableBookingStatus('cancelled')).toBe(false);
    expect(isAdminSettableBookingStatus('pending')).toBe(false);
    expect(isAdminSettableBookingStatus('')).toBe(false);
  });
});
