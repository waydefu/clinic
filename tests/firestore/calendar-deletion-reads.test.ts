import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarTransparencyForStatus,
  isSelfProjectedCalendarEcho
} from '@beauessence/domain';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { GoogleCalendarEventReader } from '../../apps/worker/src/calendar-sync/google-sync-client.js';
import { CalendarSyncEngine } from '../../apps/worker/src/calendar-sync/sync-engine.js';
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
 * Google still has the change to list.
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
  'calendar_pilot_audit_events'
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
const CHANGES = {
  nothing: {},
  'put back': { back: true },
  'put back and deleted': { back: true, deleted: true },
  'moved by the clinic and deleted': { clinic: 'moves', deleted: true },
  'moved by the clinic, not written': { clinic: 'moves', waits: true },
  'completed and deleted': { clinic: 'completes', deleted: true }
} as const;
type Change = keyof typeof CHANGES;

type GoogleEvent = Record<string, unknown> & { readonly status: string };
interface Booking {
  readonly appointmentId: string;
  readonly eventId: string;
  readonly index: number;
  startsAt: number;
  status: 'confirmed' | 'completed' | 'cancelled';
  /** What reading the event gets while it is deleted. */
  answer: string;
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
const all = () => [...bookings.values()];

function save(eventId: string, event: GoogleEvent): void {
  revision += 1;
  google.set(eventId, {
    event: { ...event, id: eventId, etag: `"r${revision}"` },
    revision
  });
}

/** One request to the calendar, by the sync or by the outbox. */
function request(url: string, method = 'GET', body = '{}') {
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
  if (method === 'GET') {
    if (stored === undefined) return reply(404);
    const { answer } = bookings.get(eventId)!;
    if (stored.status !== 'cancelled' || VERSIONED.includes(answer))
      return reply(200, stored);
    if (answer === 'no version')
      return reply(200, { id: eventId, status: 'cancelled' });
    if ((ANSWERS.failure as readonly string[]).includes(answer))
      failedReads.push(answer);
    return reply(Number(answer));
  }
  if (method === 'POST' && stored !== undefined) return reply(409);
  save(eventId, { ...stored, ...sent, status: 'confirmed' });
  return reply(200, google.get(eventId)!.event);
}

const calendar = () =>
  new GoogleCalendarClient({
    calendarId: 'synthetic-calendar',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: (url, { method, body }) => {
      const { status, text } = request(url, method, body);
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

/** The event of a booking as our worker writes it. */
const project = (entry: Booking) =>
  calendar().project({
    idempotencyKey: entry.eventId,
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
  });

async function change(entry: Booking, what: Change): Promise<void> {
  const { appointmentId, eventId } = entry;
  const { back, clinic, waits, deleted } = CHANGES[what] as {
    readonly back?: boolean;
    readonly clinic?: 'moves' | 'completes';
    readonly waits?: boolean;
    readonly deleted?: boolean;
  };
  const show = (status: string) =>
    save(eventId, { ...google.get(eventId)!.event, status });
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
          idempotencyKey: eventId,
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

/** The outbox sends whatever waits. */
async function deliver(
  answerOf: (entry: Booking) => string = () => '200'
): Promise<void> {
  const before = new Map(google);
  for (const entry of all()) {
    entry.answer = answerOf(entry);
    entry.story.push(`sent, read: ${entry.answer}`);
  }
  await new OutboxProcessor(db, calendar(), undefined, () => 0).processDue(
    iso(now),
    Number.MAX_SAFE_INTEGER
  );
  for (const entry of all())
    if (before.get(entry.eventId) !== google.get(entry.eventId))
      entry.owed = false;
}

const documents = async (collection: string) =>
  (await db.collection(collection).get()).docs;

interface Checked {
  readonly wrong: string[];
  readonly open: ReadonlyMap<Booking, string>;
}

/** Whether every booking is as staff left it, or somebody still has it. */
async function check(at: string, wrong: string[] = []): Promise<Checked> {
  const mirrors = new Map(
    (await documents('calendar_pilot_mirrors')).map((mirror) => [
      mirror.id,
      mirror.data()['etag'] as unknown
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
  const waiting = new Set(
    (await documents(OUTBOX_COLLECTION))
      .filter((job) => job.data()['status'] !== 'completed')
      .map((job) => String(job.data()['appointmentId']))
  );
  const open = new Map<Booking, string>();
  for (const entry of all()) {
    const { appointmentId, eventId, status } = entry;
    const say = (what: string) =>
      wrong.push(`${entry.story.join(' → ')} | ${at}: ${what}`);
    const { event, revision: changedAt } = google.get(eventId)!;
    const [card, ...others] = cards.get(appointmentId) ?? [];
    if (others.length > 0) say(`${others.length + 1} open cards`);
    if (card !== undefined) {
      open.set(entry, card.id);
      entry.owed = false;
      const { expectedEtag, mirrorId, kind } = card.data();
      if (
        mirrors.get(String(mirrorId)) !== expectedEtag ||
        kind === 'unmatched'
      )
        say('an open card nobody can decide');
      if (entry.refused === event['etag']) say('asked again');
      continue;
    }
    const shown = isSelfProjectedCalendarEcho({
      event: event as Parameters<
        typeof isSelfProjectedCalendarEcho
      >[0]['event'],
      appointmentId,
      appointmentStatus: status,
      startsAt: iso(entry.startsAt)
    });
    // Nobody is asked about the event of a booking that is over.
    const over = status !== 'confirmed' && !entry.owed;
    if (
      !shown &&
      !over &&
      !waiting.has(appointmentId) &&
      changedAt <= listedUpTo
    )
      say(`${event.status}, and nobody has it`);
  }
  return { wrong, open };
}

/** Staff decide every open card; an accepted deletion cancels the booking. */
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
  await Promise.all(
    [...open].map(async ([entry, candidateId]) => {
      const action = decisionOf(entry);
      const card = db.collection('calendar_pilot_candidates').doc(candidateId);
      const asked = (await card.get()).data()!;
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
    })
  );
}

/** Bookings whose events were read once and are deleted now. */
async function book(count: number): Promise<void> {
  const writer = db.bulkWriter();
  for (let index = 0; index < count; index += 1) {
    const appointmentId = `appointment_${String(index).padStart(5, '0')}`;
    const patientId = `patient_${appointmentId}`;
    const slotId = `slot_${appointmentId}`;
    const entry: Booking = {
      appointmentId,
      eventId: calendarEventIdForAppointment(appointmentId),
      index,
      startsAt: STARTS_AT,
      status: 'confirmed',
      answer: '200',
      owed: false,
      story: []
    };
    bookings.set(entry.eventId, entry);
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
  for (const entry of all()) await project(entry);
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

/** Every story is one of each. */
const STORY = {
  first: READINGS,
  before: Object.keys(CHANGES) as Change[],
  reading: READINGS,
  decision: ['accept', 'reject'],
  after: Object.keys(CHANGES) as Change[],
  /** Whether that happens before staff decide. */
  meanwhile: [true, false],
  /** What the outbox gets when it reads the deleted event. */
  sent: ['200', '404', 'no version'],
  last: READINGS
} as const;
type Story = { [Part in keyof typeof STORY]: (typeof STORY)[Part][number] };
const STORIES = Object.entries(STORY).reduce<readonly object[]>(
  (stories, [part, choices]) =>
    stories.flatMap((story) =>
      choices.map((choice: unknown) => ({ ...story, [part]: choice }))
    ),
  [{}]
) as readonly Story[];
/**
 * `CALENDAR_DELETIONS=all`, with `--testTimeout 600000`, plays everything here,
 * which takes more than an hour.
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
const SAMPLE = [
  ...quiet,
  ...Array.from(
    { length: 160 },
    (_, index) => busy[(index * STEP) % busy.length]!
  )
];
const RUNS = [
  { daily: false, late: false },
  { daily: true, late: false },
  { daily: false, late: true },
  { daily: true, late: true }
].flatMap((times, run) => {
  const part = (stories: readonly Story[], parts: number, at: number) =>
    stories.filter((_, index) => index % parts === at);
  return EVERYTHING
    ? Array.from({ length: 24 }, (_, at) => ({
        ...times,
        stories: part(STORIES, 24, at)
      }))
    : [{ ...times, stories: part(SAMPLE, 4, run) }];
});

describe('a booking whose event was deleted', () => {
  it.each(RUNS)(
    'is as staff decided, or somebody has it: daily read $daily, late outbox $late',
    async ({ daily, late, stories }) => {
      const run = (daily ? 1 : 0) + (late ? 2 : 0);
      const of = (entry: Booking) => stories[entry.index]!;
      const wrong: string[] = [];
      await book(stories.length);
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
        await deliver((entry) => of(entry).sent);
        await check('sent', wrong);
      }
      if (daily) now += DAY;
      wrong.push(
        ...(await sync((entry) => of(entry).last, ANSWERS.failure[3 - run]))
      );
      await check('read again', wrong);
      await deliver((entry) => of(entry).sent);
      await sync(() => 'version');

      // Whatever is still open, staff keep the booking.
      await decide(await check('sent and read', wrong), () => 'reject');
      await deliver();
      await sync(() => 'version');
      const { open } = await check('in the end', wrong);
      for (const { story } of open.keys())
        wrong.push(`${story.join(' → ')}: still open`);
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
  /** Two that were lost before: 3 when staff agree, 16 when they refuse. */
  const seeds = EVERYTHING
    ? Array.from({ length: 40 }, (_, at) => at)
    : [3, 16];
  const [size, rounds] = EVERYTHING ? [100, 7] : [30, 5];

  it.each(seeds)(
    'is so after many rounds in any order: seed %i',
    async (seed) => {
      const next = numbers(seed);
      const happens = (chance: number) => next() < chance;
      const pick = <Choice>(some: readonly Choice[]) =>
        some[Math.floor(next() * some.length)]!;
      const changeSome = async (chance: number) => {
        for (const entry of all())
          if (happens(chance)) await change(entry, pick(STORY.after));
      };
      const wrong: string[] = [];
      await book(size);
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
        if (happens(0.6)) {
          const sent = all().map(() => pick(['200', ...STORY.sent]));
          await deliver((entry) => sent[entry.index]!);
          await check(`sent in round ${round}`, wrong);
        }
      }
      for (const job of await documents(OUTBOX_COLLECTION))
        if (job.data()['status'] === 'dead_letter')
          await job.ref.update({ status: 'pending' });
      await deliver();
      await sync(() => 'version');
      await decide(await check('sent and read', wrong), () => 'reject');
      await deliver();
      await sync(() => 'version');
      const { open } = await check('in the end', wrong);
      for (const { story } of open.keys())
        wrong.push(`${story.join(' → ')}: still open`);
      expect(wrong.slice(0, 5)).toEqual([]);
    }
  );
});
