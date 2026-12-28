import {
  assertIdempotencyContext,
  planAuditEvent,
  planIdempotencyRecord,
  DomainError
} from '@beauessence/domain';
import { FieldValue } from 'firebase-admin/firestore';
import {
  assertPatientNotArchived,
  noteFieldsOf,
  PATIENT_COLLECTIONS,
  patientFlaggedAtOf
} from '../../patients/patient-directory.js';
import type {
  ConsultantAssignmentRequest,
  ConsultantAssignmentResult,
  NhiCardMissingRequest,
  NhiCardMissingResult,
  NotesUpdateRequest,
  NotesUpdateResult,
  PatientFlagRequest,
  PatientFlagResult
} from '../../appointments/appointment.repository-port.js';
import { ConflictError } from '../../platform/errors/api-error.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import {
  replayOf,
  snapshotOf,
  assertBookingNotArchived,
  assertConsultantAssignable,
  writeConsultantAudit
} from './booking-writes.js';

/** Same tags in any order and the same words are the same note. */
const noteKey = (note: {
  readonly noteTags?: readonly string[];
  readonly noteText?: string;
}): string =>
  JSON.stringify([[...(note.noteTags ?? [])].sort(), note.noteText ?? '']);

/**
 * Counter operational note (STAFF-NOTE-2026-11-28). Replaces the tags and
 * text in one transaction with its audit event and idempotency record. The
 * audit event carries status and slot only, never the note. No outbox job:
 * the note is not projected to Calendar.
 *
 * A save made from an outdated note is refused. The note itself is the
 * version: `updatedAt` also moves on an arrival, a reschedule or an assigned
 * consultant, which must not refuse a note. A save whose words are already
 * stored passes, so a retry after a lost answer is not refused by itself.
 */
export async function updateNotes(
  booking: BookingContext,
  request: NotesUpdateRequest
): Promise<NotesUpdateResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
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
    const appointment = snapshotOf(document);
    if (appointment === undefined) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    await assertBookingNotArchived(
      booking,
      transaction,
      document,
      appointment.patientId
    );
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
    if (request.seenNotes !== undefined) {
      // Read the way the staff list reads it, which is what the writer saw.
      const stored = noteKey(noteFieldsOf(document.data()));
      if (stored !== noteKey(request.seenNotes) && stored !== noteKey(request))
        throw new ConflictError(undefined, 'APPOINTMENT_NOTES_CHANGED');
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
      booking.db.collection(COLLECTIONS.auditEvents).doc(auditEvent.eventId),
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
 * The missing-card mark of a completed visit (NHI-CARD-CORRECTION-2026-12-27).
 * Taking it off removes the field: an ordinary completion never claims the card
 * was shown. Asking for what is already stored writes only the idempotency
 * record, since nothing changed. No outbox job: not projected to Calendar.
 */
export async function setNhiCardMissing(
  booking: BookingContext,
  request: NhiCardMissingRequest
): Promise<NhiCardMissingResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined) {
      return {
        appointmentId: replay.appointmentId,
        replayed: true,
        nhiCardMissing: request.nhiCardMissing
      };
    }
    const document = await transaction.get(appointmentRef);
    const appointment = snapshotOf(document);
    if (appointment === undefined) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    await assertBookingNotArchived(
      booking,
      transaction,
      document,
      appointment.patientId
    );
    if (appointment.status !== 'completed') {
      throw new DomainError(
        'TRANSITION_NOT_ALLOWED',
        'The missing NHI card is corrected only on a completed visit.'
      );
    }
    if (
      (document.data()?.['nhiCardMissing'] === true) !==
      request.nhiCardMissing
    ) {
      const state = {
        status: appointment.status,
        slotId: appointment.slotId
      };
      const auditEvent = planAuditEvent({
        eventId: `audit_${appointment.id}_nhi_card_${request.idempotency.recordId}`,
        occurredAt: request.requestedAt,
        action: request.nhiCardMissing
          ? 'appointment_nhi_card_missing_recorded'
          : 'appointment_nhi_card_missing_cleared',
        resourceType: 'appointment',
        resourceId: appointment.id,
        before: state,
        after: state,
        context: request.audit
      });
      transaction.update(appointmentRef, {
        nhiCardMissing: request.nhiCardMissing ? true : FieldValue.delete(),
        updatedAt: request.requestedAt
      });
      transaction.create(
        booking.db.collection(COLLECTIONS.auditEvents).doc(auditEvent.eventId),
        auditEvent
      );
    }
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
      nhiCardMissing: request.nhiCardMissing
    };
  });
}

/**
 * The consultant of a booking (CONSULTANT-AFTER-ARRIVAL-2026-12-26): set,
 * changed or cleared until the visit is completed, so only while the
 * appointment is `confirmed` or `arrived`. The roster is
 * read in the same transaction, so a consultant made inactive meanwhile is
 * refused. Only the roster id is stored. No outbox job: the consultant is not
 * projected to Calendar.
 */
export async function assignConsultant(
  booking: BookingContext,
  request: ConsultantAssignmentRequest
): Promise<ConsultantAssignmentResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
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
    const appointment = snapshotOf(document);
    if (appointment === undefined) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    await assertBookingNotArchived(
      booking,
      transaction,
      document,
      appointment.patientId
    );
    if (
      appointment.status !== 'confirmed' &&
      appointment.status !== 'arrived'
    ) {
      throw new DomainError(
        'TRANSITION_NOT_ALLOWED',
        'A consultant is assigned only until the visit is completed.'
      );
    }
    const previous: unknown = document.data()?.['consultantId'];
    const current = typeof previous === 'string' ? previous : null;
    if (
      request.seenConsultantId !== undefined &&
      current !== request.seenConsultantId &&
      current !== request.consultantId
    )
      throw new ConflictError(undefined, 'CONSULTANT_CHANGED');
    if (request.consultantId !== null)
      await assertConsultantAssignable(
        booking,
        transaction,
        request.consultantId
      );

    transaction.update(appointmentRef, {
      consultantId: request.consultantId ?? FieldValue.delete(),
      updatedAt: request.requestedAt
    });
    writeConsultantAudit(
      booking,
      transaction,
      appointment,
      current,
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

/**
 * Marks the person behind an appointment, or clears the mark
 * (DEMO-REQUESTS-2026-12-14), whatever the appointment status. The mark lives
 * on the patient record, so later bookings show it too; setting it again
 * keeps the first time and replaces the reason. No outbox job: it is never
 * projected to Calendar, and the reason is not part of the audit event.
 */
export async function setPatientFlag(
  booking: BookingContext,
  request: PatientFlagRequest
): Promise<PatientFlagResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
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
    const appointment = snapshotOf(
      await transaction.get(
        booking.db
          .collection(COLLECTIONS.appointments)
          .doc(request.appointmentId)
      )
    );
    const patient =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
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

    // The time and the reason are one mark: written together, deleted together.
    // Marking again keeps the first time and replaces the reason.
    transaction.update(patient.ref, {
      ...(request.flagged
        ? {
            patientFlaggedAt: flaggedAt ?? request.requestedAt,
            patientFlagReason: request.reason
          }
        : {
            patientFlaggedAt: FieldValue.delete(),
            patientFlagReason: FieldValue.delete()
          }),
      updatedAt: request.requestedAt
    });
    transaction.create(
      booking.db.collection(COLLECTIONS.auditEvents).doc(event.eventId),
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
