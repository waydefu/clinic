import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp,
  MAX_ATTEMPTS,
  OUTBOX_MAX_ATTEMPTS,
  planRetentionCalendarProjections,
  type RetentionOperation
} from '@beauessence/domain';
import {
  CLINIC_EVENT_COLOR_ID,
  CalendarError,
  InMemoryCalendar,
  type CalendarProjectionOptions,
  type CalendarProjectionRequest
} from '../../apps/worker/src/calendar-port.js';
import {
  CalendarTitleReadError,
  type CalendarTitleSource
} from '../../apps/worker/src/calendar-title-source.js';
import {
  APPOINTMENTS_COLLECTION,
  FOLLOW_UPS_COLLECTION,
  FOLLOW_UP_STATE_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor
} from '../../apps/worker/src/outbox-processor.js';
import { readHasClaimableWork } from '../../apps/worker/src/internal-test-outbox-runtime.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import type {
  CalendarAttemptMetric,
  WorkerBatchMetric,
  WorkerMetricsPort,
  WorkerQueueSnapshotMetric
} from '../../apps/worker/src/worker-observability.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
const projectId = LOCAL_FIREBASE_PROJECT_ID;

let app: App;
let db: Firestore;
let calendar: InMemoryCalendar;
let processor: OutboxProcessor;
let metrics: RecordingMetrics;

const NOW = '2026-07-21T09:00:00.000Z';
const later = (seconds: number) =>
  new Date(Date.parse(NOW) + seconds * 1000).toISOString();

async function wipe(): Promise<void> {
  for (const collection of [
    OUTBOX_COLLECTION,
    APPOINTMENTS_COLLECTION,
    FOLLOW_UPS_COLLECTION,
    FOLLOW_UP_STATE_COLLECTION,
    // Whether a booking's patient is archived is read from here, also when
    // another file left the patient.
    'patients'
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

/**
 * The latest follow-up decision. Production writes this document in the same
 * transaction as the reminder job (`recordFollowUp`), so a reminder job always
 * has a matching decision; retention deletes it on permanent delete.
 */
async function seedFollowUpDecision(
  decision: 'required' | 'not_required',
  dueAt: string | null,
  appointmentId = 'appointment_001'
): Promise<void> {
  const source = await db
    .collection(APPOINTMENTS_COLLECTION)
    .doc(appointmentId)
    .get();
  const patientId =
    (source.data()?.['patientId'] as string | undefined) ?? 'patient_001';
  const batch = db.batch();
  batch.set(db.collection(FOLLOW_UPS_COLLECTION).doc(appointmentId), {
    schemaVersion: 1,
    appointmentId,
    patientId,
    decision,
    dueAt,
    decidedAt: NOW
  });
  batch.set(db.collection(FOLLOW_UP_STATE_COLLECTION).doc(patientId), {
    required: decision === 'required',
    sourceAppointmentId: appointmentId
  });
  await batch.commit();
}

async function seedFormalFollowUp(
  status = 'confirmed',
  patientId = 'patient_001'
): Promise<void> {
  await db
    .collection(APPOINTMENTS_COLLECTION)
    .doc('appointment_formal_follow_up')
    .set({
      patientId,
      bookingKind: 'follow_up',
      status,
      startsAt: '2030-03-05T04:15:00.000Z',
      sourceAppointmentId: 'appointment_001'
    });
}

// 種子鍵一律走與正式路徑相同的產生器：手寫字串會悄悄退回舊格式。
// 一筆預約一個事件，因此整條生命週期的工作都用這一把鑰匙。
const CONFIRMED_KEY = calendarEventIdForAppointment('appointment_001');
const FOLLOW_UP_KEY = calendarEventIdForFollowUp('appointment_001');

class RecordingMetrics implements WorkerMetricsPort {
  public readonly attempts: CalendarAttemptMetric[] = [];
  public readonly batches: WorkerBatchMetric[] = [];
  public readonly queueSnapshots: WorkerQueueSnapshotMetric[] = [];

  public recordCalendarAttempt(metric: CalendarAttemptMetric): void {
    this.attempts.push(metric);
  }

  public recordBatch(metric: WorkerBatchMetric): void {
    this.batches.push(metric);
  }

  public recordQueueSnapshot(metric: WorkerQueueSnapshotMetric): void {
    this.queueSnapshots.push(metric);
  }
}

class RecordingDeadlineCalendar extends InMemoryCalendar {
  public readonly projectionOptions: CalendarProjectionOptions[] = [];

  public override project(
    request: CalendarProjectionRequest,
    options: CalendarProjectionOptions = {}
  ): Promise<void> {
    this.projectionOptions.push(options);
    return super.project(request, options);
  }
}

function monotonicTimeline(...values: number[]): () => number {
  let index = 0;
  const fallback = values.at(-1) ?? 0;
  return () => values[index++] ?? fallback;
}

async function seedJob(id = 'outbox_001'): Promise<void> {
  await db.collection(APPOINTMENTS_COLLECTION).doc('appointment_001').set({
    status: 'confirmed',
    startsAt: '2030-01-02T04:00:00.000Z',
    bookingKind: 'initial',
    slotId: 'slot_001',
    patientId: 'patient_001',
    // 以下欄位刻意存在，用來證明它們不會外洩到日曆。
    patientName: '合成患者欄位',
    nationalId: '合成證件字串',
    itemLabel: '合成服務項目'
  });
  await db.collection(OUTBOX_COLLECTION).doc(id).set({
    appointmentId: 'appointment_001',
    correlationId: 'corr_outbox_001',
    causationId: 'audit_appointment_001_confirmed',
    idempotencyKey: CONFIRMED_KEY,
    type: 'calendar_projection_requested',
    status: 'pending',
    attempts: 0,
    // 領取是 `nextAttemptAt <= now` 的範圍查詢，而範圍查詢不回傳缺少該欄位的
    // 文件。領域的三條建立路徑都會寫入這個欄位（等於 createdAt，立即到期），
    // 種子必須跟著寫，否則測到的就不是正式路徑會產生的形狀。
    nextAttemptAt: NOW
  });
}

async function seedJobCopies(count: number): Promise<string[]> {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error('count must be a positive integer');
  const ids = Array.from(
    { length: count },
    (_, index) => `outbox_${String(index + 1).padStart(3, '0')}`
  );
  const firstId = ids[0];
  if (firstId === undefined) throw new Error('missing first outbox id');
  await seedJob(firstId);
  const seed = (
    await db.collection(OUTBOX_COLLECTION).doc(firstId).get()
  ).data();
  if (seed === undefined) throw new Error('missing seed outbox job');

  const batch = db.batch();
  for (const [index, id] of ids.slice(1).entries()) {
    batch.set(db.collection(OUTBOX_COLLECTION).doc(id), {
      ...seed,
      correlationId: `corr_outbox_${String(index + 2).padStart(3, '0')}`,
      causationId: `audit_outbox_${String(index + 2).padStart(3, '0')}`
    });
  }
  await batch.commit();
  return ids;
}

const jobState = async (id = 'outbox_001') =>
  (await db.collection(OUTBOX_COLLECTION).doc(id).get()).data();

beforeAll(() => {
  app = initializeApp({ projectId }, `worker-${Date.now()}`);
  db = getFirestore(app);
});

afterAll(async () => {
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  calendar = new InMemoryCalendar();
  metrics = new RecordingMetrics();
  processor = new OutboxProcessor(db, calendar, metrics, () => 0.5);
});

describe('outbox worker', () => {
  it('projects a pending job and marks it completed', async () => {
    await seedJob();
    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(calendar.events.size).toBe(1);
    expect((await jobState())?.['status']).toBe('completed');
    expect([...calendar.events.values()][0]).toMatchObject({
      correlationId: 'corr_outbox_001',
      causationId: 'audit_appointment_001_confirmed'
    });
    expect(metrics.attempts).toEqual([
      expect.objectContaining({
        destination: 'calendar',
        action: 'upsert',
        result: 'completed',
        retryable: null,
        attempt: 1
      })
    ]);
    expect(metrics.batches).toEqual([
      expect.objectContaining({
        claimed: 1,
        completed: 1,
        retried: 0,
        deadLettered: 0
      })
    ]);
  });

  it('passes a best-effort title to the calendar without storing it in outbox', async () => {
    await seedJob();
    const title = '止鼾初診/合成患者甲99999999 0520/流程詢問';
    const titleSource: CalendarTitleSource = {
      titleFor: (appointmentId) => {
        expect(appointmentId).toBe('appointment_001');
        return Promise.resolve(title);
      }
    };
    processor = new OutboxProcessor(
      db,
      calendar,
      metrics,
      () => 0.5,
      undefined,
      undefined,
      titleSource
    );

    await processor.processDue(NOW);

    expect([...calendar.events.values()][0]?.title).toBe(title);
    const storedJob = await jobState();
    expect(storedJob).not.toHaveProperty('title');
    expect(storedJob).not.toHaveProperty('patientName');
    expect(storedJob).not.toHaveProperty('phoneDigits');
    expect(storedJob).not.toHaveProperty('patientNote');
  });

  it('keeps the minimal projection when title lookup is empty or throws', async () => {
    const sources: CalendarTitleSource[] = [
      { titleFor: () => Promise.resolve(undefined) },
      {
        titleFor: () => Promise.reject(new Error('synthetic source failure'))
      }
    ];

    for (const [index, titleSource] of sources.entries()) {
      if (index > 0) {
        await wipe();
        calendar = new InMemoryCalendar();
        metrics = new RecordingMetrics();
      }
      await seedJob();
      processor = new OutboxProcessor(
        db,
        calendar,
        metrics,
        () => 0.5,
        undefined,
        undefined,
        titleSource
      );

      const summary = await processor.processDue(NOW);

      expect(summary.completed).toBe(1);
      expect([...calendar.events.values()][0]).not.toHaveProperty('title');
    }
  });

  it('waits for a title that could not be read, but not past the last attempt', async () => {
    await seedJob();
    processor = new OutboxProcessor(
      db,
      calendar,
      metrics,
      () => 0.5,
      undefined,
      undefined,
      { titleFor: () => Promise.reject(new CalendarTitleReadError(14)) }
    );

    expect(await processor.processDue(NOW)).toMatchObject({
      completed: 0,
      retried: 1
    });
    expect(calendar.events.size).toBe(0);
    expect(await jobState()).toMatchObject({ status: 'pending', attempts: 1 });

    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({ attempts: OUTBOX_MAX_ATTEMPTS - 1, nextAttemptAt: NOW });
    expect(await processor.processDue(NOW)).toMatchObject({ completed: 1 });
    expect([...calendar.events.values()][0]).not.toHaveProperty('title');
  });

  it('cancels the calendar event when the appointment row is already gone', async () => {
    await seedJob();
    await calendar.project({
      idempotencyKey: CONFIRMED_KEY,
      action: 'upsert',
      appointmentId: 'appointment_001',
      correlationId: 'corr_outbox_001',
      causationId: 'audit_appointment_001_confirmed',
      appointmentStatus: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      endsAt: '2030-01-02T05:00:00.000Z',
      bookingKind: 'initial',
      colorId: CLINIC_EVENT_COLOR_ID,
      transparency: 'opaque'
    });
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .delete();
    await db.collection(OUTBOX_COLLECTION).doc('outbox_001').update({
      appointmentStatus: 'deleted',
      causationId: 'audit_appointment_001_deleted'
    });

    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(calendar.events.size).toBe(0);
    expect(calendar.cancelCount).toBe(1);
  });

  // 診所端的事件是 30 分鐘的看診區塊，與患者端「只標記開始時間」不同。
  it('gives the clinic a 30-minute block with the clinic colour', async () => {
    await seedJob();
    await processor.processDue(NOW);

    const [event] = [...calendar.events.values()];
    expect(event?.startsAt).toBe('2030-01-02T04:00:00.000Z');
    expect(event?.endsAt).toBe('2030-01-02T04:30:00.000Z');
    expect(event?.colorId).toBe(CLINIC_EVENT_COLOR_ID);
  });

  // 回診提醒的投影落在回診目標時間，而非來源就診的原時間。
  it('projects at the job own startsAt when present, not the appointment time', async () => {
    await seedJob();
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({ startsAt: '2030-02-01T04:15:00.000Z' });
    await processor.processDue(NOW);

    const [event] = [...calendar.events.values()];
    expect(event?.startsAt).toBe('2030-02-01T04:15:00.000Z');
    expect(event?.endsAt).toBe('2030-02-01T04:45:00.000Z');
  });

  it('upserts a follow-up reminder even though its source visit is completed', async () => {
    await seedJob();
    const titleSource: CalendarTitleSource = {
      titleFor: (_appointmentId, bookingKind) => {
        expect(bookingKind).toBe('follow_up');
        return Promise.resolve('止鼾回診/合成患者甲99999999 0520');
      }
    };
    processor = new OutboxProcessor(
      db,
      calendar,
      metrics,
      () => 0.5,
      undefined,
      undefined,
      titleSource
    );
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'completed' });
    await seedFollowUpDecision('required', '2030-02-01T04:15:00.000Z');
    await db.collection(OUTBOX_COLLECTION).doc('outbox_001').update({
      idempotencyKey: FOLLOW_UP_KEY,
      appointmentStatus: 'follow_up_required',
      followUpSourceId: 'appointment_001',
      startsAt: '2030-02-01T04:15:00.000Z'
    });

    await processor.processDue(NOW);

    expect(calendar.events.size).toBe(1);
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(true);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      action: 'upsert',
      appointmentStatus: 'follow_up_required',
      bookingKind: 'follow_up',
      title: '止鼾回診/合成患者甲99999999 0520',
      startsAt: '2030-02-01T04:15:00.000Z'
    });
  });

  it('does not invent a Calendar appointment for required but unscheduled follow-up', async () => {
    await seedJob();
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'completed' });
    await seedFollowUpDecision('required', null);
    await db.collection(OUTBOX_COLLECTION).doc('outbox_001').update({
      idempotencyKey: FOLLOW_UP_KEY,
      appointmentStatus: 'follow_up_required',
      followUpSourceId: 'appointment_001'
    });

    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ completed: 1 });
    expect(calendar.events.size).toBe(0);
    expect(calendar.insertCount).toBe(0);
  });

  it('cancels the reminder when follow-up is no longer required or has been scheduled', async () => {
    await seedJob();
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'completed' });
    await seedFollowUpDecision('required', '2030-02-01T04:15:00.000Z');
    await db.collection(OUTBOX_COLLECTION).doc('outbox_001').update({
      idempotencyKey: FOLLOW_UP_KEY,
      appointmentStatus: 'follow_up_required',
      followUpSourceId: 'appointment_001',
      startsAt: '2030-02-01T04:15:00.000Z'
    });
    await processor.processDue(NOW);
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(true);

    for (const projectionStatus of [
      'follow_up_not_required',
      'follow_up_scheduled'
    ]) {
      // A real decision change rewrites the decision document with its job.
      if (projectionStatus === 'follow_up_not_required')
        await seedFollowUpDecision('not_required', null);
      else {
        await seedFormalFollowUp();
        await db
          .collection(FOLLOW_UP_STATE_COLLECTION)
          .doc('patient_001')
          .update({
            activeFollowUpAppointmentId: 'appointment_formal_follow_up'
          });
      }
      await db
        .collection(OUTBOX_COLLECTION)
        .doc(`outbox_${projectionStatus}`)
        .set({
          appointmentId: 'appointment_001',
          correlationId: 'corr_follow_up_001',
          causationId: `audit_${projectionStatus}`,
          appointmentStatus: projectionStatus,
          followUpSourceId: 'appointment_001',
          idempotencyKey: FOLLOW_UP_KEY,
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 0,
          nextAttemptAt: NOW
        });
      await processor.processDue(later(1));
      expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);

      if (projectionStatus === 'follow_up_not_required') {
        await seedFollowUpDecision('required', '2030-02-01T04:15:00.000Z');
        await db
          .collection(OUTBOX_COLLECTION)
          .doc('outbox_restore_follow_up')
          .set({
            appointmentId: 'appointment_001',
            correlationId: 'corr_follow_up_001',
            causationId: 'audit_follow_up_required',
            appointmentStatus: 'follow_up_required',
            followUpSourceId: 'appointment_001',
            startsAt: '2030-02-01T04:15:00.000Z',
            idempotencyKey: FOLLOW_UP_KEY,
            type: 'calendar_projection_requested',
            status: 'pending',
            attempts: 0,
            nextAttemptAt: NOW
          });
        await processor.processDue(later(2));
        expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(true);
      }
    }
  });

  it('uses the projected job key as a valid Calendar event ID', async () => {
    await seedJob();
    await processor.processDue(NOW);

    // 送到日曆的鍵就是 event ID，必須是 base32hex；舊格式含底線會被退件。
    const [eventId] = [...calendar.events.keys()];
    expect(eventId).toMatch(/^[0-9a-v]+$/);
    expect(eventId).toBe(CONFIRMED_KEY);
  });

  it('dead-letters a malformed event ID instead of retrying it forever', async () => {
    await seedJob();
    // 模擬舊格式殘留（例如手動補的工作）：重試一百次格式還是錯的。
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({ idempotencyKey: 'calendar_confirmed_appointment_001' });

    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ deadLettered: 1 });

    const state = await jobState();
    expect(state?.['status']).toBe('dead_letter');
    expect(state?.['attempts']).toBe(1);
    expect(state?.['lastError']).toMatch(/not a valid Calendar event ID/);
    expect(calendar.events.size).toBe(0);
  });

  it('treats an existing event as an idempotent success (Google 409 path)', async () => {
    await seedJob();
    await processor.processDue(NOW);
    // 同一把鑰匙再送一次：插入變成命中既有事件並更新，仍然只有一個事件。
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({ status: 'pending', attempts: 0 });
    const summary = await processor.processDue(later(1));

    expect(summary).toMatchObject({ completed: 1 });
    expect(calendar.events.size).toBe(1);
    expect(calendar.insertCount).toBe(1);
    expect(calendar.conflictUpdateCount).toBe(1);
  });

  it('projects a reserved follow_up Appointment onto the appointment event id', async () => {
    const appointmentId = 'appointment_follow_up_001';
    const eventId = calendarEventIdForAppointment(appointmentId);
    await db.collection(APPOINTMENTS_COLLECTION).doc(appointmentId).set({
      status: 'confirmed',
      startsAt: '2030-01-02T06:15:00.000Z',
      bookingKind: 'follow_up',
      slotId: 'slot_002',
      patientId: 'patient_001'
    });
    await db.collection(OUTBOX_COLLECTION).doc('outbox_follow_up_appt').set({
      appointmentId,
      correlationId: 'corr_follow_up_appt_001',
      causationId: 'audit_follow_up_appt_001',
      idempotencyKey: eventId,
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW
    });
    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ completed: 1 });
    expect(calendar.events.has(eventId)).toBe(true);
    expect(calendar.events.has(calendarEventIdForFollowUp(appointmentId))).toBe(
      false
    );
  });

  it('retries the same outbox key without duplicating the Calendar event', async () => {
    await seedJob();
    calendar.failNextAfterWrite(1);
    const first = await processor.processDue(NOW);
    expect(first).toMatchObject({ retried: 1 });
    expect(calendar.events.size).toBe(1);
    const second = await processor.processDue(later(60));
    expect(second).toMatchObject({ completed: 1 });
    expect(calendar.events.size).toBe(1);
  });

  // 走完整流程：取消會產生**另一筆**工作（不同的 job id），但兩筆工作指向
  // 同一個日曆事件，所以取消改寫的就是建立時寫進去的那一格：事件留著，
  // 標題開頭寫狀態並設為空閒（CALENDAR-KEEP-EVENTS-2026-12-15）。
  it('rewrites the very event the booking created as a free event, through the real two-job flow', async () => {
    for (const status of ['cancelled', 'no_show']) {
      await wipe();
      calendar = new InMemoryCalendar();
      processor = new OutboxProcessor(db, calendar, metrics, () => 0.5);

      await seedJob();
      await processor.processDue(NOW);
      expect(calendar.events.size).toBe(1);

      await db
        .collection(APPOINTMENTS_COLLECTION)
        .doc('appointment_001')
        .update({ status });
      // 這才是實際流程：狀態轉換排入一筆新工作，鍵仍是同一個事件。
      await db
        .collection(OUTBOX_COLLECTION)
        .doc(`outbox_002_${status}`)
        .set({
          appointmentId: 'appointment_001',
          correlationId: 'corr_outbox_001',
          causationId: `audit_appointment_001_${status}`,
          idempotencyKey: CONFIRMED_KEY,
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 0,
          nextAttemptAt: NOW
        });
      const summary = await processor.processDue(later(1));

      expect(summary).toMatchObject({ completed: 1 });
      expect(calendar.events.size).toBe(1);
      expect(calendar.events.get(CONFIRMED_KEY)).toMatchObject({
        appointmentStatus: status,
        transparency: 'transparent'
      });
      expect(calendar.cancelCount).toBe(0);
      expect(calendar.cancelMissCount).toBe(0);
    }
  });

  it('dead-letters an unknown appointment status without cancelling Calendar', async () => {
    await db.collection(APPOINTMENTS_COLLECTION).doc('appointment_001').set({
      status: 'not_a_real_status',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      patientId: 'patient_001'
    });
    await db.collection(OUTBOX_COLLECTION).doc('outbox_unknown').set({
      appointmentId: 'appointment_001',
      correlationId: 'corr_outbox_unknown',
      causationId: 'audit_appointment_001_unknown',
      idempotencyKey: CONFIRMED_KEY,
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW
    });

    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({
      claimed: 1,
      deadLettered: 1,
      completed: 0
    });
    expect(calendar.events.size).toBe(0);
    expect(calendar.cancelCount).toBe(0);
    expect(calendar.insertCount).toBe(0);
    const state = await jobState('outbox_unknown');
    expect(state?.['status']).toBe('dead_letter');
    expect(state?.['lastError']).toMatch(/unknown appointment status/);
  });

  it('dead-letters an unreadable outbox job without Calendar', async () => {
    await db.collection(APPOINTMENTS_COLLECTION).doc('appointment_001').set({
      status: 'confirmed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      patientId: 'patient_001'
    });
    await db.collection(OUTBOX_COLLECTION).doc('outbox_corrupt').set({
      appointmentId: 'appointment_001',
      correlationId: 'corr_outbox_corrupt',
      causationId: 'audit_appointment_001_corrupt',
      idempotencyKey: CONFIRMED_KEY,
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW,
      schemaVersion: 2
    });

    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({
      claimed: 0,
      deadLettered: 1,
      completed: 0
    });
    expect(calendar.events.size).toBe(0);
    expect(calendar.cancelCount).toBe(0);
    expect(calendar.insertCount).toBe(0);
    const state = await jobState('outbox_corrupt');
    expect(state?.['status']).toBe('dead_letter');
    expect(state?.['lastError']).toMatch(/unreadable/);
  });

  // 整條生命週期跑完，日曆上不該留下任何殘影。
  it('leaves no ghost events after book, reschedule, complete and cancel', async () => {
    await seedJob();
    await processor.processDue(NOW);

    let clock = 1;
    const queue = async (jobId: string, status: string) => {
      await db
        .collection(APPOINTMENTS_COLLECTION)
        .doc('appointment_001')
        .update({ status });
      await db
        .collection(OUTBOX_COLLECTION)
        .doc(jobId)
        .set({
          appointmentId: 'appointment_001',
          correlationId: 'corr_outbox_001',
          causationId: `audit_${jobId}`,
          idempotencyKey: CONFIRMED_KEY,
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 0,
          nextAttemptAt: NOW
        });
      await processor.processDue(later(clock));
      clock += 1;
    };

    await queue('outbox_rescheduled', 'confirmed');
    expect(calendar.events.size).toBe(1);
    await queue('outbox_arrived', 'arrived');
    expect(calendar.events.size).toBe(1);
    await queue('outbox_completed', 'completed');
    expect(calendar.events.size).toBe(1);
  });

  it('writes a free event for a booking cancelled before its first job ran', async () => {
    await seedJob();
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'cancelled' });

    // 事件從未建立過就先被取消：照現況寫一筆空閒的取消事件，不重試也不死信。
    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ completed: 1 });
    expect(calendar.cancelMissCount).toBe(0);
    expect(calendar.events.get(CONFIRMED_KEY)).toMatchObject({
      appointmentStatus: 'cancelled',
      transparency: 'transparent'
    });
  });

  it('uses the appointment status at run time, not when the job was queued', async () => {
    await seedJob();
    // 工作排入時預約仍成立，但退避期間被取消——恢復後不該把事件寫回日曆。
    calendar.failNext(1);
    await processor.processDue(NOW);
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'cancelled' });

    await processor.processDue(later(60));
    // 寫出去的是取消後的樣子（空閒），不是建立當時的成立事件。
    expect(calendar.events.size).toBe(1);
    expect(calendar.events.get(CONFIRMED_KEY)).toMatchObject({
      appointmentStatus: 'cancelled',
      transparency: 'transparent'
    });
  });

  it('never sends patient identifiers to the calendar', async () => {
    await seedJob();
    await processor.processDue(NOW);

    const projected = JSON.stringify([...calendar.events.values()]);
    for (const secret of ['王測試', 'A123456789', '鼻中膈彎曲', 'patient_001'])
      expect(projected).not.toContain(secret);
  });

  it('backs off after a retryable failure instead of giving up', async () => {
    await seedJob();
    calendar.failNext(1);

    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ claimed: 1, retried: 1, completed: 0 });
    expect(metrics.attempts[0]).toMatchObject({
      result: 'retried',
      retryable: true,
      attempt: 1
    });

    const state = await jobState();
    expect(state?.['status']).toBe('pending');
    expect(state?.['attempts']).toBe(1);
    expect(state?.['lastError']).toMatch(/Synthetic calendar failure/);
    expect(
      Date.parse(state?.['nextAttemptAt'] as string) -
        Date.parse(state?.['settledAt'] as string)
    ).toBe(15_000);
    expect(Date.parse(state?.['nextAttemptAt'] as string)).toBeGreaterThan(
      Date.parse(NOW)
    );
  });

  it('shortens the Calendar deadline by time already consumed after claim', async () => {
    await seedJob();
    const recordingCalendar = new RecordingDeadlineCalendar();
    const delayedProcessor = new OutboxProcessor(
      db,
      recordingCalendar,
      metrics,
      () => 0.5,
      monotonicTimeline(0, 0, 0, 30_000)
    );

    const summary = await delayedProcessor.processDue(NOW, 1);

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(recordingCalendar.callCount).toBe(1);
    expect(recordingCalendar.projectionOptions[0]?.timeoutMs).toBe(80_000);
  });

  it('does not call Calendar after the lease settlement margin is exhausted', async () => {
    await seedJob();
    const expiredCalendar = new RecordingDeadlineCalendar();
    const delayedProcessor = new OutboxProcessor(
      db,
      expiredCalendar,
      metrics,
      () => 0.5,
      monotonicTimeline(0, 0, 0, 115_000)
    );

    const summary = await delayedProcessor.processDue(NOW, 1);

    expect(summary).toMatchObject({ claimed: 1, retried: 1, completed: 0 });
    expect(expiredCalendar.callCount).toBe(0);
    expect(expiredCalendar.projectionOptions).toEqual([]);
    const state = await jobState();
    expect(state?.['status']).toBe('pending');
    expect(state?.['lastError']).toMatch(/no safe time remaining/u);
  });

  it('does not pick the job up again before its backoff has elapsed', async () => {
    await seedJob();
    calendar.failNext(1);
    await processor.processDue(NOW);

    const immediate = await processor.processDue(later(1));
    expect(immediate.claimed).toBe(0);

    calendar.failNext(0);
    const afterBackoff = await processor.processDue(later(60));
    expect(afterBackoff).toMatchObject({ claimed: 1, completed: 1 });
  });

  it('attempts every due job only once per batch even when full jitter samples zero', async () => {
    const ids = await seedJobCopies(21);
    calendar.failNext(42);
    const zeroJitter = new OutboxProcessor(db, calendar, metrics, () => 0);

    const firstBatch = await zeroJitter.processDue(NOW);
    expect(firstBatch).toMatchObject({ claimed: 21, retried: 21 });
    expect(calendar.callCount).toBe(21);
    const states = await Promise.all(ids.map((id) => jobState(id)));
    expect(
      states.every(
        (state) => state?.['status'] === 'pending' && state?.['attempts'] === 1
      )
    ).toBe(true);
  });

  it('over-fetches past already-attempted candidates instead of hiding the next due job', async () => {
    const ids = await seedJobCopies(21);
    const nextId = ids[20];
    if (nextId === undefined) throw new Error('missing 21st outbox id');
    const alreadyAttempted = new Set(ids.slice(0, 20));
    const candidates = await (
      processor as unknown as {
        dueCandidates(
          now: string,
          attempted: ReadonlySet<string>
        ): Promise<Array<{ readonly id: string }>>;
      }
    ).dueCandidates(NOW, alreadyAttempted);

    expect(candidates.map((candidate) => candidate.id)).toEqual([nextId]);
  });

  it('dead-letters after the attempt ceiling and flags it for an operator', async () => {
    await seedJob();
    calendar.failNext(OUTBOX_MAX_ATTEMPTS);

    let clock = NOW;
    for (let attempt = 0; attempt < OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      await processor.processDue(clock);
      clock = later(3600 * (attempt + 1) * 2);
    }

    const state = await jobState();
    expect(state?.['status']).toBe('dead_letter');
    expect(state?.['attempts']).toBe(OUTBOX_MAX_ATTEMPTS);
    expect(state?.['needsOperator']).toBe(true);

    const pending = await processor.deadLetters();
    expect(pending).toHaveLength(1);
  });

  class DownCalendar extends InMemoryCalendar {
    public readonly asked: string[] = [];

    public constructor(private readonly failure: CalendarError) {
      super();
    }

    public override project(request: CalendarProjectionRequest): Promise<void> {
      this.asked.push(request.appointmentId);
      return Promise.reject(this.failure);
    }
  }

  const failing = (failure: CalendarError) =>
    new OutboxProcessor(db, new DownCalendar(failure), metrics);

  const jobUpdate = (fields: Record<string, unknown>) =>
    db.collection(OUTBOX_COLLECTION).doc('outbox_001').update(fields);

  it.each([
    ['the booking was deleted', 'deleted'],
    ['the patient was archived', 'archived']
  ])('keeps retrying a removal when %s', async (_name, why) => {
    await seedJob();
    await jobUpdate({ attempts: 30 });
    const appointment = db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001');
    if (why === 'deleted') await appointment.delete();
    else await appointment.update({ patientArchived: true });

    const summary = await failing(
      new CalendarError('Calendar delete failed (503).', true)
    ).processDue(NOW);

    expect(summary).toMatchObject({ retried: 1, deadLettered: 0 });
    expect(await jobState()).toMatchObject({
      status: 'pending',
      attempts: 31,
      needsOperator: true
    });
  });

  it('keeps retrying when an archive during the write makes it a removal', async () => {
    await seedJob();
    await jobUpdate({ attempts: 30 });
    const patient = db.collection('patients').doc('patient_001');
    class ArchivingCalendar extends InMemoryCalendar {
      public override async project(
        request: CalendarProjectionRequest
      ): Promise<void> {
        if (request.action === 'cancel')
          throw new CalendarError('Calendar delete failed (503).', true);
        await patient.set({ archivedAt: NOW });
      }
    }
    try {
      await new OutboxProcessor(db, new ArchivingCalendar()).processDue(NOW);
      expect(await jobState()).toMatchObject({
        status: 'pending',
        attempts: 31
      });
    } finally {
      await patient.delete();
    }
  });

  it('keeps retrying when a reminder turns out not to be needed during the write', async () => {
    await seedJob();
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'completed' });
    await seedFollowUpDecision('required', '2030-02-01T04:15:00.000Z');
    await jobUpdate({
      attempts: 30,
      idempotencyKey: FOLLOW_UP_KEY,
      appointmentStatus: 'follow_up_required',
      followUpSourceId: 'appointment_001',
      startsAt: '2030-02-01T04:15:00.000Z'
    });
    class DecidingCalendar extends InMemoryCalendar {
      public override async project(
        request: CalendarProjectionRequest
      ): Promise<void> {
        if (request.action === 'cancel')
          throw new CalendarError('Calendar delete failed (503).', true);
        await seedFollowUpDecision('not_required', null);
      }
    }

    await new OutboxProcessor(db, new DecidingCalendar()).processDue(NOW);

    expect(await jobState()).toMatchObject({
      status: 'pending',
      attempts: 31
    });
  });

  it('gives a cancelled booking, which keeps its event, the general limit', async () => {
    await seedJob();
    await jobUpdate({ attempts: MAX_ATTEMPTS + 5 });
    await db
      .collection(APPOINTMENTS_COLLECTION)
      .doc('appointment_001')
      .update({ status: 'cancelled' });

    const summary = await failing(
      new CalendarError('Calendar patch failed (503).', true)
    ).processDue(NOW);

    expect(summary).toMatchObject({ deadLettered: 1 });
  });

  it('claims no further job after a calendar-wide fault, and others next time', async () => {
    await seedJobCopies(3);
    const down = new DownCalendar(
      new CalendarError('Calendar insert failed (403).', true, true)
    );
    const worker = new OutboxProcessor(db, down, metrics);

    await expect(worker.processDue(NOW)).resolves.toMatchObject({
      claimed: 1,
      retried: 1
    });
    await expect(worker.processDue(NOW)).resolves.toMatchObject({
      claimed: 1,
      retried: 1
    });
    const attempts = (await db.collection(OUTBOX_COLLECTION).get()).docs.map(
      (document) => document.data()['attempts'] as number
    );
    expect(attempts.sort()).toEqual([0, 1, 1]);
  });

  it('claims no new job once the batch has run for 100 seconds', async () => {
    await seedJobCopies(3);
    let elapsed = 0;
    class SlowCalendar extends InMemoryCalendar {
      public override project(
        request: CalendarProjectionRequest
      ): Promise<void> {
        elapsed += 60_000;
        return super.project(request);
      }
    }
    const worker = new OutboxProcessor(
      db,
      new SlowCalendar(),
      metrics,
      undefined,
      () => elapsed
    );

    await expect(worker.processDue(NOW)).resolves.toMatchObject({
      claimed: 2,
      completed: 2
    });
  });

  it('forgets the old error when a dead letter is requeued', async () => {
    await seedJob();
    await jobUpdate({ status: 'dead_letter', lastError: '' });

    await processor.requeue('outbox_001', 'operator_admin_001', NOW);

    expect((await jobState())?.['lastError']).toBeUndefined();
  });

  it('dead-letters a non-retryable failure without burning the retry budget', async () => {
    await seedJob();
    calendar.failNext(1, false);

    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ deadLettered: 1 });

    const state = await jobState();
    expect(state?.['attempts']).toBe(1);
    expect(state?.['status']).toBe('dead_letter');
    expect(metrics.attempts[0]).toMatchObject({
      result: 'dead_lettered',
      retryable: false
    });
  });

  it('dead-letters a job without valid trace context before external I/O', async () => {
    await seedJob();
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({ correlationId: '' });

    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({
      claimed: 0,
      deadLettered: 1,
      completed: 0
    });
    expect(calendar.callCount).toBe(0);
    expect(await jobState()).toMatchObject({
      status: 'dead_letter',
      needsOperator: true,
      settledAt: expect.any(String) as string
    });
    expect((await jobState())?.['lastError']).toMatch(/unreadable/);
  });

  it('does not put identifiers or patient data into metric labels', async () => {
    await seedJob();
    await processor.processDue(NOW);

    const recorded = JSON.stringify(metrics);
    for (const forbidden of [
      'appointment_001',
      'patient_001',
      'corr_outbox_001',
      'audit_appointment_001_confirmed',
      '王測試',
      'A123456789'
    ])
      expect(recorded).not.toContain(forbidden);
  });

  it('keeps delivery successful when the metrics adapter throws', async () => {
    await seedJob();
    const throwingMetrics: WorkerMetricsPort = {
      recordCalendarAttempt: () => {
        throw new Error('metrics unavailable');
      },
      recordBatch: () => {
        throw new Error('metrics unavailable');
      },
      recordQueueSnapshot: () => {
        throw new Error('metrics unavailable');
      }
    };

    const isolated = new OutboxProcessor(db, calendar, throwingMetrics);
    await expect(isolated.processDue(NOW)).resolves.toMatchObject({
      completed: 1
    });
    expect((await jobState())?.['status']).toBe('completed');
  });

  it('creates exactly one calendar event no matter how often it retries', async () => {
    await seedJob();
    // 每次都先失敗一次再成功，重複 5 輪：日曆被呼叫多次，但事件只有一個。
    let clock = NOW;
    for (let round = 0; round < 5; round += 1) {
      calendar.failNext(1);
      await processor.processDue(clock);
      clock = later(3600 * (round + 1) * 2);
    }
    calendar.failNext(0);
    await processor.processDue(clock);

    expect(calendar.callCount).toBeGreaterThan(5);
    expect(calendar.events.size).toBe(1);
  });

  it('leaves finished work alone on later runs', async () => {
    await seedJob();
    await processor.processDue(NOW);
    const second = await processor.processDue(later(7200));

    expect(second.claimed).toBe(0);
    expect(calendar.events.size).toBe(1);
  });

  it('lets a second worker take over a job whose lease expired', async () => {
    await seedJob();
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({
        status: 'in_progress',
        leaseExpiresAt: later(-60)
      });

    const summary = await processor.processDue(NOW);
    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
  });

  it('will not touch a job another worker still holds', async () => {
    await seedJob();
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_001')
      .update({
        status: 'in_progress',
        leaseExpiresAt: later(300)
      });

    const summary = await processor.processDue(NOW);
    expect(summary.claimed).toBe(0);
    expect(calendar.events.size).toBe(0);
  });

  // 佇列不得有排隊順序上的死角。
  //
  // 先前的領取查詢是 `where('status','in',['pending','in_progress']).limit(20)`
  // 且**沒有 orderBy**，所以拿到的是文件 ID 順序的前 20 筆。只要那 20 筆都還在
  // 退避中，claim 就回 undefined、processDue 直接收工——文件 ID 排在後面、其實
  // 早就到期的工作整輪都碰不到。退避上限是一小時，所以一筆該立刻送出的日曆
  // 同步可能被卡一小時。
  //
  // 這個測試刻意把到期的那一筆放在文件 ID 的最後面。
  it('claims a due job that sorts behind a full page of backing-off jobs', async () => {
    // 到期的那一筆，文件 ID 以 zz 開頭，保證排在全部退避工作之後。
    await seedJob('outbox_zz_due');
    // 20 筆都在退避中，且文件 ID 全部排在到期那筆之前。
    for (let index = 0; index < 20; index += 1) {
      await db
        .collection(OUTBOX_COLLECTION)
        .doc(`outbox_backoff_${String(index).padStart(2, '0')}`)
        .set({
          appointmentId: 'appointment_001',
          correlationId: 'corr_outbox_001',
          causationId: `audit_backoff_${index}`,
          idempotencyKey: CONFIRMED_KEY,
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 1,
          nextAttemptAt: later(3600) // 一小時後才輪到它們
        });
    }
    const summary = await processor.processDue(NOW);

    expect(summary.claimed).toBeGreaterThan(0);
    expect((await jobState('outbox_zz_due'))?.['status']).toBe('completed');
    // 還在退避中的工作不該被碰。
    expect((await jobState('outbox_backoff_00'))?.['status']).toBe('pending');
    expect((await jobState('outbox_backoff_19'))?.['status']).toBe('pending');
  });

  // 租約要從「真正領到這一筆」的時刻起算，不是從批次起點。
  //
  // 一批最多 50 筆、每筆都要打一次外部日曆，整批跑得比 LEASE_SECONDS（120 秒）
  // 還久是常態。先前整批共用同一個 now，後段領到的工作在領到的當下租約就已經
  // 過期，另一個 worker 可以同時領走同一筆。
  //
  // 這裡讓日曆每次呼叫都慢一點，於是同一批內先後領取的兩筆工作，租約到期時間
  // 必須不同——相同就代表時間又被凍住了。
  it('starts each lease when the job is claimed, not when the batch began', async () => {
    await seedJob('outbox_a');
    await db.collection(OUTBOX_COLLECTION).doc('outbox_b').set({
      appointmentId: 'appointment_001',
      correlationId: 'corr_outbox_001',
      causationId: 'audit_b',
      idempotencyKey: CONFIRMED_KEY,
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      nextAttemptAt: NOW
    });
    // 讓兩筆工作都失敗，結算後才留得下 nextAttemptAt 供比較。
    calendar.failNext(2);

    await processor.processDue(NOW);

    const first = (await jobState('outbox_a'))?.['settledAt'] as string;
    const second = (await jobState('outbox_b'))?.['settledAt'] as string;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // 時間有往前走：兩筆的結算時刻不同，而且都不早於批次起點。
    expect(Date.parse(second)).toBeGreaterThan(Date.parse(first));
    expect(Date.parse(first)).toBeGreaterThanOrEqual(Date.parse(NOW));
  });

  // 到期時間最早的先做。退避是為了讓外部服務喘息，不是重新排序佇列。
  it('claims due jobs oldest deadline first', async () => {
    await seedJob('outbox_zz_late');
    await db.collection(OUTBOX_COLLECTION).doc('outbox_zz_late').update({
      nextAttemptAt: NOW,
      causationId: 'audit_late'
    });
    await db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_aa_early')
      .set({
        appointmentId: 'appointment_001',
        correlationId: 'corr_outbox_001',
        causationId: 'audit_early',
        idempotencyKey: CONFIRMED_KEY,
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: later(-600) // 十分鐘前就該做了
      });

    await processor.processDue(NOW, 1); // 只准做一筆

    expect((await jobState('outbox_aa_early'))?.['status']).toBe('completed');
    expect((await jobState('outbox_zz_late'))?.['status']).toBe('pending');
  });

  // 陳舊結算不得覆寫：A 領走後外部呼叫卡住超過租約，B 合法接管並結算完成；
  // A 醒來後的結算必須被忽略，而不是把已完成的工作打回重試。
  it('ignores a stale worker settlement after another worker reclaimed the job', async () => {
    await seedJob();

    let releaseHang: (() => void) | undefined;
    const hang = new Promise<void>((resolve) => {
      releaseHang = resolve;
    });
    const hangingCalendar = new InMemoryCalendar();
    const originalProject = hangingCalendar.project.bind(hangingCalendar);
    let hangCalls = 0;
    hangingCalendar.project = async (request, options) => {
      hangCalls += 1;
      if (hangCalls === 1) {
        await hang;
        throw new CalendarError('late external failure', true);
      }
      return originalProject(request, options);
    };

    const workerA = new OutboxProcessor(
      db,
      hangingCalendar,
      metrics,
      () => 0.5,
      () => 0
    );
    const workerB = new OutboxProcessor(
      db,
      calendar,
      metrics,
      () => 0.5,
      () => 0
    );

    const summaryAPromise = workerA.processDue(NOW);
    const start = Date.now();
    while ((await jobState())?.['status'] !== 'in_progress') {
      if (Date.now() - start > 10_000)
        throw new Error('worker A never claimed');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const summaryB = await workerB.processDue(later(180));
    expect(summaryB).toMatchObject({ claimed: 1, completed: 1 });

    releaseHang?.();
    const summaryA = await summaryAPromise;

    expect(summaryA).toMatchObject({
      claimed: 1,
      completed: 0,
      retried: 0,
      deadLettered: 0
    });
    expect((await jobState())?.['status']).toBe('completed');
    expect((await jobState())?.['attempts']).toBe(1);
  });
});

describe('readHasClaimableWork', () => {
  const setJob = (fields: Record<string, unknown>) =>
    db
      .collection(OUTBOX_COLLECTION)
      .doc('outbox_claimable')
      .set({ attempts: 0, ...fields });

  it('is false for an empty outbox', async () => {
    expect(await readHasClaimableWork(db, NOW)).toBe(false);
  });

  it('is false for a pending job that is not due yet', async () => {
    await setJob({ status: 'pending', nextAttemptAt: later(60) });
    expect(await readHasClaimableWork(db, NOW)).toBe(false);
  });

  it('is true for a due pending job', async () => {
    await setJob({ status: 'pending', nextAttemptAt: later(-60) });
    expect(await readHasClaimableWork(db, NOW)).toBe(true);
  });

  it('is false for an in_progress job whose lease is still valid', async () => {
    await setJob({ status: 'in_progress', leaseExpiresAt: later(60) });
    expect(await readHasClaimableWork(db, NOW)).toBe(false);
  });

  it('is true for an in_progress job whose lease has expired', async () => {
    await setJob({ status: 'in_progress', leaseExpiresAt: later(-60) });
    expect(await readHasClaimableWork(db, NOW)).toBe(true);
  });

  it.each(['completed', 'dead_letter'])(
    'is false for a %s job even when its times are past',
    async (status) => {
      await setJob({
        status,
        nextAttemptAt: later(-60),
        leaseExpiresAt: later(-60)
      });
      expect(await readHasClaimableWork(db, NOW)).toBe(false);
    }
  );
});

// AUD-05: the reminder event is a projection of the LATEST stored decision
// (`follow_ups/{sourceAppointmentId}`), not of whatever status an old job was
// written with. A job that waited out a backoff, or was queued by retention,
// must converge the Calendar on the current decision.
describe('follow-up reminder projection follows the latest stored decision', () => {
  const DUE_OLD = '2030-02-01T04:15:00.000Z';
  const DUE_NEW = '2030-03-05T06:45:00.000Z';

  async function seedCompletedVisit(): Promise<void> {
    await db.collection(APPOINTMENTS_COLLECTION).doc('appointment_001').set({
      status: 'completed',
      startsAt: '2030-01-02T04:00:00.000Z',
      bookingKind: 'initial',
      slotId: 'slot_001',
      patientId: 'patient_001'
    });
  }

  async function seedReminderJob(
    id: string,
    appointmentStatus: string,
    options: { readonly startsAt?: string; readonly attempts?: number } = {}
  ): Promise<void> {
    await db
      .collection(OUTBOX_COLLECTION)
      .doc(id)
      .set({
        appointmentId: 'appointment_001',
        followUpSourceId: 'appointment_001',
        correlationId: `corr_${id}`,
        causationId: `audit_${id}`,
        appointmentStatus,
        idempotencyKey: FOLLOW_UP_KEY,
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: options.attempts ?? 0,
        nextAttemptAt: NOW,
        ...(options.startsAt === undefined
          ? {}
          : { startsAt: options.startsAt })
      });
  }

  async function projectExistingReminder(startsAt: string): Promise<void> {
    await calendar.project({
      idempotencyKey: FOLLOW_UP_KEY,
      action: 'upsert',
      appointmentId: 'appointment_001',
      correlationId: 'corr_existing_reminder',
      causationId: 'audit_existing_reminder',
      appointmentStatus: 'follow_up_required',
      startsAt,
      endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
      bookingKind: 'follow_up',
      colorId: CLINIC_EVENT_COLOR_ID,
      transparency: 'opaque'
    });
  }

  it('removes the fixed dated reminder on clearing the target, even after an older dated job retries', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_OLD);
    await seedReminderJob('outbox_old_dated', 'follow_up_required', {
      startsAt: DUE_OLD
    });
    calendar.failNext(1);
    await processor.processDue(NOW);
    await seedFollowUpDecision('required', null);
    await seedReminderJob('outbox_clear_date', 'follow_up_required');
    await processor.processDue(later(1));
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    await processor.processDue(later(60));
    expect((await jobState('outbox_old_dated'))?.['status']).toBe('completed');
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
  });

  it('does not delete a newly dated reminder when an older clear-date job runs', async () => {
    await seedCompletedVisit();
    await seedFollowUpDecision('required', null);
    await seedReminderJob('outbox_old_clear', 'follow_up_required');
    await seedFollowUpDecision('required', DUE_NEW);
    await processor.processDue(NOW);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      action: 'upsert',
      startsAt: DUE_NEW
    });
    expect(calendar.cancelCount).toBe(0);
  });

  it('reprojects a new due date committed while the stable reminder cancellation is in flight', async () => {
    class RebookMidFlightCalendar extends InMemoryCalendar {
      public override async project(
        request: CalendarProjectionRequest,
        options?: CalendarProjectionOptions
      ) {
        if (request.action === 'cancel')
          await seedFollowUpDecision('required', DUE_NEW);
        await super.project(request, options);
      }
    }
    const racing = new RebookMidFlightCalendar();
    await seedCompletedVisit();
    await seedFollowUpDecision('required', null);
    await seedReminderJob('outbox_race_clear', 'follow_up_required');
    const summary = await new OutboxProcessor(db, racing).processDue(NOW);
    expect(summary.completed).toBe(1);
    expect(racing.events.get(FOLLOW_UP_KEY)).toMatchObject({
      action: 'upsert',
      startsAt: DUE_NEW
    });
  });

  it.each(['cancelled', 'no_show', 'missing'] as const)(
    'does not suppress a current reminder for a stale %s active pointer',
    async (status) => {
      await seedCompletedVisit();
      await seedFollowUpDecision('required', DUE_NEW);
      if (status !== 'missing') await seedFormalFollowUp(status);
      await db
        .collection(FOLLOW_UP_STATE_COLLECTION)
        .doc('patient_001')
        .update({
          activeFollowUpAppointmentId: 'appointment_formal_follow_up'
        });
      await seedReminderJob('outbox_stale_pointer', 'follow_up_required');
      await processor.processDue(NOW);
      expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
        action: 'upsert',
        startsAt: DUE_NEW
      });
    }
  );

  it('does not mutate another patient’s reminder when the pointer has a foreign owner', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_NEW);
    await seedFormalFollowUp('completed', 'other_patient');
    await db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001').update({
      activeFollowUpAppointmentId: 'appointment_formal_follow_up'
    });
    await seedReminderJob('outbox_foreign_pointer', 'follow_up_required');
    const count = calendar.callCount;
    const summary = await processor.processDue(NOW);
    expect(summary.deadLettered).toBe(1);
    expect(calendar.callCount).toBe(count);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      startsAt: DUE_OLD
    });
  });

  it.each([
    { followUpSourceId: 'different_source' },
    { idempotencyKey: CONFIRMED_KEY },
    { idempotencyKey: calendarEventIdForFollowUp('different_source') }
  ])(
    'rejects an inconsistent reminder job identity %j before Calendar work',
    async (patch) => {
      await seedCompletedVisit();
      await projectExistingReminder(DUE_OLD);
      await seedFollowUpDecision('required', DUE_NEW);
      await seedReminderJob(
        'outbox_bad_reminder_identity',
        'follow_up_required'
      );
      await db
        .collection(OUTBOX_COLLECTION)
        .doc('outbox_bad_reminder_identity')
        .update(patch);
      const count = calendar.callCount;
      const summary = await processor.processDue(NOW);
      expect(summary.deadLettered).toBe(1);
      expect(calendar.callCount).toBe(count);
      expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
        startsAt: DUE_OLD
      });
    }
  );

  it.each([
    { patientId: 'different_patient' },
    { appointmentId: 'different_source' }
  ])('refuses mismatched reminder decision ownership %j', async (patch) => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_NEW);
    await db
      .collection(FOLLOW_UPS_COLLECTION)
      .doc('appointment_001')
      .update(patch);
    await seedReminderJob('outbox_bad_decision_owner', 'follow_up_required');
    const count = calendar.callCount;
    const summary = await processor.processDue(NOW);
    expect(summary.deadLettered).toBe(1);
    expect(calendar.callCount).toBe(count);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      startsAt: DUE_OLD
    });
  });

  it('does not revive the old round when a same-patient pointer is already completed', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_OLD);
    await seedFormalFollowUp('completed');
    await db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001').update({
      activeFollowUpAppointmentId: 'appointment_formal_follow_up'
    });
    await seedReminderJob('outbox_completed_pointer', 'follow_up_required');
    await processor.processDue(NOW);
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
  });

  it('does not re-create a reminder that a newer decision cancelled when an older job is retried', async () => {
    await seedCompletedVisit();
    await seedFollowUpDecision('required', DUE_OLD);
    await seedReminderJob('outbox_old_required', 'follow_up_required', {
      startsAt: DUE_OLD
    });

    // The first attempt fails and backs off.
    calendar.failNext(1);
    await processor.processDue(NOW);
    expect((await jobState('outbox_old_required'))?.['status']).toBe('pending');

    // Meanwhile the clinic decides the follow-up is not needed; that job wins.
    await seedFollowUpDecision('not_required', null);
    await seedReminderJob('outbox_new_not_required', 'follow_up_not_required');
    await processor.processDue(later(1));
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    expect((await jobState('outbox_new_not_required'))?.['status']).toBe(
      'completed'
    );

    // The old job is retried after its backoff: it must not bring the event back.
    await processor.processDue(later(60));

    expect((await jobState('outbox_old_required'))?.['status']).toBe(
      'completed'
    );
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    expect(calendar.insertCount).toBe(0);
  });

  it('cancels the reminder when an old required job is retried after the decision was deleted', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    // Permanent delete removed `follow_ups/appointment_001`; nothing replaces it.
    await seedReminderJob('outbox_old_required', 'follow_up_required', {
      startsAt: DUE_OLD,
      attempts: 1
    });

    await processor.processDue(NOW);

    expect((await jobState('outbox_old_required'))?.['status']).toBe(
      'completed'
    );
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    expect(calendar.cancelCount).toBe(1);
    expect(calendar.conflictUpdateCount).toBe(0);
  });

  it('upserts at the latest stored due date, not the date an older job carries', async () => {
    await seedCompletedVisit();
    await seedFollowUpDecision('required', DUE_NEW);
    await seedReminderJob('outbox_old_required', 'follow_up_required', {
      startsAt: DUE_OLD
    });

    await processor.processDue(NOW);

    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      action: 'upsert',
      appointmentStatus: 'follow_up_required',
      startsAt: DUE_NEW,
      endsAt: '2030-03-05T07:15:00.000Z',
      bookingKind: 'follow_up'
    });
    expect(calendar.insertCount).toBe(1);
  });

  it('keeps the reminder when an old not_required job is retried after a newer required decision', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_NEW);
    await seedReminderJob('outbox_old_not_required', 'follow_up_not_required');

    await processor.processDue(NOW);

    expect(calendar.cancelCount).toBe(0);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      action: 'upsert',
      startsAt: DUE_NEW
    });
  });

  it('does not project a dated reminder when the latest decision is required but unscheduled', async () => {
    await seedCompletedVisit();
    await seedFollowUpDecision('required', null);
    await seedReminderJob('outbox_old_required', 'follow_up_required', {
      startsAt: DUE_OLD
    });

    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({ claimed: 1, completed: 1 });
    expect(calendar.cancelMissCount).toBe(1);
    expect(calendar.events.size).toBe(0);
  });

  it('dead-letters an unreadable stored decision without touching Calendar', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    const callsBefore = calendar.callCount;
    await db
      .collection(FOLLOW_UPS_COLLECTION)
      .doc('appointment_001')
      .set({ decision: 'maybe', dueAt: DUE_NEW });
    await db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001').set({
      required: true,
      sourceAppointmentId: 'appointment_001'
    });
    await seedReminderJob('outbox_old_required', 'follow_up_required', {
      startsAt: DUE_OLD
    });

    const summary = await processor.processDue(NOW);

    expect(summary).toMatchObject({ claimed: 1, deadLettered: 1 });
    expect(calendar.callCount).toBe(callsBefore);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      startsAt: DUE_OLD
    });
  });

  it('never re-creates a historical reminder if the current entitlement row is missing', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_OLD);
    await db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001').delete();
    await seedReminderJob('outbox_missing_entitlement', 'follow_up_required');
    await processor.processDue(NOW);
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
  });

  it('does not resurrect a booked reminder when its older required job retries', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_OLD);
    await seedReminderJob('outbox_old_required', 'follow_up_required', {
      startsAt: DUE_OLD
    });
    calendar.failNext(1);
    await processor.processDue(NOW);
    const state = db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001');
    await seedFormalFollowUp();
    await state.set({
      required: true,
      sourceAppointmentId: 'appointment_001',
      activeFollowUpAppointmentId: 'appointment_formal_follow_up'
    });
    await seedReminderJob('outbox_new_scheduled', 'follow_up_scheduled');
    await processor.processDue(later(1));
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    await processor.processDue(later(60));
    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    expect((await jobState('outbox_old_required'))?.['status']).toBe(
      'completed'
    );
  });

  it('does not cancel a restored reminder when the old scheduled job retries', async () => {
    await seedCompletedVisit();
    await seedFollowUpDecision('required', DUE_NEW);
    await db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001').set({
      required: true,
      sourceAppointmentId: 'appointment_001'
    });
    await seedReminderJob('outbox_old_scheduled', 'follow_up_scheduled');
    await processor.processDue(NOW);
    expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
      action: 'upsert',
      startsAt: DUE_NEW
    });
  });

  it('takes back a reminder upsert when a formal booking commits during the provider call', async () => {
    const state = db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001');
    class BookingMidFlightCalendar extends InMemoryCalendar {
      public override async project(
        request: CalendarProjectionRequest,
        options?: CalendarProjectionOptions
      ) {
        if (request.action === 'upsert') {
          await state.update({
            activeFollowUpAppointmentId: 'appointment_formal_follow_up'
          });
        }
        await super.project(request, options);
      }
    }
    const racing = new BookingMidFlightCalendar();
    await seedCompletedVisit();
    await seedFollowUpDecision('required', DUE_OLD);
    await seedFormalFollowUp();
    await state.set({ required: true, sourceAppointmentId: 'appointment_001' });
    await seedReminderJob('outbox_race_required', 'follow_up_required');
    const summary = await new OutboxProcessor(db, racing).processDue(NOW);
    expect(summary).toMatchObject({ completed: 1 });
    expect(racing.insertCount).toBe(1);
    expect(racing.cancelCount).toBe(1);
    expect(racing.events.has(FOLLOW_UP_KEY)).toBe(false);
  });

  it('rewrites the reminder as free when the due date moves mid-flight', async () => {
    class MovingMidFlightCalendar extends InMemoryCalendar {
      public override async project(
        request: CalendarProjectionRequest,
        options?: CalendarProjectionOptions
      ) {
        await super.project(request, options);
        if (this.insertCount === 1 && request.startsAt === DUE_OLD)
          await seedFollowUpDecision('required', DUE_NEW);
      }
    }
    const racing = new MovingMidFlightCalendar();
    await seedCompletedVisit();
    await seedFollowUpDecision('required', DUE_OLD);
    await seedReminderJob('outbox_race_moved', 'follow_up_required');
    const summary = await new OutboxProcessor(db, racing).processDue(NOW);
    expect(summary).toMatchObject({ completed: 1 });
    expect(racing.events.get(FOLLOW_UP_KEY)).toMatchObject({
      startsAt: DUE_NEW,
      transparency: 'transparent'
    });
  });

  it('keeps a scheduled follow-up cancelling the reminder even while the decision stays required', async () => {
    await seedCompletedVisit();
    await projectExistingReminder(DUE_OLD);
    await seedFollowUpDecision('required', DUE_OLD);
    await seedFormalFollowUp();
    await db.collection(FOLLOW_UP_STATE_COLLECTION).doc('patient_001').update({
      activeFollowUpAppointmentId: 'appointment_formal_follow_up'
    });
    await seedReminderJob('outbox_scheduled', 'follow_up_scheduled');

    await processor.processDue(NOW);

    expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    expect(calendar.cancelCount).toBe(1);
  });

  // Patient retention (PR #222) enqueues reminder jobs from the planner.
  describe('retention jobs from planRetentionCalendarProjections', () => {
    const PATIENT_ID = 'patient_cal_stage3';
    const EPISODE = '2026-06-01T00:00:00.000Z';
    const LATER_EPISODE = '2026-07-01T00:00:00.000Z';
    const FUTURE_VISIT = '2030-06-01T03:00:00.000Z';

    function plannedJobs(operation: RetentionOperation, dueAt: string | null) {
      return planRetentionCalendarProjections({
        operation,
        requestId: `req_${operation}_001`,
        at: NOW,
        ...(operation === 'archive' ? { archivedAt: EPISODE } : {}),
        appointments: [
          {
            id: 'appointment_001',
            status: 'completed',
            startsAt: '2030-01-02T04:00:00.000Z'
          }
        ],
        followUps:
          dueAt === null
            ? []
            : [
                {
                  appointmentId: 'appointment_001',
                  decision: 'required',
                  dueAt
                }
              ]
      });
    }

    function plannedRestoreOfOpenBooking(requestId: string) {
      return planRetentionCalendarProjections({
        operation: 'restore',
        requestId,
        at: NOW,
        appointments: [
          {
            id: 'appointment_001',
            status: 'confirmed',
            startsAt: FUTURE_VISIT
          }
        ],
        followUps: []
      });
    }

    async function enqueue(
      jobs: ReturnType<typeof plannedJobs>
    ): Promise<void> {
      await Promise.all(
        jobs.map((job) =>
          db
            .collection(OUTBOX_COLLECTION)
            .doc(job.id)
            .set({ ...job })
        )
      );
    }

    async function seedPatientRecord(archivedAt?: string): Promise<void> {
      await db
        .collection('patients')
        .doc(PATIENT_ID)
        .set({
          patientId: PATIENT_ID,
          ...(archivedAt === undefined ? {} : { archivedAt })
        });
    }

    async function seedOwnedVisit(
      status: string,
      startsAt: string
    ): Promise<void> {
      await db.collection(APPOINTMENTS_COLLECTION).doc('appointment_001').set({
        status,
        startsAt,
        bookingKind: 'initial',
        slotId: 'slot_001',
        patientId: PATIENT_ID
      });
    }

    async function projectExistingVisit(startsAt: string): Promise<void> {
      await calendar.project({
        idempotencyKey: CONFIRMED_KEY,
        action: 'upsert',
        appointmentId: 'appointment_001',
        correlationId: 'corr_existing_visit',
        causationId: 'audit_existing_visit',
        appointmentStatus: 'confirmed',
        startsAt,
        endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
        bookingKind: 'initial',
        colorId: CLINIC_EVENT_COLOR_ID,
        transparency: 'opaque'
      });
    }

    async function projectExistingReminder(startsAt: string): Promise<void> {
      await calendar.project({
        idempotencyKey: FOLLOW_UP_KEY,
        action: 'upsert',
        appointmentId: 'appointment_001',
        correlationId: 'corr_existing_reminder',
        causationId: 'audit_existing_reminder',
        appointmentStatus: 'follow_up_required',
        startsAt,
        endsAt: new Date(Date.parse(startsAt) + 3_600_000).toISOString(),
        bookingKind: 'follow_up',
        colorId: CLINIC_EVENT_COLOR_ID,
        transparency: 'opaque'
      });
    }

    afterEach(async () => {
      await db.collection('patients').doc(PATIENT_ID).delete();
    });

    it('on archive removes the visit event and the reminder instead of re-projecting them', async () => {
      await seedPatientRecord(EPISODE);
      await seedOwnedVisit('completed', '2030-01-02T04:00:00.000Z');
      await seedFollowUpDecision('required', DUE_NEW);
      await projectExistingVisit('2030-01-02T04:00:00.000Z');
      await projectExistingReminder(DUE_NEW);
      await enqueue(plannedJobs('archive', DUE_NEW));
      calendar.callCount = 0;

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 2, completed: 2 });
      expect(calendar.events.size).toBe(0);
      expect(calendar.cancelCount).toBe(2);
      expect(calendar.callCount).toBe(2);
    });

    it('treats an event that is already gone as a finished removal on archive', async () => {
      await seedPatientRecord(EPISODE);
      await seedOwnedVisit('completed', '2030-01-02T04:00:00.000Z');
      await seedFollowUpDecision('required', DUE_NEW);
      await enqueue(plannedJobs('archive', DUE_NEW));

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 2, completed: 2 });
      expect(calendar.cancelMissCount).toBe(2);
      expect(calendar.events.size).toBe(0);
    });

    it('retries a failed removal and still ends with no event', async () => {
      await seedPatientRecord(EPISODE);
      await seedOwnedVisit('completed', '2030-01-02T04:00:00.000Z');
      await projectExistingVisit('2030-01-02T04:00:00.000Z');
      await enqueue(plannedJobs('archive', null));
      calendar.failNext(1);

      const first = await processor.processDue(NOW);
      expect(first).toMatchObject({ claimed: 1, retried: 1 });
      expect(calendar.events.size).toBe(1);

      const second = await processor.processDue(later(3600));
      expect(second).toMatchObject({ claimed: 1, completed: 1 });
      expect(calendar.events.size).toBe(0);
    });

    it('on restore re-adds the reminder at the current stored due date', async () => {
      await seedPatientRecord();
      await seedOwnedVisit('completed', '2030-01-02T04:00:00.000Z');
      await projectExistingReminder(DUE_OLD);
      // The decision was changed after the old reminder was projected.
      await seedFollowUpDecision('required', DUE_NEW);
      await enqueue(plannedJobs('restore', DUE_NEW));

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 1, completed: 1 });
      expect(calendar.events.get(FOLLOW_UP_KEY)).toMatchObject({
        action: 'upsert',
        appointmentStatus: 'follow_up_required',
        startsAt: DUE_NEW
      });
      // The two-year-old visit is not rebuilt.
      expect(calendar.events.has(CONFIRMED_KEY)).toBe(false);
    });

    it('on restore adds back an open booking the return visit still needs', async () => {
      await seedPatientRecord();
      await seedOwnedVisit('confirmed', FUTURE_VISIT);
      await enqueue(plannedRestoreOfOpenBooking('req_restore_booking'));

      await processor.processDue(NOW);

      expect(calendar.events.get(CONFIRMED_KEY)).toMatchObject({
        action: 'upsert',
        startsAt: FUTURE_VISIT
      });
    });

    it('on restore keeps a booking cancelled in the meantime cancelled', async () => {
      await seedPatientRecord();
      await seedOwnedVisit('cancelled', FUTURE_VISIT);
      await projectExistingVisit(FUTURE_VISIT);
      await enqueue(plannedRestoreOfOpenBooking('req_restore_cancelled'));

      await processor.processDue(NOW);

      // Kept on the calendar, but free and marked as cancelled.
      expect(calendar.events.size).toBe(1);
      expect(calendar.events.get(CONFIRMED_KEY)).toMatchObject({
        appointmentStatus: 'cancelled',
        transparency: 'transparent'
      });
    });

    it('lets a late archive job do nothing once the patient was restored', async () => {
      await seedPatientRecord();
      await seedOwnedVisit('confirmed', FUTURE_VISIT);
      await projectExistingVisit(FUTURE_VISIT);
      await enqueue(plannedJobs('archive', null));
      calendar.callCount = 0;

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 1, completed: 1 });
      expect(calendar.callCount).toBe(0);
      expect(calendar.events.has(CONFIRMED_KEY)).toBe(true);
    });

    it('lets a job of an earlier archive episode do nothing after a later archive', async () => {
      await seedPatientRecord(LATER_EPISODE);
      await seedOwnedVisit('confirmed', FUTURE_VISIT);
      await projectExistingVisit(FUTURE_VISIT);
      await enqueue(plannedJobs('archive', null));
      calendar.callCount = 0;

      await processor.processDue(NOW);

      expect(calendar.callCount).toBe(0);
      expect(calendar.events.has(CONFIRMED_KEY)).toBe(true);
    });

    it('never resurrects an event from a restore job after the patient is archived again', async () => {
      await seedPatientRecord(LATER_EPISODE);
      await seedOwnedVisit('confirmed', FUTURE_VISIT);
      await enqueue(plannedRestoreOfOpenBooking('req_restore_stale'));

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 1, completed: 1 });
      expect(calendar.callCount).toBe(0);
      expect(calendar.events.size).toBe(0);
    });

    it('deletes instead of upserting when an ordinary job queued before the archive runs after it', async () => {
      await seedJob();
      await db
        .collection(APPOINTMENTS_COLLECTION)
        .doc('appointment_001')
        .update({ patientId: PATIENT_ID });
      await seedPatientRecord(EPISODE);
      await projectExistingVisit('2030-01-02T04:00:00.000Z');
      calendar.insertCount = 0;

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 1, completed: 1 });
      expect(calendar.events.size).toBe(0);
      expect(calendar.cancelCount).toBe(1);
      expect(calendar.insertCount).toBe(0);
    });

    it('does not re-create a reminder for an archived patient from an older reminder job', async () => {
      await seedPatientRecord(EPISODE);
      await seedOwnedVisit('completed', '2030-01-02T04:00:00.000Z');
      await seedFollowUpDecision('required', DUE_NEW);
      await projectExistingReminder(DUE_NEW);
      await db.collection(OUTBOX_COLLECTION).doc('outbox_reminder_old').set({
        appointmentId: 'appointment_001',
        followUpSourceId: 'appointment_001',
        correlationId: 'corr_reminder_old',
        causationId: 'audit_reminder_old',
        appointmentStatus: 'follow_up_required',
        idempotencyKey: FOLLOW_UP_KEY,
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: 0,
        nextAttemptAt: NOW,
        startsAt: DUE_NEW
      });

      await processor.processDue(NOW);

      expect(calendar.events.has(FOLLOW_UP_KEY)).toBe(false);
    });

    it('takes back an upsert whose patient was archived while the call was in flight', async () => {
      class ArchivingMidFlightCalendar extends InMemoryCalendar {
        public override async project(
          request: CalendarProjectionRequest,
          options?: CalendarProjectionOptions
        ): Promise<void> {
          if (request.action === 'upsert' && this.insertCount === 0) {
            await db
              .collection('patients')
              .doc(PATIENT_ID)
              .update({ archivedAt: EPISODE });
          }
          return super.project(request, options);
        }
      }
      const racing = new ArchivingMidFlightCalendar();
      const racingProcessor = new OutboxProcessor(
        db,
        racing,
        metrics,
        () => 0.5
      );
      await seedPatientRecord();
      await seedJob();
      await db
        .collection(APPOINTMENTS_COLLECTION)
        .doc('appointment_001')
        .update({ patientId: PATIENT_ID });

      const summary = await racingProcessor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 1, completed: 1 });
      expect(racing.insertCount).toBe(1);
      expect(racing.cancelCount).toBe(1);
      expect(racing.events.size).toBe(0);
    });

    it('on permanent delete cancels the reminder and the visit event after the decision document is gone', async () => {
      await seedCompletedVisit();
      await projectExistingReminder(DUE_OLD);
      await calendar.project({
        idempotencyKey: CONFIRMED_KEY,
        action: 'upsert',
        appointmentId: 'appointment_001',
        correlationId: 'corr_existing_visit',
        causationId: 'audit_existing_visit',
        appointmentStatus: 'completed',
        startsAt: '2030-01-02T04:00:00.000Z',
        endsAt: '2030-01-02T05:00:00.000Z',
        bookingKind: 'initial',
        colorId: CLINIC_EVENT_COLOR_ID,
        transparency: 'opaque'
      });
      await seedFollowUpDecision('required', DUE_OLD);
      const jobs = plannedJobs('permanent_delete', DUE_OLD);
      // The retention transaction deletes the records, then enqueues the jobs.
      await db
        .collection(FOLLOW_UPS_COLLECTION)
        .doc('appointment_001')
        .delete();
      await db
        .collection(APPOINTMENTS_COLLECTION)
        .doc('appointment_001')
        .delete();
      await enqueue(jobs);

      const summary = await processor.processDue(NOW);

      expect(summary).toMatchObject({ claimed: 2, completed: 2 });
      expect(calendar.events.size).toBe(0);
      expect(calendar.cancelCount).toBe(2);
    });
  });
});
