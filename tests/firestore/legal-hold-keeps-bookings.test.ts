import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { toDeleteRequest } from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  FirestoreBusinessRetentionRepository,
  RETENTION_COLLECTIONS
} from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import { PATIENT_COLLECTIONS } from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2030-01-03T09:00:00.000Z';
const PATIENT = 'patient_held_001';
const APPOINTMENT = 'appointment_held_001';
const NAMES = [
  ...Object.values(COLLECTIONS),
  ...Object.values(PATIENT_COLLECTIONS),
  RETENTION_COLLECTIONS.log
];

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let retention: FirestoreBusinessRetentionRepository;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `legal-hold-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db);
  retention = new FirestoreBusinessRetentionRepository(db);
});
const wipe = () =>
  Promise.all(
    [...new Set(NAMES)].map(async (name) =>
      Promise.all(
        (await db.collection(name).listDocuments()).map((document) =>
          document.delete()
        )
      )
    )
  );
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

const patient = (id: string, data: Record<string, unknown> = {}) =>
  db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc(id)
    .set({ patientId: id, name: '合成保全客人', ...data });
const visit = () =>
  db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    patientId: PATIENT,
    slotId: 'slot_20300102_1200',
    startsAt: '2030-01-02T04:00:00.000Z',
    bookingKind: 'initial',
    status: 'completed'
  });

beforeEach(async () => {
  await wipe();
  await patient(PATIENT);
  await visit();
});

const remove = (actorRole = 'manager', key = 'delete-held-visit-0001') =>
  bookings.deleteAppointment(
    toDeleteRequest(
      APPOINTMENT,
      { idempotencyKey: key, reasonCode: 'created_in_error' },
      {
        requestedAt: NOW,
        audit: {
          actorId: `actor_${actorRole}`,
          actorRole,
          correlationId: `corr_${key}`,
          source: 'api',
          reasonCode: 'created_in_error',
          policyVersion: null
        }
      }
    ),
    PASSED_CHECK
  );
const setHold = (hold: boolean, key: string) =>
  retention.setLegalHold({
    check: PASSED_CHECK,
    idempotencyKey: key,
    patientId: PATIENT,
    actorRef: 'a'.repeat(64),
    now: NOW,
    scope: 'internal_synthetic',
    hold,
    reasonCode: 'other'
  } as Parameters<FirestoreBusinessRetentionRepository['setLegalHold']>[0]);
const kept = async () =>
  (await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).get()).exists;
const held = async () =>
  (
    await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT).get()
  ).data()?.['legalHold'] === true;
const everything = async () =>
  Object.fromEntries(
    await Promise.all(
      [...new Set(NAMES)].map(async (name) => [
        name,
        (await db.collection(name).get()).docs.map((item) => [
          item.id,
          item.data()
        ])
      ])
    )
  ) as Record<string, unknown>;

describe('a legal hold keeps every single booking (OWNER-ANSWERS-2026-12-28)', () => {
  it.each(['manager', 'system_admin'])(
    'refuses a %s, says why and writes nothing',
    async (role) => {
      await setHold(true, 'hold-visit-key-0001');
      const before = await everything();
      await expect(remove(role)).rejects.toMatchObject({
        reason: 'PATIENT_LEGAL_HOLD',
        detail: expect.stringContaining('不能刪除這筆預約') as string
      });
      expect(await everything()).toEqual(before);
    }
  );

  it.each<[string, () => Promise<unknown>]>([
    [
      'a record joined into this one',
      () =>
        patient('patient_held_old', {
          retiredIntoPatientId: PATIENT,
          legalHold: true
        })
    ],
    [
      'the record this one was joined into',
      async () => {
        await patient(PATIENT, { retiredIntoPatientId: 'patient_held_kept' });
        await patient('patient_held_kept', { legalHold: true });
      }
    ],
    ['a hold nobody can read', () => patient(PATIENT, { legalHold: 'yes' })]
  ])('counts %s', async (_name, arrange) => {
    await arrange();
    await expect(remove()).rejects.toMatchObject({
      reason: 'PATIENT_LEGAL_HOLD'
    });
    expect(await kept()).toBe(true);
  });

  it('deletes as before without a hold, once it is lifted, and for a booking without a patient record', async () => {
    await patient('patient_other', { legalHold: true });
    await expect(remove()).resolves.toMatchObject({ replayed: false });

    await visit();
    await setHold(true, 'hold-visit-key-0002');
    await setHold(false, 'hold-visit-key-0003');
    await expect(
      remove('manager', 'delete-held-visit-0002')
    ).resolves.toMatchObject({ replayed: false });

    await visit();
    await db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT).delete();
    await expect(
      remove('manager', 'delete-held-visit-0003')
    ).resolves.toMatchObject({ replayed: false });
  });

  it('never deletes behind a hold set at the same moment', async () => {
    const commitOf = async (collection: string, id: string) =>
      (await db.collection(collection).doc(id).get()).updateTime!.valueOf();
    for (let round = 0; round < 8; round += 1) {
      await patient(PATIENT);
      await visit();
      const key = String(round).padStart(4, '0');
      const settingHold = setHold(true, `hold-race-key-${key}`);
      // A little later each round, so the hold also lands between the reads
      // and the writes of the deletion.
      await new Promise((resolve) => setTimeout(resolve, round * 4));
      const [hold, deletion] = await Promise.allSettled([
        settingHold,
        remove('manager', `delete-race-key-${key}`)
      ]);
      expect(hold.status).toBe('fulfilled');
      expect(await held()).toBe(true);
      expect(await kept()).toBe(deletion.status === 'rejected');
      // A booking is gone only if its deletion was stored before the hold.
      if (deletion.status === 'fulfilled')
        expect(
          (await commitOf(
            COLLECTIONS.auditEvents,
            deletion.value.auditEventId
          )) < (await commitOf(PATIENT_COLLECTIONS.patients, PATIENT))
        ).toBe(true);
    }
  });
});
