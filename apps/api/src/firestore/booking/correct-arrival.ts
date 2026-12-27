import {
  assertIdempotencyContext,
  isAppointmentContactOpen,
  parseContactRecord,
  planArrivalCorrection,
  reopenContactAfterArrival,
  type ArrivalCorrectionRequest
} from '@beauessence/domain';
import type { Transaction } from 'firebase-admin/firestore';
import { occupiesPhone } from '@beauessence/domain/phone-booking-guard.node';
import {
  assertPatientNotArchived,
  PATIENT_COLLECTIONS
} from '../../patients/patient-directory.js';
import type { TransitionResult } from '../../appointments/appointment.repository-port.js';
import { planPhoneOccupancyWithin } from '../phone-booking-guards.js';
import { COLLECTIONS } from './collections.js';
import type { BookingContext } from './booking-context.js';
import { replayOf, snapshotOf } from './booking-writes.js';

/**
 * OWNER-ANSWERS-2026-12-17: a manager takes a wrongly marked arrival back to
 * `confirmed`, on the appointment's own Taipei day. An arrival releases nothing
 * but the phone's entry (the slot, the patient's booking guard and the
 * follow-up pointer all stay: planTransition retains them for `arrive`), so
 * the only thing to take back is the phone entry of a start still ahead.
 *
 * A "call the patient" contact that the arrival closed is opened again in the
 * same write (OWNER-ANSWERS-2026-12-27); one that ended any other way stays.
 */
export async function correctArrival(
  booking: BookingContext,
  request: ArrivalCorrectionRequest
): Promise<TransitionResult> {
  assertIdempotencyContext(request.idempotency, request.audit.actorId);
  const idempotencyRef = booking.db
    .collection(COLLECTIONS.idempotencyKeys)
    .doc(request.idempotency.recordId);
  const appointmentRef = booking.db
    .collection(COLLECTIONS.appointments)
    .doc(request.appointmentId);

  return booking.db.runTransaction(async (transaction) => {
    // --- reads -------------------------------------------------------
    const replay = replayOf(
      await transaction.get(idempotencyRef),
      request.idempotency
    );
    if (replay !== undefined) {
      // Answers with where the contact stands, so a retry says the same.
      const contact = parseContactRecord(
        (await transaction.get(appointmentRef)).data()?.['contact']
      );
      return {
        contactReopened: isAppointmentContactOpen(contact, request.requestedAt),
        appointmentId: replay.appointmentId,
        replayed: true,
        status: 'confirmed'
      };
    }
    const appointmentDocument = await transaction.get(appointmentRef);
    const appointment = snapshotOf(appointmentDocument);
    const patientDocument =
      appointment === undefined
        ? undefined
        : await transaction.get(
            booking.db
              .collection(PATIENT_COLLECTIONS.patients)
              .doc(appointment.patientId)
          );

    const contact = parseContactRecord(appointmentDocument.data()?.['contact']);
    const arrivedAt =
      contact?.settledAt === undefined
        ? undefined
        : await readArrivedAt(booking, transaction, request.appointmentId);

    // --- decision (pure) ---------------------------------------------
    const plan = planArrivalCorrection(request, appointment);
    assertPatientNotArchived(patientDocument?.data());
    const occupyPhone =
      appointment !== undefined &&
      occupiesPhone(
        { status: plan.nextStatus, startsAt: appointment.startsAt ?? '' },
        request.requestedAt
      )
        ? await planPhoneOccupancyWithin(
            transaction,
            booking.db,
            booking.logger,
            {
              appointmentId: appointment.id,
              patientId: appointment.patientId,
              phoneDigits: patientDocument?.data()?.['phoneDigits'],
              requestedAt: request.requestedAt
            }
          )
        : undefined;

    const reopened = reopenContactAfterArrival({
      existing: contact,
      arrivedAt,
      startsAt: appointment?.startsAt,
      now: plan.updatedAt
    });

    // --- writes -------------------------------------------------------
    occupyPhone?.();
    transaction.update(appointmentRef, {
      status: plan.nextStatus,
      updatedAt: plan.updatedAt,
      ...(reopened === undefined ? {} : { contact: reopened })
    });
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
    transaction.create(idempotencyRef, plan.idempotencyRecord);

    return {
      appointmentId: plan.appointmentId,
      // Also true for a contact the arrival never closed (a corrected no-show):
      // the call is still owed, and a retry says the same.
      contactReopened: isAppointmentContactOpen(
        reopened ?? contact,
        plan.updatedAt
      ),
      replayed: false,
      status: plan.nextStatus
    };
  });
}

/**
 * When the appointment was last marked arrived, from the audit trail:
 * `updatedAt` also moves on a note or an assignment. One equality only, so no
 * composite index.
 */
async function readArrivedAt(
  booking: BookingContext,
  transaction: Transaction,
  appointmentId: string
): Promise<string | undefined> {
  const events = await transaction.get(
    booking.db
      .collection(COLLECTIONS.auditEvents)
      .where('resourceId', '==', appointmentId)
  );
  return events.docs
    .map((document) => document.data())
    .filter((event) => event['action'] === 'appointment_arrived')
    .map((event) => String(event['occurredAt']))
    .sort()
    .at(-1);
}
