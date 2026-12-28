import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { calendarEventIdForAppointment } from '@beauessence/domain';
import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreCalendarDeliveryRepository } from '../../apps/api/src/firestore/calendar-delivery.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { GoogleCalendarEventReader } from '../../apps/worker/src/calendar-sync/google-sync-client.js';
import { CalendarSyncEngine } from '../../apps/worker/src/calendar-sync/sync-engine.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import { readOutboxQueueSnapshot } from '../../apps/worker/src/internal-test-outbox-runtime.js';
import {
  OUTBOX_COLLECTION,
  OutboxProcessor
} from '../../apps/worker/src/outbox-processor.js';
import { InMemoryWorkerMetrics } from '../../apps/worker/src/worker-observability.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * Staff refuse what somebody did to an event in Google, and before the outbox
 * has written that, the event is something no sync has read. The sync mostly
 * asks staff about it, but not always, so the job may not end before it did.
 *
 * The Google here also refuses a whole calendar, forgets a sync token, lists
 * only the days that a full read asks for, and shows a series by its instances.
 */
const SOURCE = 'calendar_source_primary';
const APPOINTMENT = 'appointment_001';
const EVENT_ID = calendarEventIdForAppointment(APPOINTMENT);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BOOKED = '2030-01-02T04:00:00.000Z';
const REFUSED = '2030-01-02T05:00:00.000Z';
const NOT_SENT = 'Not sent: staff have a newer Google change to decide.';
const NOT_READ = 'Calendar change is not read yet.';

interface GoogleEvent {
  readonly id: string;
  readonly etag: string;
  readonly status: string;
  readonly start?: { readonly dateTime: string };
  readonly [field: string]: unknown;
}

let app: App;
let db: Firestore;
let now: number;
let revision: number;
/** `listed` is how a list shows the event, when that is not as a read does. */
let google: Map<
  string,
  {
    readonly event: GoogleEvent;
    readonly revision: number;
    readonly listed?: readonly GoogleEvent[];
  }
>;
/** What the whole calendar answers, as while it is not shared with us. */
let calendarAnswer: number | undefined;
/** What reading a deleted event, or this many events that are there, gets. */
let deletedAnswer: number;
let missedReads: number;
/** How many updates of an event Google makes without saying anything. */
let silentWrites: number;
let oldestToken: number;
/** What the ids of the mirrors are made with. */
let pseudonymKey: string;
/** What the alert about failed Calendar attempts looks at. */
let metrics: InMemoryWorkerMetrics;

const iso = (at: number) => new Date(at).toISOString();
const at = (time: string) => ({
  start: { dateTime: time },
  end: { dateTime: iso(Date.parse(time) + 30 * MINUTE) }
});

function save(
  id: string,
  event: object,
  listed?: (stored: GoogleEvent) => readonly GoogleEvent[]
): void {
  revision += 1;
  const stored = {
    status: 'confirmed',
    ...event,
    id,
    etag: `"r${revision}"`
  };
  google.set(id, {
    event: stored,
    revision,
    ...(listed === undefined ? {} : { listed: listed(stored) })
  });
}
const change = (value: object): void =>
  save(EVENT_ID, { ...google.get(EVENT_ID)!.event, ...value });

/** One request to the calendar, by the sync or by the outbox. */
function request(url: string, method = 'GET', body = '{}') {
  const { pathname, searchParams } = new URL(url);
  const named = pathname.split('/events/')[1];
  const reply = (status: number, answer: unknown = {}) => ({
    status,
    text: JSON.stringify(answer)
  });
  if (calendarAnswer !== undefined)
    return reply(calendarAnswer, {
      error: { errors: [{ reason: 'notFound' }] }
    });
  if (method === 'GET' && named === undefined) {
    const token = searchParams.get('syncToken');
    if (token !== null && Number(token) < oldestToken) return reply(410);
    // Only a full read asks for some days, and a deletion says none.
    const isAskedFor = ({ start }: GoogleEvent) =>
      token !== null ||
      start === undefined ||
      (start.dateTime < searchParams.get('timeMax')! &&
        start.dateTime >= searchParams.get('timeMin')!);
    return reply(200, {
      items: [...google.values()]
        .filter((stored) => stored.revision > Number(token ?? 0))
        .flatMap(({ event, listed }) => listed ?? [event])
        .filter(isAskedFor),
      nextSyncToken: String(revision)
    });
  }
  const sent = JSON.parse(body) as { readonly id: string };
  const id = named ?? sent.id;
  const stored = google.get(id)?.event;
  if (method === 'GET') {
    if (stored === undefined) return reply(404);
    if (stored.status === 'cancelled') return reply(deletedAnswer);
    if (missedReads === 0) return reply(200, stored);
    missedReads -= 1;
    return reply(404);
  }
  if (method === 'DELETE') {
    if (stored === undefined) return reply(404);
    if (stored.status === 'cancelled') return reply(410);
    save(id, { ...stored, status: 'cancelled' });
    return reply(204);
  }
  if (method === 'POST' && stored !== undefined) return reply(409);
  save(id, { ...stored, ...sent, status: 'confirmed' });
  if (method === 'POST' || silentWrites === 0)
    return reply(200, google.get(id)!.event);
  silentWrites -= 1;
  return { status: 200, text: '' };
}

async function deliver(): Promise<void> {
  now += HOUR;
  const port = new GoogleCalendarClient({
    calendarId: 'synthetic-calendar',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: (url, { method, body }) => {
      const { status, text } = request(url, method, body);
      return Promise.resolve({ status, text: () => Promise.resolve(text) });
    }
  });
  await new OutboxProcessor(
    db,
    port,
    metrics,
    () => 0,
    undefined,
    undefined,
    undefined,
    { calendarId: 'synthetic-calendar', port }
  ).processDue(iso(now));
}
async function sync(): Promise<void> {
  now += 5 * MINUTE;
  await new CalendarSyncEngine(
    new GoogleCalendarEventReader(
      'synthetic-calendar',
      () => Promise.resolve('synthetic-token'),
      (url) => {
        const { status, text } = request(url as string);
        return Promise.resolve(new Response(text, { status }));
      }
    ),
    new FirestoreCalendarSyncRepository(db, pseudonymKey)
  ).run(iso(now));
}

const cards = () => db.collection('calendar_pilot_candidates');
const openCards = async () =>
  (await cards().where('status', '==', 'pending').get()).docs.map((card) =>
    card.data()
  );
async function refuse(refused?: Record<string, unknown>) {
  const card = refused ?? (await openCards())[0];
  const candidateId = String(card!['candidateId']);
  await expect(
    new ClinicCalendarReviewApplicationService(
      new FirestoreClinicCalendarCandidateStore(
        db,
        new FirestoreBookingRepository(db)
      ),
      () => iso(now),
      () => undefined
    ).tryReview({
      candidateId,
      action: 'reject',
      command: {
        idempotencyKey: `refuse_${candidateId}`,
        expectedVersion: Number(card!['expectedVersion'])
      },
      authentication: { actorId: 'manager_001', actorRole: 'manager' }
    })
  ).resolves.toMatchObject({ candidate: { status: 'rejected' } });
  return db
    .collection(OUTBOX_COLLECTION)
    .doc(`outbox_calendar_review_${candidateId}`);
}
const active = () =>
  db.collection('calendar_pilot_configuration').doc('active');
const booking = () => db.collection(COLLECTIONS.appointments).doc(APPOINTMENT);

/** Written, read, moved in Google, asked about and refused by staff. */
async function refusedMove() {
  await deliver();
  await sync();
  change(at(REFUSED));
  await sync();
  return refuse();
}

const read = async (job: {
  get(): Promise<FirebaseFirestore.DocumentSnapshot>;
}) => (await job.get()).data();
const starts = () => google.get(EVENT_ID)?.event.start?.dateTime;
/** Whom staff find under what could not be sent to the calendar. */
const notDelivered = async () =>
  (await new FirestoreCalendarDeliveryRepository(db).list()).items.map(
    ({ appointmentId }) => appointmentId
  );
/** What the alert about given up jobs looks at. */
const givenUp = async () =>
  (await readOutboxQueueSnapshot(db, iso(now))).deadLettered;
/** The outbox tries for as long as it does. */
async function tryUntilGivenUp(): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt += 1) await deliver();
}

const stopSync = () =>
  active().update({
    expiresAt: iso(now),
    health: 'expired',
    inboundEnabled: false,
    outboundEnabled: false
  });
/** What every change of the booking by the clinic queues. */
async function queueForClinic(id: string, more: object = {}) {
  const job = db.collection(OUTBOX_COLLECTION).doc(id);
  await job.set({
    appointmentId: APPOINTMENT,
    correlationId: `corr_${id}`,
    causationId: `audit_${id}`,
    idempotencyKey: EVENT_ID,
    type: 'calendar_projection_requested',
    status: 'pending',
    attempts: 0,
    createdAt: iso(now),
    nextAttemptAt: iso(now),
    ...more
  });
  return job;
}
async function clinicMoves(startsAt: string) {
  await booking().update({ startsAt });
  return queueForClinic(`outbox_moved_${Date.parse(startsAt)}`);
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-refusal-unread-change-${Date.now()}`
  );
  db = getFirestore(app);
});
const wipe = async () => {
  for (const collection of await db.listCollections())
    await db.recursiveDelete(collection);
};
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});
beforeEach(async () => {
  await wipe();
  google = new Map();
  revision = 0;
  calendarAnswer = undefined;
  deletedAnswer = 404;
  missedReads = 0;
  silentWrites = 0;
  oldestToken = 0;
  pseudonymKey = 'p'.repeat(32);
  metrics = new InMemoryWorkerMetrics(() => now);
  now = Date.parse('2029-12-20T08:00:00.000Z');
  await booking().set({
    slotId: 'slot_a',
    startsAt: BOOKED,
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed'
  });
  await db
    .collection(OUTBOX_COLLECTION)
    .doc('outbox_001')
    .set({
      appointmentId: APPOINTMENT,
      correlationId: 'corr_outbox_001',
      causationId: 'audit_appointment_001_confirmed',
      idempotencyKey: EVENT_ID,
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      createdAt: iso(now),
      nextAttemptAt: iso(now)
    });
  await active().set({
    activeSourceId: SOURCE,
    version: 1,
    expiresAt: '2030-01-01T04:51:37Z',
    health: 'healthy',
    inboundEnabled: true,
    outboundEnabled: true
  });
  await db
    .collection('calendar_pilot_sources')
    .doc(SOURCE)
    .set({ displayName: 'synthetic source' });
});

describe('a refusal while the event is something no sync has read', () => {
  it('waits for the sync, which settles it when it asks staff', async () => {
    const job = await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: NOT_READ
    });
    expect(starts()).toBe('2030-01-02T06:00:00.000Z');

    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'update_appointment' }]);
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
  });

  it('counts as no failed attempt while it waits, unlike a calendar that fails', async () => {
    await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await deliver();
    expect(metrics.attemptFailRate10m()).toBe(0);
    calendarAnswer = 503;
    await deliver();
    expect(metrics.attemptFailRate10m()).toBe(1);
  });

  it('is written after Google did not find the event once', async () => {
    await refusedMove();
    missedReads = 1;
    await deliver();
    expect(starts()).toBe(REFUSED);
    await sync();
    await deliver();
    expect(starts()).toBe(BOOKED);
    expect(await notDelivered()).toEqual([]);
  });

  it.each([
    ['still knows', false],
    ['has forgotten', true]
  ])(
    'is written after Google did not find the calendar for a while, and %s the sync token',
    async (_, forgotten) => {
      await refusedMove();
      calendarAnswer = 404;
      await deliver();
      await expect(sync()).rejects.toThrow();
      await deliver();
      calendarAnswer = undefined;
      if (forgotten) oldestToken = revision += 1;
      await sync();
      await deliver();
      expect(starts()).toBe(BOOKED);
      expect(await notDelivered()).toEqual([]);
    }
  );

  it('is settled by a card when Google knows the event no more and lists nothing', async () => {
    const job = await refusedMove();
    google.delete(EVENT_ID);
    await deliver();
    oldestToken = revision += 1;
    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
    expect(await notDelivered()).toEqual([]);
  });

  it('is on the list when the event is moved again and the sync has expired', async () => {
    const job = await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await stopSync();
    await expect(sync()).rejects.toThrow('has expired');
    // It counts as an attempt of the job, though as none that failed.
    for (let attempts = 1; attempts <= 12; attempts += 1) {
      await deliver();
      expect(await read(job)).toMatchObject({
        status: attempts < 12 ? 'pending' : 'dead_letter',
        needsOperator: attempts === 12,
        attempts,
        lastError: NOT_READ
      });
      expect(metrics.attemptFailRate10m()).toBe(0);
    }
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    expect(starts()).toBe('2030-01-02T06:00:00.000Z');
  });

  it('is settled by a card when the event is moved to a day that a full read leaves out', async () => {
    const job = await refusedMove();
    const far = '2030-03-10T05:00:00.000Z';
    change(at(far));
    await deliver();
    oldestToken = revision += 1;
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: far }
    ]);
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
    expect(await notDelivered()).toEqual([]);
  });

  it('is written when the clinic reads another calendar before the next sync', async () => {
    await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await deliver();
    await active().update({
      activeSourceId: 'calendar_source_other',
      version: 2
    });
    await deliver();
    expect(starts()).toBe(BOOKED);
    expect(await notDelivered()).toEqual([]);
  });

  // Google does not say whether a list shows the event a series was made of as
  // a deleted one, so both.
  it.each([
    ['as deleted', true],
    ['no more', false]
  ])(
    'is not lost when the event is made a series and a list shows it %s',
    async (_, shown) => {
      const job = await refusedMove();
      save(
        EVENT_ID,
        {
          ...google.get(EVENT_ID)!.event,
          recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2']
        },
        ({ recurrence: _rule, ...event }) => [
          ...(shown
            ? [{ id: EVENT_ID, etag: event.etag, status: 'cancelled' }]
            : []),
          ...[REFUSED, '2030-01-09T05:00:00.000Z'].map((time, index) => ({
            ...event,
            ...at(time),
            id: `${EVENT_ID}_${index}`,
            recurringEventId: EVENT_ID
          }))
        ]
      );
      await deliver();
      await sync();
      if (shown) {
        expect(await openCards()).toMatchObject([
          { kind: 'cancel_appointment', appointmentId: APPOINTMENT }
        ]);
        expect(await read(job)).toMatchObject({ lastError: NOT_SENT });
        return;
      }
      await tryUntilGivenUp();
      expect(await notDelivered()).toEqual([APPOINTMENT]);
    }
  );

  it('is written when a sync read the deletion of a completed booking and asked nobody', async () => {
    const job = await refusedMove();
    await booking().update({ status: 'completed' });
    change(at('2030-01-02T06:00:00.000Z'));
    await deliver();
    expect(await read(job)).toMatchObject({ status: 'pending' });
    save(EVENT_ID, { status: 'cancelled' });
    await sync();
    expect(await openCards()).toEqual([]);
    await deliver();
    expect(google.get(EVENT_ID)!.event).toMatchObject({
      status: 'confirmed',
      ...at(BOOKED)
    });
    expect(await read(job)).not.toMatchObject({ lastError: NOT_SENT });
  });

  /**
   * Two refusals: of a move, whose job is being sent while a sync asks about a
   * deletion and so is kept, and of that deletion.
   */
  async function refusedTwice(lease = 90 * MINUTE) {
    const job = await refusedMove();
    await job.update({
      status: 'in_progress',
      leaseOwner: 'stopped_worker',
      generation: 1,
      leaseExpiresAt: iso(now + lease)
    });
    save(EVENT_ID, { status: 'cancelled' });
    await sync();
    return { job, later: await refuse() };
  }

  it('is left to a later refusal that waits to be written', async () => {
    const { job, later } = await refusedTwice();
    await later.update({ nextAttemptAt: iso(now + 5 * HOUR) });
    await deliver();
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
    expect(google.get(EVENT_ID)!.event.status).toBe('cancelled');
    for (let hour = 0; hour < 5; hour += 1) await deliver();
    expect(starts()).toBe(BOOKED);
  });

  it('is written when a later refusal has no job of its own', async () => {
    const { job, later } = await refusedTwice();
    await later.delete();
    await deliver();
    await deliver();
    expect(starts()).toBe(BOOKED);
    expect(await read(job)).not.toMatchObject({ lastError: NOT_SENT });
  });

  it('is not left to a later refusal that was written before the event was deleted again', async () => {
    const { job, later } = await refusedTwice();
    await deliver();
    expect(await read(later)).toMatchObject({ status: 'completed' });
    expect(await read(later)).not.toMatchObject({ lastError: NOT_SENT });
    expect(starts()).toBe(BOOKED);

    save(EVENT_ID, { status: 'cancelled' });
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'pending',
      lastError: NOT_READ
    });
    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
  });

  it('goes on after a later refusal that ended unsent, with the card after that', async () => {
    const { job, later } = await refusedTwice();
    change({ status: 'confirmed' });
    await sync();
    save(EVENT_ID, { status: 'cancelled' });
    await sync();
    expect(await read(later)).toMatchObject({ lastError: NOT_SENT });
    expect(await read(job)).toMatchObject({ status: 'in_progress' });
    expect(await openCards()).toHaveLength(1);
    await deliver();
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
  });

  it('waits after a later refusal that ended unsent with no card after that', async () => {
    const { job, later } = await refusedTwice();
    await later.update({ status: 'completed', lastError: NOT_SENT });
    await deliver();
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'pending',
      lastError: NOT_READ
    });
    await tryUntilGivenUp();
    expect(await notDelivered()).toEqual([APPOINTMENT]);
  });

  it('is left to a later refusal that is being sent', async () => {
    const { job, later } = await refusedTwice();
    await later.update({
      status: 'in_progress',
      leaseOwner: 'another_stopped_worker',
      generation: 1,
      leaseExpiresAt: iso(now + 5 * HOUR)
    });
    await deliver();
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
    for (let hour = 0; hour < 5; hour += 1) await deliver();
    expect(starts()).toBe(BOOKED);
  });

  it('is not left to a later refusal that was given up', async () => {
    const { job, later } = await refusedTwice(13 * HOUR);
    calendarAnswer = 503;
    await tryUntilGivenUp();
    calendarAnswer = undefined;
    expect(await read(later)).toMatchObject({ status: 'dead_letter' });
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    await deliver();
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'pending',
      lastError: NOT_READ
    });
    // An operator sends the later one again, and that is all it takes.
    await later.update({
      status: 'pending',
      attempts: 0,
      nextAttemptAt: iso(now)
    });
    await deliver();
    await deliver();
    expect(starts()).toBe(BOOKED);
    expect(await read(job)).toMatchObject({ status: 'completed' });
    expect(await notDelivered()).toEqual([]);
    expect(await givenUp()).toBe(0);
  });

  /** On the list and in the alert, with nobody else who has it. */
  async function expectOnlyOnTheList(event: string | undefined) {
    expect(google.get(EVENT_ID)!.event.status === 'cancelled').toBe(
      event === undefined
    );
    if (event !== undefined) expect(starts()).toBe(event);
    expect(await openCards()).toEqual([]);
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    expect(await givenUp()).toBe(1);
  }

  it('is on the list although a later refusal was written before the last change', async () => {
    await refusedTwice();
    await deliver();
    expect(starts()).toBe(BOOKED);
    save(EVENT_ID, { status: 'cancelled' });
    await stopSync();
    for (let attempt = 0; attempt < 14; attempt += 1) await deliver();
    await expectOnlyOnTheList(undefined);
  });

  /** It waits, the clinic moves the booking, and the event is moved after that. */
  async function movedByClinicWhileItWaits() {
    const job = await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await stopSync();
    await deliver();
    await clinicMoves('2030-01-02T07:00:00.000Z');
    await job.update({ nextAttemptAt: iso(now + 2 * HOUR) });
    await deliver();
    expect(starts()).toBe('2030-01-02T07:00:00.000Z');
    change(at('2030-01-02T08:00:00.000Z'));
    return job;
  }

  it('is on the list although the clinic had moved the booking before the last change', async () => {
    const job = await movedByClinicWhileItWaits();
    await tryUntilGivenUp();
    expect(await read(job)).toMatchObject({ lastError: NOT_READ });
    await expectOnlyOnTheList('2030-01-02T08:00:00.000Z');

    // What is written from now on makes it good.
    await clinicMoves('2030-01-02T09:00:00.000Z');
    await deliver();
    expect(starts()).toBe('2030-01-02T09:00:00.000Z');
    expect(await notDelivered()).toEqual([]);
    expect(await givenUp()).toBe(0);
  });

  it('is on the list just as well when its last attempt fails for another reason', async () => {
    const job = await movedByClinicWhileItWaits();
    for (let attempt = 2; attempt < 12; attempt += 1) await deliver();
    expect(await read(job)).toMatchObject({
      status: 'pending',
      attempts: 11,
      lastError: NOT_READ
    });
    calendarAnswer = 503;
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'dead_letter',
      lastError: 'Calendar get failed (503).'
    });
    await expectOnlyOnTheList('2030-01-02T08:00:00.000Z');
  });

  it('is on the list although an older archive ended after it, which wrote nothing', async () => {
    await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await stopSync();
    await tryUntilGivenUp();
    await expectOnlyOnTheList('2030-01-02T06:00:00.000Z');
    // The patient was restored before the worker came to it.
    const archive = await queueForClinic('outbox_archived', {
      retentionOperation: 'archive',
      retentionArchivedAt: iso(now)
    });
    await deliver();
    expect(await read(archive)).toMatchObject({
      status: 'completed',
      lastError: 'Not sent: the patient was archived or restored since.'
    });
    await expectOnlyOnTheList('2030-01-02T06:00:00.000Z');
  });

  it('is on the list when the later refusal that was given up is on it no more', async () => {
    const { job, later } = await refusedTwice(30 * HOUR);
    calendarAnswer = 503;
    await tryUntilGivenUp();
    calendarAnswer = undefined;
    expect(await read(later)).toMatchObject({ status: 'dead_letter' });
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    await clinicMoves('2030-01-02T07:00:00.000Z');
    await deliver();
    expect(starts()).toBe('2030-01-02T07:00:00.000Z');
    expect(await notDelivered()).toEqual([]);

    // Deleted, and the token that would list that is lost.
    google.set(EVENT_ID, {
      event: { ...google.get(EVENT_ID)!.event, status: 'cancelled' },
      revision: 0
    });
    oldestToken = revision += 1;
    for (let attempt = 0; attempt < 32; attempt += 1) await deliver();
    expect(await read(job)).toMatchObject({ status: 'dead_letter' });
    await expectOnlyOnTheList(undefined);
  });

  /** An operator sends it again. */
  const requeue = async (job: { readonly id: string }) =>
    expect(
      await new OutboxProcessor(
        db,
        undefined as unknown as GoogleCalendarClient
      ).requeue(job.id, 'operator_001', iso(now))
    ).toBe(true);
  const expectNoRow = async (event: string) => {
    expect(starts()).toBe(event);
    expect(await notDelivered()).toEqual([]);
    expect(await givenUp()).toBe(0);
  };

  it('goes from the list when the sync comes back, staff refuse again and that is written', async () => {
    await refusedTwice();
    await deliver();
    save(EVENT_ID, { ...google.get(EVENT_ID)!.event, status: 'cancelled' });
    await stopSync();
    for (let attempt = 0; attempt < 14; attempt += 1) await deliver();
    await expectOnlyOnTheList(undefined);
    await active().update({
      expiresAt: '2030-01-01T04:51:37Z',
      health: 'healthy',
      inboundEnabled: true,
      outboundEnabled: true
    });
    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    await refuse();
    await deliver();
    await expectNoRow(BOOKED);
  });

  it('goes from the list when only the later one that was given up is sent again', async () => {
    const { later } = await refusedTwice(30 * HOUR);
    calendarAnswer = 503;
    await tryUntilGivenUp();
    calendarAnswer = undefined;
    await clinicMoves('2030-01-02T07:00:00.000Z');
    await deliver();
    await expectNoRow('2030-01-02T07:00:00.000Z');
    google.set(EVENT_ID, {
      event: { ...google.get(EVENT_ID)!.event, status: 'cancelled' },
      revision: 0
    });
    oldestToken = revision += 1;
    for (let attempt = 0; attempt < 32; attempt += 1) await deliver();
    await expectOnlyOnTheList(undefined);
    await requeue(later);
    await deliver();
    await expectNoRow('2030-01-02T07:00:00.000Z');
  });

  it('is on the list when the clinic wrote between two attempts that failed', async () => {
    const job = await refusedMove();
    calendarAnswer = 503;
    for (let attempt = 0; attempt < 5; attempt += 1) await deliver();
    calendarAnswer = undefined;
    await clinicMoves('2030-01-02T07:00:00.000Z');
    await job.update({ nextAttemptAt: iso(now + 2 * HOUR) });
    await deliver();
    change(at('2030-01-02T08:00:00.000Z'));
    calendarAnswer = 400;
    await deliver();
    await deliver();
    calendarAnswer = undefined;
    await expectOnlyOnTheList('2030-01-02T08:00:00.000Z');
  });

  it('is on the list again when it was sent again and the clinic wrote meanwhile', async () => {
    const job = await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await stopSync();
    await tryUntilGivenUp();
    await requeue(job);
    await deliver();
    await clinicMoves('2030-01-02T07:00:00.000Z');
    await job.update({ nextAttemptAt: iso(now + 2 * HOUR) });
    await deliver();
    change(at('2030-01-02T08:00:00.000Z'));
    for (let attempt = 0; attempt < 14; attempt += 1) await deliver();
    await expectOnlyOnTheList('2030-01-02T08:00:00.000Z');
  });

  it('is on the list once with two later ones, and only the newest makes them all good', async () => {
    const { later } = await refusedTwice(60 * HOUR);
    await later.update({
      status: 'in_progress',
      leaseOwner: 'another_stopped_worker',
      generation: 1,
      leaseExpiresAt: iso(now + 60 * HOUR)
    });
    save(EVENT_ID, at('2030-01-02T06:00:00.000Z'));
    await sync();
    const newest = await refuse();
    calendarAnswer = 503;
    await tryUntilGivenUp();
    calendarAnswer = undefined;
    for (let attempt = 0; attempt < 75; attempt += 1) await deliver();
    expect(await givenUp()).toBe(3);
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    await requeue(later);
    for (let attempt = 0; attempt < 13; attempt += 1) await deliver();
    expect(await givenUp()).toBe(3);
    await requeue(newest);
    await deliver();
    await expectNoRow(BOOKED);
  });

  it('goes from the list when the patient is archived after that, once the event is gone', async () => {
    await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    await stopSync();
    await tryUntilGivenUp();
    await expectOnlyOnTheList('2030-01-02T06:00:00.000Z');
    await db
      .collection('patients')
      .doc('patient_001')
      .set({ name: '合成患者甲', archivedAt: iso(now) });
    await queueForClinic('outbox_archived', {
      retentionOperation: 'archive',
      retentionArchivedAt: iso(now)
    });
    // Until then it is there without a name.
    calendarAnswer = 503;
    await deliver();
    calendarAnswer = undefined;
    const { items } = await new FirestoreCalendarDeliveryRepository(db).list();
    expect(items).toMatchObject([{ appointmentId: APPOINTMENT }]);
    expect(items[0]).not.toHaveProperty('patientName');
    await deliver();
    expect(google.get(EVENT_ID)!.event.status).toBe('cancelled');
    expect(await notDelivered()).toEqual([]);
    expect(await givenUp()).toBe(0);
  });

  it.each([404, 410])(
    'does not undo a deletion since when reading the event gets a %i',
    async (answer) => {
      deletedAnswer = answer;
      await refusedMove();
      save(EVENT_ID, { status: 'cancelled' });
      await deliver();
      expect(google.get(EVENT_ID)!.event.status).toBe('cancelled');
      await sync();
      expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    }
  );

  it('is not held back by a card about that state that nobody can decide any more', async () => {
    await refusedMove();
    change(at('2030-01-02T06:00:00.000Z'));
    // A sync of an earlier source generation read it and asked.
    const { etag } = google.get(EVENT_ID)!.event;
    const [card] = (await cards().get()).docs;
    await db
      .collection('calendar_pilot_mirrors')
      .doc(String(card!.data()['mirrorId']))
      .update({ etag });
    await cards()
      .doc('earlier_generation')
      .set({
        ...card!.data(),
        candidateId: 'earlier_generation',
        expectedEtag: etag,
        status: 'pending',
        sourceVersion: 0
      });
    await deliver();
    expect(starts()).toBe(BOOKED);
  });
});

describe('an update that Google made without saying so', () => {
  it('is not made again over what staff changed since, before they are asked', async () => {
    await deliver();
    await sync();
    await booking().update({ status: 'completed' });
    const job = await queueForClinic('outbox_completed');
    silentWrites = 1;
    await deliver();
    change(at(REFUSED));
    await sync();
    await deliver();
    await sync();
    expect(starts()).toBe(REFUSED);
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: REFUSED }
    ]);
    expect(await read(job)).toMatchObject({
      status: 'completed',
      attempts: 1
    });
  });
});

/**
 * An event that changes after the pseudonym key did has two mirrors. Which of
 * them Firestore lists first depends on the keys, so both orders are tried.
 */
describe.each([
  ['p'.repeat(32), 'q'.repeat(32)],
  ['q'.repeat(32), 'p'.repeat(32)]
])('a refusal once the pseudonym key %s became %s', (before, after) => {
  const TYPED = 'handmade0001';
  const LATER = '2030-01-02T06:00:00.000Z';

  /** The booking has had its event moved, and staff were asked with a new key. */
  async function movedUnderNewKey() {
    pseudonymKey = after;
    change(at(LATER));
    await sync();
    return (await openCards()).find(({ startsAt }) => startsAt === LATER)!;
  }

  beforeEach(async () => {
    pseudonymKey = before;
    await deliver();
    await sync();
  });

  it('of an earlier card is left to the card of the last change', async () => {
    change(at(REFUSED));
    await sync();
    const [earlier] = await openCards();
    const card = await movedUnderNewKey();
    const job = await refuse(earlier);
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
    expect(starts()).toBe(LATER);

    await refuse(card);
    await deliver();
    expect(starts()).toBe(BOOKED);
  });

  it('about a typed event that was given up is left to the card about our own', async () => {
    const link = {
      appointmentId: APPOINTMENT,
      candidateId: 'candidate_001',
      sourceId: SOURCE,
      externalEventId: TYPED
    };
    await db
      .collection('calendar_event_takeover_events')
      .doc(takeoverClaimId(SOURCE, TYPED))
      .set({ ...link, claimedAt: iso(now) });
    const takeover = db.collection('calendar_event_takeovers').doc(APPOINTMENT);
    await takeover.set({
      ...link,
      etagAtLink: '"r1"',
      state: 'taken_over',
      lastEtag: '"r1"',
      linkedBy: 'manager_001',
      linkedAt: iso(now),
      updatedAt: iso(now)
    });
    save(TYPED, { summary: 'typed', ...at(REFUSED) });
    await sync();
    const [typed] = await openCards();
    expect(typed).toMatchObject({ kind: 'update_appointment' });
    await takeover.update({
      state: 'manual_required',
      manualReason: 'event_gone'
    });

    const card = await movedUnderNewKey();
    const job = await refuse(typed);
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
    expect(starts()).toBe(LATER);

    await refuse(card);
    await deliver();
    expect(starts()).toBe(BOOKED);
  });
});
