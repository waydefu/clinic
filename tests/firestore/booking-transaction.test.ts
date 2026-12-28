import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  createAppointmentIdempotency,
  deleteAppointmentIdempotency,
  followUpAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';
import { IdempotencyRecordV1Schema } from '../../packages/contracts/src/idempotency.js';
import {
  mapErrorToApiResponse,
  ServiceUnavailableError
} from '../../apps/api/src/platform/errors/api-error.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  resolveEffectiveFollowUpState,
  type BookingRequest
} from '@beauessence/domain';
import { PASSED_CHECK } from '../helpers/passed-check.js';

// The Emulator is disposable and never holds real data. `emulators:exec` sets
// FIRESTORE_EMULATOR_HOST; validate it before any Firebase SDK is initialized
// so this suite cannot be pointed at a remote service by accident.
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
const projectId = LOCAL_FIREBASE_PROJECT_ID;

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;

const SLOT_ID = 'slot_20300102_1200';
const OTHER_SLOT_ID = 'slot_20300102_1230';
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';
const PATIENT_RACE_SLOT_IDS = Array.from(
  { length: 8 },
  (_, index) => `slot_patient_race_${index}`
);

type BookingRequestOverrides = Partial<Omit<BookingRequest, 'idempotency'>> & {
  readonly idempotencyKey?: string;
};

function bookingRequest(
  overrides: BookingRequestOverrides = {}
): BookingRequest {
  const { idempotencyKey = 'idem_001', ...requestOverrides } = overrides;
  const request: Omit<BookingRequest, 'idempotency'> = {
    appointmentId: 'appointment_001',
    slotId: SLOT_ID,
    patientId: 'patient_001',
    bookingKind: 'initial',
    itemId: 'service_snoring',
    audit: {
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      correlationId: 'corr_booking_001',
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: REQUESTED_AT,
    ...requestOverrides
  };

  return {
    ...request,
    idempotency: createAppointmentIdempotency({
      key: idempotencyKey,
      actorId: request.audit.actorId,
      patientId: request.patientId,
      slotId: request.slotId,
      bookingKind: request.bookingKind,
      itemId: request.itemId
    })
  };
}

async function wipe(): Promise<void> {
  for (const collection of new Set([
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ])) {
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
  await db.collection(COLLECTIONS.slots).doc('slot_20300102_1215').set({
    kind: 'follow_up',
    startsAt: '2030-01-02T04:15:00.000Z'
  });
  await db.collection(COLLECTIONS.slots).doc('slot_20300102_1245').set({
    kind: 'follow_up',
    startsAt: '2030-01-02T04:45:00.000Z'
  });
  await Promise.all(
    PATIENT_RACE_SLOT_IDS.map((slotId, index) =>
      db
        .collection(COLLECTIONS.slots)
        .doc(slotId)
        .set({
          kind: 'initial',
          startsAt: new Date(
            Date.parse('2030-01-02T05:00:00.000Z') + index * 30 * 60 * 1000
          ).toISOString()
        })
    )
  );
}

beforeAll(() => {
  app = initializeApp({ projectId }, `booking-${Date.now()}`);
  db = getFirestore(app);
  repository = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seedSlots();
  await Promise.all(
    Array.from({ length: 8 }, (_, index) => {
      const patientId = `patient_${String(index).padStart(3, '0')}`;
      return db
        .collection(PATIENT_COLLECTIONS.patients)
        .doc(patientId)
        .set({ patientId, phoneDigits: `090000000${index}` });
    })
  );
});

/** Which rule refused each losing booking: the reason, or the domain code. */
function rejectionsOf(settled: readonly PromiseSettledResult<unknown>[]) {
  return settled.flatMap((entry) => {
    if (entry.status === 'fulfilled') return [];
    const error = entry.reason as { reason?: string; code?: string };
    return [error.reason ?? error.code];
  });
}

/** An arrival is recorded on the visit's Taipei day (2030-01-02). */
async function arrive(appointmentId: string, key: string): Promise<void> {
  await repository.transition({
    appointmentId,
    transition: 'arrive',
    audit: {
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      correlationId: `corr_${key}`,
      source: 'api',
      reasonCode: 'test_visit_arrived',
      policyVersion: null
    },
    requestedAt: '2030-01-02T02:50:00.000Z',
    idempotency: transitionAppointmentIdempotency({
      key,
      actorId: 'actor_front_desk_001',
      appointmentId,
      transition: 'arrive'
    })
  });
}

describe('booking write path in a Firestore transaction', () => {
  it.each(['missing', 'unpublished'] as const)(
    'strict default refuses an existing slot when the published grid is %s',
    async (mode) => {
      if (mode === 'unpublished')
        await db
          .collection(COLLECTIONS.schedules)
          .doc('current')
          .set({ publishedVersion: 0 });
      const strictRepo = new FirestoreBookingRepository(db);
      const readEffects = async () =>
        Promise.all(
          Object.values(COLLECTIONS).map(async (collection) =>
            (await db.collection(collection).get()).docs.map((doc) => [
              doc.id,
              doc.data()
            ])
          )
        );
      const before = await readEffects();
      await expect(strictRepo.reserve(bookingRequest())).rejects.toBeInstanceOf(
        ServiceUnavailableError
      );
      expect(await readEffects()).toEqual(before);
    }
  );

  const INTAKE = {
    name: 'opaque_intake_fixture',
    phone: '0900000000',
    birthDate: '--02-29',
    nationality: 'domestic' as const,
    privacyConsent: true as const
  };
  it('keeps intake preparation read-only and commits its identity with the booking', async () => {
    const directory = new FirestorePatientDirectory(db);
    const prepared = await directory.prepareIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_intake_patient'
    );
    expect(
      (
        await db
          .collection(PATIENT_COLLECTIONS.patients)
          .doc(prepared.patientId)
          .get()
      ).exists
    ).toBe(false);
    expect(
      (await db.collection(PATIENT_COLLECTIONS.lookupIndex).get()).empty
    ).toBe(true);
    await repository.reserve(
      bookingRequest({ patientId: prepared.patientId }),
      prepared
    );
    expect(
      (
        await db
          .collection(PATIENT_COLLECTIONS.patients)
          .doc(prepared.patientId)
          .get()
      ).data()
    ).toMatchObject({
      patientId: prepared.patientId,
      name: INTAKE.name,
      phoneDigits: INTAKE.phone
    });
    expect(
      (await db.collection(PATIENT_COLLECTIONS.lookupIndex).get()).size
    ).toBe(1);
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(1);
  });
  it('failed initial reservation never persists an intake patient or lookup index', async () => {
    const directory = new FirestorePatientDirectory(db);
    const prepared = await directory.prepareIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_intake_patient'
    );
    await expect(
      repository.reserve(
        bookingRequest({
          patientId: prepared.patientId,
          slotId: 'opaque_missing_slot'
        }),
        prepared
      )
    ).rejects.toThrow();
    expect((await db.collection(PATIENT_COLLECTIONS.patients).get()).size).toBe(
      8
    );
    expect(
      (await db.collection(PATIENT_COLLECTIONS.lookupIndex).get()).empty
    ).toBe(true);
    expect((await db.collection(COLLECTIONS.appointments).get()).empty).toBe(
      true
    );
  });
  it('does not backfill a legacy contact when the booking is rejected', async () => {
    const directory = new FirestorePatientDirectory(db);
    const patientId = await directory.resolveFromIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_intake_patient'
    );
    const ref = db.collection(PATIENT_COLLECTIONS.patients).doc(patientId);
    await ref.set({ patientId, name: INTAKE.name });
    const before = (await ref.get()).data();
    const prepared = await directory.prepareIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_unneeded_patient'
    );
    await expect(
      repository.reserve(
        bookingRequest({ patientId, slotId: 'opaque_missing_slot' }),
        prepared
      )
    ).rejects.toThrow();
    expect((await ref.get()).data()).toEqual(before);
  });
  it('retries identity resolution instead of silently rebinding an actor-scoped race', async () => {
    const directory = new FirestorePatientDirectory(db);
    const first = await directory.prepareIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_first_patient'
    );
    const stale = await directory.prepareIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_stale_patient'
    );
    const request = bookingRequest({ patientId: first.patientId });
    await repository.reserve(request, first);
    await expect(
      repository.reserve(
        bookingRequest({
          patientId: stale.patientId,
          slotId: OTHER_SLOT_ID,
          appointmentId: 'opaque_second_appointment',
          idempotencyKey: 'opaque_second_request'
        }),
        stale
      )
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect((await db.collection(PATIENT_COLLECTIONS.patients).get()).size).toBe(
      9
    );
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(1);
    const retry = await directory.prepareIntake(
      INTAKE,
      REQUESTED_AT,
      () => 'opaque_unneeded_patient'
    );
    expect(retry.patientId).toBe(first.patientId);
    await expect(repository.reserve(request, retry)).resolves.toMatchObject({
      replayed: true
    });
  });

  it('writes the appointment, slot reservation, audit event and outbox job together', async () => {
    const request = bookingRequest();
    const result = await repository.reserve(request);
    expect(result).toEqual({
      appointmentId: 'appointment_001',
      replayed: false,
      startsAt: '2030-01-02T04:00:00.000Z'
    });

    const appointment = await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_001')
      .get();
    const slot = await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get();
    const patientGuard = await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc('patient_001')
      .get();
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    const idempotency = await db
      .collection(COLLECTIONS.idempotencyKeys)
      .doc(request.idempotency.recordId)
      .get();

    expect(appointment.data()).toMatchObject({
      status: 'confirmed',
      patientId: 'patient_001',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
    expect(slot.data()?.['reservationId']).toBe('appointment_001');
    expect(patientGuard.data()).toEqual({
      activeAppointmentIds: ['appointment_001'],
      updatedAt: REQUESTED_AT
    });
    expect(audits.size).toBe(1);
    expect(AuditEventV2Schema.parse(audits.docs[0]?.data())).toEqual({
      eventId: `audit_appointment_001_confirmed_${request.idempotency.recordId}`,
      occurredAt: REQUESTED_AT,
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      action: 'appointment_confirmed',
      resourceType: 'appointment',
      resourceId: 'appointment_001',
      before: null,
      after: {
        status: 'confirmed',
        slotId: SLOT_ID
      },
      reasonCode: null,
      result: 'succeeded',
      correlationId: 'corr_booking_001',
      source: 'api',
      policyVersion: null,
      schemaVersion: 2
    });
    expect(outbox.size).toBe(1);
    expect(outbox.docs[0]?.data()).toMatchObject({
      type: 'calendar_projection_requested',
      correlationId: 'corr_booking_001',
      causationId: `audit_appointment_001_confirmed_${request.idempotency.recordId}`,
      status: 'pending',
      attempts: 0
    });
    expect(IdempotencyRecordV1Schema.parse(idempotency.data())).toEqual({
      actorId: 'actor_front_desk_001',
      scope: 'appointment:create',
      requestHash: request.idempotency.requestHash,
      responseReference: {
        resourceType: 'appointment',
        resourceId: 'appointment_001'
      },
      recordedAt: REQUESTED_AT,
      schemaVersion: 1
    });
    expect(idempotency.data()).not.toHaveProperty('key');
  });

  it('persists deletion effects and replays after the appointment row is gone', async () => {
    await repository.reserve(bookingRequest());
    const reserved = await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get();
    const activeGuard = await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc('patient_001')
      .get();
    expect(reserved.data()?.reservationId).toBe('appointment_001');
    expect(activeGuard.exists).toBe(true);
    const command = {
      idempotencyKey: 'delete_request_native_0001',
      reasonCode: 'created_in_error' as const
    };
    const audit = { ...bookingRequest().audit, reasonCode: command.reasonCode };
    const request = {
      appointmentId: 'appointment_001',
      audit,
      requestedAt: REQUESTED_AT,
      idempotency: deleteAppointmentIdempotency({
        key: command.idempotencyKey,
        actorId: audit.actorId,
        appointmentId: 'appointment_001',
        reasonCode: command.reasonCode
      })
    };
    const result = await repository.deleteAppointment(request, PASSED_CHECK);
    const [appointment, slot, guard, event, jobs] = await Promise.all([
      db.collection(COLLECTIONS.appointments).doc('appointment_001').get(),
      db.collection(COLLECTIONS.slots).doc(SLOT_ID).get(),
      db.collection(COLLECTIONS.patientBookingGuards).doc('patient_001').get(),
      db.collection(COLLECTIONS.auditEvents).doc(result.auditEventId).get(),
      db.collection(COLLECTIONS.outboxJobs).get()
    ]);
    expect(result.replayed).toBe(false);
    expect(appointment.exists).toBe(false);
    expect(slot.data()?.reservationId).toBeUndefined();
    expect(guard.exists).toBe(false);
    expect(event.data()).toMatchObject({
      action: 'appointment_deleted',
      reasonCode: command.reasonCode
    });
    const createdJob = jobs.docs
      .find((doc) => doc.data().appointmentStatus === 'confirmed')
      ?.data();
    const deletedJob = jobs.docs
      .find((doc) => doc.data().appointmentStatus === 'deleted')
      ?.data();
    expect(createdJob).toBeDefined();
    expect(deletedJob).toMatchObject({
      appointmentId: 'appointment_001',
      appointmentStatus: 'deleted',
      status: 'pending',
      idempotencyKey: createdJob?.idempotencyKey
    });

    const effects = () =>
      Promise.all(
        [
          COLLECTIONS.appointments,
          COLLECTIONS.slots,
          COLLECTIONS.patientBookingGuards,
          COLLECTIONS.auditEvents,
          COLLECTIONS.outboxJobs,
          COLLECTIONS.idempotencyKeys
        ].map(async (name) => {
          const snapshot = await db.collection(name).get();
          return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
        })
      );
    const before = await effects();
    await expect(
      repository.deleteAppointment(request, PASSED_CHECK)
    ).resolves.toEqual({
      ...result,
      replayed: true
    });
    expect(await effects()).toEqual(before);

    await expect(
      repository.deleteAppointment(
        {
          ...request,
          idempotency: deleteAppointmentIdempotency({
            key: 'delete_request_native_0002',
            actorId: audit.actorId,
            appointmentId: 'appointment_001',
            reasonCode: command.reasonCode
          })
        },
        PASSED_CHECK
      )
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
    expect(await effects()).toEqual(before);
  });

  // The patient came early, or the wrong row was completed: the slot is still
  // ahead, and deleting the record must give it back.
  it('frees the slot of a completed visit that is deleted before its start', async () => {
    await repository.reserve(bookingRequest());
    await arrive('appointment_001', 'idem_arrive_before_delete');
    const audit = {
      ...bookingRequest().audit,
      reasonCode: 'created_in_error' as const
    };
    await repository.transition({
      appointmentId: 'appointment_001',
      transition: 'complete',
      audit,
      requestedAt: '2030-01-02T02:55:00.000Z',
      idempotency: transitionAppointmentIdempotency({
        key: 'idem_complete_before_delete',
        actorId: audit.actorId,
        appointmentId: 'appointment_001',
        transition: 'complete'
      })
    });
    const slot = () => db.collection(COLLECTIONS.slots).doc(SLOT_ID).get();
    expect((await slot()).data()?.['reservationId']).toBe('appointment_001');

    await repository.deleteAppointment(
      {
        appointmentId: 'appointment_001',
        audit,
        requestedAt: '2030-01-02T03:00:00.000Z',
        idempotency: deleteAppointmentIdempotency({
          key: 'delete_request_completed_0001',
          actorId: audit.actorId,
          appointmentId: 'appointment_001',
          reasonCode: audit.reasonCode
        })
      },
      PASSED_CHECK
    );
    expect((await slot()).data()?.['reservationId']).toBeUndefined();

    await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_002',
        patientId: 'patient_002',
        idempotencyKey: 'idem_rebook_freed_slot'
      })
    );
    expect((await slot()).data()?.['reservationId']).toBe('appointment_002');
  });

  it('allows only one of many concurrent reservations of the same slot', async () => {
    const attempts = Array.from({ length: 8 }, (_, index) =>
      repository.reserve(
        bookingRequest({
          appointmentId: `appointment_${String(index).padStart(3, '0')}`,
          patientId: `patient_${String(index).padStart(3, '0')}`,
          idempotencyKey: `idem_${index}`
        })
      )
    );

    const settled = await Promise.allSettled(attempts);
    const won = settled.filter((entry) => entry.status === 'fulfilled');
    const lost = settled.filter((entry) => entry.status === 'rejected');

    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(7);

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(1);

    // Nothing partial may survive a losing attempt.
    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    const patientGuards = await db
      .collection(COLLECTIONS.patientBookingGuards)
      .get();
    expect(outbox.size).toBe(1);
    expect(audits.size).toBe(1);
    expect(patientGuards.size).toBe(1);
  });

  it('allows only one concurrent booking by the same patient across different slots', async () => {
    const attempts = PATIENT_RACE_SLOT_IDS.map((slotId, index) =>
      repository.reserve(
        bookingRequest({
          appointmentId: `appointment_patient_race_${index}`,
          slotId,
          idempotencyKey: `idem_patient_race_${index}`
        })
      )
    );

    const settled = await Promise.allSettled(attempts);
    expect(
      settled.filter((entry) => entry.status === 'fulfilled')
    ).toHaveLength(1);
    // One future booking per phone: the phone guard decides here. The patient
    // guard has its own test below.
    expect(rejectionsOf(settled)).toEqual(
      Array(7).fill('PHONE_ACTIVE_BOOKING_LIMIT')
    );

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    const patientGuards = await db
      .collection(COLLECTIONS.patientBookingGuards)
      .get();
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    const idempotencyKeys = await db
      .collection(COLLECTIONS.idempotencyKeys)
      .get();
    const reservedRaceSlots = (
      await Promise.all(
        PATIENT_RACE_SLOT_IDS.map((slotId) =>
          db.collection(COLLECTIONS.slots).doc(slotId).get()
        )
      )
    ).filter((slot) => slot.data()?.['reservationId'] !== undefined);

    expect(appointments.size).toBe(1);
    expect(patientGuards.size).toBe(1);
    expect(patientGuards.docs[0]?.data()?.['activeAppointmentIds']).toEqual(
      expect.arrayContaining(appointments.docs.map((doc) => doc.id))
    );
    expect(
      (patientGuards.docs[0]?.data()?.['activeAppointmentIds'] as string[])
        .length
    ).toBe(1);
    expect(patientGuards.docs[0]?.data()).not.toHaveProperty(
      'activeAppointmentId'
    );
    expect(audits.size).toBe(1);
    expect(outbox.size).toBe(1);
    expect(idempotencyKeys.size).toBe(1);
    expect(reservedRaceSlots).toHaveLength(1);
  });

  // An arrived visit no longer counts for the phone, and still counts for the
  // patient (at most two unfinished bookings), so here the patient guard decides.
  describe('the patient guard, with arrived visits still unfinished', () => {
    const race = () =>
      Promise.allSettled(
        PATIENT_RACE_SLOT_IDS.map((slotId, index) =>
          repository.reserve(
            bookingRequest({
              appointmentId: `appointment_patient_race_${index}`,
              slotId,
              idempotencyKey: `idem_patient_race_${index}`
            })
          )
        )
      );
    const activeIds = async () =>
      (
        await db
          .collection(COLLECTIONS.patientBookingGuards)
          .doc('patient_001')
          .get()
      ).data()?.['activeAppointmentIds'] as string[];

    it('lets one of many concurrent bookings through after one arrived visit', async () => {
      await repository.reserve(bookingRequest());
      await arrive('appointment_001', 'idem_arrive_race_one');

      const settled = await race();

      expect(rejectionsOf(settled)).toEqual(
        Array(7).fill('DUPLICATE_ACTIVE_BOOKING')
      );
      expect(await activeIds()).toHaveLength(2);
      expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(
        2
      );
    });

    it('refuses every concurrent booking after two arrived visits', async () => {
      await repository.reserve(bookingRequest());
      await arrive('appointment_001', 'idem_arrive_race_one');
      await repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_002',
          slotId: OTHER_SLOT_ID,
          idempotencyKey: 'idem_002'
        })
      );
      await arrive('appointment_002', 'idem_arrive_race_two');

      const settled = await race();

      expect(rejectionsOf(settled)).toEqual(
        Array(8).fill('DUPLICATE_ACTIVE_BOOKING')
      );
      expect(await activeIds()).toEqual(['appointment_001', 'appointment_002']);
    });
  });

  it('replays the same idempotency key instead of booking twice', async () => {
    const first = await repository.reserve(bookingRequest());
    const second = await repository.reserve(bookingRequest());

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.appointmentId).toBe(first.appointmentId);

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    expect(appointments.size).toBe(1);
    expect(outbox.size).toBe(1);
  });

  describe('the same key sent again after somebody else changed the booking', () => {
    const audit = bookingRequest().audit;
    const step = (transition: 'arrive' | 'complete' | 'cancel' | 'no_show') =>
      repository.transition({
        appointmentId: 'appointment_001',
        transition,
        audit: { ...audit, reasonCode: 'test_operator_action' },
        requestedAt: '2030-01-02T04:10:00.000Z',
        idempotency: transitionAppointmentIdempotency({
          key: `idem_after_${transition}`,
          actorId: audit.actorId,
          appointmentId: 'appointment_001',
          transition
        })
      });
    const changes = {
      cancelled: () => step('cancel'),
      'marked as a no-show': () => step('no_show'),
      deleted: () =>
        repository.deleteAppointment(
          {
            appointmentId: 'appointment_001',
            audit: { ...audit, reasonCode: 'created_in_error' },
            requestedAt: REQUESTED_AT,
            idempotency: deleteAppointmentIdempotency({
              key: 'idem_after_delete',
              actorId: audit.actorId,
              appointmentId: 'appointment_001',
              reasonCode: 'created_in_error'
            })
          },
          PASSED_CHECK
        ),
      'moved to another time': () =>
        repository.reschedule({
          appointmentId: 'appointment_001',
          targetSlotId: OTHER_SLOT_ID,
          audit: { ...audit, reasonCode: 'test_operator_reschedule' },
          requestedAt: REQUESTED_AT,
          idempotency: rescheduleAppointmentIdempotency({
            key: 'idem_after_move',
            actorId: audit.actorId,
            appointmentId: 'appointment_001',
            targetSlotId: OTHER_SLOT_ID
          })
        })
    } as const;

    it.each(Object.keys(changes) as (keyof typeof changes)[])(
      'does not confirm the first time once it was %s',
      async (change) => {
        await repository.reserve(bookingRequest());
        await changes[change]();
        const before = (await db.collection(COLLECTIONS.auditEvents).get())
          .size;

        const again = await repository.reserve(bookingRequest()).then(
          () => undefined,
          (error: unknown) => error
        );

        // No reason: the caller learns only that the booking changed.
        expect(
          again && mapErrorToApiResponse(again, 'corr_retry', { staff: true })
        ).toMatchObject({ status: 409, body: { error: { code: 'CONFLICT' } } });
        expect(again).toMatchObject({ reason: undefined });
        // Nothing is written, and the freed time is not taken again.
        expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(
          before
        );
        expect(
          (await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get()).data()?.[
            'reservationId'
          ]
        ).toBeUndefined();
      }
    );

    it('still answers with the first result while the visit keeps its time', async () => {
      const first = await repository.reserve(bookingRequest());
      for (const transition of ['arrive', 'complete'] as const) {
        await step(transition);
        await expect(repository.reserve(bookingRequest())).resolves.toEqual({
          ...first,
          replayed: true
        });
      }
    });
  });

  it('rejects the same scoped key when request content changes', async () => {
    await repository.reserve(bookingRequest());

    await expect(
      repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_002',
          slotId: OTHER_SLOT_ID
        })
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(1);
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      1
    );
  });

  it('scopes the same raw key independently for another actor', async () => {
    await repository.reserve(bookingRequest());

    const second = await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_002',
        slotId: OTHER_SLOT_ID,
        patientId: 'patient_002',
        audit: {
          actorId: 'actor_front_desk_002',
          actorRole: 'test_front_desk',
          correlationId: 'corr_booking_002',
          source: 'api',
          reasonCode: null,
          policyVersion: null
        }
      })
    );

    expect(second).toEqual({
      appointmentId: 'appointment_002',
      replayed: false,
      startsAt: '2030-01-02T04:30:00.000Z'
    });
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      2
    );
  });

  it('never overwrites an existing audit event and rolls back every sibling write', async () => {
    const request = bookingRequest();
    const auditRef = db
      .collection(COLLECTIONS.auditEvents)
      .doc(`audit_appointment_001_confirmed_${request.idempotency.recordId}`);
    await auditRef.set({ sentinel: 'existing_append_only_event' });

    await expect(repository.reserve(request)).rejects.toThrow();

    expect((await auditRef.get()).data()).toEqual({
      sentinel: 'existing_append_only_event'
    });
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(0);
    expect(
      (await db.collection(COLLECTIONS.patientBookingGuards).get()).size
    ).toBe(0);
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(0);
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      0
    );
    expect(
      (await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get()).data()?.[
        'reservationId'
      ]
    ).toBeUndefined();
  });

  it('rejects a third active booking by the same patient', async () => {
    // Both have arrived: the phone is free (OR-22), the patient limit is not.
    await repository.reserve(bookingRequest());
    await arrive('appointment_001', 'idem_arrive_first');
    await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_002',
        slotId: OTHER_SLOT_ID,
        idempotencyKey: 'idem_002'
      })
    );
    await arrive('appointment_002', 'idem_arrive_second');

    await expect(
      repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_003',
          slotId: PATIENT_RACE_SLOT_IDS[0],
          idempotencyKey: 'idem_003'
        })
      )
    ).rejects.toThrow(/active booking/i);

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(2);
    expect(
      (await db.collection(COLLECTIONS.patientBookingGuards).get()).size
    ).toBe(1);
  });

  it('normalizes a legacy single-id guard on the first extra booking', async () => {
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc('patient_001')
      .set({
        activeAppointmentId: 'appointment_legacy',
        status: 'confirmed',
        updatedAt: '2026-07-21T08:00:00.000Z'
      });
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_legacy')
      .set({
        slotId: 'slot_legacy',
        startsAt: '2030-01-02T03:00:00.000Z',
        patientId: 'patient_001',
        bookingKind: 'initial',
        status: 'arrived'
      });

    const second = await repository.reserve(bookingRequest());
    expect(second.replayed).toBe(false);

    const guard = await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc('patient_001')
      .get();
    expect(guard.data()).toEqual({
      activeAppointmentIds: ['appointment_legacy', 'appointment_001'],
      updatedAt: REQUESTED_AT
    });
    expect(guard.data()).not.toHaveProperty('activeAppointmentId');
    expect(guard.data()).not.toHaveProperty('status');
  });

  it('lets the patient book again once the first visit is finished', async () => {
    await repository.reserve(bookingRequest());
    await repository.transition({
      appointmentId: 'appointment_001',
      transition: 'arrive',
      audit: {
        actorId: 'actor_front_desk_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_arrive_001',
        source: 'api',
        reasonCode: 'test_visit_arrived',
        policyVersion: null
      },
      // An arrival is recorded on the visit's Taipei day (2030-01-02).
      requestedAt: '2030-01-02T02:50:00.000Z',
      idempotency: transitionAppointmentIdempotency({
        key: 'idem_arrive_001',
        actorId: 'actor_front_desk_001',
        appointmentId: 'appointment_001',
        transition: 'arrive'
      })
    });
    await repository.transition({
      appointmentId: 'appointment_001',
      transition: 'complete',
      audit: {
        actorId: 'actor_front_desk_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_complete_001',
        source: 'api',
        reasonCode: 'test_visit_completed',
        policyVersion: null
      },
      requestedAt: '2026-07-21T10:00:00.000Z',
      idempotency: transitionAppointmentIdempotency({
        key: 'idem_complete_001',
        actorId: 'actor_front_desk_001',
        appointmentId: 'appointment_001',
        transition: 'complete'
      })
    });

    expect(
      await db
        .collection(COLLECTIONS.patientBookingGuards)
        .doc('patient_001')
        .get()
    ).toMatchObject({ exists: false });

    const second = await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_002',
        slotId: OTHER_SLOT_ID,
        idempotencyKey: 'idem_002'
      })
    );

    expect(second.replayed).toBe(false);
    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(2);
    expect(
      (
        await db
          .collection(COLLECTIONS.patientBookingGuards)
          .doc('patient_001')
          .get()
      ).data()?.['activeAppointmentIds']
    ).toEqual(['appointment_002']);
  });

  it('lets the patient book again after one of two active visits is finished', async () => {
    await repository.reserve(bookingRequest());
    await arrive('appointment_001', 'idem_arrive_one_of_two');
    await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_002',
        slotId: OTHER_SLOT_ID,
        idempotencyKey: 'idem_002'
      })
    );
    await arrive('appointment_002', 'idem_arrive_two_of_two');
    await repository.transition({
      appointmentId: 'appointment_001',
      transition: 'complete',
      audit: {
        actorId: 'actor_front_desk_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_complete_one_of_two',
        source: 'api',
        reasonCode: 'test_visit_completed',
        policyVersion: null
      },
      requestedAt: '2026-07-21T10:00:00.000Z',
      idempotency: transitionAppointmentIdempotency({
        key: 'idem_complete_one_of_two',
        actorId: 'actor_front_desk_001',
        appointmentId: 'appointment_001',
        transition: 'complete'
      })
    });

    expect(
      (
        await db
          .collection(COLLECTIONS.patientBookingGuards)
          .doc('patient_001')
          .get()
      ).data()?.['activeAppointmentIds']
    ).toEqual(['appointment_002']);

    const third = await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_003',
        slotId: PATIENT_RACE_SLOT_IDS[0],
        idempotencyKey: 'idem_003'
      })
    );
    expect(third.replayed).toBe(false);
    expect(
      (
        await db
          .collection(COLLECTIONS.patientBookingGuards)
          .doc('patient_001')
          .get()
      ).data()?.['activeAppointmentIds']
    ).toEqual(['appointment_002', 'appointment_003']);
  });

  it('rejects a slot from the other booking grid and writes nothing', async () => {
    await expect(
      repository.reserve(bookingRequest({ slotId: 'slot_20300102_1215' }))
    ).rejects.toThrow(/booking kind/i);

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    expect(appointments.size).toBe(0);
    expect(outbox.size).toBe(0);
  });

  it('rejects an unknown slot and writes nothing', async () => {
    await expect(
      repository.reserve(bookingRequest({ slotId: 'slot_does_not_exist' }))
    ).rejects.toThrow(/slot/i);

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(0);
  });

  it('rejects an unreadable slot and writes nothing', async () => {
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_ID)
      .update({ kind: 'not_a_kind' });

    await expect(repository.reserve(bookingRequest())).rejects.toMatchObject({
      code: 'INVALID_VALUE',
      message: 'The slot is unreadable.'
    });
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(0);
  });

  it('books a follow_up when the stored active pointer names a cancelled follow-up', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_follow_cancelled')
      .set({
        slotId: 'slot_20300102_1245',
        startsAt: '2030-01-02T04:45:00.000Z',
        patientId: 'patient_001',
        bookingKind: 'follow_up',
        status: 'cancelled'
      });
    await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      activeFollowUpAppointmentId: 'appointment_follow_cancelled'
    });

    await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_follow_new',
        slotId: 'slot_20300102_1215',
        bookingKind: 'follow_up',
        idempotencyKey: 'idem_follow_new'
      })
    );

    expect(
      (
        await db.collection(COLLECTIONS.followUpState).doc('patient_001').get()
      ).data()?.['activeFollowUpAppointmentId']
    ).toBe('appointment_follow_new');
    const jobs = await db
      .collection(COLLECTIONS.outboxJobs)
      .where('followUpSourceId', '==', 'appointment_source_001')
      .get();
    expect(jobs.docs.map((doc) => doc.data())).toEqual([
      expect.objectContaining({
        appointmentStatus: 'follow_up_scheduled',
        appointmentId: 'appointment_source_001'
      })
    ]);
  });

  it.each([
    { status: 'completed' },
    { status: 'cancelled', patientId: 'foreign_patient' },
    { status: 'cancelled', bookingKind: 'initial' },
    { status: 'confirmed', sourceAppointmentId: 'different_source' },
    { status: 'unknown' }
  ])(
    'effective follow-up rejects stale consumed or contradictory input with no writes %j',
    async (patch) => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_previous_follow_up')
        .set({
          slotId: 'slot_20300102_1245',
          startsAt: '2030-01-02T04:45:00.000Z',
          patientId: 'patient_001',
          bookingKind: 'follow_up',
          ...patch
        });
      await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
        required: true,
        sourceAppointmentId: 'appointment_source_001',
        activeFollowUpAppointmentId: 'appointment_previous_follow_up'
      });
      const snapshot = async () =>
        Promise.all(
          Object.values(COLLECTIONS).map(async (name) =>
            (await db.collection(name).get()).docs.map((doc) => ({
              id: doc.id,
              data: doc.data()
            }))
          )
        );
      const before = await snapshot();
      await expect(
        repository.reserve(
          bookingRequest({
            appointmentId: 'appointment_follow_new',
            slotId: 'slot_20300102_1215',
            bookingKind: 'follow_up',
            idempotencyKey: 'idem_follow_new'
          })
        )
      ).rejects.toMatchObject({ code: 'FOLLOW_UP_NOT_ENTITLED' });
      expect(await snapshot()).toEqual(before);
    }
  );

  it('source owner fence preserves legitimate deletion without cross-patient reminder', async () => {
    const sourceId = 'appointment_foreign_source';
    const appointmentId = 'appointment_follow_to_delete';
    const stateRef = db
      .collection(COLLECTIONS.followUpState)
      .doc('patient_001');
    await stateRef.set({ required: true });
    await repository.reserve(
      bookingRequest({
        appointmentId,
        slotId: 'slot_20300102_1215',
        bookingKind: 'follow_up',
        idempotencyKey: 'idem_follow_to_delete'
      })
    );
    await db.collection(COLLECTIONS.appointments).doc(sourceId).set({
      patientId: 'patient_002',
      bookingKind: 'initial',
      status: 'completed'
    });
    await stateRef.update({ sourceAppointmentId: sourceId });
    const audit = { ...bookingRequest().audit, reasonCode: 'created_in_error' };
    await repository.deleteAppointment(
      {
        appointmentId,
        audit,
        requestedAt: REQUESTED_AT,
        idempotency: deleteAppointmentIdempotency({
          key: 'idem_delete_follow',
          actorId: audit.actorId,
          appointmentId,
          reasonCode: 'created_in_error'
        })
      },
      PASSED_CHECK
    );
    expect(
      (await db.collection(COLLECTIONS.appointments).doc(appointmentId).get())
        .exists
    ).toBe(false);
    expect(
      (
        await db.collection(COLLECTIONS.slots).doc('slot_20300102_1215').get()
      ).data()?.['reservationId']
    ).toBeUndefined();
    expect(
      (await stateRef.get()).data()?.['activeFollowUpAppointmentId']
    ).toBeUndefined();
    expect(
      (
        await db
          .collection(COLLECTIONS.outboxJobs)
          .where('followUpSourceId', '==', sourceId)
          .get()
      ).size
    ).toBe(0);
  });

  it('takes the reminder of a deleted visit off the calendar with it', async () => {
    const jobsAfterDeleting = async (
      appointmentId: string,
      decision: Record<string, unknown> | undefined
    ) => {
      await db.collection(COLLECTIONS.appointments).doc(appointmentId).set({
        patientId: 'patient_001',
        slotId: SLOT_ID,
        bookingKind: 'initial',
        status: 'completed',
        startsAt: '2030-01-01T04:00:00.000Z'
      });
      if (decision !== undefined)
        await db
          .collection(COLLECTIONS.followUps)
          .doc(appointmentId)
          .set({ appointmentId, patientId: 'patient_001', ...decision });
      const audit = {
        ...bookingRequest().audit,
        reasonCode: 'created_in_error'
      };
      await repository.deleteAppointment(
        {
          appointmentId,
          audit,
          requestedAt: REQUESTED_AT,
          idempotency: deleteAppointmentIdempotency({
            key: `idem_delete_${appointmentId}`,
            actorId: audit.actorId,
            appointmentId,
            reasonCode: 'created_in_error'
          })
        },
        PASSED_CHECK
      );
      const jobs = await db
        .collection(COLLECTIONS.outboxJobs)
        .where('appointmentId', '==', appointmentId)
        .get();
      return jobs.docs.map((doc) => doc.data()['appointmentStatus']).sort();
    };
    expect(
      await jobsAfterDeleting('visit_due', {
        decision: 'required',
        dueAt: '2030-02-01T04:00:00.000Z'
      })
    ).toEqual(['deleted', 'follow_up_not_required']);
    // No date, no reminder event; no decision, nothing to take down.
    expect(
      await jobsAfterDeleting('visit_undated', {
        decision: 'required',
        dueAt: null
      })
    ).toEqual(['deleted']);
    expect(await jobsAfterDeleting('visit_plain', undefined)).toEqual([
      'deleted'
    ]);
  });

  describe('deleting the visit a follow-up round rests on', () => {
    const PATIENT = 'patient_001';
    const VISIT = 'visit_with_return';
    const stateRef = () =>
      db.collection(COLLECTIONS.followUpState).doc(PATIENT);
    const seed = async (
      state: Record<string, unknown>,
      visit: Record<string, unknown> = {},
      decision: Record<string, unknown> = { decision: 'required', dueAt: null }
    ) => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(VISIT)
        .set({
          patientId: PATIENT,
          slotId: SLOT_ID,
          bookingKind: 'initial',
          status: 'completed',
          startsAt: '2030-01-01T04:00:00.000Z',
          ...visit
        });
      await db
        .collection(COLLECTIONS.followUps)
        .doc(VISIT)
        .set({ appointmentId: VISIT, patientId: PATIENT, ...decision });
      await stateRef().set({ updatedAt: REQUESTED_AT, ...state });
    };
    const remove = async () => {
      const audit = {
        ...bookingRequest().audit,
        reasonCode: 'created_in_error'
      };
      await repository.deleteAppointment(
        {
          appointmentId: VISIT,
          audit,
          requestedAt: REQUESTED_AT,
          idempotency: deleteAppointmentIdempotency({
            key: 'idem_delete_visit_with_return',
            actorId: audit.actorId,
            appointmentId: VISIT,
            reasonCode: 'created_in_error'
          })
        },
        PASSED_CHECK
      );
    };
    const endedEvents = async () =>
      (
        await db
          .collection(COLLECTIONS.auditEvents)
          .where('action', '==', 'follow_up_decided')
          .get()
      ).docs.map((doc) => AuditEventV2Schema.parse(doc.data()));
    const instruction = async () =>
      (await db.collection(COLLECTIONS.followUps).doc(VISIT).get()).exists;

    it('ends the entitlement and leaves a line in the operation log', async () => {
      await seed(
        {
          required: true,
          sourceAppointmentId: VISIT,
          sourceFollowUpId: VISIT,
          contact: { version: 1 }
        },
        {},
        { decision: 'required', dueAt: '2030-02-01T04:15:00.000Z' }
      );
      await remove();
      expect((await stateRef().get()).exists).toBe(false);
      expect(await instruction()).toBe(false);
      const events = await endedEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        resourceId: VISIT,
        reasonCode: 'created_in_error',
        before: {
          followUpStatus: 'required',
          dueAt: '2030-02-01T04:15:00.000Z'
        },
        after: { followUpStatus: 'not_required', dueAt: null }
      });
      await expect(
        repository.reserve(
          bookingRequest({
            appointmentId: 'follow_after_delete',
            slotId: 'slot_20300102_1215',
            bookingKind: 'follow_up',
            idempotencyKey: 'idem_follow_after_delete'
          })
        )
      ).rejects.toMatchObject({ code: 'FOLLOW_UP_NOT_ENTITLED' });
    });

    it.each([
      ['made from that visit', { sourceAppointmentId: VISIT }],
      ['that names no source visit', {}]
    ])('keeps a booked follow-up %s', async (_name, source) => {
      await seed({
        required: true,
        sourceAppointmentId: VISIT,
        sourceFollowUpId: VISIT,
        activeFollowUpAppointmentId: 'follow_booked',
        contact: { version: 1 }
      });
      await db
        .collection(COLLECTIONS.appointments)
        .doc('follow_booked')
        .set({
          patientId: PATIENT,
          slotId: 'slot_20300102_1215',
          bookingKind: 'follow_up',
          status: 'confirmed',
          ...source,
          startsAt: '2030-01-02T04:15:00.000Z'
        });
      await remove();
      expect((await stateRef().get()).data()).toEqual({
        required: false,
        activeFollowUpAppointmentId: 'follow_booked',
        updatedAt: REQUESTED_AT
      });
      // It no longer names the visit that is gone, so that a decision on
      // another visit does not contradict it.
      expect(
        (
          await db
            .collection(COLLECTIONS.appointments)
            .doc('follow_booked')
            .get()
        ).data()
      ).not.toHaveProperty('sourceAppointmentId');
      expect(
        (
          await db
            .collection(COLLECTIONS.appointments)
            .doc('follow_booked')
            .get()
        ).data()?.['status']
      ).toBe('confirmed');
      expect(await endedEvents()).toHaveLength(1);
    });

    it.each(['required', 'not_required'] as const)(
      'stays readable when another visit is then recorded as %s',
      async (decision) => {
        await seed({
          required: true,
          sourceAppointmentId: VISIT,
          sourceFollowUpId: VISIT,
          activeFollowUpAppointmentId: 'follow_booked'
        });
        const appointments = db.collection(COLLECTIONS.appointments);
        await appointments.doc('follow_booked').set({
          patientId: PATIENT,
          slotId: 'slot_20300102_1215',
          bookingKind: 'follow_up',
          status: 'confirmed',
          sourceAppointmentId: VISIT,
          sourceFollowUpId: VISIT,
          startsAt: '2030-01-02T04:15:00.000Z'
        });
        await appointments.doc('visit_kept').set({
          patientId: PATIENT,
          slotId: OTHER_SLOT_ID,
          bookingKind: 'initial',
          status: 'completed',
          startsAt: '2030-01-01T04:30:00.000Z'
        });
        await remove();
        const audit = bookingRequest().audit;
        const record = (key: string) =>
          repository.recordFollowUp({
            appointmentId: 'visit_kept',
            decision,
            audit,
            requestedAt: REQUESTED_AT,
            idempotency: followUpAppointmentIdempotency({
              key,
              actorId: audit.actorId,
              appointmentId: 'visit_kept',
              decision
            })
          });
        await record('idem_record_on_kept_visit');
        expect(
          resolveEffectiveFollowUpState(
            (await stateRef().get()).data(),
            PATIENT,
            (await appointments.doc('follow_booked').get()).data()
          )
        ).toEqual({
          kind: 'resolved',
          state: {
            required: decision === 'required',
            sourceAppointmentId: 'visit_kept',
            sourceFollowUpId: 'visit_kept',
            activeFollowUpAppointmentId: 'follow_booked'
          }
        });
        // Still revisable, not locked.
        await expect(record('idem_record_again')).resolves.toMatchObject({
          replayed: false
        });
      }
    );

    it('drops a pointer to a follow-up that has already ended', async () => {
      await seed({
        required: true,
        sourceAppointmentId: VISIT,
        activeFollowUpAppointmentId: 'follow_ended'
      });
      const ended = db.collection(COLLECTIONS.appointments).doc('follow_ended');
      await ended.set({
        patientId: PATIENT,
        slotId: 'slot_20300102_1215',
        bookingKind: 'follow_up',
        status: 'no_show',
        sourceAppointmentId: VISIT,
        startsAt: '2030-01-02T04:15:00.000Z'
      });
      await remove();
      expect((await stateRef().get()).exists).toBe(false);
      expect((await ended.get()).data()).not.toHaveProperty(
        'sourceAppointmentId'
      );
    });

    it('leaves a newer round of the same patient alone', async () => {
      const state = {
        required: true,
        sourceAppointmentId: 'visit_newer',
        sourceFollowUpId: 'visit_newer',
        updatedAt: REQUESTED_AT
      };
      await seed(state);
      await remove();
      expect((await stateRef().get()).data()).toEqual(state);
      expect(await instruction()).toBe(false);
      expect(await endedEvents()).toHaveLength(0);
    });

    it('clears a used-up round so the patient can be registered again', async () => {
      await seed(
        { required: false, sourceAppointmentId: VISIT },
        { bookingKind: 'follow_up' }
      );
      await remove();
      expect((await stateRef().get()).exists).toBe(false);
      expect(await endedEvents()).toHaveLength(0);
      await expect(
        repository.reserve(
          bookingRequest({
            appointmentId: 'follow_registered_again',
            slotId: 'slot_20300102_1215',
            bookingKind: 'follow_up',
            idempotencyKey: 'idem_follow_registered_again'
          }),
          undefined,
          { preLaunchPatient: true }
        )
      ).resolves.toMatchObject({ replayed: false });
    });
  });

  it('source owner fence rejects foreign source before any reservation writes', async () => {
    const sourceId = 'appointment_foreign_source';
    await db.collection(COLLECTIONS.appointments).doc(sourceId).set({
      patientId: 'patient_002',
      bookingKind: 'initial',
      status: 'completed',
      startsAt: '2030-01-01T04:00:00.000Z'
    });
    await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
      required: true,
      sourceAppointmentId: sourceId
    });
    const snapshot = async () =>
      Promise.all(
        Object.values(COLLECTIONS).map(async (name) =>
          (await db.collection(name).get()).docs.map((doc) => ({
            id: doc.id,
            data: doc.data()
          }))
        )
      );
    const before = await snapshot();
    await expect(
      repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_follow_new',
          slotId: 'slot_20300102_1215',
          bookingKind: 'follow_up',
          idempotencyKey: 'idem_follow_new'
        })
      )
    ).rejects.toMatchObject({ code: 'FOLLOW_UP_NOT_ENTITLED' });
    expect(await snapshot()).toEqual(before);
  });

  it('effective follow-up permits a completed visit which is the next round source', async () => {
    const sourceId = 'appointment_previous_follow_up';
    await db.collection(COLLECTIONS.appointments).doc(sourceId).set({
      slotId: 'slot_20300102_1245',
      startsAt: '2030-01-02T04:45:00.000Z',
      patientId: 'patient_001',
      bookingKind: 'follow_up',
      status: 'completed',
      sourceAppointmentId: 'appointment_source_001'
    });
    await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
      required: true,
      sourceAppointmentId: sourceId,
      activeFollowUpAppointmentId: sourceId
    });
    await repository.reserve(
      bookingRequest({
        appointmentId: 'appointment_follow_new',
        slotId: 'slot_20300102_1215',
        bookingKind: 'follow_up',
        idempotencyKey: 'idem_follow_new'
      })
    );
    expect(
      (
        await db
          .collection(COLLECTIONS.appointments)
          .doc('appointment_follow_new')
          .get()
      ).data()
    ).toMatchObject({ sourceAppointmentId: sourceId });
    expect(
      (
        await db.collection(COLLECTIONS.followUpState).doc('patient_001').get()
      ).data()
    ).toMatchObject({
      required: true,
      sourceAppointmentId: sourceId,
      activeFollowUpAppointmentId: 'appointment_follow_new'
    });
  });

  it('allows only one concurrent follow_up reservation per entitled patient', async () => {
    await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001'
    });

    const settled = await Promise.allSettled([
      repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_follow_a',
          slotId: 'slot_20300102_1215',
          bookingKind: 'follow_up',
          idempotencyKey: 'idem_follow_a'
        })
      ),
      repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_follow_b',
          slotId: 'slot_20300102_1245',
          bookingKind: 'follow_up',
          idempotencyKey: 'idem_follow_b'
        })
      )
    ]);

    expect(
      settled.filter((entry) => entry.status === 'fulfilled')
    ).toHaveLength(1);
    expect(settled.filter((entry) => entry.status === 'rejected')).toHaveLength(
      1
    );
    const lost = settled.find((entry) => entry.status === 'rejected');
    expect(lost).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'FOLLOW_UP_ALREADY_SCHEDULED' })
    });

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.size).toBe(1);
    const state = await db
      .collection(COLLECTIONS.followUpState)
      .doc('patient_001')
      .get();
    expect(state.data()?.['activeFollowUpAppointmentId']).toBe(
      appointments.docs[0]?.id
    );
  });

  // AUD-08: the transaction owns the replay, and it runs before the follow-up
  // entitlement check, which the first booking has by then made impossible.
  it('replays a follow_up retried with the same key and rejects other content for it', async () => {
    await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
      required: true,
      sourceAppointmentId: 'appointment_source_001',
      sourceFollowUpId: 'follow_up_001'
    });
    const request = bookingRequest({
      appointmentId: 'appointment_follow_replay',
      slotId: 'slot_20300102_1215',
      bookingKind: 'follow_up',
      idempotencyKey: 'idem_follow_replay'
    });

    await repository.reserve(request);
    await expect(
      repository.reserve({
        ...request,
        appointmentId: 'appointment_follow_replay_retry'
      })
    ).resolves.toEqual({
      appointmentId: 'appointment_follow_replay',
      replayed: true,
      startsAt: '2030-01-02T04:15:00.000Z'
    });
    await expect(
      repository.reserve(
        bookingRequest({
          appointmentId: 'appointment_follow_replay_other',
          slotId: 'slot_20300102_1245',
          bookingKind: 'follow_up',
          idempotencyKey: 'idem_follow_replay'
        })
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    const appointments = await db.collection(COLLECTIONS.appointments).get();
    expect(appointments.docs.map((document) => document.id)).toEqual([
      'appointment_follow_replay'
    ]);
  });
});
