import type { BookingRequest } from '@beauessence/domain';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  createAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { PATIENT_COLLECTIONS } from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

// OR-22 on real transactions: contention on one phone, the queries and the
// release. The decisions themselves are covered without the Emulator in
// apps/api/src/firestore/phone-booking-guard.repository.test.ts.
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2029-12-15T09:00:00.000Z';
const ACTOR = 'actor_front_desk_001';
const SHARED_PHONE = '0900000001';
const PATIENT_A = 'patient_001';
const PATIENT_B = 'patient_002';
const SLOT_A = 'slot_20300102_1200';
const SLOT_B = 'slot_20300102_1230';
const LIMIT = { reason: 'PHONE_ACTIVE_BOOKING_LIMIT' };

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;

const audit = (key: string, reasonCode: string | null = null) => ({
  actorId: ACTOR,
  actorRole: 'front_desk',
  correlationId: `corr_${key}`,
  source: 'api' as const,
  reasonCode,
  policyVersion: null
});

function request(
  patientId: string,
  slotId: string,
  appointmentId: string
): BookingRequest {
  const key = `create_${appointmentId}`;
  return {
    appointmentId,
    slotId,
    patientId,
    bookingKind: 'initial',
    itemId: 'service_snoring',
    audit: audit(key),
    requestedAt: NOW,
    idempotency: createAppointmentIdempotency({
      key,
      actorId: ACTOR,
      patientId,
      slotId,
      bookingKind: 'initial',
      itemId: 'service_snoring'
    })
  };
}

const cancel = (appointmentId: string) =>
  bookings.transition({
    appointmentId,
    transition: 'cancel',
    audit: audit(`cancel_${appointmentId}`, 'test_operator_action'),
    requestedAt: NOW,
    idempotency: transitionAppointmentIdempotency({
      key: `cancel_${appointmentId}`,
      actorId: ACTOR,
      appointmentId,
      transition: 'cancel'
    })
  });

const size = async (collection: string) =>
  (await db.collection(collection).get()).size;
const guards = async () =>
  (await db.collection(COLLECTIONS.phoneBookingGuards).get()).docs;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `phone-booking-limit-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});

async function wipe(): Promise<void> {
  for (const collection of new Set([
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ])) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  for (const patientId of [PATIENT_A, PATIENT_B])
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(patientId)
      .set({ patientId, phoneDigits: SHARED_PHONE });
  for (const [slotId, startsAt] of [
    [SLOT_A, '2030-01-02T04:00:00.000Z'],
    [SLOT_B, '2030-01-02T04:30:00.000Z']
  ] as const)
    await db
      .collection(COLLECTIONS.slots)
      .doc(slotId)
      .set({ kind: 'initial', startsAt });
});

describe('one unattended appointment per phone (OR-22)', () => {
  it('lets only one of two patients sharing a phone book at the same time', async () => {
    const results = await Promise.allSettled([
      bookings.reserve(request(PATIENT_A, SLOT_A, 'appointment_a')),
      bookings.reserve(request(PATIENT_B, SLOT_B, 'appointment_b'))
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({
      reason: LIMIT
    });
    // The refused booking left nothing behind.
    for (const collection of [
      COLLECTIONS.appointments,
      COLLECTIONS.patientBookingGuards,
      COLLECTIONS.auditEvents,
      COLLECTIONS.outboxJobs,
      COLLECTIONS.idempotencyKeys
    ])
      expect(await size(collection), collection).toBe(1);
    const held = (await db.collection(COLLECTIONS.slots).get()).docs.filter(
      (slot) => slot.data()['reservationId'] !== undefined
    );
    expect(held).toHaveLength(1);
    const [winner] = (await db.collection(COLLECTIONS.appointments).get()).docs;
    expect((await guards()).map((guard) => guard.data())).toEqual([
      { pendingAppointmentIds: [winner?.id], updatedAt: NOW }
    ]);
  });

  it('frees the phone when the appointment is cancelled', async () => {
    await bookings.reserve(request(PATIENT_A, SLOT_A, 'appointment_a'));
    await expect(
      bookings.reserve(request(PATIENT_B, SLOT_B, 'appointment_b'))
    ).rejects.toMatchObject(LIMIT);

    await cancel('appointment_a');
    expect(await guards()).toEqual([]);

    await expect(
      bookings.reserve(request(PATIENT_B, SLOT_B, 'appointment_b'))
    ).resolves.toMatchObject({ replayed: false });
    expect((await guards())[0]?.data()['pendingAppointmentIds']).toEqual([
      'appointment_b'
    ]);
  });

  it('counts an appointment made before the guard existed', async () => {
    await db.collection(COLLECTIONS.appointments).doc('appointment_old').set({
      slotId: SLOT_A,
      startsAt: '2030-01-02T04:00:00.000Z',
      patientId: PATIENT_A,
      bookingKind: 'initial',
      status: 'confirmed'
    });

    await expect(
      bookings.reserve(request(PATIENT_B, SLOT_B, 'appointment_b'))
    ).rejects.toMatchObject(LIMIT);
    expect(await guards()).toEqual([]);
    expect(await size(COLLECTIONS.appointments)).toBe(1);
  });
});
