import { OPEN_STATUSES } from './appointment-rules.js';
import {
  planAuditEvent,
  type AuditContext,
  type AuditEventV2
} from './audit.js';
import { calendarEventIdForFollowUp } from './calendar-event-id.js';
import { DomainError } from './errors.js';
import { outboxJobId } from './outbox.js';
import {
  assertIdempotencyContext,
  planIdempotencyRecord,
  type IdempotencyContext,
  type PlannedIdempotencyRecord
} from './idempotency.js';
import {
  followUpGridTimes,
  isValidLocalDate,
  type Schedule
} from './schedule.js';
import { assertUtcTimestamp } from './timestamp.js';

/**
 * Follow-up decision: required means come back, not “book a time now”.
 * Optional paired target metadata is not a reserved appointment.
 */

export type FollowUpDecisionValue = 'required' | 'not_required';

/** Effective entitlement and its independently booked visit. */
export interface PatientFollowUpState {
  readonly required: boolean;
  readonly sourceAppointmentId?: string;
  readonly sourceFollowUpId?: string;
  readonly activeFollowUpAppointmentId?: string;
}

export type EffectiveFollowUpState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'resolved'; readonly state: PatientFollowUpState };

function followUpRecord(
  value: unknown
): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function isFollowUpReference(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Validate a stored pointer before an adapter uses it as a document path. */
export function followUpActivePointerId(stored: unknown): string | undefined {
  const active = followUpRecord(stored)?.['activeFollowUpAppointmentId'];
  return isFollowUpReference(active) ? active : undefined;
}

/**
 * WP-B8/B11: a real, active same-patient follow-up is independent of the
 * latest instruction. A completed visit consumes its previous round, unless
 * the visit is itself the source of the next round. A cancelled, no-show or
 * deleted visit does not use up the entitlement. Contradictory data must not
 * authorize a new reservation or disclose another patient's visit.
 *
 * Adapters read the appointment named by followUpActivePointerId in the same
 * operation; undefined denotes a genuinely absent document, not a failed read.
 * This is a read/decision model only; it does not rewrite historical rows.
 */
export function resolveEffectiveFollowUpState(
  stored: unknown,
  patientId: string,
  activeAppointment: unknown
): EffectiveFollowUpState {
  if (stored === undefined) return { kind: 'absent' };
  const record = followUpRecord(stored);
  if (record === undefined || !isFollowUpReference(patientId))
    return { kind: 'invalid' };
  const required = record['required'];
  const source = record['sourceAppointmentId'];
  const sourceFollowUp = record['sourceFollowUpId'];
  const active = record['activeFollowUpAppointmentId'];
  if (
    typeof required !== 'boolean' ||
    (source !== undefined && !isFollowUpReference(source)) ||
    (sourceFollowUp !== undefined && !isFollowUpReference(sourceFollowUp)) ||
    (active !== undefined && active !== null && !isFollowUpReference(active))
  ) {
    return { kind: 'invalid' };
  }
  const state: PatientFollowUpState = {
    required,
    ...(source === undefined ? {} : { sourceAppointmentId: source }),
    ...(sourceFollowUp === undefined
      ? {}
      : { sourceFollowUpId: sourceFollowUp })
  };
  if (typeof active !== 'string' || activeAppointment === undefined)
    return { kind: 'resolved', state };
  const appointment = followUpRecord(activeAppointment);
  if (
    appointment === undefined ||
    appointment['patientId'] !== patientId ||
    appointment['bookingKind'] !== 'follow_up'
  ) {
    return { kind: 'invalid' };
  }
  const appointmentSource = appointment['sourceAppointmentId'];
  const appointmentSourceFollowUp = appointment['sourceFollowUpId'];
  if (
    (appointmentSource !== undefined &&
      !isFollowUpReference(appointmentSource)) ||
    (appointmentSourceFollowUp !== undefined &&
      !isFollowUpReference(appointmentSourceFollowUp)) ||
    (source !== undefined &&
      source !== active &&
      appointmentSource !== undefined &&
      appointmentSource !== source) ||
    (source !== active &&
      sourceFollowUp !== undefined &&
      appointmentSourceFollowUp !== undefined &&
      appointmentSourceFollowUp !== sourceFollowUp)
  ) {
    return { kind: 'invalid' };
  }
  const status = appointment['status'];
  if (OPEN_STATUSES.some((open) => open === status))
    return {
      kind: 'resolved',
      state: { ...state, activeFollowUpAppointmentId: active }
    };
  if (status === 'cancelled' || status === 'no_show')
    return { kind: 'resolved', state };
  if (status === 'completed')
    return {
      kind: 'resolved',
      state: { ...state, required: required && source === active }
    };
  return { kind: 'invalid' };
}

export interface FollowUpDecisionRequest {
  readonly appointmentId: string;
  readonly decision: FollowUpDecisionValue;
  /** Optional Taipei date (YYYY-MM-DD). Paired with `dueTime` when present. */
  readonly dueDate?: string;
  /** Optional Taipei time (HH:MM) on the follow-up grid. Paired with `dueDate`. */
  readonly dueTime?: string;
  /** The instruction the form showed, `null` for none; absent: not compared. */
  readonly seenFollowUp?: ExistingFollowUpSnapshot | null;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

/** 決定所依據的就診。只有已完成到診可以決定回診。 */
export interface FollowUpSourceSnapshot {
  readonly id: string;
  readonly patientId: string;
  readonly status: string;
}

/** 這筆就診先前的回診決定；沒有則為 undefined。 */
export interface ExistingFollowUpSnapshot {
  readonly decision: FollowUpDecisionValue;
  readonly dueAt: string | null;
}

export interface PlannedFollowUpProjection {
  readonly id: string;
  readonly type: 'calendar_projection_requested';
  readonly appointmentId: string;
  /** 標示這是回診提醒的投影，而非就診本身的投影。 */
  readonly followUpSourceId: string;
  readonly correlationId: string;
  readonly causationId: string;
  readonly appointmentStatus:
    'follow_up_required' | 'follow_up_not_required' | 'follow_up_scheduled';
  readonly startsAt?: string;
  readonly idempotencyKey: string;
  readonly status: 'pending';
  readonly attempts: 0;
  readonly createdAt: string;
  /** 立即到期。worker 以 nextAttemptAt <= now 查詢，缺欄位的工作查不到。 */
  readonly nextAttemptAt: string;
}

export interface FollowUpDecisionPlan {
  readonly appointmentId: string;
  readonly patientId: string;
  readonly decision: FollowUpDecisionValue;
  /** Optional target instant. Null when unscheduled or not_required. */
  readonly dueAt: string | null;
  readonly decidedAt: string;
  readonly auditEvent: AuditEventV2;
  /** Reminder job. Omit startsAt when required-but-unscheduled. */
  readonly outboxJob: PlannedFollowUpProjection;
  readonly idempotencyRecord: PlannedIdempotencyRecord;
}

const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const CLINIC_UTC_OFFSET = '+08:00';

/** 台北的日期時間轉成 UTC 時間點；台灣無日光節約時間，偏移全年固定。 */
export function taipeiInstant(date: string, time: string): string {
  if (!isValidLocalDate(date) || !TIME_PATTERN.test(time)) {
    throw new DomainError(
      'INVALID_VALUE',
      'Taipei wall-clock time must use a real date and HH:MM time.'
    );
  }
  return new Date(`${date}T${time}:00${CLINIC_UTC_OFFSET}`).toISOString();
}

/** A reminder is separate from a real appointment but always uses the same
 * stable event id for the source visit. Every occurrence has its own job id. */
export function planFollowUpProjection(input: {
  readonly sourceAppointmentId: string;
  readonly status: PlannedFollowUpProjection['appointmentStatus'];
  readonly requestedAt: string;
  readonly correlationId: string;
  readonly causationId: string;
  readonly occurrence: string;
  readonly startsAt?: string;
}): PlannedFollowUpProjection {
  return {
    id: outboxJobId(
      `outbox_followup_${input.sourceAppointmentId}_${input.occurrence}`
    ),
    type: 'calendar_projection_requested',
    appointmentId: input.sourceAppointmentId,
    followUpSourceId: input.sourceAppointmentId,
    correlationId: input.correlationId,
    causationId: input.causationId,
    appointmentStatus: input.status,
    ...(input.startsAt === undefined ? {} : { startsAt: input.startsAt }),
    idempotencyKey: calendarEventIdForFollowUp(input.sourceAppointmentId),
    status: 'pending',
    attempts: 0,
    createdAt: input.requestedAt,
    nextAttemptAt: input.requestedAt
  };
}

export function planFollowUpDecision(
  request: FollowUpDecisionRequest,
  appointment: FollowUpSourceSnapshot | undefined,
  schedule: Schedule | undefined,
  existing?: ExistingFollowUpSnapshot
): FollowUpDecisionPlan {
  assertUtcTimestamp(request.requestedAt, 'requestedAt');
  assertIdempotencyContext(request.idempotency, request.audit.actorId);

  if (appointment === undefined) {
    throw new DomainError(
      'APPOINTMENT_NOT_FOUND',
      'The appointment does not exist.'
    );
  }
  // 回診是「這次看完之後」的決定。還沒到診就先決定，等於在結果出來前就寫下
  // 結論；取消或未到的就診更沒有可決定的內容。
  if (appointment.status !== 'completed') {
    throw new DomainError(
      'FOLLOW_UP_NOT_DECIDABLE',
      'Only a completed visit can carry a follow-up decision.'
    );
  }

  let dueAt: string | null = null;
  const hasDate = request.dueDate !== undefined;
  const hasTime = request.dueTime !== undefined;
  if (request.decision === 'required') {
    if (hasDate !== hasTime) {
      throw new DomainError(
        'INVALID_VALUE',
        'A required follow-up target must include both a date and a time, or neither.'
      );
    }
    if (hasDate && hasTime) {
      const { dueDate, dueTime } = request;
      if (dueDate === undefined || !isValidLocalDate(dueDate)) {
        throw new DomainError(
          'INVALID_VALUE',
          'A follow-up target needs a real calendar date.'
        );
      }
      if (dueTime === undefined || !TIME_PATTERN.test(dueTime)) {
        throw new DomainError(
          'INVALID_VALUE',
          'A follow-up target needs an HH:MM time.'
        );
      }
      if (schedule === undefined) {
        throw new DomainError(
          'INVALID_VALUE',
          'A published schedule is required to record a follow-up target.'
        );
      }
      const bookable = followUpGridTimes(schedule, dueDate);
      if (bookable.length === 0) {
        throw new DomainError(
          'FOLLOW_UP_DAY_CLOSED',
          `The clinic is closed on ${dueDate}.`
        );
      }
      if (!bookable.includes(dueTime)) {
        throw new DomainError(
          'FOLLOW_UP_TIME_OFF_GRID',
          `${dueTime} is not a bookable follow-up time on ${dueDate}.`
        );
      }
      dueAt = taipeiInstant(dueDate, dueTime);
    }
  } else if (request.dueDate !== undefined || request.dueTime !== undefined) {
    // 不需要回診卻帶著目標時間，代表呼叫端狀態不一致；沉默丟掉會讓稽核與
    // UI 各說各話。
    throw new DomainError(
      'INVALID_VALUE',
      'A follow-up that is not required must not carry a target time.'
    );
  }

  const auditEvent = planAuditEvent({
    eventId: `audit_${appointment.id}_follow_up_${request.idempotency.recordId}`,
    occurredAt: request.requestedAt,
    action: 'follow_up_decided',
    resourceType: 'appointment',
    resourceId: appointment.id,
    before:
      existing === undefined
        ? null
        : { followUpStatus: existing.decision, dueAt: existing.dueAt },
    after: { followUpStatus: request.decision, dueAt },
    context: request.audit
  });

  return {
    appointmentId: appointment.id,
    patientId: appointment.patientId,
    decision: request.decision,
    dueAt,
    decidedAt: request.requestedAt,
    auditEvent,
    outboxJob: planFollowUpProjection({
      sourceAppointmentId: appointment.id,
      status:
        request.decision === 'required'
          ? 'follow_up_required'
          : 'follow_up_not_required',
      requestedAt: request.requestedAt,
      correlationId: request.audit.correlationId,
      causationId: auditEvent.eventId,
      occurrence: `${request.decision}_${request.idempotency.recordId}`,
      ...(dueAt === null ? {} : { startsAt: dueAt })
    }),
    idempotencyRecord: planIdempotencyRecord(
      request.idempotency,
      appointment.id,
      request.requestedAt
    )
  };
}

/** The facts about one visit that decide whether it may take over the round. */
export interface FollowUpVisitFacts {
  readonly patientId: string;
  readonly startsAt?: string | undefined;
}

/**
 * Why a visit may not record the doctor's instruction: its facts or the
 * source's cannot be compared, a later visit already owns the round, or a
 * return visit of the earlier round is still open.
 */
export type FollowUpSourceRefusal =
  'unreadable' | 'newer_visit' | 'open_follow_up';

/**
 * Whether `visit` may record the doctor's instruction, given the patient's
 * effective state and the visit that state names as its source: undefined, or
 * the refusal. Only an open return visit is staff's to settle, so it is named
 * last; settling it would not help a visit that another reason refuses too.
 *
 * A different source may advance the entitlement only from a later completed
 * visit, never by revising a historical round, and a live scheduled
 * appointment from another round cannot be displaced. A deleted source row
 * (`currentSource` undefined) is not a later round (as in
 * followUpSourceOwnerCompatible): refusing it locked the patient out of every
 * new decision. Deliberate trade-off: with no row to date, any visit of this
 * patient (even an older round) may decide and becomes the new source.
 *
 * The decision transaction enforces it; the staff list uses the same rule so
 * it never offers a visit whose instruction would be refused.
 */
export function followUpSourceRefusal(
  visit: FollowUpVisitFacts & { readonly id: string },
  state: PatientFollowUpState | undefined,
  currentSource: FollowUpVisitFacts | undefined
): FollowUpSourceRefusal | undefined {
  const sourceId = state?.sourceAppointmentId;
  if (sourceId === visit.id) return undefined;
  const active = state?.activeFollowUpAppointmentId;
  const open = active !== undefined && active !== visit.id;
  // A follow-up from before the system names no visit; while it is open, its
  // completion would use up what this visit is told (OWNER-ANSWERS-2026-12-28).
  if (sourceId === undefined) return open ? 'open_follow_up' : undefined;
  if (visit.startsAt === undefined) return 'unreadable';
  if (currentSource !== undefined) {
    if (
      currentSource.patientId !== visit.patientId ||
      currentSource.startsAt === undefined
    )
      return 'unreadable';
    const later =
      Date.parse(visit.startsAt) - Date.parse(currentSource.startsAt);
    if (Number.isNaN(later)) return 'unreadable';
    if (later <= 0) return 'newer_visit';
  }
  return open ? 'open_follow_up' : undefined;
}

/** `followUpSourceRefusal` as a yes or no. */
export function mayBecomeFollowUpSource(
  ...facts: Parameters<typeof followUpSourceRefusal>
): boolean {
  return followUpSourceRefusal(...facts) === undefined;
}
