import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  toFollowUpRequest,
  toTransitionRequest
} from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  PATIENT_COLLECTIONS
} from '../../apps/api/src/patients/patient-directory.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';
import { PRE_LAUNCH_PATIENT_AUDIT_REASON } from '../../packages/domain/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// OWNER-ANSWERS-2026-12-17: a staff create for a person from before the system.
const NOW = '2029-12-15T09:00:00.000Z';
const SLOT = 'slot_20300102_1215';
const PERSON = {
  name: '合成患者丙',
  phone: '0900-000 801',
  birthDate: '--04-04',
  nationality: 'domestic' as const,
  privacyConsent: true as const
};
const STATE = 'patient_follow_up_states';

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let keyNumber = 0;

async function register(preLaunchPatient: boolean, appointmentId: string) {
  const prepared = await new FirestorePatientDirectory(db).prepareIntake(
    PERSON,
    NOW,
    () => 'patient_pre_launch'
  );
  return bookings.reserve(
    {
      appointmentId,
      slotId: SLOT,
      patientId: prepared.patientId,
      bookingKind: 'follow_up',
      itemId: 'service_snoring',
      audit: {
        actorId: 'actor_front_desk',
        actorRole: 'front_desk',
        correlationId: 'corr_001',
        source: 'api',
        reasonCode: preLaunchPatient ? PRE_LAUNCH_PATIENT_AUDIT_REASON : null,
        policyVersion: null
      },
      requestedAt: NOW,
      idempotency: createAppointmentIdempotency({
        key: `pre_launch_key_${String((keyNumber += 1)).padStart(4, '0')}`,
        actorId: 'actor_front_desk',
        patientId: prepared.patientId,
        slotId: SLOT,
        bookingKind: 'follow_up',
        itemId: 'service_snoring',
        ...(preLaunchPatient ? { preLaunchPatient: true as const } : {})
      })
    },
    prepared,
    preLaunchPatient ? { preLaunchPatient: true } : {}
  );
}

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    ...Object.values(PATIENT_COLLECTIONS)
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `pre-launch-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
});
beforeEach(async () => {
  await wipe();
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT)
    .set({ kind: 'follow_up', startsAt: '2030-01-02T04:15:00.000Z' });
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

describe('pre-launch follow-up', () => {
  it('books without a source visit and leaves a code-only audit event', async () => {
    await register(true, 'appointment_pre');
    const state = (
      await db.collection(STATE).doc('patient_pre_launch').get()
    ).data();
    expect(state).toEqual({
      required: true,
      activeFollowUpAppointmentId: 'appointment_pre',
      origin: 'pre_launch',
      originAppointmentId: 'appointment_pre',
      updatedAt: NOW
    });
    const appointment = (
      await db.collection(COLLECTIONS.appointments).doc('appointment_pre').get()
    ).data();
    expect(appointment).not.toHaveProperty('sourceAppointmentId');
    const events = await db.collection(COLLECTIONS.auditEvents).get();
    expect(events.size).toBe(1);
    const event = AuditEventV2Schema.parse(events.docs[0]?.data());
    expect(event.reasonCode).toBe('pre_launch_patient');
    expect(JSON.stringify(event)).not.toMatch(/合成|0900000801/);
  });

  it('is refused without the flag, leaving nothing behind', async () => {
    await expect(register(false, 'appointment_pre')).rejects.toMatchObject({
      code: 'FOLLOW_UP_NOT_ENTITLED'
    });
    expect((await db.collection(COLLECTIONS.appointments).get()).size).toBe(0);
    expect((await db.collection(STATE).get()).size).toBe(0);
    expect(
      (await db.collection(COLLECTIONS.slots).doc(SLOT).get()).data()
    ).not.toHaveProperty('reservationId');
  });

  // 那一筆還開著時，另一次看診的指示會被它用掉：先處理它，再登錄。
  it('keeps the instruction of another visit until it is settled', async () => {
    await register(true, 'follow_up_before_system');
    const patientId = 'patient_pre_launch';
    const appointments = db.collection('appointments');
    await appointments.doc('visit_done').set({
      patientId,
      slotId: 'slot_20300103_1200',
      bookingKind: 'initial',
      status: 'completed',
      startsAt: '2030-01-03T04:00:00.000Z'
    });
    const after = '2030-01-03T06:00:00.000Z';
    const audit = {
      actorId: 'actor_front_desk',
      actorRole: 'front_desk',
      correlationId: 'corr_002',
      source: 'api' as const,
      reasonCode: null,
      policyVersion: null
    };
    const decide = (key: string) =>
      bookings.recordFollowUp(
        toFollowUpRequest(
          'visit_done',
          { idempotencyKey: key, decision: 'required' },
          { requestedAt: after, audit }
        )
      );
    const state = async () =>
      (await db.collection(STATE).doc(patientId).get()).data();
    const before = await state();
    await expect(decide('decide_too_early_1')).rejects.toMatchObject({
      reason: 'FOLLOW_UP_ALREADY_SCHEDULED'
    });
    expect(await state()).toEqual(before);

    for (const transition of ['arrive', 'complete'] as const)
      await bookings.transition(
        toTransitionRequest(
          'follow_up_before_system',
          { idempotencyKey: `settle_old_${transition}` },
          transition,
          { requestedAt: after, audit }
        )
      );
    await decide('decide_afterwards_1');
    expect(await state()).toMatchObject({
      required: true,
      sourceAppointmentId: 'visit_done'
    });
  });

  it('does not book a second open follow-up for the same person', async () => {
    await register(true, 'appointment_pre');
    await expect(register(true, 'appointment_again')).rejects.toMatchObject({
      code: 'FOLLOW_UP_ALREADY_SCHEDULED'
    });
  });
});
