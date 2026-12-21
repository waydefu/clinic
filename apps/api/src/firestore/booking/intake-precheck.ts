import { withSlotReason } from '../../platform/errors/api-error.js';
import {
  assertSlotBookable,
  assertSlotMeetsLeadFor,
  assertSlotNotInPast,
  assertSlotWithinHorizonFor,
  parseSlotSnapshot
} from '@beauessence/domain';
import type { IntakeBookableInput } from '../../appointments/appointment.repository-port.js';
import { planPhoneOccupancyWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import { slotForWrite } from './booking-writes.js';

/** Stands in for the not-yet-created appointment and patient ids. */
const PRECHECK_ID = 'intake_precheck';

/**
 * Read-only answer to "could this anonymous intake book at all?" before any
 * patient record is read: the same slot assertions `planBooking` runs, then the
 * same OR-22 phone check the reserve transaction runs. Nothing is written (the
 * phone plan's write callback is dropped); the reserve transaction repeats
 * every check, this only keeps the identity answer from leaking first.
 */
export async function assertIntakeBookable(
  booking: BookingContext,
  input: IntakeBookableInput
): Promise<void> {
  await booking.db.runTransaction(
    async (transaction) => {
      const slotDocument = await transaction.get(
        booking.db.collection(COLLECTIONS.slots).doc(input.slotId)
      );
      const scheduleDocument = await transaction.get(
        booking.db.collection(COLLECTIONS.schedules).doc('current')
      );
      const slot = slotForWrite(
        booking,
        scheduleDocument,
        input.slotId,
        slotDocument.exists
          ? parseSlotSnapshot(slotDocument.id, slotDocument.data())
          : undefined
      );
      // Same assertions, same order as planBooking.
      withSlotReason(
        slot,
        input.requestedAt,
        () => {
          assertSlotBookable(slot, input.bookingKind);
          assertSlotNotInPast(slot.startsAt, input.requestedAt);
          assertSlotMeetsLeadFor(
            slot.startsAt,
            input.requestedAt,
            input.actorRole
          );
          assertSlotWithinHorizonFor(
            slot.startsAt,
            input.requestedAt,
            input.actorRole
          );
        },
        input.actorRole
      );
      await planPhoneOccupancyWithin(transaction, booking.db, booking.logger, {
        appointmentId: PRECHECK_ID,
        patientId: PRECHECK_ID,
        phoneDigits: input.phoneDigits,
        requestedAt: input.requestedAt
      });
    },
    { readOnly: true }
  );
}

/** Read-only: has a create under this idempotency record id been recorded? */
export async function idempotencyRecordExists(
  booking: BookingContext,
  recordId: string
): Promise<boolean> {
  return (
    await booking.db.collection(COLLECTIONS.idempotencyKeys).doc(recordId).get()
  ).exists;
}
