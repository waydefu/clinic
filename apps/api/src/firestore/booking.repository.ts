import {
  ConflictError,
  DomainReasonError,
  ServiceUnavailableError,
  withSlotReason
} from '../platform/errors/api-error.js';
import {
  assertIdempotencyContext,
  planAuditEvent,
  planIdempotencyRecord,
  DomainError,
  followUpActivePointerId,
  resolveEffectiveFollowUpState,
  parseAppointmentSnapshot,
  parsePatientBookingGuard,
  parsePublishedScheduleSnapshot,
  parseSlotSnapshot,
  planBooking,
  planDeletion,
  planFollowUpDecision,
  planFollowUpProjection,
  planNoShowCorrection,
  taipeiInstant,
  patientPhoneDigits,
  transitionResultStatus,
  planReschedule,
  planTransition,
  resolveIdempotencyReplay,
  resolvePublishedSlot,
  type AppointmentSnapshot,
  type BookingRequest,
  type DeleteAppointmentRequest,
  type ExistingFollowUpSnapshot,
  type FollowUpDecisionRequest,
  type IdempotencyContext,
  type NoShowCorrectionRequest,
  type PatientBookingGuardSnapshot,
  type PlannedPatientBookingGuardMutation,
  type RescheduleRequest,
  type SlotSnapshot,
  type TransitionRequest
} from '@beauessence/domain';
import { occupiesPhone } from '@beauessence/domain/phone-booking-guard.node';
import { IdempotencyRecordV1Schema } from '@beauessence/contracts';
import type {
  DocumentSnapshot,
  Firestore,
  Transaction
} from 'firebase-admin/firestore';
import { FieldValue } from 'firebase-admin/firestore';

import {
  FirestorePatientDirectory,
  type PreparedPatientIntake,
  assertFollowUpBookable,
  assertPatientNotArchived,
  followUpConsumedByCompletion,
  followUpSourceOwnerCompatible,
  PATIENT_COLLECTIONS,
  patientFlaggedAtOf
} from '../patients/patient-directory.js';
import { parseStoredConsultant } from '../consultants/consultant.repository-port.js';
import type {
  AppointmentRecord,
  AppointmentRepositoryPort,
  ConsultantAssignmentRequest,
  ConsultantAssignmentResult,
  DeletionResult,
  FollowUpResult,
  NotesUpdateRequest,
  NotesUpdateResult,
  PatientFlagRequest,
  PatientFlagResult,
  ReservationResult,
  ReserveOptions,
  TransitionResult
} from '../appointments/appointment.repository-port.js';
import {
  BUSINESS_DELIVERY_COLLECTIONS,
  bookingCreatedUsageEvent
} from '../business-delivery/usage-events.js';
import {
  NOOP_STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import {
  PHONE_BOOKING_GUARDS,
  planPhoneOccupancyWithin,
  planPhoneReleaseWithin
} from './phone-booking-guards.js';

export const COLLECTIONS = {
  slots: 'slots',
  appointments: 'appointments',
  patientBookingGuards: 'patient_booking_guards',
  phoneBookingGuards: PHONE_BOOKING_GUARDS,
  auditEvents: 'audit_events',
  outboxJobs: 'outbox_jobs',
  idempotencyKeys: 'idempotency_keys',
  schedules: 'schedules',
  followUps: 'follow_ups',
  followUpState: 'patient_follow_up_states',
  consultants: 'consultants',
  // Written in the reserve transaction for CP-03 (ADR-0008); listed here so
  // every suite that wipes or snapshots booking state covers it too.
  businessDeliveryUsageEvents: BUSINESS_DELIVERY_COLLECTIONS.usageEvents
} as const;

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

  public async reserve(
    request: BookingRequest,
    intake?: PreparedPatientIntake,
    options: ReserveOptions = {}
  ): Promise<ReservationResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const slotRef = this.db.collection(COLLECTIONS.slots).doc(request.slotId);
    const patientGuardRef = this.db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(request.patientId);
    const scheduleRef = this.db
      .collection(COLLECTIONS.schedules)
      .doc('current');
    const patientRef = this.db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(request.patientId);

    return this.db.runTransaction(async (transaction) => {
      // --- reads -------------------------------------------------------
      const replay = await this.reservationFromReplay(
        transaction,
        await transaction.get(idempotencyRef),
        request.idempotency,
        request.slotId
      );
      if (replay !== undefined) return replay;

      const intakePlan =
        intake === undefined
          ? undefined
          : await new FirestorePatientDirectory(this.db).planIntakeWithin(
              transaction,
              intake.intake,
              request.requestedAt,
              () => intake.patientId
            );
      if (
        intakePlan !== undefined &&
        intakePlan.patientId !== request.patientId
      ) {
        // A concurrent intake committed first. Retry the read-only preparation
        // instead of changing the actor-scoped idempotency identity mid-flight.
        throw new ServiceUnavailableError();
      }
      // The patient was resolved in an earlier transaction. Read the record
      // here so an archive that committed in between makes this booking
      // fail before anything is written (ADR-0010; archive and this
      // transaction conflict on the patient document).
      const patientDocument = await transaction.get(patientRef);
      // Only an intake plan can create a new patient in this same transaction.
      // Staff and returning-patient paths must reference an existing record.
      if (!patientDocument.exists && intakePlan === undefined) {
        throw new DomainError(
          'APPOINTMENT_NOT_FOUND',
          'The appointment does not exist.'
        );
      }
      assertPatientNotArchived(patientDocument.data());

      const patientGuardDocument = await transaction.get(patientGuardRef);
      const slotDocument = await transaction.get(slotRef);
      const scheduleDocument = await transaction.get(scheduleRef);
      const followUpStateRef = this.db
        .collection(COLLECTIONS.followUpState)
        .doc(request.patientId);
      const followUpStateDocument = await transaction.get(followUpStateRef);

      const existingSlot = slotDocument.exists
        ? parseSlotSnapshot(slotDocument.id, slotDocument.data())
        : undefined;
      const slot = this.slotForWrite(
        scheduleDocument,
        request.slotId,
        existingSlot,
        request.requestedAt
      );
      const patientBookingGuard =
        this.patientGuardSnapshotOf(patientGuardDocument);
      const followUpStateData = followUpStateDocument.data() ?? {};
      if (request.bookingKind === 'follow_up') {
        const activeId = followUpActivePointerId(followUpStateData);
        const activeAppointment =
          activeId === undefined
            ? undefined
            : (
                await transaction.get(
                  this.db.collection(COLLECTIONS.appointments).doc(activeId)
                )
              ).data();
        const effective = resolveEffectiveFollowUpState(
          followUpStateDocument.data(),
          request.patientId,
          activeAppointment
        );
        const state =
          effective.kind === 'resolved' ? effective.state : undefined;
        const sourceId = state?.sourceAppointmentId;
        const sourceOwnerCompatible =
          sourceId === undefined ||
          (await this.followUpSourceOwnerMatches(
            transaction,
            sourceId,
            request.patientId
          ));
        assertFollowUpBookable(
          sourceOwnerCompatible ? state : undefined,
          request.bookingKind
        );
      }
      if (options.consultantId !== undefined)
        await this.assertConsultantAssignable(
          transaction,
          options.consultantId
        );

      // --- decision (pure) ---------------------------------------------
      const plan = withSlotReason(
        slot,
        request.requestedAt,
        () => planBooking(request, slot, patientBookingGuard),
        request.audit.actorRole
      );
      // OR-22, on top of the per-patient limit above and for every caller (O7).
      const occupyPhone = await planPhoneOccupancyWithin(
        transaction,
        this.db,
        this.logger,
        {
          appointmentId: plan.appointment.id,
          patientId: request.patientId,
          phoneDigits:
            intake === undefined
              ? patientDocument.data()?.['phoneDigits']
              : patientPhoneDigits(intake.intake.phone),
          requestedAt: request.requestedAt
        }
      );
      // Recomputed in this callback, never copied from read-only preparation.
      // Candidate archive references remain only on the private patient record.
      const appointment = {
        ...plan.appointment,
        ...(intakePlan?.identityReviewRequired === true ||
        patientDocument.data()?.['identityReviewRequired'] === true
          ? { identityReviewRequired: true as const }
          : {}),
        ...(options.consultantId === undefined
          ? {}
          : { consultantId: options.consultantId }),
        ...(options.privacyNotice === undefined
          ? {}
          : { privacyNotice: options.privacyNotice })
      };

      // --- writes -------------------------------------------------------
      intakePlan?.apply();
      transaction.set(
        this.db.collection(COLLECTIONS.appointments).doc(plan.appointment.id),
        request.bookingKind === 'follow_up'
          ? {
              ...appointment,
              ...(typeof followUpStateData['sourceAppointmentId'] === 'string'
                ? {
                    sourceAppointmentId:
                      followUpStateData['sourceAppointmentId']
                  }
                : {}),
              ...(typeof followUpStateData['sourceFollowUpId'] === 'string'
                ? { sourceFollowUpId: followUpStateData['sourceFollowUpId'] }
                : {})
            }
          : appointment
      );
      this.writeSlotReservation(
        transaction,
        slotDocument,
        slot,
        plan.slotReservation.reservationId
      );
      if (patientGuardDocument.exists) {
        transaction.set(patientGuardRef, plan.patientBookingGuard);
      } else {
        transaction.create(patientGuardRef, plan.patientBookingGuard);
      }
      occupyPhone();
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.set(
        this.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
        plan.outboxJob
      );
      if (options.consultantId !== undefined)
        this.writeConsultantAudit(
          transaction,
          plan.appointment,
          null,
          options.consultantId,
          request
        );
      transaction.create(idempotencyRef, plan.idempotencyRecord);
      // CP-03 usage ingress (ADR-0008): committed with the booking or not at
      // all. Replays return before this point, so each booking counts once.
      const usageEvent = bookingCreatedUsageEvent({
        appointmentId: plan.appointment.id,
        occurredAt: request.requestedAt,
        actorRole: request.audit.actorRole,
        ...(options.usageClass === undefined
          ? {}
          : { usageClass: options.usageClass })
      });
      // Keyed by appointment, so set() is idempotent and cannot fail a
      // booking on a leftover record.
      transaction.set(
        this.db
          .collection(COLLECTIONS.businessDeliveryUsageEvents)
          .doc(usageEvent.eventId),
        usageEvent
      );
      if (request.bookingKind === 'follow_up') {
        const sourceId: unknown = followUpStateData['sourceAppointmentId'];
        if (typeof sourceId === 'string') {
          this.writeFollowUpProjection(
            transaction,
            sourceId,
            'follow_up_scheduled',
            request.requestedAt,
            request.audit.correlationId,
            plan.auditEvent.eventId,
            `scheduled_${request.idempotency.recordId}`
          );
        }
        transaction.set(
          followUpStateRef,
          {
            required: true,
            activeFollowUpAppointmentId: plan.appointment.id,
            updatedAt: request.requestedAt
          },
          { merge: true }
        );
      }

      return {
        appointmentId: plan.appointment.id,
        replayed: false,
        startsAt: plan.appointment.startsAt
      };
    });
  }

  /** Exact matches replay; scoped-key reuse with other content is rejected. */
  private replayOf(
    snapshot: DocumentSnapshot,
    context: IdempotencyContext
  ): ReservationResult | undefined {
    if (!snapshot.exists) return undefined;
    const record = IdempotencyRecordV1Schema.parse(snapshot.data());
    return {
      appointmentId: resolveIdempotencyReplay(record, context),
      replayed: true
    };
  }

  private async reservationFromReplay(
    transaction: Transaction,
    snapshot: DocumentSnapshot,
    context: IdempotencyContext,
    originalSlotId: string
  ): Promise<ReservationResult | undefined> {
    const replay = this.replayOf(snapshot, context);
    if (replay === undefined) return undefined;
    // The validated command fingerprint includes the original target slot.
    // Slot timestamps are immutable; the appointment's startsAt is not.
    const slot = await transaction.get(
      this.db.collection(COLLECTIONS.slots).doc(originalSlotId)
    );
    return {
      ...replay,
      ...(slot.exists
        ? { startsAt: parseSlotSnapshot(slot.id, slot.data()).startsAt }
        : {})
    };
  }

  private writeFollowUpProjection(
    transaction: Transaction,
    sourceAppointmentId: string,
    status:
      'follow_up_scheduled' | 'follow_up_required' | 'follow_up_not_required',
    requestedAt: string,
    correlationId: string,
    causationId: string,
    occurrence: string
  ): void {
    const job = planFollowUpProjection({
      sourceAppointmentId,
      status,
      requestedAt,
      correlationId,
      causationId,
      occurrence
    });
    transaction.create(
      this.db.collection(COLLECTIONS.outboxJobs).doc(job.id),
      job
    );
  }

  private snapshotOf(
    document: DocumentSnapshot
  ): AppointmentSnapshot | undefined {
    if (!document.exists) return undefined;
    return parseAppointmentSnapshot(document.id, document.data());
  }

  private patientGuardSnapshotOf(
    document: DocumentSnapshot | undefined
  ): PatientBookingGuardSnapshot | undefined {
    if (document === undefined || !document.exists) return undefined;
    return parsePatientBookingGuard(document.data());
  }

  /**
   * Every real booking write requires a verified published grid, read in the
   * same transaction as slot occupancy. Sparse rows alone cannot authorize a
   * write. Only explicitly enabled synthetic fixtures may bypass this gate.
   */
  private slotForWrite(
    scheduleDocument: DocumentSnapshot,
    slotId: string,
    existing: SlotSnapshot | undefined,
    requestedAt: string
  ): SlotSnapshot | undefined {
    const published = scheduleDocument.exists
      ? parsePublishedScheduleSnapshot(scheduleDocument.data())
      : undefined;
    if (published === undefined || published.schedule === null) {
      if (this.options.syntheticUnpublishedSlots === true) return existing;
      throw new ServiceUnavailableError();
    }
    return resolvePublishedSlot(
      published.schedule,
      slotId,
      existing,
      requestedAt
    );
  }

  private writeSlotReservation(
    transaction: Transaction,
    slotDocument: DocumentSnapshot,
    slot: SlotSnapshot | undefined,
    reservationId: string
  ): void {
    if (slotDocument.exists) {
      transaction.update(slotDocument.ref, { reservationId });
      return;
    }
    if (slot === undefined) return;
    transaction.create(slotDocument.ref, {
      schemaVersion: 1,
      kind: slot.kind,
      startsAt: slot.startsAt,
      reservationId
    });
  }

  /**
   * 釋出時段時必須確認它仍指向這筆預約。若時段已被改期或其他流程接手，
   * 貿然清掉 reservationId 會把別人的預約踢掉。
   */
  private assertSlotReadable(slotDocument: DocumentSnapshot | undefined): void {
    if (slotDocument?.exists === true)
      parseSlotSnapshot(slotDocument.id, slotDocument.data());
  }

  private releaseSlot(
    transaction: Transaction,
    slotDocument: DocumentSnapshot,
    appointmentId: string
  ): void {
    if (!slotDocument.exists) return;
    if (slotDocument.data()?.['reservationId'] !== appointmentId) return;
    transaction.update(slotDocument.ref, {
      reservationId: FieldValue.delete()
    });
  }

  /** Source ids from the effective-state resolver are canonical document ids. */
  private async followUpSourceOwnerMatches(
    transaction: Transaction,
    sourceId: string,
    patientId: string
  ): Promise<boolean> {
    const source = await transaction.get(
      this.db.collection(COLLECTIONS.appointments).doc(sourceId)
    );
    return followUpSourceOwnerCompatible(source.data(), patientId);
  }

  /**
   * Resolve a reopening projection before any transaction writes. A bad
   * source must not stop somebody from cancelling or deleting their own visit;
   * it must never cause another patient's reminder to be projected.
   */
  private async readReopenFollowUpSource(
    transaction: Transaction,
    stateDocument: DocumentSnapshot | undefined,
    appointmentDocument: DocumentSnapshot,
    appointment: AppointmentSnapshot | undefined
  ): Promise<string | undefined> {
    if (appointment === undefined) return undefined;
    const stored = stateDocument?.data();
    if (stored?.['activeFollowUpAppointmentId'] !== appointment.id)
      return undefined;
    const effective = resolveEffectiveFollowUpState(
      stored,
      appointment.patientId,
      appointmentDocument.data()
    );
    if (effective.kind !== 'resolved' || !effective.state.required)
      return undefined;
    const sourceId = effective.state.sourceAppointmentId;
    if (
      sourceId === undefined ||
      !(await this.followUpSourceOwnerMatches(
        transaction,
        sourceId,
        appointment.patientId
      ))
    )
      return undefined;
    return sourceId;
  }

  /**
   * A follow-up that ends without being attended no longer blocks the
   * patient's entitlement. Only a pointer that still names this appointment
   * is cleared, so a newer follow-up is never released by an older one.
   */
  private releaseActiveFollowUp(
    transaction: Transaction,
    followUpStateDocument: DocumentSnapshot | undefined,
    appointmentId: string,
    updatedAt: string,
    verifiedSourceId: string | undefined,
    projection: {
      correlationId: string;
      causationId: string;
      occurrence: string;
    }
  ): void {
    if (followUpStateDocument === undefined || !followUpStateDocument.exists)
      return;
    if (
      followUpStateDocument.data()?.['activeFollowUpAppointmentId'] !==
      appointmentId
    )
      return;
    transaction.update(followUpStateDocument.ref, {
      activeFollowUpAppointmentId: FieldValue.delete(),
      updatedAt
    });
    if (verifiedSourceId !== undefined) {
      this.writeFollowUpProjection(
        transaction,
        verifiedSourceId,
        'follow_up_required',
        updatedAt,
        projection.correlationId,
        projection.causationId,
        projection.occurrence
      );
    }
  }

  /**
   * Attending a follow-up uses up the round the doctor registered: clear the
   * pointer and set required=false, unless the doctor already registered a new
   * round from this very visit (it is the recorded source), which stays open.
   */
  private consumeActiveFollowUp(
    transaction: Transaction,
    followUpStateDocument: DocumentSnapshot | undefined,
    appointmentId: string,
    updatedAt: string
  ): void {
    const consumed = followUpConsumedByCompletion(
      followUpStateDocument?.data(),
      appointmentId
    );
    if (followUpStateDocument === undefined || consumed === undefined) return;
    transaction.update(followUpStateDocument.ref, {
      activeFollowUpAppointmentId: FieldValue.delete(),
      ...(consumed.closeRequired
        ? {
            required: false,
            sourceAppointmentId: appointmentId,
            sourceFollowUpId: FieldValue.delete()
          }
        : {}),
      updatedAt
    });
  }

  /**
   * A terminal transition may release only the appointment named in this
   * mutation. It must never delete or overwrite a guard that no longer lists
   * that appointment — another unfinished booking may still hold the lock.
   */
  private applyPatientGuardMutation(
    transaction: Transaction,
    guardDocument: DocumentSnapshot | undefined,
    mutation: PlannedPatientBookingGuardMutation
  ): void {
    if (guardDocument === undefined || !guardDocument.exists) return;

    const current = parsePatientBookingGuard(guardDocument.data());

    if (mutation.action === 'release') {
      if (
        !current.activeAppointmentIds.includes(mutation.activeAppointmentId)
      ) {
        return;
      }
      if (mutation.remainingGuard === undefined) {
        transaction.delete(guardDocument.ref);
        return;
      }
      transaction.set(guardDocument.ref, mutation.remainingGuard);
      return;
    }

    transaction.set(guardDocument.ref, mutation.guard);
  }

  /**
   * 取消、提出取消、到診與未到；規則由 planTransition 決定。
   *
   * `within` lets a caller commit the transition together with its own writes.
   * The transition reads and then writes, so the caller must have finished its
   * own reads and may only write afterwards.
   */
  public async transition(
    request: TransitionRequest,
    within?: Transaction
  ): Promise<TransitionResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);

    const work = async (
      transaction: Transaction
    ): Promise<TransitionResult> => {
      // --- reads -------------------------------------------------------
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          status: transitionResultStatus(request.transition)
        };
      }
      const appointmentDocument = await transaction.get(appointmentRef);
      const appointment = this.snapshotOf(appointmentDocument);
      const patientGuardDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db
                .collection(COLLECTIONS.patientBookingGuards)
                .doc(appointment.patientId)
            );

      // 時段必須在任何寫入之前讀取，即使這次轉換不會釋出它。
      const slotDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db.collection(COLLECTIONS.slots).doc(appointment.slotId)
            );
      const followUpStateDocument =
        appointment?.bookingKind === 'follow_up'
          ? await transaction.get(
              this.db
                .collection(COLLECTIONS.followUpState)
                .doc(appointment.patientId)
            )
          : undefined;

      // --- decision (pure) ---------------------------------------------
      const plan = planTransition(
        request,
        appointment,
        this.patientGuardSnapshotOf(patientGuardDocument)
      );

      const reopenSourceId =
        plan.releaseSlotId === undefined
          ? undefined
          : await this.readReopenFollowUpSource(
              transaction,
              followUpStateDocument,
              appointmentDocument,
              appointment
            );
      // A requested cancellation is still an appointment ahead.
      const releasePhone =
        plan.nextStatus === 'cancellation_requested'
          ? undefined
          : await planPhoneReleaseWithin(
              transaction,
              this.db,
              [plan.appointmentId],
              plan.updatedAt
            );

      if (plan.releaseSlotId !== undefined)
        this.assertSlotReadable(slotDocument);

      // --- writes -------------------------------------------------------
      releasePhone?.();
      transaction.update(appointmentRef, {
        status: plan.nextStatus,
        updatedAt: plan.updatedAt,
        ...(plan.completedAt === undefined
          ? {}
          : { completedAt: plan.completedAt }),
        ...(plan.nhiCardMissing === true ? { nhiCardMissing: true } : {}),
        ...(plan.patientCancelledAt === undefined
          ? {}
          : { patientCancelledAt: plan.patientCancelledAt })
      });
      if (plan.releaseSlotId !== undefined && slotDocument !== undefined) {
        this.releaseSlot(transaction, slotDocument, plan.appointmentId);
      }
      if (plan.releaseSlotId !== undefined) {
        this.releaseActiveFollowUp(
          transaction,
          followUpStateDocument,
          plan.appointmentId,
          plan.updatedAt,
          reopenSourceId,
          {
            correlationId: request.audit.correlationId,
            causationId: plan.auditEvent.eventId,
            occurrence: `reopened_${request.idempotency.recordId}`
          }
        );
      }
      if (plan.nextStatus === 'completed') {
        this.consumeActiveFollowUp(
          transaction,
          followUpStateDocument,
          plan.appointmentId,
          plan.updatedAt
        );
      }
      this.applyPatientGuardMutation(
        transaction,
        patientGuardDocument,
        plan.patientBookingGuard
      );
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.set(
        this.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
        plan.outboxJob
      );
      transaction.create(idempotencyRef, plan.idempotencyRecord);

      return {
        appointmentId: plan.appointmentId,
        replayed: false,
        status: plan.nextStatus
      };
    };
    return within === undefined ? this.db.runTransaction(work) : work(within);
  }

  /**
   * C-03: a manager restores a no-show. The no-show released the slot, the
   * patient's booking-guard entry and (for a follow-up) the active follow-up
   * pointer, so all three are taken back here, in the same transaction as the
   * status change, audit event, outbox job and idempotency record. A slot that
   * someone else holds, a full booking guard or a slot off the grid rejects the
   * whole transaction and leaves the no-show untouched.
   */
  public async correctNoShow(
    request: NoShowCorrectionRequest
  ): Promise<TransitionResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);
    const scheduleRef = this.db
      .collection(COLLECTIONS.schedules)
      .doc('current');

    return this.db.runTransaction(async (transaction) => {
      // --- reads -------------------------------------------------------
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          status: request.restoreTo
        };
      }
      const appointmentDocument = await transaction.get(appointmentRef);
      const appointment = this.snapshotOf(appointmentDocument);
      const slotRef =
        appointment === undefined
          ? undefined
          : this.db.collection(COLLECTIONS.slots).doc(appointment.slotId);
      const slotDocument =
        slotRef === undefined ? undefined : await transaction.get(slotRef);
      const scheduleDocument = await transaction.get(scheduleRef);
      const patientGuardRef =
        appointment === undefined
          ? undefined
          : this.db
              .collection(COLLECTIONS.patientBookingGuards)
              .doc(appointment.patientId);
      const patientGuardDocument =
        patientGuardRef === undefined
          ? undefined
          : await transaction.get(patientGuardRef);
      const patientDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db
                .collection(PATIENT_COLLECTIONS.patients)
                .doc(appointment.patientId)
            );
      const followUpStateRef =
        appointment?.bookingKind === 'follow_up'
          ? this.db
              .collection(COLLECTIONS.followUpState)
              .doc(appointment.patientId)
          : undefined;
      const followUpStateDocument =
        followUpStateRef === undefined
          ? undefined
          : await transaction.get(followUpStateRef);
      const followUpStateData = followUpStateDocument?.data() ?? {};
      let followUpSourceId: string | undefined;
      let followUpState: ReturnType<
        typeof resolveEffectiveFollowUpState
      > extends infer R
        ? R extends { kind: 'resolved'; state: infer S }
          ? S | undefined
          : never
        : never;
      if (appointment !== undefined && followUpStateDocument !== undefined) {
        const activeId = followUpActivePointerId(followUpStateData);
        const activeAppointment =
          activeId === undefined
            ? undefined
            : (
                await transaction.get(
                  this.db.collection(COLLECTIONS.appointments).doc(activeId)
                )
              ).data();
        const effective = resolveEffectiveFollowUpState(
          followUpStateDocument.data(),
          appointment.patientId,
          activeAppointment
        );
        const state =
          effective.kind === 'resolved' ? effective.state : undefined;
        const sourceId = state?.sourceAppointmentId;
        const sourceOwnerCompatible =
          sourceId === undefined ||
          (await this.followUpSourceOwnerMatches(
            transaction,
            sourceId,
            appointment.patientId
          ));
        followUpState = sourceOwnerCompatible ? state : undefined;
        if (sourceOwnerCompatible) followUpSourceId = sourceId;
      }

      let slot: SlotSnapshot | undefined;
      let offGrid = false;
      if (appointment !== undefined && slotDocument !== undefined) {
        try {
          slot = this.slotForWrite(
            scheduleDocument,
            appointment.slotId,
            slotDocument.exists
              ? parseSlotSnapshot(slotDocument.id, slotDocument.data())
              : undefined,
            request.requestedAt
          );
        } catch (error) {
          // Judged after the planner so a wrong day or status is reported first.
          if (
            !(error instanceof DomainError) ||
            error.code !== 'SLOT_UNAVAILABLE'
          ) {
            throw error;
          }
          offGrid = true;
        }
      }

      // --- decision (pure) ---------------------------------------------
      let plan: ReturnType<typeof planNoShowCorrection>;
      try {
        plan = planNoShowCorrection(
          request,
          appointment,
          slot,
          this.patientGuardSnapshotOf(patientGuardDocument)
        );
      } catch (error) {
        // Off the published grid is a different answer from "taken".
        if (
          offGrid &&
          error instanceof DomainError &&
          error.code === 'SLOT_UNAVAILABLE'
        ) {
          throw new DomainReasonError(
            error.code,
            error.message,
            'SLOT_NOT_ON_GRID'
          );
        }
        throw error;
      }
      // After the planner so a wrong status or day is reported before entitlement.
      if (followUpStateRef !== undefined) {
        assertFollowUpBookable(followUpState, 'follow_up');
      }
      assertPatientNotArchived(patientDocument?.data());
      const occupyPhone =
        appointment !== undefined &&
        occupiesPhone(
          {
            status: plan.nextStatus,
            startsAt: appointment.startsAt ?? ''
          },
          request.requestedAt
        )
          ? await planPhoneOccupancyWithin(transaction, this.db, this.logger, {
              appointmentId: appointment.id,
              patientId: appointment.patientId,
              phoneDigits: patientDocument?.data()?.['phoneDigits'],
              requestedAt: request.requestedAt
            })
          : undefined;

      // --- writes -------------------------------------------------------
      occupyPhone?.();
      if (slotDocument !== undefined) {
        this.writeSlotReservation(
          transaction,
          slotDocument,
          slot,
          plan.appointmentId
        );
      }
      transaction.update(appointmentRef, {
        status: plan.nextStatus,
        updatedAt: plan.updatedAt
      });
      if (
        patientGuardRef !== undefined &&
        plan.patientBookingGuard.action === 'retain'
      ) {
        // The no-show may have deleted the guard document with its last entry.
        if (patientGuardDocument?.exists === true) {
          transaction.set(patientGuardRef, plan.patientBookingGuard.guard);
        } else {
          transaction.create(patientGuardRef, plan.patientBookingGuard.guard);
        }
      }
      if (followUpStateRef !== undefined) {
        transaction.set(
          followUpStateRef,
          {
            required: true,
            activeFollowUpAppointmentId: plan.appointmentId,
            updatedAt: plan.updatedAt
          },
          { merge: true }
        );
        if (followUpSourceId !== undefined) {
          this.writeFollowUpProjection(
            transaction,
            followUpSourceId,
            'follow_up_scheduled',
            plan.updatedAt,
            request.audit.correlationId,
            plan.auditEvent.eventId,
            `corrected_${request.idempotency.recordId}`
          );
        }
      }
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.set(
        this.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
        plan.outboxJob
      );
      transaction.create(idempotencyRef, plan.idempotencyRecord);

      return {
        appointmentId: plan.appointmentId,
        replayed: false,
        status: plan.nextStatus
      };
    });
  }

  /**
   * Administrator record hygiene. The appointment row is removed in the same
   * transaction as the surviving audit event, slot release, and Calendar
   * cancel outbox. Delegated front-desk codes stay off this path.
   */
  public async deleteAppointment(
    request: DeleteAppointmentRequest
  ): Promise<DeletionResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);

    return this.db.runTransaction(async (transaction) => {
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          auditEventId: `audit_${replay.appointmentId}_deleted_${request.idempotency.recordId}`
        };
      }

      const appointmentDocument = await transaction.get(appointmentRef);
      const appointment = this.snapshotOf(appointmentDocument);
      const patientGuardDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db
                .collection(COLLECTIONS.patientBookingGuards)
                .doc(appointment.patientId)
            );
      const slotDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db.collection(COLLECTIONS.slots).doc(appointment.slotId)
            );
      const followUpStateDocument =
        appointment?.bookingKind === 'follow_up'
          ? await transaction.get(
              this.db
                .collection(COLLECTIONS.followUpState)
                .doc(appointment.patientId)
            )
          : undefined;

      const plan = planDeletion(
        request,
        appointment,
        this.patientGuardSnapshotOf(patientGuardDocument)
      );

      const reopenSourceId = await this.readReopenFollowUpSource(
        transaction,
        followUpStateDocument,
        appointmentDocument,
        appointment
      );
      const releasePhone = await planPhoneReleaseWithin(
        transaction,
        this.db,
        [plan.appointmentId],
        request.requestedAt
      );

      if (plan.releaseSlotId !== undefined)
        this.assertSlotReadable(slotDocument);

      releasePhone();
      transaction.delete(appointmentRef);
      if (plan.releaseSlotId !== undefined && slotDocument !== undefined) {
        this.releaseSlot(transaction, slotDocument, plan.appointmentId);
      }
      this.releaseActiveFollowUp(
        transaction,
        followUpStateDocument,
        plan.appointmentId,
        request.requestedAt,
        reopenSourceId,
        {
          correlationId: request.audit.correlationId,
          causationId: plan.auditEvent.eventId,
          occurrence: `reopened_${request.idempotency.recordId}`
        }
      );
      this.applyPatientGuardMutation(
        transaction,
        patientGuardDocument,
        plan.patientBookingGuard
      );
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.set(
        this.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
        plan.outboxJob
      );
      transaction.create(idempotencyRef, plan.idempotencyRecord);

      return {
        appointmentId: plan.appointmentId,
        replayed: false,
        auditEventId: plan.auditEvent.eventId
      };
    });
  }

  /**
   * 改期：同一筆交易內先占用新時段，再釋出原時段。
   *
   * `within` lets a caller commit the reschedule together with its own
   * writes. The reschedule reads and then writes, so the caller must have
   * finished its own reads and may only write afterwards.
   */
  public async reschedule(
    request: RescheduleRequest,
    within?: Transaction
  ): Promise<ReservationResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);
    const targetRef = this.db
      .collection(COLLECTIONS.slots)
      .doc(request.targetSlotId);
    const scheduleRef = this.db
      .collection(COLLECTIONS.schedules)
      .doc('current');

    const work = async (
      transaction: Transaction
    ): Promise<ReservationResult> => {
      // --- reads -------------------------------------------------------
      const replay = await this.reservationFromReplay(
        transaction,
        await transaction.get(idempotencyRef),
        request.idempotency,
        request.targetSlotId
      );
      if (replay !== undefined) return replay;

      const appointmentDocument = await transaction.get(appointmentRef);
      const appointment = this.snapshotOf(appointmentDocument);
      const targetDocument = await transaction.get(targetRef);
      const scheduleDocument = await transaction.get(scheduleRef);
      const previousDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db.collection(COLLECTIONS.slots).doc(appointment.slotId)
            );
      const patientGuardDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db
                .collection(COLLECTIONS.patientBookingGuards)
                .doc(appointment.patientId)
            );
      // An archive only refuses while a future confirmed or arrived appointment
      // exists, so a past-dated confirmed one can stay on an archived patient.
      // Read the patient here so moving it cannot hand an archived patient a
      // future appointment (ADR-0010 item 7).
      const patientDocument =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db
                .collection(PATIENT_COLLECTIONS.patients)
                .doc(appointment.patientId)
            );

      const existingTarget = targetDocument.exists
        ? parseSlotSnapshot(targetDocument.id, targetDocument.data())
        : undefined;
      const targetSlot = this.slotForWrite(
        scheduleDocument,
        request.targetSlotId,
        existingTarget,
        request.requestedAt
      );

      // --- decision (pure) ---------------------------------------------
      const plan = withSlotReason(
        targetSlot,
        request.requestedAt,
        () =>
          planReschedule(
            request,
            appointment,
            targetSlot,
            this.patientGuardSnapshotOf(patientGuardDocument)
          ),
        request.audit.actorRole
      );
      // After the plan, so an ownership mismatch is still the same
      // `APPOINTMENT_NOT_FOUND` as a missing row and never reveals an archive.
      // Existing legacy orphan rows keep their previous behavior here. New
      // orphan reservations are refused by reserve().
      assertPatientNotArchived(patientDocument?.data());
      this.assertSlotReadable(previousDocument);
      // Moving an appointment that already takes the phone changes no count.
      // A past one stopped counting (O8), so it must take the phone again.
      const occupyPhone =
        appointment === undefined ||
        occupiesPhone(
          {
            status: appointment.status,
            startsAt: appointment.startsAt ?? ''
          },
          request.requestedAt
        )
          ? undefined
          : await planPhoneOccupancyWithin(transaction, this.db, this.logger, {
              appointmentId: appointment.id,
              patientId: appointment.patientId,
              phoneDigits: patientDocument?.data()?.['phoneDigits'],
              requestedAt: request.requestedAt
            });

      // --- writes -------------------------------------------------------
      occupyPhone?.();
      // Reserve the new slot before releasing the old one. If the new slot
      // cannot be taken, the transaction aborts and the original booking is
      // unchanged. Releasing first would drop the old slot on a failed reserve.
      this.writeSlotReservation(
        transaction,
        targetDocument,
        targetSlot,
        plan.appointmentId
      );
      if (previousDocument !== undefined) {
        this.releaseSlot(transaction, previousDocument, plan.appointmentId);
      }
      transaction.update(appointmentRef, {
        slotId: plan.reserveSlotId,
        startsAt: plan.startsAt,
        status: plan.nextStatus,
        updatedAt: plan.updatedAt
      });
      this.applyPatientGuardMutation(
        transaction,
        patientGuardDocument,
        plan.patientBookingGuard
      );
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.set(
        this.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
        plan.outboxJob
      );
      transaction.create(idempotencyRef, plan.idempotencyRecord);

      return {
        appointmentId: plan.appointmentId,
        replayed: false,
        startsAt: plan.startsAt
      };
    };
    return within === undefined ? this.db.runTransaction(work) : work(within);
  }

  /**
   * Counter operational note (STAFF-NOTE-2026-11-28). Replaces the tags and
   * text in one transaction with its audit event and idempotency record. The
   * audit event carries status and slot only, never the note. No outbox job:
   * the note is not projected to Calendar.
   */
  public async updateNotes(
    request: NotesUpdateRequest
  ): Promise<NotesUpdateResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);

    return this.db.runTransaction(async (transaction) => {
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          noteTags: [...request.noteTags],
          noteText: request.noteText
        };
      }
      const document = await transaction.get(appointmentRef);
      const appointment = this.snapshotOf(document);
      if (appointment === undefined) {
        throw new DomainError(
          'APPOINTMENT_NOT_FOUND',
          'The appointment does not exist.'
        );
      }
      // A cancelled or no-show appointment is a settled fact: no more notes.
      if (
        appointment.status === 'cancelled' ||
        appointment.status === 'no_show'
      ) {
        throw new DomainError(
          'TRANSITION_NOT_ALLOWED',
          'The appointment can no longer take a note.'
        );
      }
      const state = {
        status: appointment.status,
        slotId: appointment.slotId
      };
      const auditEvent = planAuditEvent({
        eventId: `audit_${appointment.id}_notes_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: 'appointment_notes_updated',
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: state,
        after: state,
        context: request.audit
      });

      transaction.update(appointmentRef, {
        noteTags: [...request.noteTags],
        noteText: request.noteText,
        updatedAt: request.requestedAt
      });
      transaction.create(
        this.db.collection(COLLECTIONS.auditEvents).doc(auditEvent.eventId),
        auditEvent
      );
      transaction.create(
        idempotencyRef,
        planIdempotencyRecord(
          request.idempotency,
          appointment.id,
          request.requestedAt
        )
      );
      return {
        appointmentId: appointment.id,
        replayed: false,
        noteTags: [...request.noteTags],
        noteText: request.noteText
      };
    });
  }

  /**
   * The consultant assigned before the visit (DEMO-FOLLOWUP-2026-12-15): set,
   * changed or cleared only while the appointment is `confirmed`. The roster is
   * read in the same transaction, so a consultant made inactive meanwhile is
   * refused. Only the roster id is stored. No outbox job: the consultant is not
   * projected to Calendar.
   */
  public async assignConsultant(
    request: ConsultantAssignmentRequest
  ): Promise<ConsultantAssignmentResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);

    return this.db.runTransaction(async (transaction) => {
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          consultantId: request.consultantId
        };
      }
      const document = await transaction.get(appointmentRef);
      const appointment = this.snapshotOf(document);
      if (appointment === undefined) {
        throw new DomainError(
          'APPOINTMENT_NOT_FOUND',
          'The appointment does not exist.'
        );
      }
      if (appointment.status !== 'confirmed') {
        throw new DomainError(
          'TRANSITION_NOT_ALLOWED',
          'A consultant is assigned only before the visit.'
        );
      }
      if (request.consultantId !== null)
        await this.assertConsultantAssignable(
          transaction,
          request.consultantId
        );
      const previous: unknown = document.data()?.['consultantId'];

      transaction.update(appointmentRef, {
        consultantId: request.consultantId ?? FieldValue.delete(),
        updatedAt: request.requestedAt
      });
      this.writeConsultantAudit(
        transaction,
        appointment,
        typeof previous === 'string' ? previous : null,
        request.consultantId,
        request
      );
      transaction.create(
        idempotencyRef,
        planIdempotencyRecord(
          request.idempotency,
          appointment.id,
          request.requestedAt
        )
      );
      return {
        appointmentId: appointment.id,
        replayed: false,
        consultantId: request.consultantId
      };
    });
  }

  private async assertConsultantAssignable(
    transaction: Transaction,
    consultantId: string
  ): Promise<void> {
    const document = await transaction.get(
      this.db.collection(COLLECTIONS.consultants).doc(consultantId)
    );
    if (parseStoredConsultant(document.id, document.data())?.active !== true)
      throw new ConflictError(undefined, 'CONSULTANT_UNAVAILABLE');
  }

  private writeConsultantAudit(
    transaction: Transaction,
    appointment: Pick<AppointmentSnapshot, 'id' | 'status' | 'slotId'>,
    before: string | null,
    after: string | null,
    request: Pick<BookingRequest, 'audit' | 'requestedAt' | 'idempotency'>
  ): void {
    const state = { status: appointment.status, slotId: appointment.slotId };
    const event = planAuditEvent({
      eventId: `audit_${appointment.id}_consultant_${request.idempotency.recordId}`,
      occurredAt: request.requestedAt,
      action: 'appointment_consultant_assigned',
      resourceType: 'appointment',
      resourceId: appointment.id,
      before: { ...state, consultantId: before },
      after: { ...state, consultantId: after },
      context: request.audit
    });
    transaction.create(
      this.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
      event
    );
  }

  /**
   * Marks the person behind an appointment, or clears the mark
   * (DEMO-REQUESTS-2026-12-14), whatever the appointment status. The mark lives
   * on the patient record, so later bookings show it too; setting it again
   * keeps the first time. No outbox job: it is never projected to Calendar.
   */
  public async setPatientFlag(
    request: PatientFlagRequest
  ): Promise<PatientFlagResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);

    return this.db.runTransaction(async (transaction) => {
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          flagged: request.flagged
        };
      }
      const appointment = this.snapshotOf(
        await transaction.get(
          this.db
            .collection(COLLECTIONS.appointments)
            .doc(request.appointmentId)
        )
      );
      const patient =
        appointment === undefined
          ? undefined
          : await transaction.get(
              this.db
                .collection(PATIENT_COLLECTIONS.patients)
                .doc(appointment.patientId)
            );
      if (appointment === undefined || patient?.exists !== true) {
        throw new DomainError(
          'APPOINTMENT_NOT_FOUND',
          'The appointment does not exist.'
        );
      }
      assertPatientNotArchived(patient.data());
      const flaggedAt = patientFlaggedAtOf(patient.data());
      const state = { status: appointment.status, slotId: appointment.slotId };
      const event = planAuditEvent({
        eventId: `audit_${appointment.id}_patient_flag_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: request.flagged ? 'patient_flag_set' : 'patient_flag_cleared',
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: { ...state, patientFlagged: flaggedAt !== undefined },
        after: { ...state, patientFlagged: request.flagged },
        context: request.audit
      });

      transaction.update(patient.ref, {
        patientFlaggedAt: request.flagged
          ? (flaggedAt ?? request.requestedAt)
          : FieldValue.delete(),
        updatedAt: request.requestedAt
      });
      transaction.create(
        this.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
        event
      );
      transaction.create(
        idempotencyRef,
        planIdempotencyRecord(
          request.idempotency,
          appointment.id,
          request.requestedAt
        )
      );
      return {
        appointmentId: appointment.id,
        replayed: false,
        flagged: request.flagged
      };
    });
  }

  public async recordFollowUp(
    request: FollowUpDecisionRequest
  ): Promise<FollowUpResult> {
    assertIdempotencyContext(request.idempotency, request.audit.actorId);
    const idempotencyRef = this.db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId);
    const appointmentRef = this.db
      .collection(COLLECTIONS.appointments)
      .doc(request.appointmentId);
    const followUpRef = this.db
      .collection(COLLECTIONS.followUps)
      .doc(request.appointmentId);
    const scheduleRef = this.db
      .collection(COLLECTIONS.schedules)
      .doc('current');

    return this.db.runTransaction(async (transaction) => {
      const replay = this.replayOf(
        await transaction.get(idempotencyRef),
        request.idempotency
      );
      if (replay !== undefined) {
        // The validated fingerprint binds decision and target. Replaying never
        // reads a decision that may since have been edited or removed.
        return {
          appointmentId: replay.appointmentId,
          replayed: true,
          decision: request.decision,
          dueAt:
            request.dueDate === undefined || request.dueTime === undefined
              ? null
              : taipeiInstant(request.dueDate, request.dueTime)
        };
      }
      const appointmentDocument = await transaction.get(appointmentRef);
      const followUpDocument = await transaction.get(followUpRef);
      const appointment = this.snapshotOf(appointmentDocument);
      const state =
        appointment === undefined
          ? undefined
          : (
              await transaction.get(
                this.db
                  .collection(COLLECTIONS.followUpState)
                  .doc(appointment.patientId)
              )
            ).data();
      const activeId = followUpActivePointerId(state);
      const activeAppointment =
        activeId === undefined
          ? undefined
          : (
              await transaction.get(
                this.db.collection(COLLECTIONS.appointments).doc(activeId)
              )
            ).data();
      const effective =
        appointment === undefined
          ? undefined
          : resolveEffectiveFollowUpState(
              state,
              appointment.patientId,
              activeAppointment
            );
      if (effective?.kind === 'invalid') {
        throw new DomainError(
          'FOLLOW_UP_NOT_DECIDABLE',
          'The current follow-up state is unreadable.'
        );
      }
      const effectiveState =
        effective?.kind === 'resolved' ? effective.state : undefined;
      const currentSourceId = effectiveState?.sourceAppointmentId;
      if (appointment !== undefined) {
        if (
          typeof currentSourceId === 'string' &&
          currentSourceId !== appointment.id
        ) {
          const current = this.snapshotOf(
            await transaction.get(
              this.db.collection(COLLECTIONS.appointments).doc(currentSourceId)
            )
          );
          const otherActive =
            effectiveState?.activeFollowUpAppointmentId !== undefined &&
            effectiveState.activeFollowUpAppointmentId !== appointment.id;
          // A different source may advance the entitlement only from a later
          // completed visit, never by revising a historical round. A live
          // scheduled appointment from another round cannot be displaced.
          // A deleted source row is not a later round (as in
          // followUpSourceOwnerCompatible): refusing it locked the patient
          // out of every new decision. Deliberate trade-off: with no row to
          // date, any visit of this patient (even an older round) may decide
          // and becomes the new source.
          if (
            otherActive ||
            appointment.startsAt === undefined ||
            (current !== undefined &&
              (current.patientId !== appointment.patientId ||
                current.startsAt === undefined ||
                Date.parse(appointment.startsAt) <=
                  Date.parse(current.startsAt)))
          ) {
            throw new DomainError(
              'FOLLOW_UP_NOT_DECIDABLE',
              'The visit is not the current follow-up source.'
            );
          }
        }
      }

      const scheduleDocument = await transaction.get(scheduleRef);
      const published = scheduleDocument.exists
        ? parsePublishedScheduleSnapshot(scheduleDocument.data())
        : undefined;
      const hasTarget =
        request.dueDate !== undefined || request.dueTime !== undefined;
      if (
        hasTarget &&
        (published === undefined || published.schedule === null)
      ) {
        throw new DomainError(
          'INVALID_VALUE',
          'A published schedule is required to record a follow-up target.'
        );
      }

      const plan = planFollowUpDecision(
        request,
        appointment === undefined
          ? undefined
          : {
              id: appointment.id,
              patientId: appointment.patientId,
              status: appointment.status
            },
        published?.schedule ?? undefined,
        this.followUpSnapshotOf(followUpDocument)
      );

      if (
        typeof currentSourceId === 'string' &&
        currentSourceId !== plan.appointmentId
      ) {
        // The previous reminder may already have been projected. Cancel that
        // stable event as part of advancing the authoritative source.
        this.writeFollowUpProjection(
          transaction,
          currentSourceId,
          'follow_up_not_required',
          request.requestedAt,
          request.audit.correlationId,
          plan.auditEvent.eventId,
          `superseded_${request.idempotency.recordId}`
        );
      }
      transaction.set(followUpRef, {
        schemaVersion: 1,
        appointmentId: plan.appointmentId,
        patientId: plan.patientId,
        decision: plan.decision,
        dueAt: plan.dueAt,
        decidedAt: plan.decidedAt
      });
      if (appointment !== undefined) {
        // 員工清單從預約本身讀回診狀態，不必再查一次 follow_ups。
        transaction.update(appointmentRef, {
          followUpDecision: plan.decision,
          followUpDueAt: plan.dueAt,
          followUpByRole: request.audit.actorRole
        });
        transaction.set(
          this.db
            .collection(COLLECTIONS.followUpState)
            .doc(appointment.patientId),
          {
            required: plan.decision === 'required',
            sourceAppointmentId: appointment.id,
            sourceFollowUpId: plan.appointmentId,
            updatedAt: request.requestedAt,
            // Changing an instruction is not a cancellation of any booked visit.
            // Its pointer is released by the real appointment lifecycle instead.
            ...(typeof currentSourceId === 'string' &&
            currentSourceId !== appointment.id
              ? { activeFollowUpAppointmentId: FieldValue.delete() }
              : {})
          },
          { merge: true }
        );
      }
      transaction.create(
        this.db
          .collection(COLLECTIONS.auditEvents)
          .doc(plan.auditEvent.eventId),
        plan.auditEvent
      );
      transaction.set(
        this.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
        plan.outboxJob
      );
      transaction.create(idempotencyRef, plan.idempotencyRecord);

      return {
        appointmentId: plan.appointmentId,
        replayed: false,
        decision: plan.decision,
        dueAt: plan.dueAt
      };
    });
  }

  private followUpSnapshotOf(
    document: DocumentSnapshot
  ): ExistingFollowUpSnapshot | undefined {
    if (!document.exists) return undefined;
    const data: unknown = document.data();
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new DomainError(
        'INVALID_VALUE',
        'The follow-up decision is unreadable.'
      );
    }
    const record = data as Record<string, unknown>;
    const decision = record['decision'];
    if (decision !== 'required' && decision !== 'not_required') {
      throw new DomainError(
        'INVALID_VALUE',
        'The follow-up decision is unreadable.'
      );
    }
    const dueAt = record['dueAt'];
    if (dueAt === undefined || dueAt === null) {
      return { decision, dueAt: null };
    }
    if (typeof dueAt !== 'string' || dueAt.length === 0) {
      throw new DomainError(
        'INVALID_VALUE',
        'The follow-up decision is unreadable.'
      );
    }
    return { decision, dueAt };
  }
}
