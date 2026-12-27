import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { calendarEventIdForAppointment } from '@beauessence/domain';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import { FirestoreBookingRepository } from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { GoogleCalendarEventReader } from '../../apps/worker/src/calendar-sync/google-sync-client.js';
import { CalendarSyncEngine } from '../../apps/worker/src/calendar-sync/sync-engine.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * Google lists a deleted event without its version, and reading that event may
 * give the version, none, or a refusal, another one every time. Every order of
 * them is played here, one booking each, against the real reader, engine and
 * repository. Whatever the order, staff have exactly one card to decide.
 */
const SOURCE = 'calendar_source_primary';
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const ENDS_AT = '2030-01-02T04:30:00.000Z';
const EVENTS_PER_PAGE = 100;
const FIRST_SYNC = Date.parse('2026-08-28T08:00:00.000Z');
const COLLECTIONS = [
  'appointments',
  'outbox_jobs',
  'calendar_pilot_configuration',
  'calendar_pilot_sources',
  'calendar_pilot_candidates',
  'calendar_pilot_idempotency',
  'calendar_pilot_mirrors',
  'calendar_pilot_audit_events'
] as const;

/**
 * What reading the deleted event gets: its version, no version, or a failure.
 * The answers of one kind take turns, so each of them comes up in every place.
 */
const ANSWERS = {
  version: ['200'],
  none: ['404', '400', '403', '410', 'no version'],
  failure: ['401', '429', '500', '503']
} as const;
interface Step {
  /** What happened to the event since the sync before. */
  readonly since?: 'back' | 'back unseen';
  readonly reading: keyof typeof ANSWERS;
}
const STEPS: readonly Step[] = [
  { reading: 'version' },
  { reading: 'none' },
  { reading: 'failure' },
  { since: 'back unseen', reading: 'version' },
  { since: 'back unseen', reading: 'none' },
  { since: 'back', reading: 'none' }
];
const name = ({ since, reading }: Step) =>
  since === undefined ? reading : `${since}, ${reading}`;

let app: App;
let db: Firestore;
let syncs: number;
let revision: number;

interface Booking {
  readonly appointmentId: string;
  readonly eventId: string;
  readonly steps: readonly Step[];
  version: string;
  /** What reading it gets now, and what it got before. */
  answer: string;
  readonly answers: string[];
  /** Whether a sync has read this deletion. */
  seen: boolean;
}

const newVersion = () => `"r${(revision += 1)}"`;

/** One sync that lists these events, and no other. */
async function sync(
  bookings: readonly Booking[],
  status = 'cancelled'
): Promise<void> {
  const byEvent = new Map(bookings.map((entry) => [entry.eventId, entry]));
  const fetchImpl: typeof fetch = (input) => {
    const { pathname, searchParams } = new URL(input as string);
    const eventId = pathname.split('/events/')[1];
    if (eventId === undefined) {
      const from = Number(searchParams.get('pageToken') ?? 0);
      const next = from + EVENTS_PER_PAGE;
      return Promise.resolve(
        Response.json({
          items: bookings.slice(from, next).map((entry) => ({
            id: entry.eventId,
            status,
            ...(status === 'cancelled'
              ? {}
              : {
                  etag: entry.version,
                  summary: 'synthetic booking',
                  start: { dateTime: STARTS_AT },
                  end: { dateTime: ENDS_AT }
                })
          })),
          ...(next < bookings.length
            ? { nextPageToken: String(next) }
            : { nextSyncToken: 'next' })
        })
      );
    }
    const { answer, version } = byEvent.get(eventId)!;
    return Promise.resolve(
      answer === '200' || answer === 'no version'
        ? Response.json({
            id: eventId,
            status: 'cancelled',
            ...(answer === '200' ? { etag: version } : {})
          })
        : new Response(null, { status: Number(answer) })
    );
  };
  syncs += 1;
  await new CalendarSyncEngine(
    new GoogleCalendarEventReader(
      'synthetic',
      () => Promise.resolve('synthetic-token'),
      fetchImpl
    ),
    new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    )
  ).run(new Date(FIRST_SYNC + syncs * 5 * 60_000).toISOString());
}

/**
 * Everybody's next step, in as few syncs as it takes. Gives the readings that
 * should have stopped their sync and did not.
 */
async function play(
  bookings: readonly Booking[],
  index: number
): Promise<string[]> {
  const ignored: string[] = [];
  const step = (entry: Booking) => entry.steps[index]!;
  const back = bookings.filter((entry) => step(entry).since !== undefined);
  for (const entry of back) entry.version = newVersion();
  const listedBack = back.filter((entry) => step(entry).since === 'back');
  if (listedBack.length > 0) await sync(listedBack, 'confirmed');
  for (const entry of back) {
    entry.version = newVersion();
    entry.seen = false;
  }
  bookings.forEach((entry, turn) => {
    const { since, reading } = step(entry);
    const answers = ANSWERS[reading];
    entry.answer = answers[(turn + index) % answers.length]!;
    entry.answers.push(
      since === undefined ? entry.answer : `${since}, ${entry.answer}`
    );
  });
  for (const answer of ANSWERS.failure) {
    const failing = bookings.filter((entry) => entry.answer === answer);
    if (failing.length === 0) continue;
    const status = await sync(failing).then(
      () => 'nothing',
      (error: { status?: unknown }) => String(error.status)
    );
    if (status !== answer)
      ignored.push(`a ${answer} failed the sync with ${status}`);
  }
  const read = bookings.filter((entry) => step(entry).reading !== 'failure');
  await sync(read);
  for (const entry of read) entry.seen = true;
  return ignored;
}

const documents = async (collection: string) =>
  (await db.collection(collection).get()).docs;

/** The cards staff can decide now, by booking. */
async function openCards(): Promise<Map<string, string[]>> {
  const etags = new Map(
    (await documents('calendar_pilot_mirrors')).map((mirror) => [
      mirror.id,
      mirror.data()['etag'] as unknown
    ])
  );
  const open = new Map<string, string[]>();
  for (const card of await documents('calendar_pilot_candidates')) {
    const data = card.data();
    if (data['status'] !== 'pending') continue;
    expect(data).toMatchObject({
      kind: 'cancel_appointment',
      expectedEtag: etags.get(String(data['mirrorId']))
    });
    const booking = String(data['appointmentId']);
    open.set(booking, [...(open.get(booking) ?? []), card.id]);
  }
  return open;
}

/** Bookings whose events were read once and are deleted now. */
async function booked(sequences: readonly (readonly Step[])[]) {
  const bookings: Booking[] = sequences.map((steps, index) => {
    const appointmentId = `appointment_${String(index).padStart(4, '0')}`;
    return {
      appointmentId,
      eventId: calendarEventIdForAppointment(appointmentId),
      steps,
      version: newVersion(),
      answer: '200',
      answers: [],
      seen: false
    };
  });
  for (let at = 0; at < bookings.length; at += 400) {
    const batch = db.batch();
    for (const { appointmentId } of bookings.slice(at, at + 400))
      batch.set(db.collection('appointments').doc(appointmentId), {
        slotId: `slot_${appointmentId}`,
        startsAt: STARTS_AT,
        patientId: `patient_${appointmentId}`,
        bookingKind: 'initial',
        status: 'confirmed'
      });
    await batch.commit();
  }
  await sync(bookings, 'confirmed');
  for (const entry of bookings) entry.version = newVersion();
  return bookings;
}

/** Every order of this many of these steps. */
const orders = <T>(steps: readonly T[], length: number): T[][] =>
  length === 0
    ? [[]]
    : orders(steps, length - 1).flatMap((order) =>
        steps.map((step) => [...order, step])
      );

async function wipe(): Promise<void> {
  for (const collection of COLLECTIONS)
    await db.recursiveDelete(db.collection(collection));
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-deletion-reads-${Date.now()}`
  );
  db = getFirestore(app);
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});
beforeEach(async () => {
  await wipe();
  syncs = 0;
  revision = 0;
  await db.collection('calendar_pilot_configuration').doc('active').set({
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

describe('a deletion staff have not decided about', () => {
  it.each(STEPS.map((step) => [name(step), step] as const))(
    'has exactly one open card in every order that starts with: %s',
    async (_, first) => {
      const bookings = await booked(
        orders(STEPS, 2).map((rest) => [first, ...rest])
      );
      const wrong: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        wrong.push(...(await play(bookings, index)));
        const open = await openCards();
        for (const entry of bookings) {
          const count = open.get(entry.appointmentId)?.length ?? 0;
          // Until a sync has read a deletion there is nothing to ask yet.
          if (count > 1 || (entry.seen && count !== 1))
            wrong.push(`${entry.answers.join(' → ')}: ${count} open`);
        }
      }
      expect(wrong).toEqual([]);
    }
  );
});

describe('a deletion after staff refused it', () => {
  const reads = STEPS.filter(
    ({ since, reading }) => reading !== 'failure' && since !== 'back'
  );

  /** Staff keep the booking; its job waits for the outbox. */
  async function refuse(cards: Map<string, string[]>): Promise<void> {
    const service = new ClinicCalendarReviewApplicationService(
      new FirestoreClinicCalendarCandidateStore(
        db,
        new FirestoreBookingRepository(db)
      ),
      () => '2029-12-15T09:00:00.000Z',
      () => undefined
    );
    for (const [card] of cards.values())
      await expect(
        service.tryReview({
          candidateId: card!,
          action: 'reject',
          command: { idempotencyKey: `refuse_${card!}`, expectedVersion: 1 },
          authentication: { actorId: 'manager_001', actorRole: 'manager' }
        })
      ).resolves.toMatchObject({ candidate: { status: 'rejected' } });
  }

  it.each([1, 2])(
    'is not asked about again, and the refusal is not lost, when staff decide after step %i',
    async (decidedAfter) => {
      const bookings = await booked(orders(reads, 3));
      const wrong: string[] = [];
      const refused = new Map<string, string>();
      for (let index = 0; index < 3; index += 1) {
        await play(bookings, index);
        const open = await openCards();
        const waiting = new Set(
          (await documents('outbox_jobs'))
            .filter((job) => job.data()['status'] === 'pending')
            .map((job) => String(job.data()['appointmentId']))
        );
        for (const entry of bookings) {
          const count = open.get(entry.appointmentId)?.length ?? 0;
          const at = entry.answers.join(' → ');
          if (count > 1) wrong.push(`${at}: ${count} open`);
          if (count === 0 && !waiting.has(entry.appointmentId))
            wrong.push(`${at}: neither a card nor a refusal to write`);
          // The version staff decided about, and nothing asked in between.
          if (
            index === decidedAfter &&
            refused.get(entry.appointmentId) === entry.version &&
            entry.answer === '200' &&
            count !== 0
          )
            wrong.push(`${at}: asked again`);
        }
        if (index + 1 !== decidedAfter) continue;
        for (const card of await documents('calendar_pilot_candidates'))
          if (card.data()['status'] === 'pending')
            refused.set(
              String(card.data()['appointmentId']),
              String(card.data()['expectedEtag'])
            );
        await refuse(open);
      }
      expect(wrong).toEqual([]);
    }
  );
});
