import { assertReschedulable, assertTransitionAllowed, assertWithinSelfCancelWindow, assertWithinSelfRescheduleWindow, OPEN_STATUSES } from './appointment-rules.js';
import { assertVisitTransitionTimely } from './appointment-visit-timing.js';
import { planAuditEvent } from './audit.js';
import { assertSlotNotInPast } from './booking-horizon.js';
import { assertSlotMeetsLeadFor, assertSlotWithinHorizonFor } from './booking-lead.js';
import { patientBookingGuardHolds } from './booking-transaction.js';
import { CALENDAR_RESCHEDULE_HISTORY_MAX, calendarEventIdForAppointment } from './calendar-event-id.js';
import { changeRequestedByOf } from './contact-list.js';
import { DomainError } from './errors.js';
import { outboxJobId } from './outbox.js';
import { assertIdempotencyContext, planIdempotencyRecord } from './idempotency.js';
import { assertUtcTimestamp, isUtcIsoTimestamp } from './timestamp.js';
/**
 * Every start that may have a free "改期" event after this move: the list so
 * far plus the original time. It only grows. The calendar shows one event per
 * listed start except the booking's current one, so moving back hides an event
 * without forgetting it, and a deletion can always find them all even when an
 * earlier job never reached Google. A full list takes nothing new, and no
 * event is left for that move.
 */
export function planRescheduleHistory(current, previousStartsAt, nextStartsAt) {
    return previousStartsAt === undefined ||
        previousStartsAt === nextStartsAt ||
        current.includes(previousStartsAt) ||
        current.length >= CALENDAR_RESCHEDULE_HISTORY_MAX
        ? current
        : [...current, previousStartsAt];
}
const AUDIT_ACTIONS = {
    request_cancellation: 'cancellation_requested',
    cancel: 'appointment_cancelled',
    arrive: 'appointment_arrived',
    complete: 'appointment_completed',
    no_show: 'appointment_no_show'
};
const NEXT_STATUS = {
    request_cancellation: 'cancellation_requested',
    cancel: 'cancelled',
    arrive: 'arrived',
    complete: 'completed',
    no_show: 'no_show'
};
/** The successful response is determined by the command, not by a later lifecycle state. */
export function transitionResultStatus(transition) {
    return NEXT_STATUS[transition];
}
function assertIdentifier(value, fieldName) {
    if (!/^[A-Za-z0-9_:-]{1,128}$/.test(value)) {
        throw new DomainError('INVALID_VALUE', `${fieldName} must be an opaque identifier.`);
    }
}
export function parseAppointmentSnapshot(id, data) {
    assertIdentifier(id, 'id');
    try {
        if (data === null || typeof data !== 'object' || Array.isArray(data)) {
            throw new Error();
        }
        const record = data;
        if (Object.prototype.hasOwnProperty.call(record, 'schemaVersion') &&
            record['schemaVersion'] !== 1) {
            throw new Error();
        }
        const slotId = record['slotId'];
        const patientId = record['patientId'];
        if (typeof slotId !== 'string' || slotId === '') {
            throw new Error();
        }
        if (typeof patientId !== 'string' || patientId === '') {
            throw new Error();
        }
        assertIdentifier(slotId, 'slotId');
        assertIdentifier(patientId, 'patientId');
        const bookingKind = record['bookingKind'];
        if (bookingKind !== 'initial' && bookingKind !== 'follow_up') {
            throw new Error();
        }
        const status = record['status'];
        if (status !== 'confirmed' &&
            status !== 'arrived' &&
            status !== 'cancellation_requested' &&
            status !== 'cancelled' &&
            status !== 'completed' &&
            status !== 'no_show') {
            throw new Error();
        }
        const startsAt = record['startsAt'];
        if (startsAt !== undefined) {
            if (typeof startsAt !== 'string') {
                throw new Error();
            }
            assertUtcTimestamp(startsAt, 'startsAt');
        }
        // A malformed list is dropped, not fatal: it only decides which free
        // "改期" events a later delete removes.
        const rescheduledFrom = record['calendarRescheduledFrom'];
        const history = Array.isArray(rescheduledFrom)
            ? rescheduledFrom.filter((value) => typeof value === 'string' && isUtcIsoTimestamp(value))
            : [];
        return {
            id,
            slotId,
            patientId,
            bookingKind,
            status,
            ...(typeof startsAt === 'string' ? { startsAt } : {}),
            ...(history.length === 0 ? {} : { calendarRescheduledFrom: history })
        };
    }
    catch {
        throw new DomainError('INVALID_VALUE', 'The appointment is unreadable.');
    }
}
export function outboxFor(appointmentId, status, at, correlationId, causationId, recordId) {
    return {
        id: outboxJobId(`outbox_${appointmentId}_${status}_${recordId}`),
        type: 'calendar_projection_requested',
        appointmentId,
        correlationId,
        causationId,
        appointmentStatus: status,
        // 一筆預約一個日曆事件：每次狀態變化都是更新或刪除同一個事件，而不是
        // 再開一格。鍵的組成與編碼集中在 calendar-event-id.ts。
        idempotencyKey: calendarEventIdForAppointment(appointmentId),
        status: 'pending',
        attempts: 0,
        createdAt: at,
        nextAttemptAt: at
    };
}
function assertPatientBookingGuardOwnedBy(appointment, guard) {
    if (!patientBookingGuardHolds(guard, appointment.id)) {
        throw new DomainError('PATIENT_BOOKING_GUARD_MISMATCH', 'The patient booking guard does not belong to the appointment.');
    }
}
function normalizedGuard(guard, updatedAt) {
    return {
        activeAppointmentIds: guard.activeAppointmentIds,
        updatedAt
    };
}
function releaseGuardMutation(guard, appointmentId, updatedAt) {
    const remaining = guard.activeAppointmentIds.filter((id) => id !== appointmentId);
    if (remaining.length === 0) {
        return { action: 'release', activeAppointmentId: appointmentId };
    }
    return {
        action: 'release',
        activeAppointmentId: appointmentId,
        remainingGuard: {
            activeAppointmentIds: remaining,
            updatedAt
        }
    };
}
export function planTransition(request, appointment, patientBookingGuard) {
    assertUtcTimestamp(request.requestedAt, 'requestedAt');
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    if (appointment === undefined ||
        (request.expectedPatientId !== undefined &&
            appointment.patientId !== request.expectedPatientId)) {
        throw new DomainError('APPOINTMENT_NOT_FOUND', 'The appointment does not exist.');
    }
    if (request.expectedPatientId !== undefined) {
        assertWithinSelfCancelWindow(appointment.startsAt, request.requestedAt);
        // Only staff may record that somebody came and left again.
        if (appointment.status === 'arrived')
            throw new DomainError('TRANSITION_NOT_ALLOWED', 'A patient cannot change a visit that has arrived.');
    }
    if (request.nhiCardMissing === true && request.transition !== 'complete') {
        throw new DomainError('INVALID_VALUE', 'Only a completion can record a missing NHI card.');
    }
    assertTransitionAllowed(request.transition, appointment.status);
    assertVisitTransitionTimely(request.transition, appointment.startsAt, request.requestedAt);
    assertPatientBookingGuardOwnedBy(appointment, patientBookingGuard);
    const nextStatus = transitionResultStatus(request.transition);
    // 取消與未到會把時段還給其他患者；提出取消只是等櫃台確認，到診與完成
    // 都是已經發生的事實，兩者都不釋出時段、也不刪日曆事件。
    const releasesSlot = request.transition === 'cancel' || request.transition === 'no_show';
    let action = AUDIT_ACTIONS[request.transition];
    if (request.nhiCardMissing === true) {
        action = 'appointment_completed_without_nhi_card';
    }
    const auditEvent = planAuditEvent({
        eventId: `audit_${appointment.id}_${nextStatus}_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action,
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: {
            status: appointment.status,
            slotId: appointment.slotId
        },
        after: {
            status: nextStatus,
            slotId: appointment.slotId
        },
        context: request.audit
    });
    return {
        appointmentId: appointment.id,
        nextStatus,
        updatedAt: request.requestedAt,
        ...(request.transition === 'complete'
            ? { completedAt: request.requestedAt }
            : {}),
        ...(request.nhiCardMissing === true ? { nhiCardMissing: true } : {}),
        // expectedPatientId 來自驗證結果，代表患者本人自助請求。
        ...(request.transition === 'cancel' &&
            request.expectedPatientId !== undefined
            ? { patientCancelledAt: request.requestedAt }
            : {}),
        ...(request.transition === 'cancel'
            ? {
                changeRequestedBy: changeRequestedByOf({
                    verifiedPatient: request.expectedPatientId !== undefined,
                    declared: request.changeRequestedBy
                })
            }
            : {}),
        ...(releasesSlot ? { releaseSlotId: appointment.slotId } : {}),
        patientBookingGuard: request.transition === 'request_cancellation' ||
            request.transition === 'arrive'
            ? {
                action: 'retain',
                guard: normalizedGuard(patientBookingGuard, request.requestedAt)
            }
            : releaseGuardMutation(patientBookingGuard, appointment.id, request.requestedAt),
        auditEvent,
        outboxJob: outboxFor(appointment.id, nextStatus, request.requestedAt, request.audit.correlationId, auditEvent.eventId, request.idempotency.recordId),
        idempotencyRecord: planIdempotencyRecord(request.idempotency, appointment.id, request.requestedAt)
    };
}
/**
 * Plans the removal of an appointment record.
 *
 * There is deliberately no status guard: unlike a transition, deletion is not a
 * step in the lifecycle, so every status is deletable. What the plan must get
 * right instead is that nothing the row was holding is silently leaked — the
 * slot and the patient booking guard are both released, and the Calendar event
 * is cancelled rather than left orphaned on a doctor's calendar.
 */
export function planDeletion(request, appointment, patientBookingGuard) {
    assertUtcTimestamp(request.requestedAt, 'requestedAt');
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    if (appointment === undefined) {
        throw new DomainError('APPOINTMENT_NOT_FOUND', 'The appointment does not exist.');
    }
    if (request.audit.reasonCode === null) {
        throw new DomainError('INVALID_VALUE', 'Deleting an appointment requires a reason code.');
    }
    // 取消與未到早已釋出時段，那一格可能已經是別人的。完成不釋出時段（見
    // planTransition），所以刪除已完成的預約時要還出來，否則那一格指著一筆不存在
    // 的預約，沒有人約得到。
    const isOpen = OPEN_STATUSES.includes(appointment.status);
    const holdsSlot = isOpen || appointment.status === 'completed';
    // 開放中的預約必須仍列在病患 guard 的未完成集合裡；終局狀態在生命週期
    // 轉換時已釋出，所以刪除 cancelled/completed/no_show 時不能再要求它存在。
    // 回傳的 release mutation 仍指向被刪預約，repository 會確認該 ID 仍在集合
    // 裡才寫入，因此也不會誤刪病患其他未完成預約的 guard。
    let patientGuardMutation = {
        action: 'release',
        activeAppointmentId: appointment.id
    };
    if (isOpen) {
        assertPatientBookingGuardOwnedBy(appointment, patientBookingGuard);
        patientGuardMutation = releaseGuardMutation(patientBookingGuard, appointment.id, request.requestedAt);
    }
    const auditEvent = planAuditEvent({
        eventId: `audit_${appointment.id}_deleted_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: 'appointment_deleted',
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: {
            status: appointment.status,
            slotId: appointment.slotId
        },
        // 刪除之後沒有後狀態可記；`before` 與 reasonCode 就是這筆紀錄存在過的
        // 全部證據。
        after: null,
        context: request.audit
    });
    return {
        appointmentId: appointment.id,
        deletedAt: request.requestedAt,
        ...(holdsSlot ? { releaseSlotId: appointment.slotId } : {}),
        patientBookingGuard: patientGuardMutation,
        auditEvent,
        outboxJob: {
            ...outboxFor(appointment.id, 'deleted', request.requestedAt, request.audit.correlationId, auditEvent.eventId, request.idempotency.recordId),
            // The record is gone by the time the worker runs: carry the free "改期"
            // events it has to take down with the booking's own.
            ...(appointment.calendarRescheduledFrom === undefined
                ? {}
                : { historyStartsAt: appointment.calendarRescheduledFrom })
        },
        idempotencyRecord: planIdempotencyRecord(request.idempotency, appointment.id, request.requestedAt)
    };
}
export function planReschedule(request, appointment, targetSlot, patientBookingGuard) {
    assertUtcTimestamp(request.requestedAt, 'requestedAt');
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    if (appointment === undefined ||
        (request.expectedPatientId !== undefined &&
            appointment.patientId !== request.expectedPatientId)) {
        throw new DomainError('APPOINTMENT_NOT_FOUND', 'The appointment does not exist.');
    }
    if (request.expectedPatientId !== undefined) {
        assertWithinSelfRescheduleWindow(appointment.startsAt, request.requestedAt);
    }
    // assertReschedulable 是 assertion 函式，通過後 targetSlot 已窄化為 SlotSnapshot。
    assertReschedulable(appointment.status, appointment.slotId, targetSlot, appointment.bookingKind);
    assertSlotNotInPast(targetSlot.startsAt, request.requestedAt);
    assertSlotMeetsLeadFor(targetSlot.startsAt, request.requestedAt, request.audit.actorRole);
    assertSlotWithinHorizonFor(targetSlot.startsAt, request.requestedAt, request.audit.actorRole);
    assertPatientBookingGuardOwnedBy(appointment, patientBookingGuard);
    const auditEvent = planAuditEvent({
        eventId: `audit_${appointment.id}_rescheduled_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: 'appointment_rescheduled',
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: {
            status: appointment.status,
            slotId: appointment.slotId
        },
        after: {
            status: 'confirmed',
            slotId: targetSlot.id
        },
        context: request.audit
    });
    const history = planRescheduleHistory(appointment.calendarRescheduledFrom ?? [], appointment.startsAt, targetSlot.startsAt);
    return {
        appointmentId: appointment.id,
        releaseSlotId: appointment.slotId,
        reserveSlotId: targetSlot.id,
        startsAt: targetSlot.startsAt,
        calendarRescheduledFrom: history,
        nextStatus: 'confirmed',
        updatedAt: request.requestedAt,
        ...(request.expectedPatientId === undefined
            ? {}
            : { patientRescheduledAt: request.requestedAt }),
        changeRequestedBy: changeRequestedByOf({
            verifiedPatient: request.expectedPatientId !== undefined,
            declared: request.changeRequestedBy
        }),
        patientBookingGuard: {
            action: 'retain',
            guard: normalizedGuard(patientBookingGuard, request.requestedAt)
        },
        auditEvent,
        outboxJob: {
            ...outboxFor(appointment.id, 'confirmed', request.requestedAt, request.audit.correlationId, auditEvent.eventId, request.idempotency.recordId),
            // recordId 每次請求唯一，故不再放 slot id：帶上它 id 會到 135 字元，超過
            // outbox 的 128 上限而被 worker 判為無法讀取。
            // 工作本身要能與原本的成立工作區分（否則會被視為同一筆而覆蓋），但
            // 日曆事件仍是同一個——改期是把事件搬到新時間，不是再開一格。
            id: outboxJobId(`outbox_${appointment.id}_rescheduled_${request.idempotency.recordId}`),
            ...(history.length === 0 ? {} : { historyStartsAt: history })
        },
        idempotencyRecord: planIdempotencyRecord(request.idempotency, appointment.id, request.requestedAt)
    };
}
