import {
  assertIdempotencyContext,
  planArrivalCorrection,
  type ArrivalCorrectionRequest
} from '@beauessence/domain';
import { occupiesPhone } from '@beauessence/domain/phone-booking-guard.node';
import {
  assertPatientNotArchived,
  PATIENT_COLLECTIONS
} from '../../patients/patient-directory.js';
import type { TransitionResult } from '../../appointments/appointment.repository-port.js';
import { planPhoneOccupancyWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import { replayOf, snapshotOf } from './booking-writes.js';

/**
 * OWNER-ANSWERS-2026-12-17: a manager takes a wrongly marked arrival back to
 * `confirmed`, on the appointment's own Taipei day. An arrival releases nothing
 * but the phone's entry (the slot, the patient's booking guard and the
 * follow-up pointer all stay: planTransition retains them for `arrive`), so
 * the only thing to take back is the phone entry of a start still ahead.
 *
 * Deliberately left alone: the appointment's `contact`. Arriving closed an open
 * "call the patient" task, but the closed record does not say whether the
 * arrival or the patient's own change closed it, so the correction does not
 * reopen it: a patient not yet told of a new time must be called by hand.
 */
export async function correctArrival(
  booking: BookingContext,
  request: ArrivalCorrectionRequest
): Promise<TransitionResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    // --- reads -------------------------------------------------------
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined) {
      return {
        appointmentId: replay.appointmentId,
        replayed: true,
        status: 'confirmed'
      };
    }
    const appointment = snapshotOf(await transaction.get(appointmentRef));
    const patientDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(PATIENT_COLLECTIONS.patients)
              .doc(appointment.patientId)
          );

    // --- decision (pure) ---------------------------------------------
    const plan = planArrivalCorrection(request, appointment);
    assertPatientNotArchived(patientDocument?.data());
    const occupyPhone =
      appointment !== undefined &&
      occupiesPhone(
        { status: plan.nextStatus, startsAt: appointment.startsAt ?? '' },
        request.requestedAt
      )
        ? await planPhoneOccupancyWithin(
            transaction,
            booking.db,
            booking.logger,
            {
              appointmentId: appointment.id,
              patientId: appointment.patientId,
              phoneDigits: patientDocument?.data()?.['phoneDigits'],
              requestedAt: request.requestedAt
            }
          )
        : undefined;

    // --- writes -------------------------------------------------------
    occupyPhone?.();
    transaction.update(appointmentRef, {
      status: plan.nextStatus,
      updatedAt: plan.updatedAt
    });
    transaction.create(
      booking.db
        .collection(COLLECTIONS.auditEvents)
        .doc(plan.auditEvent.eventId),
      plan.auditEvent
    );
    transaction.set(
      booking.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
      plan.outboxJob
    );
    transaction.create(idempotencyRef, plan.idempotencyRecord);

    return {
      appointmentId: plan.appointmentId,
      replayed: false,
      status: plan.nextStatus
    };
  });
}
