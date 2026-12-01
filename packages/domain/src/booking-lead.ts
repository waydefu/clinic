import {
  assertSlotMeetsEarliestLead,
  EARLIEST_BOOKING_LEAD_MS
} from './appointment-rules.js';
import { assertSlotNotInPast } from './booking-horizon.js';
import { BOOKING_LEAD_EXEMPT_ROLES } from './roles.js';

/**
 * The minimum lead time for the verified actor role (C-02). Any role not on the
 * exempt list, including an unknown one, keeps the patient's 2 hours.
 *
 * Kept out of appointment-rules.ts on purpose: the patient page loads that file
 * and must not also pull in roles.js (performance budget).
 */
export function earliestBookingLeadMsFor(actorRole?: string): number {
  return actorRole !== undefined &&
    BOOKING_LEAD_EXEMPT_ROLES.includes(actorRole)
    ? 0
    : EARLIEST_BOOKING_LEAD_MS;
}

/** The lead-time admission check for the verified actor role (C-02). */
export function assertSlotMeetsLeadFor(
  slotStartsAt: string,
  requestedAt: string,
  actorRole?: string
): void {
  if (earliestBookingLeadMsFor(actorRole) === 0) {
    assertSlotNotInPast(slotStartsAt, requestedAt);
  } else {
    assertSlotMeetsEarliestLead(slotStartsAt, requestedAt);
  }
}
