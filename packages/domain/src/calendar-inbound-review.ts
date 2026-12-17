import {
  OPEN_STATUSES,
  type AppointmentStatusValue
} from './appointment-rules.js';
import type { BookingKind, SlotSnapshot } from './booking-transaction.js';
import {
  FREE_PROJECTED_STATUSES,
  isOnBookingKindGrid,
  type CalendarInboundMutableField
} from './calendar-projection.js';
import { isRole, type Role } from './roles.js';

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
] as const;
export type CalendarReviewRole = (typeof CALENDAR_REVIEW_ROLES)[number];

export const CALENDAR_CANDIDATE_STATUSES = [
  'pending',
  'accepted',
  'rejected',
  'conflict',
  'superseded',
  'unmatched'
] as const;
export type CalendarCandidateReviewStatus =
  (typeof CALENDAR_CANDIDATE_STATUSES)[number];

export const CALENDAR_INBOUND_AUDIT_ACTIONS = Object.freeze({
  detected: 'calendar_external_change_detected',
  candidateCreated: 'calendar_candidate_created',
  approved: 'calendar_candidate_accepted',
  rejected: 'calendar_candidate_rejected',
  superseded: 'calendar_candidate_superseded',
  unmatched: 'calendar_candidate_unmatched',
  goneRecovered: 'calendar_sync_token_410_recovered',
  mappingRepaired: 'calendar_mapping_repaired',
  projectionRestored: 'calendar_projection_restored'
} as const);

export type CalendarInboundChangeType =
  'reschedule' | 'cancel' | 'status' | 'delete' | 'unmatched' | 'echo';

export interface ClinicCalendarCandidateSnapshot {
  readonly candidateId: string;
  readonly status: CalendarCandidateReviewStatus;
  readonly changeType: CalendarInboundChangeType;
  readonly appointmentId?: string;
  readonly expectedStartsAt?: string;
  /**
   * The appointment status recorded when the change was detected. Candidates
   * written before the status was recorded carry none; see
   * `isAppointmentStatusStale`.
   */
  readonly expectedStatus?: AppointmentStatusValue;
  readonly proposedStartsAt?: string;
  readonly proposedStatus?: AppointmentStatusValue;
  readonly changedFields: readonly CalendarInboundMutableField[];
  readonly expectedVersion: number;
}

export interface ClinicAppointmentLiveSnapshot {
  readonly appointmentId: string;
  readonly bookingKind: BookingKind;
  readonly status: AppointmentStatusValue;
  readonly startsAt: string;
  readonly slotId: string;
  readonly version: number;
}

export function canReviewCalendarCandidate(
  role: Role | undefined
): role is CalendarReviewRole {
  return (
    role !== undefined &&
    isRole(role) &&
    (CALENDAR_REVIEW_ROLES as readonly string[]).includes(role)
  );
}

export function assertCanReviewCalendarCandidate(
  role: Role | undefined
): asserts role is CalendarReviewRole {
  if (!canReviewCalendarCandidate(role)) {
    throw Object.assign(new Error('Calendar review is not authorized.'), {
      name: 'CalendarReviewDeniedError'
    });
  }
}

export type CalendarInboundDetection =
  | { readonly action: 'skip_echo' }
  | {
      readonly action: 'candidate';
      readonly status: 'pending';
      readonly changeType: Exclude<
        CalendarInboundChangeType,
        'echo' | 'unmatched'
      >;
      readonly appointmentId: string;
      readonly changedFields: readonly CalendarInboundMutableField[];
    }
  | {
      readonly action: 'candidate';
      readonly status: 'unmatched';
      readonly changeType: 'unmatched';
      readonly appointmentId?: undefined;
      readonly changedFields: readonly [];
    };

export function planCalendarInboundDetection(input: {
  readonly selfProjectedEcho: boolean;
  readonly appointmentId?: string;
  readonly logicalKind?:
    'appointment' | 'follow_up_reminder' | 'reschedule_history';
  readonly eventCancelled: boolean;
  readonly liveAppointment?: {
    readonly appointmentId: string;
    readonly status: string;
    readonly startsAt: string;
  };
  readonly proposedStartsAt?: string;
}): CalendarInboundDetection {
  // The free "改期" event left at an original time is ours whatever staff do
  // to it, and whatever markers it still carries: the event id says so.
  if (input.logicalKind === 'reschedule_history')
    return { action: 'skip_echo' };
  // A cancelled or no-show booking keeps a free event (CALENDAR-KEEP-EVENTS-
  // 2026-12-15). Moving, renaming or deleting it in Google never reopens the
  // booking, so it is judged against the database and offers nothing.
  if (
    input.logicalKind === 'appointment' &&
    input.liveAppointment !== undefined &&
    FREE_PROJECTED_STATUSES.includes(input.liveAppointment.status)
  )
    return { action: 'skip_echo' };
  // A delete is judged against the database, never by the markers a deleted
  // event may or may not still carry. Deleting a reminder, or the event of a
  // booking the clinic ended or removed, is the projection converging.
  // A completed visit keeps its event, but losing it never offers a cancel
  // (F-W12-03, PHASE1-AUDIT-GOVERNANCE-2026-12-07): the sync records the
  // delete on the mirror only.
  if (input.eventCancelled) {
    if (input.logicalKind === 'follow_up_reminder')
      return { action: 'skip_echo' };
    if (input.appointmentId !== undefined)
      return input.liveAppointment === undefined ||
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
  if (input.selfProjectedEcho) return { action: 'skip_echo' };
  if (
    input.appointmentId === undefined ||
    input.liveAppointment === undefined ||
    input.logicalKind === 'follow_up_reminder'
  ) {
    return {
      action: 'candidate',
      status: 'unmatched',
      changeType: 'unmatched',
      changedFields: []
    };
  }
  const changedFields: CalendarInboundMutableField[] = [];
  if (
    input.proposedStartsAt !== undefined &&
    input.proposedStartsAt !== input.liveAppointment.startsAt
  )
    changedFields.push('startsAt', 'endsAt');
  if (changedFields.length === 0) return { action: 'skip_echo' };
  return {
    action: 'candidate',
    status: 'pending',
    changeType: 'reschedule',
    appointmentId: input.appointmentId,
    changedFields
  };
}

/**
 * Whether the candidate can no longer be applied to the appointment's status.
 * A finished or cancelled appointment is never moved from Calendar, so only
 * the open statuses that reschedule and cancel accept stay approvable, even
 * when the candidate recorded that same terminal status. A candidate that
 * recorded a status is also stale as soon as the live status differs; one
 * that recorded none (written before the status was recorded) cannot show a
 * change and relies on the open-status rule alone.
 */
function isAppointmentStatusStale(
  expectedStatus: AppointmentStatusValue | undefined,
  liveStatus: AppointmentStatusValue
): boolean {
  return (
    !OPEN_STATUSES.includes(liveStatus) ||
    (expectedStatus !== undefined && liveStatus !== expectedStatus)
  );
}

export type CalendarCandidateReviewPlan =
  | {
      readonly outcome: 'denied';
      readonly reason: 'role';
    }
  | {
      readonly outcome: 'noop';
      readonly nextStatus: 'rejected';
      readonly restoreCalendar: boolean;
      readonly mutateAppointment: false;
      readonly auditAction: (typeof CALENDAR_INBOUND_AUDIT_ACTIONS)['rejected'];
    }
  | {
      readonly outcome: 'conflict';
      readonly nextStatus: 'conflict' | 'superseded';
      readonly reason: 'stale' | 'off_grid' | 'slot_occupied' | 'unmatched';
      readonly mutateAppointment: false;
      readonly auditAction: (typeof CALENDAR_INBOUND_AUDIT_ACTIONS)['superseded'];
    }
  | {
      readonly outcome: 'apply';
      readonly command: 'reschedule';
      readonly targetSlotId: string;
      readonly nextStatus: 'accepted';
      readonly mutateAppointment: true;
      readonly auditAction: (typeof CALENDAR_INBOUND_AUDIT_ACTIONS)['approved'];
    }
  | {
      readonly outcome: 'apply';
      readonly command: 'cancel';
      readonly nextStatus: 'accepted';
      readonly mutateAppointment: true;
      readonly auditAction: (typeof CALENDAR_INBOUND_AUDIT_ACTIONS)['approved'];
    };

export function planCalendarCandidateReview(input: {
  readonly role: Role | undefined;
  readonly action: 'accept' | 'reject';
  readonly candidate: ClinicCalendarCandidateSnapshot;
  readonly liveAppointment?: ClinicAppointmentLiveSnapshot;
  readonly targetSlot?: SlotSnapshot;
}): CalendarCandidateReviewPlan {
  if (!canReviewCalendarCandidate(input.role))
    return { outcome: 'denied', reason: 'role' };

  if (input.action === 'reject') {
    return {
      outcome: 'noop',
      nextStatus: 'rejected',
      restoreCalendar: input.candidate.appointmentId !== undefined,
      mutateAppointment: false,
      auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.rejected
    };
  }

  if (
    input.candidate.status !== 'pending' ||
    input.candidate.changeType === 'unmatched' ||
    input.candidate.appointmentId === undefined ||
    input.liveAppointment === undefined
  ) {
    return {
      outcome: 'conflict',
      nextStatus: 'conflict',
      reason: 'unmatched',
      mutateAppointment: false,
      auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
    };
  }

  if (
    input.liveAppointment.appointmentId !== input.candidate.appointmentId ||
    (input.candidate.expectedStartsAt !== undefined &&
      input.liveAppointment.startsAt !== input.candidate.expectedStartsAt) ||
    isAppointmentStatusStale(
      input.candidate.expectedStatus,
      input.liveAppointment.status
    )
  ) {
    return {
      outcome: 'conflict',
      nextStatus: 'superseded',
      reason: 'stale',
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
  if (
    !isOnBookingKindGrid(proposedStartsAt, input.liveAppointment.bookingKind)
  ) {
    return {
      outcome: 'conflict',
      nextStatus: 'conflict',
      reason: 'off_grid',
      mutateAppointment: false,
      auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
    };
  }
  if (
    input.targetSlot === undefined ||
    input.targetSlot.startsAt !== proposedStartsAt ||
    input.targetSlot.kind !== input.liveAppointment.bookingKind
  ) {
    return {
      outcome: 'conflict',
      nextStatus: 'conflict',
      reason: 'off_grid',
      mutateAppointment: false,
      auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded
    };
  }
  if (
    input.targetSlot.reservationId !== undefined &&
    input.targetSlot.reservationId !== input.liveAppointment.appointmentId
  ) {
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
