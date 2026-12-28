import { FieldValue, type Transaction } from 'firebase-admin/firestore';

import {
  assertIdempotencyContext,
  followUpActivePointerId,
  planAuditEvent,
  planDeletion,
  type DeleteAppointmentRequest
} from '@beauessence/domain';
import {
  stepUpRecordFields,
  type PassedSensitiveCheck
} from '../../auth/step-up/sensitive-operation-gate.js';
import type { DeletionResult } from '../../appointments/appointment.repository-port.js';
import {
  isLiveFollowUp,
  PATIENT_COLLECTIONS
} from '../../patients/patient-directory.js';
import { ConflictError } from '../../platform/errors/api-error.js';
import {
  isAnyRecordHeld,
  readJoinedPatientRecords
} from '../joined-patient-records.js';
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
  applyPatientGuardMutation,
  writeFollowUpProjection
} from './booking-writes.js';
import { assertAppointmentAsSeen } from './seen.js';

/** The newest other follow-up booking this patient still has on record. */
async function newestOtherFollowUp(
  booking: BookingContext,
  transaction: Transaction,
  patientId: string,
  appointmentId: string
): Promise<string | undefined> {
  const bookings = await transaction.get(
    booking.db
      .collection(COLLECTIONS.appointments)
      .where('patientId', '==', patientId)
  );
  return bookings.docs
    .filter(
      (document) =>
        document.id !== appointmentId &&
        document.data()['bookingKind'] === 'follow_up'
    )
    .map((document) => ({
      id: document.id,
      createdAt: String(document.data()['createdAt'] ?? '')
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id;
}

/**
 * Administrator record hygiene. The appointment row is removed in the same
 * transaction as the surviving audit event, slot release, and Calendar
 * cancel outbox.
 */
export async function deleteAppointment(
  booking: BookingContext,
  request: DeleteAppointmentRequest,
  check: PassedSensitiveCheck
): Promise<DeletionResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    const confirmed = await check.confirm(transaction);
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
    assertAppointmentAsSeen(request, appointment);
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
      appointment !== undefined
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

    // OWNER-ANSWERS-2026-12-28: a legal hold keeps every booking as well, for
    // any role. Setting the hold writes the patient record read here, so the
    // two can never both go through.
    if (appointment !== undefined)
      await assertPatientNotHeld(booking, transaction, appointment.patientId);

    const reopenSourceId = await readReopenFollowUpSource(
      booking,
      transaction,
      followUpStateDocument,
      appointmentDocument,
      appointment
    );
    // A visit with a dated return decision has a second event: its reminder.
    const followUpDocument = await transaction.get(
      booking.db.collection(COLLECTIONS.followUps).doc(plan.appointmentId)
    );
    const followUpDecision = followUpDocument.data();
    const releasePhone = await planPhoneReleaseWithin(
      transaction,
      booking.db,
      [plan.appointmentId],
      request.requestedAt
    );

    // A round staff registered for a patient from before the system rests on
    // its bookings alone (OWNER-ANSWERS-2026-12-17). When the last one goes,
    // so does the round: registering the wrong person is undone whole.
    const followUpState = followUpStateDocument?.data();
    const restsOnThis =
      appointment !== undefined &&
      followUpState?.['origin'] === 'pre_launch' &&
      followUpState['originAppointmentId'] === plan.appointmentId;
    const nextOriginId = restsOnThis
      ? await newestOtherFollowUp(
          booking,
          transaction,
          appointment.patientId,
          plan.appointmentId
        )
      : undefined;
    // FOLLOW-UP-ENDS-WITH-VISIT-2026-12-23: the round rests on the instruction
    // recorded on this visit. With the visit gone nobody could revise it, so
    // the round ends here. Another follow-up already booked stays booked.
    const endsRound =
      appointment !== undefined &&
      followUpState?.['sourceAppointmentId'] === plan.appointmentId;
    // Bookings made from that visit name it as their source. The name goes with
    // the visit: left behind, it would contradict the next decision and make
    // the patient's round unreadable.
    const otherFollowUps = endsRound
      ? (
          await transaction.get(
            booking.db
              .collection(COLLECTIONS.appointments)
              .where('patientId', '==', appointment.patientId)
          )
        ).docs.filter(
          (document) =>
            document.id !== plan.appointmentId &&
            document.data()['bookingKind'] === 'follow_up'
        )
      : [];
    const madeFromVisit = otherFollowUps.filter(
      (document) =>
        document.data()['sourceAppointmentId'] === plan.appointmentId
    );
    const activeId = followUpActivePointerId(followUpState);
    const keepsOtherBooking = otherFollowUps.some(
      (document) => document.id === activeId && isLiveFollowUp(document.data())
    );

    if (plan.releaseSlotId !== undefined) assertSlotReadable(slotDocument);

    releasePhone();
    transaction.delete(appointmentRef);
    if (plan.releaseSlotId !== undefined && slotDocument !== undefined) {
      releaseSlot(transaction, slotDocument, plan.appointmentId);
    }
    for (const document of madeFromVisit)
      transaction.update(document.ref, {
        sourceAppointmentId: FieldValue.delete(),
        sourceFollowUpId: FieldValue.delete()
      });
    if (followUpDocument.exists) transaction.delete(followUpDocument.ref);
    if (endsRound && keepsOtherBooking && followUpStateDocument !== undefined)
      transaction.update(followUpStateDocument.ref, {
        required: false,
        sourceAppointmentId: FieldValue.delete(),
        sourceFollowUpId: FieldValue.delete(),
        contact: FieldValue.delete(),
        updatedAt: request.requestedAt
      });
    else if (
      (endsRound || (restsOnThis && nextOriginId === undefined)) &&
      followUpStateDocument !== undefined
    )
      transaction.delete(followUpStateDocument.ref);
    else {
      if (nextOriginId !== undefined && followUpStateDocument !== undefined)
        transaction.update(followUpStateDocument.ref, {
          originAppointmentId: nextOriginId
        });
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
      // The audit event also records which verification allowed the delete.
      { ...plan.auditEvent, ...stepUpRecordFields(confirmed) }
    );
    // The entitlement ended with the visit: say so on its own line, with the
    // same actor and reason, so the operation log explains where it went.
    if (endsRound && followUpState['required'] === true) {
      const ended = planAuditEvent({
        eventId: `audit_${plan.appointmentId}_follow_up_ended_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: 'follow_up_decided',
        resourceType: 'appointment',
        resourceId: plan.appointmentId,
        before: {
          followUpStatus: 'required',
          dueAt:
            typeof followUpDecision?.['dueAt'] === 'string'
              ? followUpDecision['dueAt']
              : null
        },
        after: { followUpStatus: 'not_required', dueAt: null },
        context: request.audit
      });
      transaction.create(
        booking.db.collection(COLLECTIONS.auditEvents).doc(ended.eventId),
        ended
      );
    }
    transaction.set(
      booking.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
      plan.outboxJob
    );
    if (
      followUpDecision?.['decision'] === 'required' &&
      typeof followUpDecision['dueAt'] === 'string'
    )
      writeFollowUpProjection(
        booking,
        transaction,
        plan.appointmentId,
        'follow_up_not_required',
        request.requestedAt,
        request.audit.correlationId,
        plan.auditEvent.eventId,
        `deleted_${request.idempotency.recordId}`
      );
    transaction.create(idempotencyRef, plan.idempotencyRecord);

    return {
      appointmentId: plan.appointmentId,
      replayed: false,
      auditEventId: plan.auditEvent.eventId
    };
  });
}

async function assertPatientNotHeld(
  booking: BookingContext,
  transaction: Transaction,
  patientId: string
): Promise<void> {
  const { joined } = await readJoinedPatientRecords(
    transaction,
    booking.db,
    await transaction.get(
      booking.db.collection(PATIENT_COLLECTIONS.patients).doc(patientId)
    )
  );
  if (isAnyRecordHeld(joined))
    throw new ConflictError(
      undefined,
      'PATIENT_LEGAL_HOLD',
      '這位患者設有法律保全（也可能設在合併過的紀錄上），不能刪除這筆預約。請先由診所負責人確認並解除法律保全。'
    );
}
