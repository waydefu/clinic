import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreConsultantRepository } from '../../apps/api/src/firestore/consultant.repository.js';
import {
  assignConsultantIdempotency,
  createConsultantIdempotency,
  updateConsultantIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let roster: FirestoreConsultantRepository;

const NOW = '2029-12-20T09:00:00.000Z';
const ACTOR = 'actor_manager_001';
const APPOINTMENT = 'appointment_001';
const LIN = 'consultant_lin';
const CHEN = 'consultant_chen';

const audit = {
  actorId: ACTOR,
  actorRole: 'manager',
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};

const person = (displayName: string, active = true) => ({
  schemaVersion: 1,
  displayName,
  active,
  createdAt: NOW,
  updatedAt: NOW
});

const assign = (consultantId: string | null, key: string) =>
  bookings.assignConsultant({
    appointmentId: APPOINTMENT,
    consultantId,
    audit,
    requestedAt: NOW,
    idempotency: assignConsultantIdempotency({
      key,
      actorId: ACTOR,
      appointmentId: APPOINTMENT,
      consultantId
    })
  });

const create = (displayName: string, key: string, consultantId: string) =>
  roster.create({
    consultantId,
    displayName,
    audit,
    requestedAt: NOW,
    idempotency: createConsultantIdempotency({
      key,
      actorId: ACTOR,
      displayName
    })
  });

const deactivate = (consultantId: string, key: string) =>
  roster.update({
    consultantId,
    changes: { active: false },
    audit,
    requestedAt: NOW,
    idempotency: updateConsultantIdempotency({
      key,
      actorId: ACTOR,
      consultantId,
      active: false
    })
  });

const appointment = async () =>
  (await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).get()).data();
const count = async (collection: string) =>
  (await db.collection(collection).get()).size;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `consultants-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db);
  roster = new FirestoreConsultantRepository(db);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  for (const collection of Object.values(COLLECTIONS)) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
  const consultants = db.collection(COLLECTIONS.consultants);
  await consultants.doc(LIN).set(person('林虛構'));
  await consultants.doc(CHEN).set(person('陳範例'));
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    slotId: 'slot_20300102_1200',
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed'
  });
});

describe('consultant assignment (DEMO-FOLLOWUP-2026-12-15)', () => {
  it('assigns and clears with an audit event each and no outbox job', async () => {
    await assign(LIN, 'assign_request_0001');
    expect(await appointment()).toMatchObject({ consultantId: LIN });
    await assign(null, 'assign_request_0002');
    expect(await appointment()).not.toHaveProperty('consultantId');
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(
      audits.docs.map((doc) => AuditEventV2Schema.parse(doc.data()).action)
    ).toEqual([
      'appointment_consultant_assigned',
      'appointment_consultant_assigned'
    ]);
    expect(await count(COLLECTIONS.outboxJobs)).toBe(0);
  });

  it('writes once for the same request sent twice at the same time', async () => {
    const results = await Promise.all([
      assign(LIN, 'assign_request_0001'),
      assign(LIN, 'assign_request_0001')
    ]);
    expect(results.map((result) => result.replayed).sort()).toEqual([
      false,
      true
    ]);
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
    await expect(assign(CHEN, 'assign_request_0001')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
    expect(await appointment()).toMatchObject({ consultantId: LIN });
  });

  it('refuses a consultant made inactive, and keeps an earlier assignment readable', async () => {
    await assign(LIN, 'assign_request_0001');
    await deactivate(LIN, 'update_request_0001');
    await expect(assign(LIN, 'assign_request_0002')).rejects.toMatchObject({
      reason: 'CONSULTANT_UNAVAILABLE'
    });
    expect(await appointment()).toMatchObject({ consultantId: LIN });
    expect((await roster.readNames([LIN])).get(LIN)).toBe('林虛構');
  });
});

describe('consultant roster', () => {
  it('lets only one of two creates take the last place', async () => {
    const batch = db.batch();
    for (let i = 0; i < 97; i += 1)
      batch.set(
        db.collection(COLLECTIONS.consultants).doc(`consultant_${i}`),
        person(`虛構${i}`)
      );
    await batch.commit();
    const results = await Promise.allSettled([
      create('黃測試', 'create_request_0001', 'consultant_a'),
      create('吳測試', 'create_request_0002', 'consultant_b')
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected'
    ]);
    expect(await count(COLLECTIONS.consultants)).toBe(100);
  });
});
