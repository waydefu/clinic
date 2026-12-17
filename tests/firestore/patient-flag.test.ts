import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { patientFlagIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;

const NOW = '2029-12-20T09:00:00.000Z';
const ACTOR = 'actor_manager_001';
const APPOINTMENT = 'appointment_001';
const PATIENT = 'patient_001';

const REASON = '合成原因甲';

const setFlag = (flagged: boolean, key: string, reason = REASON) =>
  bookings.setPatientFlag({
    appointmentId: APPOINTMENT,
    ...(flagged ? { flagged, reason } : { flagged }),
    audit: {
      actorId: ACTOR,
      actorRole: 'manager',
      correlationId: 'corr_001',
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: NOW,
    idempotency: patientFlagIdempotency({
      key,
      actorId: ACTOR,
      appointmentId: APPOINTMENT,
      flagged,
      ...(flagged ? { reason } : {})
    })
  });
const patientRef = () =>
  db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT);
const actions = async () =>
  (await db.collection(COLLECTIONS.auditEvents).get()).docs
    .map((doc) => AuditEventV2Schema.parse(doc.data()).action)
    .sort();

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `patient-flag-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    PATIENT_COLLECTIONS.patients
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
  await patientRef().set({ patientId: PATIENT, name: '合成患者甲' });
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    slotId: 'slot_20300102_1200',
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: PATIENT,
    bookingKind: 'initial',
    status: 'cancelled'
  });
});

describe('patient flag (DEMO-REQUESTS-2026-12-14)', () => {
  it('sets and clears on the patient record, with audit and no outbox job', async () => {
    const directory = new FirestorePatientDirectory(db);
    await setFlag(true, 'flag_request_0001');
    expect((await patientRef().get()).data()).toMatchObject({
      name: '合成患者甲',
      patientFlaggedAt: NOW,
      patientFlagReason: REASON
    });
    expect((await directory.readContacts([PATIENT])).get(PATIENT)).toEqual({
      name: '合成患者甲',
      flagged: true,
      flagReason: REASON
    });
    await setFlag(false, 'flag_request_0002');
    const cleared = (await patientRef().get()).data();
    expect(cleared).not.toHaveProperty('patientFlaggedAt');
    expect(cleared).not.toHaveProperty('patientFlagReason');
    // The reason is in no audit event.
    expect(
      JSON.stringify(
        (await db.collection(COLLECTIONS.auditEvents).get()).docs.map((doc) =>
          doc.data()
        )
      )
    ).not.toContain(REASON);
    expect(await actions()).toEqual([
      'patient_flag_cleared',
      'patient_flag_set'
    ]);
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(0);
  });

  it('writes once for the same request sent twice at the same time', async () => {
    const results = await Promise.all([
      setFlag(true, 'flag_request_0001'),
      setFlag(true, 'flag_request_0001')
    ]);
    expect(results.map((result) => result.replayed).sort()).toEqual([
      false,
      true
    ]);
    expect(await actions()).toEqual(['patient_flag_set']);
  });

  it('rolls back on an archived patient', async () => {
    await patientRef().update({ archivedAt: NOW });
    await expect(setFlag(true, 'flag_request_0001')).rejects.toMatchObject({
      apiCode: 'CONFLICT'
    });
    expect((await patientRef().get()).data()).not.toHaveProperty(
      'patientFlaggedAt'
    );
    expect(await actions()).toEqual([]);
  });
});
