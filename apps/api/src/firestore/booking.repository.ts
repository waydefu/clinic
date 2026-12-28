import {
  parseAppointmentSnapshot,
  type ArrivalCorrectionRequest,
  type BookingRequest,
  type DeleteAppointmentRequest,
  type FollowUpDecisionRequest,
  type NoShowCorrectionRequest,
  type RescheduleRequest,
  type TransitionRequest
} from '@beauessence/domain';
import type { PassedSensitiveCheck } from '../auth/step-up/sensitive-operation-gate.js';
import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';

import type { PreparedPatientIntake } from '../patients/patient-directory.js';
import type {
  AppointmentRecord,
  AppointmentRepositoryPort,
  ConsultantAssignmentRequest,
  ConsultantAssignmentResult,
  DeletionResult,
  FollowUpResult,
  IdentityReviewRequest,
  IdentityReviewResult,
  IntakeBookableInput,
  NhiCardMissingRequest,
  NhiCardMissingResult,
  NotesUpdateRequest,
  NotesUpdateResult,
  PatientFlagRequest,
  PatientFlagResult,
  ReservationResult,
  ReserveOptions,
  TransitionResult
} from '../appointments/appointment.repository-port.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import {
  assignConsultant,
  setPatientFlag,
  setNhiCardMissing,
  updateNotes
} from './booking/appointment-details.js';
import type { BookingContext } from './booking/booking-context.js';
import { COLLECTIONS } from './booking/collections.js';
import { correctArrival } from './booking/correct-arrival.js';
import { correctNoShow } from './booking/correct-no-show.js';
import { deleteAppointment } from './booking/delete-appointment.js';
import {
  redoAppointmentDeletion,
  type RedoAppointmentDeletionCommand
} from './booking/redo-appointment-deletion.js';
import { recordFollowUp } from './booking/follow-up-decision.js';
import { resolveIdentityReview } from './booking/identity-review.js';
import { rescheduleAppointment } from './booking/reschedule.js';
import {
  assertIntakeBookable,
  idempotencyRecordExists
} from './booking/intake-precheck.js';
import { reserveBooking } from './booking/reserve.js';
import { transitionAppointment } from './booking/transition.js';

export { COLLECTIONS };

/**
 * Applies a booking plan inside one Firestore transaction.
 *
 * The repository holds no rules. It reads, asks `planBooking` what to write,
 * and writes exactly that. Firestore retries a transaction whose reads changed
 * underneath it, which is what makes the slot check safe under concurrency:
 * the losing request re-reads a now-reserved slot and the planner rejects it.
 *
 * Every read happens before every write, as the transaction API requires, and
 * no external service is called from inside it (ADR-0002).
 */
export class FirestoreBookingRepository implements AppointmentRepositoryPort {
  private readonly booking: BookingContext;

  public constructor(
    private readonly db: Firestore,
    private readonly options: {
      readonly syntheticUnpublishedSlots?: true;
    } = {},
    private readonly logger: StructuredLogger = NOOP_STRUCTURED_LOGGER
  ) {
    // Legacy synthetic occupancy fixtures use deliberately arbitrary slot ids.
    // Never enable their special path for a deployed process or remote target.
    if (
      options.syntheticUnpublishedSlots === true &&
      (process.env['NODE_ENV'] !== 'test' ||
        !/^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/.test(
          process.env['FIRESTORE_EMULATOR_HOST'] ?? ''
        ))
    ) {
      throw new Error('Synthetic slot fixtures require a local test emulator.');
    }
    this.booking = { db, options, logger };
  }

  public async patientIdOf(appointmentId: string): Promise<string | undefined> {
    const record = await this.read(appointmentId);
    return record?.patientId;
  }

  public async read(
    appointmentId: string
  ): Promise<AppointmentRecord | undefined> {
    const snapshot = await this.db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    return this.recordOf(snapshot);
  }

  /** `read` inside a transaction the caller owns. */
  public async readWithin(
    transaction: Transaction,
    appointmentId: string
  ): Promise<AppointmentRecord | undefined> {
    return this.recordOf(
      await transaction.get(
        this.db.collection(COLLECTIONS.appointments).doc(appointmentId)
      )
    );
  }

  private recordOf(snapshot: DocumentSnapshot): AppointmentRecord | undefined {
    if (!snapshot.exists) return undefined;
    const parsed = parseAppointmentSnapshot(snapshot.id, snapshot.data());
    return {
      appointmentId: parsed.id,
      patientId: parsed.patientId,
      slotId: parsed.slotId,
      bookingKind: parsed.bookingKind,
      status: parsed.status,
      ...(parsed.startsAt === undefined ? {} : { startsAt: parsed.startsAt })
    };
  }

  public reserve(
    request: BookingRequest,
    intake?: PreparedPatientIntake,
    options: ReserveOptions = {}
  ): Promise<ReservationResult> {
    return reserveBooking(this.booking, request, intake, options);
  }

  public assertIntakeBookable(input: IntakeBookableInput): Promise<void> {
    return assertIntakeBookable(this.booking, input);
  }

  public idempotencyRecordExists(recordId: string): Promise<boolean> {
    return idempotencyRecordExists(this.booking, recordId);
  }

  public transition(
    request: TransitionRequest,
    within?: Transaction
  ): Promise<TransitionResult> {
    return transitionAppointment(this.booking, request, within);
  }

  public correctNoShow(
    request: NoShowCorrectionRequest
  ): Promise<TransitionResult> {
    return correctNoShow(this.booking, request);
  }

  public correctArrival(
    request: ArrivalCorrectionRequest
  ): Promise<TransitionResult> {
    return correctArrival(this.booking, request);
  }

  public deleteAppointment(
    request: DeleteAppointmentRequest,
    check: PassedSensitiveCheck
  ): Promise<DeletionResult> {
    return deleteAppointment(this.booking, request, check);
  }

  /** Restore runbook only; see `redoAppointmentDeletion`. */
  public redoAppointmentDeletion(
    command: RedoAppointmentDeletionCommand
  ): Promise<boolean> {
    return redoAppointmentDeletion(this.booking, command);
  }

  public reschedule(
    request: RescheduleRequest,
    within?: Transaction
  ): Promise<ReservationResult> {
    return rescheduleAppointment(this.booking, request, within);
  }

  public setNhiCardMissing(
    request: NhiCardMissingRequest
  ): Promise<NhiCardMissingResult> {
    return setNhiCardMissing(this.booking, request);
  }

  public updateNotes(request: NotesUpdateRequest): Promise<NotesUpdateResult> {
    return updateNotes(this.booking, request);
  }

  public assignConsultant(
    request: ConsultantAssignmentRequest
  ): Promise<ConsultantAssignmentResult> {
    return assignConsultant(this.booking, request);
  }

  public setPatientFlag(
    request: PatientFlagRequest
  ): Promise<PatientFlagResult> {
    return setPatientFlag(this.booking, request);
  }

  public resolveIdentityReview(
    request: IdentityReviewRequest
  ): Promise<IdentityReviewResult> {
    return resolveIdentityReview(this.booking, request);
  }

  public recordFollowUp(
    request: FollowUpDecisionRequest
  ): Promise<FollowUpResult> {
    return recordFollowUp(this.booking, request);
  }
}
