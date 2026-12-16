import { randomUUID } from 'node:crypto';

import {
  sanitizeStructuredLog,
  type AppointmentStatusValue
} from '@beauessence/domain';
import {
  opaquePhoneBookingGuardKey,
  planPhoneBookingGuard,
  releasePhoneBookingGuard
} from '@beauessence/domain/phone-booking-guard.node';
import type { Firestore, Transaction } from 'firebase-admin/firestore';

import { PATIENT_COLLECTIONS } from '../patients/patient-directory.js';
import { ConflictError } from '../platform/errors/api-error.js';
import type { StructuredLogger } from '../platform/runtime/structured-logger.js';

/**
 * `phone_booking_guards/{key}` (OR-22): the appointments a phone still has
 * ahead. The key is an unkeyed hash of the phone digits (O6), so it must stay
 * inside the database: never in a log, URL, response or error. The document
 * holds appointment ids and a time only.
 */
export const PHONE_BOOKING_GUARDS = 'phone_booking_guards';

/** The most values one `array-contains-any` filter takes. */
const MAX_FILTER_VALUES = 30;

/** Runs the writes a read phase prepared; call it after the last read. */
type ApplyWrites = () => void;

/**
 * Reads everything the rule needs inside the caller's transaction, throws when
 * the phone is taken, and returns the guard write.
 *
 * The guard alone is never trusted: bookings made before it existed have none.
 * Every patient record of the phone counts, archived ones included, and the
 * guard document makes two bookings on one phone contend on the same row.
 */
export async function planPhoneOccupancyWithin(
  transaction: Transaction,
  db: Firestore,
  logger: StructuredLogger,
  input: {
    readonly appointmentId: string;
    readonly patientId: string;
    /** Absent or not digits only: no occupancy can be proved, so refuse. */
    readonly phoneDigits: unknown;
    readonly requestedAt: string;
  }
): Promise<ApplyWrites> {
  const { phoneDigits, requestedAt } = input;
  if (typeof phoneDigits !== 'string' || !/^\d+$/.test(phoneDigits))
    throw unverifiable(logger);
  const guardRef = db
    .collection(PHONE_BOOKING_GUARDS)
    .doc(opaquePhoneBookingGuardKey(phoneDigits));
  const guard = await transaction.get(guardRef);
  const sharing = await transaction.get(
    db
      .collection(PATIENT_COLLECTIONS.patients)
      .where('phoneDigits', '==', phoneDigits)
  );
  // The record itself may only now be getting its phone (an older record).
  const patientIds = new Set([
    input.patientId,
    ...sharing.docs.map((patient) => patient.id)
  ]);
  const owned = await Promise.all(
    [...patientIds].map((patientId) =>
      transaction.get(
        db.collection('appointments').where('patientId', '==', patientId)
      )
    )
  );
  const plan = planPhoneBookingGuard({
    guard: guard.data(),
    appointments: owned.flatMap((rows) =>
      rows.docs.map((row) => {
        const data = row.data();
        return {
          id: row.id,
          // Checked at run time by the planner.
          status: data['status'] as AppointmentStatusValue,
          startsAt: data['startsAt'] as string
        };
      })
    ),
    newAppointmentId: input.appointmentId,
    requestedAt
  });
  if (plan.kind === 'reject') {
    if (plan.reason === 'PHONE_GUARD_UNVERIFIABLE') throw unverifiable(logger);
    throw new ConflictError(undefined, plan.reason);
  }
  return () => {
    transaction.set(guardRef, { ...plan.next, updatedAt: requestedAt });
  };
}

/**
 * Takes appointments off whichever guard names them. Looked up by appointment
 * id, so it needs no phone and works after a patient record was joined or lost.
 */
export async function planPhoneReleaseWithin(
  transaction: Transaction,
  db: Firestore,
  appointmentIds: readonly string[],
  updatedAt: string
): Promise<ApplyWrites> {
  const remaining = new Map<string, string[] | undefined>();
  for (let at = 0; at < appointmentIds.length; at += MAX_FILTER_VALUES) {
    const found = await transaction.get(
      db
        .collection(PHONE_BOOKING_GUARDS)
        .where(
          'pendingAppointmentIds',
          'array-contains-any',
          appointmentIds.slice(at, at + MAX_FILTER_VALUES)
        )
    );
    for (const guard of found.docs)
      remaining.set(
        guard.id,
        appointmentIds.reduce<string[] | undefined>(
          (ids, id) =>
            ids && releasePhoneBookingGuard({ pendingAppointmentIds: ids }, id),
          guard.data()['pendingAppointmentIds'] as string[]
        )
      );
  }
  return () => {
    for (const [id, pendingAppointmentIds] of remaining) {
      const ref = db.collection(PHONE_BOOKING_GUARDS).doc(id);
      if (pendingAppointmentIds === undefined) transaction.delete(ref);
      else transaction.set(ref, { pendingAppointmentIds, updatedAt });
    }
  };
}

/** One neutral answer for every caller; only the fixed code is logged. */
function unverifiable(logger: StructuredLogger): ConflictError {
  try {
    logger.emit(
      sanitizeStructuredLog({
        timestamp: new Date().toISOString(),
        environment: 'internal_test',
        service: 'api',
        correlationId: randomUUID(),
        operation: 'phone_booking_guard',
        result: 'error',
        errorCode: 'PHONE_GUARD_UNVERIFIABLE',
        durationMs: 0,
        retryState: 'none'
      })
    );
  } catch {
    // Logging must never change the answer.
  }
  return new ConflictError();
}
