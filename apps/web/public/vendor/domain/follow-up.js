import { planAuditEvent } from './audit.js';
import { calendarEventIdForFollowUp } from './calendar-event-id.js';
import { DomainError } from './errors.js';
import { assertIdempotencyContext, planIdempotencyRecord } from './idempotency.js';
import { followUpGridTimes, isValidLocalDate } from './schedule.js';
import { assertUtcTimestamp } from './timestamp.js';
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const CLINIC_UTC_OFFSET = '+08:00';
/** 台北的日期時間轉成 UTC 時間點；台灣無日光節約時間，偏移全年固定。 */
export function taipeiInstant(date, time) {
    if (!isValidLocalDate(date) || !TIME_PATTERN.test(time)) {
        throw new DomainError('INVALID_VALUE', 'Taipei wall-clock time must use a real date and HH:MM time.');
    }
    return new Date(`${date}T${time}:00${CLINIC_UTC_OFFSET}`).toISOString();
}
/** A reminder is separate from a real appointment but always uses the same
 * stable event id for the source visit. Every occurrence has its own job id. */
export function planFollowUpProjection(input) {
    return {
        id: `outbox_followup_${input.sourceAppointmentId}_${input.occurrence}`,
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
export function planFollowUpDecision(request, appointment, schedule, existing) {
    assertUtcTimestamp(request.requestedAt, 'requestedAt');
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    if (appointment === undefined) {
        throw new DomainError('APPOINTMENT_NOT_FOUND', 'The appointment does not exist.');
    }
    // 回診是「這次看完之後」的決定。還沒到診就先決定，等於在結果出來前就寫下
    // 結論；取消或未到的就診更沒有可決定的內容。
    if (appointment.status !== 'completed') {
        throw new DomainError('FOLLOW_UP_NOT_DECIDABLE', 'Only a completed visit can carry a follow-up decision.');
    }
    let dueAt = null;
    const hasDate = request.dueDate !== undefined;
    const hasTime = request.dueTime !== undefined;
    if (request.decision === 'required') {
        if (hasDate !== hasTime) {
            throw new DomainError('INVALID_VALUE', 'A required follow-up target must include both a date and a time, or neither.');
        }
        if (hasDate && hasTime) {
            const { dueDate, dueTime } = request;
            if (dueDate === undefined || !isValidLocalDate(dueDate)) {
                throw new DomainError('INVALID_VALUE', 'A follow-up target needs a real calendar date.');
            }
            if (dueTime === undefined || !TIME_PATTERN.test(dueTime)) {
                throw new DomainError('INVALID_VALUE', 'A follow-up target needs an HH:MM time.');
            }
            if (schedule === undefined) {
                throw new DomainError('INVALID_VALUE', 'A published schedule is required to record a follow-up target.');
            }
            const bookable = followUpGridTimes(schedule, dueDate);
            if (bookable.length === 0) {
                throw new DomainError('FOLLOW_UP_DAY_CLOSED', `The clinic is closed on ${dueDate}.`);
            }
            if (!bookable.includes(dueTime)) {
                throw new DomainError('FOLLOW_UP_TIME_OFF_GRID', `${dueTime} is not a bookable follow-up time on ${dueDate}.`);
            }
            dueAt = taipeiInstant(dueDate, dueTime);
        }
    }
    else if (request.dueDate !== undefined || request.dueTime !== undefined) {
        // 不需要回診卻帶著目標時間，代表呼叫端狀態不一致；沉默丟掉會讓稽核與
        // UI 各說各話。
        throw new DomainError('INVALID_VALUE', 'A follow-up that is not required must not carry a target time.');
    }
    const auditEvent = planAuditEvent({
        eventId: `audit_${appointment.id}_follow_up_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: 'follow_up_decided',
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: existing === undefined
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
            status: request.decision === 'required'
                ? 'follow_up_required'
                : 'follow_up_not_required',
            requestedAt: request.requestedAt,
            correlationId: request.audit.correlationId,
            causationId: auditEvent.eventId,
            occurrence: `${request.decision}_${request.idempotency.recordId}`,
            ...(dueAt === null ? {} : { startsAt: dueAt })
        }),
        idempotencyRecord: planIdempotencyRecord(request.idempotency, appointment.id, request.requestedAt)
    };
}
