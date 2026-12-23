import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  calendarEventIdForAppointment,
  OUTBOX_MAX_ATTEMPTS
} from '@beauessence/domain';
import { InMemoryCalendar } from '../../apps/worker/src/calendar-port.js';
import {
  APPOINTMENTS_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor,
  PATIENTS_COLLECTION
} from '../../apps/worker/src/outbox-processor.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import {
  listDeadLetters,
  requeueJob
} from '../../scripts/calendar-outbox-requeue.mjs';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2031-03-01T00:00:00.000Z';
const later = (hours: number) =>
  new Date(Date.parse(NOW) + hours * 3_600_000).toISOString();
const JOB_ID = 'outbox_001';
const REQUEST = {
  jobId: JOB_ID,
  operator: 'operator_alpha',
  reason: 'provider_recovered'
};

let app: App;
let db: Firestore;
let calendar: InMemoryCalendar;
let processor: OutboxProcessor;

const readJob = () => db.collection(OUTBOX_COLLECTION).doc(JOB_ID).get();

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `requeue-script-${Date.now()}`
  );
  db = getFirestore(app);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  // An archived patient_001 left by another file would turn the job into a
  // removal, which succeeds instead of failing.
  for (const collection of [
    OUTBOX_COLLECTION,
    APPOINTMENTS_COLLECTION,
    PATIENTS_COLLECTION
  ])
    await Promise.all(
      (await db.collection(collection).listDocuments()).map((document) =>
        document.delete()
      )
    );
  calendar = new InMemoryCalendar();
  processor = new OutboxProcessor(db, calendar);
  await db.collection(APPOINTMENTS_COLLECTION).doc('appointment_001').set({
    status: 'confirmed',
    startsAt: '2031-04-01T04:00:00.000Z',
    bookingKind: 'initial',
    slotId: 'slot_001',
    patientId: 'patient_001'
  });
  await db
    .collection(OUTBOX_COLLECTION)
    .doc(JOB_ID)
    .set({
      appointmentId: 'appointment_001',
      correlationId: 'correlation_001',
      causationId: 'causation_001',
      idempotencyKey: calendarEventIdForAppointment('appointment_001'),
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      createdAt: NOW,
      nextAttemptAt: NOW
    });
});

describe('calendar outbox requeue script', () => {
  it('leaves the dead letter untouched on a dry run, then delivers it on the same event', async () => {
    // Every attempt reaches the calendar but its answer is lost.
    calendar.failNextAfterWrite(OUTBOX_MAX_ATTEMPTS);
    for (let attempt = 0; attempt < OUTBOX_MAX_ATTEMPTS; attempt += 1)
      await processor.processDue(later(attempt * 2));
    const dead = await readJob();
    expect(dead.data()?.['status']).toBe('dead_letter');
    const eventIds = [...calendar.events.keys()];
    expect(eventIds).toHaveLength(1);

    expect(await listDeadLetters(db, processor)).toEqual([
      expect.objectContaining({
        jobId: JOB_ID,
        readable: true,
        appointmentId: 'appointment_001',
        event: 'appointment',
        createdAt: NOW
      })
    ]);

    const at = later(48);
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: false, now: at })
    ).toMatchObject({ mode: 'dry_run', requeued: false });
    const afterDryRun = await readJob();
    expect(afterDryRun.data()).toEqual(dead.data());
    expect(afterDryRun.updateTime?.isEqual(dead.updateTime!)).toBe(true);

    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: true, now: at })
    ).toMatchObject({ mode: 'apply', requeued: true, result: 'requeued' });
    const requeued = (await readJob()).data();
    expect(requeued).toMatchObject({
      status: 'pending',
      requeuedAt: at,
      requeuedBy: 'operator_alpha'
    });
    // The reason goes to the window log, not to the stored job.
    expect(Object.values(requeued ?? {})).not.toContain('provider_recovered');

    expect(await processor.processDue(at)).toMatchObject({ completed: 1 });
    expect((await readJob()).data()?.['status']).toBe('completed');
    expect([...calendar.events.keys()]).toEqual(eventIds);
    expect(await listDeadLetters(db, processor)).toEqual([]);

    // A second try is refused, and says so.
    expect(
      await requeueJob(db, processor, { ...REQUEST, apply: true, now: at })
    ).toMatchObject({ jobStatus: 'completed', requeued: false });
  });
});
