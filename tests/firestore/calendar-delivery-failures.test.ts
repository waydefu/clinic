import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp
} from '@beauessence/domain';

import { readOutboxQueueSnapshot } from '../../apps/worker/src/internal-test-outbox-runtime.js';
import {
  invariantStore,
  runCalendarInvariants
} from '../../apps/worker/src/calendar-invariants.js';
import { InMemoryCalendar } from '../../apps/worker/src/calendar-port.js';
import {
  APPOINTMENTS_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor,
  PATIENTS_COLLECTION
} from '../../apps/worker/src/outbox-processor.js';
import { FirestoreCalendarDeliveryRepository } from '../../apps/api/src/firestore/calendar-delivery.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// OWNER-ANSWERS-2026-12-17: the failures list reads what the real worker left
// behind. Needs the composite index outbox_jobs (idempotencyKey, status,
// createdAt) from firestore.indexes.json; the emulator does not enforce it, so
// the deploy window is what proves it.
const BEFORE = '2030-01-01T00:00:00.000Z';
const FAILED_AT = '2030-01-01T01:00:00.000Z';
const LATER_AT = '2030-01-01T02:00:00.000Z';
const APPOINTMENT = 'appointment_failure_001';
const PATIENT = 'patient_failure_001';
let app: App;
let db: Firestore;
let calendar: InMemoryCalendar;
const repository = () => new FirestoreCalendarDeliveryRepository(db);
const processor = () =>
  new OutboxProcessor(
    db,
    calendar,
    undefined,
    () => 0.5,
    () => 0,
    'worker_a'
  );
const seedJob = (id: string, createdAt: string, status: string) =>
  db
    .collection(OUTBOX_COLLECTION)
    .doc(id)
    .set({
      type: 'calendar_projection_requested',
      appointmentId: APPOINTMENT,
      appointmentStatus: 'confirmed',
      correlationId: 'corr_failure_001',
      causationId: 'audit_failure_001',
      idempotencyKey: calendarEventIdForAppointment(APPOINTMENT),
      status,
      attempts: 0,
      createdAt,
      ...(status === 'pending'
        ? { nextAttemptAt: createdAt }
        : { settledAt: createdAt })
    });

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-delivery-${Date.now()}`
  );
  db = getFirestore(app);
});
afterAll(async () => {
  await deleteApp(app);
});
beforeEach(async () => {
  for (const name of [
    OUTBOX_COLLECTION,
    APPOINTMENTS_COLLECTION,
    PATIENTS_COLLECTION
  ]) {
    const refs = await db.collection(name).listDocuments();
    await Promise.all(refs.map((ref) => ref.delete()));
  }
  calendar = new InMemoryCalendar();
  await db.collection(APPOINTMENTS_COLLECTION).doc(APPOINTMENT).set({
    status: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z',
    bookingKind: 'initial',
    slotId: 'slot_failure_001',
    patientId: PATIENT
  });
  await db
    .collection(PATIENTS_COLLECTION)
    .doc(PATIENT)
    .set({ name: '合成患者甲' });
});

describe('calendar delivery failures against the real worker output', () => {
  it('lists and counts a removal that goes on retrying past the limit', async () => {
    await db.collection(APPOINTMENTS_COLLECTION).doc(APPOINTMENT).delete();
    await seedJob('outbox_failure_deleted_a', BEFORE, 'pending');
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_failure_deleted_a')
      .update({ appointmentStatus: 'deleted', attempts: 30 });
    calendar.failNext(1);
    expect(await processor().processDue(FAILED_AT, 1)).toMatchObject({
      retried: 1
    });

    expect((await repository().list()).items).toEqual([
      {
        appointmentId: APPOINTMENT,
        action: 'remove',
        lastAttemptAt: FAILED_AT
      }
    ]);
    expect(await readOutboxQueueSnapshot(db, FAILED_AT)).toMatchObject({
      pending: 1,
      deadLettered: 1
    });
  });

  it('lists a job the worker dead-lettered, then drops it when a later job goes through', async () => {
    await seedJob('outbox_failure_confirmed_a', BEFORE, 'pending');
    calendar.failNext(1, false);
    expect(await processor().processDue(FAILED_AT, 1)).toMatchObject({
      deadLettered: 1
    });

    const answer = await repository().list();
    expect(answer).toEqual({
      items: [
        {
          appointmentId: APPOINTMENT,
          patientName: '合成患者甲',
          startsAt: '2030-01-02T04:00:00.000Z',
          action: 'create',
          lastAttemptAt: FAILED_AT
        }
      ],
      truncated: false
    });
    expect(JSON.stringify(answer)).not.toContain('outbox_failure');

    await seedJob('outbox_failure_rescheduled_b', LATER_AT, 'pending');
    expect(await processor().processDue(LATER_AT, 1)).toMatchObject({
      completed: 1
    });
    expect(await repository().list()).toEqual({ items: [], truncated: false });
  });

  it('keeps the failure and omits the name once the patient is archived', async () => {
    await seedJob('outbox_failure_confirmed_a', BEFORE, 'pending');
    calendar.failNext(1, false);
    await processor().processDue(FAILED_AT, 1);
    await db
      .collection(PATIENTS_COLLECTION)
      .doc(PATIENT)
      .update({ archivedAt: FAILED_AT });
    const { items } = await repository().list();
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('patientName');
  });

  // The three places that report a failure, over the same documents.
  const reported = async () => {
    const run = await runCalendarInvariants({
      store: invariantStore(db),
      calendar: { listOurEvents: () => Promise.resolve({ events: [] }) },
      now: () => LATER_AT
    });
    expect(run.incomplete).toBe(false);
    return {
      snapshot: (await readOutboxQueueSnapshot(db, LATER_AT)).deadLettered,
      nightly: run.results.find((entry) => entry.code === 'delivery_in_time')
        ?.violations,
      listed: (await repository().list()).items.length
    };
  };

  it('stops counting a failure in all three places once a later job goes through', async () => {
    await seedJob('outbox_failure_confirmed_a', BEFORE, 'pending');
    calendar.failNext(1, false);
    await processor().processDue(FAILED_AT, 1);
    expect(await reported()).toEqual({ snapshot: 1, nightly: 1, listed: 1 });

    await seedJob('outbox_failure_arrived_b', LATER_AT, 'pending');
    await processor().processDue(LATER_AT, 1);
    expect(await reported()).toEqual({ snapshot: 0, nightly: 0, listed: 0 });

    // The next failure is a new signal, not the same number as before.
    await seedJob(
      'outbox_failure_arrived_c',
      '2030-01-01T02:00:01.000Z',
      'dead_letter'
    );
    expect(await reported()).toEqual({ snapshot: 1, nightly: 1, listed: 1 });
  });

  it('keeps a failure counted when the later job was settled without being sent', async () => {
    const jobs = db.collection(OUTBOX_COLLECTION);
    await seedJob('outbox_failure_confirmed_a', BEFORE, 'dead_letter');
    await seedJob('outbox_calendar_review_b', FAILED_AT, 'completed');
    await jobs.doc('outbox_calendar_review_b').update({
      lastError: 'Not sent: staff have a newer Google change to decide.'
    });
    expect(await reported()).toEqual({ snapshot: 1, nightly: 1, listed: 1 });

    await seedJob('outbox_calendar_review_c', LATER_AT, 'completed');
    expect(await reported()).toEqual({ snapshot: 0, nightly: 0, listed: 0 });
  });

  it('lists an older change that failed to the end after a newer one was written, until it is sent again', async () => {
    const jobs = db.collection(OUTBOX_COLLECTION);
    // Google fails for hours. Both wait, and the newer one is due first.
    await seedJob('outbox_failure_rescheduled_a', BEFORE, 'pending');
    await jobs
      .doc('outbox_failure_rescheduled_a')
      .update({ attempts: 11, nextAttemptAt: LATER_AT });
    await seedJob('outbox_failure_rescheduled_b', FAILED_AT, 'pending');
    expect(await processor().processDue(FAILED_AT)).toMatchObject({
      completed: 1
    });
    calendar.failNext(1);
    expect(await processor().processDue(LATER_AT)).toMatchObject({
      deadLettered: 1
    });
    expect(await reported()).toEqual({ snapshot: 1, nightly: 1, listed: 1 });

    await processor().requeue(
      'outbox_failure_rescheduled_a',
      'operator_a',
      LATER_AT
    );
    expect(await processor().processDue(LATER_AT)).toMatchObject({
      completed: 1
    });
    expect(await reported()).toEqual({ snapshot: 0, nightly: 0, listed: 0 });
  });

  const outdated = 'Not sent: the patient was archived or restored since.';
  it.each([
    { retentionOperation: 'archive', archived: false, says: outdated, left: 1 },
    { retentionOperation: 'archive', archived: true, says: undefined, left: 0 },
    { retentionOperation: 'restore', archived: true, says: outdated, left: 1 },
    { retentionOperation: 'restore', archived: false, says: undefined, left: 0 }
  ])(
    'leaves $left of an earlier failure after an $retentionOperation, the patient archived by then: $archived',
    async ({ retentionOperation, archived, says, left }) => {
      await seedJob('outbox_failure_confirmed_a', BEFORE, 'pending');
      calendar.failNext(1, false);
      await processor().processDue(FAILED_AT, 1);
      if (archived)
        await db
          .collection(PATIENTS_COLLECTION)
          .doc(PATIENT)
          .update({ archivedAt: LATER_AT });
      await seedJob('outbox_failure_retention_b', LATER_AT, 'pending');
      const job = db
        .collection(OUTBOX_COLLECTION)
        .doc('outbox_failure_retention_b');
      await job.update({
        retentionOperation,
        ...(retentionOperation === 'archive'
          ? { retentionArchivedAt: LATER_AT }
          : {})
      });
      await processor().processDue(LATER_AT);
      const { status, lastError } = (await job.get()).data()!;
      expect({ status, lastError }).toEqual({
        status: 'completed',
        lastError: says
      });
      expect(await reported()).toEqual({
        snapshot: left,
        nightly: left,
        listed: left
      });
    }
  );

  it('counts a failed reminder until its own event goes through, whatever its visit does', async () => {
    const reminder = {
      followUpSourceId: APPOINTMENT,
      idempotencyKey: calendarEventIdForFollowUp(APPOINTMENT)
    };
    const jobs = db.collection(OUTBOX_COLLECTION);
    await seedJob('outbox_followup_a', BEFORE, 'dead_letter');
    await jobs.doc('outbox_followup_a').update(reminder);
    await seedJob('outbox_failure_arrived_b', FAILED_AT, 'completed');
    // The manager's list is about appointments and never shows a reminder.
    expect(await reported()).toEqual({ snapshot: 1, nightly: 1, listed: 0 });

    await seedJob('outbox_followup_c', FAILED_AT, 'completed');
    await jobs.doc('outbox_followup_c').update(reminder);
    expect(await reported()).toEqual({ snapshot: 0, nightly: 0, listed: 0 });
  });

  it('keeps a failed move counted when only the main event was written since', async () => {
    const moved = { historyStartsAt: ['2030-01-03T04:00:00.000Z'] };
    const jobs = db.collection(OUTBOX_COLLECTION);
    await seedJob('outbox_failure_rescheduled_a', BEFORE, 'dead_letter');
    await jobs.doc('outbox_failure_rescheduled_a').update(moved);
    await seedJob('outbox_failure_arrived_b', FAILED_AT, 'completed');
    expect(await reported()).toEqual({ snapshot: 1, nightly: 1, listed: 1 });

    await seedJob('outbox_failure_rescheduled_c', LATER_AT, 'completed');
    await jobs.doc('outbox_failure_rescheduled_c').update(moved);
    expect(await reported()).toEqual({ snapshot: 0, nightly: 0, listed: 0 });
  });
});
