import {
  outboxFor,
  type AppointmentSnapshot,
  type PlannedOutboxEntry
} from './appointment-transition.js';
import {
  planAuditEvent,
  type AuditContext,
  type AuditEventV2
} from './audit.js';
import { taipeiCalendarDate } from './booking-horizon.js';
import { DomainError } from './errors.js';
import {
  assertIdempotencyContext,
  planIdempotencyRecord,
  type IdempotencyContext,
  type PlannedIdempotencyRecord
} from './idempotency.js';
import { outboxJobId } from './outbox.js';
import { assertUtcTimestamp, isUtcIsoTimestamp } from './timestamp.js';

/**
 * OWNER-ANSWERS-2026-12-17: a manager takes a wrongly marked arrival back to
 * `confirmed`, on the appointment's own Asia/Taipei day only. An arrival keeps
 * the slot and the patient's booking-guard entry (planTransition retains both),
 * so nothing is re-taken here; the plan only flips the status and records it.
 */
export const ARRIVAL_CORRECTION_REASONS = [
  'arrival_wrong_patient',
  'arrival_not_yet_here'
] as const;
export type ArrivalCorrectionReason =
  (typeof ARRIVAL_CORRECTION_REASONS)[number];

/**
 * Whether an arrival may still be taken back at `nowMs`: the appointment's
 * Taipei date equals the clock's. A missing or unparseable start, or a clock
 * that is not a plain UTC instant, fails closed. The browser calls this to
 * decide whether to show the action; the planner asserts it.
 */
export function isArrivalCorrectionDue(
  startsAt: string | undefined,
  nowMs: number
): boolean {
  const now = new Date(nowMs);
  const nowIso = Number.isNaN(now.getTime()) ? '' : now.toISOString();
  if (
    startsAt === undefined ||
    !isUtcIsoTimestamp(startsAt) ||
    !isUtcIsoTimestamp(nowIso)
  ) {
    return false;
  }
  return taipeiCalendarDate(nowIso) === taipeiCalendarDate(startsAt);
}

export interface ArrivalCorrectionRequest {
  readonly appointmentId: string;
  /** `audit.reasonCode` must be one of `ARRIVAL_CORRECTION_REASONS`. */
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface ArrivalCorrectionPlan {
  readonly appointmentId: string;
  readonly nextStatus: 'confirmed';
  readonly updatedAt: string;
  readonly auditEvent: AuditEventV2;
  readonly outboxJob: PlannedOutboxEntry;
  readonly idempotencyRecord: PlannedIdempotencyRecord;
}

export function planArrivalCorrection(
  request: ArrivalCorrectionRequest,
  appointment: AppointmentSnapshot | undefined
): ArrivalCorrectionPlan {
  assertUtcTimestamp(request.requestedAt, 'requestedAt');
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const reasonCode = request.audit.reasonCode;
  if (
    reasonCode === null ||
    !(ARRIVAL_CORRECTION_REASONS as readonly string[]).includes(reasonCode)
  ) {
    throw new DomainError(
      'INVALID_VALUE',
      'An arrival correction needs a closed reason.'
    );
  }
  if (appointment === undefined) {
    throw new DomainError(
      'APPOINTMENT_NOT_FOUND',
      'The appointment does not exist.'
    );
  }
  if (appointment.status !== 'arrived') {
    throw new DomainError(
      'TRANSITION_NOT_ALLOWED',
      `An appointment in status "${appointment.status}" has not arrived.`
    );
  }
  if (
    !isArrivalCorrectionDue(
      appointment.startsAt,
      Date.parse(request.requestedAt)
    )
  ) {
    throw new DomainError(
      'TRANSITION_NOT_ALLOWED',
      'Only an arrival from today (Asia/Taipei) can be taken back.'
    );
  }

  const auditEvent = planAuditEvent({
    eventId: `audit_${appointment.id}_arrival_corrected_${request.idempotency.recordId}`,
    occurredAt: request.requestedAt,
    action: 'appointment_arrival_corrected',
    resourceType: 'appointment',
    resourceId: appointment.id,
    before: { status: 'arrived', slotId: appointment.slotId },
    after: { status: 'confirmed', slotId: appointment.slotId },
    context: request.audit
  });

  return {
    appointmentId: appointment.id,
    nextStatus: 'confirmed',
    updatedAt: request.requestedAt,
    auditEvent,
    outboxJob: {
      ...outboxFor(
        appointment.id,
        'confirmed',
        request.requestedAt,
        request.audit.correlationId,
        auditEvent.eventId,
        request.idempotency.recordId
      ),
      // Its own label: `_confirmed_` is the booking's first job, which creates
      // the event; this one updates it.
      id: outboxJobId(
        `outbox_${appointment.id}_arrival_corrected_${request.idempotency.recordId}`
      )
    },
    idempotencyRecord: planIdempotencyRecord(
      request.idempotency,
      appointment.id,
      request.requestedAt
    )
  };
}
