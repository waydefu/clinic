import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import {
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp
} from '@beauessence/domain';
import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { FirestoreCalendarDeliveryRepository } from '../../apps/api/src/firestore/calendar-delivery.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { inspectCalendarPilotHealth } from '../../apps/worker/src/calendar-sync/calendar-pilot-health.js';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import { GoogleCalendarEventReader } from '../../apps/worker/src/calendar-sync/google-sync-client.js';
import {
  CalendarSyncEngine,
  MAX_CALENDAR_SYNC_MUTATIONS
} from '../../apps/worker/src/calendar-sync/sync-engine.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import {
  OUTBOX_COLLECTION,
  OutboxProcessor
} from '../../apps/worker/src/outbox-processor.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { syntheticOpenMaintenanceControl } from '../helpers/synthetic-maintenance.js';

vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('synthetic-token')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * Google forgets a sync token, and a full read lists 30 days back and 60 on.
 * What was changed since the last sync and is not on those days now is in no
 * list, and nobody asked about it. This Google lists what Google documents.
 */
const SOURCE = C1_SYNTHETIC_CALENDAR_SOURCE_ID;
const APPOINTMENT = 'appointment_001';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BOOKED = '2030-01-02T04:00:00.000Z';
const REFUSED = '2030-01-02T05:00:00.000Z';
/** 83 days on, and 49 days back. */
const FAR = '2030-03-13T05:00:00.000Z';
const LONG_AGO = '2029-11-01T05:00:00.000Z';
const NOT_SENT = 'Not sent: staff have a newer Google change to decide.';
const NOT_READ = 'Calendar change is not read yet.';

interface GoogleEvent {
  readonly id: string;
  /** Google does not promise one for the days of a series that are gone. */
  readonly etag?: string;
  readonly status: string;
  readonly start?: { readonly dateTime: string };
  readonly [field: string]: unknown;
}

let app: App;
let db: Firestore;
let now: number;
let revision: number;
let google: Map<
  string,
  {
    readonly event: GoogleEvent;
    readonly revision: number;
    /** Its days as a list showed them, once it is a series no more. */
    readonly formerDays?: readonly GoogleEvent[];
  }
>;
/**
 * Whether a list says that the days of a series are gone once it is one event
 * again. Google does not say, so both.
 */
let tellsFormerDays: boolean;
let oldestToken: number;
/**
 * Whether a token only ever lists the days its full read asked for. Google does
 * not say, so both.
 */
let tokenKeepsDays: boolean;
let fullReadDays: { readonly from: string; readonly to: string };
/** How many events a page lists, and those of the list that is being read. */
let pageSize: number;
let items: readonly GoogleEvent[];
/** What reading one event answers next, by its id; the last one stays. */
let answers: Map<string, number[]>;
/** What the whole calendar answers from this many requests of a sync on. */
let calendarLost: { readonly after: number; readonly status: number };
let requests: { readonly id?: string; readonly token?: string }[];

const iso = (at: number) => new Date(at).toISOString();
const at = (time: string) => ({
  start: { dateTime: time },
  end: { dateTime: iso(Date.parse(time) + 30 * MINUTE) }
});
const eventIdOf = calendarEventIdForAppointment;

/** A list shows a series by its days only. */
const daysOf = ({ recurrence, ...event }: GoogleEvent): GoogleEvent[] =>
  recurrence === undefined
    ? []
    : [0, 7].map((days) => ({
        ...event,
        ...at(iso(Date.parse(event.start!.dateTime) + days * DAY)),
        id: `${event.id}_${days}`,
        recurringEventId: event.id
      }));

function save(id: string, event: object): void {
  revision += 1;
  const before = google.get(id);
  const days = before === undefined ? [] : daysOf(before.event);
  google.set(id, {
    event: { status: 'confirmed', ...event, id, etag: `"r${revision}"` },
    revision,
    formerDays: days.length > 0 ? days : (before?.formerDays ?? [])
  });
}
const listed = ({
  event,
  formerDays = []
}: {
  readonly event: GoogleEvent;
  readonly formerDays?: readonly GoogleEvent[];
}): readonly GoogleEvent[] =>
  event['recurrence'] !== undefined
    ? daysOf(event)
    : [
        event,
        ...(tellsFormerDays ? formerDays : []).map(
          ({ id, recurringEventId }) => ({
            id,
            recurringEventId,
            status: 'cancelled'
          })
        )
      ];
const change = (value: object, id = eventIdOf(APPOINTMENT)): void =>
  save(id, { ...google.get(id)!.event, ...value });
/** Repeated every week, and moved by an hour unless told otherwise. */
const makeSeries = (time = REFUSED): void =>
  change({ ...at(time), recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2'] });
const forgetToken = (): void => {
  oldestToken = revision += 1;
};

/** One request to the calendar, by the sync or by the outbox. */
function request(url: string, method = 'GET', body = '{}') {
  const { pathname, searchParams } = new URL(url);
  const named = pathname.split('/events/')[1];
  const reply = (status: number, answer: unknown = {}) => ({
    status,
    text: JSON.stringify(answer)
  });
  const token = searchParams.get('syncToken');
  if (method === 'GET')
    requests.push({
      ...(named === undefined ? {} : { id: named }),
      ...(token === null ? {} : { token })
    });
  if (method === 'GET' && requests.length > calendarLost.after)
    return reply(calendarLost.status, {
      error: { errors: [{ reason: 'notFound' }] }
    });
  if (method === 'GET' && named === undefined) {
    if (token !== null && Number(token) < oldestToken) return reply(410);
    if (token === null)
      fullReadDays = {
        from: searchParams.get('timeMin')!,
        to: searchParams.get('timeMax')!
      };
    const isAskedFor = ({ start }: GoogleEvent) =>
      (token !== null && !tokenKeepsDays) ||
      start === undefined ||
      (start.dateTime < fullReadDays.to && start.dateTime >= fullReadDays.from);
    // A later page shows the calendar as it was for the first, and a change
    // since then is left to the token.
    const [asOf, from] = (
      searchParams.get('pageToken') ?? `${revision}:0`
    ).split(':') as [string, string];
    if (from === '0')
      items = [...google.values()]
        .filter((stored) => stored.revision > Number(token ?? 0))
        .flatMap(listed)
        .filter(isAskedFor);
    const to = Number(from) + pageSize;
    return reply(200, {
      items: items.slice(Number(from), to),
      ...(to < items.length
        ? { nextPageToken: `${asOf}:${to}` }
        : { nextSyncToken: asOf })
    });
  }
  const sent = JSON.parse(body) as { readonly id: string };
  const id = named ?? sent.id;
  const stored = google.get(id)?.event;
  if (method === 'GET') {
    const queue = answers.get(id) ?? [];
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next === 200.5) return reply(200, { id });
    if (next !== undefined && next !== 200) return reply(next);
    return stored === undefined ? reply(404) : reply(200, stored);
  }
  if (method === 'POST' && stored !== undefined) return reply(409);
  // A patch leaves what it does not name, and null takes a field away.
  const merged = (value: unknown, given: unknown): unknown =>
    typeof given !== 'object' || given === null || Array.isArray(given)
      ? given
      : Object.fromEntries(
          Object.entries({
            ...(value as object | undefined),
            ...Object.fromEntries(
              Object.entries(given).map(([key, one]) => [
                key,
                merged(
                  (value as Record<string, unknown> | undefined)?.[key],
                  one
                )
              ])
            )
          }).filter(([, one]) => one !== null)
        );
  save(id, merged(stored, sent) as object);
  return reply(200, google.get(id)!.event);
}

async function deliver(later = HOUR): Promise<void> {
  now += later;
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
    undefined,
    () => 0,
    undefined,
    undefined,
    undefined,
    { calendarId: 'synthetic-calendar', port }
  ).processDue(iso(now));
}
/** What else happens during a full read, each at the first such moment. */
const MOMENTS = [
  'after the first page',
  'after the last page',
  'after the events to read alone are chosen',
  'after they are read',
  'before that is saved'
] as const;
type Moment = (typeof MOMENTS)[number] | 'after the changes are listed';
let meanwhile: Map<Moment, () => Promise<void>>;
async function reach(moment: Moment): Promise<void> {
  const happens = meanwhile.get(moment);
  meanwhile.delete(moment);
  await happens?.();
}

/** What the ids of the mirrors and the cards are made with. */
let pseudonymKey: string;

async function sync(later = 5 * MINUTE) {
  now += later;
  requests = [];
  const reader = new GoogleCalendarEventReader(
    'synthetic-calendar',
    () => Promise.resolve('synthetic-token'),
    (url) => {
      const { status, text } = request(url as string);
      return Promise.resolve(new Response(text, { status }));
    }
  );
  const repository = new FirestoreCalendarSyncRepository(db, pseudonymKey);
  if (meanwhile.size > 0) {
    let chosen: readonly string[] = [];
    const listEvents = reader.listEvents.bind(reader);
    reader.listEvents = async (asked) => {
      const page = await listEvents(asked);
      await reach(
        asked.syncToken !== undefined
          ? 'after the changes are listed'
          : page.nextPageToken === undefined
            ? 'after the last page'
            : 'after the first page'
      );
      return page;
    };
    const readEvent = reader.readEvent.bind(reader);
    reader.readEvent = async (id) => {
      const event = await readEvent(id);
      if (id === chosen.at(-1)) await reach('after they are read');
      return event;
    };
    const findUnlistedEvents = repository.findUnlistedEvents.bind(repository);
    repository.findUnlistedEvents = async (asked) => {
      chosen = await findUnlistedEvents(asked);
      await reach('after the events to read alone are chosen');
      return chosen;
    };
    const commitSync = repository.commitSync.bind(repository);
    repository.commitSync = async (commit) => {
      if (commit.fullSync && commit.completedAt !== undefined)
        await reach('before that is saved');
      return commitSync(commit);
    };
  }
  return new CalendarSyncEngine(reader, repository).run(iso(now));
}
/** The worker as it runs, its lease and its health included. */
const runtime = () =>
  new CalendarPilotRuntime(
    db,
    {
      CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
      CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: 'worker@synthetic.invalid',
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar'
    },
    () => iso(now),
    syntheticOpenMaintenanceControl()
  );
/** The events the last sync read one by one. */
const readAlone = () =>
  requests.flatMap(({ id }) => (id === undefined ? [] : [id]));
/** How often the last sync read the whole window, page by page counted once. */
const fullReads = () =>
  requests.filter(({ id, token }) => id === undefined && token === undefined)
    .length;

const cards = () => db.collection('calendar_pilot_candidates');
const openCards = async () =>
  (await cards().where('status', 'in', ['pending', 'conflict']).get()).docs.map(
    (card) => card.data()
  );
const review = (card: Record<string, unknown>, action: 'accept' | 'reject') =>
  new ClinicCalendarReviewApplicationService(
    new FirestoreClinicCalendarCandidateStore(
      db,
      new FirestoreBookingRepository(db)
    ),
    () => iso(now),
    () => undefined
  ).tryReview({
    candidateId: String(card['candidateId']),
    action,
    command: {
      idempotencyKey: `${action}_${String(card['candidateId'])}`,
      expectedVersion: Number(card['expectedVersion'])
    },
    authentication: { actorId: 'manager_001', actorRole: 'manager' }
  });
/** The card about the booking; the days of a series have cards of their own. */
const bookingCards = async () =>
  (await openCards()).filter(
    ({ appointmentId }) => appointmentId === APPOINTMENT
  );
async function refuse() {
  const [card] = await bookingCards();
  await expect(review(card!, 'reject')).resolves.toMatchObject({
    candidate: { status: 'rejected' }
  });
  return db
    .collection(OUTBOX_COLLECTION)
    .doc(`outbox_calendar_review_${String(card!['candidateId'])}`);
}
/** What a move needs: opening hours, the slot it leaves and the one it takes. */
async function canMove(slotId: string, to: string): Promise<void> {
  await db
    .collection(COLLECTIONS.schedules)
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: iso(now),
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '12:00', endLocalTime: '20:00' }]
          }
        ],
        dateExceptions: [],
        blockedTimes: { initial: [], follow_up: [] }
      }
    });
  const slots = db.collection(COLLECTIONS.slots);
  await slots.doc('slot_free').set({ kind: 'initial', startsAt: to });
  await slots
    .doc(slotId)
    .set({ kind: 'initial', startsAt: BOOKED, reservationId: APPOINTMENT });
  await db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc('patient_001')
    .set({
      activeAppointmentId: APPOINTMENT,
      status: 'confirmed',
      updatedAt: iso(now)
    });
}
const source = () => db.collection('calendar_pilot_sources').doc(SOURCE);
const booking = (id = APPOINTMENT) =>
  db.collection(COLLECTIONS.appointments).doc(id);
const read = async (job: {
  get(): Promise<FirebaseFirestore.DocumentSnapshot>;
}) => (await job.get()).data();
const starts = (id = eventIdOf(APPOINTMENT)) =>
  google.get(id)?.event.start?.dateTime;
const notDelivered = async () =>
  (await new FirestoreCalendarDeliveryRepository(db).list()).items.map(
    ({ appointmentId }) => appointmentId
  );

/** A booking of the clinic, and the job that writes its event. */
async function book(id: string, startsAt: string): Promise<void> {
  await booking(id).set({
    slotId: `slot_${id}`,
    startsAt,
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed'
  });
  await db
    .collection(OUTBOX_COLLECTION)
    .doc(`outbox_${id}`)
    .set({
      appointmentId: id,
      correlationId: `corr_${id}`,
      causationId: `audit_${id}_confirmed`,
      idempotencyKey: eventIdOf(id),
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      createdAt: iso(now),
      nextAttemptAt: iso(now)
    });
}
/** Written to Google and listed by a sync, as every change since the first. */
async function bookAndSync(startsAt = BOOKED): Promise<void> {
  await sync();
  await book(APPOINTMENT, startsAt);
  await deliver();
  await sync();
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-unlisted-read-${Date.now()}`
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
const start = async () => {
  google = new Map();
  revision = 0;
  oldestToken = 0;
  tokenKeepsDays = false;
  tellsFormerDays = true;
  pageSize = Number.POSITIVE_INFINITY;
  meanwhile = new Map();
  answers = new Map();
  calendarLost = { after: Number.POSITIVE_INFINITY, status: 404 };
  requests = [];
  now = Date.parse('2029-12-20T08:00:00.000Z');
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: SOURCE,
    version: 1,
    expiresAt: '2031-01-01T00:00:00Z',
    health: 'healthy',
    inboundEnabled: true,
    outboundEnabled: true
  });
  await source().set({ displayName: 'synthetic source' });
};
beforeEach(async () => {
  pseudonymKey = 'p'.repeat(32);
  await wipe();
  await start();
});

describe('an event changed while the sync token was lost, on no day that is listed', () => {
  it.each([
    ['60 days on', FAR],
    ['30 days back', LONG_AGO]
  ])('is asked about when it was moved more than %s', async (_, time) => {
    await bookAndSync();
    change(at(time));
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      {
        kind: 'update_appointment',
        appointmentId: APPOINTMENT,
        startsAt: time
      }
    ]);
  });

  it('is asked about when Google knows it no more', async () => {
    await bookAndSync();
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', appointmentId: APPOINTMENT }
    ]);
  });

  it('is asked about when it was made a series, which a list shows by its days', async () => {
    await bookAndSync();
    makeSeries();
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: REFUSED }
    ]);
  });

  it('is asked about when no sync had ever read it', async () => {
    await sync();
    await book(APPOINTMENT, BOOKED);
    await deliver();
    change(at(FAR));
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: FAR }
    ]);
  });

  it.each([
    ['moved', () => change(at(FAR), 'handmade01'), 'update_appointment'],
    ['gone', () => google.delete('handmade01'), 'cancel_appointment']
  ] as const)(
    'is asked about when staff typed it by hand, the booking took it over and it is %s',
    async (_, happens, kind) => {
      const HAND = 'handmade01';
      save(HAND, { summary: 'synthetic', ...at(BOOKED) });
      await sync();
      const link = {
        appointmentId: APPOINTMENT,
        candidateId: 'candidate_h',
        sourceId: SOURCE,
        externalEventId: HAND
      };
      const linkedAt = iso(now);
      await db
        .collection('calendar_event_takeovers')
        .doc(APPOINTMENT)
        .set({
          ...link,
          etagAtLink: google.get(HAND)!.event.etag,
          state: 'pending',
          linkedBy: 'manager_001',
          linkedAt,
          updatedAt: linkedAt
        });
      await db
        .collection('calendar_event_takeover_events')
        .doc(takeoverClaimId(SOURCE, HAND))
        .set({ ...link, claimedAt: linkedAt });
      await book(APPOINTMENT, BOOKED);
      // The booking writes over it, and no sync reads that before the token is
      // lost: nothing names the booking but the takeover.
      await deliver();
      happens();
      forgetToken();
      await sync();
      expect(await openCards()).toMatchObject([
        { kind, appointmentId: APPOINTMENT }
      ]);
      expect(google.has(eventIdOf(APPOINTMENT))).toBe(false);
    }
  );

  it.each(['with one key', 'after the pseudonym key was changed'])(
    'is asked about when it is a busy time that staff typed, %s',
    async (keys) => {
      const BUSY = 'handmade03';
      await db
        .collection('schedules')
        .doc('current')
        .set({
          schemaVersion: 1,
          publishedVersion: 1,
          publishedAt: iso(now),
          schedule: {
            timeZone: 'Asia/Taipei',
            weeklyAvailability: [],
            dateExceptions: []
          }
        });
      save(BUSY, { summary: '[忙碌] 會議', ...at(BOOKED) });
      await sync();
      const [card] = await openCards();
      await new FirestoreCalendarPilotRepository(db).reviewCandidate({
        candidateId: String(card!['candidateId']),
        action: 'accept',
        expectedVersion: Number(card!['expectedVersion']),
        idempotencyKey: 'booking-idempotency-0109',
        actorId: 'manager_001',
        actorRole: 'manager',
        occurredAt: iso(now)
      });
      expect(await openCards()).toEqual([]);
      if (keys !== 'with one key') {
        // The event has two mirrors then, and both name the busy time.
        pseudonymKey = 'q'.repeat(32);
        change({ description: 'synthetic' }, BUSY);
        await sync();
      }
      change(at(FAR), BUSY);
      forgetToken();
      await sync();
      expect(await openCards()).toMatchObject([
        { kind: 'update_block', startsAt: FAR }
      ]);
      expect(readAlone()).toEqual([BUSY]);

      google.delete(BUSY);
      await sync(DAY);
      expect(await openCards()).toMatchObject([{ kind: 'release_block' }]);
    }
  );

  it('settles a refusal that waits, also about a completed booking', async () => {
    await bookAndSync();
    change(at(REFUSED));
    await sync();
    const job = await refuse();
    await booking().update({ status: 'completed' });
    change(at(FAR));
    await deliver();
    expect(await read(job)).toMatchObject({ lastError: NOT_READ });
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: FAR }
    ]);
    expect(await read(job)).toMatchObject({
      status: 'completed',
      lastError: NOT_SENT
    });
  });

  it('is written as staff decided when the event of a completed booking is gone', async () => {
    await bookAndSync();
    change(at(REFUSED));
    await sync();
    await refuse();
    await booking().update({ status: 'completed' });
    google.delete(eventIdOf(APPOINTMENT));
    await deliver();
    forgetToken();
    await sync();
    expect(await openCards()).toEqual([]);
    await deliver();
    expect(starts()).toBe(BOOKED);
    expect(await notDelivered()).toEqual([]);
  });

  it.each([
    ['more than 30 days ago', '2029-11-10T04:00:00.000Z'],
    ['more than 60 days on', '2030-03-20T04:00:00.000Z']
  ])('settles a refusal that waits about a booking %s', async (_, startsAt) => {
    now = Date.parse('2029-11-05T08:00:00.000Z');
    await bookAndSync(startsAt);
    change(at(iso(Date.parse(startsAt) + HOUR)));
    now = Date.parse('2029-12-20T08:00:00.000Z');
    await sync();
    const job = await refuse();
    change(at(iso(Date.parse(startsAt) + 2 * HOUR)));
    await deliver();
    expect(await read(job)).toMatchObject({ lastError: NOT_READ });
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', appointmentId: APPOINTMENT }
    ]);
    expect(await read(job)).toMatchObject({ lastError: NOT_SENT });
  });

  it.each([
    ['waits on', 1, 'pending'],
    ['is given up', 11, 'dead_letter']
  ])(
    'is asked about for a refusal whose last attempt got a 503 and that %s',
    async (_, attempts, status) => {
      // Months after the days of a full read, so only the refusal names it.
      const startsAt = '2030-06-20T04:00:00.000Z';
      const later = iso(Date.parse(startsAt) + 2 * HOUR);
      await bookAndSync(startsAt);
      change(at(iso(Date.parse(startsAt) + HOUR)));
      await sync();
      const job = await refuse();
      change(at(later));
      await deliver();
      expect(await read(job)).toMatchObject({ lastError: NOT_READ });
      await job.update({ attempts });
      answers.set(eventIdOf(APPOINTMENT), [503]);
      await deliver();
      answers.clear();
      expect(await read(job)).toMatchObject({
        status,
        lastError: 'Calendar get failed (503).'
      });
      forgetToken();
      await sync();
      expect(await bookingCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: later }
      ]);
    }
  );
});

describe('an event that no list shows although the sync token is good', () => {
  it.each([
    ['made a series', false, () => makeSeries()],
    [
      'moved to a day that a token leaves out, should Google do so',
      true,
      () => change(at(FAR))
    ]
  ])(
    'is asked about within a day when it was %s',
    async (_, keeps, happens) => {
      tokenKeepsDays = keeps;
      await bookAndSync();
      happens();
      await sync();
      const appointment = { appointmentId: APPOINTMENT };
      expect(await openCards()).not.toMatchObject([appointment]);
      await sync(DAY);
      expect(await openCards()).toMatchObject([appointment]);
    }
  );
});

describe('a booking more than 60 days on, its event changed while the token was lost', () => {
  /** The first day, from the change on, on which staff are asked. */
  async function daysUntilAsked(limit = 100): Promise<number | undefined> {
    for (let day = 0; day <= limit; day += 1) {
      await sync(day === 0 ? 5 * MINUTE : DAY);
      if ((await openCards()).length > 0) return day;
    }
    return undefined;
  }
  // 85 days on: 2030-03-15.
  const FAR_BOOKED = '2030-03-15T04:00:00.000Z';

  it.each([
    ['to a day three later', () => change(at('2030-03-18T04:00:00.000Z'))],
    ['to a day 40 later', () => change(at('2030-04-24T04:00:00.000Z'))],
    ['back to a day long ago', () => change(at(LONG_AGO))],
    ['to the bin', () => change({ status: 'cancelled' })],
    ['out of Google', () => google.delete(eventIdOf(APPOINTMENT))]
  ])(
    'is asked about 60 days before the visit when moved %s',
    async (_, happens) => {
      await bookAndSync(FAR_BOOKED);
      happens();
      forgetToken();
      // The first day on which the visit is less than 60 days on.
      expect(await daysUntilAsked()).toBe(25);
      expect(await openCards()).toHaveLength(1);
    },
    30_000
  );
});

describe('what a full read did not list and is no change', () => {
  it('is not asked about again on the next days, whatever staff did', async () => {
    await bookAndSync();
    change(at(FAR));
    forgetToken();
    await sync();
    for (let day = 0; day < 3; day += 1) await sync(DAY);
    expect((await cards().get()).size).toBe(1);
    expect(readAlone()).toEqual([eventIdOf(APPOINTMENT)]);
  });

  it('is not asked about again when Google does not know it on the next days', async () => {
    await bookAndSync();
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    await sync();
    for (let day = 0; day < 3; day += 1) await sync(DAY);
    expect((await cards().get()).size).toBe(1);
  });

  it('is asked about once more when it was put back and gone again', async () => {
    await bookAndSync();
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    await sync();
    await refuse();
    await deliver();
    expect(starts()).toBe(BOOKED);
    await sync();
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    expect((await cards().get()).size).toBe(2);
  });

  it('is nothing while every event is listed, so nothing is read alone', async () => {
    await bookAndSync();
    await sync(DAY);
    expect(readAlone()).toEqual([]);
    expect(await openCards()).toEqual([]);
  });

  it('is nothing while the clinic has not written the event yet', async () => {
    await book(APPOINTMENT, BOOKED);
    await sync();
    expect(readAlone()).toEqual([eventIdOf(APPOINTMENT)]);
    expect((await cards().get()).size).toBe(0);
  });

  it('is nothing for a booking that is over', async () => {
    await bookAndSync();
    await booking().update({ status: 'cancelled' });
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    await sync();
    expect(readAlone()).toEqual([]);
    expect((await cards().get()).size).toBe(0);
  });
});

describe('more unlisted events than one full read takes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('leaves the last ones to the days after, and says how many', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await sync();
    // Three that Google never got, and three too many. Whether an event was
    // ever written is only known once it is read, so those three count too.
    const ids = Array.from(
      { length: MAX_CALENDAR_SYNC_MUTATIONS + 3 },
      (_, index) => `appointment_${String(index).padStart(3, '0')}`
    );
    const made = ids.slice(3);
    for (const [index, id] of ids.entries())
      await booking(id).set({
        slotId: `slot_${id}`,
        startsAt: iso(Date.parse(BOOKED) + index * 5 * MINUTE),
        patientId: 'patient_001',
        bookingKind: 'initial',
        status: 'confirmed'
      });
    for (const id of made) save(eventIdOf(id), at(FAR));
    await sync();
    const before = (await cards().get()).size;
    for (const id of made) change({ summary: 'synthetic' }, eventIdOf(id));
    forgetToken();
    await sync();
    // Those whose visit comes first.
    const first = ids.slice(0, MAX_CALENDAR_SYNC_MUTATIONS).map(eventIdOf);
    expect(readAlone()).toEqual(first);
    expect((await cards().get()).size - before).toBe(
      MAX_CALENDAR_SYNC_MUTATIONS - 3
    );
    expect(warn.mock.calls.join()).toContain(
      '"event":"calendar_sync_unlisted_events_left","count":3'
    );
    // The same ones for as long as staff have decided nothing about them.
    await sync(DAY);
    expect(readAlone()).toEqual(first);
  });

  /** As many as one day takes, whose deletion was read when it happened. */
  async function deletedBefore(startsAt: string): Promise<void> {
    await sync();
    const ids = Array.from(
      { length: MAX_CALENDAR_SYNC_MUTATIONS },
      (_, index) => `appointment_9${String(index).padStart(2, '0')}`
    );
    for (const [index, id] of ids.entries()) {
      await booking(id).set({
        slotId: `slot_${id}`,
        startsAt: iso(Date.parse(startsAt) + index * 5 * MINUTE),
        patientId: 'patient_001',
        bookingKind: 'initial',
        status: 'confirmed'
      });
      save(eventIdOf(id), at(startsAt));
    }
    await sync();
    for (const id of ids) change({ status: 'cancelled' }, eventIdOf(id));
    await sync();
    // Google lists a deletion for some time only.
    for (const id of ids) google.delete(eventIdOf(id));
  }
  const LATER = '2030-01-05T04:00:00.000Z';
  const JUST_OVER = '2029-12-15T04:00:00.000Z';

  it.each([
    ['that is to come', BOOKED, LATER],
    ['that is over', '2029-12-10T04:00:00.000Z', JUST_OVER]
  ])(
    'reads the event of a visit %s before those known to be deleted',
    async (_, deleted, startsAt) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      await deletedBefore(deleted);
      expect((await openCards()).length).toBe(MAX_CALENDAR_SYNC_MUTATIONS);
      await book(APPOINTMENT, startsAt);
      await deliver();
      await sync();
      change(at(FAR));
      forgetToken();
      await sync();
      expect(readAlone()[0]).toBe(eventIdOf(APPOINTMENT));
      expect(await bookingCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: FAR }
      ]);
      // Nothing is left out that staff could be asked about.
      expect(warn.mock.calls.join()).not.toContain('unlisted_events_left');
    }
  );

  it('still reads the event of a refusal that waits first, though it is known to be deleted', async () => {
    await deletedBefore(BOOKED);
    await book(APPOINTMENT, LATER);
    await deliver();
    await sync();
    change({ status: 'cancelled' });
    await sync();
    await refuse();
    // Somebody put it back on another day, and only this read can tell.
    change({ status: 'confirmed', ...at(FAR) });
    forgetToken();
    await sync();
    expect(readAlone()[0]).toBe(eventIdOf(APPOINTMENT));
    expect(await bookingCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: FAR }
    ]);
  });

  it('says how many are left when those are over as well', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await sync();
    for (let nth = 0; nth <= MAX_CALENDAR_SYNC_MUTATIONS; nth += 1)
      await booking(`appointment_9${nth}`).set({
        slotId: `slot_9${nth}`,
        startsAt: JUST_OVER,
        patientId: 'patient_001',
        bookingKind: 'initial',
        status: 'confirmed'
      });
    forgetToken();
    await sync();
    expect(readAlone()).toHaveLength(MAX_CALENDAR_SYNC_MUTATIONS);
    expect(warn.mock.calls.join()).toContain(
      '"event":"calendar_sync_unlisted_events_left","count":1'
    );
  });
});

describe('a single read that fails', () => {
  const OTHER = 'appointment_002';
  /** Two bookings, both moved beyond the days of a full read. */
  async function twoMoved(): Promise<void> {
    await book(OTHER, '2030-01-03T04:00:00.000Z');
    await bookAndSync();
    change(at(FAR));
    change(at(FAR), eventIdOf(OTHER));
    forgetToken();
  }
  const asked = async () =>
    (await openCards()).map((card) => String(card['appointmentId'])).sort();

  it('is no deletion when the calendar is refused since it was listed', async () => {
    await bookAndSync();
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    // The incremental read, the full read, and then nothing any more.
    calendarLost = { after: 2, status: 404 };
    await expect(sync()).rejects.toThrow();
    expect(await openCards()).toEqual([]);
    calendarLost = { after: Number.POSITIVE_INFINITY, status: 404 };
    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
  });

  it('is no deletion when Google did not find an event once that is there', async () => {
    await bookAndSync();
    change(at(FAR));
    forgetToken();
    answers.set(eventIdOf(APPOINTMENT), [404, 200]);
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: FAR }
    ]);
  });

  it.each([400, 403, 200.5])(
    'holds nothing back when Google refuses to show one event (%d)',
    async (answer) => {
      await twoMoved();
      answers.set(eventIdOf(APPOINTMENT), [answer]);
      await expect(sync()).resolves.toMatchObject({ malformed: 1 });
      expect(await asked()).toEqual([OTHER]);
      expect(await read(source())).toMatchObject({ lastFullSyncAt: iso(now) });
    }
  );

  const lastFullSyncAt = async () =>
    (await read(source()))?.['lastFullSyncAt'] as unknown;
  const token = async () => (await read(source()))?.['syncToken'] as unknown;

  it.each([401, 429, 503])(
    'is tried again after the others in the same round (%d once)',
    async (answer) => {
      await twoMoved();
      answers.set(eventIdOf(APPOINTMENT), [answer, 200]);
      await expect(sync()).resolves.toMatchObject({ malformed: 0 });
      expect(await asked()).toEqual([APPOINTMENT, OTHER]);
      expect(readAlone()).toEqual([
        eventIdOf(APPOINTMENT),
        eventIdOf(OTHER),
        eventIdOf(APPOINTMENT)
      ]);
      expect(fullReads()).toBe(1);
      expect(await token()).toBe(String(revision));
      expect(await lastFullSyncAt()).toBe(iso(now));
      await expect(sync()).resolves.toMatchObject({ mode: 'incremental' });
      expect(fullReads()).toBe(0);
    }
  );

  it.each([401, 429, 503])(
    'is left to the next day when it fails twice, and makes no full read before that (%d always)',
    async (answer) => {
      await twoMoved();
      answers.set(eventIdOf(APPOINTMENT), [answer]);
      await expect(sync()).resolves.toMatchObject({ malformed: 1 });
      const readAt = iso(now);
      expect(await asked()).toEqual([OTHER]);
      expect(fullReads()).toBe(1);
      expect(await token()).toBe(String(revision));
      expect(await lastFullSyncAt()).toBe(readAt);
      for (let round = 0; round < 5; round += 1) {
        await expect(sync()).resolves.toMatchObject({ mode: 'incremental' });
        expect(requests).toEqual([{ token: String(revision) }]);
        expect(await lastFullSyncAt()).toBe(readAt);
      }

      await expect(sync(DAY)).resolves.toMatchObject({ malformed: 1 });
      expect(fullReads()).toBe(1);
      expect(
        readAlone().filter((id) => id === eventIdOf(APPOINTMENT))
      ).toHaveLength(2);
      expect(await asked()).toEqual([OTHER]);

      answers.clear();
      await sync(DAY);
      expect(fullReads()).toBe(1);
      expect(await asked()).toEqual([APPOINTMENT, OTHER]);
    }
  );

  it.each([401, 429, 503])(
    'fails the round when another event fails too, and the next one starts over (%d)',
    async (answer) => {
      await twoMoved();
      answers.set(eventIdOf(APPOINTMENT), [answer, 200]);
      answers.set(eventIdOf(OTHER), [answer, 200]);
      await expect(sync()).rejects.toThrow(`(${answer})`);
      expect(fullReads()).toBe(1);
      expect(await openCards()).toEqual([]);
      expect(await token()).toBe(String(revision));
      expect(await lastFullSyncAt()).toBeNull();

      await expect(sync()).resolves.toMatchObject({ mode: 'full' });
      // What changed since then first, by the token that was kept.
      expect(requests[0]).toEqual({ token: String(revision) });
      expect(fullReads()).toBe(1);
      expect(await asked()).toEqual([APPOINTMENT, OTHER]);
      expect(await lastFullSyncAt()).toBe(iso(now));
    }
  );

  const health = async () => {
    const { alerts } = await inspectCalendarPilotHealth(db, iso(now));
    return alerts.map(({ code }) => code);
  };

  it.each([
    ['an event is read alone', '/events/', true],
    ['the daily full read lists them', 'timeMin=', false]
  ])(
    'the sync says that it did not finish when its time is up while %s',
    async (_, slow, isForgotten) => {
      await twoMoved();
      if (!isForgotten) await sync();
      let isSlow = true;
      vi.stubGlobal('fetch', (url: string) => {
        if (isSlow && url.includes(slow)) now += 5 * MINUTE;
        const { status, text } = request(url);
        return Promise.resolve(new Response(text, { status }));
      });
      try {
        now += DAY;
        const before = isForgotten ? null : await lastFullSyncAt();
        await expect(runtime().run(iso(now))).rejects.toThrow(/lease/iu);
        expect(await lastFullSyncAt()).toBe(before);
        expect(await health()).toEqual(['sync_degraded']);

        isSlow = false;
        now += 5 * MINUTE;
        await runtime().run(iso(now));
        expect(await lastFullSyncAt()).toBe(iso(now));
        expect(await health()).toEqual([]);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('makes a full read in every round while two events fail, and the sync goes on and says so', async () => {
    await twoMoved();
    await book('appointment_003', '2030-01-04T04:00:00.000Z');
    await deliver();
    forgetToken();
    for (const id of [APPOINTMENT, OTHER]) answers.set(eventIdOf(id), [503]);
    vi.stubGlobal('fetch', (url: string) => {
      const { status, text } = request(url);
      return Promise.resolve(new Response(text, { status }));
    });
    try {
      for (const hour of [5, 6, 7]) {
        // Something else that staff move in Google is asked about all the same.
        const moved = `2030-01-04T0${hour}:00:00.000Z`;
        change(at(moved), eventIdOf('appointment_003'));
        now += 5 * MINUTE;
        requests = [];
        await expect(runtime().run(iso(now))).rejects.toThrow('(503)');
        expect(fullReads()).toBe(1);
        expect(await openCards()).toMatchObject([
          { appointmentId: 'appointment_003', startsAt: moved }
        ]);
        expect(await token()).toBe(String(revision));
        expect(await lastFullSyncAt()).toBeNull();
        expect(await health()).toEqual(['sync_degraded']);
      }
      answers.clear();
      now += 5 * MINUTE;
      await runtime().run(iso(now));
      expect(await asked()).toEqual([APPOINTMENT, OTHER, 'appointment_003']);
      expect(await health()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('is no deletion and no end when the same event fails again while it is confirmed', async () => {
    await bookAndSync();
    google.delete(eventIdOf(APPOINTMENT));
    forgetToken();
    answers.set(eventIdOf(APPOINTMENT), [503, 404, 503, 503, 404]);
    await expect(sync()).resolves.toMatchObject({ malformed: 1 });
    expect(await openCards()).toEqual([]);
    await sync(DAY);
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
  });
});

describe('events that ought not to be there, more than one full read takes', () => {
  const ONE_DAY_AGO = '2029-12-19T04:00:00.000Z';
  const HOGS = MAX_CALENDAR_SYNC_MUTATIONS + 5;
  /** Visits of the last days whose events are gone and nobody has to put back. */
  async function gone(
    how: 'archived' | 'removed by staff' | 'restored'
  ): Promise<void> {
    now = Date.parse('2029-12-18T08:00:00.000Z');
    await sync();
    const ids = Array.from(
      { length: HOGS },
      (_, index) => `appointment_1${String(index).padStart(2, '0')}`
    );
    for (const id of ids) {
      await booking(id).set({
        slotId: `slot_${id}`,
        startsAt: ONE_DAY_AGO,
        patientId: 'patient_away',
        bookingKind: 'initial',
        status: 'completed'
      });
      save(eventIdOf(id), at(ONE_DAY_AGO));
    }
    await sync();
    for (const id of ids) change({ status: 'cancelled' }, eventIdOf(id));
    if (how === 'archived') {
      await db
        .collection('patients')
        .doc('patient_away')
        .set({ archivedAt: iso(now) });
      for (const id of ids) await booking(id).update({ patientArchived: true });
    }
    await sync();
    // Google keeps a deleted event for a while, and then forgets it.
    for (const id of ids) google.delete(eventIdOf(id));
    now = Date.parse('2029-12-20T08:00:00.000Z');
  }

  it.each(['archived', 'removed by staff', 'restored'] as const)(
    'do not hold back a visit to come whose event was moved (%s)',
    async (how) => {
      await gone(how);
      await bookAndSync();
      const before = (await cards().get()).size;
      change(at(FAR));
      forgetToken();
      await sync();
      expect((await cards().get()).size).toBe(before + 1);
      expect(await openCards()).toMatchObject([
        { kind: 'update_appointment', appointmentId: APPOINTMENT }
      ]);
      // An archived patient has no event to ask about, so none is read.
      expect(readAlone()).toHaveLength(
        how === 'archived' ? 1 : MAX_CALENDAR_SYNC_MUTATIONS
      );
    }
  );

  it('do not hold back an event that was deleted, put back and moved', async () => {
    await gone('removed by staff');
    await bookAndSync();
    change({ status: 'cancelled' });
    await sync();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    change({ status: 'confirmed', ...at(FAR) });
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: FAR }
    ]);
  });

  it('do not hold back a refusal that waits about a completed booking', async () => {
    await gone('removed by staff');
    await bookAndSync('2029-12-19T06:00:00.000Z');
    change(at('2029-12-19T07:00:00.000Z'));
    await sync();
    const job = await refuse();
    await booking().update({ status: 'completed' });
    change(at(FAR));
    await deliver();
    expect(await read(job)).toMatchObject({ lastError: NOT_READ });
    forgetToken();
    await sync();
    expect(await openCards()).toMatchObject([
      { kind: 'update_appointment', startsAt: FAR }
    ]);
    expect(await read(job)).toMatchObject({ lastError: NOT_SENT });
  });

  it.each([
    ['and nothing was written since', undefined, true],
    ['and a job wrote since, before the last attempt of it', '08:00', true],
    ['but not when a job wrote after its last attempt', '10:00', false]
  ])(
    'are read for a refusal that was given up long ago, %s',
    async (_, wroteAt, isRead) => {
      await bookAndSync();
      // 40 days on, its event is on no day that is listed.
      now = Date.parse('2030-02-11T08:00:00.000Z');
      const job = {
        appointmentId: APPOINTMENT,
        correlationId: 'corr_refusal',
        causationId: 'audit_refusal',
        idempotencyKey: eventIdOf(APPOINTMENT),
        type: 'calendar_projection_requested',
        attempts: 12,
        nextAttemptAt: BOOKED
      };
      await db
        .collection(OUTBOX_COLLECTION)
        .doc('outbox_calendar_review_given_up')
        .set({
          ...job,
          status: 'dead_letter',
          needsOperator: true,
          lastError: NOT_READ,
          createdAt: '2030-01-02T06:00:00.000Z',
          settledAt: '2030-01-02T09:00:00.000Z'
        });
      if (wroteAt !== undefined)
        await db
          .collection(OUTBOX_COLLECTION)
          .doc('outbox_later')
          .set({
            ...job,
            status: 'completed',
            createdAt: '2030-01-02T07:00:00.000Z',
            settledAt: `2030-01-02T${wroteAt}:00.000Z`
          });
      await sync();
      expect(readAlone()).toEqual(isRead ? [eventIdOf(APPOINTMENT)] : []);
    }
  );
});

describe('the events of an archived patient, which the system removes', () => {
  /** A visit that nobody marked, so it is still open; the patient is archived. */
  async function archive(status: string): Promise<void> {
    await bookAndSync('2029-12-20T12:00:00.000Z');
    now = Date.parse('2029-12-21T08:00:00.000Z');
    await booking().update({ status, patientArchived: true });
    await db
      .collection('patients')
      .doc('patient_001')
      .set({ archivedAt: iso(now) });
  }

  it.each(['confirmed', 'completed'])(
    'are asked about neither by the list nor when read alone, when the booking is %s',
    async (status) => {
      const asked = async () =>
        (await openCards()).map((card) => String(card['kind']));
      await archive(status);
      change({ status: 'cancelled' });
      await sync();
      expect(await asked()).toEqual([]);

      await wipe();
      await start();
      await archive(status);
      google.delete(eventIdOf(APPOINTMENT));
      forgetToken();
      await sync();
      expect(await asked()).toEqual([]);
      expect(readAlone()).toEqual([]);
    }
  );
});

describe('what the clinic does during a full read', () => {
  const HAND = 'handmade04';
  const ONCE_FAR = '2030-03-06T04:00:00.000Z';
  const NEXT_DAY = '2030-01-03T04:00:00.000Z';
  const newJob = (id: string) =>
    db
      .collection(OUTBOX_COLLECTION)
      .doc(id)
      .set({
        appointmentId: APPOINTMENT,
        correlationId: 'corr_meanwhile',
        causationId: 'audit_meanwhile',
        idempotencyKey: eventIdOf(APPOINTMENT),
        type: 'calendar_projection_requested',
        status: 'pending',
        attempts: 0,
        createdAt: iso(now),
        nextAttemptAt: iso(now)
      });
  const move = async (): Promise<void> => {
    await booking().update({ startsAt: BOOKED, slotId: 'slot_moved' });
    await newJob('outbox_moved');
  };
  const WHAT: Readonly<
    Record<
      string,
      {
        readonly before: () => Promise<void>;
        readonly happens: () => Promise<void>;
        readonly event?: string;
      }
    >
  > = {
    'a new booking': {
      before: () => Promise.resolve(),
      happens: () => book(APPOINTMENT, BOOKED)
    },
    'a new booking that takes over an event': {
      before: async () => {
        save(HAND, { summary: 'synthetic', ...at(BOOKED) });
        await sync();
      },
      happens: async () => {
        const link = {
          appointmentId: APPOINTMENT,
          candidateId: 'candidate_h',
          sourceId: SOURCE,
          externalEventId: HAND
        };
        const linkedAt = iso(now);
        await db
          .collection('calendar_event_takeovers')
          .doc(APPOINTMENT)
          .set({
            ...link,
            etagAtLink: google.get(HAND)!.event.etag,
            state: 'pending',
            linkedBy: 'manager_001',
            linkedAt,
            updatedAt: linkedAt
          });
        await db
          .collection('calendar_event_takeover_events')
          .doc(takeoverClaimId(SOURCE, HAND))
          .set({ ...link, claimedAt: linkedAt });
        await book(APPOINTMENT, BOOKED);
      },
      event: HAND
    },
    'a booking moved to another day that is listed': {
      before: async () => {
        await book(APPOINTMENT, NEXT_DAY);
        await deliver();
        await sync();
      },
      happens: move
    },
    'a booking moved to another listed day that no sync has read': {
      before: async () => {
        await book(APPOINTMENT, NEXT_DAY);
        await deliver();
      },
      happens: move
    },
    'a booking moved from far on': {
      before: async () => {
        await book(APPOINTMENT, ONCE_FAR);
        await deliver();
        await sync();
      },
      happens: move
    },
    'a booking moved from far on that no sync has read': {
      before: async () => {
        await book(APPOINTMENT, ONCE_FAR);
        await deliver();
      },
      happens: move
    }
  };
  const worker = {
    status: 'in_progress',
    leaseOwner: 'stopped_worker',
    generation: 1
  };
  /** The job of what happened, which is the only one not yet done. */
  async function send(how: 'claimed' | 'written' | 'sent'): Promise<void> {
    const [job] = (
      await db
        .collection(OUTBOX_COLLECTION)
        .where('status', '==', 'pending')
        .get()
    ).docs;
    if (how !== 'claimed') await deliver(0);
    // The worker stopped before, or after, Google took the event.
    if (how !== 'sent')
      await job!.ref.update({
        ...worker,
        leaseExpiresAt: iso(now + 2 * MINUTE)
      });
  }
  /** When it happens, and how far and when it was sent since. */
  const TIMINGS = MOMENTS.flatMap((moment, from) => [
    { moment, how: undefined, on: undefined },
    ...MOMENTS.slice(from).flatMap((on) =>
      (['claimed', 'written', 'sent'] as const).map((how) => ({
        moment,
        how,
        on
      }))
    )
  ]);
  /**
   * `CALENDAR_UNLISTED=all` plays every timing of each. Otherwise it is every
   * fifth, another one for each, so that all of them come up.
   */
  const EVERY = process.env['CALENDAR_UNLISTED'] === 'all' ? 1 : 5;

  it.each(Object.keys(WHAT).map((what, nth) => ({ what, nth })))(
    'asks nothing about it, whenever it was sent: $what',
    async ({ what, nth }) => {
      const { before, happens, event = eventIdOf(APPOINTMENT) } = WHAT[what]!;
      const wrong: string[] = [];
      for (const [index, { moment, how, on }] of TIMINGS.entries()) {
        if ((index + nth) % EVERY !== 0) continue;
        await wipe();
        await start();
        await sync();
        await before();
        // Two pages, and an event to read alone, which Google never got.
        for (const id of ['handmade05', 'handmade06', 'handmade07'])
          save(id, { summary: 'synthetic', ...at(NEXT_DAY) });
        await booking('appointment_900').set({
          slotId: 'slot_900',
          startsAt: '2030-01-20T04:00:00.000Z',
          patientId: 'patient_002',
          bookingKind: 'initial',
          status: 'confirmed'
        });
        forgetToken();
        pageSize = 2;
        for (const at of MOMENTS)
          if (at === moment || at === on)
            meanwhile.set(at, async () => {
              if (at === moment) await happens();
              if (at === on) await send(how);
            });
        const outcome = await sync().then(
          () => 'done',
          (error: unknown) => (error as Error).message
        );
        const label = `${moment}, ${String(how)} ${String(on)}: ${outcome}`;
        if (meanwhile.size > 0) wrong.push(`${label}, not reached`);
        // Changed between its read and the commit: the next round starts over.
        if (!/^done$|changed before sync commit/u.test(outcome))
          wrong.push(label);
        const now = (await openCards()).length;
        if (now > 0) wrong.push(`${label}, ${now} at once`);
        await deliver();
        for (const [when, later] of [
          ['in the next round', undefined],
          ['a day later', DAY]
        ] as const) {
          await sync(later);
          const left = (await openCards()).length;
          if (left > 0) wrong.push(`${label}, ${left} ${when}`);
        }
        if (starts(event) !== BOOKED) wrong.push(`${label}, not in Google`);
      }
      expect(wrong).toEqual([]);
    },
    120_000
  );

  describe('a move that was sent since Google was read', () => {
    const jobOfMove = () =>
      db.collection(OUTBOX_COLLECTION).doc('outbox_moved');
    /** The sync has the event as it was before, and then this happens. */
    async function movedMeanwhile(
      read: 'the changes' | 'a full read' | 'the event alone',
      goesOn: () => Promise<unknown>
    ): Promise<void> {
      await sync();
      await book(APPOINTMENT, read === 'the event alone' ? ONCE_FAR : NEXT_DAY);
      await deliver();
      if (read !== 'the changes') forgetToken();
      const moves = async () => {
        await move();
        if (read !== 'the event alone') await goesOn();
      };
      meanwhile.set(
        read === 'the changes'
          ? 'after the changes are listed'
          : 'after the last page',
        moves
      );
      if (read === 'the event alone')
        meanwhile.set('after they are read', async () => {
          await goesOn();
        });
      await sync();
      expect(meanwhile.size).toBe(0);
    }
    const READS = ['the changes', 'a full read', 'the event alone'] as const;
    const earlier = (read: (typeof READS)[number]) =>
      read === 'the event alone' ? ONCE_FAR : NEXT_DAY;

    it.each(READS)(
      'offers nobody the earlier time, and Google keeps the new one: %s',
      async (read) => {
        await movedMeanwhile(read, () => send('sent'));
        expect(starts()).toBe(BOOKED);
        for (const later of [undefined, DAY]) {
          expect(await openCards()).toEqual([]);
          await sync(later);
        }
        expect(await openCards()).toEqual([]);
        expect((await booking().get()).data()).toMatchObject({
          startsAt: BOOKED,
          status: 'confirmed'
        });
        expect(await notDelivered()).toEqual([]);
      }
    );

    it.each(READS)(
      'leaves a move that staff make in Google to them: %s',
      async (read) => {
        await movedMeanwhile(read, async () => {
          await send('sent');
          change(at(REFUSED));
        });
        await sync();
        expect(await openCards()).toMatchObject([
          { kind: 'update_appointment', startsAt: REFUSED }
        ]);
      }
    );

    it.each(READS)(
      'is a question at once when nothing wrote that event: %s',
      async (read) => {
        for (const ended of [
          { status: 'dead_letter', lastError: 'synthetic' },
          {
            status: 'completed',
            lastError: 'Not sent: the patient was archived or restored since.'
          },
          // The reminder of the visit is an event of its own.
          {
            status: 'completed',
            idempotencyKey: calendarEventIdForFollowUp(APPOINTMENT)
          }
        ]) {
          await wipe();
          await start();
          await movedMeanwhile(read, () => jobOfMove().update(ended));
          expect(await openCards()).toMatchObject([
            { kind: 'update_appointment', startsAt: earlier(read) }
          ]);
        }
      }
    );

    it('is a question when the clinic had sent it before Google was read', async () => {
      await sync();
      await book(APPOINTMENT, NEXT_DAY);
      await deliver();
      await move();
      // Done, and Google still has the event as it was: nobody writes it again.
      await jobOfMove().update({ status: 'completed' });
      await sync();
      expect(await openCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: NEXT_DAY }
      ]);
    });

    it('is a question when a later move was given up meanwhile', async () => {
      await movedMeanwhile('the changes', async () => {
        await send('sent');
        await newJob('outbox_moved_again');
        await db
          .collection(OUTBOX_COLLECTION)
          .doc('outbox_moved_again')
          .update({ status: 'dead_letter', lastError: 'synthetic' });
      });
      expect(await openCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: NEXT_DAY }
      ]);
    });
  });
});

describe('a booking whose event staff made a series', () => {
  /** Every day of a series has a card that belongs to no booking. */
  const dayCards = async () =>
    (await cards().where('status', '==', 'unmatched').get()).docs.map((card) =>
      card.data()
    );
  /** The days that a list shows, once the sync went on and a day passed. */
  async function daysInGoogle() {
    await deliver();
    await sync();
    await sync(DAY);
    expect(await bookingCards()).toEqual([]);
    expect(await notDelivered()).toEqual([]);
    expect(google.get(eventIdOf(APPOINTMENT))!.event).not.toHaveProperty(
      'recurrence'
    );
    return [...google.values()]
      .flatMap(listed)
      .filter(({ status }) => status !== 'cancelled')
      .map(({ start }) => start?.dateTime);
  }

  it.each([
    ['at once when the token was lost', true, true],
    ['at once when the token was lost', true, false],
    ['within a day', false, true],
    ['within a day', false, false]
  ])(
    'is asked about %s, and has one event again when they refuse (%s, %s)',
    async (_, isLost, tells) => {
      tellsFormerDays = tells;
      await bookAndSync();
      makeSeries();
      if (isLost) forgetToken();
      else await sync();
      await sync(isLost ? 5 * MINUTE : DAY);
      expect(await bookingCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: REFUSED }
      ]);
      await refuse();
      await expect(daysInGoogle()).resolves.toEqual([BOOKED]);
      // Those go when Google says that the days are gone. Staff close them
      // otherwise, which writes nothing.
      const left = await dayCards();
      expect(left).toHaveLength(tells ? 0 : 2);
      for (const card of left) await review(card, 'reject');
      expect(await dayCards()).toEqual([]);
      await expect(daysInGoogle()).resolves.toEqual([BOOKED]);
    }
  );

  it('has one event at the new time when they accept', async () => {
    await canMove(`slot_${APPOINTMENT}`, REFUSED);
    await bookAndSync();
    makeSeries();
    forgetToken();
    await sync();
    const [card] = await bookingCards();
    await expect(review(card!, 'accept')).resolves.toMatchObject({
      candidate: { status: 'accepted' }
    });
    // The other one is the free event that says where the visit was.
    await expect(daysInGoogle()).resolves.toEqual([REFUSED, BOOKED]);
    expect((await booking().get()).data()).toMatchObject({ startsAt: REFUSED });
  });

  it('has cards about its days only when the time is the same, until the clinic writes it', async () => {
    await bookAndSync();
    makeSeries(BOOKED);
    await sync();
    await sync(DAY);
    expect(await bookingCards()).toEqual([]);
    expect(await dayCards()).toHaveLength(2);
    await book(APPOINTMENT, BOOKED);
    await expect(daysInGoogle()).resolves.toEqual([BOOKED]);
    expect(await dayCards()).toEqual([]);
  });
});

describe('an event as the clinic wrote it for an earlier time', () => {
  const PATHS = [
    ['on a day that is listed', '2030-01-20T04:00:00.000Z'],
    ['read alone', '2030-03-10T04:00:00.000Z']
  ] as const;
  /** The booking says another time than its event, which no sync has read so. */
  async function older(time: string): Promise<void> {
    await sync();
    await book(APPOINTMENT, time);
    await deliver();
    await booking().update({ startsAt: BOOKED });
    forgetToken();
  }
  const moved = async (status: string, more: object = {}) => {
    const job = db.collection(OUTBOX_COLLECTION).doc('outbox_moved');
    await job.set({
      appointmentId: APPOINTMENT,
      correlationId: 'corr_moved',
      causationId: 'audit_moved',
      idempotencyKey: eventIdOf(APPOINTMENT),
      type: 'calendar_projection_requested',
      status,
      attempts: 12,
      createdAt: iso(now),
      nextAttemptAt: iso(now + DAY),
      ...more
    });
    return job;
  };

  // As after a recovery from a backup: nothing is on its way to Google.
  it.each(PATHS)(
    'is asked about when no job of the clinic waits, %s',
    async (_, time) => {
      await older(time);
      await sync();
      expect(await openCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: time }
      ]);
    }
  );

  it.each(PATHS)(
    'is asked about when it is read after the job was given up, %s',
    async (_, time) => {
      await older(time);
      await moved('dead_letter', { needsOperator: true });
      await sync();
      expect(await openCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: time }
      ]);
    }
  );

  it.each(PATHS)(
    'is on the list of what was not sent when it was read before the job was given up, %s',
    async (_, time) => {
      await older(time);
      const job = await moved('pending');
      await sync();
      expect(await openCards()).toEqual([]);
      await job.update({ status: 'dead_letter', needsOperator: true });
      await sync(DAY);
      expect(await openCards()).toEqual([]);
      expect(await notDelivered()).toEqual([APPOINTMENT]);
    }
  );

  // A reminder is another event of the same visit, and its job counts here as
  // one of the visit. Then nobody is asked, but the visit's own job was given up
  // before, or the event would say the time of the booking.
  it.each(PATHS)(
    'is on that list when only a reminder of the visit waits, %s',
    async (_, time) => {
      await older(time);
      await booking().update({ status: 'completed' });
      await moved('dead_letter', { needsOperator: true });
      await db
        .collection(OUTBOX_COLLECTION)
        .doc('outbox_followup_moved')
        .set({
          appointmentId: APPOINTMENT,
          followUpSourceId: APPOINTMENT,
          correlationId: 'corr_followup',
          causationId: 'audit_followup',
          idempotencyKey: calendarEventIdForFollowUp(APPOINTMENT),
          appointmentStatus: 'follow_up_required',
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 1,
          createdAt: iso(now),
          nextAttemptAt: iso(now + DAY)
        });
      await sync();
      expect(await openCards()).toEqual([]);
      expect(await notDelivered()).toEqual([APPOINTMENT]);
    }
  );
});
