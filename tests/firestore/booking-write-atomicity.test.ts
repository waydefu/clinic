import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  createAppointmentIdempotency,
  deleteAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { PATIENT_COLLECTIONS } from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

// Fault injection: every booking write path is run once per write position. The
// Nth buffered write inside the transaction is applied to the transaction and
// then the callback throws, so the whole transaction must roll back. The test
// passes only if the Emulator holds exactly the pre-operation state after each
// injected failure (appointment, slot, guard, idempotency record, audit event
// and outbox job alike), and the operation finally succeeds once N exceeds its
// write count (which proves every write position was covered).
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let plain: FirestoreBookingRepository;

const SLOT_A = 'slot_20300102_1200';
const SLOT_B = 'slot_20300102_1230';
const APPOINTMENT = 'appointment_001';
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';
const ACTOR = 'actor_front_desk_001';
const MAX_POSITIONS = 40;

const audit = (key: string, reasonCode: string | null = null) => ({
  actorId: ACTOR,
  actorRole: 'test_front_desk',
  correlationId: `corr_${key}`,
  source: 'api' as const,
  reasonCode,
  policyVersion: null
});

function reserveRequest(slotId: string, key: string) {
  return {
    appointmentId: APPOINTMENT,
    slotId,
    patientId: 'patient_001',
    bookingKind: 'initial' as const,
    itemId: 'service_snoring',
    audit: audit(key),
    requestedAt: REQUESTED_AT,
    idempotency: createAppointmentIdempotency({
      key,
      actorId: ACTOR,
      patientId: 'patient_001',
      slotId,
      bookingKind: 'initial',
      itemId: 'service_snoring'
    })
  };
}

const collections = (): string[] => [
  ...new Set([
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ])
];

async function wipe(): Promise<void> {
  for (const collection of collections()) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(withBooking: boolean): Promise<void> {
  await wipe();
  await db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc('patient_001')
    .set({ patientId: 'patient_001', phoneDigits: '0900000001' });
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT_A)
    .set({ kind: 'initial', startsAt: '2030-01-02T04:00:00.000Z' });
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT_B)
    .set({ kind: 'initial', startsAt: '2030-01-02T04:30:00.000Z' });
  if (withBooking)
    await plain.reserve(reserveRequest(SLOT_A, 'idem_seed_0001'));
}

async function snapshot(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const collection of collections()) {
    for (const doc of (await db.collection(collection).get()).docs) {
      out[`${collection}/${doc.id}`] = doc.data();
    }
  }
  return out;
}

/** A Firestore whose Nth transactional write is applied and then throws. */
function failingOnWrite(
  raw: Firestore,
  failAt: number,
  counter: { n: number }
): Firestore {
  const writeMethods = new Set(['set', 'update', 'create', 'delete']);
  return new Proxy(raw, {
    get(target, property) {
      if (property === 'runTransaction') {
        return (...args: Parameters<Firestore['runTransaction']>) => {
          const [work, ...rest] = args;
          return target.runTransaction(
            async (transaction) => {
              counter.n = 0; // a retried callback restarts the write count
              const guarded = new Proxy(transaction, {
                get(tx, name) {
                  const value: unknown = Reflect.get(tx, name, tx);
                  if (typeof value !== 'function') return value;
                  const fn = value as (...a: unknown[]) => unknown;
                  if (typeof name !== 'string' || !writeMethods.has(name)) {
                    return fn.bind(tx);
                  }
                  return (...a: unknown[]) => {
                    const result = fn.apply(tx, a);
                    counter.n += 1;
                    if (counter.n === failAt)
                      throw new Error('injected_failure');
                    return result;
                  };
                }
              });
              return work(guarded);
            },
            ...rest
          );
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    }
  });
}

async function proveAtomic(
  withBooking: boolean,
  run: (repo: FirestoreBookingRepository) => Promise<unknown>
): Promise<void> {
  for (let position = 1; position <= MAX_POSITIONS; position += 1) {
    await seed(withBooking);
    const before = await snapshot();
    const counter = { n: 0 };
    const repo = new FirestoreBookingRepository(
      failingOnWrite(db, position, counter),
      { syntheticUnpublishedSlots: true }
    );
    try {
      await run(repo);
    } catch (error) {
      expect((error as Error).message).toBe('injected_failure');
      expect(await snapshot(), `partial write at position ${position}`).toEqual(
        before
      );
      continue;
    }
    // Succeeded: position is beyond the last write. The operation had to write
    // several documents, and it really changed the stored state.
    expect(position).toBeGreaterThan(3);
    expect(await snapshot()).not.toEqual(before);
    return;
  }
  throw new Error('operation never completed within MAX_POSITIONS writes');
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `booking-atomicity-${Date.now()}`
  );
  db = getFirestore(app);
  plain = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(wipe);

describe('booking writes leave no partial document when a write fails', () => {
  it('reserve (booking.repository.ts reserve)', async () => {
    await proveAtomic(false, (repo) =>
      repo.reserve(reserveRequest(SLOT_A, 'idem_create_0001'))
    );
  });

  it('transition cancel (booking.repository.ts transition)', async () => {
    await proveAtomic(true, (repo) =>
      repo.transition({
        appointmentId: APPOINTMENT,
        transition: 'cancel',
        audit: audit('idem_cancel_0001', 'test_operator_action'),
        requestedAt: '2026-07-21T09:00:00.000Z',
        idempotency: transitionAppointmentIdempotency({
          key: 'idem_cancel_0001',
          actorId: ACTOR,
          appointmentId: APPOINTMENT,
          transition: 'cancel'
        })
      })
    );
  });

  it('reschedule (booking.repository.ts reschedule)', async () => {
    await proveAtomic(true, (repo) =>
      repo.reschedule({
        appointmentId: APPOINTMENT,
        targetSlotId: SLOT_B,
        audit: audit('idem_resched_0001', 'test_operator_reschedule'),
        requestedAt: REQUESTED_AT,
        idempotency: rescheduleAppointmentIdempotency({
          key: 'idem_resched_0001',
          actorId: ACTOR,
          appointmentId: APPOINTMENT,
          targetSlotId: SLOT_B
        })
      })
    );
  });

  it('deleteAppointment (booking.repository.ts deleteAppointment)', async () => {
    await proveAtomic(true, (repo) =>
      repo.deleteAppointment(
        {
          appointmentId: APPOINTMENT,
          audit: audit('idem_delete_0001', 'created_in_error'),
          requestedAt: REQUESTED_AT,
          idempotency: deleteAppointmentIdempotency({
            key: 'idem_delete_0001',
            actorId: ACTOR,
            appointmentId: APPOINTMENT,
            reasonCode: 'created_in_error'
          })
        },
        PASSED_CHECK
      )
    );
  });
});
