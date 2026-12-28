import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type Firestore
} from 'firebase-admin/firestore';
import type { ApiErrorReason } from '@beauessence/contracts';
import {
  calendarEventIdForAppointment,
  resolveApprovedBusinessDeliveryPolicy,
  type BookingRequest
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCalendar } from '../../apps/worker/src/calendar-port.js';
import { FirestoreCalendarTitleSource } from '../../apps/worker/src/calendar-title-source.js';
import { OutboxProcessor } from '../../apps/worker/src/outbox-processor.js';
import { FirestoreBusinessExportRepository } from '../../apps/api/src/firestore/business-delivery-export.repository.js';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  FirestoreBusinessRetentionRepository,
  RETENTION_COLLECTIONS,
  type ConfirmArchivedIdentityCommand
} from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import {
  toFollowUpRequest,
  toTransitionRequest
} from '../../apps/api/src/appointments/appointment.application-service.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  opaqueLookupIdentity,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  ConflictError,
  mapErrorToApiResponse
} from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { BusinessRetentionLogRecordSchema } from '../../packages/contracts/src/business-delivery-storage.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

// CP-05 stage 2b: a manager confirms that a flagged provisional patient is the
// archived patient who returned. Synthetic data only; the whole relink is one
// transaction, nothing is deleted, and every stale input fails closed.
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const MANAGER_REF = 'c'.repeat(64);
const PHONE = '0900000601';
const NAME = '合成患者乙';
const ARCHIVE_AT = '2029-12-10T09:00:00.000Z';
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';
const CONFIRM_NOW = '2029-12-20T00:00:00.000Z';
const SLOT_ID = 'slot_20300102_1200';
const OTHER_SLOT_ID = 'slot_20300102_1230';
const OLD_ID = 'patient_relink_archived_old';
const PENDING_ID = 'patient_relink_pending_new';
const OLD_APPOINTMENT_ID = 'appointment_relink_old';
const NEW_APPOINTMENT_ID = 'appointment_relink_new';
const SECOND_APPOINTMENT_ID = 'appointment_relink_second';
const CONFIRM_KEY = 'confirm-identity-key-0001';

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let retention: FirestoreBusinessRetentionRepository;
let directory: FirestorePatientDirectory;

const identity = {
  name: NAME,
  phone: PHONE,
  birthDate: '--02-29',
  nationality: 'domestic' as const,
  privacyConsent: true as const
};
const LOOKUP_ID = opaqueLookupIdentity(PHONE, identity.birthDate);

function confirmCommand(
  overrides: Partial<ConfirmArchivedIdentityCommand> = {}
): ConfirmArchivedIdentityCommand {
  return {
    idempotencyKey: CONFIRM_KEY,
    patientId: OLD_ID,
    provisionalPatientId: PENDING_ID,
    reasonCode: 'duplicate_record',
    actorRef: MANAGER_REF,
    now: CONFIRM_NOW,
    scope: 'internal_synthetic',
    policy: POLICY,
    ...overrides
  };
}

function bookingRequest(input: {
  readonly patientId: string;
  readonly appointmentId: string;
  readonly slotId?: string;
  readonly idempotencyKey: string;
}): BookingRequest {
  const request: Omit<BookingRequest, 'idempotency'> = {
    appointmentId: input.appointmentId,
    slotId: input.slotId ?? SLOT_ID,
    patientId: input.patientId,
    bookingKind: 'initial',
    itemId: 'service_snoring',
    audit: {
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      correlationId: `corr_${input.idempotencyKey}`,
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: REQUESTED_AT
  };
  return {
    ...request,
    idempotency: createAppointmentIdempotency({
      key: input.idempotencyKey,
      actorId: request.audit.actorId,
      patientId: request.patientId,
      slotId: request.slotId,
      bookingKind: request.bookingKind,
      itemId: request.itemId
    })
  };
}

const COLLECTION_NAMES = [
  ...Object.values(COLLECTIONS),
  PATIENT_COLLECTIONS.patients,
  PATIENT_COLLECTIONS.lookupIndex,
  PATIENT_COLLECTIONS.returnSessions,
  RETENTION_COLLECTIONS.log
];

async function snapshotAll(): Promise<Record<string, unknown>> {
  const state: Record<string, unknown> = {};
  for (const collection of COLLECTION_NAMES) {
    const snapshot = await db.collection(collection).get();
    state[collection] = Object.fromEntries(
      snapshot.docs.map((document) => [document.id, document.data()])
    );
  }
  return state;
}

async function wipe(): Promise<void> {
  for (const collection of COLLECTION_NAMES) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seedSlots(): Promise<void> {
  await db.collection(COLLECTIONS.slots).doc(SLOT_ID).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z'
  });
  await db.collection(COLLECTIONS.slots).doc(OTHER_SLOT_ID).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:30:00.000Z'
  });
}

/** An archived patient with one old completed visit, as the archive job leaves it. */
async function seedArchivedOld(
  beforeArchive?: () => Promise<unknown>
): Promise<void> {
  await directory.resolveFromIntake(
    identity,
    '2027-12-10T09:00:00.000Z',
    () => OLD_ID
  );
  await db.collection(COLLECTIONS.appointments).doc(OLD_APPOINTMENT_ID).set({
    patientId: OLD_ID,
    slotId: 'slot_20281201_1200',
    bookingKind: 'initial',
    status: 'completed',
    startsAt: '2028-12-01T04:00:00.000Z'
  });
  await beforeArchive?.();
  await retention.archive({
    check: PASSED_CHECK,
    idempotencyKey: 'archive-relink-old-0001',
    patientId: OLD_ID,
    actorRef: MANAGER_REF,
    now: ARCHIVE_AT,
    scope: 'internal_synthetic',
    policy: POLICY
  });
}

/** Archived old record plus a flagged provisional record with one booking. */
async function seedFlagged(
  beforeArchive?: () => Promise<unknown>
): Promise<void> {
  await seedArchivedOld(beforeArchive);
  const prepared = await directory.prepareIntake(
    identity,
    REQUESTED_AT,
    () => PENDING_ID
  );
  await bookings.reserve(
    bookingRequest({
      patientId: PENDING_ID,
      appointmentId: NEW_APPOINTMENT_ID,
      idempotencyKey: 'booking-relink-new-0001'
    }),
    prepared
  );
}

function patientDoc(id: string) {
  return db.collection(PATIENT_COLLECTIONS.patients).doc(id);
}

async function patientData(id: string): Promise<Record<string, unknown>> {
  const snapshot = await patientDoc(id).get();
  expect(snapshot.exists).toBe(true);
  return snapshot.data() ?? {};
}

async function appointmentData(id: string): Promise<Record<string, unknown>> {
  return (
    (await db.collection(COLLECTIONS.appointments).doc(id).get()).data() ?? {}
  );
}

/**
 * A confirm that must fail closed: error type, the reason staff are told (none
 * for a change made meanwhile, which a refresh shows) and byte-identical state.
 */
async function expectRejectedUnchanged(
  command: ConfirmArchivedIdentityCommand,
  reason?: ApiErrorReason,
  errorName = 'ConflictError'
): Promise<void> {
  const before = await snapshotAll();
  const error: unknown = await retention.confirmArchivedIdentity(command).then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  expect(error).toMatchObject({ name: errorName });
  expect((error as { reason?: ApiErrorReason }).reason).toBe(reason);
  expect(await snapshotAll()).toEqual(before);
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `patient-identity-relink-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
  retention = new FirestoreBusinessRetentionRepository(db);
  directory = new FirestorePatientDirectory(db);
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seedSlots();
});

describe('manager-confirmed archived identity restore and relink', () => {
  it('joins a booking whose phone was typed with the country code, and finds the patient under both forms afterwards', async () => {
    await seedArchivedOld();
    const coded = {
      ...identity,
      phone: `+886${PHONE.slice(1)}`,
      nationality: 'foreign' as const
    };
    const prepared = await directory.prepareIntake(
      coded,
      REQUESTED_AT,
      () => PENDING_ID
    );
    await bookings.reserve(
      bookingRequest({
        patientId: PENDING_ID,
        appointmentId: NEW_APPOINTMENT_ID,
        idempotencyKey: 'booking-relink-new-0001'
      }),
      prepared
    );
    expect(await patientData(PENDING_ID)).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [OLD_ID]
    });

    await retention.confirmArchivedIdentity(confirmCommand());

    expect(await appointmentData(NEW_APPOINTMENT_ID)).toMatchObject({
      patientId: OLD_ID
    });
    for (const typed of [identity, coded])
      await expect(
        directory.prepareIntake(typed, CONFIRM_NOW, () => 'patient_unexpected')
      ).resolves.toMatchObject({ patientId: OLD_ID });
  });

  it('restores the archived record, moves the bookings and retires the provisional record in one step', async () => {
    await seedFlagged();
    await db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .doc('rs_relink_pending')
      .set({
        patientId: PENDING_ID,
        createdAt: REQUESTED_AT,
        expiresAt: '2030-12-31T00:00:00.000Z'
      });
    await expect(
      directory.readReturnSession('rs_relink_pending', CONFIRM_NOW)
    ).resolves.toBe(PENDING_ID);

    await expect(
      retention.confirmArchivedIdentity(confirmCommand())
    ).resolves.toEqual({
      patientId: OLD_ID,
      provisionalPatientId: PENDING_ID,
      state: 'active'
    });

    const restored = await patientData(OLD_ID);
    expect(restored).toMatchObject({ name: NAME, updatedAt: CONFIRM_NOW });
    for (const field of ['archivedAt', 'archivedByRef', 'restorableUntil']) {
      expect(restored).not.toHaveProperty(field);
    }
    const retired = await patientData(PENDING_ID);
    expect(retired).toMatchObject({
      archivedAt: CONFIRM_NOW,
      archivedByRef: MANAGER_REF,
      retiredIntoPatientId: OLD_ID
    });
    for (const field of [
      'identityReviewRequired',
      'pendingArchivedPatientIds'
    ]) {
      expect(retired).not.toHaveProperty(field);
    }

    expect(await appointmentData(NEW_APPOINTMENT_ID)).toMatchObject({
      patientId: OLD_ID
    });
    expect(await appointmentData(NEW_APPOINTMENT_ID)).not.toHaveProperty(
      'identityReviewRequired'
    );
    expect(await appointmentData(OLD_APPOINTMENT_ID)).not.toHaveProperty(
      'patientArchived'
    );
    // The booking guard follows the bookings; nothing is left under the old id.
    const guards = db.collection(COLLECTIONS.patientBookingGuards);
    expect((await guards.doc(OLD_ID).get()).data()).toMatchObject({
      activeAppointmentIds: [NEW_APPOINTMENT_ID]
    });
    expect((await guards.doc(PENDING_ID).get()).exists).toBe(false);
    expect(
      (
        await db
          .collection(PATIENT_COLLECTIONS.lookupIndex)
          .doc(LOOKUP_ID)
          .get()
      ).data()?.['patientIds']
    ).toEqual([OLD_ID]);

    // Audit: manager actor and reason, opaque ids only, no contact or name.
    const logs = await db.collection(RETENTION_COLLECTIONS.log).get();
    const entry = logs.docs.find((document) =>
      document.id.startsWith('confirm_identity_')
    );
    expect(entry?.data()).toMatchObject({
      action: 'confirm_identity',
      patientId: OLD_ID,
      actorRef: MANAGER_REF,
      reasonCode: 'duplicate_record',
      at: CONFIRM_NOW,
      result: {
        patientId: OLD_ID,
        provisionalPatientId: PENDING_ID,
        state: 'active'
      }
    });
    const logJson = JSON.stringify(entry?.data());
    expect(logJson).not.toContain(NAME);
    expect(logJson).not.toContain(PHONE);
    // Nothing is deleted, and no archive reference reaches the outbox.
    expect((await patientDoc(PENDING_ID).get()).exists).toBe(true);
    const outbox = JSON.stringify(
      (await db.collection(COLLECTIONS.outboxJobs).get()).docs.map((document) =>
        document.data()
      )
    );
    expect(outbox).not.toContain(OLD_ID);
    expect(outbox).not.toContain(PENDING_ID);
    // Only the booking of this return is re-added; the old history is not.
    const restoreJobs = (await db.collection(COLLECTIONS.outboxJobs).get()).docs
      .filter((document) => document.id.includes('_ret_restore_'))
      .map((document) => document.data());
    expect(restoreJobs.map((job) => job['appointmentId'])).toEqual([
      NEW_APPOINTMENT_ID
    ]);
    expect(restoreJobs[0]).toMatchObject({ retentionOperation: 'restore' });

    // Staff list and patient-side reads follow the restored record only.
    const { records: listed } = await directory.listClinic(10);
    expect(listed.map((row) => row.appointmentId)).toEqual([
      OLD_APPOINTMENT_ID,
      NEW_APPOINTMENT_ID
    ]);
    expect(JSON.stringify(listed)).not.toContain('identityReviewRequired');
    expect(
      (await directory.listByPatient(OLD_ID, 10)).records.map(
        (row) => row.appointmentId
      )
    ).toEqual([OLD_APPOINTMENT_ID, NEW_APPOINTMENT_ID]);
    const { records: pendingRows } = await directory.listByPatient(
      PENDING_ID,
      10
    );
    expect(pendingRows).toEqual([]);
    // The old provisional return session no longer authorizes anything.
    await expect(
      directory.readReturnSession('rs_relink_pending', CONFIRM_NOW)
    ).resolves.toBeUndefined();

    // A later booking by the same person reuses the restored record, unflagged.
    const next = await directory.prepareIntake(identity, REQUESTED_AT, () => {
      throw new Error('must not allocate another identity');
    });
    expect(next.patientId).toBe(OLD_ID);
    // One appointment ahead per phone (OR-22): the moved one is over first.
    await db
      .collection(COLLECTIONS.appointments)
      .doc(NEW_APPOINTMENT_ID)
      .update({ status: 'completed' });
    await bookings.reserve(
      bookingRequest({
        patientId: OLD_ID,
        appointmentId: SECOND_APPOINTMENT_ID,
        slotId: OTHER_SLOT_ID,
        idempotencyKey: 'booking-relink-second-0001'
      }),
      next
    );
    expect(await appointmentData(SECOND_APPOINTMENT_ID)).not.toHaveProperty(
      'identityReviewRequired'
    );
  });

  it('keeps another patient out of the restored history', async () => {
    await seedFlagged();
    await directory.resolveFromIntake(
      { ...identity, phone: '0900000699', name: '合成患者丙' },
      REQUESTED_AT,
      () => 'patient_relink_unrelated'
    );
    await db
      .collection(PATIENT_COLLECTIONS.returnSessions)
      .doc('rs_relink_unrelated')
      .set({
        patientId: 'patient_relink_unrelated',
        createdAt: REQUESTED_AT,
        expiresAt: '2030-12-31T00:00:00.000Z'
      });
    await retention.confirmArchivedIdentity(confirmCommand());
    await expect(
      directory.readReturnSession('rs_relink_unrelated', CONFIRM_NOW)
    ).resolves.toBe('patient_relink_unrelated');
    expect(
      (await directory.listByPatient('patient_relink_unrelated', 10)).records
    ).toEqual([]);
  });

  it('replays the same command once and rejects reused or repeated keys', async () => {
    await seedFlagged();
    const first = await retention.confirmArchivedIdentity(confirmCommand());
    const after = await snapshotAll();
    await expect(
      retention.confirmArchivedIdentity(confirmCommand())
    ).resolves.toEqual(first);
    expect(await snapshotAll()).toEqual(after);
    const logs = await db.collection(RETENTION_COLLECTIONS.log).get();
    expect(
      logs.docs.filter((document) =>
        document.id.startsWith('confirm_identity_')
      )
    ).toHaveLength(1);
    // Same key, different content: refused. New key after completion: refused.
    await expect(
      retention.confirmArchivedIdentity(confirmCommand({ reasonCode: 'other' }))
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      retention.confirmArchivedIdentity(
        confirmCommand({ idempotencyKey: 'confirm-identity-key-0002' })
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await snapshotAll()).toEqual(after);
  });

  it('does not bypass the existing refusal of a second active identity', async () => {
    await seedFlagged();
    await expect(
      retention.restore({
        idempotencyKey: 'restore-relink-old-0001',
        patientId: OLD_ID,
        actorRef: MANAGER_REF,
        now: CONFIRM_NOW,
        scope: 'internal_synthetic',
        policy: POLICY
      })
    ).rejects.toMatchObject({
      name: 'ConflictError',
      reason: 'PATIENT_ACTIVE_RECORD_EXISTS'
    });
    expect(await patientData(OLD_ID)).toHaveProperty('archivedAt');
  });

  it('never restores the retired provisional record', async () => {
    await seedFlagged();
    await retention.confirmArchivedIdentity(confirmCommand());
    await expect(
      retention.restore({
        idempotencyKey: 'restore-relink-retired-1',
        patientId: PENDING_ID,
        actorRef: MANAGER_REF,
        now: CONFIRM_NOW,
        scope: 'internal_synthetic',
        policy: POLICY
      })
    ).rejects.toMatchObject({
      name: 'ConflictError',
      reason: 'PATIENT_RECORD_MERGED'
    });
    expect(await patientData(PENDING_ID)).toHaveProperty(
      'retiredIntoPatientId',
      OLD_ID
    );
  });

  it('moves follow-up records and the follow-up state with the bookings', async () => {
    await seedFlagged();
    await db.collection(COLLECTIONS.followUps).doc(NEW_APPOINTMENT_ID).set({
      schemaVersion: 1,
      appointmentId: NEW_APPOINTMENT_ID,
      patientId: PENDING_ID,
      decision: 'required',
      dueAt: null,
      decidedAt: REQUESTED_AT
    });
    await db
      .collection(COLLECTIONS.followUpState)
      .doc(PENDING_ID)
      .set({
        required: true,
        sourceAppointmentId: NEW_APPOINTMENT_ID,
        updatedAt: REQUESTED_AT,
        contact: {
          revision: 1,
          openedAt: REQUESTED_AT,
          lastOutcome: 'do_not_contact'
        }
      });
    await retention.confirmArchivedIdentity(confirmCommand());
    expect(
      (
        await db.collection(COLLECTIONS.followUps).doc(NEW_APPOINTMENT_ID).get()
      ).data()
    ).toMatchObject({ patientId: OLD_ID });
    const states = db.collection(COLLECTIONS.followUpState);
    const survivor = (await states.doc(OLD_ID).get()).data();
    expect(survivor).toMatchObject({
      required: true,
      sourceAppointmentId: NEW_APPOINTMENT_ID,
      contact: { revision: 1, lastOutcome: 'do_not_contact' }
    });
    // Same round as before the merge, so the finished contact is not reopened.
    expect(survivor?.contact.openedAt).toBe(survivor?.updatedAt);
    expect((await states.doc(PENDING_ID).get()).exists).toBe(false);
  });
});

// OWNER-ANSWERS-2026-12-28：留下來的紀錄用客人這次填的姓名；操作紀錄只記有換過。
describe('the name after the confirmation', () => {
  const RENAMED = '合成患者乙新名';
  const logged = async () =>
    (
      await db
        .collection(RETENTION_COLLECTIONS.log)
        .where('action', '==', 'confirm_identity')
        .get()
    ).docs.map((entry) => entry.data());

  it.each([
    ['another name', RENAMED],
    // 只差空格也是畫面上看得到的不同：留客人這次填的寫法。
    ['only a space apart', '合成 患者乙']
  ])('is what the patient gave this time: %s', async (_name, given) => {
    await seedFlagged();
    await patientDoc(PENDING_ID).update({ name: given });
    const first = await retention.confirmArchivedIdentity(confirmCommand());
    expect(await patientData(OLD_ID)).toMatchObject({ name: given });
    const entries = await logged();
    expect(entries).toHaveLength(1);
    expect(BusinessRetentionLogRecordSchema.parse(entries[0])).toMatchObject({
      nameReplaced: true
    });
    expect(JSON.stringify(entries)).not.toMatch(/合成/);
    // Sent again: the same answer, and still the one entry.
    await expect(
      retention.confirmArchivedIdentity(confirmCommand())
    ).resolves.toEqual(first);
    expect(await logged()).toEqual(entries);
  });

  it('finds the same record the next time it is given', async () => {
    await seedFlagged();
    await patientDoc(PENDING_ID).update({ name: RENAMED });
    await retention.confirmArchivedIdentity(confirmCommand());
    const next = await directory.prepareIntake(
      { ...identity, name: RENAMED },
      CONFIRM_NOW,
      () => 'patient_relink_never_made'
    );
    expect(next.patientId).toBe(OLD_ID);
  });

  it.each([
    ['is the same', NAME],
    ['is not on the new record', FieldValue.delete()]
  ])('says nothing in the log when it %s', async (_name, given) => {
    await seedFlagged();
    await patientDoc(PENDING_ID).update({ name: given });
    await retention.confirmArchivedIdentity(confirmCommand());
    expect(await patientData(OLD_ID)).toMatchObject({ name: NAME });
    const [entry] = await logged();
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty('nameReplaced');
  });
});

// OWNER-ANSWERS-2026-12-28：合併以後，沒處理完的不能不見。
describe('what is not settled yet stays with the patient', () => {
  const states = () => db.collection(COLLECTIONS.followUpState);
  const state = (id: string, more: Record<string, unknown>) =>
    states()
      .doc(id)
      .set({ required: false, updatedAt: REQUESTED_AT, ...more });
  const EARLIER = '2029-12-14T09:00:00.000Z';
  const survivor = async () => {
    await retention.confirmArchivedIdentity(confirmCommand());
    expect((await states().doc(PENDING_ID).get()).exists).toBe(false);
    return (await states().doc(OLD_ID).get()).data();
  };

  it('keeps the only follow-up in force: the new record', async () => {
    await seedFlagged();
    await state(OLD_ID, { sourceAppointmentId: OLD_APPOINTMENT_ID });
    await state(PENDING_ID, {
      required: true,
      sourceAppointmentId: NEW_APPOINTMENT_ID,
      updatedAt: EARLIER,
      contact: { revision: 2, openedAt: EARLIER, lastOutcome: 'no_answer' }
    });
    expect(await survivor()).toEqual({
      required: true,
      sourceAppointmentId: NEW_APPOINTMENT_ID,
      updatedAt: CONFIRM_NOW,
      // The same round of calls as before the merge.
      contact: { revision: 2, openedAt: CONFIRM_NOW, lastOutcome: 'no_answer' }
    });
  });

  it('keeps the only follow-up in force: the archived record', async () => {
    await seedFlagged();
    const kept = {
      required: true,
      sourceAppointmentId: OLD_APPOINTMENT_ID,
      updatedAt: EARLIER,
      contact: { revision: 1, openedAt: EARLIER }
    };
    await state(OLD_ID, kept);
    await state(PENDING_ID, { sourceAppointmentId: NEW_APPOINTMENT_ID });
    expect(await survivor()).toEqual(kept);
  });

  it('counts a booked follow-up as in force, also without a pending instruction', async () => {
    await seedFlagged();
    await db
      .collection(COLLECTIONS.appointments)
      .doc(NEW_APPOINTMENT_ID)
      .update({
        bookingKind: 'follow_up'
      });
    await state(PENDING_ID, {
      updatedAt: EARLIER,
      activeFollowUpAppointmentId: NEW_APPOINTMENT_ID
    });
    await state(OLD_ID, { sourceAppointmentId: OLD_APPOINTMENT_ID });
    expect(await survivor()).toMatchObject({
      activeFollowUpAppointmentId: NEW_APPOINTMENT_ID
    });
  });

  it.each([
    ['the new record', REQUESTED_AT, EARLIER, NEW_APPOINTMENT_ID],
    ['the archived record', EARLIER, REQUESTED_AT, OLD_APPOINTMENT_ID]
  ])(
    'keeps the newer of two finished ones: %s',
    async (_name, pendingAt, oldAt, source) => {
      await seedFlagged();
      await state(PENDING_ID, {
        sourceAppointmentId: NEW_APPOINTMENT_ID,
        updatedAt: pendingAt
      });
      await state(OLD_ID, {
        sourceAppointmentId: OLD_APPOINTMENT_ID,
        updatedAt: oldAt
      });
      expect(await survivor()).toMatchObject({ sourceAppointmentId: source });
    }
  );

  it.each([
    ['an unreadable instruction', { required: 'yes' }],
    ['no readable time on a finished one', { updatedAt: 'yesterday' }]
  ])('still leaves it to a person: %s', async (_name, broken) => {
    await seedFlagged();
    await state(PENDING_ID, {});
    await state(OLD_ID, broken);
    await expectRejectedUnchanged(
      confirmCommand(),
      'PATIENT_MERGE_FOLLOW_UPS_CONFLICT'
    );
  });

  const OTHER_ID = 'patient_relink_archived_other';
  const seedOther = async (data: Record<string, unknown> = {}) => {
    await patientDoc(OTHER_ID).set({
      patientId: OTHER_ID,
      name: '合成患者丙',
      archivedAt: ARCHIVE_AT,
      ...data
    });
    await patientDoc(PENDING_ID).update({
      pendingArchivedPatientIds: [OLD_ID, OTHER_ID]
    });
  };

  it('keeps asking about another archived record nobody answered yet', async () => {
    await seedFlagged();
    await seedOther();
    await retention.confirmArchivedIdentity(confirmCommand());
    expect(await patientData(OLD_ID)).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [OTHER_ID]
    });
    expect(await appointmentData(NEW_APPOINTMENT_ID)).toMatchObject({
      patientId: OLD_ID,
      identityReviewRequired: true
    });
    // The manager finds the patient again, with the one candidate left.
    expect((await retention.identityReviews()).patients).toMatchObject([
      { patientId: OLD_ID }
    ]);
    expect(
      (await retention.identityCandidates(OLD_ID)).candidates
    ).toMatchObject([{ patientId: OTHER_ID }]);
  });

  it('finds what the archived record was still asked about', async () => {
    await seedFlagged();
    await seedOther();
    await patientDoc(PENDING_ID).update({
      pendingArchivedPatientIds: [OLD_ID]
    });
    await patientDoc(OLD_ID).update({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [OTHER_ID, PENDING_ID]
    });
    await retention.confirmArchivedIdentity(confirmCommand());
    expect(await patientData(OLD_ID)).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [OTHER_ID]
    });
  });

  it.each([
    ['joined to somebody else', { retiredIntoPatientId: 'patient_elsewhere' }],
    ['no longer archived', { archivedAt: FieldValue.delete() }],
    ['deleted', undefined],
    ['answered before', {}]
  ])('asks nothing more once the last one is %s', async (name, change) => {
    await seedFlagged();
    await seedOther();
    if (change === undefined) await patientDoc(OTHER_ID).delete();
    else if (Object.keys(change).length > 0)
      await patientDoc(OTHER_ID).update(change);
    else
      await patientDoc(OLD_ID).update({
        rejectedArchivedPatientIds: [OTHER_ID]
      });
    // A mark from an earlier visit goes too, with the patient's own.
    await db
      .collection(COLLECTIONS.appointments)
      .doc(OLD_APPOINTMENT_ID)
      .update({ identityReviewRequired: true });
    await retention.confirmArchivedIdentity(confirmCommand());
    const patient = await patientData(OLD_ID);
    expect(patient, name).not.toHaveProperty('identityReviewRequired');
    expect(patient).not.toHaveProperty('pendingArchivedPatientIds');
    for (const id of [NEW_APPOINTMENT_ID, OLD_APPOINTMENT_ID])
      expect(await appointmentData(id)).not.toHaveProperty(
        'identityReviewRequired'
      );
  });
});

describe('stale or unsafe confirmations fail closed and change nothing', () => {
  it.each([
    [NEW_APPOINTMENT_ID, OLD_ID],
    [OLD_APPOINTMENT_ID, PENDING_ID]
  ])(
    'refuses relinking a decision %s tagged with the other candidate owner',
    async (sourceId, owner) => {
      await seedFlagged();
      await db.collection(COLLECTIONS.followUps).doc(sourceId).set({
        appointmentId: sourceId,
        patientId: owner,
        decision: 'required',
        dueAt: '2030-01-03T04:15:00.000Z'
      });
      await expectRejectedUnchanged(
        confirmCommand(),
        'PATIENT_RECORD_UNREADABLE'
      );
    }
  );

  it.each([OLD_ID, PENDING_ID])(
    'refuses relink involving a decision tagged %s but belonging to a third patient',
    async (owner) => {
      await seedFlagged();
      const sourceId = 'appointment_relink_foreign';
      await db.collection(COLLECTIONS.appointments).doc(sourceId).set({
        patientId: 'patient_relink_foreign',
        status: 'completed',
        startsAt: '2028-12-01T04:00:00.000Z'
      });
      await db.collection(COLLECTIONS.followUps).doc(sourceId).set({
        appointmentId: sourceId,
        patientId: owner,
        decision: 'required',
        dueAt: null
      });
      await expectRejectedUnchanged(
        confirmCommand(),
        'PATIENT_RECORD_UNREADABLE'
      );
    }
  );

  it('refuses relinking a decision with a contradictory explicit source id', async () => {
    await seedFlagged();
    await db.collection(COLLECTIONS.followUps).doc(NEW_APPOINTMENT_ID).set({
      appointmentId: OLD_APPOINTMENT_ID,
      patientId: PENDING_ID,
      decision: 'required',
      dueAt: null
    });
    await expectRejectedUnchanged(
      confirmCommand(),
      'PATIENT_RECORD_UNREADABLE'
    );
  });

  it('moves a legal legacy orphan without guessing an appointment owner', async () => {
    await seedFlagged();
    const orphan = db
      .collection(COLLECTIONS.followUps)
      .doc('historical_relink_orphan');
    await orphan.set({
      patientId: PENDING_ID,
      decision: 'required',
      dueAt: null
    });
    await expect(
      retention.confirmArchivedIdentity(confirmCommand())
    ).resolves.toMatchObject({ patientId: OLD_ID });
    expect((await orphan.get()).data()).toEqual({
      patientId: OLD_ID,
      decision: 'required',
      dueAt: null
    });
  });

  it('preserves the exact confirmation replay after a contradictory source arrives', async () => {
    await seedFlagged();
    const first = await retention.confirmArchivedIdentity(confirmCommand());
    await db.collection(COLLECTIONS.followUps).doc(NEW_APPOINTMENT_ID).set({
      appointmentId: NEW_APPOINTMENT_ID,
      patientId: PENDING_ID,
      decision: 'required',
      dueAt: null
    });
    const before = await snapshotAll();
    await expect(
      retention.confirmArchivedIdentity(confirmCommand())
    ).resolves.toEqual(first);
    expect(await snapshotAll()).toEqual(before);
  });

  it('refuses a candidate that was permanently deleted after the review', async () => {
    await seedFlagged();
    await retention.permanentlyDelete({
      check: PASSED_CHECK,
      idempotencyKey: 'delete-relink-old-0001',
      patientId: OLD_ID,
      actorRef: MANAGER_REF,
      now: '2030-02-01T00:00:00.000Z',
      scope: 'internal_synthetic',
      policy: POLICY,
      reasonCode: 'other'
    });
    await expectRejectedUnchanged(confirmCommand());
    await expect(
      retention.identityCandidates(PENDING_ID)
    ).resolves.toMatchObject({
      patientId: PENDING_ID,
      candidates: []
    });
  });

  it('refuses a candidate that was restored by another path', async () => {
    await seedFlagged();
    await patientDoc(OLD_ID).update({
      archivedAt: FieldValue.delete(),
      archivedByRef: FieldValue.delete(),
      restorableUntil: FieldValue.delete()
    });
    // Someone changed it meanwhile: the refresh message, not "archive it first".
    await expectRejectedUnchanged(confirmCommand());
  });

  it('refuses a candidate under legal hold', async () => {
    await seedFlagged();
    await retention.setLegalHold({
      check: PASSED_CHECK,
      idempotencyKey: 'hold-relink-old-00001',
      patientId: OLD_ID,
      actorRef: MANAGER_REF,
      now: CONFIRM_NOW,
      scope: 'internal_synthetic',
      policy: POLICY,
      hold: true,
      reasonCode: 'other'
    });
    await expectRejectedUnchanged(confirmCommand(), 'PATIENT_LEGAL_HOLD');
  });

  it('refuses an archived record the front desk never flagged', async () => {
    await seedFlagged();
    await directory.resolveFromIntake(
      { ...identity, phone: '0900000698', name: '合成患者丁' },
      '2027-12-10T09:00:00.000Z',
      () => 'patient_relink_other_archived'
    );
    await retention.archive({
      check: PASSED_CHECK,
      idempotencyKey: 'archive-relink-other-001',
      patientId: 'patient_relink_other_archived',
      actorRef: MANAGER_REF,
      now: ARCHIVE_AT,
      scope: 'internal_synthetic',
      policy: POLICY
    });
    await expectRejectedUnchanged(
      confirmCommand({ patientId: 'patient_relink_other_archived' })
    );
  });

  it('refuses a candidate whose stored contact no longer matches the key', async () => {
    await seedFlagged();
    await patientDoc(OLD_ID).update({ phoneDigits: '0900000602' });
    await expectRejectedUnchanged(
      confirmCommand(),
      'PATIENT_RECORD_UNREADABLE'
    );
  });

  it('refuses when another active identity holds the same key', async () => {
    await seedFlagged();
    await patientDoc('patient_relink_third').set({
      patientId: 'patient_relink_third',
      name: '合成患者戊',
      phoneDigits: PHONE,
      birthMonthDay: identity.birthDate
    });
    await db
      .collection(PATIENT_COLLECTIONS.lookupIndex)
      .doc(LOOKUP_ID)
      .update({
        patientIds: FieldValue.arrayUnion('patient_relink_third')
      });
    await expectRejectedUnchanged(
      confirmCommand(),
      'PATIENT_MERGE_OTHER_ACTIVE_RECORD'
    );
  });

  it('refuses when the merged booking guard would exceed the active limit', async () => {
    await seedFlagged();
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(OLD_ID)
      .set({
        activeAppointmentIds: ['appointment_relink_a', 'appointment_relink_b'],
        updatedAt: REQUESTED_AT
      });
    await expectRejectedUnchanged(
      confirmCommand(),
      'PATIENT_MERGE_BOOKING_LIMIT'
    );
  });

  // 照「超過 2 筆」的說明一步一步做：完成預約、回診指示先不登錄、確認身分、再登錄。
  describe('following the booking-limit message', () => {
    const VISIT_AT = '2030-01-02T05:00:00.000Z';
    const LATER = '2030-01-02T06:00:00.000Z';
    const audit = (key: string) => ({
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk' as const,
      correlationId: `corr_${key}`,
      source: 'api' as const,
      reasonCode: null,
      policyVersion: null
    });
    const instruct = (appointmentId: string, key: string) =>
      bookings.recordFollowUp(
        toFollowUpRequest(
          appointmentId,
          { idempotencyKey: key, decision: 'required' },
          { requestedAt: VISIT_AT, audit: audit(key) }
        )
      );
    const finish = async () => {
      for (const step of ['arrive', 'complete'] as const) {
        const key = `relink-limit-${step}-0001`;
        await bookings.transition(
          toTransitionRequest(
            NEW_APPOINTMENT_ID,
            { idempotencyKey: key },
            step,
            { requestedAt: VISIT_AT, audit: audit(key) }
          )
        );
      }
    };
    /** The archived record has a follow-up instruction and two bookings. */
    const seedOverLimit = async () => {
      await seedFlagged(() =>
        instruct(OLD_APPOINTMENT_ID, 'relink-limit-old-0001')
      );
      await db
        .collection(COLLECTIONS.patientBookingGuards)
        .doc(OLD_ID)
        .set({
          activeAppointmentIds: [
            'appointment_relink_a',
            'appointment_relink_b'
          ],
          updatedAt: REQUESTED_AT
        });
    };
    const attempt = (key: string) =>
      retention.confirmArchivedIdentity(
        confirmCommand({ idempotencyKey: key, now: LATER })
      );

    it('confirms once the visit is done and its instruction waits', async () => {
      await seedOverLimit();
      const refused: unknown = await attempt('relink-limit-try-0001').catch(
        (error: unknown) => error
      );
      expect(
        mapErrorToApiResponse(refused, 'corr_relink_limit', { staff: true })
          .body.error
      ).toMatchObject({
        reason: 'PATIENT_MERGE_BOOKING_LIMIT',
        message: expect.stringContaining('回診指示先不要登錄') as string
      });

      await finish();
      await expect(attempt('relink-limit-try-0002')).resolves.toMatchObject({
        patientId: OLD_ID,
        state: 'active'
      });

      // 確認身分後，這次看診的回診指示照樣登錄得了。
      await expect(
        instruct(NEW_APPOINTMENT_ID, 'relink-limit-new-0001')
      ).resolves.toMatchObject({ decision: 'required' });
      expect(
        (
          await db.collection(COLLECTIONS.followUpState).doc(OLD_ID).get()
        ).data()
      ).toMatchObject({
        required: true,
        sourceAppointmentId: NEW_APPOINTMENT_ID
      });
    });

    it('leaves only the maintainer once the instruction is recorded first', async () => {
      await seedOverLimit();
      await finish();
      await instruct(NEW_APPOINTMENT_ID, 'relink-limit-new-0001');
      await expect(attempt('relink-limit-try-0001')).rejects.toMatchObject({
        reason: 'PATIENT_MERGE_FOLLOW_UPS_CONFLICT'
      });
    });
  });

  it('refuses to merge two follow-up states', async () => {
    await seedFlagged();
    for (const id of [OLD_ID, PENDING_ID]) {
      await db.collection(COLLECTIONS.followUpState).doc(id).set({
        required: true,
        updatedAt: REQUESTED_AT
      });
    }
    await expectRejectedUnchanged(
      confirmCommand(),
      'PATIENT_MERGE_FOLLOW_UPS_CONFLICT'
    );
  });

  it('refuses a provisional record that is not flagged', async () => {
    await seedFlagged();
    await patientDoc(PENDING_ID).update({
      identityReviewRequired: FieldValue.delete()
    });
    await expectRejectedUnchanged(confirmCommand());
  });

  it('refuses the same record as both sides and an unknown provisional record', async () => {
    await seedFlagged();
    await expectRejectedUnchanged(
      confirmCommand({ provisionalPatientId: OLD_ID })
    );
    await expectRejectedUnchanged(
      confirmCommand({ provisionalPatientId: 'patient_relink_missing' }),
      undefined,
      'NotFoundException'
    );
  });
});

describe('identity candidates for the manager', () => {
  // OWNER-ANSWERS-2026-12-28：兩位並排寫姓名、電話末 3 碼、生日，核對的人才看得出是誰。
  it('says who the record and each candidate are, and never the whole phone', async () => {
    await seedFlagged();
    const label = [NAME, `電話末 3 碼 ${PHONE.slice(-3)}`, '生日 02-29'].join(
      '\u3000'
    );
    const result = await retention.identityCandidates(PENDING_ID);
    expect(result).toEqual({
      patientId: PENDING_ID,
      label,
      candidates: [
        { patientId: OLD_ID, label, archivedAt: ARCHIVE_AT, legalHold: false }
      ]
    });
    expect(JSON.stringify(result)).not.toContain(PHONE);
    // Nothing about who they are is written down anywhere.
    const logs = await db.collection(RETENTION_COLLECTIONS.log).get();
    expect(JSON.stringify(logs.docs.map((item) => item.data()))).not.toContain(
      NAME
    );
  });

  it('gives another name another label, and none when the name is lost', async () => {
    await seedFlagged();
    await patientDoc(OLD_ID).update({ name: '合成患者舊名' });
    const { label, candidates } =
      await retention.identityCandidates(PENDING_ID);
    expect(candidates[0]?.label).toContain('合成患者舊名');
    expect(candidates[0]?.label).not.toBe(label);
    await patientDoc(OLD_ID).update({ name: '' });
    expect(
      (await retention.identityCandidates(PENDING_ID)).candidates[0]
    ).not.toHaveProperty('label');
  });

  it('answers not found for an unflagged, retired or unknown record', async () => {
    await seedFlagged();
    await expect(
      retention.identityCandidates('patient_relink_missing')
    ).rejects.toMatchObject({ name: 'NotFoundException' });
    await expect(retention.identityCandidates(OLD_ID)).rejects.toMatchObject({
      name: 'NotFoundException'
    });
    await retention.confirmArchivedIdentity(confirmCommand());
    await expect(
      retention.identityCandidates(PENDING_ID)
    ).rejects.toMatchObject({ name: 'NotFoundException' });
  });
});

describe('races around the confirmation', () => {
  it('lets exactly one of two concurrent confirmations win', async () => {
    await seedFlagged();
    const results = await Promise.allSettled([
      retention.confirmArchivedIdentity(confirmCommand()),
      retention.confirmArchivedIdentity(
        confirmCommand({ idempotencyKey: 'confirm-identity-key-0002' })
      )
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(
      rejected !== undefined && rejected.status === 'rejected'
        ? rejected.reason
        : undefined
    ).toBeInstanceOf(ConflictError);
    const logs = await db.collection(RETENTION_COLLECTIONS.log).get();
    expect(
      logs.docs.filter((document) =>
        document.id.startsWith('confirm_identity_')
      )
    ).toHaveLength(1);
    expect(await appointmentData(NEW_APPOINTMENT_ID)).toMatchObject({
      patientId: OLD_ID
    });
  });

  it('never leaves a booking on the retired record when a new booking races the confirmation', async () => {
    await seedFlagged();
    // The first booking has arrived, so the phone is free for the racing one.
    await db
      .collection(COLLECTIONS.appointments)
      .doc(NEW_APPOINTMENT_ID)
      .update({ status: 'arrived' });
    const [confirmed, booked] = await Promise.allSettled([
      retention.confirmArchivedIdentity(confirmCommand()),
      bookings.reserve(
        bookingRequest({
          patientId: PENDING_ID,
          appointmentId: SECOND_APPOINTMENT_ID,
          slotId: OTHER_SLOT_ID,
          idempotencyKey: 'booking-relink-race-0001'
        })
      )
    ]);
    expect(confirmed.status).toBe('fulfilled');
    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(
      appointments.docs.filter((doc) => doc.data()['patientId'] === PENDING_ID)
    ).toEqual([]);
    if (booked.status === 'fulfilled') {
      // Committed first: the confirmation then moved it too.
      expect(await appointmentData(SECOND_APPOINTMENT_ID)).toMatchObject({
        patientId: OLD_ID
      });
      expect(
        (
          await db
            .collection(COLLECTIONS.patientBookingGuards)
            .doc(OLD_ID)
            .get()
        ).data()?.['activeAppointmentIds']
      ).toHaveLength(2);
    } else {
      expect(booked.reason).toBeInstanceOf(ConflictError);
      expect(
        (
          await db
            .collection(COLLECTIONS.appointments)
            .doc(SECOND_APPOINTMENT_ID)
            .get()
        ).exists
      ).toBe(false);
    }
  });

  it('is atomic when a legal hold races the confirmation', async () => {
    await seedFlagged();
    const [confirmed] = await Promise.allSettled([
      retention.confirmArchivedIdentity(confirmCommand()),
      retention.setLegalHold({
        check: PASSED_CHECK,
        idempotencyKey: 'hold-relink-race-0001',
        patientId: OLD_ID,
        actorRef: MANAGER_REF,
        now: CONFIRM_NOW,
        scope: 'internal_synthetic',
        policy: POLICY,
        hold: true,
        reasonCode: 'other'
      })
    ]);
    const old = await patientData(OLD_ID);
    const retired = await patientData(PENDING_ID);
    expect(old['legalHold']).toBe(true);
    // Either both halves happened or neither did.
    expect(old['archivedAt'] === undefined).toBe(
      retired['retiredIntoPatientId'] === OLD_ID
    );
    expect(confirmed.status === 'fulfilled').toBe(
      retired['retiredIntoPatientId'] === OLD_ID
    );
  });

  it('answers a concurrent plain restore with a refusal and still relinks', async () => {
    await seedFlagged();
    const [confirmed, restored] = await Promise.allSettled([
      retention.confirmArchivedIdentity(confirmCommand()),
      retention.restore({
        idempotencyKey: 'restore-relink-race-0001',
        patientId: OLD_ID,
        actorRef: MANAGER_REF,
        now: CONFIRM_NOW,
        scope: 'internal_synthetic',
        policy: POLICY
      })
    ]);
    expect(confirmed.status).toBe('fulfilled');
    expect(restored.status).toBe('rejected');
    expect(await patientData(PENDING_ID)).toHaveProperty(
      'retiredIntoPatientId',
      OLD_ID
    );
  });

  it('lets the expiry job run before the confirmation and refuses to archive the relinked patient after it', async () => {
    await seedFlagged();
    // The job meets an already archived record: an idempotent no-op.
    await expect(
      retention.archiveExpiredPatient({
        idempotencyKey: 'auto-relink-before-0001',
        patientId: OLD_ID,
        now: '2033-01-01T00:00:00.000Z',
        scope: 'internal_synthetic',
        policy: POLICY
      })
    ).resolves.toMatchObject({ patientId: OLD_ID, state: 'archived' });
    await retention.confirmArchivedIdentity(confirmCommand());
    // The relinked booking (2030-01-02) is not two years old at this time.
    await expect(
      retention.archiveExpiredPatient({
        idempotencyKey: 'auto-relink-after-00001',
        patientId: OLD_ID,
        now: '2030-10-20T00:00:00.000Z',
        scope: 'internal_synthetic',
        policy: POLICY
      })
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await patientData(OLD_ID)).not.toHaveProperty('archivedAt');
  });

  it('leaves the retired record to the existing manual deletion review', async () => {
    await seedFlagged();
    await retention.confirmArchivedIdentity(confirmCommand());
    await expect(
      retention.pendingDeletion('2030-02-01T00:00:00.000Z')
    ).resolves.toMatchObject({
      patients: [{ patientId: PENDING_ID, legalHold: false }]
    });
  });
});

// Stage 3 isolation matrix: an archived patient and a record retired by a
// confirmation stay out of workbench lists, return lookup, export and Calendar.
describe('isolation of archived and retired records', () => {
  const STRAY_ID = 'appointment_relink_stray';
  const WORKER_NOW = '2029-12-21T00:00:00.000Z';

  it('keeps the retired record out of lists, return lookup, export and Calendar', async () => {
    await seedFlagged();
    await retention.confirmArchivedIdentity(confirmCommand());
    // Workbench list and patient-side reads follow the restored record only.
    expect(
      (await directory.listClinic(10)).records.every(
        (row) => row.patientId === OLD_ID
      )
    ).toBe(true);
    const { records: pendingRows } = await directory.listByPatient(
      PENDING_ID,
      10
    );
    expect(pendingRows).toEqual([]);
    await db.collection(COLLECTIONS.followUpState).doc(OLD_ID).set({
      required: true
    });
    const lookup = await directory.lookupReturn(
      PHONE,
      identity.birthDate,
      CONFIRM_NOW,
      () => 'session_relink_matrix'
    );
    expect(lookup?.patientId).toBe(OLD_ID);

    // A booking row that still points at the retired record, without the flag.
    await db.collection(COLLECTIONS.appointments).doc(STRAY_ID).set({
      patientId: PENDING_ID,
      slotId: 'slot_stray',
      bookingKind: 'initial',
      status: 'confirmed',
      startsAt: '2030-01-02T05:00:00.000Z'
    });

    // Export: the retired record's row is never written.
    const exported = await new FirestoreBusinessExportRepository(db).create({
      check: PASSED_CHECK,
      idempotencyKey: 'relink-matrix-export-01',
      from: '2030-01-02',
      to: '2030-01-02',
      startAt: '2030-01-01T16:00:00.000Z',
      endAt: '2030-01-02T16:00:00.000Z',
      actorRef: MANAGER_REF,
      now: CONFIRM_NOW,
      policy: POLICY
    });
    expect(exported.rowCount).toBe(1);

    // Calendar: no title for the retired record, and the worker, running every
    // queued job, leaves only the restored patient's new booking on the
    // calendar. Nothing from the old history and nothing for the retired row.
    const titles = new FirestoreCalendarTitleSource(db);
    await expect(titles.titleFor(STRAY_ID)).resolves.toBeUndefined();
    await db
      .collection(COLLECTIONS.outboxJobs)
      .doc('outbox_relink_stray')
      .set({
        appointmentId: STRAY_ID,
        correlationId: 'corr_relink_stray',
        causationId: 'audit_relink_stray',
        idempotencyKey: calendarEventIdForAppointment(STRAY_ID),
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: CONFIRM_NOW
      });
    const calendar = new InMemoryCalendar();
    await new OutboxProcessor(db, calendar).processDue(WORKER_NOW);
    expect([...calendar.events.keys()]).toEqual([
      calendarEventIdForAppointment(NEW_APPOINTMENT_ID)
    ]);
  });

  it('keeps an archived record off the calendar even for a job queued before the archive', async () => {
    await seedArchivedOld();
    const calendar = new InMemoryCalendar();
    await calendar.project({
      idempotencyKey: calendarEventIdForAppointment(OLD_APPOINTMENT_ID),
      action: 'upsert',
      appointmentId: OLD_APPOINTMENT_ID,
      correlationId: 'corr_relink_old',
      causationId: 'audit_relink_old',
      appointmentStatus: 'completed',
      startsAt: '2028-12-01T04:00:00.000Z',
      endsAt: '2028-12-01T05:00:00.000Z',
      bookingKind: 'initial',
      colorId: '10',
      transparency: 'opaque'
    });
    // A job written before the archive, still waiting in the queue.
    await db
      .collection(COLLECTIONS.outboxJobs)
      .doc('outbox_relink_queued_before_archive')
      .set({
        appointmentId: OLD_APPOINTMENT_ID,
        correlationId: 'corr_relink_queued',
        causationId: 'audit_relink_queued',
        idempotencyKey: calendarEventIdForAppointment(OLD_APPOINTMENT_ID),
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: ARCHIVE_AT
      });

    await new OutboxProcessor(db, calendar).processDue(WORKER_NOW);

    expect(calendar.events.size).toBe(0);
    // The operational record and its archive stay in the database.
    expect(await appointmentData(OLD_APPOINTMENT_ID)).toMatchObject({
      patientArchived: true
    });
  });
});
