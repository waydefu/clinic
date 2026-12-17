import {
  assertIdempotencyContext,
  planDeletion,
  type DeleteAppointmentRequest
} from '@beauessence/domain';
import {
  stepUpRecordFields,
  type StepUpReceipt
} from '../../auth/step-up/sensitive-operation-gate.js';
import type { DeletionResult } from '../../appointments/appointment.repository-port.js';
import { planPhoneReleaseWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import {
  replayOf,
  snapshotOf,
  patientGuardSnapshotOf,
  assertSlotReadable,
  releaseSlot,
  readReopenFollowUpSource,
  releaseActiveFollowUp,
  applyPatientGuardMutation
} from './booking-writes.js';

/**
 * Administrator record hygiene. The appointment row is removed in the same
 * transaction as the surviving audit event, slot release, and Calendar
 * cancel outbox. Delegated front-desk codes stay off this path.
 */
export async function deleteAppointment(
  booking: BookingContext,
  request: DeleteAppointmentRequest,
  stepUp?: StepUpReceipt
): Promise<DeletionResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined) {
      return {
        appointmentId: replay.appointmentId,
        replayed: true,
        auditEventId: `audit_${replay.appointmentId}_deleted_${request.idempotency.recordId}`
      };
    }

    const appointmentDocument = await transaction.get(appointmentRef);
    const appointment = snapshotOf(appointmentDocument);
    const patientGuardDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(COLLECTIONS.patientBookingGuards)
              .doc(appointment.patientId)
          );
    const slotDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db.collection(COLLECTIONS.slots).doc(appointment.slotId)
          );
    const followUpStateDocument =
      appointment?.bookingKind === 'follow_up'
        ? await transaction.get(
            booking.db
              .collection(COLLECTIONS.followUpState)
              .doc(appointment.patientId)
          )
        : undefined;

    const plan = planDeletion(
      request,
      appointment,
      patientGuardSnapshotOf(patientGuardDocument)
    );

    const reopenSourceId = await readReopenFollowUpSource(
      booking,
      transaction,
      followUpStateDocument,
      appointmentDocument,
      appointment
    );
    const releasePhone = await planPhoneReleaseWithin(
      transaction,
      booking.db,
      [plan.appointmentId],
      request.requestedAt
    );

    if (plan.releaseSlotId !== undefined) assertSlotReadable(slotDocument);

    releasePhone();
    transaction.delete(appointmentRef);
    if (plan.releaseSlotId !== undefined && slotDocument !== undefined) {
      releaseSlot(transaction, slotDocument, plan.appointmentId);
    }
    const followUpState = followUpStateDocument?.data();
    const pointer: unknown = followUpState?.['activeFollowUpAppointmentId'];
    if (
      followUpStateDocument !== undefined &&
      followUpState?.['origin'] === 'pre_launch' &&
      followUpState['originAppointmentId'] === plan.appointmentId &&
      (pointer === undefined || pointer === plan.appointmentId)
    )
      // This booking was the only evidence that the patient needs a follow-up
      // (OWNER-ANSWERS-2026-12-17); registering the wrong person is undone whole.
      transaction.delete(followUpStateDocument.ref);
    else
      releaseActiveFollowUp(
        booking,
        transaction,
        followUpStateDocument,
        plan.appointmentId,
        request.requestedAt,
        reopenSourceId,
        {
          correlationId: request.audit.correlationId,
          causationId: plan.auditEvent.eventId,
          occurrence: `reopened_${request.idempotency.recordId}`
        }
      );
    applyPatientGuardMutation(
      transaction,
      patientGuardDocument,
      plan.patientBookingGuard
    );
    transaction.create(
      booking.db
        .collection(COLLECTIONS.auditEvents)
        .doc(plan.auditEvent.eventId),
      // The audit event also records which verification allowed the delete.
      { ...plan.auditEvent, ...stepUpRecordFields(stepUp) }
    );
    transaction.set(
      booking.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
      plan.outboxJob
    );
    transaction.create(idempotencyRef, plan.idempotencyRecord);

    return {
      appointmentId: plan.appointmentId,
      replayed: false,
      auditEventId: plan.auditEvent.eventId
    };
  });
}
