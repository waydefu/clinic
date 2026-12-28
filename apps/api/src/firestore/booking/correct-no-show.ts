import { FieldValue } from 'firebase-admin/firestore';

import { DomainReasonError } from '../../platform/errors/api-error.js';
import {
  assertIdempotencyContext,
  DomainError,
  followUpActivePointerId,
  resolveEffectiveFollowUpState,
  parseSlotSnapshot,
  planNoShowCorrection,
  type NoShowCorrectionRequest,
  type SlotSnapshot
} from '@beauessence/domain';
import { occupiesPhone } from '@beauessence/domain/phone-booking-guard.node';
import {
  assertFollowUpBookable,
  PATIENT_COLLECTIONS
} from '../../patients/patient-directory.js';
import type { TransitionResult } from '../../appointments/appointment.repository-port.js';
import { planPhoneOccupancyWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import {
  replayOf,
  writeFollowUpProjection,
  snapshotOf,
  patientGuardSnapshotOf,
  slotForWrite,
  writeSlotReservation,
  followUpSourceOwnerMatches,
  refuseArchived
} from './booking-writes.js';

/**
 * C-03: a manager restores a no-show. The no-show released the slot, the
 * patient's booking-guard entry and (for a follow-up) the active follow-up
 * pointer, so all three are taken back here, in the same transaction as the
 * status change, audit event, outbox job and idempotency record. A slot that
 * someone else holds, a full booking guard or a slot off the grid rejects the
 * whole transaction and leaves the no-show untouched.
 */
export async function correctNoShow(
  booking: BookingContext,
  request: NoShowCorrectionRequest
): Promise<TransitionResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);
  const scheduleRef = booking.db
    .collection(COLLECTIONS.schedules)
    .doc('current');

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
        status: request.restoreTo
      };
    }
    const appointmentDocument = await transaction.get(appointmentRef);
    const appointment = snapshotOf(appointmentDocument);
    const slotRef =
      appointment === undefined
        ? undefined
        : booking.db.collection(COLLECTIONS.slots).doc(appointment.slotId);
    const slotDocument =
      slotRef === undefined ? undefined : await transaction.get(slotRef);
    const scheduleDocument = await transaction.get(scheduleRef);
    const patientGuardRef =
      appointment === undefined
        ? undefined
        : booking.db
            .collection(COLLECTIONS.patientBookingGuards)
            .doc(appointment.patientId);
    const patientGuardDocument =
      patientGuardRef === undefined
        ? undefined
        : await transaction.get(patientGuardRef);
    const patientDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(PATIENT_COLLECTIONS.patients)
              .doc(appointment.patientId)
          );
    refuseArchived(appointmentDocument, patientDocument);
    const followUpStateRef =
      appointment?.bookingKind === 'follow_up'
        ? booking.db
            .collection(COLLECTIONS.followUpState)
            .doc(appointment.patientId)
        : undefined;
    const followUpStateDocument =
      followUpStateRef === undefined
        ? undefined
        : await transaction.get(followUpStateRef);
    const followUpStateData = followUpStateDocument?.data() ?? {};
    let followUpSourceId: string | undefined;
    let followUpState: ReturnType<
      typeof resolveEffectiveFollowUpState
    > extends infer R
      ? R extends { kind: 'resolved'; state: infer S }
        ? S | undefined
        : never
      : never;
    if (appointment !== undefined && followUpStateDocument !== undefined) {
      const activeId = followUpActivePointerId(followUpStateData);
      const activeAppointment =
        activeId === undefined
          ? undefined
          : (
              await transaction.get(
                booking.db.collection(COLLECTIONS.appointments).doc(activeId)
              )
            ).data();
      const effective = resolveEffectiveFollowUpState(
        followUpStateDocument.data(),
        appointment.patientId,
        activeAppointment
      );
      const state = effective.kind === 'resolved' ? effective.state : undefined;
      const sourceId = state?.sourceAppointmentId;
      const sourceOwnerCompatible =
        sourceId === undefined ||
        (await followUpSourceOwnerMatches(
          booking,
          transaction,
          sourceId,
          appointment.patientId
        ));
      followUpState = sourceOwnerCompatible ? state : undefined;
      if (sourceOwnerCompatible) followUpSourceId = sourceId;
    }

    let slot: SlotSnapshot | undefined;
    let offGrid = false;
    if (appointment !== undefined && slotDocument !== undefined) {
      try {
        slot = slotForWrite(
          booking,
          scheduleDocument,
          appointment.slotId,
          slotDocument.exists
            ? parseSlotSnapshot(slotDocument.id, slotDocument.data())
            : undefined
        );
      } catch (error) {
        // Judged after the planner so a wrong day or status is reported first.
        if (
          !(error instanceof DomainError) ||
          error.code !== 'SLOT_UNAVAILABLE'
        ) {
          throw error;
        }
        offGrid = true;
      }
    }

    // --- decision (pure) ---------------------------------------------
    let plan: ReturnType<typeof planNoShowCorrection>;
    try {
      plan = planNoShowCorrection(
        request,
        appointment,
        slot,
        patientGuardSnapshotOf(patientGuardDocument)
      );
    } catch (error) {
      // Off the published grid is a different answer from "taken".
      if (
        offGrid &&
        error instanceof DomainError &&
        error.code === 'SLOT_UNAVAILABLE'
      ) {
        throw new DomainReasonError(
          error.code,
          error.message,
          'SLOT_NOT_ON_GRID'
        );
      }
      throw error;
    }
    // After the planner so a wrong status or day is reported before entitlement.
    if (followUpStateRef !== undefined) {
      // Only another open follow-up stands in the way: this one was booked when
      // it was wanted, also when the doctor has said since that none is needed.
      assertFollowUpBookable(
        followUpState,
        'follow_up',
        followUpState !== undefined
      );
    }
    const occupyPhone =
      appointment !== undefined &&
      occupiesPhone(
        {
          status: plan.nextStatus,
          startsAt: appointment.startsAt ?? ''
        },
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
    if (slotDocument !== undefined) {
      writeSlotReservation(transaction, slotDocument, slot, plan.appointmentId);
    }
    transaction.update(appointmentRef, {
      status: plan.nextStatus,
      updatedAt: plan.updatedAt,
      // The round may have moved to another visit since the no-show. The
      // booking joins the current round, or the two would contradict.
      ...(followUpStateRef === undefined
        ? {}
        : {
            sourceAppointmentId:
              followUpState?.sourceAppointmentId ?? FieldValue.delete(),
            sourceFollowUpId:
              followUpState?.sourceFollowUpId ?? FieldValue.delete()
          })
    });
    if (
      patientGuardRef !== undefined &&
      plan.patientBookingGuard.action === 'retain'
    ) {
      // The no-show may have deleted the guard document with its last entry.
      if (patientGuardDocument?.exists === true) {
        transaction.set(patientGuardRef, plan.patientBookingGuard.guard);
      } else {
        transaction.create(patientGuardRef, plan.patientBookingGuard.guard);
      }
    }
    if (followUpStateRef !== undefined) {
      transaction.set(
        followUpStateRef,
        {
          activeFollowUpAppointmentId: plan.appointmentId,
          updatedAt: plan.updatedAt
        },
        { merge: true }
      );
      if (followUpSourceId !== undefined) {
        writeFollowUpProjection(
          booking,
          transaction,
          followUpSourceId,
          'follow_up_scheduled',
          plan.updatedAt,
          request.audit.correlationId,
          plan.auditEvent.eventId,
          `corrected_${request.idempotency.recordId}`
        );
      }
    }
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
