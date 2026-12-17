import {
  assertWithinActiveBookingLimit,
  isSlotOccupied
} from './appointment-rules.js';
import {
  outboxFor,
  type AppointmentSnapshot,
  type PlannedOutboxEntry,
  type PlannedPatientBookingGuardMutation
} from './appointment-transition.js';
import { outboxJobId } from './outbox.js';
import {
  planAuditEvent,
  type AuditContext,
  type AuditEventV2
} from './audit.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import {
  type PatientBookingGuardSnapshot,
  type SlotSnapshot
} from './booking-transaction.js';
import { DomainError } from './errors.js';
import {
  assertIdempotencyContext,
  planIdempotencyRecord,
  type IdempotencyContext,
  type PlannedIdempotencyRecord
} from './idempotency.js';
import { assertUtcTimestamp } from './timestamp.js';

// Staff-only (manager). Deliberately NOT re-exported from index.ts: the
// browser's vendored index.js is loaded by the patient page, which is held to
// a transfer budget. Import via '@beauessence/domain/no-show-correction'.

/**
 * C-03: a manager restores a `no_show` appointment to `confirmed` or `arrived`.
 * The no-show released the slot and the patient's booking-guard entry, so the
 * correction has to take both back inside the same transaction. Who may call it
 * (manager only) is an authorization question and stays outside the domain.
 */
export const NO_SHOW_CORRECTION_REASONS = [
  'no_show_staff_error',
  'no_show_patient_arrived_late'
] as const;
export type NoShowCorrectionReason =
  (typeof NO_SHOW_CORRECTION_REASONS)[number];
export type NoShowCorrectionStatus = 'confirmed' | 'arrived';

export interface NoShowCorrectionRequest {
  readonly appointmentId: string;
  readonly restoreTo: NoShowCorrectionStatus;
  /** `audit.reasonCode` must be one of `NO_SHOW_CORRECTION_REASONS`. */
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface NoShowCorrectionPlan {
  readonly appointmentId: string;
  readonly reserveSlotId: string;
  readonly nextStatus: NoShowCorrectionStatus;
  readonly updatedAt: string;
  readonly patientBookingGuard: PlannedPatientBookingGuardMutation;
  readonly auditEvent: AuditEventV2;
  readonly outboxJob: PlannedOutboxEntry;
  readonly idempotencyRecord: PlannedIdempotencyRecord;
}

export function planNoShowCorrection(
  request: NoShowCorrectionRequest,
  appointment: AppointmentSnapshot | undefined,
  slot: SlotSnapshot | undefined,
  patientBookingGuard: PatientBookingGuardSnapshot | undefined
): NoShowCorrectionPlan {
  assertUtcTimestamp(request.requestedAt, 'requestedAt');
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const reasonCode = request.audit.reasonCode;
  if (
    reasonCode === null ||
    !(NO_SHOW_CORRECTION_REASONS as readonly string[]).includes(reasonCode) ||
    (request.restoreTo !== 'confirmed' && request.restoreTo !== 'arrived')
  ) {
    throw new DomainError(
      'INVALID_VALUE',
      'A no-show correction needs a closed reason and a target status.'
    );
  }
  if (appointment === undefined) {
    throw new DomainError(
      'APPOINTMENT_NOT_FOUND',
      'The appointment does not exist.'
    );
  }
  if (appointment.status !== 'no_show') {
    throw new DomainError(
      'TRANSITION_NOT_ALLOWED',
      `An appointment in status "${appointment.status}" is not a no-show.`
    );
  }
  // Same Taipei day keeps the completion time inside one settlement period; a
  // missing start fails closed.
  if (
    appointment.startsAt === undefined ||
    taipeiCalendarDate(appointment.startsAt) !==
      taipeiCalendarDate(request.requestedAt)
  ) {
    throw new DomainError(
      'NO_SHOW_CORRECTION_NOT_SAME_DAY',
      'Only a no-show from today (Asia/Taipei) can be corrected.'
    );
  }
  // The slot is deliberately not checked against the clock: a no-show is past
  // its start by definition. It must be on the grid, free (or still named for
  // this very appointment) and of the appointment's kind.
  if (
    slot === undefined ||
    slot.id !== appointment.slotId ||
    (isSlotOccupied(slot.reservationId) &&
      slot.reservationId !== appointment.id)
  ) {
    throw new DomainError(
      'SLOT_UNAVAILABLE',
      'The slot does not exist or is already reserved.'
    );
  }
  if (slot.kind !== appointment.bookingKind) {
    throw new DomainError(
      'BOOKING_KIND_MISMATCH',
      'The slot belongs to a different booking kind.'
    );
  }
  const activeIds = patientBookingGuard?.activeAppointmentIds ?? [];
  if (activeIds.includes(appointment.id)) {
    throw new DomainError(
      'PATIENT_BOOKING_GUARD_MISMATCH',
      'The no-show appointment is still in the patient booking guard.'
    );
  }
  assertWithinActiveBookingLimit(activeIds.length);

  const auditEvent = planAuditEvent({
    eventId: `audit_${appointment.id}_no_show_corrected_${request.idempotency.recordId}`,
    occurredAt: request.requestedAt,
    action: 'appointment_no_show_corrected',
    resourceType: 'appointment',
    resourceId: appointment.id,
    before: { status: 'no_show', slotId: appointment.slotId },
    after: { status: request.restoreTo, slotId: appointment.slotId },
    context: request.audit
  });

  return {
    appointmentId: appointment.id,
    reserveSlotId: appointment.slotId,
    nextStatus: request.restoreTo,
    updatedAt: request.requestedAt,
    patientBookingGuard: {
      action: 'retain',
      guard: {
        activeAppointmentIds: [...activeIds, appointment.id],
        updatedAt: request.requestedAt
      }
    },
    auditEvent,
    outboxJob: {
      ...outboxFor(
        appointment.id,
        request.restoreTo,
        request.requestedAt,
        request.audit.correlationId,
        auditEvent.eventId,
        request.idempotency.recordId
      ),
      // Its own label, as for an arrival correction: the no-show event is
      // still on the calendar, so this job updates it.
      id: outboxJobId(
        `outbox_${appointment.id}_no_show_corrected_${request.idempotency.recordId}`
      )
    },
    idempotencyRecord: planIdempotencyRecord(
      request.idempotency,
      appointment.id,
      request.requestedAt
    )
  };
}
