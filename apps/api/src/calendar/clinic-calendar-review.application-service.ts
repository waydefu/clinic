import {
  AppointmentStatusSchema,
  type CalendarCandidateRefusalReason,
  type CalendarChangeCandidate,
  type ReviewCalendarCandidateRequest,
  type ReviewCalendarCandidateResponse
} from '@beauessence/contracts';
import {
  CALENDAR_INBOUND_AUDIT_ACTIONS,
  canReviewCalendarCandidate,
  DomainError,
  isOnBookingKindGrid,
  isUtcIsoTimestamp,
  planCalendarCandidateReview,
  type BookingKind,
  type CalendarCandidateReviewPlan,
  type CalendarReviewRole,
  type RescheduleRequest,
  type Role,
  type SlotSnapshot,
  type TransitionRequest
} from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { AppointmentRecord } from '../appointments/appointment.repository-port.js';
import {
  toRescheduleRequest,
  toTransitionRequest
} from '../appointments/appointment.application-service.js';
import {
  AuthorizationDeniedError,
  ConflictError
} from '../platform/errors/api-error.js';

export interface ClinicCalendarCandidateRecord {
  readonly candidateId: string;
  readonly status: CalendarChangeCandidate['status'];
  readonly kind: CalendarChangeCandidate['kind'];
  readonly displayLabel: string;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly sourceVersion: number;
  readonly sourceId?: string;
  readonly mirrorId?: string;
  readonly expectedEtag?: string;
  readonly expectedVersion: number;
  readonly validationErrors: CalendarChangeCandidate['validationErrors'];
  readonly createdAt: string;
  readonly before: CalendarChangeCandidate['before'];
  readonly appointmentId?: string | null;
  readonly localRecordId?: string;
  readonly changedFields?: CalendarChangeCandidate['changedFields'];
  /**
   * The appointment's status when the worker detected the Calendar change.
   * Internal: never part of the staff-facing candidate. Absent on candidates
   * written before it was recorded.
   */
  readonly appointmentStatusAtDetection?: string;
  /**
   * Authoritative appointment start when the worker detected the change.
   * Earlier Calendar times are not a SoT baseline for successive edits.
   * Absent on candidates written before the field existed.
   */
  readonly appointmentStartsAtAtDetection?: string;
}

export interface ClinicCalendarReviewCommand {
  readonly candidateId: string;
  /** Resolve actions are fingerprinted as sent, like the CAL-PILOT path. */
  readonly action: 'accept' | 'reject' | 'resolve_system' | 'resolve_google';
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly actorId: string;
  readonly actorRole: CalendarReviewRole;
  readonly occurredAt: string;
}

/**
 * Everything a review decision may read. The store serves these from the same
 * transaction that later commits the decision, so what the decision saw is what
 * it writes against. There is deliberately no write here.
 */
export interface ClinicCalendarReviewReads {
  readAppointment(
    appointmentId: string
  ): Promise<AppointmentRecord | undefined>;
  findSlot(
    startsAt: string,
    bookingKind: BookingKind
  ): Promise<SlotSnapshot | undefined>;
  /**
   * The stored result of an earlier request with the same actor and key, or
   * `undefined` for a first request. Throws `ConflictError` when the key was
   * already used for different content.
   */
  replay(): Promise<ReviewCalendarCandidateResponse | undefined>;
}

export type ClinicCalendarAppointmentChange =
  | { readonly command: 'reschedule'; readonly request: RescheduleRequest }
  | { readonly command: 'cancel'; readonly request: TransitionRequest };

export type ClinicCalendarReviewDecision =
  /** Not a clinic appointment candidate: write nothing, let CAL-PILOT answer. */
  | { readonly kind: 'defer' }
  | {
      readonly kind: 'replay';
      readonly response: ReviewCalendarCandidateResponse;
    }
  | {
      readonly kind: 'decide';
      readonly status: 'accepted' | 'rejected' | 'superseded' | 'conflict';
      readonly auditAction: string;
      readonly restoreCalendar: boolean;
      /** Set when an approval was refused; see CalendarCandidateRefusalReason. */
      readonly refusalReason?: CalendarCandidateRefusalReason;
      /** Applied in the same transaction as the candidate decision. */
      readonly change?: ClinicCalendarAppointmentChange;
    };

export type ClinicCalendarReviewDecider = (
  candidate: ClinicCalendarCandidateRecord,
  reads: ClinicCalendarReviewReads
) => Promise<ClinicCalendarReviewDecision>;

export interface ClinicCalendarCandidateStore {
  /**
   * Runs one review as a single store transaction: reads the candidate, lets
   * `decide` read what it needs, then commits the candidate decision together
   * with any appointment change, audit event, outbox job and idempotency
   * record, or none of them. Resolves `undefined` without writing when the
   * candidate is unknown or `decide` defers it.
   */
  review(
    command: ClinicCalendarReviewCommand,
    decide: ClinicCalendarReviewDecider
  ): Promise<ReviewCalendarCandidateResponse | undefined>;
}

/**
 * Compare the current appointment with its authoritative detection snapshot.
 * If a legacy candidate recorded no valid snapshot, preserve the existing
 * fallback to the earlier Calendar entry (or the live start if none exists).
 */
function expectedStartsAtOf(
  stored: ClinicCalendarCandidateRecord,
  liveStartsAt: string
): string {
  const atDetection = stored.appointmentStartsAtAtDetection;
  return typeof atDetection === 'string' && isUtcIsoTimestamp(atDetection)
    ? atDetection
    : (stored.before?.startsAt ?? liveStartsAt);
}

function liveFrom(record: AppointmentRecord): {
  readonly appointmentId: string;
  readonly bookingKind: BookingKind;
  readonly status: AppointmentRecord['status'];
  readonly startsAt: string;
  readonly slotId: string;
  readonly version: number;
} {
  return {
    appointmentId: record.appointmentId,
    bookingKind: record.bookingKind,
    status: record.status,
    startsAt: record.startsAt ?? '',
    slotId: record.slotId,
    version: 1
  };
}

/**
 * Clinic appointment inbound review. Approvals go through the booking
 * repository (domain reschedule/cancel), never a raw startsAt write.
 *
 * The whole decision runs inside one store transaction (see
 * `ClinicCalendarCandidateStore.review`): a concurrent review or appointment
 * change either happens before it, and is seen, or after it, and is rejected.
 */
export class ClinicCalendarReviewApplicationService {
  public constructor(
    private readonly candidates: ClinicCalendarCandidateStore,
    private readonly nowUtc: () => string,
    private readonly assertBookingWritable: (nowUtc: string) => void
  ) {}

  public async tryReview(input: {
    readonly candidateId: string;
    readonly action: 'accept' | 'reject';
    readonly command: ReviewCalendarCandidateRequest;
    readonly authentication: AuthenticationContext;
  }): Promise<ReviewCalendarCandidateResponse | undefined> {
    const role = input.authentication.actorRole as Role;
    if (!canReviewCalendarCandidate(role)) throw new AuthorizationDeniedError();
    const command: ClinicCalendarReviewCommand & {
      readonly action: 'accept' | 'reject';
    } = {
      candidateId: input.candidateId,
      action: input.action,
      expectedVersion: input.command.expectedVersion,
      idempotencyKey: input.command.idempotencyKey,
      actorId: input.authentication.actorId,
      actorRole: role,
      occurredAt: this.nowUtc()
    };
    return this.candidates.review(command, (stored, reads) =>
      this.decide(command, input.authentication, stored, reads)
    );
  }

  /**
   * A clinic conflict has no Google side to adopt: the appointment only moves
   * through review. Keeping the system time is the reject decision with its
   * Calendar restore; anything that would not queue that restore is refused
   * rather than recorded as accepted (api-calendar-1).
   */
  public async tryResolve(input: {
    readonly candidateId: string;
    readonly resolution: 'system' | 'google';
    readonly command: ReviewCalendarCandidateRequest;
    readonly authentication: AuthenticationContext;
  }): Promise<ReviewCalendarCandidateResponse | undefined> {
    const role = input.authentication.actorRole as Role;
    if (!canReviewCalendarCandidate(role)) throw new AuthorizationDeniedError();
    const command: ClinicCalendarReviewCommand = {
      candidateId: input.candidateId,
      action:
        input.resolution === 'system' ? 'resolve_system' : 'resolve_google',
      expectedVersion: input.command.expectedVersion,
      idempotencyKey: input.command.idempotencyKey,
      actorId: input.authentication.actorId,
      actorRole: role,
      occurredAt: this.nowUtc()
    };
    return this.candidates.review(command, async (stored, reads) => {
      const decision = await this.decide(
        { ...command, action: 'reject' },
        input.authentication,
        stored,
        reads
      );
      if (decision.kind !== 'decide') return decision;
      // The booking is gone or has ended, so neither side is chosen.
      if (decision.status === 'superseded') return decision;
      if (
        input.resolution !== 'system' ||
        stored.status !== 'conflict' ||
        stored.kind === 'unmatched' ||
        !decision.restoreCalendar ||
        stored.localRecordId === undefined
      )
        throw new ConflictError();
      return decision;
    });
  }

  private async decide(
    command: ClinicCalendarReviewCommand & {
      readonly action: 'accept' | 'reject';
    },
    authentication: AuthenticationContext,
    stored: ClinicCalendarCandidateRecord,
    reads: ClinicCalendarReviewReads
  ): Promise<ClinicCalendarReviewDecision> {
    const unmatched =
      stored.kind === 'unmatched' || stored.status === 'unmatched';
    const appointmentId = stored.appointmentId ?? stored.localRecordId;
    let linked:
      | {
          readonly appointmentId: string;
          readonly record: AppointmentRecord;
        }
      | undefined;
    const unlinkedUnmatched =
      unmatched && (appointmentId === undefined || appointmentId === null);
    if (!unlinkedUnmatched) {
      if (appointmentId === undefined || appointmentId === null)
        return { kind: 'defer' };
      try {
        const record = await reads.readAppointment(appointmentId);
        if (record !== undefined) linked = { appointmentId, record };
        // Not a clinic booking: the CAL-PILOT repository owns this candidate,
        // including its idempotent replay, so nothing below may run here. Only
        // a card about a booking of the clinic says what status that had, so
        // that one was deleted since.
        else if (
          unmatched ||
          typeof stored.appointmentStatusAtDetection !== 'string'
        )
          return { kind: 'defer' };
      } catch (error) {
        // A clinic booking that cannot be read is what opens an unmatched card.
        // Closing the card needs nothing from the booking, so it goes on as an
        // event without one; every other card still needs the booking.
        if (!unmatched || !(error instanceof DomainError)) throw error;
      }
    }

    // A retry carries the version the first request saw, which that request
    // has already advanced. Answer it from the stored result before any version
    // or state check, or the retry would be refused for the first request's own
    // effect. Different content under the same key is refused by `replay`.
    const replayed = await reads.replay();
    if (replayed !== undefined) return { kind: 'replay', response: replayed };
    if (
      stored.expectedVersion !== command.expectedVersion ||
      !['pending', 'conflict', 'unmatched'].includes(stored.status)
    )
      throw new ConflictError();

    if (linked === undefined && !unmatched)
      return {
        kind: 'decide',
        status: 'superseded',
        auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.superseded,
        restoreCalendar: false
      };
    if (linked === undefined) {
      return {
        kind: 'decide',
        status: command.action === 'reject' ? 'rejected' : 'conflict',
        auditAction:
          command.action === 'reject'
            ? CALENDAR_INBOUND_AUDIT_ACTIONS.rejected
            : CALENDAR_INBOUND_AUDIT_ACTIONS.superseded,
        restoreCalendar: false
      };
    }
    const live = liveFrom(linked.record);
    // Compare against the status the candidate saw, not the live one: the live
    // status always equals itself and could never show a change. A missing or
    // unreadable record is judged by the domain, which fails closed on it.
    const statusAtDetection = AppointmentStatusSchema.safeParse(
      stored.appointmentStatusAtDetection
    );
    const targetSlot =
      command.action !== 'accept' ||
      stored.kind !== 'update_appointment' ||
      stored.startsAt === null
        ? undefined
        : await reads.findSlot(stored.startsAt, live.bookingKind);
    const plan = planCalendarCandidateReview({
      role: command.actorRole,
      action: command.action,
      candidate: {
        candidateId: stored.candidateId,
        status: stored.status === 'unmatched' ? 'unmatched' : stored.status,
        changeType:
          stored.kind === 'cancel_appointment'
            ? 'delete'
            : stored.kind === 'unmatched'
              ? 'unmatched'
              : 'reschedule',
        appointmentId: linked.appointmentId,
        expectedStartsAt: expectedStartsAtOf(stored, live.startsAt),
        ...(statusAtDetection.success
          ? { expectedStatus: statusAtDetection.data }
          : {}),
        ...(stored.startsAt === null
          ? {}
          : { proposedStartsAt: stored.startsAt }),
        changedFields: stored.changedFields ?? ['startsAt', 'endsAt'],
        expectedVersion: stored.expectedVersion
      },
      liveAppointment: live,
      ...(targetSlot === undefined ? {} : { targetSlot })
    });

    if (plan.outcome === 'denied') throw new AuthorizationDeniedError();
    if (plan.outcome === 'conflict') {
      return {
        kind: 'decide',
        status: plan.nextStatus,
        auditAction: plan.auditAction,
        restoreCalendar: false,
        // The reasons say why the time in Google was not adopted.
        ...(command.action === 'accept'
          ? refusalReasonOf(plan.reason, stored.startsAt, live.bookingKind)
          : {})
      };
    }
    if (plan.outcome === 'noop') {
      return {
        kind: 'decide',
        status: plan.nextStatus,
        auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.rejected,
        restoreCalendar: plan.restoreCalendar
      };
    }

    // Calendar approval is another entry to the same internal-test booking
    // mutation surface. It must not bypass the booking window.
    this.assertBookingWritable(command.occurredAt);

    const audit = {
      actorId: authentication.actorId,
      actorRole: authentication.actorRole,
      correlationId: `calendar_review_${stored.candidateId}`,
      source: 'api' as const,
      reasonCode: null,
      policyVersion: null
    };
    const change: ClinicCalendarAppointmentChange =
      plan.command === 'reschedule'
        ? {
            command: 'reschedule',
            request: toRescheduleRequest(
              linked.appointmentId,
              {
                idempotencyKey: command.idempotencyKey,
                targetSlotId: plan.targetSlotId
              },
              { requestedAt: command.occurredAt, audit }
            )
          }
        : {
            command: 'cancel',
            request: toTransitionRequest(
              linked.appointmentId,
              { idempotencyKey: command.idempotencyKey },
              'cancel',
              { requestedAt: command.occurredAt, audit }
            )
          };
    return {
      kind: 'decide',
      status: plan.nextStatus,
      auditAction: CALENDAR_INBOUND_AUDIT_ACTIONS.approved,
      restoreCalendar: false,
      change
    };
  }
}

/** `off_grid` covers four cases; only the minute check can be told apart here. */
function refusalReasonOf(
  reason: Extract<
    CalendarCandidateReviewPlan,
    { readonly outcome: 'conflict' }
  >['reason'],
  startsAt: string | null,
  bookingKind: BookingKind
): { readonly refusalReason?: CalendarCandidateRefusalReason } {
  if (reason === 'stale') return { refusalReason: 'appointment_changed' };
  if (reason === 'slot_occupied') return { refusalReason: 'slot_occupied' };
  // No contract reason says "already arrived or finished"; the page explains
  // it from the conflict status.
  if (reason === 'unmatched' || reason === 'status_not_changeable') return {};
  return {
    refusalReason:
      startsAt !== null && isOnBookingKindGrid(startsAt, bookingKind)
        ? 'slot_closed'
        : 'wrong_minute'
  };
}
