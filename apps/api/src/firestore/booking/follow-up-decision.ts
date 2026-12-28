import type { ApiErrorReason } from '@beauessence/contracts';
import {
  assertIdempotencyContext,
  DomainError,
  followUpActivePointerId,
  followUpSourceRefusal,
  resolveEffectiveFollowUpState,
  planFollowUpDecision,
  taipeiInstant,
  type ExistingFollowUpSnapshot,
  type FollowUpDecisionRequest,
  type FollowUpSourceRefusal
} from '@beauessence/domain';
import type { DocumentSnapshot } from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import type { FollowUpResult } from '../../appointments/appointment.repository-port.js';
import { DomainReasonError } from '../../platform/errors/api-error.js';
import { publishedScheduleOf } from '../published-schedule.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import {
  assertBookingNotArchived,
  replayOf,
  writeFollowUpProjection,
  snapshotOf
} from './booking-writes.js';
import { assertFollowUpAsSeen } from './seen.js';

/** What staff read for each refusal: the reason, and its own words if any. */
const SOURCE_REFUSALS: Record<
  FollowUpSourceRefusal,
  readonly [ApiErrorReason, string?]
> = {
  unreadable: ['PATIENT_RECORD_UNREADABLE'],
  newer_visit: ['FOLLOW_UP_NEWER_VISIT'],
  open_follow_up: [
    'FOLLOW_UP_ALREADY_SCHEDULED',
    '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。'
  ]
};

export async function recordFollowUp(
  booking: BookingContext,
  request: FollowUpDecisionRequest
): Promise<FollowUpResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);
  const followUpRef = booking.db
    .collection(COLLECTIONS.followUps)
    .doc(request.appointmentId);
  const scheduleRef = booking.db
    .collection(COLLECTIONS.schedules)
    .doc('current');

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined) {
      // The validated fingerprint binds decision and target. Replaying never
      // reads a decision that may since have been edited or removed.
      return {
        appointmentId: replay.appointmentId,
        replayed: true,
        decision: request.decision,
        dueAt:
          request.dueDate === undefined || request.dueTime === undefined
            ? null
            : taipeiInstant(request.dueDate, request.dueTime)
      };
    }
    const appointmentDocument = await transaction.get(appointmentRef);
    const followUpDocument = await transaction.get(followUpRef);
    const appointment = snapshotOf(appointmentDocument);
    if (appointment !== undefined)
      await assertBookingNotArchived(
        booking,
        transaction,
        appointmentDocument,
        appointment.patientId
      );
    const state =
      appointment === undefined
        ? undefined
        : (
            await transaction.get(
              booking.db
                .collection(COLLECTIONS.followUpState)
                .doc(appointment.patientId)
            )
          ).data();
    const activeId = followUpActivePointerId(state);
    const activeAppointment =
      activeId === undefined
        ? undefined
        : (
            await transaction.get(
              booking.db.collection(COLLECTIONS.appointments).doc(activeId)
            )
          ).data();
    const effective =
      appointment === undefined
        ? undefined
        : resolveEffectiveFollowUpState(
            state,
            appointment.patientId,
            activeAppointment
          );
    if (effective?.kind === 'invalid') {
      throw new DomainError(
        'FOLLOW_UP_NOT_DECIDABLE',
        'The current follow-up state is unreadable.'
      );
    }
    const effectiveState =
      effective?.kind === 'resolved' ? effective.state : undefined;
    const currentSourceId = effectiveState?.sourceAppointmentId;
    if (appointment !== undefined) {
      if (currentSourceId !== appointment.id) {
        const current =
          currentSourceId === undefined
            ? undefined
            : snapshotOf(
                await transaction.get(
                  booking.db
                    .collection(COLLECTIONS.appointments)
                    .doc(currentSourceId)
                )
              );
        const refusal = followUpSourceRefusal(
          appointment,
          effectiveState,
          current
        );
        if (refusal !== undefined)
          throw new DomainReasonError(
            'FOLLOW_UP_NOT_DECIDABLE',
            'The visit is not the current follow-up source.',
            ...SOURCE_REFUSALS[refusal]
          );
      }
    }

    const scheduleDocument = await transaction.get(scheduleRef);
    const published = publishedScheduleOf(scheduleDocument);
    const hasTarget =
      request.dueDate !== undefined || request.dueTime !== undefined;
    if (hasTarget && (published === undefined || published.schedule === null)) {
      throw new DomainError(
        'INVALID_VALUE',
        'A published schedule is required to record a follow-up target.'
      );
    }

    const existing = followUpSnapshotOf(followUpDocument);
    // Without the visit there is nothing to compare: the plan answers 404.
    if (appointment !== undefined) assertFollowUpAsSeen(request, existing);
    const plan = planFollowUpDecision(
      request,
      appointment === undefined
        ? undefined
        : {
            id: appointment.id,
            patientId: appointment.patientId,
            status: appointment.status
          },
      published?.schedule ?? undefined,
      existing
    );
    if (
      typeof currentSourceId === 'string' &&
      currentSourceId !== plan.appointmentId
    ) {
      // The previous reminder may already have been projected. Cancel that
      // stable event as part of advancing the authoritative source.
      writeFollowUpProjection(
        booking,
        transaction,
        currentSourceId,
        'follow_up_not_required',
        request.requestedAt,
        request.audit.correlationId,
        plan.auditEvent.eventId,
        `superseded_${request.idempotency.recordId}`
      );
    }
    transaction.set(followUpRef, {
      schemaVersion: 1,
      appointmentId: plan.appointmentId,
      patientId: plan.patientId,
      decision: plan.decision,
      dueAt: plan.dueAt,
      decidedAt: plan.decidedAt
    });
    if (appointment !== undefined) {
      // 員工清單從預約本身讀回診狀態，不必再查一次 follow_ups。
      transaction.update(appointmentRef, {
        followUpDecision: plan.decision,
        followUpDueAt: plan.dueAt,
        followUpByRole: request.audit.actorRole
      });
      transaction.set(
        booking.db
          .collection(COLLECTIONS.followUpState)
          .doc(appointment.patientId),
        {
          required: plan.decision === 'required',
          sourceAppointmentId: appointment.id,
          sourceFollowUpId: plan.appointmentId,
          // The doctor's instruction now stands; a pre-launch stand-in does not.
          origin: FieldValue.delete(),
          originAppointmentId: FieldValue.delete(),
          updatedAt: request.requestedAt,
          // Changing an instruction is not a cancellation of any booked visit.
          // Its pointer is released by the real appointment lifecycle instead.
          ...(typeof currentSourceId === 'string' &&
          currentSourceId !== appointment.id
            ? { activeFollowUpAppointmentId: FieldValue.delete() }
            : {})
        },
        { merge: true }
      );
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
      decision: plan.decision,
      dueAt: plan.dueAt
    };
  });
}

function followUpSnapshotOf(
  document: DocumentSnapshot
): ExistingFollowUpSnapshot | undefined {
  if (!document.exists) return undefined;
  const data: unknown = document.data();
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new DomainError(
      'INVALID_VALUE',
      'The follow-up decision is unreadable.'
    );
  }
  const record = data as Record<string, unknown>;
  const decision = record['decision'];
  if (decision !== 'required' && decision !== 'not_required') {
    throw new DomainError(
      'INVALID_VALUE',
      'The follow-up decision is unreadable.'
    );
  }
  const dueAt = record['dueAt'];
  if (dueAt === undefined || dueAt === null) {
    return { decision, dueAt: null };
  }
  if (typeof dueAt !== 'string' || dueAt.length === 0) {
    throw new DomainError(
      'INVALID_VALUE',
      'The follow-up decision is unreadable.'
    );
  }
  return { decision, dueAt };
}
