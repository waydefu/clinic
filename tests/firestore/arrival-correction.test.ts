import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { correctArrivalIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;

// Wednesday 2030-01-02, 18:00 Taipei; the appointment started at 12:00.
const NOW = '2030-01-02T10:00:00.000Z';
const NEXT_DAY = '2030-01-02T16:30:00.000Z';
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const SLOT = 'slot_20300102_1200';
const APPOINTMENT = 'appointment_001';
const PATIENT = 'patient_001';

async function wipe(): Promise<void> {
  for (const collection of [...Object.values(COLLECTIONS), 'patients']) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(appointment: Record<string, unknown> = {}): Promise<void> {
  await db
    .collection('patients')
    .doc(PATIENT)
    .set({ patientId: PATIENT, phoneDigits: '0900000801' });
  // An arrival keeps the slot and the booking-guard entry.
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT)
    .set({ kind: 'initial', startsAt: STARTS_AT, reservationId: APPOINTMENT });
  await db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc(PATIENT)
    .set({ activeAppointmentIds: [APPOINTMENT], updatedAt: STARTS_AT });
  await db
    .collection(COLLECTIONS.appointments)
    .doc(APPOINTMENT)
    .set({
      slotId: SLOT,
      startsAt: STARTS_AT,
      patientId: PATIENT,
      bookingKind: 'initial',
      status: 'arrived',
      ...appointment
    });
}

const correct = (
  patch: { key?: string; requestedAt?: string; reasonCode?: string } = {}
) => {
  const key = patch.key ?? 'correct_arrival_key_a';
  const reasonCode = patch.reasonCode ?? 'arrival_wrong_patient';
  return repository.correctArrival({
    appointmentId: APPOINTMENT,
    audit: {
      actorId: 'actor_manager_a',
      actorRole: 'manager',
      correlationId: `corr_${key}`,
      source: 'api',
      reasonCode,
      policyVersion: null
    },
    requestedAt: patch.requestedAt ?? NOW,
    idempotency: correctArrivalIdempotency({
      key,
      actorId: 'actor_manager_a',
      appointmentId: APPOINTMENT,
      reasonCode
    })
  });
};

const get = async (collection: string, id: string) =>
  (await db.collection(collection).doc(id).get()).data();
const count = async (collection: string) =>
  (await db.collection(collection).get()).size;

async function expectNothingWritten(status = 'arrived'): Promise<void> {
  expect((await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']).toBe(
    status
  );
  expect(await count(COLLECTIONS.auditEvents)).toBe(0);
  expect(await count(COLLECTIONS.outboxJobs)).toBe(0);
  expect(await count(COLLECTIONS.idempotencyKeys)).toBe(0);
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `arrival-correction-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreBookingRepository(db);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seed();
});

describe('FirestoreBookingRepository.correctArrival (OWNER-ANSWERS-2026-12-17)', () => {
  it('writes status, audit, outbox and idempotency together and re-takes nothing', async () => {
    await expect(correct()).resolves.toMatchObject({
      appointmentId: APPOINTMENT,
      replayed: false,
      status: 'confirmed'
    });
    expect((await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']).toBe(
      'confirmed'
    );
    // The slot and the guard entry were never given up, so they are untouched.
    expect((await get(COLLECTIONS.slots, SLOT))?.['reservationId']).toBe(
      APPOINTMENT
    );
    expect(
      (await get(COLLECTIONS.patientBookingGuards, PATIENT))?.[
        'activeAppointmentIds'
      ]
    ).toEqual([APPOINTMENT]);
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(audits.size).toBe(1);
    expect(AuditEventV2Schema.parse(audits.docs[0]?.data())).toMatchObject({
      action: 'appointment_arrival_corrected',
      actorRole: 'manager',
      reasonCode: 'arrival_wrong_patient',
      before: { status: 'arrived', slotId: SLOT },
      after: { status: 'confirmed', slotId: SLOT }
    });
    const jobs = await db.collection(COLLECTIONS.outboxJobs).get();
    expect(jobs.docs.map((doc) => doc.data())).toEqual([
      expect.objectContaining({
        type: 'calendar_projection_requested',
        appointmentId: APPOINTMENT,
        appointmentStatus: 'confirmed'
      })
    ]);
    expect(await count(COLLECTIONS.idempotencyKeys)).toBe(1);
  });

  it('leaves a follow-up pointer that has no source alone', async () => {
    const state = {
      required: true,
      activeFollowUpAppointmentId: APPOINTMENT,
      origin: 'pre_launch',
      updatedAt: STARTS_AT
    };
    await seed({ bookingKind: 'follow_up' });
    await db.collection(COLLECTIONS.followUpState).doc(PATIENT).set(state);
    await correct();
    expect(await get(COLLECTIONS.followUpState, PATIENT)).toEqual(state);
  });

  it('refuses another day and writes nothing', async () => {
    await expect(correct({ requestedAt: NEXT_DAY })).rejects.toMatchObject({
      code: 'TRANSITION_NOT_ALLOWED'
    });
    await expectNothingWritten();
  });

  it.each(['confirmed', 'completed', 'no_show', 'cancelled'])(
    'refuses a %s appointment and writes nothing',
    async (status) => {
      await seed({ status });
      await expect(correct()).rejects.toMatchObject({
        code: 'TRANSITION_NOT_ALLOWED'
      });
      await expectNothingWritten(status);
    }
  );

  it('answers the same request twice with one write, and refuses the key for another reason', async () => {
    await correct();
    await expect(correct()).resolves.toMatchObject({ replayed: true });
    await expect(
      correct({ reasonCode: 'arrival_not_yet_here' })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
    expect(await count(COLLECTIONS.outboxJobs)).toBe(1);
  });

  it('writes once for the same request sent twice at the same time', async () => {
    const results = await Promise.all([correct(), correct()]);
    expect(results.map((result) => result.replayed).sort()).toEqual([
      false,
      true
    ]);
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
  });

  it('puts back the call the arrival closed, once', async () => {
    const contact = {
      revision: 2,
      reason: 'rescheduled',
      openedAt: '2029-12-20T09:00:00.000Z',
      previousStartsAt: '2030-01-09T04:00:00.000Z',
      settledAt: STARTS_AT
    };
    await seed({ contact });
    await db.collection(COLLECTIONS.auditEvents).doc('audit_arrived').set({
      action: 'appointment_arrived',
      resourceId: APPOINTMENT,
      occurredAt: STARTS_AT
    });

    await expect(correct()).resolves.toMatchObject({ contactReopened: true });
    await expect(correct()).resolves.toMatchObject({
      replayed: true,
      contactReopened: true
    });
    const { settledAt: _settled, ...rest } = contact;
    expect(
      (await get(COLLECTIONS.appointments, APPOINTMENT))?.['contact']
    ).toEqual({
      ...rest,
      revision: 3,
      openUntil: '2030-01-09T04:00:00.000Z'
    });
  });
});
