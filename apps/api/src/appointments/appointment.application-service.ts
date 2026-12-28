import {
  CURRENT_PRIVACY_NOTICE_VERSION,
  type AssignConsultantRequest,
  type AssignConsultantResponse,
  type CancelAppointmentRequest,
  type CancelAppointmentRouteRequest,
  type CancelAppointmentResponse,
  type CorrectArrivalRequest,
  type CorrectArrivalResponse,
  type CorrectNoShowRequest,
  type CorrectNoShowResponse,
  type CreateAppointmentRequest,
  type CreateAppointmentResponse,
  type DeleteAppointmentRequest,
  type DeleteAppointmentResponse,
  type GetAppointmentResponse,
  type ListAppointmentsResponse,
  type RecordFollowUpRequest,
  type RecordFollowUpResponse,
  type RescheduleAppointmentRequest,
  type PrivacyNoticeRecord,
  type RescheduleAppointmentResponse,
  type ReturnLookupRequest,
  type ReturnLookupResponse,
  type SetPatientFlagRequest,
  type SetPatientFlagResponse,
  type ResolveIdentityReviewRequest,
  type ResolveIdentityReviewResponse,
  type TransitionAppointmentResponse,
  type SetNhiCardMissingRequest,
  type SetNhiCardMissingResponse,
  type UpdateAppointmentNotesRequest,
  type UpdateAppointmentNotesResponse
} from '@beauessence/contracts';
import type {
  AppointmentTransition,
  AuditContext,
  ChangeRequestedBy,
  BookingRequest,
  DeleteAppointmentRequest as DomainDeleteAppointmentRequest,
  FollowUpDecisionRequest,
  RescheduleRequest,
  TransitionRequest
} from '@beauessence/domain';
import {
  assertUtcTimestamp,
  canReviewCalendarCandidate,
  missedContactOf,
  DomainError,
  patientPhoneDigits,
  PRE_LAUNCH_PATIENT_AUDIT_REASON,
  SLOT_DURATION_MINUTES
} from '@beauessence/domain';
import { STEP_UP_VALIDITY_SECONDS } from '@beauessence/domain/step-up.node';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import {
  assertSensitive,
  type SensitiveOperationCheck
} from '../auth/step-up/sensitive-operation-gate.js';
import type { AppointmentAuthorizationPolicy } from './appointment.policy.js';
import type {
  AppointmentRepositoryPort,
  ReservationResult,
  ReserveOptions,
  StaffNote
} from './appointment.repository-port.js';
import {
  assignConsultantIdempotency,
  createAppointmentIdempotency,
  deleteAppointmentIdempotency,
  correctArrivalIdempotency,
  correctNoShowIdempotency,
  followUpAppointmentIdempotency,
  nhiCardAppointmentIdempotency,
  notesAppointmentIdempotency,
  patientFlagIdempotency,
  identityReviewIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../idempotency/appointment-idempotency.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  ConflictError,
  DomainReasonError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  opaqueLookupIdentity,
  opaqueLookupPhoneIdentity,
  type AppointmentBacklog,
  type AppointmentListWindow,
  type PatientDirectoryPort,
  type StaffPatientDisplay
} from '../patients/patient-directory.js';
import type { AppointmentRecord } from './appointment.repository-port.js';
import type { ConsultantRepositoryPort } from '../consultants/consultant.repository-port.js';
import { decodeListCursor, encodeListCursor } from './list-cursor.js';

/** The lists start a week before now and have no upper bound. */
const LIST_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
/** Rows per list page: the default and the most a caller may ask for. */
export const LIST_PAGE_SIZE = 50;
const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * `upcoming` is Taipei today onward, `past` is before it, none is both. The
 * backlog ranges are the staff's unfinished visits older than the lookback.
 */
export type AppointmentListRange = 'upcoming' | 'past' | AppointmentBacklog;

export interface AppointmentListPage {
  readonly response: ListAppointmentsResponse;
  /** Present only when rows remain after this page. */
  readonly nextCursor?: string;
}

export interface AppointmentIdGenerator {
  next(): string;
}

/** The slice of `WpB2RateLimiter` an anonymous initial booking needs. */
export interface AnonymousIntakeLimiter {
  assertAnonymousIntakeAllowed(phoneIdentity: string): Promise<void>;
}

export interface ApplicationClock {
  nowUtc(): string;
}

export interface CorrelationIdGenerator {
  next(): string;
}

/**
 * Extends `AuthenticationRequiredError` rather than `Error` so the central
 * mapper classifies it. As a plain Error it fell through to INTERNAL_ERROR, and
 * a caller who simply had not proved who they were got a 500 that reads as
 * "the server is broken" — the one response that tells them nothing about how
 * to succeed, while also polluting the error rate with a client condition.
 */
export class MissingVerifiedPatientError extends AuthenticationRequiredError {
  public constructor() {
    super();
    this.name = 'MissingVerifiedPatientError';
  }
}

function resolvedCreatePatientId(
  command: CreateAppointmentRequest,
  authentication: AuthenticationContext
): string {
  const verified = authentication.verifiedPatientId;
  const onBehalf = command.onBehalfPatientId;
  if (verified !== undefined) {
    if (onBehalf !== undefined && onBehalf !== verified) {
      throw new AuthorizationDeniedError();
    }
    return verified;
  }
  if (onBehalf !== undefined) return onBehalf;
  throw new MissingVerifiedPatientError();
}

function confirmedAppointmentResponse(
  appointmentId: string,
  startsAt: string
): CreateAppointmentResponse {
  return {
    appointmentId,
    status: 'confirmed',
    startsAt,
    endsAt: new Date(
      Date.parse(startsAt) + SLOT_DURATION_MINUTES * 60_000
    ).toISOString()
  };
}

function requireReservationStart(result: ReservationResult): string {
  if (result.startsAt === undefined) {
    throw new DomainError(
      'APPOINTMENT_NOT_FOUND',
      'The appointment does not exist.'
    );
  }
  return result.startsAt;
}

/**
 * Maps the executable API command to the pure domain request. Server-owned
 * values are explicit arguments so they cannot drift back into the HTTP body.
 */
/** The counter note of a staff create; undefined when it says nothing. */
function staffNoteOf(command: CreateAppointmentRequest): StaffNote | undefined {
  const noteTags = command.noteTags ?? [];
  const noteText = command.noteText?.trim() ?? '';
  return noteTags.length === 0 && noteText === ''
    ? undefined
    : { noteTags, noteText };
}

export function toBookingRequest(
  command: CreateAppointmentRequest,
  context: {
    readonly appointmentId: string;
    readonly patientId: string;
    readonly requestedAt: string;
    readonly audit: AuditContext;
  }
): BookingRequest {
  // `serviceId` is always the first item; a lone item adds nothing to store.
  const all = [...new Set([command.serviceId, ...(command.serviceIds ?? [])])];
  if (all.length > 5) {
    throw new DomainError(
      'INVALID_VALUE',
      'At most five distinct services are allowed.'
    );
  }
  const itemIds = all.length > 1 ? all : undefined;
  const staffNote = staffNoteOf(command);
  return {
    appointmentId: context.appointmentId,
    slotId: command.slotId,
    patientId: context.patientId,
    bookingKind: command.bookingKind,
    itemId: command.serviceId,
    ...(itemIds === undefined ? {} : { itemIds }),
    audit: context.audit,
    requestedAt: context.requestedAt,
    ...(command.intake === undefined
      ? {}
      : { intakeNationality: command.intake.nationality }),
    // Advisory text: not part of the idempotency fingerprint, so a retried
    // request replays the first booking even if the note was edited.
    ...(command.patientNote === undefined || command.patientNote.trim() === ''
      ? {}
      : { patientNote: command.patientNote.trim() }),
    idempotency: createAppointmentIdempotency({
      key: command.idempotencyKey,
      actorId: context.audit.actorId,
      patientId: context.patientId,
      slotId: command.slotId,
      bookingKind: command.bookingKind,
      itemId: command.serviceId,
      ...(itemIds === undefined ? {} : { itemIds }),
      ...(command.consultantId === undefined
        ? {}
        : { consultantId: command.consultantId }),
      ...(command.noticeChannel === undefined
        ? {}
        : { noticeChannel: command.noticeChannel }),
      ...(command.preLaunchPatient === true
        ? { preLaunchPatient: true as const }
        : {}),
      ...(command.calendarCandidateId === undefined
        ? {}
        : { calendarCandidateId: command.calendarCandidateId }),
      ...(staffNote === undefined ? {} : { staffNote })
    })
  };
}

/**
 * Maps the executable reschedule command to the pure domain request. Slot
 * occupancy, cutoff and horizon stay at their owning boundaries; this helper
 * only binds server-owned identity, time and idempotency.
 */
export function toRescheduleRequest(
  appointmentId: string,
  command: RescheduleAppointmentRequest,
  context: {
    readonly expectedPatientId?: string;
    readonly changeRequestedBy?: ChangeRequestedBy;
    readonly requestedAt: string;
    readonly audit: AuditContext;
  }
): RescheduleRequest {
  return {
    appointmentId,
    targetSlotId: command.targetSlotId,
    ...(context.expectedPatientId === undefined
      ? {}
      : { expectedPatientId: context.expectedPatientId }),
    ...(context.changeRequestedBy === undefined
      ? {}
      : { changeRequestedBy: context.changeRequestedBy }),
    ...(command.seen === undefined ? {} : { seen: command.seen }),
    audit: context.audit,
    requestedAt: context.requestedAt,
    idempotency: rescheduleAppointmentIdempotency({
      key: command.idempotencyKey,
      actorId: context.audit.actorId,
      appointmentId,
      targetSlotId: command.targetSlotId,
      ...(context.changeRequestedBy === undefined
        ? {}
        : { changeRequestedBy: context.changeRequestedBy })
    })
  };
}

/** Audit reason code for who asked; null when the request did not say. */
function requesterReasonCode(
  changeRequestedBy: ChangeRequestedBy | undefined
): string | null {
  return changeRequestedBy === undefined
    ? null
    : `change_requested_by_${changeRequestedBy}`;
}

export function toTransitionRequest(
  appointmentId: string,
  command: CancelAppointmentRequest,
  transition: AppointmentTransition,
  context: {
    readonly expectedPatientId?: string;
    readonly nhiCardMissing?: true;
    readonly changeRequestedBy?: ChangeRequestedBy;
    readonly requestedAt: string;
    readonly audit: AuditContext;
  }
): TransitionRequest {
  const flag =
    context.nhiCardMissing === true ? { nhiCardMissing: true as const } : {};
  const requestedBy =
    context.changeRequestedBy === undefined
      ? {}
      : { changeRequestedBy: context.changeRequestedBy };
  return {
    appointmentId,
    transition,
    ...(context.expectedPatientId === undefined
      ? {}
      : { expectedPatientId: context.expectedPatientId }),
    ...flag,
    ...requestedBy,
    ...(command.seen === undefined ? {} : { seen: command.seen }),
    audit: context.audit,
    requestedAt: context.requestedAt,
    idempotency: transitionAppointmentIdempotency({
      key: command.idempotencyKey,
      actorId: context.audit.actorId,
      appointmentId,
      transition,
      ...flag,
      ...requestedBy
    })
  };
}

export function toFollowUpRequest(
  appointmentId: string,
  command: RecordFollowUpRequest,
  context: {
    readonly requestedAt: string;
    readonly audit: AuditContext;
  }
): FollowUpDecisionRequest {
  return {
    appointmentId,
    decision: command.decision,
    ...(command.dueDate === undefined ? {} : { dueDate: command.dueDate }),
    ...(command.dueTime === undefined ? {} : { dueTime: command.dueTime }),
    ...(command.seenFollowUp === undefined
      ? {}
      : { seenFollowUp: command.seenFollowUp }),
    audit: context.audit,
    requestedAt: context.requestedAt,
    idempotency: followUpAppointmentIdempotency({
      key: command.idempotencyKey,
      actorId: context.audit.actorId,
      appointmentId,
      decision: command.decision,
      ...(command.dueDate === undefined ? {} : { dueDate: command.dueDate }),
      ...(command.dueTime === undefined ? {} : { dueTime: command.dueTime })
    })
  };
}

export function toDeleteRequest(
  appointmentId: string,
  command: DeleteAppointmentRequest,
  context: {
    readonly requestedAt: string;
    readonly audit: AuditContext;
  }
): DomainDeleteAppointmentRequest {
  return {
    appointmentId,
    ...(command.seen === undefined ? {} : { seen: command.seen }),
    audit: context.audit,
    requestedAt: context.requestedAt,
    idempotency: deleteAppointmentIdempotency({
      key: command.idempotencyKey,
      actorId: context.audit.actorId,
      appointmentId,
      reasonCode: command.reasonCode
    })
  };
}

/** Who a create is for, once the intake (if any) has been matched. */
interface ResolvedCreate {
  readonly authentication: AuthenticationContext;
  readonly intake?: import('../patients/patient-directory.js').PreparedPatientIntake;
}

/**
 * Unrouted Stage 0 application boundary. A future controller may parse HTTP
 * input and call this service only after the authentication adapter has
 * produced a context; it must never call Firestore directly.
 */
export class AppointmentApplicationService {
  public constructor(
    private readonly repository: AppointmentRepositoryPort,
    private readonly authorization: AppointmentAuthorizationPolicy,
    private readonly ids: AppointmentIdGenerator,
    private readonly clock: ApplicationClock,
    private readonly correlations: CorrelationIdGenerator,
    private readonly patients: PatientDirectoryPort | undefined,
    private readonly consultants:
      Pick<ConsultantRepositoryPort, 'readNames'> | undefined,
    /** The shared sensitive-operation check, for deleting an appointment. */
    private readonly sensitiveOperations: SensitiveOperationCheck
  ) {}

  private nowUtc(): string {
    const now = this.clock.nowUtc();
    assertUtcTimestamp(now, 'clock.nowUtc');
    return now;
  }

  /**
   * Every refusal on the anonymous-intake path that depends on the command or
   * the caller, never on who the intake turns out to be, is decided here,
   * before any patient read (PAT-01). After the identity is prepared, the only
   * outcomes left are the one-guess ambiguous 409 or reaching `reserve`. A
   * refusal found only after `prepareIntake` would tell an outsider whether
   * the phone and birthday matched.
   */
  private async assertAnonymousIntakeAdmissible(
    command: CreateAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<void> {
    // The resolved identity is the booker; naming another patient is refused
    // later by resolvedCreatePatientId, but only for a non-matching identity.
    if (command.onBehalfPatientId !== undefined)
      throw new AuthorizationDeniedError();
    // Same shape as the resolved context, with a stand-in patient id.
    const probe = 'intake_probe';
    await this.authorization.assertCanCreate(
      { ...authentication, actorId: probe, verifiedPatientId: probe },
      command
    );
    // Throws INVALID_VALUE for more than five distinct services.
    toBookingRequest(command, {
      appointmentId: probe,
      patientId: probe,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: probe,
        actorRole: authentication.actorRole,
        correlationId: probe,
        source: 'api',
        reasonCode: null,
        policyVersion: null
      }
    });
  }

  /**
   * Whether this exact anonymous create was already recorded (a retry). A read
   * that fails is no answer: "no" would tell somebody who is booked that the
   * time is gone.
   */
  private async isRecordedCreate(
    command: CreateAppointmentRequest,
    authentication: AuthenticationContext,
    intake: { readonly patientId: string }
  ): Promise<boolean> {
    const { idempotency } = toBookingRequest(command, {
      appointmentId: 'replay_probe',
      patientId: intake.patientId,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: intake.patientId,
        actorRole: authentication.actorRole,
        correlationId: 'replay_probe',
        source: 'api',
        reasonCode: null,
        policyVersion: null
      }
    });
    return this.repository.idempotencyRecordExists(idempotency.recordId);
  }

  private async resolveCreateAuthentication(
    command: CreateAppointmentRequest,
    authentication: AuthenticationContext,
    limiter?: AnonymousIntakeLimiter
  ): Promise<ResolvedCreate> {
    if (
      command.intake !== undefined &&
      authentication.verifiedPatientId !== undefined
    ) {
      throw new AuthorizationDeniedError();
    }
    if (authentication.verifiedPatientId !== undefined)
      return { authentication };
    // Intake is initial-booking identity, not proof for a return/follow-up.
    // The one exception is staff registering a patient from before the system
    // existed, which the entitlement check in the reserve transaction judges.
    if (
      command.bookingKind === 'follow_up' &&
      command.intake !== undefined &&
      command.preLaunchPatient !== true
    ) {
      // A signed-in staff member is already authenticated: answering 401 here
      // makes the workbench drop their session. Tell them the patient must be
      // chosen from the patient list instead (4xx that keeps the login).
      if (authentication.actorId !== 'anonymous') {
        throw new DomainReasonError(
          'BOOKING_KIND_MISMATCH',
          'A follow-up must reference an existing patient, not an intake.',
          'FOLLOW_UP_NEEDS_PATIENT_LIST'
        );
      }
      throw new MissingVerifiedPatientError();
    }
    if (command.intake !== undefined) {
      if (this.patients === undefined) throw new MissingVerifiedPatientError();
      // A signed-in actor is authorized before the patient directory is read:
      // otherwise a role without create_appointment learns from a 409 versus
      // a 403 whether an identity exists. Staff scope is clinic-wide, so the
      // role check needs no patient id; the anonymous intake (ADR-0007) is
      // authorized once the identity is resolved, below in create().
      if (authentication.actorId !== 'anonymous') {
        await this.authorization.assertCanCreate(authentication, command);
      }
      // The pre-check refusal, kept while we test for a replay (below).
      let refusal: DomainError | ConflictError | undefined;
      if (authentication.actorId === 'anonymous') {
        await this.assertAnonymousIntakeAdmissible(command, authentication);
        // An outsider who knows a phone must not learn from a 409 whether a
        // birthday matched (PAT-01): count every attempt per phone first, then
        // let a bad slot or an occupied phone answer before any patient read.
        // A composing module that forgot the limiter must not get an
        // uncounted path.
        if (limiter === undefined) throw new ServiceUnavailableError();
        await limiter.assertAnonymousIntakeAllowed(
          opaqueLookupPhoneIdentity(command.intake.phone)
        );
        try {
          await this.repository.assertIntakeBookable({
            slotId: command.slotId,
            bookingKind: command.bookingKind,
            phoneDigits: patientPhoneDigits(command.intake.phone),
            requestedAt: this.nowUtc(),
            actorRole: authentication.actorRole
          });
        } catch (error) {
          // Only an answer about the slot or the phone; a 503 stays a 503.
          if (!(error instanceof DomainError || error instanceof ConflictError))
            throw error;
          refusal = error;
        }
      }
      let intake: import('../patients/patient-directory.js').PreparedPatientIntake;
      try {
        intake = await this.patients.prepareIntake(
          command.intake,
          this.nowUtc(),
          () => this.ids.next()
        );
      } catch (error) {
        // An answer about the identity never replaces the one about the slot.
        // Anything else says only that nothing could be read; this may be the
        // retry of a booking that did succeed.
        if (
          refusal !== undefined &&
          !(error instanceof DomainError || error instanceof ConflictError)
        )
          throw new ServiceUnavailableError(undefined, { cause: error });
        throw refusal ?? error;
      }
      if (refusal !== undefined) {
        // A retry of a booking that already succeeded finds its slot and phone
        // taken by itself; it must still replay the stored confirmation. The
        // idempotency record id depends on the resolved patient, so it can
        // only be looked up after the identity. This does not leak (PAT-01):
        // an outsider's key is fresh, so the record never exists and the
        // answer is always the pre-check refusal, whether or not the birthday
        // or name matched. A failed preparation (e.g. ambiguous identity)
        // above also rethrows the refusal, never the identity error.
        const recorded = await this.isRecordedCreate(
          command,
          authentication,
          intake
        ).catch((error: unknown) => {
          // A request that cannot be put together was never recorded either.
          if (error instanceof DomainError) return false;
          throw new ServiceUnavailableError(undefined, { cause: error });
        });
        if (!recorded) throw refusal;
      }
      const patientId = intake.patientId;
      return {
        intake,
        authentication: {
          actorId:
            authentication.actorId === 'anonymous'
              ? patientId
              : authentication.actorId,
          actorRole: authentication.actorRole,
          verifiedPatientId: patientId
        }
      };
    }
    return { authentication };
  }

  public async create(
    command: CreateAppointmentRequest,
    authentication: AuthenticationContext,
    limiter?: AnonymousIntakeLimiter
  ): Promise<CreateAppointmentResponse> {
    // Judged on the caller's own role before any read: a patient may not send
    // the field at all.
    if (command.consultantId !== undefined)
      await this.authorization.assertCanAssignConsultant(authentication);
    // Staff = signed in without a verified patient of their own; a patient or
    // anonymous caller may not name a channel (like `onBehalfPatientId`).
    const isStaff =
      authentication.verifiedPatientId === undefined &&
      authentication.actorId !== 'anonymous';
    if (command.noticeChannel !== undefined && !isStaff)
      throw new AuthorizationDeniedError();
    if (command.noteTags !== undefined || command.noteText !== undefined) {
      if (!isStaff) throw new AuthorizationDeniedError();
      await this.authorization.assertCanUpdateNotes(authentication);
    }
    // Staff only, judged before any read: a patient or an anonymous caller may
    // not send it at all (OWNER-ANSWERS-2026-12-17).
    if (command.preLaunchPatient !== undefined && !isStaff)
      throw new AuthorizationDeniedError();
    // Taking over a hand-made Calendar event is a Calendar review decision:
    // the roles that may approve a candidate, judged before any read.
    if (
      command.calendarCandidateId !== undefined &&
      !(
        isStaff &&
        canReviewCalendarCandidate(
          authentication.actorRole as Parameters<
            typeof canReviewCalendarCandidate
          >[0]
        )
      )
    )
      throw new AuthorizationDeniedError();
    const resolved = await this.resolveCreateAuthentication(
      command,
      authentication,
      limiter
    );
    try {
      return await this.createResolved(
        command,
        authentication,
        isStaff,
        resolved
      );
    } catch (error) {
      const again = isStaff
        ? await this.newcomerSavedMeanwhile(
            error,
            command,
            authentication,
            resolved
          )
        : undefined;
      if (again === undefined) throw error;
      return this.createResolved(command, authentication, isStaff, again);
    }
  }

  /**
   * Each request makes up its own patient id for somebody not registered yet,
   * and that id is part of what an idempotency key stands for. When a retry
   * overtakes the first request, the first one registers the patient in
   * between, and the retry looks like the key reused for somebody else. Look
   * the patient up once more: the same person now has the id the first request
   * used. Anyone else, or a changed name, leaves the refusal as it was.
   */
  private async newcomerSavedMeanwhile(
    error: unknown,
    command: CreateAppointmentRequest,
    authentication: AuthenticationContext,
    resolved: ResolvedCreate
  ): Promise<ResolvedCreate | undefined> {
    if (
      resolved.intake === undefined ||
      !(error instanceof DomainError) ||
      error.code !== 'IDEMPOTENCY_KEY_REUSED'
    )
      return undefined;
    const again = await this.resolveCreateAuthentication(
      command,
      authentication
    ).catch(() => undefined);
    return again?.intake?.patientId === resolved.intake.patientId
      ? undefined
      : again;
  }

  /** The part of `create` that depends on who the patient turned out to be. */
  private async createResolved(
    command: CreateAppointmentRequest,
    authentication: AuthenticationContext,
    isStaff: boolean,
    resolved: ResolvedCreate
  ): Promise<CreateAppointmentResponse> {
    const resolvedAuth = resolved.authentication;
    const patientId = resolvedCreatePatientId(command, resolvedAuth);
    // Whether the patient may book a follow-up is decided by the reserve
    // transaction, after it has replayed a recorded idempotency key. Judging it
    // here from the patient's current state turned the retry of a booking that
    // had succeeded into FOLLOW_UP_ALREADY_SCHEDULED, because that very booking
    // is what made the state unbookable (AUD-08).
    if (command.bookingKind === 'follow_up' && this.patients === undefined) {
      throw new DomainError(
        'FOLLOW_UP_NOT_ENTITLED',
        'No follow-up entitlement exists.'
      );
    }
    await this.authorization.assertCanCreate(resolvedAuth, command);

    const requestedAt = this.nowUtc();
    const privacyNotice: PrivacyNoticeRecord = {
      version: CURRENT_PRIVACY_NOTICE_VERSION,
      channel: isStaff
        ? (command.noticeChannel ?? 'staff_unspecified')
        : 'online',
      presentedAt: requestedAt,
      ...(isStaff
        ? {
            recordedBy: {
              actorId: authentication.actorId,
              role: authentication.actorRole
            }
          }
        : {})
    };

    const request = toBookingRequest(command, {
      appointmentId: this.ids.next(),
      patientId,
      requestedAt,
      audit: {
        actorId: resolvedAuth.actorId,
        actorRole: resolvedAuth.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        // A creation's only reason: staff registered a patient from before the
        // system existed. A code, never a person's data.
        reasonCode:
          command.preLaunchPatient === true
            ? PRE_LAUNCH_PATIENT_AUDIT_REASON
            : null,
        // Server-decided; equals the stored notice record's version.
        policyVersion: privacyNotice.version
      }
    });
    // The caller's own staff session class, not `resolvedAuth`: a staff
    // intake rebuilds the context without it (MAINTAINER-USAGE-2026-12-15).
    const usageClass = authentication.usageClass;
    const staffNote = staffNoteOf(command);
    const options: ReserveOptions = {
      privacyNotice,
      ...(usageClass === undefined ? {} : { usageClass }),
      ...(command.consultantId === undefined
        ? {}
        : { consultantId: command.consultantId }),
      ...(staffNote === undefined ? {} : { staffNote }),
      ...(command.preLaunchPatient === true
        ? { preLaunchPatient: true as const }
        : {}),
      ...(command.calendarCandidateId === undefined
        ? {}
        : { calendarCandidateId: command.calendarCandidateId })
    };
    const result = await this.repository.reserve(
      request,
      resolved.intake,
      options
    );
    return confirmedAppointmentResponse(
      result.appointmentId,
      requireReservationStart(result)
    );
  }

  public async reschedule(
    appointmentId: string,
    command: RescheduleAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<RescheduleAppointmentResponse> {
    this.assertStaffMayNameRequester(command.changeRequestedBy, authentication);
    const record = await this.repository.read(appointmentId);
    await this.authorization.assertCanReschedule(
      authentication,
      record === undefined ? {} : { appointmentPatientId: record.patientId }
    );

    // The patient self-service window is judged by the reschedule transaction
    // (planReschedule), after it has replayed a recorded idempotency key.
    // Judging it here from the appointment's current time turned the retry of a
    // move that had succeeded into CANCELLATION_WINDOW_CLOSED, because that very
    // move is what put the appointment past its cutoff.
    const result = await this.repository.reschedule(
      toRescheduleRequest(appointmentId, command, {
        ...(authentication.verifiedPatientId === undefined
          ? {}
          : { expectedPatientId: authentication.verifiedPatientId }),
        ...(command.changeRequestedBy === undefined
          ? {}
          : { changeRequestedBy: command.changeRequestedBy }),
        requestedAt: this.nowUtc(),
        audit: {
          actorId: authentication.actorId,
          actorRole: authentication.actorRole,
          correlationId: this.correlations.next(),
          source: 'api',
          reasonCode: requesterReasonCode(command.changeRequestedBy),
          policyVersion: null
        }
      })
    );
    return confirmedAppointmentResponse(
      result.appointmentId,
      requireReservationStart(result)
    );
  }

  /**
   * `changeRequestedBy` is a staff field (CONTACT-TASKS-2026-12-17), judged on
   * the caller's own identity before any read, like `noticeChannel`.
   */
  private assertStaffMayNameRequester(
    changeRequestedBy: ChangeRequestedBy | undefined,
    authentication: AuthenticationContext
  ): void {
    if (
      changeRequestedBy !== undefined &&
      (authentication.verifiedPatientId !== undefined ||
        authentication.actorId === 'anonymous')
    )
      throw new AuthorizationDeniedError();
  }

  public async get(
    appointmentId: string,
    authentication: AuthenticationContext
  ): Promise<GetAppointmentResponse> {
    const record = await this.repository.read(appointmentId);
    await this.authorization.assertCanQuery(
      authentication,
      record === undefined ? {} : { appointmentPatientId: record.patientId }
    );
    if (record === undefined) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    // It is there and cannot be read: a fault of ours, never "not found", which
    // would tell the Calendar review and the patient that it is gone.
    if (record.startsAt === undefined)
      throw new Error('The stored appointment has no start time.');
    return {
      appointmentId: record.appointmentId,
      status: record.status,
      startsAt: record.startsAt,
      endsAt: new Date(
        Date.parse(record.startsAt) + SLOT_DURATION_MINUTES * 60_000
      ).toISOString(),
      bookingKind: record.bookingKind,
      slotId: record.slotId,
      ...(authentication.actorRole === 'patient'
        ? {}
        : { patientId: record.patientId })
    };
  }

  public async list(
    scope: 'mine' | 'clinic',
    authentication: AuthenticationContext
  ): Promise<ListAppointmentsResponse> {
    return (await this.listPage(scope, authentication)).response;
  }

  /**
   * One page of the list plus, when more rows follow, the cursor for the next
   * call. The response body stays `{ appointments }` (its schema is strict);
   * the cursor travels beside it. The directory is asked for one row more than
   * the page so "exactly one full page" is not reported as truncated.
   */
  public async listPage(
    scope: 'mine' | 'clinic',
    authentication: AuthenticationContext,
    query: {
      readonly limit?: number | undefined;
      readonly cursor?: string | undefined;
      readonly range?: AppointmentListRange | undefined;
      /** One Taipei month (YYYY-MM); the contract refuses it with `range`. */
      readonly month?: string | undefined;
    } = {}
  ): Promise<AppointmentListPage> {
    if (this.patients === undefined) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    let patientId: string | undefined;
    if (scope === 'clinic') {
      await this.authorization.assertCanQuery(authentication, {});
    } else {
      patientId = authentication.verifiedPatientId;
      if (patientId === undefined) throw new AuthenticationRequiredError();
      await this.authorization.assertCanQuery(authentication, {
        appointmentPatientId: patientId
      });
    }
    const limit = query.limit ?? LIST_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_PAGE_SIZE) {
      throw new DomainError('INVALID_VALUE', 'The list limit is not valid.');
    }
    const after =
      query.cursor === undefined ? undefined : decodeListCursor(query.cursor);
    const backlog =
      query.range === 'overdue' || query.range === 'undecided'
        ? query.range
        : undefined;
    // Unfinished visits are the staff's work list, never a patient's.
    if (backlog !== undefined && patientId !== undefined) {
      throw new DomainError('INVALID_VALUE', 'The list range is not valid.');
    }
    const window =
      backlog === undefined
        ? this.listWindow(query.range, query.month)
        : undefined;
    const fetched =
      backlog !== undefined
        ? await this.patients.listBacklog(
            backlog,
            this.lookbackStart(),
            limit + 1,
            after
          )
        : patientId === undefined
          ? await this.patients.listClinic(limit + 1, window, after)
          : await this.patients.listByPatient(
              patientId,
              limit + 1,
              window,
              after
            );
    const records = fetched.records.slice(0, limit);
    // For staff, on the dated lists only: the work lists walk the same rows
    // again. A row after the cut is read, and counted, with the next page.
    const unreadableCount =
      scope === 'clinic' && backlog === undefined
        ? (fetched.unreadableAfter ?? []).filter(
            (before) => fetched.records.length <= limit || before < limit
          ).length
        : 0;
    // Staff clinic list only (STAFF-LIST-PATIENT-DISPLAY-2026-11-23): the
    // assertCanQuery(read_appointment, any) above already refused every
    // non-staff role, and the patient's own list never reaches this branch.
    const contacts =
      scope === 'clinic'
        ? await this.patients.readContacts(
            records.map((record) => record.patientId)
          )
        : undefined;
    const consultantNames =
      scope === 'clinic'
        ? await this.consultants?.readNames(
            records.flatMap((record) => record.consultantId ?? [])
          )
        : undefined;
    // Read each displayed patient's current entitlement once, independently of
    // the appointment list window. Historical decisions are not entitlements.
    const followUpStates = new Map(
      scope === 'clinic'
        ? await Promise.all(
            [
              ...new Set(
                records
                  .filter((record) => record.followUp !== undefined)
                  .map((record) => record.patientId)
              )
            ].map(
              async (patientId) =>
                [
                  patientId,
                  await this.patients?.readFollowUpState(patientId)
                ] as const
            )
          )
        : []
    );
    const showMissed =
      scope === 'clinic' &&
      (await this.authorization.mayReadContactResults?.(authentication)) ===
        true;
    const now = this.nowUtc();
    const response = {
      ...(unreadableCount === 0 ? {} : { unreadableCount }),
      appointments: records.flatMap((record) =>
        this.toListItem(record, scope === 'mine', window).map((item) => {
          const { flagged, flagReason, ...contact }: StaffPatientDisplay =
            contacts?.get(record.patientId) ?? {};
          const state = followUpStates.get(record.patientId);
          const contactMissed = showMissed
            ? missedContactOf({
                record: record.contact,
                status: record.status,
                startsAt: item.startsAt,
                now
              })
            : undefined;
          const consultantId = record.consultantId;
          const consultantName =
            consultantId === undefined
              ? undefined
              : consultantNames?.get(consultantId);
          const current =
            state?.required === true &&
            state.sourceAppointmentId === record.appointmentId;
          return {
            ...item,
            ...(Object.keys(contact).length === 0 ? {} : { patient: contact }),
            ...(contactMissed === undefined ? {} : { contactMissed }),
            ...(flagged === true ? { patientFlagged: true as const } : {}),
            ...(flagged === true && flagReason !== undefined
              ? { patientFlagReason: flagReason }
              : {}),
            ...(scope !== 'clinic' || consultantId === undefined
              ? {}
              : {
                  consultant:
                    consultantName === undefined
                      ? { consultantId }
                      : { consultantId, displayName: consultantName }
                }),
            ...(item.followUp === undefined
              ? {}
              : {
                  followUp: {
                    ...item.followUp,
                    current,
                    ...(current &&
                    state.activeFollowUpAppointmentId !== undefined
                      ? {
                          scheduledAppointmentId:
                            state.activeFollowUpAppointmentId
                        }
                      : {})
                  }
                })
          };
        })
      )
    };
    const last = records.at(-1);
    // A cut page continues after its last row; a page the scan bound cut short
    // (possibly empty) continues after the last row scanned.
    const next =
      fetched.records.length > limit
        ? last?.startsAt === undefined
          ? undefined
          : { startsAt: last.startsAt, appointmentId: last.appointmentId }
        : fetched.resumeAfter;
    return next === undefined
      ? { response }
      : { response, nextCursor: encodeListCursor(next) };
  }

  public async lookupReturn(
    command: ReturnLookupRequest,
    ip: string,
    limiter?: {
      assertLookupAllowed(
        id: string,
        ip: string,
        phoneId: string
      ): Promise<() => Promise<void>>;
      assertLookupFailure(id: string, ip: string): Promise<void>;
    }
  ): Promise<ReturnLookupResponse> {
    if (this.patients === undefined) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    const identity = opaqueLookupIdentity(command.phone, command.birthDate);
    const phoneIdentity = opaqueLookupPhoneIdentity(command.phone);
    // The phone slot is reserved before the directory lookup and released on
    // success; a not-found or a failed lookup keeps it.
    const release = await limiter?.assertLookupAllowed(
      identity,
      ip,
      phoneIdentity
    );
    const result = await this.patients.lookupReturn(
      command.phone,
      command.birthDate,
      this.nowUtc(),
      () => this.ids.next()
    );
    if (result === undefined) {
      if (limiter !== undefined) {
        await limiter.assertLookupFailure(identity, ip);
      }
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    // No logger here; a release error only leaves one slot counted until the
    // window ends and must not turn a found lookup into an error.
    await release?.().catch(() => undefined);
    return {
      sessionId: result.sessionId,
      expiresAt: result.expiresAt,
      outcome: result.outcome,
      ...(result.appointmentId === undefined
        ? {}
        : { appointmentId: result.appointmentId }),
      ...(result.startsAt === undefined ? {} : { startsAt: result.startsAt }),
      ...(result.endsAt === undefined ? {} : { endsAt: result.endsAt }),
      ...(result.maskedName === undefined
        ? {}
        : { maskedName: result.maskedName }),
      ...(result.followUpDueAt === undefined
        ? {}
        : { followUpDueAt: result.followUpDueAt })
    };
  }

  /** The oldest start time the windowed lists return; the backlog is older. */
  private lookbackStart(): string {
    return new Date(Date.parse(this.nowUtc()) - LIST_LOOKBACK_MS).toISOString();
  }

  /**
   * The window `toListItem` applies, handed to the directory as well: asking
   * for the oldest rows and dropping the ones outside the window afterwards
   * left the page with nothing once enough old appointments existed.
   */
  private listWindow(
    range?: AppointmentListRange,
    month?: string
  ): AppointmentListWindow {
    const nowMs = Date.parse(this.nowUtc());
    const from = nowMs - LIST_LOOKBACK_MS;
    // Taipei has no DST, so local midnight is a fixed offset from UTC.
    const today =
      Math.floor((nowMs + TAIPEI_OFFSET_MS) / DAY_MS) * DAY_MS -
      TAIPEI_OFFSET_MS;
    if (month !== undefined) {
      const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
      if (match === null) {
        throw new DomainError('INVALID_VALUE', 'The list month is not valid.');
      }
      const monthStart =
        Date.UTC(Number(match[1]), Number(match[2]) - 1, 1) - TAIPEI_OFFSET_MS;
      const nextStart =
        Date.UTC(Number(match[1]), Number(match[2]), 1) - TAIPEI_OFFSET_MS;
      return {
        from: new Date(Math.max(monthStart, from)).toISOString(),
        to: new Date(nextStart - 1).toISOString()
      };
    }
    if (range === 'upcoming') return { from: new Date(today).toISOString() };
    if (range === 'past') {
      return {
        from: new Date(from).toISOString(),
        to: new Date(today - 1).toISOString()
      };
    }
    return { from: new Date(from).toISOString() };
  }

  private toListItem(
    record: AppointmentRecord,
    patientScope: boolean,
    /** Absent for the backlog, which is outside every window. */
    window: AppointmentListWindow | undefined
  ): GetAppointmentResponse[] {
    if (record.startsAt === undefined) return [];
    assertUtcTimestamp(record.startsAt, 'appointment.startsAt');
    const startMs = Date.parse(record.startsAt);
    if (
      window !== undefined &&
      (startMs < Date.parse(window.from) ||
        (window.to !== undefined && startMs > Date.parse(window.to)))
    ) {
      return [];
    }
    return [
      {
        appointmentId: record.appointmentId,
        status: record.status,
        startsAt: record.startsAt,
        endsAt: new Date(
          Date.parse(record.startsAt) + SLOT_DURATION_MINUTES * 60_000
        ).toISOString(),
        bookingKind: record.bookingKind,
        slotId: record.slotId,
        // Nationality is a staff-only visit fact (ADR-0007): like patientId it
        // is never returned on a patient's own list.
        ...(patientScope ? {} : { patientId: record.patientId }),
        ...(patientScope || record.itemId === undefined
          ? {}
          : { serviceId: record.itemId }),
        ...(patientScope || record.itemIds === undefined
          ? {}
          : { serviceIds: [...record.itemIds] }),
        ...(patientScope || record.intakeNationality === undefined
          ? {}
          : { intakeNationality: record.intakeNationality }),
        ...(patientScope || record.patientNote === undefined
          ? {}
          : { patientNote: record.patientNote }),
        ...(patientScope || record.noteTags === undefined
          ? {}
          : { noteTags: [...record.noteTags] }),
        ...(patientScope || record.noteText === undefined
          ? {}
          : { noteText: record.noteText }),
        ...(patientScope || record.followUp === undefined
          ? {}
          : { followUp: record.followUp }),
        ...(patientScope || record.nhiCardMissing !== true
          ? {}
          : { nhiCardMissing: true as const }),
        ...(patientScope || record.patientCancelledAt === undefined
          ? {}
          : { patientCancelledAt: record.patientCancelledAt }),
        ...(patientScope || record.patientRescheduledAt === undefined
          ? {}
          : { patientRescheduledAt: record.patientRescheduledAt }),
        ...(patientScope || record.bookedOnline !== true
          ? {}
          : { bookedOnline: true as const }),
        ...(patientScope || record.identityReviewRequired !== true
          ? {}
          : { identityReviewRequired: true as const })
      }
    ];
  }

  public async cancel(
    appointmentId: string,
    command: CancelAppointmentRouteRequest,
    authentication: AuthenticationContext
  ): Promise<CancelAppointmentResponse> {
    this.assertStaffMayNameRequester(command.changeRequestedBy, authentication);
    const record = await this.repository.read(appointmentId);
    await this.authorization.assertCanCancel(
      authentication,
      record === undefined ? {} : { appointmentPatientId: record.patientId }
    );

    // The patient self-service window is judged by the transition transaction
    // (planTransition), after it has replayed a recorded idempotency key.
    // Judging it here from the appointment's start time turned the retry of a
    // cancel that had succeeded before the cutoff into CANCELLATION_WINDOW_CLOSED
    // once the cutoff had passed.
    const result = await this.repository.transition(
      toTransitionRequest(appointmentId, command, 'cancel', {
        ...(authentication.verifiedPatientId === undefined
          ? {}
          : { expectedPatientId: authentication.verifiedPatientId }),
        ...(command.changeRequestedBy === undefined
          ? {}
          : { changeRequestedBy: command.changeRequestedBy }),
        requestedAt: this.nowUtc(),
        audit: {
          actorId: authentication.actorId,
          actorRole: authentication.actorRole,
          correlationId: this.correlations.next(),
          source: 'api',
          reasonCode: requesterReasonCode(command.changeRequestedBy),
          policyVersion: null
        }
      })
    );

    if (
      result.status !== 'cancelled' &&
      result.status !== 'cancellation_requested'
    ) {
      throw new DomainError(
        'TRANSITION_NOT_ALLOWED',
        'The appointment cannot be cancelled.'
      );
    }

    return {
      appointmentId: result.appointmentId,
      status: result.status
    };
  }

  public async arrive(
    appointmentId: string,
    command: CancelAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<TransitionAppointmentResponse> {
    return this.staffVisitTransition(
      appointmentId,
      command,
      authentication,
      'arrive',
      'arrived'
    );
  }

  public async complete(
    appointmentId: string,
    command: CancelAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<TransitionAppointmentResponse> {
    return this.staffVisitTransition(
      appointmentId,
      command,
      authentication,
      'complete',
      'completed'
    );
  }

  /** Same authority and transition as `complete`; also records the missing NHI card. */
  public async completeWithoutCard(
    appointmentId: string,
    command: CancelAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<TransitionAppointmentResponse> {
    return this.staffVisitTransition(
      appointmentId,
      command,
      authentication,
      'complete',
      'completed',
      true
    );
  }

  public async markNoShow(
    appointmentId: string,
    command: CancelAppointmentRequest,
    authentication: AuthenticationContext
  ): Promise<TransitionAppointmentResponse> {
    return this.staffVisitTransition(
      appointmentId,
      command,
      authentication,
      'no_show',
      'no_show'
    );
  }

  /** Completion authority; the status is judged inside the transaction. */
  public async setNhiCardMissing(
    appointmentId: string,
    command: SetNhiCardMissingRequest,
    authentication: AuthenticationContext
  ): Promise<SetNhiCardMissingResponse> {
    await this.authorization.assertCanComplete(authentication, {});
    const record = await this.repository.read(appointmentId);
    await this.authorization.assertCanComplete(
      authentication,
      record === undefined ? {} : { appointmentPatientId: record.patientId }
    );
    const result = await this.repository.setNhiCardMissing({
      appointmentId,
      nhiCardMissing: command.nhiCardMissing,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      idempotency: nhiCardAppointmentIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        nhiCardMissing: command.nhiCardMissing
      })
    });
    return {
      appointmentId: result.appointmentId,
      nhiCardMissing: result.nhiCardMissing
    };
  }

  public async updateNotes(
    appointmentId: string,
    command: UpdateAppointmentNotesRequest,
    authentication: AuthenticationContext
  ): Promise<UpdateAppointmentNotesResponse> {
    // Role denial needs no record: deny before touching storage.
    await this.authorization.assertCanUpdateNotes(authentication);
    const result = await this.repository.updateNotes({
      appointmentId,
      noteTags: command.noteTags,
      noteText: command.noteText,
      ...(command.seenNotes === undefined
        ? {}
        : { seenNotes: command.seenNotes }),
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      idempotency: notesAppointmentIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        noteTags: command.noteTags,
        noteText: command.noteText,
        ...(command.seenNotes === undefined
          ? {}
          : { seenNotes: command.seenNotes })
      })
    });
    return {
      appointmentId: result.appointmentId,
      noteTags: [...result.noteTags],
      noteText: result.noteText
    };
  }

  /**
   * The consultant of a booking, assigned until the visit is completed
   * (CONSULTANT-AFTER-ARRIVAL-2026-12-26). The status and roster checks are
   * judged inside the repository transaction.
   */
  public async assignConsultant(
    appointmentId: string,
    command: AssignConsultantRequest,
    authentication: AuthenticationContext
  ): Promise<AssignConsultantResponse> {
    // Role denial needs no record: deny before touching storage.
    await this.authorization.assertCanAssignConsultant(authentication);
    const result = await this.repository.assignConsultant({
      appointmentId,
      consultantId: command.consultantId,
      ...(command.seenConsultantId === undefined
        ? {}
        : { seenConsultantId: command.seenConsultantId }),
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      idempotency: assignConsultantIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        consultantId: command.consultantId
      })
    });
    return {
      appointmentId: result.appointmentId,
      consultantId: result.consultantId
    };
  }

  /**
   * Marks the person behind the appointment, or clears the mark
   * (DEMO-REQUESTS-2026-12-14). A reminder for staff; it decides nothing.
   */
  public async setPatientFlag(
    appointmentId: string,
    command: SetPatientFlagRequest,
    authentication: AuthenticationContext
  ): Promise<SetPatientFlagResponse> {
    // Role denial needs no record: deny before touching storage.
    await this.authorization.assertCanSetPatientFlag(authentication);
    const mark = command.flagged
      ? ({ flagged: true, reason: command.reason } as const)
      : ({ flagged: false } as const);
    const result = await this.repository.setPatientFlag({
      appointmentId,
      ...mark,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      idempotency: patientFlagIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        flagged: command.flagged,
        ...(command.flagged ? { reason: command.reason } : {})
      })
    });
    return { appointmentId: result.appointmentId, flagged: result.flagged };
  }

  /**
   * Takes the "counter must confirm" flag off the customer and all of their
   * appointments (IDENTITY-REVIEW-EXITS-2026-12-23).
   */
  public async resolveIdentityReview(
    appointmentId: string,
    command: ResolveIdentityReviewRequest,
    authentication: AuthenticationContext
  ): Promise<ResolveIdentityReviewResponse> {
    // Role denial needs no record: deny before touching storage.
    await this.authorization.assertCanResolveIdentityReview(authentication);
    const { outcome, reasonCode } = command;
    const result = await this.repository.resolveIdentityReview({
      appointmentId,
      outcome,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode,
        policyVersion: null
      },
      idempotency: identityReviewIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        outcome,
        reasonCode
      })
    });
    return { appointmentId: result.appointmentId, outcome };
  }

  public async recordFollowUp(
    appointmentId: string,
    command: RecordFollowUpRequest,
    authentication: AuthenticationContext
  ): Promise<RecordFollowUpResponse> {
    const record = await this.repository.read(appointmentId);
    await this.authorization.assertCanDecideFollowUp(
      authentication,
      record === undefined ? {} : { appointmentPatientId: record.patientId }
    );

    const result = await this.repository.recordFollowUp(
      toFollowUpRequest(appointmentId, command, {
        requestedAt: this.nowUtc(),
        audit: {
          actorId: authentication.actorId,
          actorRole: authentication.actorRole,
          correlationId: this.correlations.next(),
          source: 'api',
          reasonCode: null,
          policyVersion: null
        }
      })
    );

    return {
      appointmentId: result.appointmentId,
      decision: result.decision,
      dueAt: result.dueAt
    };
  }

  /**
   * C-03. Manager only; the role comes from the verified authentication
   * context. The same-day rule, slot, booking-limit and guard checks are the
   * domain planner's, judged inside the repository transaction.
   */
  public async correctNoShow(
    appointmentId: string,
    command: CorrectNoShowRequest,
    authentication: AuthenticationContext
  ): Promise<CorrectNoShowResponse> {
    await this.authorization.assertCanCorrectNoShow(authentication);
    const result = await this.repository.correctNoShow({
      appointmentId,
      restoreTo: command.restoreTo,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: command.reasonCode,
        policyVersion: null
      },
      idempotency: correctNoShowIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        restoreTo: command.restoreTo,
        reasonCode: command.reasonCode
      })
    });
    if (result.status !== 'confirmed' && result.status !== 'arrived') {
      throw new DomainError(
        'TRANSITION_NOT_ALLOWED',
        'The no-show could not be corrected.'
      );
    }
    return { appointmentId: result.appointmentId, status: result.status };
  }

  /**
   * OWNER-ANSWERS-2026-12-17. Manager and maintainer only; the role comes from
   * the verified authentication context. The status and same-day rules are the
   * domain planner's, judged inside the repository transaction.
   */
  public async correctArrival(
    appointmentId: string,
    command: CorrectArrivalRequest,
    authentication: AuthenticationContext
  ): Promise<CorrectArrivalResponse> {
    await this.authorization.assertCanCorrectArrival(authentication);
    const result = await this.repository.correctArrival({
      appointmentId,
      requestedAt: this.nowUtc(),
      audit: {
        actorId: authentication.actorId,
        actorRole: authentication.actorRole,
        correlationId: this.correlations.next(),
        source: 'api',
        reasonCode: command.reasonCode,
        policyVersion: null
      },
      idempotency: correctArrivalIdempotency({
        key: command.idempotencyKey,
        actorId: authentication.actorId,
        appointmentId,
        reasonCode: command.reasonCode
      })
    });
    return {
      appointmentId: result.appointmentId,
      status: 'confirmed',
      ...(result.contactReopened === undefined
        ? {}
        : { contactReopened: result.contactReopened })
    };
  }

  public async delete(
    appointmentId: string,
    command: DeleteAppointmentRequest,
    reauthenticationToken: string | undefined,
    authentication: AuthenticationContext
  ): Promise<DeleteAppointmentResponse> {
    await this.authorization.assertCanDelete(authentication);
    const requestedAt = this.nowUtc();
    const check = await assertSensitive(
      this.sensitiveOperations,
      {
        idToken: reauthenticationToken,
        now: requestedAt,
        maxAgeSeconds: STEP_UP_VALIDITY_SECONDS,
        reauthRefusal: 'denied'
      },
      authentication
    );
    const result = await this.repository.deleteAppointment(
      toDeleteRequest(appointmentId, command, {
        requestedAt,
        audit: {
          actorId: authentication.actorId,
          actorRole: authentication.actorRole,
          correlationId: this.correlations.next(),
          source: 'api',
          reasonCode: command.reasonCode,
          policyVersion: null
        }
      }),
      check
    );

    return {
      appointmentId: result.appointmentId,
      deleted: true,
      auditEventId: result.auditEventId
    };
  }

  private async staffVisitTransition(
    appointmentId: string,
    command: CancelAppointmentRequest,
    authentication: AuthenticationContext,
    transition: 'arrive' | 'complete' | 'no_show',
    expectedStatus: 'arrived' | 'completed' | 'no_show',
    nhiCardMissing?: true
  ): Promise<TransitionAppointmentResponse> {
    // Role denial does not need the record. Reading first turned a 403 into a
    // 500 when Cloud Firestore credentials were absent.
    await this.authorization.assertCanComplete(authentication, {});
    const record = await this.repository.read(appointmentId);
    await this.authorization.assertCanComplete(
      authentication,
      record === undefined ? {} : { appointmentPatientId: record.patientId }
    );

    const result = await this.repository.transition(
      toTransitionRequest(appointmentId, command, transition, {
        ...(nhiCardMissing === true ? { nhiCardMissing } : {}),
        requestedAt: this.nowUtc(),
        audit: {
          actorId: authentication.actorId,
          actorRole: authentication.actorRole,
          correlationId: this.correlations.next(),
          source: 'api',
          reasonCode: null,
          policyVersion: null
        }
      })
    );

    if (result.status !== expectedStatus) {
      throw new DomainError(
        'TRANSITION_NOT_ALLOWED',
        'The appointment cannot change visit status.'
      );
    }

    return {
      appointmentId: result.appointmentId,
      status: result.status
    };
  }
}
