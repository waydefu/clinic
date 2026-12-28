import {
  ServiceUnavailableError,
  withSlotReason
} from '../../platform/errors/api-error.js';
import {
  assertIdempotencyContext,
  DomainError,
  followUpActivePointerId,
  resolveEffectiveFollowUpState,
  parseSlotSnapshot,
  planBooking,
  patientPhoneDigits,
  type BookingRequest
} from '@beauessence/domain';
import {
  FirestorePatientDirectory,
  assertFollowUpBookable,
  assertPatientNotArchived,
  PATIENT_COLLECTIONS,
  preLaunchFollowUpGranted,
  type PreparedPatientIntake
} from '../../patients/patient-directory.js';
import type {
  ReservationResult,
  ReserveOptions
} from '../../appointments/appointment.repository-port.js';
import { bookingCreatedUsageEvent } from '../../business-delivery/usage-events.js';
import { planPhoneOccupancyWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import { readTakeover, writeTakeover } from './calendar-takeover.js';
import type { BookingContext } from './booking-context.js';
import {
  reservationFromReplay,
  writeFollowUpProjection,
  patientGuardSnapshotOf,
  slotForWrite,
  writeSlotReservation,
  followUpSourceOwnerMatches,
  assertConsultantAssignable,
  writeConsultantAudit
} from './booking-writes.js';

export async function reserveBooking(
  booking: BookingContext,
  request: BookingRequest,
  intake?: PreparedPatientIntake,
  options: ReserveOptions = {}
): Promise<ReservationResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const slotRef = booking.db.collection(COLLECTIONS.slots).doc(request.slotId);
  const patientGuardRef = booking.db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc(request.patientId);
  const scheduleRef = booking.db
    .collection(COLLECTIONS.schedules)
    .doc('current');
  const patientRef = booking.db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc(request.patientId);

  return booking.db.runTransaction(async (transaction) => {
    // --- reads -------------------------------------------------------
    const replay = await reservationFromReplay(
      booking,
      transaction,
      await transaction.get(idempotencyRef),
      request.idempotency,
      request.slotId
    );
    if (replay !== undefined) return replay;

    const intakePlan =
      intake === undefined
        ? undefined
        : await new FirestorePatientDirectory(booking.db).planIntakeWithin(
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
    const followUpStateRef = booking.db
      .collection(COLLECTIONS.followUpState)
      .doc(request.patientId);
    const followUpStateDocument = await transaction.get(followUpStateRef);

    const existingSlot = slotDocument.exists
      ? parseSlotSnapshot(slotDocument.id, slotDocument.data())
      : undefined;
    const slot = slotForWrite(
      booking,
      scheduleDocument,
      request.slotId,
      existingSlot
    );
    const patientBookingGuard = patientGuardSnapshotOf(patientGuardDocument);
    const followUpStateData = followUpStateDocument.data() ?? {};
    // True only when staff registered a patient from before the system and the
    // patient has no recorded round: this booking then stands in for the
    // entitlement. That also means there is no source appointment to copy.
    let preLaunchGrant = false;
    if (request.bookingKind === 'follow_up') {
      const activeId = followUpActivePointerId(followUpStateData);
      const activeAppointment =
        activeId === undefined
          ? undefined
          : (
              await transaction.get(
                booking.db.collection(COLLECTIONS.appointments).doc(activeId)
              )
            ).data();
      const effective = resolveEffectiveFollowUpState(
        followUpStateDocument.data(),
        request.patientId,
        activeAppointment
      );
      const state = effective.kind === 'resolved' ? effective.state : undefined;
      const sourceId = state?.sourceAppointmentId;
      const sourceOwnerCompatible =
        sourceId === undefined ||
        (await followUpSourceOwnerMatches(
          booking,
          transaction,
          sourceId,
          request.patientId
        ));
      preLaunchGrant =
        effective.kind !== 'invalid' &&
        preLaunchFollowUpGranted(options.preLaunchPatient === true, state) &&
        // Someone already seen here is not "no record in the system": the
        // doctor's decision on that visit is what allows a follow-up.
        !(
          await transaction.get(
            booking.db
              .collection(COLLECTIONS.appointments)
              .where('patientId', '==', request.patientId)
          )
        ).docs.some((document) =>
          ['arrived', 'completed'].includes(document.data()['status'] as string)
        );
      assertFollowUpBookable(
        sourceOwnerCompatible ? state : undefined,
        request.bookingKind,
        preLaunchGrant
      );
    }
    if (options.consultantId !== undefined)
      await assertConsultantAssignable(
        booking,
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
      booking.db,
      booking.logger,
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
      ...(options.staffNote === undefined
        ? {}
        : {
            noteTags: [...options.staffNote.noteTags],
            noteText: options.staffNote.noteText
          }),
      ...(options.privacyNotice === undefined
        ? {}
        : { privacyNotice: options.privacyNotice })
    };

    // A hand-made Calendar event this booking takes over (still a read: every
    // refusal here throws before the first write below).
    const takeover =
      options.calendarCandidateId === undefined
        ? undefined
        : await readTakeover(
            booking,
            transaction,
            options.calendarCandidateId,
            plan.appointment.startsAt,
            request.requestedAt
          );

    // --- writes -------------------------------------------------------
    intakePlan?.apply();
    transaction.set(
      booking.db.collection(COLLECTIONS.appointments).doc(plan.appointment.id),
      request.bookingKind === 'follow_up'
        ? {
            ...appointment,
            ...(typeof followUpStateData['sourceAppointmentId'] === 'string'
              ? {
                  sourceAppointmentId: followUpStateData['sourceAppointmentId']
                }
              : {}),
            ...(typeof followUpStateData['sourceFollowUpId'] === 'string'
              ? { sourceFollowUpId: followUpStateData['sourceFollowUpId'] }
              : {})
          }
        : appointment
    );
    writeSlotReservation(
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
      booking.db
        .collection(COLLECTIONS.auditEvents)
        .doc(plan.auditEvent.eventId),
      plan.auditEvent
    );
    transaction.set(
      booking.db.collection(COLLECTIONS.outboxJobs).doc(plan.outboxJob.id),
      plan.outboxJob
    );
    if (options.consultantId !== undefined)
      writeConsultantAudit(
        booking,
        transaction,
        plan.appointment,
        null,
        options.consultantId,
        request
      );
    if (takeover !== undefined)
      writeTakeover(booking, transaction, takeover, {
        appointmentId: plan.appointment.id,
        actorId: request.audit.actorId,
        actorRole: request.audit.actorRole,
        occurredAt: request.requestedAt
      });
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
      booking.db
        .collection(COLLECTIONS.businessDeliveryUsageEvents)
        .doc(usageEvent.eventId),
      usageEvent
    );
    if (request.bookingKind === 'follow_up') {
      const sourceId: unknown = followUpStateData['sourceAppointmentId'];
      if (typeof sourceId === 'string') {
        writeFollowUpProjection(
          booking,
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
          // Where the entitlement came from. There is no source visit, so the
          // contact list names this booking if the patient never makes it. A
          // later booking of the same round takes that place.
          ...(preLaunchGrant || followUpStateData['origin'] === 'pre_launch'
            ? {
                origin: 'pre_launch',
                originAppointmentId: plan.appointment.id
              }
            : {}),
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
