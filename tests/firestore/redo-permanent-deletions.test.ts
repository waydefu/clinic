import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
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
import {
  opaqueLookupIdentity,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import {
  isFinished,
  readFromDatabase,
  readFromFile,
  redoBookingDeletions,
  redoDeletions
} from '../../scripts/redo-permanent-deletions.mjs';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// OWNER-ANSWERS-2026-12-28：從備份還原後，刪除過的客人會回來，要照原本的紀錄再刪一次。
// 這裡走完整的一趟：備份 → 合併、封存、刪除 → 還原備份 → 重做。
const ARCHIVED_AT = '2030-10-01T00:00:00.000Z';
const DELETED_AT = '2030-10-31T00:00:00.000Z';
const REDONE_AT = '2030-11-05T00:00:00.000Z';
const PERSON = 'patient_redo_person';
const SECOND = 'patient_redo_second';
const OTHER = 'patient_redo_other';
const VISIT = 'appointment_redo_ahead';
const SLOT = 'slot_20301023_1200';
const PHONE = '0900000077';
const BIRTHDAY = '--05-20';
const STAMP = { createdAt: '2030-01-01T00:00:00.000Z' };
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const TOUCHED = [
  PATIENT_COLLECTIONS.patients,
  PATIENT_COLLECTIONS.lookupIndex,
  PATIENT_COLLECTIONS.returnSessions,
  COLLECTIONS.followUpState,
  COLLECTIONS.appointments,
  COLLECTIONS.slots,
  COLLECTIONS.patientBookingGuards,
  COLLECTIONS.phoneBookingGuards,
  COLLECTIONS.followUps,
  COLLECTIONS.outboxJobs,
  COLLECTIONS.auditEvents,
  COLLECTIONS.idempotencyKeys,
  RETENTION_COLLECTIONS.log
];

let app: App;
let db: Firestore;
let repository: FirestoreBusinessRetentionRepository;

type Stored = Record<string, Record<string, unknown>>;
async function everything(): Promise<Stored> {
  const all: Stored = {};
  for (const collection of TOUCHED)
    for (const doc of (await db.collection(collection).get()).docs)
      all[doc.ref.path] = doc.data();
  return all;
}
async function replaceWith(stored: Stored): Promise<void> {
  for (const collection of TOUCHED)
    for (const doc of await db.collection(collection).listDocuments())
      await doc.delete();
  for (const [path, data] of Object.entries(stored))
    await db.doc(path).set(data);
}

const command = (idempotencyKey: string, now: string) => ({
  idempotencyKey,
  patientId: PERSON,
  actorRef: 'a'.repeat(64),
  now,
  scope: 'internal_synthetic' as const,
  policy: POLICY,
  check: PASSED_CHECK
});
const redo = (
  records: Awaited<ReturnType<typeof readFromDatabase>>,
  apply: boolean
) =>
  redoDeletions(repository, records, {
    operator: 'operator_synthetic',
    authorizedBy: 'owner_synthetic',
    now: REDONE_AT,
    apply
  });

/** The backup: two records of one person, a booking ahead, and somebody else. */
async function backup(): Promise<Stored> {
  const index = opaqueLookupIdentity(PHONE, BIRTHDAY);
  await replaceWith({
    [`patients/${PERSON}`]: {
      patientId: PERSON,
      name: '合成患者甲',
      phoneDigits: PHONE,
      birthMonthDay: BIRTHDAY,
      ...STAMP
    },
    [`patients/${SECOND}`]: {
      patientId: SECOND,
      name: '合成患者甲',
      phoneDigits: PHONE,
      birthMonthDay: BIRTHDAY,
      identityReviewRequired: true,
      pendingArchivedPatientIds: [PERSON],
      ...STAMP
    },
    [`patients/${OTHER}`]: {
      patientId: OTHER,
      name: '合成患者乙',
      phoneDigits: '0900000078',
      birthMonthDay: BIRTHDAY,
      ...STAMP
    },
    [`${PATIENT_COLLECTIONS.lookupIndex}/${index}`]: {
      patientIds: [PERSON, SECOND],
      ...STAMP
    },
    [`appointments/${VISIT}`]: {
      patientId: SECOND,
      slotId: SLOT,
      startsAt: '2030-10-23T04:00:00.000Z',
      bookingKind: 'initial',
      status: 'confirmed'
    },
    [`slots/${SLOT}`]: {
      kind: 'initial',
      startsAt: '2030-10-23T04:00:00.000Z',
      reservationId: VISIT
    },
    [`${COLLECTIONS.patientBookingGuards}/${SECOND}`]: {
      activeAppointmentIds: [VISIT],
      updatedAt: STAMP.createdAt
    }
  });
  return everything();
}

/** What happened after the backup: joined, archived, and deleted for good. */
async function deleteThePerson() {
  // Joining needs an archived survivor; the visit is over by then.
  await db.doc(`patients/${PERSON}`).update({
    archivedAt: ARCHIVED_AT,
    archivedByRef: 'a'.repeat(64),
    restorableUntil: DELETED_AT
  });
  await db.doc(`appointments/${VISIT}`).update({ status: 'completed' });
  await db.doc(`${COLLECTIONS.patientBookingGuards}/${SECOND}`).delete();
  await repository.confirmArchivedIdentity({
    ...command('redo-confirm-000001', ARCHIVED_AT),
    provisionalPatientId: SECOND,
    reasonCode: 'duplicate_record'
  });
  await repository.archive(command('redo-archive-000001', ARCHIVED_AT));
  await repository.permanentlyDelete({
    ...command('redo-delete-0000001', DELETED_AT),
    reasonCode: 'patient_request'
  });
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'redo-deletions'
  );
  db = getFirestore(app);
  repository = new FirestoreBusinessRetentionRepository(db);
});
afterAll(async () => {
  await replaceWith({});
  await deleteApp(app);
});
beforeEach(() => replaceWith({}));

it('deletes again both records of a person the restored backup brought back', async () => {
  const stored = await backup();
  await deleteThePerson();
  const records = await readFromDatabase(db);
  // The copy kept outside the database says the same.
  expect(readFromFile(JSON.stringify({ schemaVersion: 1, records }))).toEqual(
    records
  );

  await replaceWith(stored);
  const planned = await redo(records, false);
  expect(planned).toMatchObject({
    applied: false,
    recorded: 1,
    latestRecordAt: DELETED_AT,
    patients: 1,
    layers: { patients: 2, appointments: 1 }
  });
  expect(isFinished(planned)).toBe(false);
  expect(await everything()).toEqual(stored);

  const done = await redo(records, true);
  expect(done).toMatchObject({ patients: 1, held: [], failed: [] });
  expect(isFinished(done)).toBe(true);
  const left = await everything();
  const kept = Object.keys(left).filter(
    (path) => !/^(outbox_jobs|bd_retention_log)\//.test(path)
  );
  expect(kept.sort()).toEqual([`patients/${OTHER}`, `slots/${SLOT}`]);
  expect(left[`patients/${OTHER}`]).toEqual(stored[`patients/${OTHER}`]);
  // Somebody else can book the time again, and the calendar lets go of it.
  expect(left[`slots/${SLOT}`]).not.toHaveProperty('reservationId');
  expect(
    Object.entries(left)
      .filter(([path]) => path.startsWith('outbox_jobs/'))
      .map(([, job]) => job['appointmentId'])
  ).toContain(VISIT);
  const logs = Object.entries(left).filter(([path]) =>
    path.startsWith('bd_retention_log/')
  );
  expect(logs).toHaveLength(2);
  for (const [, log] of logs)
    expect(log).toMatchObject({
      action: 'permanent_delete',
      actorRef: 'operator_synthetic',
      at: REDONE_AT,
      result: { state: 'deleted', authorizedByRef: 'owner_synthetic' }
    });
  expect(JSON.stringify(logs)).not.toMatch(/合成患者|0900000077/);

  // Run again, as after a run that stopped halfway: nothing is done twice.
  expect(await redo(records, true)).toMatchObject({
    patients: 0,
    alreadyGone: 1
  });
  expect(await everything()).toEqual(left);
  // A second restore reads these records too.
  expect(
    (await readFromDatabase(db))
      .map((entry) => (entry as { patientId?: string }).patientId)
      .sort()
  ).toEqual([PERSON, SECOND].sort());
});

it('leaves a person under a legal hold, and says so', async () => {
  const stored = await backup();
  await deleteThePerson();
  const records = await readFromDatabase(db);
  await replaceWith(stored);
  await db.doc(`patients/${PERSON}`).update({ legalHold: true });
  const before = await everything();
  const result = await redo(records, true);
  // Joined only after the backup, so the restored records do not know each
  // other: neither goes while one of them is held.
  expect(result).toMatchObject({ patients: 0, held: [PERSON, SECOND] });
  expect(isFinished(result)).toBe(false);
  expect(await everything()).toEqual(before);
});

// 還原後診所又替這位客人動過預約：不能照舊紀錄刪掉，要人來看。
it.each([
  ['changed', { updatedAt: '2030-11-02T00:00:00.000Z' }],
  ['made', { createdAt: '2030-11-02T00:00:00.000Z' }],
  ['unreadably changed', { updatedAt: 'soon' }]
])(
  'keeps a person whose booking was %s after the deletion, and says so',
  async (_name, change) => {
    const stored = await backup();
    await deleteThePerson();
    const records = await readFromDatabase(db);
    await replaceWith(stored);
    await db.doc(`appointments/${VISIT}`).update(change);
    const before = await everything();
    for (const apply of [false, true]) {
      const result = await redo(records, apply);
      expect(result).toMatchObject({
        patients: 0,
        changed: [PERSON, SECOND],
        failed: []
      });
      expect(isFinished(result)).toBe(false);
    }
    expect(await everything()).toEqual(before);
  }
);

describe('a booking that was deleted by itself', () => {
  const bookings = () => new FirestoreBookingRepository(db);
  /** The backup, the deletion after it, its record, and the restore. */
  async function deletedThenRestored() {
    const stored = await backup();
    await bookings().deleteAppointment(
      toDeleteRequest(
        VISIT,
        {
          idempotencyKey: 'delete-visit-000001',
          reasonCode: 'created_in_error'
        },
        {
          requestedAt: ARCHIVED_AT,
          audit: {
            actorId: 'actor_manager',
            actorRole: 'manager',
            correlationId: 'corr_delete',
            source: 'api',
            reasonCode: 'created_in_error',
            policyVersion: null
          }
        }
      ),
      PASSED_CHECK
    );
    const records = await readFromDatabase(db);
    expect(readFromFile(JSON.stringify({ schemaVersion: 1, records }))).toEqual(
      records
    );
    await replaceWith(stored);
    return { stored, records };
  }
  const again = (
    records: Awaited<ReturnType<typeof readFromDatabase>>,
    apply: boolean
  ) =>
    redoBookingDeletions(bookings(), records, {
      operator: 'operator_synthetic',
      authorizedBy: 'owner_synthetic',
      now: REDONE_AT,
      apply
    });

  it('goes again, its time is free, and the patient stays', async () => {
    const { stored, records } = await deletedThenRestored();
    const planned = await again(records, false);
    expect(planned).toMatchObject({ recorded: 1, bookings: 1 });
    expect(isFinished(planned)).toBe(false);
    expect(await everything()).toEqual(stored);

    expect(isFinished(await again(records, true))).toBe(true);
    const left = await everything();
    expect(left).not.toHaveProperty([`appointments/${VISIT}`]);
    expect(left[`slots/${SLOT}`]).not.toHaveProperty('reservationId');
    expect(left[`patients/${SECOND}`]).toEqual(stored[`patients/${SECOND}`]);
    const events = Object.entries(left).filter(([path]) =>
      path.startsWith(`${COLLECTIONS.auditEvents}/`)
    );
    expect(events.map(([, event]) => event)).toMatchObject([
      {
        action: 'appointment_deleted',
        resourceId: VISIT,
        occurredAt: REDONE_AT,
        actorId: 'operator_synthetic',
        correlationId: 'redo_owner_synthetic',
        reasonCode: 'created_in_error'
      }
    ]);
    // Again, and after a second restore: from the new record as well.
    expect(await again(records, true)).toMatchObject({
      bookings: 0,
      alreadyGone: 1
    });
    expect(await readFromDatabase(db)).toMatchObject([
      { action: 'appointment_deleted', appointmentId: VISIT }
    ]);
  });

  it.each([
    ['held', 'held', { [`patients/${SECOND}`]: { legalHold: true } }],
    [
      'changed since',
      'changed',
      { [`appointments/${VISIT}`]: { updatedAt: '2030-10-02T00:00:00.000Z' } }
    ]
  ])('stays when it is %s, in a rehearsal too', async (_name, list, change) => {
    const { records } = await deletedThenRestored();
    for (const [path, data] of Object.entries(change))
      await db.doc(path).update(data);
    const before = await everything();
    for (const apply of [false, true]) {
      const result = await again(records, apply);
      expect(result).toMatchObject({ bookings: 0, [list]: [VISIT] });
      expect(isFinished(result)).toBe(false);
    }
    expect(await everything()).toEqual(before);
  });
});
