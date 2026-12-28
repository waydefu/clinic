import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  resolveApprovedBusinessDeliveryPolicy,
  type BookingRequest
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreContactRepository } from '../../apps/api/src/firestore/contact.repository.js';
import {
  FirestoreBusinessRetentionRepository,
  RETENTION_COLLECTIONS,
  type ArchivePatientCommand,
  type RestorePatientCommand
} from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
import {
  toFollowUpRequest,
  toTransitionRequest
} from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  assignConsultantIdempotency,
  correctArrivalIdempotency,
  correctNoShowIdempotency,
  createAppointmentIdempotency,
  nhiCardAppointmentIdempotency,
  notesAppointmentIdempotency,
  rescheduleAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  opaqueLookupIdentity,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  ConflictError,
  ServiceUnavailableError
} from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

// AUD-07 (partial): booking creation resolves the patient in one transaction
// and creates the appointment in another. If the patient is archived in
// between, the create transaction itself must refuse; otherwise the new
// appointment is attached to an archived patient without `patientArchived`
// and shows up in staff lists and exports.
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const ACTOR_REF = 'b'.repeat(64);
// Booking time is far before the archive time so the archive's "future
// confirmed appointment" refusal never applies to the appointments below.
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';
const ARCHIVE_NOW = '2030-10-20T00:00:00.000Z';
const SLOT_ID = 'slot_20300102_1200';
const OTHER_SLOT_ID = 'slot_20300102_1230';
const FOLLOW_UP_SLOT_ID = 'slot_20300102_1215';

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let retention: FirestoreBusinessRetentionRepository;
let directory: FirestorePatientDirectory;

function intake(phone: string, name: string) {
  return {
    name,
    phone,
    birthDate: '--02-29',
    nationality: 'domestic' as const,
    privacyConsent: true as const
  };
}

function archiveCommand(
  patientId: string,
  idempotencyKey: string
): ArchivePatientCommand {
  return {
    idempotencyKey,
    patientId,
    actorRef: ACTOR_REF,
    now: ARCHIVE_NOW,
    scope: 'internal_synthetic',
    policy: POLICY,
    check: PASSED_CHECK
  };
}

function restoreCommand(
  patientId: string,
  idempotencyKey: string
): RestorePatientCommand {
  return archiveCommand(patientId, idempotencyKey);
}

function bookingRequest(input: {
  readonly patientId: string;
  readonly appointmentId: string;
  readonly slotId?: string;
  readonly bookingKind?: 'initial' | 'follow_up';
  readonly idempotencyKey: string;
}): BookingRequest {
  const request: Omit<BookingRequest, 'idempotency'> = {
    appointmentId: input.appointmentId,
    slotId: input.slotId ?? SLOT_ID,
    patientId: input.patientId,
    bookingKind: input.bookingKind ?? 'initial',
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

/** Resolves a patient exactly the way the booking flow does before it books. */
async function resolvePatient(phone: string, id: string): Promise<string> {
  return directory.resolveFromIntake(
    intake(phone, '合成患者甲'),
    REQUESTED_AT,
    () => id
  );
}

async function snapshotBookingState(): Promise<Record<string, unknown>> {
  const state: Record<string, unknown> = {};
  for (const collection of Object.values(COLLECTIONS)) {
    const snapshot = await db.collection(collection).get();
    state[collection] = Object.fromEntries(
      snapshot.docs.map((document) => [document.id, document.data()])
    );
  }
  return state;
}

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    PATIENT_COLLECTIONS.patients,
    PATIENT_COLLECTIONS.lookupIndex,
    PATIENT_COLLECTIONS.returnSessions,
    RETENTION_COLLECTIONS.log
  ]) {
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
  await db.collection(COLLECTIONS.slots).doc(FOLLOW_UP_SLOT_ID).set({
    kind: 'follow_up',
    startsAt: '2030-01-02T04:15:00.000Z'
  });
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `booking-patient-archived-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
  retention = new FirestoreBusinessRetentionRepository(db);
  directory = new FirestorePatientDirectory(db);
});

afterAll(async () => {
  // Emulator test files share a database; leave no synthetic patient data behind.
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seedSlots();
});

describe('booking create against an archived patient (AUD-07, partial)', () => {
  it('rejects a booking for a patient archived after it was resolved, and writes nothing', async () => {
    const patientId = await resolvePatient('0900000201', 'patient_arch_book_1');
    await retention.archive(archiveCommand(patientId, 'archive-key-book-0001'));
    const before = await snapshotBookingState();

    await expect(
      bookings.reserve(
        bookingRequest({
          patientId,
          appointmentId: 'appointment_arch_book_1',
          idempotencyKey: 'idem_arch_book_1'
        })
      )
    ).rejects.toBeInstanceOf(ConflictError);

    expect(await snapshotBookingState()).toEqual(before);
    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(0);
  });

  it('rejects a follow-up booking for an archived patient too, and writes nothing', async () => {
    const patientId = await resolvePatient('0900000202', 'patient_arch_book_2');
    await db.collection(COLLECTIONS.followUpState).doc(patientId).set({
      required: true,
      sourceAppointmentId: 'appointment_source_arch_2',
      sourceFollowUpId: 'follow_up_arch_2'
    });
    await retention.archive(archiveCommand(patientId, 'archive-key-book-0002'));
    const before = await snapshotBookingState();

    await expect(
      bookings.reserve(
        bookingRequest({
          patientId,
          appointmentId: 'appointment_arch_book_2',
          slotId: FOLLOW_UP_SLOT_ID,
          bookingKind: 'follow_up',
          idempotencyKey: 'idem_arch_book_2'
        })
      )
    ).rejects.toBeInstanceOf(ConflictError);

    expect(await snapshotBookingState()).toEqual(before);
  });

  it('leaves booking unaffected for an active patient, before and after a restore', async () => {
    const patientId = await resolvePatient('0900000203', 'patient_arch_book_3');

    await expect(
      bookings.reserve(
        bookingRequest({
          patientId,
          appointmentId: 'appointment_arch_book_3a',
          idempotencyKey: 'idem_arch_book_3a'
        })
      )
    ).resolves.toMatchObject({
      appointmentId: 'appointment_arch_book_3a',
      replayed: false
    });

    // The completed appointment is past at archive time, so the archive is
    // allowed; restoring it must reopen booking.
    await retention.archive(archiveCommand(patientId, 'archive-key-book-0003'));
    await retention.restore(restoreCommand(patientId, 'restore-key-book-0003'));
    // The helper books at one fixed time, so finish the first visit by hand:
    // a phone holds one appointment ahead (OR-22).
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_arch_book_3a')
      .update({ status: 'completed' });
    await expect(
      bookings.reserve(
        bookingRequest({
          patientId,
          appointmentId: 'appointment_arch_book_3b',
          slotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_arch_book_3b'
        })
      )
    ).resolves.toMatchObject({
      appointmentId: 'appointment_arch_book_3b',
      replayed: false
    });
    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(2);
    for (const appointment of appointments.docs) {
      expect(appointment.data()['patientArchived']).toBeUndefined();
    }
  });

  it('rejects a booking whose patient record does not exist', async () => {
    await expect(
      bookings.reserve(
        bookingRequest({
          patientId: 'patient_without_record',
          appointmentId: 'appointment_arch_book_4',
          idempotencyKey: 'idem_arch_book_4'
        })
      )
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
    for (const collection of [
      COLLECTIONS.appointments,
      COLLECTIONS.auditEvents,
      COLLECTIONS.outboxJobs,
      COLLECTIONS.patientBookingGuards,
      COLLECTIONS.idempotencyKeys
    ]) {
      expect((await db.collection(collection).get()).empty).toBe(true);
    }
  });

  it('replays an already committed booking even after the patient is archived', async () => {
    const patientId = await resolvePatient('0900000204', 'patient_arch_book_5');
    const request = bookingRequest({
      patientId,
      appointmentId: 'appointment_arch_book_5',
      idempotencyKey: 'idem_arch_book_5'
    });
    await bookings.reserve(request);
    await retention.archive(archiveCommand(patientId, 'archive-key-book-0005'));

    await expect(bookings.reserve(request)).resolves.toMatchObject({
      appointmentId: 'appointment_arch_book_5',
      replayed: true
    });
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(1);
  });

  it('never leaves an unflagged appointment on a patient archived concurrently with a booking', async () => {
    for (let round = 0; round < 3; round += 1) {
      await wipe();
      await seedSlots();
      const patientId = await resolvePatient(
        `090000030${round}`,
        `patient_arch_race_${round}`
      );

      const [archived, booked] = await Promise.allSettled([
        retention.archive(
          archiveCommand(patientId, `archive-key-race-000${round}`)
        ),
        bookings.reserve(
          bookingRequest({
            patientId,
            appointmentId: `appointment_arch_race_${round}`,
            idempotencyKey: `idem_arch_race_${round}`
          })
        )
      ]);

      expect(archived.status).toBe('fulfilled');
      if (booked.status === 'rejected') {
        expect(booked.reason).toBeInstanceOf(ConflictError);
      }
      const patient = await db
        .collection(PATIENT_COLLECTIONS.patients)
        .doc(patientId)
        .get();
      expect(patient.data()?.['archivedAt']).toBeDefined();
      const appointments = await db
        .collection(COLLECTIONS.appointments)
        .where('patientId', '==', patientId)
        .get();
      for (const appointment of appointments.docs) {
        expect(appointment.data()['patientArchived']).toBe(true);
      }
    }
  });
});

describe('archive identity-review attention before explicit relink', () => {
  const phone = '0900000501';
  const oldId = 'patient_identity_archived_old';
  const pendingId = 'patient_identity_pending_new';
  const newAppointmentId = 'appointment_identity_pending_new';
  const identity = intake(phone, '合成患者甲');

  async function seedArchivedIdentity() {
    await directory.resolveFromIntake(
      identity,
      '2027-12-10T09:00:00.000Z',
      () => oldId
    );
    await retention.archive({
      ...archiveCommand(oldId, 'archive-identity-old-001'),
      now: '2029-12-10T09:00:00.000Z'
    });
    const snapshot = await db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(oldId)
      .get();
    expect(snapshot.data()).toHaveProperty(
      'archivedAt',
      '2029-12-10T09:00:00.000Z'
    );
    return snapshot.data();
  }

  async function preparePending() {
    return directory.prepareIntake(identity, REQUESTED_AT, () => pendingId);
  }

  function pendingRequest() {
    return bookingRequest({
      patientId: pendingId,
      appointmentId: newAppointmentId,
      idempotencyKey: 'booking-identity-pending-001'
    });
  }

  it('keeps preparation read-only, flags the committed new booking and never restores or exposes the old archive', async () => {
    const oldSnapshot = await seedArchivedIdentity();
    const prepared = await preparePending();
    expect(prepared.patientId).toBe(pendingId);
    expect(prepared).not.toHaveProperty('pendingArchivedPatientIds');
    const pendingRef = db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(pendingId);
    expect((await pendingRef.get()).exists).toBe(false);

    const request = pendingRequest();
    await expect(bookings.reserve(request, prepared)).resolves.toMatchObject({
      replayed: false
    });
    expect((await pendingRef.get()).data()).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [oldId]
    });
    const appointment = (
      await db.collection(COLLECTIONS.appointments).doc(newAppointmentId).get()
    ).data();
    expect(appointment).toMatchObject({
      patientId: pendingId,
      identityReviewRequired: true
    });
    expect(appointment).not.toHaveProperty('pendingArchivedPatientIds');
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(oldId).get()
      ).data()
    ).toEqual(oldSnapshot);
    const { records: listed } = await directory.listClinic(10);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toHaveProperty('identityReviewRequired', true);
    expect(JSON.stringify(listed)).not.toContain(oldId);
    expect(
      JSON.stringify(
        (await db.collection(COLLECTIONS.outboxJobs).get()).docs.map((doc) =>
          doc.data()
        )
      )
    ).not.toContain(oldId);

    await expect(bookings.reserve(request, prepared)).resolves.toMatchObject({
      replayed: true
    });
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(1);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
    expect(
      (await pendingRef.get()).data()?.['pendingArchivedPatientIds']
    ).toEqual([oldId]);
  });

  it('marks a legacy active match when the same lookup key also contains an archive', async () => {
    const oldSnapshot = await seedArchivedIdentity();
    const activeRef = db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc(pendingId);
    await activeRef.create({
      patientId: pendingId,
      name: identity.name,
      phoneDigits: phone,
      birthMonthDay: identity.birthDate,
      createdAt: REQUESTED_AT,
      updatedAt: REQUESTED_AT
    });
    await db
      .collection(PATIENT_COLLECTIONS.lookupIndex)
      .doc(opaqueLookupIdentity(phone, identity.birthDate))
      .update({ patientIds: [oldId, pendingId] });
    const prepared = await preparePending();
    expect(prepared.patientId).toBe(pendingId);
    expect((await activeRef.get()).data()).not.toHaveProperty(
      'identityReviewRequired'
    );
    await bookings.reserve(pendingRequest(), prepared);
    expect((await activeRef.get()).data()).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [oldId]
    });
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc(newAppointmentId)
          .get()
      ).data()
    ).toHaveProperty('identityReviewRequired', true);
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(oldId).get()
      ).data()
    ).toEqual(oldSnapshot);
  });

  it('reuses the active pending record without losing private review metadata or reviving the archive', async () => {
    const oldSnapshot = await seedArchivedIdentity();
    const pending = await directory.resolveFromIntake(
      identity,
      REQUESTED_AT,
      () => pendingId
    );
    expect(pending).toBe(pendingId);
    const reused = await directory.resolveFromIntake(
      identity,
      REQUESTED_AT,
      () => {
        throw new Error('must not allocate another identity');
      }
    );
    expect(reused).toBe(pendingId);
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(pendingId).get()
      ).data()
    ).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [oldId]
    });
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(oldId).get()
      ).data()
    ).toEqual(oldSnapshot);
    // A trusted server association without a fresh intake must keep attention.
    await bookings.reserve(pendingRequest());
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc(newAppointmentId)
          .get()
      ).data()
    ).toHaveProperty('identityReviewRequired', true);
  });

  it('re-reads archive candidates in the write transaction when the read-only preparation saw none', async () => {
    const prepared = await preparePending();
    expect(
      (await db.collection(PATIENT_COLLECTIONS.lookupIndex).get()).size
    ).toBe(0);
    const oldSnapshot = await seedArchivedIdentity();
    await bookings.reserve(pendingRequest(), prepared);
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(pendingId).get()
      ).data()
    ).toMatchObject({
      identityReviewRequired: true,
      pendingArchivedPatientIds: [oldId]
    });
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc(newAppointmentId)
          .get()
      ).data()
    ).toHaveProperty('identityReviewRequired', true);
    expect(
      (
        await db.collection(PATIENT_COLLECTIONS.patients).doc(oldId).get()
      ).data()
    ).toEqual(oldSnapshot);
  });

  it('refuses a stale prepared identity after a manager restore and creates no provisional duplicate', async () => {
    await seedArchivedIdentity();
    const prepared = await preparePending();
    await retention.restore({
      ...restoreCommand(oldId, 'restore-identity-old-001'),
      now: REQUESTED_AT
    });
    const before = await snapshotBookingState();
    await expect(
      bookings.reserve(pendingRequest(), prepared)
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(await snapshotBookingState()).toEqual(before);
    expect(
      (await db.collection(PATIENT_COLLECTIONS.patients).doc(pendingId).get())
        .exists
    ).toBe(false);
    const fresh = await preparePending();
    expect(fresh.patientId).toBe(oldId);
    await bookings.reserve(
      bookingRequest({
        patientId: oldId,
        appointmentId: newAppointmentId,
        idempotencyKey: 'booking-identity-pending-001'
      }),
      fresh
    );
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc(newAppointmentId)
          .get()
      ).data()
    ).not.toHaveProperty('identityReviewRequired');
  });
});

// A past-dated confirmed appointment does not stop an archive (only a future
// confirmed or arrived one does), so it stays on the archived patient. Moving
// it to a future slot would give an archived patient a future appointment,
// which ADR-0010 item 7 forbids: archived patients stay out of booking flows.
describe('reschedule of an archived patient’s appointment (ADR-0010 item 7)', () => {
  function rescheduleRequest(input: {
    readonly appointmentId: string;
    readonly targetSlotId: string;
    readonly idempotencyKey: string;
    readonly expectedPatientId?: string;
  }) {
    return {
      appointmentId: input.appointmentId,
      targetSlotId: input.targetSlotId,
      ...(input.expectedPatientId === undefined
        ? {}
        : { expectedPatientId: input.expectedPatientId }),
      audit: {
        actorId: 'actor_front_desk_001',
        actorRole: 'test_front_desk',
        correlationId: `corr_${input.idempotencyKey}`,
        source: 'api' as const,
        reasonCode: null,
        policyVersion: null
      },
      requestedAt: REQUESTED_AT,
      idempotency: rescheduleAppointmentIdempotency({
        key: input.idempotencyKey,
        actorId: 'actor_front_desk_001',
        appointmentId: input.appointmentId,
        targetSlotId: input.targetSlotId
      })
    };
  }

  /** Books, then archives; the booking is past at archive time, so it stays. */
  async function archivedPatientWithPastConfirmedBooking(
    phone: string,
    patientId: string,
    appointmentId: string
  ): Promise<void> {
    await resolvePatient(phone, patientId);
    await bookings.reserve(
      bookingRequest({
        patientId,
        appointmentId,
        idempotencyKey: `idem_${appointmentId}`
      })
    );
    await retention.archive(
      archiveCommand(patientId, `archive-${appointmentId}`)
    );
    const appointment = await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .get();
    // The archive flagged the row; it is still confirmed and still movable.
    expect(appointment.data()).toMatchObject({
      status: 'confirmed',
      patientArchived: true
    });
  }

  it('refuses to move it to a future slot, and writes nothing', async () => {
    await archivedPatientWithPastConfirmedBooking(
      '0900000401',
      'patient_arch_move_1',
      'appointment_arch_move_1'
    );
    const before = await snapshotBookingState();

    await expect(
      bookings.reschedule(
        rescheduleRequest({
          appointmentId: 'appointment_arch_move_1',
          targetSlotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_move_arch_1'
        })
      )
    ).rejects.toBeInstanceOf(ConflictError);

    expect(await snapshotBookingState()).toEqual(before);
  });

  it('refuses the same move requested by the patient too', async () => {
    await archivedPatientWithPastConfirmedBooking(
      '0900000402',
      'patient_arch_move_2',
      'appointment_arch_move_2'
    );
    const before = await snapshotBookingState();

    await expect(
      bookings.reschedule(
        rescheduleRequest({
          appointmentId: 'appointment_arch_move_2',
          targetSlotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_move_arch_2',
          expectedPatientId: 'patient_arch_move_2'
        })
      )
    ).rejects.toBeInstanceOf(ConflictError);

    expect(await snapshotBookingState()).toEqual(before);
  });

  it('keeps answering an unknown owner as not found instead of revealing the archive', async () => {
    await archivedPatientWithPastConfirmedBooking(
      '0900000403',
      'patient_arch_move_3',
      'appointment_arch_move_3'
    );

    await expect(
      bookings.reschedule(
        rescheduleRequest({
          appointmentId: 'appointment_arch_move_3',
          targetSlotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_move_arch_3',
          expectedPatientId: 'patient_someone_else'
        })
      )
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
  });

  it('replays a reschedule that committed before the archive', async () => {
    const patientId = await resolvePatient('0900000404', 'patient_arch_move_4');
    await bookings.reserve(
      bookingRequest({
        patientId,
        appointmentId: 'appointment_arch_move_4',
        idempotencyKey: 'idem_appointment_arch_move_4'
      })
    );
    const request = rescheduleRequest({
      appointmentId: 'appointment_arch_move_4',
      targetSlotId: OTHER_SLOT_ID,
      idempotencyKey: 'idem_move_arch_4'
    });
    await bookings.reschedule(request);
    await retention.archive(archiveCommand(patientId, 'archive-move-arch-4'));

    await expect(bookings.reschedule(request)).resolves.toMatchObject({
      appointmentId: 'appointment_arch_move_4',
      replayed: true
    });
  });

  it('still reschedules for an active patient, before and after a restore', async () => {
    const patientId = await resolvePatient('0900000405', 'patient_arch_move_5');
    await bookings.reserve(
      bookingRequest({
        patientId,
        appointmentId: 'appointment_arch_move_5',
        idempotencyKey: 'idem_appointment_arch_move_5'
      })
    );
    const appointmentRef = db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_arch_move_5');
    const originalStart = (await appointmentRef.get()).data()?.['startsAt'];
    const jobsOf = async () =>
      (
        await db
          .collection(COLLECTIONS.outboxJobs)
          .where('appointmentId', '==', 'appointment_arch_move_5')
          .get()
      ).docs.map((job) => job.data());
    await expect(
      bookings.reschedule(
        rescheduleRequest({
          appointmentId: 'appointment_arch_move_5',
          targetSlotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_move_arch_5a'
        })
      )
    ).resolves.toMatchObject({ replayed: false });
    // The original time is remembered on the booking and named on its job, so
    // the worker leaves a free 改期 event there (CALENDAR-KEEP-EVENTS).
    const movedStart = (await appointmentRef.get()).data()?.['startsAt'];
    expect((await appointmentRef.get()).data()).toMatchObject({
      calendarRescheduledFrom: [originalStart]
    });
    expect(
      (await jobsOf()).map((job) => job['historyStartsAt'])
    ).toContainEqual([originalStart]);

    await retention.archive(archiveCommand(patientId, 'archive-move-arch-5'));
    // The archive job carries the list: it takes the 改期 events down too.
    expect(
      (await jobsOf()).find((job) => job['retentionOperation'] === 'archive')?.[
        'historyStartsAt'
      ]
    ).toEqual([originalStart]);
    await retention.restore(restoreCommand(patientId, 'restore-move-arch-5'));
    await expect(
      bookings.reschedule(
        rescheduleRequest({
          appointmentId: 'appointment_arch_move_5',
          targetSlotId: SLOT_ID,
          idempotencyKey: 'idem_move_arch_5b'
        })
      )
    ).resolves.toMatchObject({ replayed: false });
    // Moving back forgets neither time: the event at the original one is still
    // on the calendar until this job is delivered.
    expect((await appointmentRef.get()).data()).toMatchObject({
      calendarRescheduledFrom: [originalStart, movedStart]
    });
    expect(
      (await jobsOf()).map((job) => job['historyStartsAt'])
    ).toContainEqual([originalStart, movedStart]);
  });

  it('keeps rescheduling for a patient that has no patient record (legacy fixtures)', async () => {
    const patient = db
      .collection(PATIENT_COLLECTIONS.patients)
      .doc('patient_without_record');
    await patient.set({ patientId: patient.id, phoneDigits: '0900000406' });
    await bookings.reserve(
      bookingRequest({
        patientId: 'patient_without_record',
        appointmentId: 'appointment_arch_move_6',
        idempotencyKey: 'idem_appointment_arch_move_6'
      })
    );
    await patient.delete();

    await expect(
      bookings.reschedule(
        rescheduleRequest({
          appointmentId: 'appointment_arch_move_6',
          targetSlotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_move_arch_6'
        })
      )
    ).resolves.toMatchObject({ replayed: false });
  });
});

// 封存後停止所有日常使用：到診、取消、爽約、回診指示、備註、未帶健保卡、諮詢師都要先復原才能做。
describe('daily work on an archived patient’s bookings (ADR-0010 item 7)', () => {
  const PATIENT = 'patient_arch_daily';
  const VISIT = 'appointment_arch_daily';
  const actorId = 'actor_front_desk_001';
  const context = (key: string) => ({
    requestedAt: REQUESTED_AT,
    audit: {
      actorId,
      actorRole: 'front_desk' as const,
      correlationId: `corr_${key}`,
      source: 'api' as const,
      reasonCode: null,
      policyVersion: null
    }
  });
  // Later on the day of the visit: only then can a mark be corrected.
  const sameDay = (key: string) => ({
    ...context(key),
    requestedAt: '2029-12-14T09:00:00.000Z'
  });
  const because = <T extends ReturnType<typeof context>>(
    reasonCode: string,
    when: T
  ) => ({ ...when, audit: { ...when.audit, reasonCode } });
  const move = (step: 'arrive' | 'cancel' | 'no_show' | 'complete') => () =>
    toTransitionRequest(
      VISIT,
      { idempotencyKey: `daily-${step}-0001` },
      step,
      context(`daily-${step}-0001`)
    );
  const note = { noteTags: [], noteText: '合成備註' };
  const COMMANDS: ReadonlyArray<
    [string, string, () => Promise<{ readonly replayed: boolean }>]
  > = [
    ['arrival', 'confirmed', () => bookings.transition(move('arrive')())],
    ['cancellation', 'confirmed', () => bookings.transition(move('cancel')())],
    ['no-show', 'confirmed', () => bookings.transition(move('no_show')())],
    ['completion', 'arrived', () => bookings.transition(move('complete')())],
    [
      'move to another time',
      'confirmed',
      () =>
        bookings.reschedule({
          appointmentId: VISIT,
          targetSlotId: OTHER_SLOT_ID,
          ...context('daily-move-0001'),
          idempotency: rescheduleAppointmentIdempotency({
            key: 'daily-move-0001',
            actorId,
            appointmentId: VISIT,
            targetSlotId: OTHER_SLOT_ID
          })
        })
    ],
    [
      'correction of an arrival',
      'arrived',
      () =>
        bookings.correctArrival({
          appointmentId: VISIT,
          ...because('arrival_wrong_patient', sameDay('daily-fix-00001')),
          idempotency: correctArrivalIdempotency({
            key: 'daily-fix-00001',
            actorId,
            appointmentId: VISIT,
            reasonCode: 'arrival_wrong_patient'
          })
        })
    ],
    [
      'correction of a no-show',
      'no_show',
      () =>
        bookings.correctNoShow({
          appointmentId: VISIT,
          restoreTo: 'arrived',
          ...because('no_show_staff_error', sameDay('daily-fix-00002')),
          idempotency: correctNoShowIdempotency({
            key: 'daily-fix-00002',
            actorId,
            appointmentId: VISIT,
            restoreTo: 'arrived',
            reasonCode: 'no_show_staff_error'
          })
        })
    ],
    [
      'follow-up instruction',
      'completed',
      () =>
        bookings.recordFollowUp(
          toFollowUpRequest(
            VISIT,
            { idempotencyKey: 'daily-follow-0001', decision: 'required' },
            context('daily-follow-0001')
          )
        )
    ],
    [
      'note',
      'confirmed',
      () =>
        bookings.updateNotes({
          appointmentId: VISIT,
          ...note,
          ...context('daily-note-0001'),
          idempotency: notesAppointmentIdempotency({
            key: 'daily-note-0001',
            actorId,
            appointmentId: VISIT,
            ...note
          })
        })
    ],
    [
      'missing card mark',
      'completed',
      () =>
        bookings.setNhiCardMissing({
          appointmentId: VISIT,
          nhiCardMissing: true,
          ...context('daily-card-0001'),
          idempotency: nhiCardAppointmentIdempotency({
            key: 'daily-card-0001',
            actorId,
            appointmentId: VISIT,
            nhiCardMissing: true
          })
        })
    ],
    [
      'consultant',
      'confirmed',
      () =>
        bookings.assignConsultant({
          appointmentId: VISIT,
          consultantId: null,
          ...context('daily-consultant-0001'),
          idempotency: assignConsultantIdempotency({
            key: 'daily-consultant-0001',
            actorId,
            appointmentId: VISIT,
            consultantId: null
          })
        })
    ]
  ];
  const patientRef = () =>
    db.collection(PATIENT_COLLECTIONS.patients).doc(PATIENT);
  const visitRef = () => db.collection(COLLECTIONS.appointments).doc(VISIT);
  async function seedVisit(status: string): Promise<void> {
    await patientRef().set({
      patientId: PATIENT,
      name: '合成患者甲',
      phoneDigits: '0900000410'
    });
    await visitRef().set({
      patientId: PATIENT,
      slotId: SLOT_ID,
      bookingKind: 'initial',
      status,
      startsAt: '2029-12-14T04:00:00.000Z',
      consultantId: 'consultant_lin'
    });
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_ID)
      .update({ reservationId: VISIT });
    if (status === 'confirmed' || status === 'arrived')
      await db
        .collection(COLLECTIONS.patientBookingGuards)
        .doc(PATIENT)
        .set({ activeAppointmentIds: [VISIT], updatedAt: REQUESTED_AT });
  }
  const mark = () => visitRef().update({ patientArchived: true });
  const archivePatient = () => patientRef().update({ archivedAt: ARCHIVE_NOW });

  it.each(COMMANDS)(
    'refuses the %s and writes nothing',
    async (_name, status, send) => {
      for (const archive of [mark, archivePatient]) {
        await wipe();
        await seedSlots();
        await seedVisit(status);
        await archive();
        const before = await snapshotBookingState();
        await expect(send()).rejects.toMatchObject({
          reason: 'PATIENT_ARCHIVED'
        });
        expect(await snapshotBookingState()).toEqual(before);
      }
    }
  );

  it.each(COMMANDS)(
    'answers the %s again when it was done before the archive',
    async (_name, status, send) => {
      await seedVisit(status);
      await expect(send()).resolves.toMatchObject({ replayed: false });
      await mark();
      await archivePatient();
      await expect(send()).resolves.toMatchObject({ replayed: true });
    }
  );

  // 先說「已封存」：別的原因先擋下的話，員工會白白去改日期或回診資格。
  it.each<[string, string, Record<string, unknown>, () => Promise<unknown>]>([
    [
      'a return day that cannot be booked',
      'completed',
      { bookingKind: 'initial' },
      () =>
        bookings.recordFollowUp(
          toFollowUpRequest(
            VISIT,
            {
              idempotencyKey: 'daily-fix-00004',
              decision: 'required',
              dueDate: '2030-01-06',
              dueTime: '12:15'
            },
            context('daily-fix-00004')
          )
        )
    ],
    ...[
      [
        'yesterday’s no-show',
        { bookingKind: 'initial' },
        context('daily-fix-00003')
      ] as const,
      [
        'a no-show return visit without an entitlement',
        { bookingKind: 'follow_up' },
        sameDay('daily-fix-00003')
      ] as const
    ].map(
      ([name, fields, when]) =>
        [
          name,
          'no_show',
          fields,
          () =>
            bookings.correctNoShow({
              appointmentId: VISIT,
              restoreTo: 'arrived',
              ...because('no_show_staff_error', when),
              idempotency: correctNoShowIdempotency({
                key: 'daily-fix-00003',
                actorId,
                appointmentId: VISIT,
                restoreTo: 'arrived',
                reasonCode: 'no_show_staff_error'
              })
            })
        ] as [string, string, Record<string, unknown>, () => Promise<unknown>]
    )
  ])('says so before %s', async (_name, status, fields, send) => {
    await seedVisit(status);
    await visitRef().update(fields);
    await expect(send()).rejects.not.toMatchObject({
      reason: 'PATIENT_ARCHIVED'
    });
    await archivePatient();
    await expect(send()).rejects.toMatchObject({ reason: 'PATIENT_ARCHIVED' });
  });

  it('answers somebody else’s cancellation as not found, never as archived', async () => {
    await seedVisit('confirmed');
    await archivePatient();
    await expect(
      bookings.transition({
        ...move('cancel')(),
        expectedPatientId: 'patient_someone_else'
      })
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
  });

  it('is on no staff list', async () => {
    await seedVisit('confirmed');
    const listed = async () => (await directory.listClinic(10)).records.length;
    const contacts = new FirestoreContactRepository(db, {
      readNames: () => Promise.resolve(new Map())
    });
    const overdue = async () =>
      (await contacts.list('2030-01-05T00:00:00.000Z')).contacts.length;
    expect([await listed(), await overdue()]).toEqual([1, 1]);
    await mark();
    await archivePatient();
    expect([await listed(), await overdue()]).toEqual([0, 0]);
  });

  it('still lets a Calendar review settle its card with a cancellation', async () => {
    await seedVisit('confirmed');
    await mark();
    await archivePatient();
    await db.runTransaction((transaction) =>
      bookings.transition(move('cancel')(), transaction)
    );
    expect((await visitRef().get()).data()).toMatchObject({
      status: 'cancelled'
    });
  });
});
