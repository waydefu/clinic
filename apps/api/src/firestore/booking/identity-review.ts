import {
  assertIdempotencyContext,
  planAuditEvent,
  planIdempotencyRecord,
  DomainError
} from '@beauessence/domain';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  IdentityReviewRequest,
  IdentityReviewResult
} from '../../appointments/appointment.repository-port.js';
import {
  assertPatientNotArchived,
  PATIENT_COLLECTIONS,
  stringArrayField
} from '../../patients/patient-directory.js';
import { ConflictError } from '../../platform/errors/api-error.js';
import { assertWriteLimit } from '../transaction-write-limit.js';
import type { BookingContext } from './booking-context.js';
import { replayOf, snapshotOf } from './booking-writes.js';
import { COLLECTIONS } from './collections.js';

/** Bounds the patient document; one customer matches a few records at most. */
const MAX_REJECTED_ARCHIVED_PATIENTS = 50;

/**
 * Takes the "counter must confirm" flag off a customer
 * (IDENTITY-REVIEW-EXITS-2026-12-23) and off all of their appointments, in one
 * transaction. `not_same_person` remembers the archived records it was about,
 * so the next booking is not flagged for them again. `old_record_deleted` is
 * refused while one of them still exists. The answer never says which or how
 * many. No outbox job: the flag is never projected to Calendar.
 */
export async function resolveIdentityReview(
  booking: BookingContext,
  request: IdentityReviewRequest
): Promise<IdentityReviewResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointments = booking.db.collection(COLLECTIONS.appointments);
  const patients = booking.db.collection(PATIENT_COLLECTIONS.patients);

  return booking.db.runTransaction(async (transaction) => {
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined)
      return { appointmentId: replay.appointmentId, replayed: true };
    const appointment = snapshotOf(
      await transaction.get(appointments.doc(request.appointmentId))
    );
    const patient =
      appointment === undefined
        ? undefined
        : await transaction.get(patients.doc(appointment.patientId));
    if (appointment === undefined || patient?.exists !== true) {
      throw new DomainError(
        'APPOINTMENT_NOT_FOUND',
        'The appointment does not exist.'
      );
    }
    const record = patient.data();
    assertPatientNotArchived(record);
    const owned = await transaction.get(
      appointments.where('patientId', '==', appointment.patientId)
    );
    const flagged = owned.docs.filter(
      (row) => row.data()['identityReviewRequired'] === true
    );
    // Someone settled it first, or there was nothing to settle.
    if (record?.['identityReviewRequired'] !== true && flagged.length === 0)
      throw new ConflictError();

    const pending = stringArrayField(record, 'pendingArchivedPatientIds');
    const known = [
      ...new Set([
        ...stringArrayField(record, 'rejectedArchivedPatientIds'),
        ...pending
      ])
    ];
    const snapshots =
      known.length === 0
        ? []
        : await transaction.getAll(...known.map((id) => patients.doc(id)));
    const existing = snapshots.flatMap((row) => (row.exists ? [row.id] : []));
    // The counter cannot clear the limit, so it is named first: the other
    // refusal sends them to the second answer, which the limit also refuses.
    if (existing.length > MAX_REJECTED_ARCHIVED_PATIENTS)
      throw new ConflictError(undefined, 'IDENTITY_REVIEW_RECORD_LIMIT');
    if (
      request.outcome === 'old_record_deleted' &&
      pending.some((id) => existing.includes(id))
    )
      throw new ConflictError(undefined, 'IDENTITY_REVIEW_OLD_RECORD_EXISTS');
    // Each flagged appointment, the patient, the audit event and the
    // idempotency record.
    assertWriteLimit(flagged.length + 3);

    const state = { status: appointment.status, slotId: appointment.slotId };
    const event = planAuditEvent({
      eventId: `audit_${appointment.id}_identity_review_${request.idempotency.recordId}`,
      occurredAt: request.requestedAt,
      action:
        request.outcome === 'not_same_person'
          ? 'identity_review_not_same_person'
          : 'identity_review_old_record_deleted',
      resourceType: 'appointment',
      resourceId: appointment.id,
      before: { ...state, identityReviewRequired: true },
      after: { ...state, identityReviewRequired: false },
      context: request.audit
    });

    transaction.update(patient.ref, {
      identityReviewRequired: FieldValue.delete(),
      pendingArchivedPatientIds: FieldValue.delete(),
      // Permanently deleted records drop out: they can never match again.
      rejectedArchivedPatientIds:
        existing.length === 0 ? FieldValue.delete() : existing,
      updatedAt: request.requestedAt
    });
    for (const row of flagged)
      transaction.update(row.ref, {
        identityReviewRequired: FieldValue.delete()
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
    return { appointmentId: appointment.id, replayed: false };
  });
}
