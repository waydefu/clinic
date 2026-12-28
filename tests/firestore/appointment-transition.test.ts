import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type Firestore
} from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  createAppointmentIdempotency,
  followUpAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import {
  ConflictError,
  mapErrorToApiResponse
} from '../../apps/api/src/platform/errors/api-error.js';
import { AuditEventV2Schema } from '../../packages/contracts/src/audit.js';
import type { AppointmentTransition } from '@beauessence/domain';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
const projectId = LOCAL_FIREBASE_PROJECT_ID;

let app: App;
let db: Firestore;
let repository: FirestoreBookingRepository;

const NOW = '2026-07-21T09:00:00.000Z';
const WITHIN_HORIZON_AT = '2029-12-15T09:00:00.000Z';
const SLOT_A = 'slot_20300102_1200';
const SLOT_B = 'slot_20300102_1230';
const FOLLOW_UP_SLOT = 'slot_20300102_1215';
const APPOINTMENT = 'appointment_001';
// After APPOINTMENT's start, same Taipei day: when a no-show or arrival is timely.
const VISIT_AT = '2030-01-02T04:30:00.000Z';

async function wipe(): Promise<void> {
  for (const collection of Object.values(COLLECTIONS)) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(): Promise<void> {
  await db
    .collection('patients')
    .doc('patient_001')
    .set({ patientId: 'patient_001', phoneDigits: '0900000001' });
  await db.collection(COLLECTIONS.slots).doc(SLOT_A).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    reservationId: APPOINTMENT
  });
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT_B)
    .set({ kind: 'initial', startsAt: '2030-01-02T04:30:00.000Z' });
  await db
    .collection(COLLECTIONS.slots)
    .doc(FOLLOW_UP_SLOT)
    .set({ kind: 'follow_up', startsAt: '2030-01-02T04:15:00.000Z' });
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    slotId: SLOT_A,
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed'
  });
  await db.collection(COLLECTIONS.patientBookingGuards).doc('patient_001').set({
    activeAppointmentId: APPOINTMENT,
    status: 'confirmed',
    updatedAt: '2026-07-21T08:00:00.000Z'
  });
}

const transition = (
  kind: AppointmentTransition,
  key = `idem_${kind}`,
  requestedAt = kind === 'arrive' || kind === 'no_show' ? VISIT_AT : NOW
): Promise<{ appointmentId: string; replayed: boolean }> =>
  repository.transition({
    appointmentId: APPOINTMENT,
    transition: kind,
    audit: {
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      correlationId: `corr_${key}`,
      source: 'api',
      reasonCode: 'test_operator_action',
      policyVersion: null
    },
    requestedAt,
    idempotency: transitionAppointmentIdempotency({
      key,
      actorId: 'actor_front_desk_001',
      appointmentId: APPOINTMENT,
      transition: kind
    })
  });

const appointmentState = async () =>
  (await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).get()).data();
const slotState = async (id: string) =>
  (await db.collection(COLLECTIONS.slots).doc(id).get()).data();
const patientGuardState = async () =>
  await db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc('patient_001')
    .get();

beforeAll(() => {
  app = initializeApp({ projectId }, `transition-${Date.now()}`);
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
  await seed();
});

describe('appointment transitions in a Firestore transaction', () => {
  it('cancels and returns the slot to the pool', async () => {
    await transition('cancel');

    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
    expect((await patientGuardState()).exists).toBe(false);
  });

  it('leaves a slot that is already somebody else’s to them', async () => {
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_A)
      .update({ reservationId: 'appointment_other' });
    await transition('cancel');
    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(
      'appointment_other'
    );
  });

  it.each(['cancel', 'no_show'] as const)(
    'clears the active follow-up pointer when that follow-up ends by %s',
    async (kind) => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(APPOINTMENT)
        .update({ bookingKind: 'follow_up' });
      await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
        required: true,
        sourceAppointmentId: 'appointment_source_001',
        activeFollowUpAppointmentId: APPOINTMENT
      });

      await transition(kind);

      const state = (
        await db.collection(COLLECTIONS.followUpState).doc('patient_001').get()
      ).data();
      expect(state?.['activeFollowUpAppointmentId']).toBeUndefined();
      expect(state?.['required']).toBe(true);
      const jobs = await db
        .collection(COLLECTIONS.outboxJobs)
        .where('followUpSourceId', '==', 'appointment_source_001')
        .get();
      expect(jobs.docs.map((doc) => doc.data())).toEqual([
        expect.objectContaining({ appointmentStatus: 'follow_up_required' })
      ]);
    }
  );

  it.each(['cancel', 'no_show'] as const)(
    'source owner fence preserves legitimate %s without cross-patient reminder',
    async (kind) => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(APPOINTMENT)
        .update({ bookingKind: 'follow_up' });
      const sourceId = 'appointment_foreign_source';
      await db.collection(COLLECTIONS.appointments).doc(sourceId).set({
        patientId: 'patient_foreign',
        bookingKind: 'initial',
        status: 'completed'
      });
      const stateRef = db
        .collection(COLLECTIONS.followUpState)
        .doc('patient_001');
      await stateRef.set({
        required: true,
        sourceAppointmentId: sourceId,
        activeFollowUpAppointmentId: APPOINTMENT
      });
      await transition(kind);
      expect((await appointmentState())?.['status']).toBe(
        kind === 'cancel' ? 'cancelled' : 'no_show'
      );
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
    }
  );

  it('keeps a follow-up pointer that names another appointment', async () => {
    await db.collection(COLLECTIONS.followUpState).doc('patient_001').set({
      required: true,
      activeFollowUpAppointmentId: 'appointment_follow_up_other'
    });

    await transition('cancel');

    expect(
      (
        await db.collection(COLLECTIONS.followUpState).doc('patient_001').get()
      ).data()?.['activeFollowUpAppointmentId']
    ).toBe('appointment_follow_up_other');
  });

  it('effective follow-up preserves a newer active pointer when an older follow-up completes', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ bookingKind: 'follow_up' });
    const stateRef = db
      .collection(COLLECTIONS.followUpState)
      .doc('patient_001');
    const newerRound = {
      required: true,
      sourceAppointmentId: 'appointment_newer_source',
      activeFollowUpAppointmentId: 'appointment_newer_follow_up'
    };
    await stateRef.set(newerRound);
    await transition('arrive');
    await transition('complete');
    expect((await stateRef.get()).data()).toEqual(newerRound);
  });

  it('marks no_show and returns the slot to the pool', async () => {
    await transition('no_show');

    expect((await appointmentState())?.['status']).toBe('no_show');
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
    expect((await patientGuardState()).exists).toBe(false);
  });

  it('refuses a no-show before the start and keeps the slot and guard held', async () => {
    const before = {
      appointment: await appointmentState(),
      slot: await slotState(SLOT_A),
      guard: (await patientGuardState()).data()
    };
    await expect(
      transition('no_show', 'idem_early_no_show', NOW)
    ).rejects.toMatchObject({ code: 'TRANSITION_NOT_ALLOWED' });
    expect({
      appointment: await appointmentState(),
      slot: await slotState(SLOT_A),
      guard: (await patientGuardState()).data()
    }).toEqual(before);
    for (const collection of [
      COLLECTIONS.auditEvents,
      COLLECTIONS.outboxJobs,
      COLLECTIONS.idempotencyKeys
    ]) {
      expect((await db.collection(collection).get()).size).toBe(0);
    }

    // Same slot: another patient still meets the held reservation.
    await db
      .collection('patients')
      .doc('patient_002')
      .set({ patientId: 'patient_002', phoneDigits: '0900000002' });
    await expect(
      repository.reserve({
        appointmentId: 'appointment_contender',
        slotId: SLOT_A,
        patientId: 'patient_002',
        bookingKind: 'initial',
        itemId: 'service_snoring',
        audit: {
          actorId: 'actor_front_desk_001',
          actorRole: 'test_front_desk',
          correlationId: 'corr_contender_001',
          source: 'api',
          reasonCode: null,
          policyVersion: null
        },
        requestedAt: WITHIN_HORIZON_AT,
        idempotency: createAppointmentIdempotency({
          key: 'idem_contender_001',
          actorId: 'actor_front_desk_001',
          patientId: 'patient_002',
          slotId: SLOT_A,
          bookingKind: 'initial',
          itemId: 'service_snoring'
        })
      })
    ).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);

    // Same patient, other slot: the held appointment still takes the phone
    // (OR-22), although this older row has no phone guard.
    await expect(
      repository.reserve({
        appointmentId: 'appointment_other_slot',
        slotId: SLOT_B,
        patientId: 'patient_001',
        bookingKind: 'initial',
        itemId: 'service_snoring',
        audit: {
          actorId: 'actor_front_desk_001',
          actorRole: 'test_front_desk',
          correlationId: 'corr_other_slot_001',
          source: 'api',
          reasonCode: null,
          policyVersion: null
        },
        requestedAt: WITHIN_HORIZON_AT,
        idempotency: createAppointmentIdempotency({
          key: 'idem_other_slot_001',
          actorId: 'actor_front_desk_001',
          patientId: 'patient_001',
          slotId: SLOT_B,
          bookingKind: 'initial',
          itemId: 'service_snoring'
        })
      })
    ).rejects.toMatchObject({ reason: 'PHONE_ACTIVE_BOOKING_LIMIT' });
    expect(await patientGuardState().then((guard) => guard.data())).toEqual(
      before.guard
    );
  });

  it('lets the released slot be booked again', async () => {
    await transition('cancel');

    const result = await repository.reserve({
      appointmentId: 'appointment_002',
      slotId: SLOT_A,
      patientId: 'patient_001',
      bookingKind: 'initial',
      itemId: 'service_snoring',
      audit: {
        actorId: 'actor_front_desk_001',
        actorRole: 'test_front_desk',
        correlationId: 'corr_rebook_001',
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      requestedAt: WITHIN_HORIZON_AT,
      idempotency: createAppointmentIdempotency({
        key: 'idem_rebook_001',
        actorId: 'actor_front_desk_001',
        patientId: 'patient_001',
        slotId: SLOT_A,
        bookingKind: 'initial',
        itemId: 'service_snoring'
      })
    });

    expect(result).toEqual({
      appointmentId: 'appointment_002',
      replayed: false,
      startsAt: '2030-01-02T04:00:00.000Z'
    });
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(
      'appointment_002'
    );
  });

  // 完成到診是已經發生的事實，時段不該被別人搶走。
  it('keeps the slot reserved when the visit is arrived and then completed', async () => {
    await transition('arrive');
    expect((await appointmentState())?.['status']).toBe('arrived');
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);
    expect((await patientGuardState()).exists).toBe(true);

    await transition('complete');

    const appointment = await appointmentState();
    expect(appointment?.['status']).toBe('completed');
    expect(appointment?.['completedAt']).toBe(NOW);
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);
    expect((await patientGuardState()).exists).toBe(false);
  });

  it('keeps the slot reserved while a cancellation is only requested', async () => {
    await transition('request_cancellation');

    expect((await appointmentState())?.['status']).toBe(
      'cancellation_requested'
    );
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);
    expect((await patientGuardState()).data()).toEqual({
      activeAppointmentIds: [APPOINTMENT],
      updatedAt: NOW
    });
  });

  it('marks an old cancellation request as arrived, and keeps its slot and place', async () => {
    await transition('request_cancellation');
    await transition('arrive');
    expect(await appointmentState()).toMatchObject({ status: 'arrived' });
    expect(await slotState(SLOT_A)).toMatchObject({
      reservationId: APPOINTMENT
    });
    expect((await patientGuardState()).data()).toMatchObject({
      activeAppointmentIds: [APPOINTMENT]
    });
  });

  it('writes an audit event and an outbox job with every transition', async () => {
    await transition('cancel');

    const cancelRecordId = transitionAppointmentIdempotency({
      key: 'idem_cancel',
      actorId: 'actor_front_desk_001',
      appointmentId: APPOINTMENT,
      transition: 'cancel'
    }).recordId;

    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    expect(audits.size).toBe(1);
    expect(AuditEventV2Schema.parse(audits.docs[0]?.data())).toEqual({
      eventId: `audit_appointment_001_cancelled_${cancelRecordId}`,
      occurredAt: NOW,
      actorId: 'actor_front_desk_001',
      actorRole: 'test_front_desk',
      action: 'appointment_cancelled',
      resourceType: 'appointment',
      resourceId: APPOINTMENT,
      before: {
        status: 'confirmed',
        slotId: SLOT_A
      },
      after: {
        status: 'cancelled',
        slotId: SLOT_A
      },
      reasonCode: 'test_operator_action',
      result: 'succeeded',
      correlationId: 'corr_idem_cancel',
      source: 'api',
      policyVersion: null,
      schemaVersion: 2
    });
    expect(outbox.size).toBe(1);
    expect(outbox.docs[0]?.data()).toMatchObject({
      appointmentStatus: 'cancelled',
      correlationId: 'corr_idem_cancel',
      causationId: `audit_appointment_001_cancelled_${cancelRecordId}`,
      status: 'pending',
      attempts: 0
    });
  });

  it('replays an idempotency key instead of transitioning twice', async () => {
    const first = await transition('cancel');
    const second = await transition('cancel');

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('replays arrival as arrived after completion', async () => {
    const first = await transition('arrive');
    await transition('complete');
    expect(await transition('arrive')).toEqual({ ...first, replayed: true });
  });

  it('rejects the same transition-scoped key when the command changes', async () => {
    await transition('cancel', 'idem_transition_shared');

    await expect(
      transition('complete', 'idem_transition_shared')
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('rejects a transition the state machine does not allow, writing nothing', async () => {
    await transition('cancel');

    await expect(
      transition('complete', 'idem_complete_after_cancel')
    ).rejects.toThrow(/cannot be complete/i);

    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(1);
  });

  it('lets only one of many concurrent cancellations win', async () => {
    const attempts = Array.from({ length: 6 }, (_, index) =>
      transition('cancel', `idem_race_${index}`)
    );
    const settled = await Promise.allSettled(attempts);

    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('never deletes a guard that points at another appointment', async () => {
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc('patient_001')
      .update({ activeAppointmentId: 'appointment_newer' });

    await expect(transition('cancel')).rejects.toThrow(/guard/i);
    expect((await patientGuardState()).data()?.['activeAppointmentId']).toBe(
      'appointment_newer'
    );
    expect((await appointmentState())?.['status']).toBe('confirmed');
  });

  it('rejects an unreadable appointment without writing', async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ status: 'mystery' });

    await expect(transition('cancel')).rejects.toMatchObject({
      code: 'INVALID_VALUE',
      message: 'The appointment is unreadable.'
    });
    expect((await appointmentState())?.['status']).toBe('mystery');
  });
});

describe('reschedule in a Firestore transaction', () => {
  const reschedule = (targetSlotId: string, key = 'idem_reschedule') =>
    repository.reschedule({
      appointmentId: APPOINTMENT,
      targetSlotId,
      audit: {
        actorId: 'actor_front_desk_001',
        actorRole: 'test_front_desk',
        correlationId: `corr_${key}`,
        source: 'api',
        reasonCode: 'test_operator_reschedule',
        policyVersion: null
      },
      requestedAt: WITHIN_HORIZON_AT,
      idempotency: rescheduleAppointmentIdempotency({
        key,
        actorId: 'actor_front_desk_001',
        appointmentId: APPOINTMENT,
        targetSlotId
      })
    });

  it('releases the old slot and takes the new one atomically', async () => {
    await reschedule(SLOT_B);

    const appointment = await appointmentState();
    expect(appointment?.['slotId']).toBe(SLOT_B);
    expect(appointment?.['startsAt']).toBe('2030-01-02T04:30:00.000Z');
    expect(appointment?.['status']).toBe('confirmed');
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
    expect((await slotState(SLOT_B))?.['reservationId']).toBe(APPOINTMENT);
    expect((await patientGuardState()).data()).toEqual({
      activeAppointmentIds: [APPOINTMENT],
      updatedAt: WITHIN_HORIZON_AT
    });
    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(AuditEventV2Schema.parse(audits.docs[0]?.data())).toMatchObject({
      action: 'appointment_rescheduled',
      resourceId: APPOINTMENT,
      before: {
        status: 'confirmed',
        slotId: SLOT_A
      },
      after: {
        status: 'confirmed',
        slotId: SLOT_B
      },
      reasonCode: 'test_operator_reschedule',
      result: 'succeeded',
      correlationId: 'corr_idem_reschedule',
      schemaVersion: 2
    });
  });

  it('does not consume a third allowance when rescheduling one of two active bookings', async () => {
    const slotC = 'slot_20300102_1300';
    await db.collection(COLLECTIONS.slots).doc(slotC).set({
      kind: 'initial',
      startsAt: '2030-01-02T05:00:00.000Z'
    });
    // Two ahead on one phone only exist in bookings made before OR-22.
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_B)
      .update({ reservationId: 'appointment_002' });
    await db.collection(COLLECTIONS.appointments).doc('appointment_002').set({
      slotId: SLOT_B,
      startsAt: '2030-01-02T04:30:00.000Z',
      patientId: 'patient_001',
      bookingKind: 'initial',
      status: 'confirmed'
    });
    await db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc('patient_001')
      .set({
        activeAppointmentIds: [APPOINTMENT, 'appointment_002'],
        updatedAt: NOW
      });

    await reschedule(slotC, 'idem_reschedule_with_sibling');

    expect(
      (await patientGuardState()).data()?.['activeAppointmentIds']
    ).toEqual([APPOINTMENT, 'appointment_002']);
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
    expect((await slotState(slotC))?.['reservationId']).toBe(APPOINTMENT);
    expect((await slotState(SLOT_B))?.['reservationId']).toBe(
      'appointment_002'
    );
  });

  it('restores a requested cancellation to confirmed', async () => {
    await transition('request_cancellation');
    await reschedule(SLOT_B);

    expect((await appointmentState())?.['status']).toBe('confirmed');
  });

  it('records a repeated cancellation_requested as a distinct occurrence', async () => {
    await transition('request_cancellation', 'idem_request_first');
    await reschedule(SLOT_B, 'idem_restore_first');
    await transition('request_cancellation', 'idem_request_second');

    const audits = await db.collection(COLLECTIONS.auditEvents).get();
    expect(audits.size).toBe(3);
    const eventIds = audits.docs.map((document) => document.id);
    expect(new Set(eventIds).size).toBe(3);

    const outbox = await db.collection(COLLECTIONS.outboxJobs).get();
    const jobIds = outbox.docs.map((document) => document.id);
    expect(new Set(jobIds).size).toBe(outbox.size);
  });

  it('refuses to move onto the other booking grid, writing nothing', async () => {
    await expect(reschedule(FOLLOW_UP_SLOT)).rejects.toThrow(/booking kind/i);

    expect((await appointmentState())?.['slotId']).toBe(SLOT_A);
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);
    expect(
      (await slotState(FOLLOW_UP_SLOT))?.['reservationId']
    ).toBeUndefined();
  });

  it('refuses a slot another appointment already holds', async () => {
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_B)
      .update({ reservationId: 'appointment_002' });

    await expect(reschedule(SLOT_B)).rejects.toThrow(/not available/i);
    expect((await appointmentState())?.['slotId']).toBe(SLOT_A);
  });

  it('never leaves both slots held when reschedules race', async () => {
    const attempts = Array.from({ length: 5 }, (_, index) =>
      reschedule(SLOT_B, `idem_race_${index}`)
    );
    const settled = await Promise.allSettled(attempts);

    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
    expect((await slotState(SLOT_B))?.['reservationId']).toBe(APPOINTMENT);
  });

  it('replays an idempotency key instead of moving twice', async () => {
    const first = await reschedule(SLOT_B);
    const second = await reschedule(SLOT_B);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('does not confirm the first move once it was moved again', async () => {
    await reschedule(SLOT_B, 'move_first');
    await reschedule(SLOT_A, 'move_next');
    const before = await appointmentState();

    await expect(reschedule(SLOT_B, 'move_first')).rejects.toBeInstanceOf(
      ConflictError
    );

    expect(await appointmentState()).toEqual(before);
    expect((await slotState(SLOT_B))?.['reservationId']).toBeUndefined();
  });

  it('does not confirm the move once the appointment was cancelled', async () => {
    await reschedule(SLOT_B, 'move_first');
    await transition('cancel', 'cancel_after_move', WITHIN_HORIZON_AT);

    await expect(reschedule(SLOT_B, 'move_first')).rejects.toBeInstanceOf(
      ConflictError
    );
    expect((await appointmentState())?.['status']).toBe('cancelled');
  });

  it('rejects the same reschedule-scoped key for another target', async () => {
    await reschedule(SLOT_B, 'idem_reschedule_shared');

    await expect(
      reschedule(FOLLOW_UP_SLOT, 'idem_reschedule_shared')
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    expect((await appointmentState())?.['slotId']).toBe(SLOT_B);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('allows the same raw key in transition and reschedule scopes', async () => {
    await transition('request_cancellation', 'idem_cross_scope');
    const result = await reschedule(SLOT_B, 'idem_cross_scope');

    expect(result.replayed).toBe(false);
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      2
    );
  });
});

// Patient self-service window (10:00 Taipei on the appointment day). The
// transaction judges it after replaying a recorded key, against the
// appointment it read, so a same-key retry of a move that put the appointment
// past the cutoff is answered with the first result.
describe('patient self-service reschedule window in a Firestore transaction', () => {
  const SLOT_NEXT_WEEK = 'slot_20300109_1200';
  const SLOT_SAME_DAY_A = 'slot_20300102_1400';
  const SLOT_SAME_DAY_B = 'slot_20300102_1430';
  // 11:00 in Taipei on 2030-01-02: after that day's cutoff, while next week's
  // appointment is still inside its own window.
  const AFTER_CUTOFF_AT = '2030-01-02T03:00:00.000Z';

  beforeEach(async () => {
    await db.collection(COLLECTIONS.slots).doc(SLOT_A).set({
      kind: 'initial',
      startsAt: '2030-01-02T04:00:00.000Z'
    });
    await db.collection(COLLECTIONS.slots).doc(SLOT_NEXT_WEEK).set({
      kind: 'initial',
      startsAt: '2030-01-09T04:00:00.000Z',
      reservationId: APPOINTMENT
    });
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_SAME_DAY_A)
      .set({ kind: 'initial', startsAt: '2030-01-02T06:00:00.000Z' });
    await db
      .collection(COLLECTIONS.slots)
      .doc(SLOT_SAME_DAY_B)
      .set({ kind: 'initial', startsAt: '2030-01-02T06:30:00.000Z' });
    await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
      slotId: SLOT_NEXT_WEEK,
      startsAt: '2030-01-09T04:00:00.000Z'
    });
  });

  const move = (
    targetSlotId: string,
    key: string,
    who: 'patient' | 'staff' = 'patient'
  ) =>
    repository.reschedule({
      appointmentId: APPOINTMENT,
      targetSlotId,
      ...(who === 'patient' ? { expectedPatientId: 'patient_001' } : {}),
      audit: {
        actorId: who === 'patient' ? 'patient_001' : 'actor_front_desk_001',
        actorRole: who === 'patient' ? 'patient' : 'test_front_desk',
        correlationId: `corr_${key}`,
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      requestedAt: AFTER_CUTOFF_AT,
      idempotency: rescheduleAppointmentIdempotency({
        key,
        actorId: who === 'patient' ? 'patient_001' : 'actor_front_desk_001',
        appointmentId: APPOINTMENT,
        targetSlotId
      })
    });

  it('replays the same request after the move put the appointment past the cutoff', async () => {
    const first = await move(SLOT_SAME_DAY_A, 'idem_self_window');
    expect(first).toMatchObject({
      replayed: false,
      startsAt: '2030-01-02T06:00:00.000Z'
    });

    const retried = await move(SLOT_SAME_DAY_A, 'idem_self_window');

    expect(retried).toEqual({ ...first, replayed: true });
    expect((await appointmentState())?.['slotId']).toBe(SLOT_SAME_DAY_A);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('still rejects the same key for another target as a reused key', async () => {
    await move(SLOT_SAME_DAY_A, 'idem_self_window_other');

    await expect(
      move(SLOT_SAME_DAY_B, 'idem_self_window_other')
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    expect((await appointmentState())?.['slotId']).toBe(SLOT_SAME_DAY_A);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('refuses a new key once the appointment sits past the cutoff, and writes nothing', async () => {
    await move(SLOT_SAME_DAY_A, 'idem_self_window_first');
    const auditsBefore = (await db.collection(COLLECTIONS.auditEvents).get())
      .size;
    const outboxBefore = (await db.collection(COLLECTIONS.outboxJobs).get())
      .size;

    await expect(
      move(SLOT_SAME_DAY_B, 'idem_self_window_second')
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });

    expect((await appointmentState())?.['slotId']).toBe(SLOT_SAME_DAY_A);
    expect(
      (await slotState(SLOT_SAME_DAY_B))?.['reservationId']
    ).toBeUndefined();
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(
      auditsBefore
    );
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(
      outboxBefore
    );
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      1
    );
  });

  it('does not apply the patient window to staff', async () => {
    await move(SLOT_SAME_DAY_A, 'idem_staff_window_first', 'staff');

    await expect(
      move(SLOT_SAME_DAY_B, 'idem_staff_window_second', 'staff')
    ).resolves.toMatchObject({ replayed: false });
    expect((await appointmentState())?.['slotId']).toBe(SLOT_SAME_DAY_B);
  });
});

// Patient self-cancel window (10:00 Taipei on the appointment day). The
// transaction judges it after replaying a recorded key, against the
// appointment it read, so a same-key retry of a cancel sent after the cutoff is
// answered with the first result.
describe('patient self-service cancel window in a Firestore transaction', () => {
  // The seeded appointment is at 12:00 in Taipei on 2030-01-02; that day's
  // 10:00 cutoff is 02:00 UTC.
  const BEFORE_CUTOFF_AT = '2030-01-02T01:59:00.000Z';
  const AFTER_CUTOFF_AT = '2030-01-02T03:00:00.000Z';

  const cancelAs = (
    who: 'patient' | 'other_patient' | 'staff',
    key: string,
    requestedAt: string,
    kind: AppointmentTransition = 'cancel'
  ) => {
    const actorId =
      who === 'staff'
        ? 'actor_front_desk_001'
        : who === 'patient'
          ? 'patient_001'
          : 'patient_other';
    return repository.transition({
      appointmentId: APPOINTMENT,
      transition: kind,
      ...(who === 'staff' ? {} : { expectedPatientId: actorId }),
      audit: {
        actorId,
        actorRole: who === 'staff' ? 'test_front_desk' : 'patient',
        correlationId: `corr_${key}`,
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      requestedAt,
      idempotency: transitionAppointmentIdempotency({
        key,
        actorId,
        appointmentId: APPOINTMENT,
        transition: kind
      })
    });
  };

  it('lets the owning patient cancel before the cutoff', async () => {
    await expect(
      cancelAs('patient', 'idem_cancel_window_ok', BEFORE_CUTOFF_AT)
    ).resolves.toMatchObject({ replayed: false, status: 'cancelled' });

    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
  });

  it('replays the same request sent again after the cutoff has passed', async () => {
    const first = await cancelAs(
      'patient',
      'idem_cancel_window_replay',
      BEFORE_CUTOFF_AT
    );
    expect(first).toMatchObject({ replayed: false, status: 'cancelled' });

    const retried = await cancelAs(
      'patient',
      'idem_cancel_window_replay',
      AFTER_CUTOFF_AT
    );

    expect(retried).toEqual({ ...first, replayed: true });
    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(1);
  });

  it('still rejects the same key for another transition as a reused key', async () => {
    await cancelAs('patient', 'idem_cancel_window_other', BEFORE_CUTOFF_AT);

    await expect(
      cancelAs(
        'patient',
        'idem_cancel_window_other',
        AFTER_CUTOFF_AT,
        'request_cancellation'
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });

    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
  });

  it('refuses a first request after the cutoff, and writes nothing', async () => {
    await expect(
      cancelAs('patient', 'idem_cancel_window_late', AFTER_CUTOFF_AT)
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });

    expect((await appointmentState())?.['status']).toBe('confirmed');
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);
    expect((await patientGuardState()).exists).toBe(true);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(0);
    expect((await db.collection(COLLECTIONS.outboxJobs).get()).size).toBe(0);
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      0
    );
  });

  // 人已經在診所：客人頁上的取消不做，櫃台的照做；爽約誰都不能標。
  it('leaves an arrived visit alone unless staff cancel it', async () => {
    const row = db.collection(COLLECTIONS.appointments).doc(APPOINTMENT);
    await row.update({ status: 'arrived' });
    await expect(
      cancelAs('patient', 'idem_arrived_patient_01', BEFORE_CUTOFF_AT)
    ).rejects.toMatchObject({ code: 'TRANSITION_NOT_ALLOWED' });
    await expect(
      cancelAs('staff', 'idem_arrived_no_show_1', AFTER_CUTOFF_AT, 'no_show')
    ).rejects.toMatchObject({ code: 'TRANSITION_NOT_ALLOWED' });
    expect((await appointmentState())?.['status']).toBe('arrived');
    expect((await slotState(SLOT_A))?.['reservationId']).toBe(APPOINTMENT);
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(0);

    await cancelAs('staff', 'idem_arrived_staff_001', AFTER_CUTOFF_AT);
    expect((await appointmentState())?.['status']).toBe('cancelled');
    expect((await slotState(SLOT_A))?.['reservationId']).toBeUndefined();
  });

  it('refuses a new key once the cutoff has passed, although the appointment is already cancelled', async () => {
    await cancelAs('patient', 'idem_cancel_window_first', BEFORE_CUTOFF_AT);

    await expect(
      cancelAs('patient', 'idem_cancel_window_second', AFTER_CUTOFF_AT)
    ).rejects.toMatchObject({ code: 'CANCELLATION_WINDOW_CLOSED' });

    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(1);
    expect((await db.collection(COLLECTIONS.idempotencyKeys).get()).size).toBe(
      1
    );
  });

  it('reports another patient’s appointment as not found, never as a closed window', async () => {
    for (const requestedAt of [BEFORE_CUTOFF_AT, AFTER_CUTOFF_AT])
      await expect(
        cancelAs('other_patient', 'idem_cancel_window_bola', requestedAt)
      ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });

    expect((await appointmentState())?.['status']).toBe('confirmed');
    expect((await db.collection(COLLECTIONS.auditEvents).get()).size).toBe(0);
  });

  it('does not apply the patient window to staff', async () => {
    const first = await cancelAs(
      'staff',
      'idem_cancel_window_staff',
      AFTER_CUTOFF_AT
    );
    expect(first).toMatchObject({ replayed: false, status: 'cancelled' });

    await expect(
      cancelAs('staff', 'idem_cancel_window_staff', AFTER_CUTOFF_AT)
    ).resolves.toMatchObject({ replayed: true });
    expect((await appointmentState())?.['status']).toBe('cancelled');
  });
});

describe('current follow-up lineage and decision replay', () => {
  const prior = 'appointment_prior_visit';
  const patientId = 'patient_001';
  const decide = (
    appointmentId: string,
    decision: 'required' | 'not_required',
    key: string
  ) =>
    repository.recordFollowUp({
      appointmentId,
      decision,
      requestedAt: NOW,
      audit: {
        actorId: 'doctor_opaque',
        actorRole: 'test_doctor',
        correlationId: `corr_${key}`,
        source: 'api',
        reasonCode: null,
        policyVersion: null
      },
      idempotency: followUpAppointmentIdempotency({
        appointmentId,
        decision,
        actorId: 'doctor_opaque',
        key
      })
    });
  beforeEach(async () => {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(APPOINTMENT)
      .update({ status: 'completed' });
    await db.collection(COLLECTIONS.appointments).doc(prior).set({
      slotId: 'slot_prior_visit',
      startsAt: '2029-12-31T04:00:00.000Z',
      patientId,
      bookingKind: 'initial',
      status: 'completed'
    });
  });
  it('refuses a stale doctor decision when the newer visit owns the entitlement', async () => {
    await decide(prior, 'required', 'prior_decision');
    await decide(APPOINTMENT, 'required', 'current_decision');
    const stateRef = db.collection(COLLECTIONS.followUpState).doc(patientId);
    await stateRef.update({
      activeFollowUpAppointmentId: 'appointment_current_scheduled'
    });
    const before = (await stateRef.get()).data();
    await expect(
      decide(prior, 'not_required', 'obsolete_edit')
    ).rejects.toMatchObject({
      code: 'FOLLOW_UP_NOT_DECIDABLE',
      reason: 'FOLLOW_UP_NEWER_VISIT'
    });
    expect((await stateRef.get()).data()).toEqual(before);
    expect(
      (await db.collection(COLLECTIONS.followUps).doc(prior).get()).data()?.[
        'decision'
      ]
    ).toBe('required');
  });
  it('refuses an older visit while the newer source row still exists', async () => {
    await decide(APPOINTMENT, 'required', 'newer_decision');
    const stateRef = db.collection(COLLECTIONS.followUpState).doc(patientId);
    const before = (await stateRef.get()).data();
    expect(before).toMatchObject({ sourceAppointmentId: APPOINTMENT });
    expect(before?.['activeFollowUpAppointmentId']).toBeUndefined();

    await expect(
      decide(prior, 'not_required', 'older_round')
    ).rejects.toMatchObject({
      code: 'FOLLOW_UP_NOT_DECIDABLE',
      reason: 'FOLLOW_UP_NEWER_VISIT'
    });
    expect((await stateRef.get()).data()).toEqual(before);
  });
  describe('what a refused instruction says', () => {
    const booked = 'appointment_booked_return';
    const refusedUnchanged = async (
      appointmentId: string,
      key: string,
      refusal: Record<string, unknown>
    ) => {
      const everything = () =>
        Promise.all(
          Object.values(COLLECTIONS).map(async (name) =>
            (await db.collection(name).get()).docs.map((row) => [
              row.ref.path,
              row.data()
            ])
          )
        );
      const before = await everything();
      const failure = await decide(appointmentId, 'required', key).catch(
        (error: unknown) => error
      );
      expect(failure).toMatchObject({
        code: 'FOLLOW_UP_NOT_DECIDABLE',
        ...refusal
      });
      expect(await everything()).toEqual(before);
      return mapErrorToApiResponse(failure, 'corr_refused', { staff: true });
    };
    const bookReturn = async (startsAt = '2030-01-20T04:00:00.000Z') => {
      await db.collection(COLLECTIONS.appointments).doc(booked).set({
        slotId: 'slot_booked_return',
        startsAt,
        patientId,
        bookingKind: 'follow_up',
        status: 'confirmed',
        sourceAppointmentId: prior
      });
      await db
        .collection(COLLECTIONS.followUpState)
        .doc(patientId)
        .update({ activeFollowUpAppointmentId: booked });
    };

    it('names an open return visit of the earlier round, and takes the instruction once it is settled', async () => {
      await decide(prior, 'required', 'open_return_source');
      await bookReturn();
      const mapped = await refusedUnchanged(APPOINTMENT, 'open_return', {
        reason: 'FOLLOW_UP_ALREADY_SCHEDULED'
      });
      expect(mapped).toMatchObject({
        status: 409,
        body: {
          error: {
            code: 'CONFLICT',
            reason: 'FOLLOW_UP_ALREADY_SCHEDULED',
            message:
              '這位患者還有一筆回診預約沒處理，現在不能登錄這一次的回診指示。請先把那一筆完成看診、標記爽約或取消，再回來登錄。'
          }
        }
      });

      await db
        .collection(COLLECTIONS.appointments)
        .doc(booked)
        .update({ status: 'cancelled' });
      await expect(
        decide(APPOINTMENT, 'required', 'open_return_settled')
      ).resolves.toMatchObject({ appointmentId: APPOINTMENT });
    });

    it('names the later visit when both apply', async () => {
      await decide(APPOINTMENT, 'required', 'both_source');
      await bookReturn();
      await db
        .collection(COLLECTIONS.appointments)
        .doc(booked)
        .update({ sourceAppointmentId: APPOINTMENT });
      await refusedUnchanged(prior, 'both_apply', {
        reason: 'FOLLOW_UP_NEWER_VISIT'
      });
    });

    it.each([
      ['has no recorded time', { startsAt: FieldValue.delete() }],
      ['belongs to another patient', { patientId: 'patient_other' }]
    ])('names a source it cannot compare: it %s', async (_, patch) => {
      await decide(prior, 'required', 'unreadable_source');
      await db.collection(COLLECTIONS.appointments).doc(prior).update(patch);
      await refusedUnchanged(APPOINTMENT, 'unreadable', {
        reason: 'PATIENT_RECORD_UNREADABLE'
      });
    });

    it('keeps the generic wording when the visit itself just changed', async () => {
      await db
        .collection(COLLECTIONS.appointments)
        .doc(APPOINTMENT)
        .update({ status: 'arrived' });
      const mapped = await refusedUnchanged(APPOINTMENT, 'just_changed', {});
      expect(mapped.body.error).toMatchObject({
        code: 'CONFLICT',
        message: '資料狀態已變更，請重新整理後再試。'
      });
      expect(mapped.body.error).not.toHaveProperty('reason');
    });
  });
  it('deliberately lets an older visit decide once the newer source row was deleted', async () => {
    await decide(APPOINTMENT, 'required', 'newer_decision');
    await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).delete();

    // With no row to date the deleted source, the older round may decide and
    // becomes the new source (booking.repository.ts recordFollowUp).
    await expect(
      decide(prior, 'not_required', 'older_after_delete')
    ).resolves.toMatchObject({ decision: 'not_required', replayed: false });
    expect(
      (
        await db.collection(COLLECTIONS.followUpState).doc(patientId).get()
      ).data()
    ).toMatchObject({ required: false, sourceAppointmentId: prior });
  });
  it('lets a later visit decide after the current source visit was deleted', async () => {
    await decide(prior, 'not_required', 'prior_decision');
    // An administrator deletes the source row; the state still names it.
    await db.collection(COLLECTIONS.appointments).doc(prior).delete();
    const stateRef = db.collection(COLLECTIONS.followUpState).doc(patientId);
    expect((await stateRef.get()).data()).toMatchObject({
      sourceAppointmentId: prior
    });

    await expect(
      decide(APPOINTMENT, 'required', 'after_source_deleted')
    ).resolves.toMatchObject({ decision: 'required', replayed: false });
    expect((await stateRef.get()).data()).toMatchObject({
      required: true,
      sourceAppointmentId: APPOINTMENT
    });
    const superseded = (
      await db
        .collection(COLLECTIONS.outboxJobs)
        .where('followUpSourceId', '==', prior)
        .get()
    ).docs.map((doc) => doc.data()['appointmentStatus']);
    expect(superseded).toContain('follow_up_not_required');
  });
  it('supersedes the previous reminder when a newer visit records a decision', async () => {
    await decide(prior, 'required', 'prior_decision');
    await decide(APPOINTMENT, 'required', 'current_decision');
    const jobs = (
      await db
        .collection(COLLECTIONS.outboxJobs)
        .where('followUpSourceId', '==', prior)
        .get()
    ).docs.map((doc) => doc.data());
    expect(jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ appointmentStatus: 'follow_up_required' }),
        expect.objectContaining({ appointmentStatus: 'follow_up_not_required' })
      ])
    );
    expect(new Set(jobs.map((job) => job['idempotencyKey'])).size).toBe(1);
  });
  it('changing an instruction is not cancellation of a scheduled visit', async () => {
    await decide(APPOINTMENT, 'required', 'first_decision');
    const state = db.collection(COLLECTIONS.followUpState).doc(patientId);
    const scheduledId = 'appointment_follow_up_scheduled';
    await db.collection(COLLECTIONS.appointments).doc(scheduledId).set({
      slotId: 'slot_follow_up_scheduled',
      startsAt: '2030-01-02T04:15:00.000Z',
      patientId,
      bookingKind: 'follow_up',
      status: 'confirmed'
    });
    await state.update({ activeFollowUpAppointmentId: scheduledId });
    await decide(APPOINTMENT, 'not_required', 'changed_decision');
    await decide(APPOINTMENT, 'required', 'changed_again');
    expect((await state.get()).data()).toMatchObject({
      required: true,
      activeFollowUpAppointmentId: scheduledId
    });
    expect(
      (
        await db.collection(COLLECTIONS.appointments).doc(scheduledId).get()
      ).data()
    ).toMatchObject({ status: 'confirmed' });
  });
  it('returns the original decision after the same source is edited', async () => {
    const first = await decide(APPOINTMENT, 'required', 'first_decision');
    await decide(APPOINTMENT, 'not_required', 'next_decision');
    expect(await decide(APPOINTMENT, 'required', 'first_decision')).toEqual({
      ...first,
      replayed: true
    });
  });
});
