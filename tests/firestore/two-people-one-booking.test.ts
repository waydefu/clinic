import type {
  AppointmentTransition,
  FollowUpDecisionValue,
  SeenAppointment
} from '@beauessence/domain';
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
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { notesAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import { createRbacAppointmentPolicy } from '../../apps/api/src/platform/authorization/rbac-appointment-policy.js';
import {
  AuthorizationDeniedError,
  mapErrorToApiResponse
} from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// 兩個人先後改同一筆，先按的算數，後按的看過再按（OWNER-ANSWERS-2026-12-28）。
const PATIENT = 'patient_seen';
const VISIT = 'appointment_seen';
const NOON = 'slot_20300102_1200';
const LATER = 'slot_20300102_1230';
const LATEST = 'slot_20300102_1300';
const STARTS: Record<string, string> = {
  [NOON]: '2030-01-02T04:00:00.000Z',
  [LATER]: '2030-01-02T04:30:00.000Z',
  [LATEST]: '2030-01-02T05:00:00.000Z'
};
const BEFORE = '2029-12-31T09:00:00.000Z';
const ON_THE_DAY = '2030-01-02T05:30:00.000Z';
const BOOKED: SeenAppointment = { slotId: NOON, status: 'confirmed' };

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;
let keys = 0;

const row = () => db.collection(COLLECTIONS.appointments).doc(VISIT);
const stored = async () => (await row().get()).data();
const everything = async () =>
  JSON.stringify(
    await Promise.all(
      Object.values(COLLECTIONS).map(async (name) =>
        (await db.collection(name).get()).docs.map((item) => [
          item.ref.path,
          item.data()
        ])
      )
    )
  );
const wipe = async () => {
  for (const name of new Set([
    ...Object.values(COLLECTIONS),
    PATIENT_COLLECTIONS.patients
  ]))
    await Promise.all(
      (await db.collection(name).listDocuments()).map((item) => item.delete())
    );
};
async function seed(status = 'confirmed') {
  await wipe();
  await db
    .collection(PATIENT_COLLECTIONS.patients)
    .doc(PATIENT)
    .set({ patientId: PATIENT, phoneDigits: '0900000001' });
  for (const [id, startsAt] of Object.entries(STARTS))
    await db
      .collection(COLLECTIONS.slots)
      .doc(id)
      .set({
        kind: 'initial',
        startsAt,
        ...(id === NOON ? { reservationId: VISIT } : {})
      });
  await row().set({
    slotId: NOON,
    startsAt: STARTS[NOON],
    patientId: PATIENT,
    bookingKind: 'initial',
    status
  });
  await db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc(PATIENT)
    .set({ activeAppointmentIds: [VISIT], updatedAt: BEFORE });
  await db.collection(COLLECTIONS.consultants).doc('consultant_lin').set({
    displayName: '林虛構',
    schemaVersion: 1,
    active: true,
    createdAt: BEFORE,
    updatedAt: BEFORE
  });
  await db.collection(COLLECTIONS.consultants).doc('consultant_chen').set({
    displayName: '陳範例',
    schemaVersion: 1,
    active: true,
    createdAt: BEFORE,
    updatedAt: BEFORE
  });
}

interface Press {
  readonly key?: string;
  readonly at?: string;
  readonly seen?: SeenAppointment;
  readonly expectedPatientId?: string;
}
const context = ({ at = BEFORE, expectedPatientId }: Press) => ({
  ...(expectedPatientId === undefined ? {} : { expectedPatientId }),
  requestedAt: at,
  audit: {
    actorId: 'actor_front_desk_001',
    actorRole: expectedPatientId === undefined ? 'front_desk' : 'patient',
    correlationId: 'corr_seen',
    source: 'api' as const,
    reasonCode: 'created_in_error',
    policyVersion: null
  }
});
const command = ({ key, seen }: Press) => ({
  idempotencyKey: key ?? `press-${String((keys += 1)).padStart(12, '0')}`,
  ...(seen === undefined ? {} : { seen })
});
const change = (transition: AppointmentTransition, press: Press = {}) =>
  repository.transition(
    toTransitionRequest(VISIT, command(press), transition, context(press))
  );
const move = (targetSlotId: string, press: Press = {}) =>
  repository.reschedule(
    toRescheduleRequest(
      VISIT,
      { ...command(press), targetSlotId },
      context(press)
    )
  );
const remove = (press: Press = {}) =>
  repository.deleteAppointment(
    toDeleteRequest(
      VISIT,
      { ...command(press), reasonCode: 'created_in_error' },
      context(press)
    ),
    PASSED_CHECK
  );
const said = (error: unknown, staff = true) =>
  mapErrorToApiResponse(error, 'corr_seen', { staff }).body.error;
const refusal = async (press: Promise<unknown>, staff = true) =>
  said(
    await press.then(
      () => {
        throw new Error('It went through.');
      },
      (error: unknown) => error
    ),
    staff
  );

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `seen-${Date.now()}`
  );
  db = getFirestore(app);
  repository = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});
beforeEach(() => seed());

type Action = readonly [
  name: string,
  from: 'confirmed' | 'arrived',
  press: (press: Press) => Promise<unknown>
];
const ACTIONS: readonly Action[] = [
  ['cancel', 'confirmed', (press) => change('cancel', press)],
  ['move', 'confirmed', (press) => move(LATEST, press)],
  [
    'arrive',
    'confirmed',
    (press) => change('arrive', { at: ON_THE_DAY, ...press })
  ],
  [
    'mark a no-show',
    'confirmed',
    (press) => change('no_show', { at: ON_THE_DAY, ...press })
  ],
  [
    'complete',
    'arrived',
    (press) => change('complete', { at: ON_THE_DAY, ...press })
  ],
  ['delete', 'confirmed', remove]
];

describe.each(ACTIONS)('%s', (_name, from, press) => {
  const seen: SeenAppointment = { slotId: NOON, status: from };

  it('writes nothing after somebody else moved it, and says the new time', async () => {
    await seed(from);
    await db
      .collection(COLLECTIONS.slots)
      .doc(LATER)
      .update({ reservationId: VISIT });
    await row().update({ slotId: LATER, startsAt: STARTS[LATER] });
    const before = await everything();
    expect(await refusal(press({ seen }))).toMatchObject({
      reason: 'APPOINTMENT_CHANGED',
      message: `這筆預約剛被別人改過：現在是 1月2日（三）12:30，${
        from === 'arrived' ? '已到診' : '已約'
      }。請看過再按一次。`
    });
    expect(await everything()).toBe(before);
  });

  it('writes nothing after somebody else changed its status', async () => {
    const now = from === 'arrived' ? 'confirmed' : 'arrived';
    await seed(now);
    const before = await everything();
    expect(await refusal(press({ seen }))).toMatchObject({
      reason: 'APPOINTMENT_CHANGED',
      message: expect.stringContaining(
        now === 'arrived' ? '12:00，已到診。' : '12:00，已約。'
      ) as string
    });
    expect(await everything()).toBe(before);
  });

  it('goes through when only the note and the consultant changed', async () => {
    await seed(from);
    const note = { noteTags: [], noteText: '別人剛寫的備註' };
    await repository.updateNotes({
      appointmentId: VISIT,
      ...note,
      ...context({}),
      idempotency: notesAppointmentIdempotency({
        key: 'note-in-between-0001',
        actorId: 'actor_front_desk_001',
        appointmentId: VISIT,
        ...note
      })
    });
    await row().update({ consultantId: 'consultant_lin' });
    await expect(press({ seen })).resolves.toMatchObject({ replayed: false });
  });

  it('is not compared for a page that does not say what it showed', async () => {
    await seed(from);
    await expect(press({})).resolves.toMatchObject({ replayed: false });
  });

  // 被擋的那一次什麼都沒記：看過再按，同一個送出編號也照新看到的做，而且只做一次。
  it('goes through with the same key once it was seen as it is now', async () => {
    await seed(from);
    await db
      .collection(COLLECTIONS.slots)
      .doc(LATER)
      .update({ reservationId: VISIT });
    await row().update({ slotId: LATER, startsAt: STARTS[LATER] });
    const key = 'seen-then-pressed-01';
    await expect(press({ key, seen })).rejects.toMatchObject({
      reason: 'APPOINTMENT_CHANGED'
    });
    const now = { slotId: LATER, status: from };
    await expect(press({ key, seen: now })).resolves.toMatchObject({
      replayed: false
    });
    const done = await everything();
    await expect(press({ key, seen: now })).resolves.toMatchObject({
      replayed: true
    });
    expect(await everything()).toBe(done);
  });

  // 自己的第一次其實成功了、只是沒收到答案：按「重試」不能說成別人改過。
  it('answers its own retry with the first result', async () => {
    await seed(from);
    const key = 'press-again-000001';
    await expect(press({ key, seen })).resolves.toMatchObject({
      replayed: false
    });
    await expect(press({ key, seen })).resolves.toMatchObject({
      replayed: true
    });
    // The page may have been read again in between and show the new state.
    await expect(
      press({ key, seen: { slotId: LATEST, status: 'cancelled' } })
    ).resolves.toMatchObject({ replayed: true });
  });
});

describe('a patient on their own page', () => {
  const mine = { expectedPatientId: PATIENT, seen: BOOKED };

  it.each([
    ['cancel', () => change('cancel', mine)],
    ['move', () => move(LATEST, mine)]
  ])('%s: is told the new time', async (_name, press) => {
    await move(LATER);
    const before = await everything();
    expect(await refusal(press(), false)).toMatchObject({
      reason: 'APPOINTMENT_CHANGED',
      message: '這筆預約剛改過，現在是 1月2日 12:30。請看過再決定。'
    });
    expect(await everything()).toBe(before);
  });

  it('is told when it was cancelled', async () => {
    await change('cancel');
    expect(await refusal(change('cancel', mine), false)).toMatchObject({
      reason: 'APPOINTMENT_CHANGED',
      message: '這筆預約已經取消了。'
    });
  });

  it('learns nothing about somebody else’s booking', async () => {
    await move(LATER);
    const theirs = { ...mine, expectedPatientId: 'patient_someone_else' };
    for (const press of [change('cancel', theirs), move(LATEST, theirs)])
      await expect(press).rejects.toMatchObject({
        code: 'APPOINTMENT_NOT_FOUND'
      });
  });
});

it('lets only one of two people through at the same moment', async () => {
  for (let round = 0; round < 6; round += 1) {
    await seed();
    const [cancelled, moved] = await Promise.allSettled([
      change('cancel', { seen: BOOKED }),
      move(LATER, { seen: BOOKED })
    ]);
    const lost = [cancelled, moved].filter(
      (result) => result.status === 'rejected'
    );
    expect(lost).toHaveLength(1);
    expect(lost[0]?.reason).toMatchObject({ reason: 'APPOINTMENT_CHANGED' });
    expect(await stored()).toMatchObject(
      cancelled.status === 'fulfilled'
        ? { status: 'cancelled', slotId: NOON }
        : { status: 'confirmed', slotId: LATER }
    );
  }
});

describe('the instruction after a visit', () => {
  type Instruction = {
    readonly decision: FollowUpDecisionValue;
    readonly dueAt: string | null;
  };
  const record = (
    decision: FollowUpDecisionValue,
    seenFollowUp?: Instruction | null
  ) =>
    repository.recordFollowUp(
      toFollowUpRequest(
        VISIT,
        {
          ...command({}),
          decision,
          ...(seenFollowUp === undefined ? {} : { seenFollowUp })
        },
        context({ at: ON_THE_DAY })
      )
    );
  const instruct = (dueAt: string | null) =>
    db.collection(COLLECTIONS.followUps).doc(VISIT).set({
      schemaVersion: 1,
      appointmentId: VISIT,
      patientId: PATIENT,
      decision: 'required',
      dueAt,
      decidedAt: ON_THE_DAY
    });
  beforeEach(() => seed('completed'));

  it('keeps the one recorded meanwhile, and says it', async () => {
    await instruct('2030-10-30T04:15:00.000Z');
    const before = await everything();
    expect(await refusal(record('not_required', null))).toMatchObject({
      reason: 'FOLLOW_UP_CHANGED',
      message: '別人剛登錄：要回診，10月30日 12:15。請看過再決定要不要改。'
    });
    expect(await everything()).toBe(before);
  });

  it('can still be put right when its stored date cannot be read', async () => {
    // The page shows no date for it, and that is what it sends back.
    await instruct('不是日期');
    await expect(
      record('not_required', { decision: 'required', dueAt: null })
    ).resolves.toMatchObject({ decision: 'not_required' });
  });

  it('says that the visit is gone, not that somebody changed the instruction', async () => {
    await instruct(null);
    await row().delete();
    await expect(
      record('not_required', { decision: 'required', dueAt: null })
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
    await db.collection(COLLECTIONS.followUps).doc(VISIT).delete();
    await expect(
      record('not_required', { decision: 'required', dueAt: null })
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
  });

  it('is changed by someone who saw it, by the same answer, and by an older page', async () => {
    const dueAt = '2030-10-30T04:15:00.000Z';
    await instruct(dueAt);
    await expect(
      record('not_required', { decision: 'required', dueAt })
    ).resolves.toMatchObject({ decision: 'not_required' });
    await expect(record('not_required', null)).resolves.toMatchObject({
      decision: 'not_required'
    });
    await expect(record('required')).resolves.toMatchObject({
      decision: 'required'
    });
  });
});

describe('the consultant of a booking', () => {
  // Through the service, which hands the field on.
  const assign = (
    consultantId: string | null,
    seenConsultantId?: string | null
  ) =>
    new AppointmentApplicationService(
      repository,
      { assertCanAssignConsultant: () => Promise.resolve() } as never,
      { next: () => 'id_seen' },
      { nowUtc: () => BEFORE },
      { next: () => 'corr_seen' }
    ).assignConsultant(
      VISIT,
      {
        ...command({}),
        consultantId,
        ...(seenConsultantId === undefined ? {} : { seenConsultantId })
      },
      { actorId: 'actor_front_desk_001', actorRole: 'front_desk' }
    );

  it('stays the one chosen first', async () => {
    await assign('consultant_lin', null);
    const before = await everything();
    expect(await refusal(assign('consultant_chen', null))).toMatchObject({
      reason: 'CONSULTANT_CHANGED'
    });
    expect(await refusal(assign(null, 'consultant_chen'))).toMatchObject({
      reason: 'CONSULTANT_CHANGED'
    });
    expect(await everything()).toBe(before);
  });

  it('may be chosen twice, replaced by someone who saw it, or by an older page', async () => {
    await assign('consultant_lin', null);
    await assign('consultant_lin', null);
    await assign('consultant_chen', 'consultant_lin');
    await assign('consultant_lin');
    expect(await stored()).toMatchObject({ consultantId: 'consultant_lin' });
  });
});

// OWNER-ANSWERS-2026-12-28：備註和預約同時存好，不會只存一半。
describe('the counter note of a staff booking', () => {
  const NOTE = { noteTags: ['same_day'] as const, noteText: '合成櫃台備註' };
  const create = (
    who: { actorId: string; actorRole: string; verifiedPatientId?: string },
    note: { noteTags?: readonly ['same_day']; noteText?: string },
    key = 'booking-idempotency-0901',
    store = new FirestoreBookingRepository(db, {
      syntheticUnpublishedSlots: true
    })
  ) =>
    new AppointmentApplicationService(
      store,
      createRbacAppointmentPolicy((context) => context.actorRole as never),
      { next: () => 'appointment_with_note' },
      { nowUtc: () => BEFORE },
      { next: () => 'corr_note' },
      new FirestorePatientDirectory(db)
    ).create(
      {
        idempotencyKey: key,
        slotId: LATER,
        serviceId: 'service_snoring',
        bookingKind: 'initial',
        ...(who.verifiedPatientId === undefined
          ? { onBehalfPatientId: PATIENT }
          : {}),
        ...(note as object)
      },
      who
    );
  const STAFF = { actorId: 'actor_front_desk_001', actorRole: 'front_desk' };
  const booked = async () =>
    (
      await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_with_note')
        .get()
    ).data();
  beforeEach(async () => {
    await seed('completed');
    await db.collection(COLLECTIONS.patientBookingGuards).doc(PATIENT).delete();
  });

  it('is there as soon as the booking is, and in no audit, job or key', async () => {
    await create(STAFF, NOTE);
    expect(await booked()).toMatchObject(NOTE);
    for (const name of [
      COLLECTIONS.auditEvents,
      COLLECTIONS.outboxJobs,
      COLLECTIONS.idempotencyKeys
    ]) {
      const { docs } = await db.collection(name).get();
      expect(docs).not.toHaveLength(0);
      expect(JSON.stringify(docs.map((item) => item.data()))).not.toContain(
        NOTE.noteText
      );
    }
  });

  it('is not stored when the booking is not', async () => {
    await db
      .collection(COLLECTIONS.slots)
      .doc(LATER)
      .update({ reservationId: 'appointment_other' });
    await expect(create(STAFF, NOTE)).rejects.toMatchObject({
      code: 'SLOT_UNAVAILABLE'
    });
    expect(await booked()).toBeUndefined();
  });

  it('is part of the request: another note under the same key is refused', async () => {
    await create(STAFF, NOTE);
    await expect(create(STAFF, NOTE)).resolves.toMatchObject({
      appointmentId: 'appointment_with_note'
    });
    await expect(
      create(STAFF, { ...NOTE, noteText: '改過的備註' })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(await booked()).toMatchObject(NOTE);
  });

  it('needs the right to write notes, not only to book', async () => {
    const policy = createRbacAppointmentPolicy(
      (context) => context.actorRole as never
    );
    const service = new AppointmentApplicationService(
      new FirestoreBookingRepository(db, { syntheticUnpublishedSlots: true }),
      {
        ...policy,
        assertCanUpdateNotes: () =>
          Promise.reject(new AuthorizationDeniedError())
      },
      { next: () => 'appointment_with_note' },
      { nowUtc: () => BEFORE },
      { next: () => 'corr_note' },
      new FirestorePatientDirectory(db)
    );
    const send = (note: { noteText?: string }) =>
      service.create(
        {
          idempotencyKey: 'booking-idempotency-0902',
          slotId: LATER,
          serviceId: 'service_snoring',
          bookingKind: 'initial',
          onBehalfPatientId: PATIENT,
          ...note
        },
        STAFF
      );
    await expect(send({ noteText: '合成備註' })).rejects.toBeInstanceOf(
      AuthorizationDeniedError
    );
    expect(await booked()).toBeUndefined();
    await expect(send({})).resolves.toMatchObject({
      appointmentId: 'appointment_with_note'
    });
  });

  it('leaves no field when it says nothing', async () => {
    await create(STAFF, { noteText: '  ' });
    expect(await booked()).not.toHaveProperty('noteText');
    expect(await booked()).not.toHaveProperty('noteTags');
  });

  it.each([
    {
      actorId: 'actor_patient',
      actorRole: 'patient',
      verifiedPatientId: PATIENT
    },
    { actorId: 'anonymous', actorRole: 'anonymous' }
  ])('is refused from $actorRole', async (who) => {
    await expect(create(who, { noteText: '' })).rejects.toMatchObject({
      apiCode: 'AUTHORIZATION_DENIED'
    });
    expect(await booked()).toBeUndefined();
  });
});
