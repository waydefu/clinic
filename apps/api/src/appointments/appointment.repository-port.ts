import type {
  AppointmentNoteTag,
  PrivacyNoticeRecord,
  ResolveIdentityReviewRequest
} from '@beauessence/contracts';
import type { PassedSensitiveCheck } from '../auth/step-up/sensitive-operation-gate.js';
import type { PreparedPatientIntake } from '../patients/patient-directory.js';
import type {
  AppointmentStatusValue,
  ArrivalCorrectionRequest,
  AuditContext,
  BookingKind,
  BookingRequest,
  ContactRecord,
  DeleteAppointmentRequest,
  FollowUpDecisionRequest,
  FollowUpDecisionValue,
  NoShowCorrectionRequest,
  IdempotencyContext,
  PatientNationality,
  RescheduleRequest,
  TransitionRequest
} from '@beauessence/domain';

export interface ReservationResult {
  readonly appointmentId: string;
  /** True when the request replayed an idempotency key instead of writing. */
  readonly replayed: boolean;
  /** Authoritative slot start from the plan or the replayed row. */
  readonly startsAt?: string;
}

export interface AppointmentRecord {
  readonly appointmentId: string;
  readonly patientId: string;
  readonly slotId: string;
  readonly bookingKind: BookingKind;
  readonly status: AppointmentStatusValue;
  readonly startsAt?: string;
  /** Staff-only: the primary item and, when several were chosen, all of them. */
  readonly itemId?: string;
  readonly itemIds?: readonly string[];
  /** Staff-only visit fact (ADR-0007); absent on follow-ups and older rows. */
  readonly intakeNationality?: PatientNationality;
  /** Staff-only booking note (BOOKING-NOTE-STORAGE-2026-09-29). */
  readonly patientNote?: string;
  /** Staff-only counter note (STAFF-NOTE-2026-11-28). */
  readonly noteTags?: readonly AppointmentNoteTag[];
  readonly noteText?: string;
  /** Staff-only: roster id of the consultant assigned until the visit is completed. */
  readonly consultantId?: string;
  /** Staff-only follow-up decision read back from the appointment row. */
  readonly followUp?: {
    readonly decision: 'required' | 'not_required';
    readonly dueAt: string | null;
    readonly recordedByRole?: string;
  };
  /** Staff-only: the visit was completed without the NHI card. */
  readonly nhiCardMissing?: true;
  /** Staff-only: when the patient cancelled their own appointment (C-07). */
  readonly patientCancelledAt?: string;
  /** Staff-only: when the patient last moved their own appointment. */
  readonly patientRescheduledAt?: string;
  /** Staff-only: the patient booked it online, not the counter. */
  readonly bookedOnline?: true;
  /** Staff-only, by its own permission: the "call the patient" record. */
  readonly contact?: ContactRecord;
  /** Attention only: no archive identity or history is disclosed. */
  readonly identityReviewRequired?: true;
}

export interface NotesUpdateRequest {
  readonly appointmentId: string;
  readonly noteTags: readonly AppointmentNoteTag[];
  readonly noteText: string;
  /** The note the writer was looking at; absent from an older page. */
  readonly seenNotes?: {
    readonly noteTags: readonly AppointmentNoteTag[];
    readonly noteText: string;
  };
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface NotesUpdateResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly noteTags: readonly AppointmentNoteTag[];
  readonly noteText: string;
}

export interface NhiCardMissingRequest {
  readonly appointmentId: string;
  readonly nhiCardMissing: boolean;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface NhiCardMissingResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly nhiCardMissing: boolean;
}

export interface ConsultantAssignmentRequest {
  readonly appointmentId: string;
  /** `null` clears the assignment. */
  readonly consultantId: string | null;
  /** Who the card showed, `null` for nobody; absent: not compared. */
  readonly seenConsultantId?: string | null;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface ConsultantAssignmentResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly consultantId: string | null;
}

interface PatientFlagBase {
  /** The appointment the person was marked from; the mark is on the patient. */
  readonly appointmentId: string;
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

/**
 * Marking carries the one-sentence reason (OWNER-ANSWERS-2026-12-17); clearing
 * carries none. The reason is written to the patient record only: never to the
 * audit event, the Calendar outbox or a log.
 */
export type PatientFlagRequest = PatientFlagBase &
  (
    | { readonly flagged: true; readonly reason: string }
    | { readonly flagged: false }
  );

export interface PatientFlagResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly flagged: boolean;
}

/** IDENTITY-REVIEW-EXITS-2026-12-23: how the "counter must confirm" flag ends. */
export type IdentityReviewOutcome = ResolveIdentityReviewRequest['outcome'];

export interface IdentityReviewRequest {
  /** The appointment it was settled from; the flag is on the person. */
  readonly appointmentId: string;
  readonly outcome: IdentityReviewOutcome;
  /** `reasonCode` is the closed code staff chose. */
  readonly audit: AuditContext;
  readonly requestedAt: string;
  readonly idempotency: IdempotencyContext;
}

export interface IdentityReviewResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
}

export interface StaffNote {
  readonly noteTags: readonly AppointmentNoteTag[];
  readonly noteText: string;
}

export interface ReserveOptions {
  /**
   * The staff session's server-decided usage class
   * (MAINTAINER-USAGE-2026-12-15); it only classifies the booking usage event.
   */
  readonly usageClass?: 'maintenance' | 'runtime';
  /**
   * Consultant to assign with the booking. Kept off `BookingRequest`, which is
   * what the Calendar outbox job is planned from.
   */
  readonly consultantId?: string;
  /** The counter note, stored with the booking. Kept off it for the same reason. */
  readonly staffNote?: StaffNote;
  /** Stored on the appointment in the reserve transaction; never returned. */
  readonly privacyNotice?: PrivacyNoticeRecord;
  /**
   * Staff registered this follow-up for a patient who came before the system
   * existed (OWNER-ANSWERS-2026-12-17). It stands in for the follow-up
   * entitlement only when the patient has none and no recorded visit decided
   * otherwise; every other rule of a follow-up still applies.
   */
  readonly preLaunchPatient?: true;
  /**
   * The Calendar candidate (a hand-made event) this booking takes over. Staff
   * with Calendar review only; the transaction checks it and writes the link.
   */
  readonly calendarCandidateId?: string;
}

export interface TransitionResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly status: AppointmentStatusValue;
  /** `correctArrival` only: the appointment's call contact is open again. */
  readonly contactReopened?: boolean;
}

export interface FollowUpResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly decision: FollowUpDecisionValue;
  readonly dueAt: string | null;
}

export interface DeletionResult {
  readonly appointmentId: string;
  readonly replayed: boolean;
  readonly auditEventId: string;
}

/** What an anonymous intake must satisfy before its identity is looked up. */
export interface IntakeBookableInput {
  readonly slotId: string;
  readonly bookingKind: BookingKind;
  readonly phoneDigits: string;
  readonly requestedAt: string;
  readonly actorRole: string;
}

/**
 * Application-owned persistence boundary. Adapters may use Firestore, but
 * application services and future controllers depend only on this port.
 */
export interface AppointmentRepositoryPort {
  reserve(
    request: BookingRequest,
    intake?: PreparedPatientIntake,
    options?: ReserveOptions
  ): Promise<ReservationResult>;
  /**
   * Read-only pre-check for an anonymous intake: throws what `reserve` would
   * throw for the slot or for a phone that already holds a booking.
   */
  assertIntakeBookable(input: IntakeBookableInput): Promise<void>;
  /** Read-only: whether a create already recorded this idempotency record. */
  idempotencyRecordExists(recordId: string): Promise<boolean>;
  reschedule(request: RescheduleRequest): Promise<ReservationResult>;
  transition(request: TransitionRequest): Promise<TransitionResult>;
  correctNoShow(request: NoShowCorrectionRequest): Promise<TransitionResult>;
  correctArrival(request: ArrivalCorrectionRequest): Promise<TransitionResult>;
  updateNotes(request: NotesUpdateRequest): Promise<NotesUpdateResult>;
  setNhiCardMissing(
    request: NhiCardMissingRequest
  ): Promise<NhiCardMissingResult>;
  assignConsultant(
    request: ConsultantAssignmentRequest
  ): Promise<ConsultantAssignmentResult>;
  setPatientFlag(request: PatientFlagRequest): Promise<PatientFlagResult>;
  resolveIdentityReview(
    request: IdentityReviewRequest
  ): Promise<IdentityReviewResult>;
  recordFollowUp(request: FollowUpDecisionRequest): Promise<FollowUpResult>;
  deleteAppointment(
    request: DeleteAppointmentRequest,
    /** Confirmed again as the first read of the delete transaction. */
    check: PassedSensitiveCheck
  ): Promise<DeletionResult>;
  read(appointmentId: string): Promise<AppointmentRecord | undefined>;
  /** Owner of the appointment, or `undefined` when the row is missing. */
  patientIdOf(appointmentId: string): Promise<string | undefined>;
}
