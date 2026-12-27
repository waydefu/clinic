import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type Firestore
} from 'firebase-admin/firestore';
import {
  resolveApprovedBusinessDeliveryPolicy,
  type BookingRequest
} from '@beauessence/domain';
import { AuditEventV2Schema } from '../../packages/contracts/src/index.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { IdentityReviewRequest } from '../../apps/api/src/appointments/appointment.repository-port.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  FirestoreBusinessRetentionRepository,
  RETENTION_COLLECTIONS
} from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import {
  createAppointmentIdempotency,
  identityReviewIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  opaqueLookupIdentity,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

// IDENTITY-REVIEW-EXITS-2026-12-23: the two ways the counter ends the "counter
// must confirm" flag. Synthetic data only; one transaction, all or nothing.
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const MANAGER_REF = 'c'.repeat(64);
const PHONE = '0900000602';
const NAME = '合成患者丁';
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';
const REVIEW_AT = '2029-12-20T00:00:00.000Z';
const OLD_ID = 'patient_exit_archived_old';
const OTHER_OLD_ID = 'patient_exit_archived_other';
const ACTIVE_ID = 'patient_exit_active';
const FIRST = 'appointment_exit_first';
const SECOND = 'appointment_exit_second';
const THIRD = 'appointment_exit_third';
const SLOTS = {
  [FIRST]: 'slot_20300102_1200',
  [SECOND]: 'slot_20300102_1230',
  [THIRD]: 'slot_20300102_1300'
} as const;
type AppointmentId = keyof typeof SLOTS;

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let retention: FirestoreBusinessRetentionRepository;
let directory: FirestorePatientDirectory;

const identity = {
  name: NAME,
  phone: PHONE,
  birthDate: '--02-28',
  nationality: 'domestic' as const,
  privacyConsent: true as const
};
const retentionBase = {
  actorRef: MANAGER_REF,
  scope: 'internal_synthetic' as const,
  policy: POLICY
};

function review(
  overrides: {
    readonly key?: string;
    readonly appointmentId?: string;
    readonly outcome?: IdentityReviewRequest['outcome'];
  } = {}
): IdentityReviewRequest {
  const outcome = overrides.outcome ?? 'not_same_person';
  const appointmentId = overrides.appointmentId ?? FIRST;
  const actorId = 'actor_front_desk_001';
  const reasonCode =
    outcome === 'not_same_person'
      ? 'identity_never_visited'
      : 'identity_deleted_on_request';
  return {
    appointmentId,
    outcome,
    requestedAt: REVIEW_AT,
    audit: {
      actorId,
      actorRole: 'test_front_desk',
      correlationId: 'corr_identity_review',
      source: 'api',
      reasonCode,
      policyVersion: null
    },
    idempotency: identityReviewIdempotency({
      key: overrides.key ?? 'identity-review-key-0001',
      actorId,
      appointmentId,
      outcome,
      reasonCode
    })
  };
}

function bookingRequest(
  appointmentId: AppointmentId,
  patientId: string
): BookingRequest {
  const actorId = 'actor_front_desk_001';
  const booking = {
    slotId: SLOTS[appointmentId],
    patientId,
    bookingKind: 'initial' as const,
    itemId: 'service_snoring'
  };
  return {
    appointmentId,
    ...booking,
    audit: {
      actorId,
      actorRole: 'test_front_desk',
      correlationId: `corr_${appointmentId}`,
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: REQUESTED_AT,
    idempotency: createAppointmentIdempotency({
      key: `booking-${appointmentId}`,
      actorId,
      ...booking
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

/** An archived patient under the same phone and birthday. */
async function seedArchived(id: string, name = NAME): Promise<void> {
  await directory.resolveFromIntake(
    { ...identity, name },
    '2027-12-10T09:00:00.000Z',
    () => id
  );
  await archive(id);
}

/** Another archived record that comes under the same key while one is active. */
async function seedLateArchived(id: string): Promise<void> {
  const phone = '0900000603';
  await directory.resolveFromIntake(
    { ...identity, phone },
    '2027-12-10T09:00:00.000Z',
    () => id
  );
  await archive(id);
  await patientDoc(id).update({ phoneDigits: PHONE });
  await db
    .collection(PATIENT_COLLECTIONS.lookupIndex)
    .doc(opaqueLookupIdentity(PHONE, identity.birthDate))
    .update({ patientIds: FieldValue.arrayUnion(id) });
}

async function archive(id: string): Promise<void> {
  await retention.archive({
    check: PASSED_CHECK,
    ...retentionBase,
    idempotencyKey: `archive-${id}`,
    patientId: id,
    now: '2029-12-10T09:00:00.000Z'
  });
}

async function permanentlyDelete(id: string): Promise<void> {
  await retention.permanentlyDelete({
    check: PASSED_CHECK,
    ...retentionBase,
    idempotencyKey: `delete-${id}`,
    patientId: id,
    now: '2030-02-01T00:00:00.000Z',
    reasonCode: 'other'
  });
}

/** Books through the intake form, as the customer or the counter does. */
async function book(appointmentId: AppointmentId): Promise<void> {
  const prepared = await directory.prepareIntake(
    identity,
    REQUESTED_AT,
    () => ACTIVE_ID
  );
  await bookings.reserve(
    bookingRequest(appointmentId, prepared.patientId),
    prepared
  );
}

/** The visit is over, so neither the phone nor the customer's limit holds it. */
async function finish(id: string): Promise<void> {
  await db
    .collection(COLLECTIONS.appointments)
    .doc(id)
    .update({ status: 'completed' });
  await db.collection(COLLECTIONS.patientBookingGuards).doc(ACTIVE_ID).delete();
}

const patientDoc = (id: string) =>
  db.collection(PATIENT_COLLECTIONS.patients).doc(id);
const patientData = async (id: string) =>
  (await patientDoc(id).get()).data() ?? {};
const appointmentData = async (id: string) =>
  (await db.collection(COLLECTIONS.appointments).doc(id).get()).data() ?? {};
const isFlagged = async (id: string) =>
  (await appointmentData(id))['identityReviewRequired'] === true;

async function expectRefusedUnchanged(
  request: IdentityReviewRequest,
  refusal: Record<string, unknown> = { name: 'ConflictError' }
): Promise<void> {
  const before = await snapshotAll();
  await expect(bookings.resolveIdentityReview(request)).rejects.toMatchObject(
    refusal
  );
  expect(await snapshotAll()).toEqual(before);
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `patient-identity-review-exit-${Date.now()}`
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
  await Promise.all(
    Object.values(SLOTS).map((id, index) =>
      db
        .collection(COLLECTIONS.slots)
        .doc(id)
        .set({
          kind: 'initial',
          startsAt: new Date(
            Date.parse('2030-01-02T04:00:00.000Z') + index * 30 * 60_000
          ).toISOString()
        })
    )
  );
});

describe('not the same person', () => {
  it('clears every appointment of the customer, remembers the record and leaves an audit event without personal data', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    await finish(FIRST);
    await book(SECOND);
    expect(await isFlagged(FIRST)).toBe(true);
    expect(await isFlagged(SECOND)).toBe(true);
    const jobs = (await db.collection(COLLECTIONS.outboxJobs).get()).size;

    await expect(
      bookings.resolveIdentityReview(review({ appointmentId: SECOND }))
    ).resolves.toEqual({ appointmentId: SECOND, replayed: false });

    for (const id of [FIRST, SECOND])
      expect(await appointmentData(id)).not.toHaveProperty(
        'identityReviewRequired'
      );
    const patient = await patientData(ACTIVE_ID);
    expect(patient).toMatchObject({
      name: NAME,
      rejectedArchivedPatientIds: [OLD_ID],
      updatedAt: REVIEW_AT
    });
    expect(patient).not.toHaveProperty('identityReviewRequired');
    expect(patient).not.toHaveProperty('pendingArchivedPatientIds');
    // The archived record itself is not touched.
    expect(await patientData(OLD_ID)).toHaveProperty('archivedAt');

    const audit = await db
      .collection(COLLECTIONS.auditEvents)
      .where('action', '==', 'identity_review_not_same_person')
      .get();
    expect(audit.size).toBe(1);
    const event = AuditEventV2Schema.parse(audit.docs[0]!.data());
    expect(event).toMatchObject({
      actorId: 'actor_front_desk_001',
      resourceId: SECOND,
      reasonCode: 'identity_never_visited',
      before: { identityReviewRequired: true },
      after: { identityReviewRequired: false }
    });
    const text = JSON.stringify(event);
    for (const secret of [NAME, PHONE, OLD_ID, ACTIVE_ID])
      expect(text).not.toContain(secret);
    // Never projected to Calendar.
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(jobs);
  });

  it('does not flag the next booking for the same record, with or without the form', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    await bookings.resolveIdentityReview(review());
    await finish(FIRST);

    await book(SECOND);
    expect(await isFlagged(SECOND)).toBe(false);
    expect(await patientData(ACTIVE_ID)).not.toHaveProperty(
      'identityReviewRequired'
    );
    await finish(SECOND);
    await bookings.reserve(bookingRequest(THIRD, ACTIVE_ID));
    expect(await isFlagged(THIRD)).toBe(false);
  });

  it('still flags for another archived record that turns up later', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    await bookings.resolveIdentityReview(review());
    await finish(FIRST);
    await seedLateArchived(OTHER_OLD_ID);

    await book(SECOND);
    expect(await isFlagged(SECOND)).toBe(true);
    expect(await patientData(ACTIVE_ID)).toMatchObject({
      pendingArchivedPatientIds: [OTHER_OLD_ID],
      rejectedArchivedPatientIds: [OLD_ID]
    });
    // Settling it again keeps both.
    await bookings.resolveIdentityReview(
      review({ key: 'identity-review-key-0002', appointmentId: SECOND })
    );
    expect(
      (await patientData(ACTIVE_ID))['rejectedArchivedPatientIds']
    ).toEqual([OLD_ID, OTHER_OLD_ID]);
  });

  it('forgets a record that no longer exists', async () => {
    await seedArchived(OLD_ID);
    await seedArchived(OTHER_OLD_ID, '合成患者戊');
    await book(FIRST);
    await permanentlyDelete(OLD_ID);
    await bookings.resolveIdentityReview(review());
    expect(
      (await patientData(ACTIVE_ID))['rejectedArchivedPatientIds']
    ).toEqual([OTHER_OLD_ID]);
  });

  it('keeps the answer when the manager later joins the customer to another record', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    await bookings.resolveIdentityReview(review());
    await finish(FIRST);
    await seedLateArchived(OTHER_OLD_ID);
    await book(SECOND);
    await retention.confirmArchivedIdentity({
      ...retentionBase,
      idempotencyKey: 'confirm-exit-0001',
      patientId: OTHER_OLD_ID,
      provisionalPatientId: ACTIVE_ID,
      reasonCode: 'duplicate_record',
      now: REVIEW_AT
    });
    expect(
      (await patientData(OTHER_OLD_ID))['rejectedArchivedPatientIds']
    ).toEqual([OLD_ID]);
    expect(await patientData(ACTIVE_ID)).not.toHaveProperty(
      'rejectedArchivedPatientIds'
    );
  });
});

describe('the old record was deleted', () => {
  const deleted = { outcome: 'old_record_deleted' as const };

  const stillThere = {
    name: 'ConflictError',
    reason: 'IDENTITY_REVIEW_OLD_RECORD_EXISTS'
  };

  it('is refused while the old record exists, and clears once it is gone', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    await expectRefusedUnchanged(review(deleted), stillThere);

    await permanentlyDelete(OLD_ID);
    await bookings.resolveIdentityReview(review(deleted));
    expect(await isFlagged(FIRST)).toBe(false);
    const patient = await patientData(ACTIVE_ID);
    for (const field of [
      'identityReviewRequired',
      'pendingArchivedPatientIds',
      'rejectedArchivedPatientIds'
    ])
      expect(patient).not.toHaveProperty(field);
    const audit = await db
      .collection(COLLECTIONS.auditEvents)
      .where('action', '==', 'identity_review_old_record_deleted')
      .get();
    expect(AuditEventV2Schema.parse(audit.docs[0]!.data()).reasonCode).toBe(
      'identity_deleted_on_request'
    );

    await finish(FIRST);
    await book(SECOND);
    expect(await isFlagged(SECOND)).toBe(false);
  });

  it('is refused while only some of the old records are gone', async () => {
    await seedArchived(OLD_ID);
    await seedArchived(OTHER_OLD_ID, '合成患者戊');
    await book(FIRST);
    await permanentlyDelete(OLD_ID);
    await expectRefusedUnchanged(review(deleted), stillThere);
  });
});

describe('refusals and races', () => {
  it('names the record limit for either answer, before the old record that still exists', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    // 50 already answered + the one waiting = 51, over the limit of 50.
    const answered = Array.from(
      { length: 50 },
      (_, index) => `patient_exit_answered_${index}`
    );
    const batch = db.batch();
    for (const id of answered) batch.set(patientDoc(id), { name: NAME });
    batch.update(patientDoc(ACTIVE_ID), {
      rejectedArchivedPatientIds: answered
    });
    await batch.commit();
    for (const outcome of ['not_same_person', 'old_record_deleted'] as const)
      await expectRefusedUnchanged(review({ outcome }), {
        name: 'ConflictError',
        reason: 'IDENTITY_REVIEW_RECORD_LIMIT'
      });

    // At the limit the answer is taken.
    await patientDoc(answered[0]!).delete();
    await bookings.resolveIdentityReview(review());
    expect(await isFlagged(FIRST)).toBe(false);
  });

  it('writes nothing over the write limit, and everything at the limit', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    // 397 flagged appointments + patient, audit and idempotency record = 400.
    const more = (from: number, to: number) => {
      const batch = db.batch();
      for (let index = from; index < to; index += 1)
        batch.set(
          db
            .collection(COLLECTIONS.appointments)
            .doc(`appointment_exit_bulk_${index}`),
          {
            patientId: ACTIVE_ID,
            slotId: `slot_exit_bulk_${index}`,
            bookingKind: 'initial',
            status: 'completed',
            startsAt: '2029-06-01T04:00:00.000Z',
            identityReviewRequired: true
          }
        );
      return batch.commit();
    };
    await more(0, 397);
    await expectRefusedUnchanged(review());

    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_exit_bulk_0')
      .delete();
    await bookings.resolveIdentityReview(review());
    const left = await db
      .collection(COLLECTIONS.appointments)
      .where('identityReviewRequired', '==', true)
      .get();
    expect(left.size).toBe(0);
  }, 60_000);

  it('refuses when nothing is flagged, for an archived customer and for an unknown appointment', async () => {
    await expectRefusedUnchanged(review(), { code: 'APPOINTMENT_NOT_FOUND' });
    await book(FIRST);
    await expectRefusedUnchanged(review());
    await finish(FIRST);
    await db
      .collection(COLLECTIONS.appointments)
      .doc(FIRST)
      .update({ identityReviewRequired: true });
    await archive(ACTIVE_ID);
    await expectRefusedUnchanged(review(), {});
  });

  it('writes once for the same request sent twice at the same time, and refuses a second answer', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    const results = await Promise.all([
      bookings.resolveIdentityReview(review()),
      bookings.resolveIdentityReview(review())
    ]);
    expect(results.map((result) => result.replayed).sort()).toEqual([
      false,
      true
    ]);
    const audit = await db
      .collection(COLLECTIONS.auditEvents)
      .where('action', '==', 'identity_review_not_same_person')
      .get();
    expect(audit.size).toBe(1);
    // Settled by someone else in the meantime: the generic wording is right.
    await expectRefusedUnchanged(review({ key: 'identity-review-key-0002' }), {
      name: 'ConflictError',
      reason: undefined
    });
  });

  it('leaves no flag behind when a new booking races the answer', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    await finish(FIRST);
    await Promise.all([bookings.resolveIdentityReview(review()), book(SECOND)]);
    expect(await isFlagged(FIRST)).toBe(false);
    expect(await isFlagged(SECOND)).toBe(false);
    expect(await patientData(ACTIVE_ID)).not.toHaveProperty(
      'identityReviewRequired'
    );
  });

  it('lets only one of the two answers win when the manager joins the records at the same time', async () => {
    await seedArchived(OLD_ID);
    await book(FIRST);
    const [exit, joined] = await Promise.allSettled([
      bookings.resolveIdentityReview(review()),
      retention.confirmArchivedIdentity({
        ...retentionBase,
        idempotencyKey: 'confirm-exit-race-0001',
        patientId: OLD_ID,
        provisionalPatientId: ACTIVE_ID,
        reasonCode: 'duplicate_record',
        now: REVIEW_AT
      })
    ]);
    expect([exit.status, joined.status].sort()).toEqual([
      'fulfilled',
      'rejected'
    ]);
    expect(await isFlagged(FIRST)).toBe(false);
    expect((await appointmentData(FIRST))['patientId']).toBe(
      joined.status === 'fulfilled' ? OLD_ID : ACTIVE_ID
    );
  });
});
