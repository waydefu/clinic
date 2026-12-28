import {
  assertIdempotencyContext,
  transitionResultStatus,
  planTransition,
  type TransitionRequest
} from '@beauessence/domain';
import type { DocumentSnapshot, Transaction } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import { followUpConsumedByCompletion } from '../../patients/patient-directory.js';
import type { TransitionResult } from '../../appointments/appointment.repository-port.js';
import { planPhoneReleaseWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import { appointmentContactFields } from './contact-write.js';
import {
  replayOf,
  snapshotOf,
  patientGuardSnapshotOf,
  assertBookingNotArchived,
  assertSlotReadable,
  releaseSlot,
  readReopenFollowUpSource,
  releaseActiveFollowUp,
  applyPatientGuardMutation
} from './booking-writes.js';
import { assertAppointmentAsSeen } from './seen.js';

/**
 * Attending a follow-up uses up the round the doctor registered: clear the
 * pointer and set required=false, unless the doctor already registered a new
 * round from this very visit (it is the recorded source), which stays open.
 */
function consumeActiveFollowUp(
  transaction: Transaction,
  followUpStateDocument: DocumentSnapshot | undefined,
  appointmentId: string,
  updatedAt: string
): void {
  const consumed = followUpConsumedByCompletion(
    followUpStateDocument?.data(),
    appointmentId
  );
  if (followUpStateDocument === undefined || consumed === undefined) return;
  transaction.update(followUpStateDocument.ref, {
    activeFollowUpAppointmentId: FieldValue.delete(),
    ...(consumed.closeRequired
      ? {
          required: false,
          sourceAppointmentId: appointmentId,
          sourceFollowUpId: FieldValue.delete(),
          // A pre-launch round is used up like any other.
          origin: FieldValue.delete(),
          originAppointmentId: FieldValue.delete()
        }
      : {}),
    updatedAt
  });
}

/**
 * 取消、提出取消、到診與未到；規則由 planTransition 決定。
 *
 * `within` lets a caller commit the transition together with its own writes.
 * The transition reads and then writes, so the caller must have finished its
 * own reads and may only write afterwards.
 */
export async function transitionAppointment(
  booking: BookingContext,
  request: TransitionRequest,
  within?: Transaction
): Promise<TransitionResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  const work = async (transaction: Transaction): Promise<TransitionResult> => {
    // --- reads -------------------------------------------------------
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined) {
      return {
        appointmentId: replay.appointmentId,
        replayed: true,
        status: transitionResultStatus(request.transition)
      };
    }
    const appointmentDocument = await transaction.get(appointmentRef);
    const appointment = snapshotOf(appointmentDocument);
    // Not for a Calendar review: refusing there would leave its card open for
    // good, and the change it settles has already happened on the calendar.
    // Somebody else's booking is refused below as one that does not exist.
    if (
      within === undefined &&
      appointment !== undefined &&
      (request.expectedPatientId ?? appointment.patientId) ===
        appointment.patientId
    )
      await assertBookingNotArchived(
        booking,
        transaction,
        appointmentDocument,
        appointment.patientId
      );
    assertAppointmentAsSeen(request, appointment);
    const patientGuardDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(COLLECTIONS.patientBookingGuards)
              .doc(appointment.patientId)
          );

    // 時段必須在任何寫入之前讀取，即使這次轉換不會釋出它。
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

    // --- decision (pure) ---------------------------------------------
    const plan = planTransition(
      request,
      appointment,
      patientGuardSnapshotOf(patientGuardDocument)
    );
    const reopenSourceId =
      plan.releaseSlotId === undefined
        ? undefined
        : await readReopenFollowUpSource(
            booking,
            transaction,
            followUpStateDocument,
            appointmentDocument,
            appointment
          );
    // A requested cancellation is still an appointment ahead.
    const releasePhone =
      plan.nextStatus === 'cancellation_requested'
        ? undefined
        : await planPhoneReleaseWithin(
            transaction,
            booking.db,
            [plan.appointmentId],
            plan.updatedAt
          );

    if (plan.releaseSlotId !== undefined) assertSlotReadable(slotDocument);

    // --- writes -------------------------------------------------------
    releasePhone?.();
    transaction.update(appointmentRef, {
      status: plan.nextStatus,
      updatedAt: plan.updatedAt,
      ...(plan.completedAt === undefined
        ? {}
        : { completedAt: plan.completedAt }),
      ...(plan.nhiCardMissing === true ? { nhiCardMissing: true } : {}),
      ...(plan.patientCancelledAt === undefined
        ? {}
        : { patientCancelledAt: plan.patientCancelledAt }),
      // A clinic cancel opens a "call the patient" contact; a patient's own
      // cancel, arrival or completion ends an open one. All in this write.
      ...(request.transition === 'cancel' ||
      request.transition === 'arrive' ||
      request.transition === 'complete'
        ? appointmentContactFields({
            document: appointmentDocument,
            change: request.transition === 'cancel' ? 'cancel' : 'visit',
            requestedBy: plan.changeRequestedBy ?? 'clinic',
            now: plan.updatedAt,
            previousStartsAt: appointment?.startsAt,
            startsAt: appointment?.startsAt
          })
        : {})
    });
    if (plan.releaseSlotId !== undefined && slotDocument !== undefined) {
      releaseSlot(transaction, slotDocument, plan.appointmentId);
    }
    if (plan.releaseSlotId !== undefined) {
      releaseActiveFollowUp(
        booking,
        transaction,
        followUpStateDocument,
        plan.appointmentId,
        plan.updatedAt,
        reopenSourceId,
        {
          correlationId: request.audit.correlationId,
          causationId: plan.auditEvent.eventId,
          occurrence: `reopened_${request.idempotency.recordId}`
        }
      );
    }
    if (plan.nextStatus === 'completed') {
      consumeActiveFollowUp(
        transaction,
        followUpStateDocument,
        plan.appointmentId,
        plan.updatedAt
      );
    }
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
      status: plan.nextStatus
    };
  };
  return within === undefined ? booking.db.runTransaction(work) : work(within);
}
