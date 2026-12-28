import { isReschedulableStatus, OPEN_STATUSES } from './appointment-rules.js';
import { FREE_PROJECTED_STATUSES, isOnBookingKindGrid } from './calendar-projection.js';
import { isRole } from './roles.js';
/**
 * Clinic Calendar inbound review. Calendar never mutates Firestore until a
 * manager, front_desk or system_admin (MAINTAINER-ROLE-2026-12-15) approves a
 * durable candidate against a fresh DB read.
 * `accepted` remains the public contract status (not a second "approved").
 */
export const CALENDAR_REVIEW_ROLES = [
    'manager',
    'front_desk',
    'system_admin'
];
export const CALENDAR_CANDIDATE_STATUSES = [
    'pending',
    'accepted',
    'rejected',
    'conflict',
    'superseded',
    'unmatched'
];
export const CALENDAR_INBOUND_AUDIT_ACTIONS = Object.freeze({
    detected: 'calendar_external_change_detected',
    candidateCreated: 'calendar_candidate_created',
    approved: 'calendar_candidate_accepted',
    rejected: 'calendar_candidate_rejected',
    superseded: 'calendar_candidate_superseded',
    unmatched: 'calendar_candidate_unmatched',
    goneRecovered: 'calendar_sync_token_410_recovered',
    mappingRepaired: 'calendar_mapping_repaired',
    projectionRestored: 'calendar_projection_restored',
    projectionRemovedAgain: 'calendar_projection_removed_again'
});
export function canReviewCalendarCandidate(role) {
    return (role !== undefined &&
        isRole(role) &&
        CALENDAR_REVIEW_ROLES.includes(role));
}
export function assertCanReviewCalendarCandidate(role) {
    if (!canReviewCalendarCandidate(role)) {
        throw Object.assign(new Error('Calendar review is not authorized.'), {
            name: 'CalendarReviewDeniedError'
        });
    }
}
export function planCalendarInboundDetection(input) {
    // The free "改期" event left at an original time is ours whatever staff do
    // to it, and whatever markers it still carries: the event id says so.
    if (input.logicalKind === 'reschedule_history')
        return { action: 'skip_echo' };
    // A cancelled or no-show booking keeps a free event (CALENDAR-KEEP-EVENTS-
    // 2026-12-15). Moving, renaming or deleting it in Google never reopens the
    // booking, so it is judged against the database and offers nothing.
    if (input.logicalKind === 'appointment' &&
        input.liveAppointment !== undefined &&
        FREE_PROJECTED_STATUSES.includes(input.liveAppointment.status))
        return { action: 'skip_echo' };
    // A delete is judged against the database, never by the markers a deleted
    // event may or may not still carry. Deleting a reminder, or the event of a
    // booking the clinic ended or removed, is the projection converging.
    // A completed visit keeps its event, but losing it never offers a cancel
    // (F-W12-03, PHASE1-AUDIT-GOVERNANCE-2026-12-07): the sync records the
    // delete on the mirror only. Nor does the loss of an archived patient's
    // event, which the clinic takes away itself; one that was moved still asks.
    if (input.eventCancelled) {
        if (input.logicalKind === 'follow_up_reminder')
            return { action: 'skip_echo' };
        if (input.appointmentId !== undefined)
            return input.liveAppointment === undefined ||
                input.liveAppointment.isArchived === true ||
                input.liveAppointment.status === 'completed' ||
                FREE_PROJECTED_STATUSES.includes(input.liveAppointment.status)
                ? { action: 'skip_echo' }
                : {
                    action: 'candidate',
                    status: 'pending',
                    changeType: 'delete',
                    appointmentId: input.appointmentId,
                    changedFields: []
                };
    }
    if (input.selfProjectedEcho)
        return { action: 'skip_echo' };
    if (input.appointmentId === undefined ||
        input.liveAppointment === undefined ||
        input.logicalKind === 'follow_up_reminder') {
        return {
            action: 'candidate',
            status: 'unmatched',
            changeType: 'unmatched',
            changedFields: []
        };
    }
    const changedFields = [];
    // An event with no readable time was turned into an all-day one: it differs
    // from the booking too, and staff can only keep the clinic's time.
    if (input.proposedStartsAt !== input.liveAppointment.startsAt)
        changedFields.push('startsAt', 'endsAt');
    if (changedFields.length === 0)
        return { action: 'skip_echo' };
    return {
        action: 'candidate',
        status: 'pending',
        changeType: 'reschedule',
        appointmentId: input.appointmentId,
        changedFields
    };
}
/**
 * Whether the clinic changed the appointment's status after the Calendar change
 * was detected. A candidate that recorded no status (written before the status
 * was recorded) cannot show a change; a finished appointment then counts as
 * changed, because the candidate may have been opened while it was still open.
 */
function isAppointmentStatusStale(expectedStatus, liveStatus) {
    return expectedStatus === undefined
        ? !OPEN_STATUSES.includes(liveStatus)
        : liveStatus !== expectedStatus;
}
/** Whether the booking command behind the candidate accepts this status. */
function acceptsCandidate(changeType, liveStatus) {
    return changeType === 'delete'
        ? OPEN_STATUSES.includes(liveStatus)
        : isReschedulableStatus(liveStatus);
}
export function planCalendarCandidateReview(input) {
    if (!canReviewCalendarCandidate(input.role))
        return { outcome: 'denied', reason: 'role' };
    if (input.action === 'reject') {
        // Nothing is kept of a booking that ended since. Its own job has written
        // that to Google, or will.
        if (input.candidate.changeType !== 'unmatched' &&
            input.liveAppointment !== undefined &&
            FREE_PROJECTED_STATUSES.includes(input.liveAppointment.status))
            return {
                outcome: 'conflict',
                nextStatus: 'superseded',
                reason: 'stale',
                mutateAppointment: false,
                auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
            };
        return {
            outcome: 'noop',
            nextStatus: 'rejected',
            // Nobody compared an unmatched event with the booking, so dismissing its
            // card leaves Google as it is, which is what the card says.
            restoreCalendar: input.candidate.appointmentId !== undefined &&
                input.candidate.changeType !== 'unmatched',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.rejected
        };
    }
    if (input.candidate.status !== 'pending' ||
        input.candidate.changeType === 'unmatched' ||
        input.candidate.appointmentId === undefined ||
        input.liveAppointment === undefined) {
        return {
            outcome: 'conflict',
            nextStatus: 'conflict',
            reason: 'unmatched',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    if (input.liveAppointment.appointmentId !== input.candidate.appointmentId ||
        (input.candidate.expectedStartsAt !== undefined &&
            input.liveAppointment.startsAt !== input.candidate.expectedStartsAt) ||
        isAppointmentStatusStale(input.candidate.expectedStatus, input.liveAppointment.status)) {
        return {
            outcome: 'conflict',
            nextStatus: 'superseded',
            reason: 'stale',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    // An arrived or finished visit keeps its time. Nothing in the clinic changed
    // since the detection, so the card stays open as a conflict: "keep the
    // clinic's time" is what puts the Google event back.
    if (!acceptsCandidate(input.candidate.changeType, input.liveAppointment.status)) {
        return {
            outcome: 'conflict',
            nextStatus: 'conflict',
            reason: 'status_not_changeable',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    if (input.candidate.changeType === 'delete') {
        return {
            outcome: 'apply',
            command: 'cancel',
            nextStatus: 'accepted',
            mutateAppointment: true,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.approved
        };
    }
    const proposedStartsAt = input.candidate.proposedStartsAt;
    if (proposedStartsAt === undefined) {
        return {
            outcome: 'conflict',
            nextStatus: 'conflict',
            reason: 'off_grid',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    if (!isOnBookingKindGrid(proposedStartsAt, input.liveAppointment.bookingKind)) {
        return {
            outcome: 'conflict',
            nextStatus: 'conflict',
            reason: 'off_grid',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    if (input.targetSlot === undefined ||
        input.targetSlot.startsAt !== proposedStartsAt ||
        input.targetSlot.kind !== input.liveAppointment.bookingKind) {
        return {
            outcome: 'conflict',
            nextStatus: 'conflict',
            reason: 'off_grid',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    if (input.targetSlot.reservationId !== undefined &&
        input.targetSlot.reservationId !== input.liveAppointment.appointmentId) {
        return {
            outcome: 'conflict',
            nextStatus: 'conflict',
            reason: 'slot_occupied',
            mutateAppointment: false,
            auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
        };
    }
    return {
        outcome: 'apply',
        command: 'reschedule',
        targetSlotId: input.targetSlot.id,
        nextStatus: 'accepted',
        mutateAppointment: true,
        auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.approved
    };
}
