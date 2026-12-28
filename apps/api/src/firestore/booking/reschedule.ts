import { withSlotReason } from '../../platform/errors/api-error.js';
import {
  assertIdempotencyContext,
  parseSlotSnapshot,
  planReschedule,
  type RescheduleRequest
} from '@beauessence/domain';
import { occupiesPhone } from '@beauessence/domain/phone-booking-guard.node';
import { FieldValue, type Transaction } from 'firebase-admin/firestore';
import { PATIENT_COLLECTIONS } from '../../patients/patient-directory.js';
import type { ReservationResult } from '../../appointments/appointment.repository-port.js';
import { planPhoneOccupancyWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import { appointmentContactFields } from './contact-write.js';
import {
  reservationFromReplay,
  snapshotOf,
  patientGuardSnapshotOf,
  slotForWrite,
  writeSlotReservation,
  assertSlotReadable,
  releaseSlot,
  applyPatientGuardMutation,
  refuseArchived
} from './booking-writes.js';
import { assertAppointmentAsSeen } from './seen.js';

/**
 * 改期：同一筆交易內先占用新時段，再釋出原時段。
 *
 * `within` lets a caller commit the reschedule together with its own
 * writes. The reschedule reads and then writes, so the caller must have
 * finished its own reads and may only write afterwards.
 */
export async function rescheduleAppointment(
  booking: BookingContext,
  request: RescheduleRequest,
  within?: Transaction
): Promise<ReservationResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);
  const targetRef = booking.db
    .collection(COLLECTIONS.slots)
    .doc(request.targetSlotId);
  const scheduleRef = booking.db
    .collection(COLLECTIONS.schedules)
    .doc('current');

  const work = async (transaction: Transaction): Promise<ReservationResult> => {
    // --- reads -------------------------------------------------------
    const replay = await reservationFromReplay(
      booking,
      transaction,
      await transaction.get(idempotencyRef),
      request.idempotency,
      request.targetSlotId
    );
    if (replay !== undefined) return replay;

    const appointmentDocument = await transaction.get(appointmentRef);
    const appointment = snapshotOf(appointmentDocument);
    const targetDocument = await transaction.get(targetRef);
    const scheduleDocument = await transaction.get(scheduleRef);
    const previousDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db.collection(COLLECTIONS.slots).doc(appointment.slotId)
          );
    const patientGuardDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(COLLECTIONS.patientBookingGuards)
              .doc(appointment.patientId)
          );
    // An archive only refuses while a future confirmed or arrived appointment
    // exists, so a past-dated confirmed one can stay on an archived patient.
    // Read the patient here so moving it cannot hand an archived patient a
    // future appointment (ADR-0010 item 7).
    const patientDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(PATIENT_COLLECTIONS.patients)
              .doc(appointment.patientId)
          );

    // Somebody else's booking is refused by the plan as one that does not
    // exist, and never reveals an archive. Existing legacy orphan rows keep
    // their previous behavior here; reserve() refuses new ones.
    if (
      appointment !== undefined &&
      (request.expectedPatientId ?? appointment.patientId) ===
        appointment.patientId
    )
      refuseArchived(appointmentDocument, patientDocument);
    assertAppointmentAsSeen(request, appointment);

    const existingTarget = targetDocument.exists
      ? parseSlotSnapshot(targetDocument.id, targetDocument.data())
      : undefined;
    const targetSlot = slotForWrite(
      booking,
      scheduleDocument,
      request.targetSlotId,
      existingTarget
    );

    // --- decision (pure) ---------------------------------------------
    const plan = withSlotReason(
      targetSlot,
      request.requestedAt,
      () =>
        planReschedule(
          request,
          appointment,
          targetSlot,
          patientGuardSnapshotOf(patientGuardDocument)
        ),
      request.audit.actorRole
    );
    assertSlotReadable(previousDocument);
    // Moving an appointment that already takes the phone changes no count.
    // A past one stopped counting (O8), so it must take the phone again.
    const occupyPhone =
      appointment === undefined ||
      occupiesPhone(
        {
          status: appointment.status,
          startsAt: appointment.startsAt ?? ''
        },
        request.requestedAt
      )
        ? undefined
        : await planPhoneOccupancyWithin(
            transaction,
            booking.db,
            booking.logger,
            {
              appointmentId: appointment.id,
              patientId: appointment.patientId,
              phoneDigits: patientDocument?.data()?.['phoneDigits'],
              requestedAt: request.requestedAt
            }
          );

    // --- writes -------------------------------------------------------
    occupyPhone?.();
    // Reserve the new slot before releasing the old one. If the new slot
    // cannot be taken, the transaction aborts and the original booking is
    // unchanged. Releasing first would drop the old slot on a failed reserve.
    writeSlotReservation(
      transaction,
      targetDocument,
      targetSlot,
      plan.appointmentId
    );
    if (previousDocument !== undefined) {
      releaseSlot(transaction, previousDocument, plan.appointmentId);
    }
    transaction.update(appointmentRef, {
      slotId: plan.reserveSlotId,
      startsAt: plan.startsAt,
      status: plan.nextStatus,
      updatedAt: plan.updatedAt,
      // Only the patient's own move sets it; a staff move clears an older one.
      patientRescheduledAt: plan.patientRescheduledAt ?? FieldValue.delete(),
      // Which original times still have a free "改期" event on the calendar;
      // a later delete or archive reads it to take those events down.
      calendarRescheduledFrom:
        plan.calendarRescheduledFrom.length === 0
          ? FieldValue.delete()
          : [...plan.calendarRescheduledFrom],
      // A clinic move opens a "call the patient" contact in this same write.
      ...appointmentContactFields({
        document: appointmentDocument,
        change: 'reschedule',
        requestedBy: plan.changeRequestedBy,
        now: plan.updatedAt,
        previousStartsAt: appointment?.startsAt,
        startsAt: plan.startsAt
      })
    });
    applyPatientGuardMutation(
      transaction,
      patientGuardDocument,
      plan.patientBookingGuard
    );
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
      startsAt: plan.startsAt
    };
  };
  return within === undefined ? booking.db.runTransaction(work) : work(within);
}
