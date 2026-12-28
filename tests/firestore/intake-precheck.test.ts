import type { BookingRequest } from '@beauessence/domain';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { PATIENT_COLLECTIONS } from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

// The read-only pre-check an anonymous intake runs before any patient read
// (PAT-01), and the idempotency read a retry uses; both on a real Firestore.
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2029-12-15T09:00:00.000Z';
const ACTOR = 'actor_front_desk_001';
const PHONE = '0900000001';
const PATIENT = 'patient_001';
const SLOT_FREE = 'slot_20300102_1200';
const SLOT_TAKEN = 'slot_20300102_1230';
const SLOT_OTHER = 'slot_20300102_1300';

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;

const input = (slotId: string, phoneDigits = PHONE) => ({
  slotId,
  bookingKind: 'initial' as const,
  phoneDigits,
  requestedAt: NOW,
  actorRole: 'patient'
});

function request(slotId: string, appointmentId: string): BookingRequest {
  const key = `create_${appointmentId}`;
  return {
    appointmentId,
    slotId,
    patientId: PATIENT,
    bookingKind: 'initial',
    itemId: 'service_snoring',
    audit: {
      actorId: ACTOR,
      actorRole: 'front_desk',
      correlationId: `corr_${key}`,
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: NOW,
    idempotency: createAppointmentIdempotency({
      key,
      actorId: ACTOR,
      patientId: PATIENT,
      slotId,
      bookingKind: 'initial',
      itemId: 'service_snoring'
    })
  };
}

async function wipe(): Promise<void> {
  for (const collection of new Set([
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ])) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

const snapshot = async () =>
  JSON.stringify(
    await Promise.all(
      [...new Set(Object.values(COLLECTIONS))].map(async (collection) =>
        (await db.collection(collection).get()).docs.map((document) => [
          document.ref.path,
          document.data()
        ])
      )
    )
  );

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `intake-precheck-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc(PATIENT)
    .set({ patientId: PATIENT, phoneDigits: PHONE });
  for (const [slotId, startsAt] of [
    [SLOT_FREE, '2030-01-02T04:00:00.000Z'],
    [SLOT_TAKEN, '2030-01-02T04:30:00.000Z'],
    [SLOT_OTHER, '2030-01-02T05:00:00.000Z']
  ] as const)
    await db
      .collection(COLLECTIONS.slots)
      .doc(slotId)
      .set({ kind: 'initial', startsAt });
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT_TAKEN)
    .update({ reservationId: 'appointment_other' });
});

describe('anonymous intake pre-check', () => {
  it('passes for an open slot and a free phone, and writes nothing', async () => {
    const before = await snapshot();
    await expect(
      bookings.assertIntakeBookable(input(SLOT_FREE))
    ).resolves.toBeUndefined();
    expect(await snapshot()).toBe(before);
  });

  it('rejects a taken slot and a slot that does not exist', async () => {
    await expect(
      bookings.assertIntakeBookable(input(SLOT_TAKEN))
    ).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    await expect(
      bookings.assertIntakeBookable(input('slot_20300102_0000'))
    ).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });

  it('rejects a phone that already holds a booking, whoever asks', async () => {
    await bookings.reserve(request(SLOT_FREE, 'appointment_a'));
    const before = await snapshot();
    await expect(
      bookings.assertIntakeBookable(input(SLOT_OTHER))
    ).rejects.toMatchObject({ reason: 'PHONE_ACTIVE_BOOKING_LIMIT' });
    // Another phone is not affected.
    await expect(
      bookings.assertIntakeBookable(input(SLOT_OTHER, '0900000002'))
    ).resolves.toBeUndefined();
    expect(await snapshot()).toBe(before);
  });
});

describe('idempotency record read', () => {
  it('is true only once a create recorded its idempotency key', async () => {
    const booking = request(SLOT_FREE, 'appointment_a');
    const { recordId } = booking.idempotency;
    await expect(bookings.idempotencyRecordExists(recordId)).resolves.toBe(
      false
    );
    await bookings.reserve(booking);
    await expect(bookings.idempotencyRecordExists(recordId)).resolves.toBe(
      true
    );
  });
});

// 三條時間規則各自要擋：之後雖然還會再查一次，先說不行才不會先透露這個人存不存在。
describe('the time rules of the pre-check', () => {
  const at = (requestedAt: string) =>
    bookings.assertIntakeBookable({ ...input(SLOT_FREE), requestedAt });

  it.each([
    ['a slot already past', '2030-01-02T04:00:01.000Z'],
    ['less than two hours ahead', '2030-01-02T02:00:01.000Z'],
    ['more than three months ahead', '2029-09-01T04:00:00.000Z']
  ])('refuses %s', async (_name, requestedAt) => {
    await expect(at(requestedAt)).rejects.toMatchObject({
      code: 'SLOT_UNAVAILABLE'
    });
  });

  it('passes exactly two hours ahead', async () => {
    await expect(at('2030-01-02T02:00:00.000Z')).resolves.toBeUndefined();
  });
});
