import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarTransparencyForStatus,
  isSelfProjectedCalendarEcho
} from '@beauessence/domain';
import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { GoogleCalendarEventReader } from '../../apps/worker/src/calendar-sync/google-sync-client.js';
import { CalendarSyncEngine } from '../../apps/worker/src/calendar-sync/sync-engine.js';
import {
  CALENDAR_TAKEOVERS_COLLECTION,
  CalendarTakeoverProjector
} from '../../apps/worker/src/calendar-takeover.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import {
  OUTBOX_COLLECTION,
  OutboxProcessor
} from '../../apps/worker/src/outbox-processor.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * What becomes of a booking whose event is deleted, from the sync to staff to
 * the outbox and back to the sync, against the real ones. The sync leaves some
 * events to the outbox and the outbox leaves some to the sync, so whatever
 * happens in between, one of them has to have it: the event shows the booking
 * as staff left it, a job waits to write it, staff have exactly one card, or
 * Google still has the change to list. It is the same for a booking that took
 * an event over that staff had typed by hand, which is its event until the
 * worker gives it up and makes one of our own.
 *
 * The Google here behaves like the real one where that matters: a sync with a
 * token lists only what changed since, a deletion is listed without its
 * version, and reading it may give the version, none, or a refusal.
 */
const SOURCE = 'calendar_source_primary';
const STARTS_AT = Date.parse('2030-01-02T04:00:00.000Z');
const FIRST_SYNC = Date.parse('2029-12-20T08:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const EVENTS_PER_PAGE = 20;
const PILOT_COLLECTIONS = [
  'calendar_pilot_configuration',
  'calendar_pilot_sources',
  'calendar_pilot_candidates',
  'calendar_pilot_idempotency',
  'calendar_pilot_mirrors',
  'calendar_pilot_audit_events',
  'calendar_event_takeovers',
  'calendar_event_takeover_events'
];

/**
 * What reading the deleted event gets: its version, no version, or a failure.
 * The answers of one kind take turns, so each of them comes up in every place.
 */
const ANSWERS = {
  version: ['200', 'listed with its version'],
  none: ['404', '400', '403', '410', 'no version'],
  failure: ['401', '429', '500', '503']
} as const;
const READINGS = ['version', 'none'] as const;
type Reading = (typeof READINGS)[number];
const VERSIONED: readonly string[] = ANSWERS.version;

/** What happens to a deleted event and its booking. */
const DELETIONS = {
  nothing: {},
  'put back': { back: true },
  'put back and deleted': { back: true, deleted: true },
  'moved by the clinic and deleted': { clinic: 'moves', deleted: true },
  'moved by the clinic, not written': { clinic: 'moves', waits: true },
  'completed and deleted': { clinic: 'completes', deleted: true }
} as const;
/** And what else happens to an event: a typed one cannot be kept all-day. */
const CHANGES = {
  ...DELETIONS,
  'moved in Google': { back: true, to: 'later' },
  'made all-day': { back: true, to: 'all day' }
} as const;
type Change = keyof typeof CHANGES;

/**
 * Whose event a booking has: our own, or one that staff typed, which the worker
 * has written already or has still to write for the first time.
 */
const ORIGINS = ['our own', 'typed', 'typed, never written'] as const;
type Origin = (typeof ORIGINS)[number];

/** What a write gets: an answer, a failure, or a failure although it is made. */
const WRITES = ['200', '503', '429', '503, but made'] as const;
type Write = (typeof WRITES)[number];

type GoogleEvent = Record<string, unknown> & { readonly status: string };
interface Booking {
  readonly appointmentId: string;
  /** The event that our own writes make for it. */
  readonly ownId: string;
  readonly typedId?: string;
  /** The event it has: the typed one, until the worker gives that up. */
  eventId: string;
  readonly index: number;
  startsAt: number;
  status: 'confirmed' | 'completed' | 'cancelled';
  /** What reading the event gets while it is deleted. */
  answer: string;
  write: Write;
  /** The version staff refused last, while every reading since had one. */
  refused?: unknown;
  /** Whether staff refused it and it was not written since. */
  owed: boolean;
  readonly story: string[];
}

let app: App;
let db: Firestore;
let google: Map<string, { event: GoogleEvent; revision: number }>;
let bookings: Map<string, Booking>;
let revision: number;
let listedUpTo: number;
let failedReads: string[];
let now: number;
let syncs: number;

const iso = (at: number) => new Date(at).toISOString();
const all = () => [...new Set(bookings.values())];

function save(eventId: string, event: GoogleEvent): void {
  revision += 1;
  google.set(eventId, {
    event: { ...event, id: eventId, etag: `"r${revision}"` },
    revision
  });
}

/** One request to the calendar, by the sync or by the outbox. */
function request(url: string, method = 'GET', body = '{}', expected?: string) {
  const { pathname, searchParams } = new URL(url);
  const named = pathname.split('/events/')[1];
  const reply = (status: number, answer: unknown = null) => ({
    status,
    text: JSON.stringify(answer)
  });
  if (method === 'GET' && named === undefined) {
    const token = Number(searchParams.get('syncToken') ?? 0);
    const from = Number(searchParams.get('pageToken') ?? 0);
    const next = from + EVENTS_PER_PAGE;
    const listed = [...google.values()].filter(
      (stored) => stored.revision > token
    );
    return reply(200, {
      items: listed.slice(from, next).map(({ event }) => {
        const { id, etag, status } = event;
        if (status !== 'cancelled') return event;
        const versioned = bookings.get(String(id))!.answer === VERSIONED[1];
        return versioned ? { id, etag, status } : { id, status };
      }),
      ...(next < listed.length
        ? { nextPageToken: String(next) }
        : { nextSyncToken: String(revision) })
    });
  }
  const sent = JSON.parse(body) as GoogleEvent & { readonly id: string };
  const eventId = named ?? sent.id;
  const stored = google.get(eventId)?.event;
  const { answer, write } = bookings.get(eventId)!;
  if (method === 'GET') {
    // One event only: Google refuses the whole calendar with another reason.
    if (answer === '400' || answer === '403')
      return reply(Number(answer), {
        error: { errors: [{ reason: 'forbiddenForNonOrganizer' }] }
      });
    if (stored === undefined) return reply(404);
    if (stored.status !== 'cancelled' || VERSIONED.includes(answer))
      return reply(200, stored);
    if (answer === 'no version')
      return reply(200, { id: eventId, status: 'cancelled' });
    if ((ANSWERS.failure as readonly string[]).includes(answer))
      failedReads.push(answer);
    return reply(Number(answer));
  }
  if (method === 'POST' && stored !== undefined) return reply(409);
  if (expected !== undefined && expected !== stored?.['etag'])
    return reply(412);
  if (write === '503' || write === '429') return reply(Number(write));
  save(eventId, { ...stored, ...sent, status: 'confirmed' });
  return write === '200' ? reply(200, google.get(eventId)!.event) : reply(503);
}

const calendar = () =>
  new GoogleCalendarClient({
    calendarId: 'synthetic-calendar',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: (url, { method, body, headers }) => {
      const { status, text } = request(url, method, body, headers['If-Match']);
      return Promise.resolve({ status, text: () => Promise.resolve(text) });
    }
  });

async function syncOnce(): Promise<void> {
  now += 5 * MINUTE;
  failedReads = [];
  await new CalendarSyncEngine(
    new GoogleCalendarEventReader(
      'synthetic-calendar',
      () => Promise.resolve('synthetic-token'),
      (url) => {
        const { status, text } = request(url as string);
        return Promise.resolve(new Response(text, { status }));
      }
    ),
    new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    )
  ).run(iso(now));
  listedUpTo = revision;
}

/**
 * The next sync, after one that Google makes fail half way. Gives what is wrong
 * when that one did not fail.
 */
async function sync(
  readingOf: (entry: Booking) => Reading,
  failure?: string
): Promise<string[]> {
  const wrong: string[] = [];
  syncs += 1;
  const answers = all().map((entry) => {
    const some = ANSWERS[readingOf(entry)];
    return some[(entry.index + syncs) % some.length]!;
  });
  for (const answer of failure === undefined
    ? [undefined]
    : [failure, undefined]) {
    for (const entry of all())
      entry.answer =
        answer !== undefined && entry.index * 2 >= answers.length
          ? answer
          : answers[entry.index]!;
    const status = await syncOnce().then(
      () => undefined,
      (error: { status?: unknown }) => String(error.status)
    );
    if (failedReads.at(-1) !== status)
      wrong.push(`a ${failedReads.at(-1)} failed the sync with ${status}`);
  }
  for (const entry of all()) {
    entry.story.push(`read: ${entry.answer}`);
    if (!VERSIONED.includes(entry.answer)) entry.refused = undefined;
  }
  return wrong;
}

/** A typed event that was given up is not the event of its booking any more. */
async function follow(): Promise<void> {
  for (const link of await documents(CALENDAR_TAKEOVERS_COLLECTION)) {
    const entry = bookings.get(String(link.data()['externalEventId']))!;
    if (!['pending', 'taken_over'].includes(String(link.data()['state'])))
      entry.eventId = entry.ownId;
  }
}

/** The event of a booking as our worker writes it. */
async function project(entry: Booking): Promise<void> {
  entry.answer = '200';
  const port = calendar();
  const written = {
    idempotencyKey: entry.ownId,
    action: 'upsert',
    appointmentId: entry.appointmentId,
    correlationId: 'corr_synthetic',
    causationId: 'audit_synthetic',
    appointmentStatus: entry.status,
    startsAt: iso(entry.startsAt),
    endsAt: iso(entry.startsAt + 30 * MINUTE),
    colorId: '9',
    transparency: calendarTransparencyForStatus(entry.status),
    bookingKind: 'initial'
  } as const;
  if (
    entry.typedId !== undefined &&
    (await new CalendarTakeoverProjector(db, {
      calendarId: 'synthetic-calendar',
      port
    }).project(written, iso(now))) === 'handled'
  )
    return;
  await port.project(written);
  await follow();
}

async function change(entry: Booking, what: Change): Promise<void> {
  const { appointmentId } = entry;
  const { back, to, clinic, waits, deleted } = CHANGES[what] as {
    readonly back?: boolean;
    readonly to?: 'later' | 'all day';
    readonly clinic?: 'moves' | 'completes';
    readonly waits?: boolean;
    readonly deleted?: boolean;
  };
  const show = (status: string) => {
    // A typed event stays where it is until the booking has one of our own.
    const shown = google.has(entry.eventId) ? entry.eventId : entry.typedId!;
    const range =
      to === undefined
        ? {}
        : to === 'all day'
          ? { start: { date: '2030-01-02' }, end: { date: '2030-01-03' } }
          : {
              start: { dateTime: iso(entry.startsAt + 120 * MINUTE) },
              end: { dateTime: iso(entry.startsAt + 150 * MINUTE) }
            };
    save(shown, { ...google.get(shown)!.event, ...range, status });
  };
  entry.story.push(what);
  if (clinic !== undefined && entry.status === 'confirmed') {
    if (clinic === 'moves') entry.startsAt += 30 * MINUTE;
    else entry.status = 'completed';
    await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .update({ startsAt: iso(entry.startsAt), status: entry.status });
    if (waits === true)
      await db
        .collection(OUTBOX_COLLECTION)
        .doc(`outbox_${syncs}_${appointmentId}_${entry.startsAt}`)
        .set({
          appointmentId,
          correlationId: 'corr_synthetic',
          causationId: 'audit_synthetic',
          idempotencyKey: entry.ownId,
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 0,
          nextAttemptAt: iso(now)
        });
    else {
      await project(entry);
      entry.owed = false;
    }
  } else if (back === true || deleted === true) show('confirmed');
  if (deleted === true) show('cancelled');
}

const documents = async (collection: string) =>
  (await db.collection(collection).get()).docs;

/** The outbox sends whatever waits. Gives what it should have left alone. */
async function deliver(
  answerOf: (entry: Booking) => string = () => '200',
  writeOf: (entry: Booking) => Write = () => '200'
): Promise<string[]> {
  now += MINUTE;
  const before = new Map(google);
  const clinicWrites = new Set(
    (await documents(OUTBOX_COLLECTION))
      .filter((job) => !job.id.includes('review'))
      .filter((job) => job.data()['status'] === 'pending')
      .map((job) => String(job.data()['appointmentId']))
  );
  const versions = new Set<unknown>(
    Array.from({ length: revision }, (_, at) => `"r${at + 1}"`)
  );
  // Nobody was asked about these, and the outbox can tell: two deletions differ
  // only by their versions.
  const unread = all().filter((entry) => {
    const stored = google.get(entry.eventId);
    return (
      stored !== undefined &&
      stored.revision > listedUpTo &&
      !shows(entry) &&
      entry.status === 'confirmed' &&
      !clinicWrites.has(entry.appointmentId) &&
      (stored.event.status !== 'cancelled' ||
        (versions.has(entry.refused) && VERSIONED.includes(answerOf(entry))))
    );
  });
  const were = new Map(
    unread.map(({ eventId }) => [eventId, before.get(eventId)])
  );
  for (const entry of all()) {
    entry.answer = answerOf(entry);
    entry.write = writeOf(entry);
    entry.story.push(`sent, read: ${entry.answer}, written: ${entry.write}`);
  }
  const port = calendar();
  await new OutboxProcessor(
    db,
    port,
    undefined,
    () => 0,
    undefined,
    undefined,
    undefined,
    { calendarId: 'synthetic-calendar', port }
  ).processDue(iso(now), Number.MAX_SAFE_INTEGER);
  await follow();
  const waiting = await unfinished();
  for (const entry of all()) {
    entry.answer = entry.write = '200';
    const stored = google.get(entry.eventId);
    // Written, or left to the sync, which asks about any change to the event of
    // a completed booking but its deletion (F-W12-03): from here on staff are
    // owed what they decide next, and not that one.
    if (
      before.get(entry.eventId) !== stored ||
      (entry.status === 'completed' &&
        stored?.event.status === 'confirmed' &&
        !waiting.has(entry.appointmentId))
    )
      entry.owed = false;
  }
  return unread
    .filter(({ typedId, ownId }) =>
      [typedId, ownId].some(
        (id) => were.has(id!) && were.get(id!) !== google.get(id!)
      )
    )
    .map(({ story }) => `${story.join(' → ')}: nobody had decided that`);
}

/** The bookings with a job that waits, or that an operator has to look at. */
const unfinished = async () =>
  new Set(
    (await documents(OUTBOX_COLLECTION))
      .filter((job) => job.data()['status'] !== 'completed')
      .map((job) => String(job.data()['appointmentId']))
  );

/** An operator puts back in the queue what the outbox gave up. */
async function requeue(chance: () => boolean = () => true): Promise<void> {
  for (const job of await documents(OUTBOX_COLLECTION))
    if (job.data()['status'] === 'dead_letter' && chance())
      await job.ref.update({ status: 'pending', attempts: 0 });
}

/** Whether the event says what the clinic keeps. */
const shows = (entry: Booking): boolean => {
  const event = google.get(entry.eventId)?.event as
    Parameters<typeof isSelfProjectedCalendarEcho>[0]['event'] | undefined;
  const startsAt = iso(entry.startsAt);
  return (
    event !== undefined &&
    (isSelfProjectedCalendarEcho({
      event,
      appointmentId: entry.appointmentId,
      appointmentStatus: entry.status,
      startsAt
    }) ||
      // One that was never written has nothing of ours but the time.
      (entry.eventId === entry.typedId &&
        event.status !== 'cancelled' &&
        event.start?.dateTime === startsAt))
  );
};

interface Checked {
  readonly wrong: string[];
  /** Every card staff can decide, by its id. */
  readonly open: ReadonlyMap<string, Booking>;
}

/** Whether every booking is as staff left it, or somebody still has it. */
async function check(at: string, wrong: string[] = []): Promise<Checked> {
  const mirrors = new Map(
    (await documents('calendar_pilot_mirrors')).map((mirror) => [
      mirror.id,
      mirror.data()
    ])
  );
  const cards = Map.groupBy(
    (await documents('calendar_pilot_candidates')).filter((card) =>
      ['pending', 'conflict', 'unmatched'].includes(
        String(card.data()['status'])
      )
    ),
    (card) => String(card.data()['appointmentId'])
  );
  const waiting = await unfinished();
  const open = new Map<string, Booking>();
  for (const entry of all()) {
    const { appointmentId, eventId, status } = entry;
    const say = (what: string) =>
      wrong.push(`${entry.story.join(' → ')} | ${at}: ${what}`);
    const stored = google.get(eventId);
    const asked = cards.get(appointmentId) ?? [];
    const about = asked.map((card) =>
      String(mirrors.get(String(card.data()['mirrorId']))?.['externalEventId'])
    );
    // One about a typed event stays when the clinic makes the worker give the
    // event up, and staff can still decide it.
    if (new Set(about).size < about.length) say(`${about.length} open cards`);
    for (const [index, card] of asked.entries()) {
      open.set(card.id, entry);
      const { expectedEtag, mirrorId, kind } = card.data();
      if (
        mirrors.get(String(mirrorId))?.['etag'] !== expectedEtag ||
        kind === 'unmatched'
      )
        say('an open card nobody can decide');
      if (about[index] === eventId && entry.refused === stored?.event['etag'])
        say('asked again');
    }
    if (asked.length > 0) {
      entry.owed = false;
      continue;
    }
    // Nobody is asked about the event of a booking that is over, except when
    // that of a completed one was changed and is still there.
    const over =
      !entry.owed &&
      (status === 'cancelled' ||
        (status === 'completed' && stored?.event.status === 'cancelled'));
    if (
      !shows(entry) &&
      !over &&
      !waiting.has(appointmentId) &&
      (stored === undefined || stored.revision <= listedUpTo)
    )
      say(`${stored?.event.status ?? 'missing'}, and nobody has it`);
  }
  return { wrong, open };
}

/**
 * Staff decide every open card. An accepted deletion cancels the booking, and
 * a time from Google is always refused.
 */
async function decide(
  { open, wrong }: Checked,
  decisionOf: (entry: Booking) => 'accept' | 'reject'
): Promise<void> {
  const service = new ClinicCalendarReviewApplicationService(
    new FirestoreClinicCalendarCandidateStore(
      db,
      new FirestoreBookingRepository(db)
    ),
    () => iso(now),
    () => undefined
  );
  const decideOne = async (candidateId: string, entry: Booking) => {
    const card = db.collection('calendar_pilot_candidates').doc(candidateId);
    const asked = (await card.get()).data()!;
    const action =
      asked['kind'] === 'cancel_appointment' ? decisionOf(entry) : 'reject';
    const decided = await service
      .tryReview({
        candidateId,
        action,
        command: {
          idempotencyKey: `decide_${candidateId}`,
          expectedVersion: asked['expectedVersion'] as number
        },
        authentication: { actorId: 'manager_001', actorRole: 'manager' }
      })
      .then((response) => response?.candidate?.status, String);
    entry.story.push(`${action}: ${decided}`);
    const booking = await db
      .collection(COLLECTIONS.appointments)
      .doc(entry.appointmentId)
      .get();
    if (action === 'reject') {
      entry.owed = true;
      const about = await db
        .collection('calendar_pilot_mirrors')
        .doc(String(asked['mirrorId']))
        .get();
      if (about.data()?.['externalEventId'] === entry.eventId)
        entry.refused = asked['expectedEtag'];
      if (decided === 'rejected') return;
    } else if (decided === 'accepted') {
      entry.status = 'cancelled';
      if (booking.data()!['status'] === 'cancelled') return;
    } else if (
      // About a booking the clinic has changed since, which has a job.
      decided === 'superseded' &&
      (asked['appointmentStartsAtAtDetection'] !== iso(entry.startsAt) ||
        asked['appointmentStatusAtDetection'] !== entry.status)
    )
      return;
    wrong.push(
      `${entry.story.join(' → ')}: ${String(booking.data()!['status'])}`
    );
  };
  // One card of a booking after the other.
  await Promise.all(
    all().map(async (entry) => {
      for (const [candidateId, about] of open)
        if (about === entry) await decideOne(candidateId, entry);
    })
  );
}

/**
 * The end of a story: an operator puts back what was given up, staff keep the
 * booking whatever is still open, and nothing is left to do.
 */
async function settle(wrong: string[]): Promise<void> {
  for (const at of ['read once more', 'in the end']) {
    await requeue();
    wrong.push(...(await deliver()));
    await sync(() => 'version');
    await decide(await check(at, wrong), () => 'reject');
  }
  for (const { story } of (await check('at rest', wrong)).open.values())
    wrong.push(`${story.join(' → ')}: still open`);
}

/** Bookings whose events were read once and are deleted now. */
async function book(
  count: number,
  originOf: (index: number) => Origin = () => 'our own'
): Promise<void> {
  const writer = db.bulkWriter();
  for (let index = 0; index < count; index += 1) {
    const appointmentId = `appointment_${String(index).padStart(5, '0')}`;
    const patientId = `patient_${appointmentId}`;
    const slotId = `slot_${appointmentId}`;
    const ownId = calendarEventIdForAppointment(appointmentId);
    const origin = originOf(index);
    const typedId = origin === 'our own' ? undefined : `typed${index}`;
    const entry: Booking = {
      appointmentId,
      ownId,
      ...(typedId === undefined ? {} : { typedId }),
      eventId: typedId ?? ownId,
      index,
      startsAt: STARTS_AT,
      status: 'confirmed',
      answer: '200',
      write: '200',
      owed: false,
      story: [origin]
    };
    bookings.set(ownId, entry);
    if (typedId !== undefined) {
      bookings.set(typedId, entry);
      save(typedId, {
        status: 'confirmed',
        summary: 'synthetic',
        start: { dateTime: iso(STARTS_AT) },
        end: { dateTime: iso(STARTS_AT + 30 * MINUTE) }
      });
      const link = {
        appointmentId,
        candidateId: `typed_${appointmentId}`,
        sourceId: SOURCE,
        externalEventId: typedId
      };
      void writer.set(
        db.collection(CALENDAR_TAKEOVERS_COLLECTION).doc(appointmentId),
        {
          ...link,
          etagAtLink: google.get(typedId)!.event['etag'],
          state: 'pending',
          linkedBy: 'manager_001',
          linkedAt: iso(FIRST_SYNC),
          updatedAt: iso(FIRST_SYNC)
        }
      );
      void writer.set(
        db
          .collection('calendar_event_takeover_events')
          .doc(takeoverClaimId(SOURCE, typedId)),
        { ...link, claimedAt: iso(FIRST_SYNC) }
      );
    }
    void writer.set(
      db.collection(COLLECTIONS.appointments).doc(appointmentId),
      {
        slotId,
        startsAt: iso(STARTS_AT),
        patientId,
        bookingKind: 'initial',
        status: 'confirmed'
      }
    );
    void writer.set(db.collection(COLLECTIONS.slots).doc(slotId), {
      kind: 'initial',
      startsAt: iso(STARTS_AT),
      reservationId: appointmentId
    });
    void writer.set(
      db.collection(COLLECTIONS.patientBookingGuards).doc(patientId),
      {
        activeAppointmentId: appointmentId,
        status: 'confirmed',
        updatedAt: iso(FIRST_SYNC)
      }
    );
  }
  await writer.close();
  for (const entry of all())
    if (originOf(entry.index) !== 'typed, never written') await project(entry);
  await syncOnce();
  for (const { eventId } of all())
    save(eventId, { ...google.get(eventId)!.event, status: 'cancelled' });
}

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    ...PILOT_COLLECTIONS
  ])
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
  google = new Map();
  bookings = new Map();
  revision = 0;
  listedUpTo = 0;
  syncs = 0;
  now = FIRST_SYNC;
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

/** One of each: every combination of the choices. */
function storiesOf<Parts extends Record<string, readonly unknown[]>>(
  parts: Parts
) {
  return Object.entries(parts).reduce<readonly object[]>(
    (stories, [part, choices]) =>
      stories.flatMap((story) =>
        choices.map((choice) => ({ ...story, [part]: choice }))
      ),
    [{}]
  ) as readonly { [Part in keyof Parts]: Parts[Part][number] }[];
}

const STORY = {
  first: READINGS,
  before: Object.keys(DELETIONS) as Change[],
  reading: READINGS,
  decision: ['accept', 'reject'],
  after: Object.keys(DELETIONS) as Change[],
  /** Whether that happens before staff decide. */
  meanwhile: [true, false],
  /** What the outbox gets when it reads the deleted event. */
  sent: ['200', '404', 'no version'],
  last: READINGS
} as const;
const STORIES = storiesOf(STORY);
/**
 * `CALENDAR_DELETIONS=all`, with `--testTimeout 600000`, plays everything here,
 * which takes some hours.
 */
const EVERYTHING = process.env['CALENDAR_DELETIONS'] === 'all';
/**
 * Otherwise this is every story in which nothing more happens, once for each way
 * the outbox can read the event, and an even spread of the others. The step has
 * no divisor in common with their number, so that every choice meets every other
 * one.
 */
const quiet = STORIES.filter(
  ({ after, meanwhile, sent, last }) =>
    after === 'nothing' && meanwhile && sent !== '404' && last === 'none'
);
const busy = STORIES.filter(({ after }) => after !== 'nothing');
const STEP = 1261;
const spread = <Story>(stories: readonly Story[], count: number, step = STEP) =>
  Array.from(
    { length: count },
    (_, index) => stories[(index * step) % stories.length]!
  );
const every = <Story>(stories: readonly Story[], parts: number, at: number) =>
  stories.filter((_, index) => index % parts === at);
/** Whose events they are: our own, or both kinds of typed ones in turn. */
const OURS = () => ORIGINS[0];
const TYPED = (index: number) => ORIGINS[1 + (index % 2)]!;
const RUNS = [OURS, TYPED].flatMap((originOf) =>
  [
    { daily: false, late: false },
    { daily: true, late: false },
    { daily: false, late: true },
    { daily: true, late: true }
  ].flatMap((times, run) => {
    const events = originOf === OURS ? 'our own' : 'typed';
    const sample =
      originOf === OURS
        ? [...quiet, ...spread(busy, 160)]
        : spread(busy, 64).reverse();
    return EVERYTHING
      ? Array.from({ length: 24 }, (_, at) => ({
          ...times,
          events,
          originOf,
          stories: every(STORIES, 24, at)
        }))
      : [{ ...times, events, originOf, stories: every(sample, 4, run) }];
  })
);

describe('a booking whose event was deleted', () => {
  it.each(RUNS)(
    'is as staff decided, or somebody has it: $events events, daily read $daily, late outbox $late',
    async ({ daily, late, stories, originOf }) => {
      const run = (daily ? 1 : 0) + (late ? 2 : 0);
      const of = (entry: Booking) => stories[entry.index]!;
      const wrong: string[] = [];
      await book(stories.length, originOf);
      await sync((entry) => of(entry).first);
      await check('asked first', wrong);

      for (const entry of all()) await change(entry, of(entry).before);
      // The daily read lists everything once more, whatever changed.
      if (daily) now += DAY;
      wrong.push(
        ...(await sync((entry) => of(entry).reading, ANSWERS.failure[run]))
      );
      const asked = await check('asked', wrong);

      const changeAll = async (meanwhile: boolean) => {
        for (const entry of all())
          if (of(entry).meanwhile === meanwhile)
            await change(entry, of(entry).after);
      };
      await changeAll(true);
      await decide(asked, (entry) => of(entry).decision);
      await changeAll(false);
      await check('decided', wrong);
      if (!late) {
        wrong.push(...(await deliver((entry) => of(entry).sent)));
        await check('sent', wrong);
      }
      if (daily) now += DAY;
      wrong.push(
        ...(await sync((entry) => of(entry).last, ANSWERS.failure[3 - run]))
      );
      await check('read again', wrong);
      wrong.push(...(await deliver((entry) => of(entry).sent)));
      await settle(wrong);
      expect(wrong).toEqual([]);
    }
  );

  /** What staff refused does not reach Google at the first attempt. */
  const RETRIES = storiesOf({
    origin: ORIGINS,
    asked: ['nothing', 'moved in Google', 'made all-day'] as const,
    /** What reading the event gets at that attempt, and writing it. */
    read: ['200', '400', '403', '404', 'no version'] as const,
    written: WRITES,
    since: [
      'nothing',
      'put back',
      'put back and deleted',
      'moved in Google',
      'made all-day'
    ] as const
  });
  const RETRY_RUNS = [false, true].flatMap((synced) =>
    EVERYTHING
      ? Array.from({ length: 6 }, (_, at) => ({
          synced,
          stories: every(RETRIES, 6, at)
        }))
      : [{ synced, stories: every(spread(RETRIES, 96, 13), 2, synced ? 1 : 0) }]
  );

  it.each(RETRY_RUNS)(
    'is so when the first attempt fails: read before the next one $synced',
    async ({ synced, stories }) => {
      const of = (entry: Booking) => stories[entry.index]!;
      const wrong: string[] = [];
      await book(stories.length, (index) => stories[index]!.origin);
      for (const entry of all()) await change(entry, of(entry).asked);
      await sync(() => 'version');
      await decide(await check('asked', wrong), () => 'reject');
      wrong.push(
        ...(await deliver(
          (entry) => of(entry).read,
          (entry) => of(entry).written
        ))
      );
      await check('sent', wrong);
      for (const entry of all()) await change(entry, of(entry).since);
      if (synced) await sync(() => 'version');
      await check('changed since', wrong);
      wrong.push(...(await deliver()));
      await settle(wrong);
      expect(wrong).toEqual([]);
    }
  );

  /** The same numbers between 0 and 1 for the same seed, by mulberry32. */
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  /**
   * Two that were lost before: 3 when staff agree, 16 when they refuse. The
   * same two with typed events, more that happens to them, and failed attempts.
   */
  const WALKS = [OURS, TYPED].flatMap((originOf) =>
    (EVERYTHING ? Array.from({ length: 40 }, (_, at) => at) : [3, 16]).map(
      (seed) => ({
        seed,
        events: originOf === OURS ? 'our own' : 'typed',
        originOf
      })
    )
  );

  it.each(WALKS)(
    'is so after many rounds in any order: $events events, seed $seed',
    async ({ seed, originOf }) => {
      const next = numbers(seed);
      const happens = (chance: number) => next() < chance;
      const pick = <Choice>(some: readonly Choice[]) =>
        some[Math.floor(next() * some.length)]!;
      const more = originOf === TYPED;
      const changes = more
        ? (Object.keys(CHANGES) as Change[])
        : (Object.keys(DELETIONS) as Change[]);
      const changeSome = async (chance: number) => {
        for (const entry of all())
          if (happens(chance)) await change(entry, pick(changes));
      };
      const [size, rounds] = EVERYTHING ? [100, 7] : more ? [20, 4] : [30, 5];
      const wrong: string[] = [];
      await book(size, originOf);
      for (let round = 1; round <= rounds && wrong.length === 0; round += 1) {
        if (round > 1) await changeSome(0.6);
        if (happens(0.3)) now += DAY;
        const readings = all().map(() => pick(READINGS));
        wrong.push(
          ...(await sync(
            (entry) => readings[entry.index]!,
            happens(0.3) ? pick(ANSWERS.failure) : undefined
          ))
        );
        const { open } = await check(`round ${round}`, wrong);
        await changeSome(0.2);
        const decisions = all().map(() => pick(['accept', 'reject', 'reject']));
        await decide(
          { open: new Map([...open].filter(() => happens(0.6))), wrong },
          (entry) => decisions[entry.index] as 'accept' | 'reject'
        );
        await changeSome(0.2);
        // A job is given up, and an operator puts it back later.
        for (const job of await documents(OUTBOX_COLLECTION)) {
          const status: unknown = job.data()['status'];
          if (status === 'pending' && job.id.includes('review') && happens(0.3))
            await job.ref.update({ status: 'dead_letter' });
          else if (status === 'dead_letter' && happens(0.5))
            await job.ref.update({ status: 'pending' });
        }
        await check(`decided in round ${round}`, wrong);
        for (let attempt = 1; attempt <= (more ? 2 : 1); attempt += 1) {
          if (!happens(0.6)) break;
          if (attempt > 1) await changeSome(0.4);
          const sent = all().map(() =>
            pick(['200', ...STORY.sent, ...(more ? ['400', '403'] : [])])
          );
          const written = all().map(() => (more ? pick(WRITES) : '200'));
          wrong.push(
            ...(await deliver(
              (entry) => sent[entry.index]!,
              (entry) => written[entry.index]!
            ))
          );
          await check(`sent in round ${round}`, wrong);
        }
      }
      await settle(wrong);
      expect(wrong.slice(0, 5)).toEqual([]);
    }
  );
});
