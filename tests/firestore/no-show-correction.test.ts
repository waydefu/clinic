import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { toTransitionRequest } from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { correctNoShowIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { DomainReasonError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';
import { resolveEffectiveFollowUpState } from '../../packages/domain/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;

// Wednesday 2030-01-02, 18:00 Taipei; the appointment started at 12:00.
const NOW = '2030-01-02T10:00:00.000Z';
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const SLOT = 'slot_20300102_1200';
const APPOINTMENT = 'appointment_001';
const PATIENT = 'patient_001';

const SCHEDULE = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    }
  ],
  dateExceptions: [],
  blockedTimes: { initial: ['13:00'], follow_up: ['13:15'] }
};

async function wipe(): Promise<void> {
  for (const collection of [...Object.values(COLLECTIONS), 'patients']) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(appointment: Record<string, unknown> = {}): Promise<void> {
  await db.collection(COLLECTIONS.schedules).doc('current').set({
    schemaVersion: 1,
    publishedVersion: 1,
    publishedAt: '2029-12-15T09:00:00.000Z',
    schedule: SCHEDULE
  });
  await db.collection('patients').doc(PATIENT).set({ patientId: PATIENT });
  // A no-show has already released the slot (no reservationId) and the guard.
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT)
    .set({ kind: 'initial', startsAt: STARTS_AT });
  await db
    .collection(COLLECTIONS.appointments)
    .doc(APPOINTMENT)
    .set({
      slotId: SLOT,
      startsAt: STARTS_AT,
      patientId: PATIENT,
      bookingKind: 'initial',
      status: 'no_show',
      ...appointment
    });
}

const correct = (
  patch: {
    key?: string;
    restoreTo?: 'confirmed' | 'arrived';
    requestedAt?: string;
    reasonCode?: string;
  } = {}
) => {
  const key = patch.key ?? 'correct_key_0001';
  const restoreTo = patch.restoreTo ?? 'arrived';
  const reasonCode = patch.reasonCode ?? 'no_show_staff_error';
  return repository.correctNoShow({
    appointmentId: APPOINTMENT,
    restoreTo,
    audit: {
      actorId: 'actor_manager_001',
      actorRole: 'manager',
      correlationId: `corr_${key}`,
      source: 'api',
      reasonCode,
      policyVersion: null
    },
    requestedAt: patch.requestedAt ?? NOW,
    idempotency: correctNoShowIdempotency({
      key,
      actorId: 'actor_manager_001',
      appointmentId: APPOINTMENT,
      restoreTo,
      reasonCode
    })
  });
};

const get = async (collection: string, id: string) =>
  (await db.collection(collection).doc(id).get()).data();
const count = async (collection: string) =>
  (await db.collection(collection).get()).size;

async function expectNothingWritten(): Promise<void> {
  expect((await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']).toBe(
    'no_show'
  );
  expect(
    (await get(COLLECTIONS.slots, SLOT))?.['reservationId']
  ).toBeUndefined();
  expect(await count(COLLECTIONS.auditEvents)).toBe(0);
  expect(await count(COLLECTIONS.outboxJobs)).toBe(0);
  expect(await count(COLLECTIONS.idempotencyKeys)).toBe(0);
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `no-show-correction-${Date.now()}`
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

describe('FirestoreBookingRepository.correctNoShow (C-03)', () => {
  it('re-takes the slot and the guard and writes audit, outbox and idempotency in one go', async () => {
    await expect(correct()).resolves.toMatchObject({
      appointmentId: APPOINTMENT,
      replayed: false,
      status: 'arrived'
    });

    expect((await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']).toBe(
      'arrived'
    );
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
    const event = AuditEventV2Schema.parse(audits.docs[0]?.data());
    expect(event).toMatchObject({
      action: 'appointment_no_show_corrected',
      actorRole: 'manager',
      reasonCode: 'no_show_staff_error',
      before: { status: 'no_show', slotId: SLOT },
      after: { status: 'arrived', slotId: SLOT }
    });
    const jobs = await db.collection(COLLECTIONS.outboxJobs).get();
    expect(jobs.docs.map((doc) => doc.data())).toEqual([
      expect.objectContaining({
        type: 'calendar_projection_requested',
        appointmentId: APPOINTMENT,
        appointmentStatus: 'arrived'
      })
    ]);
    expect(await count(COLLECTIONS.idempotencyKeys)).toBe(1);
  });

  it('keeps the patient’s other unfinished booking in the guard', async () => {
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(PATIENT)
      .set({
        activeAppointmentIds: ['appointment_other'],
        updatedAt: '2030-01-02T01:00:00.000Z'
      });
    await correct({ restoreTo: 'confirmed' });
    expect(
      (await get(COLLECTIONS.patientBookingGuards, PATIENT))?.[
        'activeAppointmentIds'
      ]
    ).toEqual(['appointment_other', APPOINTMENT]);
    expect((await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']).toBe(
      'confirmed'
    );
  });

  it('replays the same key without writing again', async () => {
    await correct();
    await expect(correct()).resolves.toMatchObject({
      replayed: true,
      status: 'arrived'
    });
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
    expect(await count(COLLECTIONS.outboxJobs)).toBe(1);
  });

  it('refuses a slot someone else took and leaves the no-show untouched', async () => {
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT)
      .update({ reservationId: 'appointment_other' });
    await expect(correct()).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    expect((await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']).toBe(
      'no_show'
    );
    expect((await get(COLLECTIONS.slots, SLOT))?.['reservationId']).toBe(
      'appointment_other'
    );
    expect(await count(COLLECTIONS.auditEvents)).toBe(0);
    expect(await count(COLLECTIONS.idempotencyKeys)).toBe(0);
  });

  it('refuses when the patient already holds the maximum unfinished bookings', async () => {
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(PATIENT)
      .set({
        activeAppointmentIds: ['appointment_a', 'appointment_b'],
        updatedAt: '2030-01-02T01:00:00.000Z'
      });
    await expect(correct()).rejects.toMatchObject({
      code: 'DUPLICATE_ACTIVE_BOOKING'
    });
    await expectNothingWritten();
  });

  it('names the grid, not "taken", when the slot is off the published grid', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ slotId: 'slot_20300102_1300' });
    const failure = await correct().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DomainReasonError);
    expect(failure).toMatchObject({ reason: 'SLOT_NOT_ON_GRID' });
    expect(await count(COLLECTIONS.auditEvents)).toBe(0);
  });

  it('refuses another Taipei day', async () => {
    await expect(
      correct({ requestedAt: '2030-01-02T16:30:00.000Z' })
    ).rejects.toMatchObject({ code: 'NO_SHOW_CORRECTION_NOT_SAME_DAY' });
    await expectNothingWritten();
  });

  it('refuses an appointment that is not a no-show', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ status: 'cancelled' });
    await expect(correct()).rejects.toMatchObject({
      code: 'TRANSITION_NOT_ALLOWED'
    });
  });

  it.each(['arrived', 'completed', 'cancellation_requested'] as const)(
    'refuses a %s appointment and writes nothing',
    async (status) => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(APPOINTMENT)
        .update({ status });
      await expect(correct()).rejects.toMatchObject({
        code: 'TRANSITION_NOT_ALLOWED'
      });
      expect(
        (await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']
      ).toBe(status);
      expect(await count(COLLECTIONS.auditEvents)).toBe(0);
      expect(await count(COLLECTIONS.outboxJobs)).toBe(0);
      expect(await count(COLLECTIONS.idempotencyKeys)).toBe(0);
    }
  );

  it('lets exactly one of two concurrent corrections win', async () => {
    const results = await Promise.allSettled([
      correct({ key: 'correct_key_000a' }),
      correct({ key: 'correct_key_000b', restoreTo: 'confirmed' })
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count(COLLECTIONS.auditEvents)).toBe(1);
    expect(
      (await get(COLLECTIONS.patientBookingGuards, PATIENT))?.[
        'activeAppointmentIds'
      ]
    ).toEqual([APPOINTMENT]);
  });

  it('puts a follow-up back as the patient’s active follow-up', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ bookingKind: 'follow_up' });
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT)
      .update({ kind: 'follow_up' });
    // A follow-up slot sits on the :15 grid; the grid fixture offers 12:15.
    await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
      slotId: 'slot_20300102_1215',
      startsAt: '2030-01-02T04:15:00.000Z'
    });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc(PATIENT)
      .set({ required: true, sourceAppointmentId: 'appointment_source_001' });
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_source_001')
      .set({
        patientId: PATIENT,
        bookingKind: 'initial',
        status: 'completed'
      });

    await correct({ restoreTo: 'confirmed' });

    expect(
      (await get(COLLECTIONS.followUpState, PATIENT))?.[
        'activeFollowUpAppointmentId'
      ]
    ).toBe(APPOINTMENT);
    const jobs = await db
      .collection(COLLECTIONS.outboxJobs)
      .where('followUpSourceId', '==', 'appointment_source_001')
      .get();
    expect(jobs.docs.map((doc) => doc.data())).toEqual([
      expect.objectContaining({ appointmentStatus: 'follow_up_scheduled' })
    ]);
  });

  it.each([
    [
      'a decision on another visit',
      { sourceAppointmentId: 'visit_new', sourceFollowUpId: 'visit_new' }
    ],
    ['a round that names no visit', {}]
  ])(
    'puts a follow-up back into the round opened by %s',
    async (_name, source) => {
      const appointments = db.collection(COLLECTIONS.appointments);
      // Made from an earlier visit, then missed; the round moved on since.
      await appointments.doc(APPOINTMENT).update({
        bookingKind: 'follow_up',
        slotId: 'slot_20300102_1215',
        startsAt: '2030-01-02T04:15:00.000Z',
        sourceAppointmentId: 'visit_old',
        sourceFollowUpId: 'visit_old'
      });
      await appointments.doc('visit_new').set({
        patientId: PATIENT,
        bookingKind: 'initial',
        status: 'completed'
      });
      await db
        .collection(COLLECTIONS.followUpState)
        .doc(PATIENT)
        .set({ required: true, ...source });

      await correct({ restoreTo: 'confirmed' });

      expect(
        resolveEffectiveFollowUpState(
          await get(COLLECTIONS.followUpState, PATIENT),
          PATIENT,
          await get(COLLECTIONS.appointments, APPOINTMENT)
        )
      ).toEqual({
        kind: 'resolved',
        state: {
          required: true,
          ...source,
          activeFollowUpAppointmentId: APPOINTMENT
        }
      });
      const { sourceAppointmentId, sourceFollowUpId } =
        (await get(COLLECTIONS.appointments, APPOINTMENT)) ?? {};
      expect({ sourceAppointmentId, sourceFollowUpId }).toEqual(source);
    }
  );

  // 醫師後來改成不需回診：已經約好的那一筆還是同一次約定，誤標爽約要改得回來。
  it('puts a booked follow-up back after the doctor said none is needed', async () => {
    const appointments = db.collection(COLLECTIONS.appointments);
    const source = {
      sourceAppointmentId: 'visit_source',
      sourceFollowUpId: 'visit_source'
    };
    await appointments.doc('visit_source').set({
      patientId: PATIENT,
      bookingKind: 'initial',
      status: 'completed',
      startsAt: '2029-12-01T04:00:00.000Z'
    });
    await appointments.doc(APPOINTMENT).update({
      bookingKind: 'follow_up',
      slotId: 'slot_20300102_1215',
      startsAt: '2030-01-02T04:15:00.000Z',
      ...source
    });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc(PATIENT)
      .set({ required: false, ...source });

    await correct({ restoreTo: 'confirmed' });

    expect(await get(COLLECTIONS.appointments, APPOINTMENT)).toMatchObject({
      status: 'confirmed',
      ...source
    });
    expect(await get(COLLECTIONS.followUpState, PATIENT)).toMatchObject({
      required: false,
      ...source,
      activeFollowUpAppointmentId: APPOINTMENT
    });
    // And the visit goes on as usual.
    for (const transition of ['arrive', 'complete'] as const)
      await repository.transition(
        toTransitionRequest(
          APPOINTMENT,
          { idempotencyKey: `visit_goes_on_${transition}` },
          transition,
          {
            requestedAt: NOW,
            audit: {
              actorId: 'actor_front_desk',
              actorRole: 'front_desk',
              correlationId: 'corr_visit_goes_on',
              source: 'api',
              reasonCode: null,
              policyVersion: null
            }
          }
        )
      );
    expect(
      resolveEffectiveFollowUpState(
        await get(COLLECTIONS.followUpState, PATIENT),
        PATIENT,
        await get(COLLECTIONS.appointments, APPOINTMENT)
      )
    ).toMatchObject({ kind: 'resolved', state: { required: false } });
  });

  it.each([true, false])(
    'refuses a follow-up when another follow-up is already active (required: %s)',
    async (required) => {
      await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
        bookingKind: 'follow_up',
        slotId: 'slot_20300102_1215',
        startsAt: '2030-01-02T04:15:00.000Z'
      });
      await db.collection(COLLECTIONS.followUpState).doc(PATIENT).set({
        required,
        activeFollowUpAppointmentId: 'appointment_follow_up_other'
      });
      await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_follow_up_other')
        .set({
          patientId: PATIENT,
          bookingKind: 'follow_up',
          status: 'confirmed'
        });
      await expect(correct()).rejects.toMatchObject({
        code: 'FOLLOW_UP_ALREADY_SCHEDULED'
      });
      expect(
        (await get(COLLECTIONS.appointments, APPOINTMENT))?.['status']
      ).toBe('no_show');
    }
  );

  it('reports a confirmed follow-up as not a no-show, not as already scheduled', async () => {
    await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
      bookingKind: 'follow_up',
      status: 'confirmed',
      slotId: 'slot_20300102_1215',
      startsAt: '2030-01-02T04:15:00.000Z'
    });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc(PATIENT)
      .set({ required: true, activeFollowUpAppointmentId: APPOINTMENT });
    await expect(correct()).rejects.toMatchObject({
      code: 'TRANSITION_NOT_ALLOWED'
    });
  });

  it('reports a previous-day follow-up no-show as wrong day, not as not entitled', async () => {
    await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
      bookingKind: 'follow_up',
      slotId: 'slot_20300102_1215',
      startsAt: '2030-01-02T04:15:00.000Z'
    });
    await expect(
      correct({ requestedAt: '2030-01-02T16:30:00.000Z' })
    ).rejects.toMatchObject({ code: 'NO_SHOW_CORRECTION_NOT_SAME_DAY' });
  });
});
