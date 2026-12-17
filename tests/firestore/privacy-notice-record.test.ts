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
import type { PrivacyNoticeRecord } from '../../packages/contracts/src/appointments.js';
import type { BookingRequest } from '@beauessence/domain';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;

const SLOT_ID = 'slot_20300102_1200';
const OTHER_SLOT_ID = 'slot_20300102_1230';
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';

const NOTICE: PrivacyNoticeRecord = {
  version: 'privacy-v1',
  channel: 'phone',
  presentedAt: REQUESTED_AT,
  recordedBy: { actorId: 'actor_front_desk_001', role: 'test_front_desk' }
};

function bookingRequest(
  appointmentId: string,
  patientId: string,
  key: string,
  slotId = SLOT_ID
): BookingRequest {
  const audit = {
    actorId: 'actor_front_desk_001',
    actorRole: 'test_front_desk',
    correlationId: `corr_${appointmentId}`,
    source: 'api' as const,
    reasonCode: null,
    policyVersion: NOTICE.version
  };
  return {
    appointmentId,
    slotId,
    patientId,
    bookingKind: 'initial',
    itemId: 'service_snoring',
    audit,
    requestedAt: REQUESTED_AT,
    idempotency: createAppointmentIdempotency({
      key,
      actorId: audit.actorId,
      patientId,
      slotId,
      bookingKind: 'initial',
      itemId: 'service_snoring'
    })
  };
}

function storedNotice(appointmentId: string): Promise<unknown> {
  return db
    .collection(COLLECTIONS.appointments)
    .doc(appointmentId)
    .get()
    .then((snapshot) => snapshot.data()?.['privacyNotice']);
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `notice-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  for (const collection of new Set([
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ])) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
  await db.collection(COLLECTIONS.slots).doc(SLOT_ID).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z'
  });
  await db.collection(COLLECTIONS.slots).doc(OTHER_SLOT_ID).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:30:00.000Z'
  });
  await Promise.all(
    ['patient_001', 'patient_002'].map((patientId, index) =>
      db
        .collection(PATIENT_COLLECTIONS.patients)
        .doc(patientId)
        .set({ patientId, phoneDigits: `090000000${index}` })
    )
  );
});

describe('privacy notice record on the appointment', () => {
  it('commits with the reservation and is absent when the slot is taken', async () => {
    await repository.reserve(
      bookingRequest('appointment_001', 'patient_001', 'idem_001'),
      undefined,
      { privacyNotice: NOTICE }
    );
    expect(await storedNotice('appointment_001')).toEqual(NOTICE);

    await expect(
      repository.reserve(
        bookingRequest('appointment_002', 'patient_002', 'idem_002'),
        undefined,
        { privacyNotice: { ...NOTICE, channel: 'front_desk' } }
      )
    ).rejects.toThrow();
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc('appointment_002')
          .get()
      ).exists
    ).toBe(false);
  });

  it('does not rewrite the record when the same key is replayed', async () => {
    const request = bookingRequest(
      'appointment_001',
      'patient_001',
      'idem_001'
    );
    await repository.reserve(request, undefined, { privacyNotice: NOTICE });
    const replay = await repository.reserve(request, undefined, {
      privacyNotice: { ...NOTICE, channel: 'direct_message' }
    });
    expect(replay.replayed).toBe(true);
    expect(await storedNotice('appointment_001')).toEqual(NOTICE);
  });

  it('keeps an appointment without a record readable and never returns the field', async () => {
    await repository.reserve(
      bookingRequest('appointment_001', 'patient_001', 'idem_001')
    );
    expect(await storedNotice('appointment_001')).toBeUndefined();
    await repository.reserve(
      bookingRequest(
        'appointment_002',
        'patient_002',
        'idem_002',
        OTHER_SLOT_ID
      ),
      undefined,
      { privacyNotice: NOTICE }
    );

    const legacy = await repository.read('appointment_001');
    expect(legacy).toMatchObject({ appointmentId: 'appointment_001' });
    expect(JSON.stringify(legacy)).not.toContain('privacyNotice');
    const withNotice = await repository.read('appointment_002');
    expect(withNotice).toMatchObject({ appointmentId: 'appointment_002' });
    expect(JSON.stringify(withNotice)).not.toContain('privacyNotice');
  });
});
