import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  AppointmentApplicationService,
  toDeleteRequest,
  toFollowUpRequest,
  toRescheduleRequest,
  toTransitionRequest
} from '../../apps/api/src/appointments/appointment.application-service.js';
import type { AppointmentAuthorizationPolicy } from '../../apps/api/src/appointments/appointment.policy.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreConsultantRepository } from '../../apps/api/src/firestore/consultant.repository.js';
import { FirestoreContactRepository } from '../../apps/api/src/firestore/contact.repository.js';
import { recordContactOutcomeIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import { createRbacAppointmentPolicy } from '../../apps/api/src/platform/authorization/rbac-appointment-policy.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { ListAppointmentsResponseSchema } from '../../packages/contracts/src/appointments.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';
import { MAX_CONTACT_ROWS } from '../../packages/contracts/src/contacts.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// CONTACT-TASKS-2026-12-17. The clock sits inside the booking horizon of the
// 2030 slots below; nothing here depends on when the suite runs.
const NOW = '2029-12-15T09:00:00.000Z';
const LATER = '2030-01-20T04:00:00.000Z';
const APPOINTMENT = 'appointment_001';
const PATIENT = 'patient_001';
const SLOTS = {
  from: ['slot_20300102_1200', '2030-01-02T04:00:00.000Z'],
  a: ['slot_20300102_1230', '2030-01-02T04:30:00.000Z'],
  b: ['slot_20300102_1300', '2030-01-02T05:00:00.000Z'],
  c: ['slot_20300102_1330', '2030-01-02T05:30:00.000Z']
} as const;
const STAFF = { actorId: 'actor_front_desk_001', actorRole: 'front_desk' };
const audit = (reasonCode: string | null = null) => ({
  actorId: STAFF.actorId,
  actorRole: STAFF.actorRole,
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode,
  policyVersion: null
});

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let contacts: FirestoreContactRepository;
let keyNumber = 0;
const key = () =>
  `contact_task_key_${String((keyNumber += 1)).padStart(4, '0')}`;

const reschedule = (
  slot: keyof typeof SLOTS,
  options: { patient?: true; requestedBy?: 'patient' | 'clinic' } = {}
) =>
  bookings.reschedule(
    toRescheduleRequest(
      APPOINTMENT,
      { idempotencyKey: key(), targetSlotId: SLOTS[slot][0] },
      {
        ...(options.patient === true ? { expectedPatientId: PATIENT } : {}),
        ...(options.requestedBy === undefined
          ? {}
          : { changeRequestedBy: options.requestedBy }),
        requestedAt: NOW,
        // What the application service puts there for a declared request.
        audit: audit(
          options.requestedBy === 'patient'
            ? 'change_requested_by_patient'
            : null
        )
      }
    )
  );
const cancel = (options: { patient?: true } = {}) =>
  bookings.transition(
    toTransitionRequest(APPOINTMENT, { idempotencyKey: key() }, 'cancel', {
      ...(options.patient === true ? { expectedPatientId: PATIENT } : {}),
      requestedAt: NOW,
      audit: audit()
    })
  );
const outcome = (
  revision: number,
  value: 'reached' | 'no_answer' | 'call_later' | 'do_not_contact',
  id = APPOINTMENT,
  nextCallOn?: string
) =>
  contacts.recordOutcome({
    target: { kind: 'appointment', id },
    expectedRevision: revision,
    outcome: value,
    ...(nextCallOn === undefined ? {} : { nextCallOn }),
    audit: audit(),
    requestedAt: NOW,
    idempotency: recordContactOutcomeIdempotency({
      key: key(),
      actorId: STAFF.actorId,
      targetKind: 'appointment',
      targetId: id,
      expectedRevision: revision,
      outcome: value,
      ...(nextCallOn === undefined ? {} : { nextCallOn })
    })
  });
const stored = async (id = APPOINTMENT) =>
  (await db.collection(COLLECTIONS.appointments).doc(id).get()).data();
const count = async (collection: string) =>
  (await db.collection(collection).get()).size;

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    PATIENT_COLLECTIONS.patients
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(): Promise<void> {
  await db
    .collection(COLLECTIONS.schedules)
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: NOW,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
          }
        ],
        dateExceptions: [],
        blockedTimes: { initial: [], follow_up: [] }
      }
    });
  for (const [id, startsAt] of Object.values(SLOTS))
    await db
      .collection(COLLECTIONS.slots)
      .doc(id)
      .set({
        kind: 'initial',
        startsAt,
        ...(id === SLOTS.from[0] ? { reservationId: APPOINTMENT } : {})
      });
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    slotId: SLOTS.from[0],
    startsAt: SLOTS.from[1],
    patientId: PATIENT,
    bookingKind: 'initial',
    status: 'confirmed'
  });
  await db.collection(COLLECTIONS.patientBookingGuards).doc(PATIENT).set({
    activeAppointmentId: APPOINTMENT,
    status: 'confirmed',
    updatedAt: '2029-12-01T08:00:00.000Z'
  });
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `contact-tasks-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db);
  contacts = new FirestoreContactRepository(
    db,
    new FirestoreConsultantRepository(db)
  );
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seed();
});

describe('a clinic change opens a contact in the same transaction', () => {
  it('opens one on a reschedule, until the later of the two times', async () => {
    await reschedule('a');
    expect(await stored()).toMatchObject({
      startsAt: SLOTS.a[1],
      contact: {
        revision: 1,
        reason: 'rescheduled',
        previousStartsAt: SLOTS.from[1],
        openUntil: SLOTS.a[1]
      }
    });
    expect(await stored()).not.toHaveProperty('patientRescheduledAt');
    const [row] = (await contacts.list(NOW)).contacts;
    expect(row).toMatchObject({
      target: { kind: 'appointment', id: APPOINTMENT },
      reason: 'rescheduled',
      previousStartsAt: SLOTS.from[1]
    });
  });

  it('keeps one contact over three changes and the first time the patient knew', async () => {
    await reschedule('a');
    await reschedule('b');
    await cancel();
    expect((await stored())?.['contact']).toMatchObject({
      revision: 3,
      reason: 'cancelled',
      previousStartsAt: SLOTS.from[1],
      openUntil: SLOTS.b[1]
    });
    expect((await contacts.list(NOW)).contacts).toHaveLength(1);
  });

  it('opens one for a cancel and carries who asked in the audit event', async () => {
    await cancel();
    expect((await stored())?.['contact']).toMatchObject({
      reason: 'cancelled'
    });
    const events = await db.collection(COLLECTIONS.auditEvents).get();
    expect(
      events.docs.map((doc) => AuditEventV2Schema.parse(doc.data()).reasonCode)
    ).toEqual([null]);
  });

  it('treats a Calendar approval, which runs inside another transaction, as the clinic', async () => {
    await db.runTransaction((transaction) =>
      bookings.reschedule(
        toRescheduleRequest(
          APPOINTMENT,
          { idempotencyKey: key(), targetSlotId: SLOTS.a[0] },
          { requestedAt: NOW, audit: audit() }
        ),
        transaction
      )
    );
    expect((await stored())?.['contact']).toMatchObject({
      reason: 'rescheduled'
    });
  });

  it('leaves no contact and no change when the move itself fails', async () => {
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOTS.b[0])
      .set({ kind: 'initial', startsAt: SLOTS.b[1], reservationId: 'other' });
    const before = await stored();
    await expect(reschedule('b')).rejects.toBeDefined();
    expect(await stored()).toEqual(before);
    expect(await count(COLLECTIONS.auditEvents)).toBe(0);
  });
});

describe('a change the patient asked for opens nothing', () => {
  it('records patientRescheduledAt for their own move and clears it on a staff move', async () => {
    await reschedule('a', { patient: true });
    expect(await stored()).toMatchObject({ patientRescheduledAt: NOW });
    expect(await stored()).not.toHaveProperty('contact');
    await reschedule('b');
    expect(await stored()).not.toHaveProperty('patientRescheduledAt');
    expect(await stored()).toHaveProperty('contact');
  });

  it('opens nothing for a patient cancel', async () => {
    await cancel({ patient: true });
    expect(await stored()).not.toHaveProperty('contact');
  });

  it('ends an open contact when the patient moves or cancels', async () => {
    await reschedule('a');
    await reschedule('b', { patient: true });
    const contact = (await stored())?.['contact'] as Record<string, unknown>;
    expect(contact).toMatchObject({ revision: 2 });
    expect(contact).not.toHaveProperty('openUntil');
    expect((await contacts.list(NOW)).contacts).toEqual([]);
  });

  it('opens nothing when staff say the patient asked', async () => {
    await reschedule('a', { requestedBy: 'patient' });
    expect(await stored()).not.toHaveProperty('contact');
    const event = (await db.collection(COLLECTIONS.auditEvents).get()).docs[0];
    expect(AuditEventV2Schema.parse(event?.data()).reasonCode).toBe(
      'change_requested_by_patient'
    );
  });

  it('lists an unbooked follow-up again when the patient cancels the visit booked after the call', async () => {
    const decidedAt = '2029-12-01T05:00:00.000Z';
    // A follow-up row needs a patient record; nobody can be called without one.
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(PATIENT)
      .set({ name: '合成患者甲', phoneDigits: '0900000001' });
    await db.collection(COLLECTIONS.appointments).doc('visit_001').set({
      slotId: 'slot_20291201_1200',
      startsAt: '2029-12-01T04:00:00.000Z',
      patientId: PATIENT,
      bookingKind: 'initial',
      status: 'completed'
    });
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ bookingKind: 'follow_up' });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc(PATIENT)
      .set({
        required: true,
        sourceAppointmentId: 'visit_001',
        sourceFollowUpId: 'visit_001',
        activeFollowUpAppointmentId: APPOINTMENT,
        updatedAt: '2029-12-02T05:00:00.000Z',
        contact: {
          revision: 1,
          openedAt: decidedAt,
          sourceAppointmentId: 'visit_001',
          sourceFollowUpId: 'visit_001',
          lastOutcome: 'reached',
          lastOutcomeAt: decidedAt,
          settledAt: decidedAt
        }
      });
    expect((await contacts.list(NOW)).contacts).toEqual([]);
    await cancel({ patient: true });
    expect((await contacts.list(NOW)).contacts).toMatchObject([
      {
        target: { kind: 'follow_up', id: PATIENT },
        reason: 'follow_up_unbooked',
        revision: 0,
        openedAt: NOW
      }
    ]);
  });
});

describe('a follow-up registered for a patient from before the system', () => {
  it('is on the list once the booking falls through, and takes a result', async () => {
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(PATIENT)
      .set({ name: '合成患者甲', phoneDigits: '0900000001' });
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ bookingKind: 'follow_up' });
    await db.collection(COLLECTIONS.followUpState).doc(PATIENT).set({
      required: true,
      activeFollowUpAppointmentId: APPOINTMENT,
      origin: 'pre_launch',
      originAppointmentId: APPOINTMENT,
      updatedAt: NOW
    });
    const followUpRows = async () =>
      (await contacts.list(NOW)).contacts.filter(
        (row) => row.target.kind === 'follow_up'
      );
    expect(await followUpRows()).toEqual([]);
    // The patient cancels: the pointer goes, and there is no source visit, so
    // the round hangs on the booking staff made for them.
    await cancel({ patient: true });
    const [row] = await followUpRows();
    expect(await followUpRows()).toMatchObject([
      {
        target: { kind: 'follow_up', id: PATIENT },
        reason: 'follow_up_unbooked',
        revision: 0,
        appointmentId: APPOINTMENT
      }
    ]);
    const reach = () =>
      contacts.recordOutcome({
        target: { kind: 'follow_up', id: PATIENT },
        openedAt: row?.openedAt ?? '',
        expectedRevision: 0,
        outcome: 'reached',
        audit: audit(),
        requestedAt: NOW,
        idempotency: recordContactOutcomeIdempotency({
          key: key(),
          actorId: STAFF.actorId,
          targetKind: 'follow_up',
          targetId: PATIENT,
          openedAt: row?.openedAt ?? '',
          expectedRevision: 0,
          outcome: 'reached'
        })
      });
    const person = db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT);
    await person.update({ archivedAt: NOW });
    await expect(reach()).rejects.toMatchObject({ reason: 'PATIENT_ARCHIVED' });
    await person.update({ archivedAt: null });
    await reach();
    expect(await followUpRows()).toEqual([]);
    expect(
      (await db.collection(COLLECTIONS.followUpState).doc(PATIENT).get()).data()
    ).toMatchObject({
      required: true,
      origin: 'pre_launch',
      contact: { sourceAppointmentId: APPOINTMENT }
    });
    expect(await count(COLLECTIONS.outboxJobs)).toBe(1);
  });
});

// OWNER-ANSWERS-2026-12-28：約好改天再打的留到那一天；診所取消回診、打過電話的，不能寫「還沒打過」。
describe('a call the staff promised or already made', () => {
  const person = () =>
    db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(PATIENT)
      .set({ name: '合成患者甲', phoneDigits: '0900000001' });
  const state = () => db.collection(COLLECTIONS.followUpState).doc(PATIENT);
  const awaitsFollowUp = async () => {
    await person();
    await db.collection(COLLECTIONS.appointments).doc('visit_001').set({
      slotId: 'slot_20291201_1200',
      startsAt: '2029-12-01T04:00:00.000Z',
      patientId: PATIENT,
      bookingKind: 'initial',
      status: 'completed'
    });
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ bookingKind: 'follow_up' });
    await state().set({
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001',
      activeFollowUpAppointmentId: APPOINTMENT,
      updatedAt: '2029-12-02T05:00:00.000Z'
    });
  };

  it('is on the list on the promised day, although the visit is over', async () => {
    await person();
    await cancel();
    await outcome(1, 'call_later', APPOINTMENT, '2030-01-05');
    for (const [now, listed] of [
      ['2030-01-02T06:00:00.000Z', 1],
      ['2030-01-05T02:00:00.000Z', 1],
      ['2030-01-05T16:00:00.000Z', 0]
    ] as const)
      expect((await contacts.list(now)).contacts, now).toHaveLength(listed);
    expect(
      (await contacts.list('2030-01-05T02:00:00.000Z')).contacts[0]
    ).toMatchObject({
      reason: 'cancelled',
      lastOutcome: 'call_later',
      lastOutcomeAt: NOW,
      nextCallOn: '2030-01-05'
    });
  });

  it('is written on the follow-up that takes the place of the cancelled visit', async () => {
    await awaitsFollowUp();
    await cancel();
    expect((await contacts.list(NOW)).contacts).toMatchObject([
      { reason: 'cancelled' }
    ]);
    await outcome(1, 'reached');
    const { contacts: rows } = await contacts.list(NOW);
    expect(rows).toMatchObject([
      {
        target: { kind: 'follow_up', id: PATIENT },
        reason: 'follow_up_unbooked',
        revision: 1,
        lastOutcome: 'reached',
        lastOutcomeAt: NOW
      }
    ]);
    // One call, one audit event; the list takes the next result as usual.
    expect(await count(COLLECTIONS.auditEvents)).toBe(2);
    await contacts.recordOutcome({
      target: { kind: 'follow_up', id: PATIENT },
      openedAt: rows[0]?.openedAt ?? '',
      expectedRevision: 1,
      outcome: 'reached',
      audit: audit(),
      requestedAt: NOW,
      idempotency: recordContactOutcomeIdempotency({
        key: key(),
        actorId: STAFF.actorId,
        targetKind: 'follow_up',
        targetId: PATIENT,
        openedAt: rows[0]?.openedAt ?? '',
        expectedRevision: 1,
        outcome: 'reached'
      })
    });
    expect((await contacts.list(NOW)).contacts).toEqual([]);
  });

  // 按了「不要再聯絡」：同一輪回診不再請員工打，之後有新的事才再列出。
  describe('and the patient asked not to be called', () => {
    const rows = async () =>
      (await contacts.list(NOW)).contacts.map(({ target, reason }) => [
        target.kind,
        target.id,
        reason
      ]);
    beforeEach(async () => {
      await awaitsFollowUp();
      await cancel();
      await outcome(1, 'do_not_contact');
    });

    it('is not on the list again as a follow-up nobody called about', async () => {
      expect(await rows()).toEqual([]);
      // The return visit itself is still wanted.
      expect((await state().get()).data()).toMatchObject({ required: true });
    });

    it('is listed again once the doctor registers the instruction again', async () => {
      await bookings.recordFollowUp(
        toFollowUpRequest(
          'visit_001',
          { idempotencyKey: key(), decision: 'required' },
          { requestedAt: '2029-12-15T10:00:00.000Z', audit: audit() }
        )
      );
      expect(await rows()).toEqual([
        ['follow_up', PATIENT, 'follow_up_unbooked']
      ]);
    });

    it('is listed again once the clinic cancels another booking', async () => {
      const next = 'appointment_002';
      await db.collection(COLLECTIONS.appointments).doc(next).set({
        slotId: SLOTS.b[0],
        startsAt: SLOTS.b[1],
        patientId: PATIENT,
        bookingKind: 'follow_up',
        status: 'confirmed',
        sourceAppointmentId: 'visit_001',
        sourceFollowUpId: 'visit_001'
      });
      await db
        .collection(COLLECTIONS.slots)
        .doc(SLOTS.b[0])
        .update({ reservationId: next });
      await db
        .collection(COLLECTIONS.patientBookingGuards)
        .doc(PATIENT)
        .set({
          activeAppointmentIds: [next],
          updatedAt: '2029-12-15T09:30:00.000Z'
        });
      await state().update({
        activeFollowUpAppointmentId: next,
        updatedAt: '2029-12-15T09:30:00.000Z'
      });
      await bookings.transition(
        toTransitionRequest(next, { idempotencyKey: key() }, 'cancel', {
          requestedAt: '2029-12-15T10:00:00.000Z',
          audit: audit()
        })
      );
      expect(await rows()).toEqual([['appointment', next, 'cancelled']]);
    });
  });

  it('writes nothing for a patient who is not waiting for a follow-up', async () => {
    await awaitsFollowUp();
    await state().update({ required: false });
    await cancel();
    await outcome(1, 'reached');
    expect((await state().get()).data()).not.toHaveProperty('contact');
    expect((await contacts.list(NOW)).contacts).toEqual([]);
  });

  it('keeps the last call when the patient books after it and cancels again', async () => {
    const calledAt = '2029-12-01T05:00:00.000Z';
    await awaitsFollowUp();
    await state().update({
      contact: {
        revision: 1,
        openedAt: calledAt,
        sourceAppointmentId: 'visit_001',
        sourceFollowUpId: 'visit_001',
        lastOutcome: 'reached',
        lastOutcomeAt: calledAt,
        settledAt: calledAt
      }
    });
    await cancel({ patient: true });
    const [row] = (await contacts.list(NOW)).contacts;
    expect(row).toMatchObject({
      reason: 'follow_up_unbooked',
      revision: 0,
      lastOutcome: 'reached',
      lastOutcomeAt: calledAt
    });
  });
});

// OWNER-ANSWERS-2026-12-28：診所改了時間或取消，到看診時間都沒聯絡到，客人也沒來。
describe('the staff list says when nobody reached the patient', () => {
  const AFTER = '2030-01-02T06:00:00.000Z';
  const policy = createRbacAppointmentPolicy(
    (context) => context.actorRole as never
  );
  const listed = async (
    now: string,
    scope: 'clinic' | 'mine' = 'clinic',
    authorization: AppointmentAuthorizationPolicy = policy
  ) => {
    const { response } = await new AppointmentApplicationService(
      bookings,
      authorization,
      { next: () => 'id_contact_list' },
      { nowUtc: () => now },
      { next: () => 'corr_contact_list' },
      new FirestorePatientDirectory(db)
    ).listPage(
      scope,
      scope === 'clinic'
        ? STAFF
        : { actorId: PATIENT, actorRole: 'patient', verifiedPatientId: PATIENT }
    );
    expect(ListAppointmentsResponseSchema.parse(response)).toEqual(response);
    expect(response.appointments).toHaveLength(1);
    return response.appointments[0];
  };
  const missed = async (now: string) => (await listed(now))?.contactMissed;

  it.each([
    ['moved', () => reschedule('a')],
    ['cancelled', () => cancel()]
  ])(
    'once the time of a visit the clinic %s is over',
    async (_name, change) => {
      await change();
      expect(await missed('2030-01-02T03:59:59.000Z')).toBeUndefined();
      // Nobody has tried yet: said all the same, with nothing in it.
      expect(await missed(AFTER)).toEqual({});
      await outcome(1, 'no_answer');
      expect(await missed(AFTER)).toEqual({
        lastOutcome: 'no_answer',
        lastOutcomeAt: NOW
      });
    }
  );

  it('not before the promised day is over', async () => {
    await cancel();
    await outcome(1, 'call_later', APPOINTMENT, '2030-01-05');
    expect(await missed('2030-01-05T15:59:59.000Z')).toBeUndefined();
    expect(await missed('2030-01-05T16:00:00.000Z')).toEqual({
      lastOutcome: 'call_later',
      lastOutcomeAt: NOW
    });
  });

  it('never when the patient was reached, asked for it, or came', async () => {
    expect(await missed(AFTER)).toBeUndefined();
    await reschedule('a');
    for (const status of ['arrived', 'completed']) {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(APPOINTMENT)
        .update({ status });
      expect(await missed(AFTER), status).toBeUndefined();
    }
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ status: 'confirmed' });
    await outcome(1, 'reached');
    expect(await missed(AFTER)).toBeUndefined();
    await reschedule('b');
    await cancel({ patient: true });
    expect(await missed(AFTER)).toBeUndefined();
  });

  it('is not shown to a patient, or without the permission for call results', async () => {
    await reschedule('a');
    expect(await missed(AFTER)).toEqual({});
    expect(await listed(AFTER, 'mine')).not.toHaveProperty('contactMissed');
    for (const more of [
      { mayReadContactResults: () => Promise.resolve(false) },
      { mayReadContactResults: undefined }
    ])
      expect(
        await listed(AFTER, 'clinic', { ...policy, ...more } as never)
      ).not.toHaveProperty('contactMissed');
  });
});

describe('registering a result', () => {
  it('lets only one of two simultaneous results for the same contact win', async () => {
    await reschedule('a');
    const settled = await Promise.allSettled([
      outcome(1, 'no_answer'),
      outcome(1, 'reached')
    ]);
    expect(settled.map((result) => result.status).sort()).toEqual([
      'fulfilled',
      'rejected'
    ]);
    const lost = settled.find((result) => result.status === 'rejected');
    expect((lost as PromiseRejectedResult).reason).toBeInstanceOf(
      ConflictError
    );
    expect(await count(COLLECTIONS.auditEvents)).toBe(2); // the move and the call
    expect((await stored())?.['contact']).toMatchObject({ revision: 2 });
  });

  it('answers an ended contact with a conflict and refuses an archived patient', async () => {
    await reschedule('a');
    await outcome(1, 'reached');
    await expect(outcome(2, 'reached')).rejects.toBeInstanceOf(ConflictError);
    await reschedule('b');
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(PATIENT)
      .set({ name: '合成患者甲', archivedAt: NOW });
    await expect(outcome(3, 'reached')).rejects.toMatchObject({
      reason: 'PATIENT_ARCHIVED'
    });
    expect((await contacts.list(NOW)).contacts).toEqual([]);
  });
});

describe('the list after a long time', () => {
  it('still lists an unbooked follow-up and an unfinished visit weeks later', async () => {
    await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_002')
      .set({ name: '合成患者乙', phoneDigits: '0900000002' });
    await db.collection(COLLECTIONS.appointments).doc('visit_002').set({
      slotId: 'slot_20291201_1200',
      startsAt: '2029-12-01T04:00:00.000Z',
      patientId: 'patient_002',
      bookingKind: 'initial',
      status: 'completed',
      followUpDueAt: '2030-01-10T04:00:00.000Z'
    });
    await db.collection(COLLECTIONS.followUpState).doc('patient_002').set({
      required: true,
      sourceAppointmentId: 'visit_002',
      sourceFollowUpId: 'visit_002',
      updatedAt: '2029-12-01T05:00:00.000Z'
    });
    await reschedule('a');
    const rows = (await contacts.list(LATER)).contacts;
    // The reschedule contact ended by itself when its time passed, and the
    // appointment nobody finished is now the overdue row.
    expect(rows.map((row) => [row.reason, row.target.id]).sort()).toEqual([
      ['follow_up_unbooked', 'patient_002'],
      ['overdue', APPOINTMENT]
    ]);
  });
});

describe('a clinic that has asked many patients to come back', () => {
  const OPENED = '2029-06-01T04:00:00.000Z';
  type Row = Record<string, unknown>;
  const wanted = (id: string, updatedAt: string, contact?: Row): Row => ({
    required: true,
    sourceAppointmentId: `visit_${id}`,
    sourceFollowUpId: `visit_${id}`,
    updatedAt,
    ...(contact === undefined ? {} : { contact })
  });
  const settled = (id: string): Row =>
    wanted(id, OPENED, {
      revision: 1,
      openedAt: OPENED,
      sourceAppointmentId: `visit_${id}`,
      sourceFollowUpId: `visit_${id}`,
      lastOutcome: 'reached',
      lastOutcomeAt: OPENED,
      settledAt: OPENED
    });
  /** Stored states by patient; those with a visit can be listed. */
  async function store(states: Record<string, Row>, visits: string[]) {
    const writer = db.bulkWriter();
    for (const [id, state] of Object.entries(states))
      void writer.set(db.collection(COLLECTIONS.followUpState).doc(id), state);
    for (const id of visits) {
      void writer.set(
        db.collection(COLLECTIONS.appointments).doc(`visit_${id}`),
        {
          patientId: id,
          status: 'completed',
          startsAt: OPENED,
          slotId: 'slot_20290601_1200',
          bookingKind: 'initial'
        }
      );
      void writer.set(db.collection(PATIENT_COLLECTIONS.patients).doc(id), {
        patientId: id,
        name: '合成客人'
      });
    }
    await writer.close();
  }
  const numbered = (count: number, prefix: string) =>
    Array.from(
      { length: count },
      (_, index) => `${prefix}${String(index).padStart(5, '0')}`
    );

  it('still lists a new one after a thousand who were already called', async () => {
    const called = numbered(1_050, 'patient_a');
    await store(
      {
        ...Object.fromEntries(called.map((id) => [id, settled(id)])),
        patient_z_new: wanted('patient_z_new', NOW)
      },
      ['patient_z_new']
    );

    const list = await contacts.list(LATER);

    expect(list.contacts).toMatchObject([
      { target: { kind: 'follow_up', id: 'patient_z_new' } },
      // The unfinished visit every test here starts with.
      { target: { kind: 'appointment', id: APPOINTMENT }, reason: 'overdue' }
    ]);
    expect(list.truncated).toBe(false);
  });

  it('keeps the ones waiting longest when more are open than the list holds', async () => {
    const recent = numbered(MAX_CONTACT_ROWS, 'patient_a');
    await store(
      {
        ...Object.fromEntries(recent.map((id) => [id, wanted(id, NOW)])),
        patient_z_oldest: wanted('patient_z_oldest', OPENED)
      },
      [...recent, 'patient_z_oldest']
    );

    const list = await contacts.list(LATER);

    expect(list.contacts).toHaveLength(MAX_CONTACT_ROWS);
    expect(list.contacts[0]?.target.id).toBe('patient_z_oldest');
    expect(list.truncated).toBe(true);
  });

  it('says so when there are more than one answer may read', async () => {
    const called = numbered(6, 'patient_a');
    await store(
      {
        ...Object.fromEntries(called.map((id) => [id, settled(id)])),
        patient_z_new: wanted('patient_z_new', NOW)
      },
      ['patient_z_new']
    );
    const lines: object[] = [];
    const reading = (limit: number) =>
      new FirestoreContactRepository(
        db,
        new FirestoreConsultantRepository(db),
        { emit: (line) => lines.push(line) },
        { page: 2, limit }
      ).list(LATER);

    expect(await reading(6)).toMatchObject({ truncated: true });
    expect(lines).toMatchObject([{ errorCode: 'CONTACT_LIST_INCOMPLETE' }]);
    // Pages that end exactly on the last row are a complete list.
    lines.length = 0;
    const whole = await reading(8);
    expect(whole.truncated).toBe(false);
    expect(whole.contacts.map((row) => row.target.id)).toContain(
      'patient_z_new'
    );
    expect(lines).toEqual([]);
  });
});

describe('nothing is left behind', () => {
  it('drops the contact with the appointment and with the follow-up state', async () => {
    await reschedule('a');
    await bookings.deleteAppointment(
      toDeleteRequest(
        APPOINTMENT,
        { idempotencyKey: key(), reasonCode: 'created_in_error' },
        { requestedAt: NOW, audit: audit('created_in_error') }
      ),
      PASSED_CHECK
    );
    expect(await stored()).toBeUndefined();
    expect((await contacts.list(NOW)).contacts).toEqual([]);
  });

  it('does not list an archived patient', async () => {
    await reschedule('a');
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ patientArchived: true });
    expect((await contacts.list(NOW)).contacts).toEqual([]);
  });
});
