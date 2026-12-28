import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  type DocumentReference,
  type Firestore
} from 'firebase-admin/firestore';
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

import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { syntheticOpenMaintenanceControl } from '../helpers/synthetic-maintenance.js';

// A booking the clinic adopted is deleted or moved in Google: staff always get
// to decide, no reconciliation answers for them, and what they keep must reach
// the event they typed by hand, whatever marker it carries.
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('test')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-01T00:00:00.000Z';
const WORKER = 'worker@synthetic.invalid';
// An event id Google documents for insert: a-v and 0-9 only.
const EVENT_ID = 'handmade0001';
const OTHER_EVENT_ID = 'handmade0002';
/** One day of a repeating event; Google's rule for new ids has no `_`. */
const SERIES_EVENT_ID = 'series0001_20260902t040000z';
const TITLE = '[預約] A17｜初診｜止鼾';
const NOON = '2026-09-02T04:00:00.000Z';
const HALF_PAST_NOON = '2026-09-02T04:30:00.000Z';
const ONE_PM = '2026-09-02T05:00:00.000Z';
const HALF_PAST_ONE = '2026-09-02T05:30:00.000Z';
const THREE_PM = '2026-09-02T07:00:00.000Z';
const HALF_PAST_THREE = '2026-09-02T07:30:00.000Z';
const COLLECTIONS = [
  'calendar_pilot_configuration',
  'calendar_pilot_sources',
  'calendar_pilot_patients',
  'calendar_pilot_candidates',
  'calendar_pilot_mirrors',
  'calendar_pilot_projections',
  'calendar_pilot_availability_blocks',
  'calendar_pilot_appointments',
  'calendar_pilot_patient_guards',
  'calendar_pilot_idempotency',
  'calendar_pilot_audit_events',
  'calendar_pilot_outbox',
  'appointments',
  'schedules',
  'audit_events',
  'idempotency_keys'
] as const;

type GoogleEvent = Record<string, unknown> & { readonly etag: string };

let app: App;
let db: Firestore;
let calendar: FirestoreCalendarPilotRepository;
/** The events of the synthetic Google calendar, by id. */
let google: Map<string, GoogleEvent>;
let revision: number;
/** Google promises only the id of a deleted event in its list. */
let listsDeletedEtags: boolean;
/** What reading an event Google no longer knows gets: 404 or 410. */
let goneStatus: number;
/** Whether Google refuses to answer a read because of its usage limit. */
let readsLimited: boolean;
/** What reading a deleted event gets instead of the event, by its id. */
let deletedReads: Map<string, () => Response>;
/** Whether Google fails to list the changes, so a run writes but never syncs. */
let syncFails: boolean;
/** Whether Google takes a write and then answers that it is unavailable. */
let writesUnanswered: boolean;
/** What the ids of the mirrors and the cards are made with. */
let pseudonymKey: string;
let now: string;

function put(id: string, change: Record<string, unknown>): GoogleEvent {
  revision += 1;
  const event = { ...google.get(id), ...change, id, etag: `"r${revision}"` };
  google.set(id, event);
  return event;
}

const markerOf = (event: GoogleEvent | undefined) =>
  (
    event?.['extendedProperties'] as
      { private?: Record<string, unknown> } | undefined
  )?.private?.['beauessenceLinkId'];
const marker = () => markerOf(google.get(EVENT_ID));

const mark = (linkId: string, id = EVENT_ID) =>
  put(id, {
    extendedProperties: { private: { beauessenceLinkId: linkId } }
  });

const time = (startsAt: string, endsAt: string) => ({
  start: { dateTime: startsAt },
  end: { dateTime: endsAt }
});

/** Insert, get, patch and list as Google answers them, ETags included. */
async function answer(
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  await Promise.resolve();
  const { pathname, searchParams } = new URL(url as string);
  const id = pathname.split('/events/')[1];
  const body = (
    init?.body === undefined ? {} : JSON.parse(init.body as string)
  ) as Record<string, unknown>;
  switch (init?.method ?? 'GET') {
    case 'POST':
      // Google documents the ids it takes for a new event, not its answer to
      // any other: here that answer is always a refusal.
      if (!/^[a-v0-9]{5,1024}$/u.test(String(body['id'])))
        return new Response(null, { status: 400 });
      return google.has(String(body['id']))
        ? new Response(null, { status: 409 })
        : Response.json(
            put(String(body['id']), {
              status: 'confirmed',
              creator: { email: WORKER },
              ...body
            })
          );
    case 'DELETE':
      if (new Headers(init?.headers).get('If-Match') !== google.get(id!)?.etag)
        return new Response(null, { status: 412 });
      put(id!, { status: 'cancelled' });
      return new Response(null, { status: 204 });
    case 'PATCH': {
      const stored = google.get(id ?? '');
      if (new Headers(init?.headers).get('If-Match') !== stored?.etag)
        return new Response(null, { status: 412 });
      // A patch merges, and null takes a field away.
      const merged = (key: string) =>
        Object.fromEntries(
          Object.entries({
            ...(stored?.[key] as object | undefined),
            ...(body[key] as object | undefined)
          }).filter(([, value]) => value !== null)
        );
      const written = put(id!, {
        ...body,
        start: merged('start'),
        end: merged('end')
      });
      return writesUnanswered
        ? new Response(null, { status: 503 })
        : Response.json(written);
    }
    default: {
      if (id === undefined) {
        const link = searchParams
          .get('privateExtendedProperty')
          ?.replace('beauessenceLinkId=', '');
        if (link === undefined && syncFails)
          return new Response(null, { status: 500 });
        return Response.json({
          items: [...google.values()]
            .filter((event) => link === undefined || markerOf(event) === link)
            .map((event) =>
              event['status'] === 'cancelled' && !listsDeletedEtags
                ? { ...event, etag: undefined }
                : event
            ),
          nextSyncToken: 'next'
        });
      }
      if (readsLimited) return new Response(null, { status: 429 });
      const event = google.get(id);
      if (event?.['status'] === 'cancelled' && deletedReads.has(id))
        return deletedReads.get(id)!();
      return event === undefined
        ? new Response(null, { status: goneStatus })
        : Response.json(event);
    }
  }
}

const runtime = () =>
  new CalendarPilotRuntime(
    db,
    {
      CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_PSEUDONYM_KEY: pseudonymKey,
      CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: WORKER,
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
    },
    () => now,
    syntheticOpenMaintenanceControl()
  );
const run = () => runtime().run(now);

/** One whole reconciliation: does Google say what the clinic keeps? */
async function reconcile(): Promise<boolean> {
  for (let round = 0; round < 20; round += 1) {
    const result = await runtime().runReconciliationRound();
    if ('state' in result && result.state?.phase === 'complete')
      return result.converged;
  }
  throw new Error('Synthetic reconciliation did not complete.');
}

/** The worker syncs and then reconciles, every five minutes. */
async function round(): Promise<boolean> {
  await run();
  return reconcile();
}

/** The jobs of a run reach Google, and then the changes cannot be listed. */
async function runWithoutSync(): Promise<void> {
  syncFails = true;
  await expect(run()).rejects.toThrow();
  syncFails = false;
}

const cards = async () =>
  (await db.collection('calendar_pilot_candidates').get()).docs.map(
    (document) => document.data()
  );

const openCards = async () =>
  (
    await db
      .collection('calendar_pilot_candidates')
      .where('status', 'in', ['pending', 'conflict', 'unmatched'])
      .get()
  ).docs.map((document) => document.data());

async function decide(
  kind: string,
  action: 'accept' | 'reject' | 'resolve_system'
) {
  const card = (await openCards()).find((data) => data['kind'] === kind);
  expect(card).toBeDefined();
  return press(card, action);
}

function press(
  card: Record<string, unknown> | undefined,
  action: 'accept' | 'reject' | 'resolve_system'
) {
  return calendar.reviewCandidate({
    candidateId: String(card?.['candidateId']),
    action,
    expectedVersion: Number(card?.['expectedVersion']),
    idempotencyKey: `${action}_${String(card?.['candidateId'])}`,
    actorId: 'manager_001',
    actorRole: 'manager',
    occurredAt: NOW
  });
}

const conflicts = async () =>
  (
    await db
      .collection('calendar_pilot_audit_events')
      .where('action', '==', 'calendar_reconciliation_conflict')
      .get()
  ).size;

/** Every request so far that could change the Google calendar. */
const googleWrites = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET').length;

const restoreJobDocuments = async () =>
  (
    await db
      .collection('calendar_pilot_outbox')
      .where('kind', '==', 'calendar_projection_restore')
      .get()
  ).docs;
const restoreJobs = async () =>
  (await restoreJobDocuments()).map((document) => document.data());

/** Staff type the booking in Google and the clinic adopts it. */
async function adopt(oldMarker?: string, id = EVENT_ID): Promise<string> {
  put(id, {
    status: 'confirmed',
    summary: TITLE,
    ...time(NOON, HALF_PAST_NOON)
  });
  if (oldMarker !== undefined) mark(oldMarker, id);
  await run();
  const adopted = await decide('create_appointment', 'accept');
  return adopted.projection?.projectionId ?? '';
}

/** The clinic has published opening hours, so a busy time can close some. */
const publishSchedule = () =>
  db
    .collection('schedules')
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: NOW,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [],
        dateExceptions: []
      }
    });
const closures = async () =>
  (
    (await db.collection('schedules').doc('current').get()).data() as {
      schedule: { closures?: readonly { startsAt?: unknown }[] };
    }
  ).schedule.closures ?? [];

/** Staff type a busy time in Google and the clinic closes it. */
async function closeTime(id = EVENT_ID): Promise<void> {
  await publishSchedule();
  put(id, {
    status: 'confirmed',
    summary: '[忙碌] 會議',
    ...time(NOON, HALF_PAST_NOON)
  });
  await run();
  await decide('create_block', 'accept');
}

const remove = (id: string) => put(id, { status: 'cancelled' });
const bringBack = (id: string) => put(id, { status: 'confirmed' });

const booking = async (appointmentId: string) =>
  (
    await db.collection('calendar_pilot_appointments').doc(appointmentId).get()
  ).data();

async function reschedule(
  appointmentId: string,
  startsAt: string,
  expectedVersion: number
) {
  await calendar.rescheduleSyntheticAppointment(appointmentId, {
    startsAt,
    idempotencyKey: `reschedule_000${expectedVersion}`,
    expectedVersion,
    actorId: 'manager_001',
    occurredAt: NOW
  });
}

/** Another live booking, whose id a marker may name. */
const seedOther = () =>
  db.collection('calendar_pilot_appointments').doc('other_001').set({
    appointmentId: 'other_001',
    patientCode: 'A18',
    bookingKind: 'initial',
    serviceId: 'service_snoring',
    startsAt: THREE_PM,
    endsAt: HALF_PAST_THREE,
    status: 'confirmed',
    version: 1
  });

/** Moved in Google to a time nobody adopted, then deleted there. */
async function adoptThenKeepAfterDeletion(oldMarker?: string, id = EVENT_ID) {
  const appointmentId = await adopt(oldMarker, id);
  put(id, time(THREE_PM, HALF_PAST_THREE));
  await run();
  remove(id);
  await run();
  await decide('cancel_appointment', 'reject');
  return appointmentId;
}

/** Moved by the clinic and in Google; staff keep the clinic's time. */
async function bothSidesMoved(oldMarker?: string, id = EVENT_ID) {
  const appointmentId = await adopt(oldMarker, id);
  await reschedule(appointmentId, ONE_PM, 1);
  put(id, time(THREE_PM, HALF_PAST_THREE));
  await run();
  expect(await openCards()).toMatchObject([
    { kind: 'conflict', startsAt: THREE_PM, before: { startsAt: ONE_PM } }
  ]);
  await decide('conflict', 'resolve_system');
  return appointmentId;
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'restore-marker'
  );
  db = getFirestore(app);
  calendar = new FirestoreCalendarPilotRepository(db);
});

async function wipe(): Promise<void> {
  for (const collection of COLLECTIONS) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

beforeEach(async () => {
  await wipe();
  google = new Map();
  revision = 0;
  listsDeletedEtags = true;
  goneStatus = 404;
  deletedReads = new Map();
  pseudonymKey = 'p'.repeat(32);
  now = NOW;
  syncFails = false;
  readsLimited = false;
  writesUnanswered = false;
  vi.stubGlobal('fetch', vi.fn(answer));
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: C1_SYNTHETIC_CALENDAR_SOURCE_ID,
    version: 1,
    expiresAt: '2026-12-31T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    health: 'healthy'
  });
  await db
    .collection('calendar_pilot_sources')
    .doc(C1_SYNTHETIC_CALENDAR_SOURCE_ID)
    .set({ displayName: 'synthetic source' });
  await db.collection('calendar_pilot_patients').doc('A17').set({
    enabled: true
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

describe('deleting the Google event of an adopted booking', () => {
  const deletionCard = {
    kind: 'cancel_appointment',
    status: 'pending',
    displayLabel: 'A17，初診，止鼾',
    startsAt: NOON,
    endsAt: HALF_PAST_NOON,
    before: { startsAt: NOON, endsAt: HALF_PAST_NOON }
  };

  it.each([
    ['nobody touched since', undefined],
    ['was moved first', time(THREE_PM, HALF_PAST_THREE)],
    ['was renamed first', { summary: '老師開會' }],
    ['was turned into a busy time first', { summary: '[忙碌] 會議' }]
  ])(
    'asks staff once when the event %s, and writes back what they keep',
    async (_, change) => {
      const appointmentId = await adopt();
      if (change !== undefined) {
        put(EVENT_ID, change);
        await run();
      }
      remove(EVENT_ID);
      await run();
      // Reading the same deletion again adds nothing.
      await run();
      expect(await openCards()).toMatchObject([
        { ...deletionCard, appointmentId }
      ]);

      await decide('cancel_appointment', 'reject');
      await expect(run()).resolves.toMatchObject({
        processedJobs: 1,
        failedJobs: 0
      });
      expect(google.get(EVENT_ID)).toMatchObject({
        status: 'confirmed',
        summary: TITLE,
        start: { dateTime: NOON },
        end: { dateTime: HALF_PAST_NOON }
      });
      expect(marker()).toBe(appointmentId);
      await run();
      expect(await openCards()).toEqual([]);
      expect(await booking(appointmentId)).toMatchObject({
        status: 'confirmed'
      });
    }
  );

  it('names the booking, not the days, when the event was made all-day first', async () => {
    await adopt();
    put(EVENT_ID, {
      start: { date: '2026-09-02' },
      end: { date: '2026-09-03' }
    });
    await run();
    expect(await openCards()).toMatchObject([
      { allDay: { startDate: '2026-09-02' }, startsAt: null }
    ]);
    remove(EVENT_ID);
    await run();
    const open = await openCards();
    expect(open).toMatchObject([deletionCard]);
    expect(open[0]).not.toHaveProperty('allDay');

    await decide('cancel_appointment', 'reject');
    await run();
    expect(google.get(EVENT_ID)).toMatchObject({
      status: 'confirmed',
      start: { dateTime: NOON },
      end: { dateTime: HALF_PAST_NOON }
    });
    expect(google.get(EVENT_ID)?.['start']).not.toHaveProperty('date');
    expect(await openCards()).toEqual([]);
  });

  it('cancels the booking when staff agree, and does not ask again', async () => {
    const appointmentId = await adopt();
    remove(EVENT_ID);
    await run();
    await decide('cancel_appointment', 'accept');

    expect(await booking(appointmentId)).toMatchObject({ status: 'cancelled' });
    expect(
      (await db.collection('calendar_pilot_availability_blocks').get()).size
    ).toBe(0);
    await run();
    // Google may give a deleted event a new version.
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toEqual([]);
    expect(google.get(EVENT_ID)).toMatchObject({ status: 'cancelled' });
    expect(await restoreJobs()).toEqual([]);
  });

  it('says nothing about a booking the clinic cancelled itself', async () => {
    const appointmentId = await adopt();
    await calendar.cancelSyntheticAppointment(appointmentId, {
      idempotencyKey: 'cancel_0001',
      expectedVersion: 1,
      actorId: 'manager_001',
      occurredAt: NOW
    });
    await run();
    for (const id of [...google.keys()]) remove(id);
    await run();
    expect(await openCards()).toEqual([]);
  });

  it('asks about the typed event even when the clinic moved to one of ours', async () => {
    const appointmentId = await adopt();
    await reschedule(appointmentId, ONE_PM, 1);
    await run();
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([
      {
        kind: 'cancel_appointment',
        appointmentId,
        startsAt: ONE_PM,
        endsAt: HALF_PAST_ONE
      }
    ]);
  });
});

describe('keeping a booking whose Google event was deleted', () => {
  it.each([
    ['no marker', undefined],
    ['the marker of a record that is gone', 'released_busy_001']
  ])('brings back an event with %s', async (_, oldMarker) => {
    const appointmentId = await adoptThenKeepAfterDeletion(oldMarker);
    await expect(run()).resolves.toMatchObject({
      processedJobs: 1,
      failedJobs: 0
    });

    expect(google.get(EVENT_ID)).toMatchObject({
      status: 'confirmed',
      summary: TITLE,
      start: { dateTime: NOON },
      end: { dateTime: HALF_PAST_NOON }
    });
    expect(marker()).toBe(appointmentId);
    expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
    // The event that came back is the booking's own, not a new one.
    expect(await openCards()).toEqual([]);
  });

  describe('when Google lists the deletion without a version', () => {
    beforeEach(() => {
      listsDeletedEtags = false;
    });

    it('brings the event back', async () => {
      await adoptThenKeepAfterDeletion();
      await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

      expect(google.get(EVENT_ID)).toMatchObject({
        status: 'confirmed',
        start: { dateTime: NOON }
      });
      expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
      expect(await openCards()).toEqual([]);
    });

    it('leaves the event alone when somebody brought it back at another time', async () => {
      await adoptThenKeepAfterDeletion();
      const before = put(EVENT_ID, {
        status: 'confirmed',
        ...time(THREE_PM, HALF_PAST_THREE)
      });
      await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

      expect(google.get(EVENT_ID)).toEqual(before);
      expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
      expect(await openCards()).toMatchObject([
        { kind: 'update_appointment', startsAt: THREE_PM }
      ]);
    });
  });

  it('never writes to an event that another live booking is marked on', async () => {
    await adoptThenKeepAfterDeletion();
    await seedOther();
    // Still the version staff decided on, so only the marker stops the write.
    const { etag } = google.get(EVENT_ID)!;
    const before = { ...mark('other_001'), etag };
    google.set(EVENT_ID, before);
    await expect(run()).resolves.toMatchObject({ failedJobs: 1 });

    expect(google.get(EVENT_ID)).toEqual(before);
    expect(await restoreJobs()).toMatchObject([{ status: 'dead_letter' }]);
  });

  it.each([
    ['its own marker', true],
    ['no marker', false]
  ])(
    'leaves an event with %s alone that somebody already brought back',
    async (_, own) => {
      const appointmentId = await adoptThenKeepAfterDeletion();
      if (own) mark(appointmentId);
      const before = put(EVENT_ID, {
        status: 'confirmed',
        ...time(THREE_PM, HALF_PAST_THREE)
      });
      await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

      expect(google.get(EVENT_ID)).toEqual(before);
      expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
      // Staff see the new time instead of losing it, as a move of the booking
      // they kept and not as a booking to add.
      expect(await openCards()).toMatchObject([
        {
          kind: 'update_appointment',
          appointmentId,
          startsAt: THREE_PM,
          before: { startsAt: NOON }
        }
      ]);
      await decide('update_appointment', 'reject');
      await run();
      expect(google.get(EVENT_ID)).toMatchObject({
        start: { dateTime: NOON },
        end: { dateTime: HALF_PAST_NOON }
      });
      expect(await openCards()).toEqual([]);
    }
  );

  it('asks about a booking to add when staff had agreed to the deletion', async () => {
    await adopt();
    remove(EVENT_ID);
    await run();
    await decide('cancel_appointment', 'accept');
    put(EVENT_ID, {
      status: 'confirmed',
      ...time(THREE_PM, HALF_PAST_THREE)
    });
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'create_appointment', startsAt: THREE_PM }
    ]);
  });
});

describe('keeping the clinic time after both sides moved a booking', () => {
  it.each([
    ['no marker', undefined],
    ['the marker of a record that is gone', 'released_busy_001']
  ])('writes it to an event with %s', async (_, oldMarker) => {
    const appointmentId = await bothSidesMoved(oldMarker);
    await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

    expect(google.get(EVENT_ID)).toMatchObject({
      status: 'confirmed',
      summary: TITLE,
      start: { dateTime: ONE_PM },
      end: { dateTime: HALF_PAST_ONE }
    });
    expect(marker()).toBe(appointmentId);
  });

  it('does not write over a time that was changed in Google afterwards', async () => {
    await bothSidesMoved();
    const before = put(EVENT_ID, time(NOON, HALF_PAST_NOON));
    await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

    expect(google.get(EVENT_ID)).toEqual(before);
    expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
    expect(await openCards()).toMatchObject([
      { kind: 'conflict', startsAt: NOON }
    ]);
  });

  it.each([
    ['no marker', undefined],
    ['the marker of a record that is gone', 'released_busy_001'],
    ['its own marker', 'own']
  ])(
    'leaves an event with %s deleted when that happened afterwards',
    async (_, oldMarker) => {
      const own = oldMarker === 'own';
      const appointmentId = await bothSidesMoved(own ? undefined : oldMarker);
      if (own) mark(appointmentId);
      const before = put(EVENT_ID, { status: 'cancelled' });
      await expect(run()).resolves.toMatchObject({ failedJobs: 0 });
      await run();

      expect(google.get(EVENT_ID)).toEqual(before);
      expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
      expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
    }
  );
});

describe('writing back to one day of a repeating event', () => {
  it.each([
    ['with', true],
    ['without', false]
  ])(
    'brings it back after a deletion listed %s its version',
    async (_, listed) => {
      listsDeletedEtags = listed;
      const appointmentId = await adoptThenKeepAfterDeletion(
        undefined,
        SERIES_EVENT_ID
      );
      await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

      expect(google.get(SERIES_EVENT_ID)).toMatchObject({
        status: 'confirmed',
        summary: TITLE,
        start: { dateTime: NOON },
        end: { dateTime: HALF_PAST_NOON }
      });
      expect(markerOf(google.get(SERIES_EVENT_ID))).toBe(appointmentId);
      expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
      expect(google.size).toBe(1);
      expect(await openCards()).toEqual([]);
    }
  );

  it('writes the clinic time to it after both sides moved the booking', async () => {
    const appointmentId = await bothSidesMoved(undefined, SERIES_EVENT_ID);
    await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

    expect(google.get(SERIES_EVENT_ID)).toMatchObject({
      status: 'confirmed',
      start: { dateTime: ONE_PM },
      end: { dateTime: HALF_PAST_ONE }
    });
    expect(markerOf(google.get(SERIES_EVENT_ID))).toBe(appointmentId);
    expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
    expect(await openCards()).toEqual([]);
  });

  it('makes it a busy time when staff say so', async () => {
    await db
      .collection('schedules')
      .doc('current')
      .set({
        schemaVersion: 1,
        publishedVersion: 1,
        publishedAt: NOW,
        schedule: {
          timeZone: 'Asia/Taipei',
          weeklyAvailability: [],
          dateExceptions: []
        }
      });
    put(SERIES_EVENT_ID, {
      status: 'confirmed',
      summary: '[忙碌] 老師開會',
      recurringEventId: 'series0001',
      ...time(NOON, HALF_PAST_NOON)
    });
    await run();
    const [card] = await openCards();
    expect(card).toMatchObject({ kind: 'invalid_format' });
    await calendar.correctCandidate({
      candidateId: String(card?.['candidateId']),
      expectedVersion: Number(card?.['expectedVersion']),
      idempotencyKey: 'series_busy_0001',
      actorId: 'manager_001',
      actorRole: 'manager',
      occurredAt: NOW,
      kind: 'busy',
      busyReason: 'meeting',
      timeRange: { kind: 'timed', startsAt: NOON, endsAt: HALF_PAST_NOON }
    });
    await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

    expect(google.get(SERIES_EVENT_ID)).toMatchObject({
      status: 'confirmed',
      summary: '[忙碌] 會議',
      start: { dateTime: NOON },
      end: { dateTime: HALF_PAST_NOON }
    });
    expect(google.size).toBe(1);
    expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
    expect(await openCards()).toEqual([]);
  });
});

describe('writing back an event that Google no longer knows', () => {
  it.each([404, 410])('adds it again after a %i', async (status) => {
    goneStatus = status;
    const appointmentId = await adoptThenKeepAfterDeletion();
    google.delete(EVENT_ID);
    await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

    expect([...google.keys()]).toEqual([EVENT_ID]);
    expect(google.get(EVENT_ID)).toMatchObject({
      status: 'confirmed',
      summary: TITLE,
      start: { dateTime: NOON },
      end: { dateTime: HALF_PAST_NOON }
    });
    expect(marker()).toBe(appointmentId);
    expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
    expect(await openCards()).toEqual([]);
  });
});

describe('writing back again after the worker stopped halfway', () => {
  it.each([
    ['its own id', EVENT_ID],
    ['the id of one day of a repeating event', SERIES_EVENT_ID]
  ])(
    'takes what it wrote for its own, not for a change in Google: %s',
    async (_, id) => {
      const appointmentId = await adoptThenKeepAfterDeletion(undefined, id);
      // Google took the write; the worker never got to record it.
      mark(appointmentId, id);
      const written = put(id, {
        status: 'confirmed',
        summary: TITLE,
        transparency: 'opaque',
        ...time(NOON, HALF_PAST_NOON)
      });
      const [job] = (
        await db
          .collection('calendar_pilot_outbox')
          .where('kind', '==', 'calendar_projection_restore')
          .get()
      ).docs;
      await job!.ref.update({
        status: 'processing',
        leaseOwner: 'stopped_worker',
        leaseExpiresAt: '2026-08-31T23:00:00.000Z'
      });
      await expect(run()).resolves.toMatchObject({ failedJobs: 0 });

      expect([...google.values()]).toEqual([written]);
      expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);
      expect(await openCards()).toEqual([]);
    }
  );
});

describe.each([
  ['with', true],
  ['without', false]
])('deleting an event again, listed %s its version', (_, listed) => {
  beforeEach(() => {
    listsDeletedEtags = listed;
  });

  /** One card to decide, and Google left as it is until somebody does. */
  async function asksAgain(kind: string): Promise<void> {
    const event = google.get(EVENT_ID);
    const writes = googleWrites();
    await round();
    expect(await openCards()).toMatchObject([{ kind, status: 'pending' }]);
    // Reading the same deletion again adds nothing.
    const all = await cards();
    await round();
    expect(await cards()).toEqual(all);
    expect(google.get(EVENT_ID)).toEqual(event);
    expect(googleWrites()).toBe(writes);
  }

  it('asks again every time after somebody brought it back', async () => {
    const appointmentId = await adopt();
    for (let time = 1; time <= 3; time += 1) {
      remove(EVENT_ID);
      await asksAgain('cancel_appointment');
      expect(await openCards()).toMatchObject([{ appointmentId }]);
      bringBack(EVENT_ID);
      await run();
      expect(await openCards()).toEqual([]);
    }
  });

  it('asks again after staff kept the booking', async () => {
    const appointmentId = await adopt();
    remove(EVENT_ID);
    await run();
    await decide('cancel_appointment', 'reject');
    await run();
    expect(google.get(EVENT_ID)).toMatchObject({ status: 'confirmed' });
    expect(await openCards()).toEqual([]);

    remove(EVENT_ID);
    await asksAgain('cancel_appointment');
    // What staff decided the first time stays on record.
    expect(
      (await cards())
        .filter((card) => card['kind'] === 'cancel_appointment')
        .map((card) => card['status'] as string)
        .sort()
    ).toEqual(['pending', 'rejected']);
    await decide('cancel_appointment', 'accept');
    expect(await booking(appointmentId)).toMatchObject({ status: 'cancelled' });
  });

  it('asks again even when the clinic wrote it back and could not sync', async () => {
    await adopt();
    remove(EVENT_ID);
    await run();
    await decide('cancel_appointment', 'reject');
    await runWithoutSync();
    expect(google.get(EVENT_ID)).toMatchObject({ status: 'confirmed' });

    remove(EVENT_ID);
    await asksAgain('cancel_appointment');
  });

  describe('after the clinic wrote it back, whichever way it did', () => {
    /** Adopted, deleted in Google, and staff keep the booking. */
    async function keptAfterDeletion(): Promise<void> {
      await adopt();
      remove(EVENT_ID);
      await run();
      await decide('cancel_appointment', 'reject');
    }

    /** Deleted again before a sync; the first decision must not undo it. */
    async function deletedAgain(): Promise<void> {
      expect(google.get(EVENT_ID)).toMatchObject({ status: 'confirmed' });
      remove(EVENT_ID);
      for (const job of await restoreJobDocuments())
        await job.ref.update({ nextAttemptAt: null });
      await asksAgain('cancel_appointment');
    }

    it('the reconciliation did, while the job waited for the usage limit', async () => {
      await keptAfterDeletion();
      readsLimited = true;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        await run();
        const [job] = await restoreJobDocuments();
        expect(job!.data()).toMatchObject({ status: 'pending' });
        await job!.ref.update({ nextAttemptAt: null });
      }
      readsLimited = false;
      await reconcile();
      await deletedAgain();
      expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
    });

    it('the reconciliation did, right after staff decided', async () => {
      // The round had already taken its jobs when staff decided.
      await keptAfterDeletion();
      await reconcile();
      await deletedAgain();
      expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
    });

    it('the job did, but Google never confirmed it', async () => {
      await keptAfterDeletion();
      writesUnanswered = true;
      syncFails = true;
      await expect(run()).rejects.toThrow();
      writesUnanswered = false;
      syncFails = false;
      // The worker that may still be writing is given up later.
      await db.collection('calendar_pilot_configuration').doc('active').update({
        workerLeaseOwner: null,
        workerLeaseExpiresAt: null,
        workerLeaseAcquiredAt: null
      });
      expect(await restoreJobs()).toMatchObject([
        { status: 'failed', lastErrorCode: 'needs_reconcile' }
      ]);
      await deletedAgain();
    });

    it('the reconciliation did, for a deletion an earlier version passed over', async () => {
      await adopt();
      remove(EVENT_ID);
      await run();
      const [card] = (
        await db.collection('calendar_pilot_candidates').get()
      ).docs.filter((document) => document.data()['status'] === 'pending');
      await card!.ref.delete();
      if (!listed) {
        const mirrors = await db.collection('calendar_pilot_mirrors').get();
        await mirrors.docs[0]!.ref.update({ etag: `cancelled:${EVENT_ID}` });
      }
      await reconcile();
      await deletedAgain();
    });
  });

  it('asks again about a busy time staff kept closed', async () => {
    await closeTime();
    remove(EVENT_ID);
    await run();
    await decide('release_block', 'reject');
    bringBack(EVENT_ID);
    await run();
    expect(await openCards()).toEqual([]);

    remove(EVENT_ID);
    await asksAgain('release_block');
  });
});

describe('a deletion that Google lists without a version', () => {
  beforeEach(() => {
    listsDeletedEtags = false;
  });

  it('is still written back when it was stored before versions were told apart', async () => {
    const appointmentId = await adopt();
    remove(EVENT_ID);
    await run();
    await decide('cancel_appointment', 'reject');
    const stored = { etag: `cancelled:${EVENT_ID}` };
    const [mirror] = (await db.collection('calendar_pilot_mirrors').get()).docs;
    const [job] = (
      await db
        .collection('calendar_pilot_outbox')
        .where('kind', '==', 'calendar_projection_restore')
        .get()
    ).docs;
    expect(mirror!.data()['etag']).not.toBe(stored.etag);
    await mirror!.ref.update(stored);
    await job!.ref.update({ expectedEtag: stored.etag });
    await expect(run()).resolves.toMatchObject({
      processedJobs: 1,
      failedJobs: 0
    });
    expect(google.get(EVENT_ID)).toMatchObject({ status: 'confirmed' });
    expect(marker()).toBe(appointmentId);
    expect(await restoreJobs()).toMatchObject([{ status: 'completed' }]);

    remove(EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
  });

  it('stays the same one for a card stored before versions were told apart', async () => {
    await adopt();
    remove(EVENT_ID);
    await run();
    const [mirror] = (await db.collection('calendar_pilot_mirrors').get()).docs;
    await mirror!.ref.update({ etag: `cancelled:${EVENT_ID}` });
    const all = await cards();
    await run();
    expect(await cards()).toEqual(all);
  });

  it('is not undone by what staff decided about an earlier one', async () => {
    await adopt();
    remove(EVENT_ID);
    await run();
    await decide('cancel_appointment', 'reject');
    readsLimited = true;
    await run();
    readsLimited = false;
    expect(await restoreJobs()).toMatchObject([{ status: 'pending' }]);
    // Meanwhile somebody brings it back and deletes it again.
    bringBack(EVENT_ID);
    await run();
    const event = remove(EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);

    const [job] = (
      await db
        .collection('calendar_pilot_outbox')
        .where('kind', '==', 'calendar_projection_restore')
        .get()
    ).docs;
    await job!.ref.update({ nextAttemptAt: null });
    await expect(run()).resolves.toMatchObject({
      processedJobs: 1,
      failedJobs: 0
    });
    expect(await restoreJobs()).toMatchObject([{ status: 'superseded' }]);
    expect(google.get(EVENT_ID)).toEqual(event);
    expect(await openCards()).toMatchObject([{ kind: 'cancel_appointment' }]);
  });
});

describe('a busy time staff opened again after its event was deleted', () => {
  const noVersion = { id: EVENT_ID, status: 'cancelled' };
  it.each<[string, (() => Response) | undefined]>([
    ['a 404', () => new Response(null, { status: 404 })],
    ['a 410', () => new Response(null, { status: 410 })],
    ['no version', () => Response.json(noVersion)],
    ['its version, after a card from before versions were read', undefined]
  ])(
    'is not asked about again when reading the deleted event gets %s',
    async (_, answered) => {
      listsDeletedEtags = false;
      await closeTime();
      deletedReads.set(
        EVENT_ID,
        answered ?? (() => new Response(null, { status: 404 }))
      );
      remove(EVENT_ID);
      await run();
      if (answered === undefined) {
        deletedReads.clear();
        const stored = { etag: `cancelled:${EVENT_ID}` };
        const mirrors = await db.collection('calendar_pilot_mirrors').get();
        await mirrors.docs[0]!.ref.update(stored);
        const open = await db
          .collection('calendar_pilot_candidates')
          .where('kind', '==', 'release_block')
          .get();
        await open.docs[0]!.ref.update({ expectedEtag: stored.etag });
      }
      await decide('release_block', 'accept');
      expect(await closures()).toEqual([]);
      const all = await cards();

      await run();
      await run();
      expect(await openCards()).toEqual([]);
      expect(await cards()).toEqual(all);

      // Nor when Google lists it with its version from then on.
      listsDeletedEtags = true;
      await run();
      expect(await openCards()).toEqual([]);
      expect(await cards()).toEqual(all);

      // Back in Google it is a new time to close.
      bringBack(EVENT_ID);
      await run();
      expect(await openCards()).toMatchObject([{ kind: 'create_block' }]);
    }
  );
});

describe('one deleted event that Google does not let us read', () => {
  const BUSY_EVENT_ID = OTHER_EVENT_ID;
  const refused = (reason: string) =>
    Response.json({ error: { errors: [{ reason }] } }, { status: 403 });

  /** Both are deleted, and only the first cannot be read. */
  async function bothDeleted(answered: () => Response): Promise<void> {
    listsDeletedEtags = false;
    await adopt();
    put(EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
    await run();
    await decide('update_appointment', 'accept');
    await run();
    await closeTime(BUSY_EVENT_ID);
    remove(EVENT_ID);
    remove(BUSY_EVENT_ID);
    deletedReads.set(EVENT_ID, answered);
  }
  const kinds = async () =>
    (await openCards()).map((card) => String(card['kind'])).sort();

  it.each([
    ['a 403 about the event', () => refused('forbidden')],
    ['a 400', () => new Response(null, { status: 400 })]
  ])('is asked about without its version after %s', async (_, answered) => {
    await bothDeleted(answered);
    await run();
    expect(await kinds()).toEqual(['cancel_appointment', 'release_block']);
  });

  it.each([
    ['a 403 for the usage limit', () => refused('rateLimitExceeded')],
    ['a 429', () => new Response(null, { status: 429 })],
    ['a 500', () => new Response(null, { status: 500 })],
    ['an unreadable answer', () => new Response('{', { status: 200 })]
  ])('waits for the next sync after %s', async (_, answered) => {
    await bothDeleted(answered);
    await expect(run()).rejects.toThrow();
    expect(await kinds()).toEqual([]);

    deletedReads.clear();
    await run();
    expect(await kinds()).toEqual(['cancel_appointment', 'release_block']);
  });
});

describe('a deletion that Google shows us now and then', () => {
  const answers = [404, 410, 400, 403] as const;
  const shown = [
    ['a booking', 'cancel_appointment', () => adopt()],
    ['a busy time', 'release_block', () => closeTime()]
  ] as const;

  it.each(
    shown.flatMap(([what, kind, keep]) =>
      answers.map((status) => [what, status, kind, keep] as const)
    )
  )('leaves one card about %s after a %i', async (_, status, kind, keep) => {
    listsDeletedEtags = false;
    await keep();
    remove(EVENT_ID);
    await run();
    const [first] = await openCards();
    expect(first).toMatchObject({ kind });

    // Not read once, it may be another deletion: a new card replaces that one.
    deletedReads.set(EVENT_ID, () => new Response(null, { status }));
    await run();
    const second = await openCards();
    expect(second).toMatchObject([{ kind }]);
    expect(second[0]!['candidateId']).not.toBe(first!['candidateId']);
    // Shown as before, on the next day as well, it is the same one.
    deletedReads.clear();
    await run();
    await run();
    expect(await openCards()).toEqual(second);

    // Staff decide it, and are not asked about it again.
    await decide(kind, 'accept');
    await run();
    expect(await openCards()).toEqual([]);
  });

  it('waits for the next sync after a 401', async () => {
    listsDeletedEtags = false;
    await adopt();
    remove(EVENT_ID);
    await run();
    const open = await openCards();
    expect(open).toHaveLength(1);
    deletedReads.set(EVENT_ID, () => new Response(null, { status: 401 }));
    await expect(run()).rejects.toThrow();
    expect(await openCards()).toEqual(open);
  });

  it('asks again when an earlier version had closed the only card', async () => {
    listsDeletedEtags = false;
    const appointmentId = await adopt();
    remove(EVENT_ID);
    await run();
    const [closed] = (
      await db
        .collection('calendar_pilot_candidates')
        .where('status', '==', 'pending')
        .get()
    ).docs;
    await closed!.ref.update({
      status: 'superseded',
      supersededReason: 'newer_event_revision'
    });
    await run();
    const open = await openCards();
    expect(open).toMatchObject([{ kind: 'cancel_appointment', appointmentId }]);
    await run();
    expect(await openCards()).toEqual(open);
  });

  it('asks again when the only card is of an earlier source generation', async () => {
    const appointmentId = await adopt();
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([{ sourceVersion: 1 }]);
    // The calendar is chosen anew, and read from the start.
    await db
      .collection('calendar_pilot_configuration')
      .doc('active')
      .update({ version: 2 });
    const [source] = (await db.collection('calendar_pilot_sources').get()).docs;
    await source!.ref.set({ displayName: 'synthetic source' });
    await run();
    expect(
      (await openCards()).filter((card) => card['sourceVersion'] === 2)
    ).toMatchObject([{ kind: 'cancel_appointment', appointmentId }]);
  });

  it('keeps a card that staff can decide when an earlier one cannot be read', async () => {
    listsDeletedEtags = false;
    const appointmentId = await adopt();
    remove(EVENT_ID);
    await run();
    const [first] = (
      await db
        .collection('calendar_pilot_candidates')
        .where('status', '==', 'pending')
        .get()
    ).docs;
    deletedReads.set(EVENT_ID, () => new Response(null, { status: 404 }));
    await run();
    await first!.ref.update({ status: '?' });
    deletedReads.clear();
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', appointmentId }
    ]);
  });
});

describe('a deletion that is listed again with another version', () => {
  const unreadableTitle = async () => {
    put(EVENT_ID, { summary: '老師開會' });
    await run();
  };
  const unreadableMirror = async () => {
    const [mirror] = (await db.collection('calendar_pilot_mirrors').get()).docs;
    await mirror!.ref.update({ parsed: 'unreadable' });
  };

  it.each([
    ['an event renamed to something unreadable', unreadableTitle, false],
    ['an event renamed to something unreadable', unreadableTitle, true],
    ['an event whose stored copy is unreadable', unreadableMirror, false],
    ['an event whose stored copy is unreadable', unreadableMirror, true]
  ])('still has one card: %s', async (_, prepare, listed) => {
    listsDeletedEtags = listed;
    const appointmentId = await adopt();
    mark(appointmentId);
    await run();
    await prepare();
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toHaveLength(1);

    listsDeletedEtags = true;
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', appointmentId }
    ]);
  });
});

describe('an event the clinic wrote but had not read back yet', () => {
  /** A booking made in the workbench; only Google knows its event so far. */
  async function written() {
    const { appointment } = await calendar.createSyntheticAppointment({
      patientCode: 'A17',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: NOON,
      idempotencyKey: 'create_0001',
      expectedVersion: 0,
      actorId: 'manager_001',
      occurredAt: NOW
    });
    await runWithoutSync();
    const [ours] = [...google.keys()];
    return { appointmentId: appointment.appointmentId, ours: ours! };
  }

  it.each([
    ['with', true],
    ['without', false]
  ])(
    'is asked about when it was deleted, listed %s its version',
    async (_, listed) => {
      listsDeletedEtags = listed;
      const { appointmentId, ours } = await written();
      const event = remove(ours);
      expect(await round()).toBe(false);
      expect(await round()).toBe(false);
      expect(await openCards()).toMatchObject([
        {
          kind: 'cancel_appointment',
          appointmentId,
          startsAt: NOON,
          before: { startsAt: NOON }
        }
      ]);
      expect(google.get(ours)).toEqual(event);
      expect(await conflicts()).toBe(0);

      await decide('cancel_appointment', 'reject');
      await round();
      expect(google.get(ours)).toMatchObject({
        status: 'confirmed',
        start: { dateTime: NOON }
      });
      expect(await openCards()).toEqual([]);
    }
  );

  it.each([
    ['accept', THREE_PM],
    ['reject', NOON]
  ] as const)(
    'is asked about as a move of the booking: %s',
    async (action, startsAt) => {
      const { appointmentId, ours } = await written();
      put(ours, time(THREE_PM, HALF_PAST_THREE));
      await round();
      expect(await openCards()).toMatchObject([
        {
          kind: 'update_appointment',
          appointmentId,
          startsAt: THREE_PM,
          before: {
            kind: 'appointment',
            displayLabel: 'A17，初診，止鼾',
            startsAt: NOON,
            endsAt: HALF_PAST_NOON
          }
        }
      ]);

      await decide('update_appointment', action);
      await round();
      expect(await booking(appointmentId)).toMatchObject({
        status: 'confirmed',
        startsAt
      });
      expect(google.get(ours)).toMatchObject({ start: { dateTime: startsAt } });
      expect(google.size).toBe(1);
      expect(await openCards()).toEqual([]);
    }
  );

  it('is asked about when it was renamed before it was read first, and is deleted', async () => {
    const { appointmentId, ours } = await written();
    put(ours, { summary: '老師開會' });
    await run();
    await decide('unmatched', 'reject');
    remove(ours);
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', appointmentId }
    ]);
  });
});

describe('another event marked with a booking that already has one', () => {
  /** The booking's own event is at noon; the other one says three o'clock. */
  async function oneMore(): Promise<string> {
    const { appointmentId } = await calendar
      .createSyntheticAppointment({
        patientCode: 'A17',
        bookingKind: 'initial',
        serviceId: 'service_snoring',
        startsAt: NOON,
        idempotencyKey: 'create_0001',
        expectedVersion: 0,
        actorId: 'manager_001',
        occurredAt: NOW
      })
      .then(({ appointment }) => appointment);
    // Written and read back.
    await run();
    await run();
    expect(await openCards()).toEqual([]);

    put(OTHER_EVENT_ID, {
      status: 'confirmed',
      summary: TITLE,
      ...time(THREE_PM, HALF_PAST_THREE)
    });
    mark(appointmentId, OTHER_EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'create_appointment', startsAt: THREE_PM, before: null }
    ]);
    return appointmentId;
  }
  /** Staff refuse it, and nothing of that reaches Google or the booking. */
  async function refuse(appointmentId: string): Promise<void> {
    const other = google.get(OTHER_EVENT_ID);
    const writes = googleWrites();
    await decide('create_appointment', 'reject');
    await round();
    expect(google.get(OTHER_EVENT_ID)).toEqual(other);
    expect(googleWrites()).toBe(writes);
    expect(await openCards()).toEqual([]);
    expect(await booking(appointmentId)).toMatchObject({
      status: 'confirmed',
      startsAt: NOON
    });
  }
  const decided = [
    ['after staff refused it', true],
    ['before staff decided', false]
  ] as const;

  it('is a booking to add, and stays at its own time when staff refuse', async () => {
    await refuse(await oneMore());
  });

  it.each(decided)(
    'is still one to add when it is moved %s',
    async (_, first) => {
      const appointmentId = await oneMore();
      if (first) await refuse(appointmentId);
      put(OTHER_EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
      await run();
      expect(await openCards()).toMatchObject([
        { kind: 'create_appointment', startsAt: ONE_PM, before: null }
      ]);
      await refuse(appointmentId);
    }
  );

  it.each(decided)(
    'takes nothing from the booking when it is deleted %s',
    async (_, first) => {
      const appointmentId = await oneMore();
      if (first) await refuse(appointmentId);
      for (const listed of [true, false]) {
        listsDeletedEtags = listed;
        remove(OTHER_EVENT_ID);
        await run();
        expect(await openCards()).toEqual([]);
      }
      expect(await booking(appointmentId)).toMatchObject({
        status: 'confirmed',
        startsAt: NOON
      });

      // Back in Google it is one to add again.
      bringBack(OTHER_EVENT_ID);
      await run();
      expect(await openCards()).toMatchObject([
        { kind: 'create_appointment', startsAt: THREE_PM, before: null }
      ]);
      await refuse(appointmentId);
    }
  );

  it('is still one to add after the clinic changed the booking', async () => {
    const appointmentId = await oneMore();
    await refuse(appointmentId);
    const mirrors = await db.collection('calendar_pilot_mirrors').get();
    await Promise.all(
      mirrors.docs.map((mirror) => mirror.ref.update({ localDirty: true }))
    );
    put(OTHER_EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'create_appointment', startsAt: ONE_PM, before: null }
    ]);
    await refuse(appointmentId);
  });

  it('leaves the deletion of the own event a question about the booking', async () => {
    const appointmentId = await oneMore();
    await refuse(appointmentId);
    const [ours] = [...google.keys()];
    remove(ours!);
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', appointmentId }
    ]);
  });

  // A copy keeps the marker, and its title may no longer say what it was.
  describe.each([
    ['is no title of ours', '老師開會', 'unmatched'],
    ['gives no treatment', '[預約] A17｜初診', 'invalid_format'],
    ['names nobody we know', '[預約] A99｜初診｜止鼾', 'invalid_format']
  ])('read first with a title that %s', (_, summary, kind) => {
    /** Staff can only close the card, and the booking keeps its event. */
    async function closedByStaff(): Promise<string> {
      const appointmentId = await adopt();
      mark(appointmentId);
      await run();
      put(OTHER_EVENT_ID, {
        ...google.get(EVENT_ID),
        summary,
        ...time(THREE_PM, HALF_PAST_THREE)
      });
      await run();
      await decide(kind, 'reject');
      return appointmentId;
    }

    it('takes nothing from the booking when it is deleted', async () => {
      const appointmentId = await closedByStaff();
      remove(OTHER_EVENT_ID);
      await run();
      expect(await openCards()).toEqual([]);
      expect(await booking(appointmentId)).toMatchObject({
        status: 'confirmed',
        startsAt: NOON
      });
    });

    it('is one to add when its title is put right and it is moved', async () => {
      await closedByStaff();
      put(OTHER_EVENT_ID, { summary: TITLE, ...time(ONE_PM, HALF_PAST_ONE) });
      await run();
      expect(await openCards()).toMatchObject([
        { kind: 'create_appointment', startsAt: ONE_PM, before: null }
      ]);
    });
  });

  it.each(['deleted', 'put right and moved'] as const)(
    'opens no closed time when it gives no reason, was refused and is %s',
    async (change) => {
      await closeTime();
      const closed = await closures();
      const [mirror] = (await db.collection('calendar_pilot_mirrors').get())
        .docs;
      put(OTHER_EVENT_ID, {
        status: 'confirmed',
        summary: '[忙碌]',
        ...time(THREE_PM, HALF_PAST_THREE)
      });
      mark(String(mirror!.data()['linkId']), OTHER_EVENT_ID);
      await run();
      await decide('invalid_format', 'reject');
      if (change === 'deleted') remove(OTHER_EVENT_ID);
      else
        put(OTHER_EVENT_ID, {
          summary: '[忙碌] 會議',
          ...time(ONE_PM, HALF_PAST_ONE)
        });
      await run();
      expect(await openCards()).toMatchObject(
        change === 'deleted'
          ? []
          : [{ kind: 'create_block', startsAt: ONE_PM, before: null }]
      );
      expect(await closures()).toEqual(closed);
    }
  );

  it('is not asked about when nobody can read the closed time, nor why it says to close one', async () => {
    await closeTime();
    const [mirror] = (await db.collection('calendar_pilot_mirrors').get()).docs;
    const linkId = String(mirror!.data()['linkId']);
    put(OTHER_EVENT_ID, {
      status: 'confirmed',
      summary: '[忙碌]',
      ...time(THREE_PM, HALF_PAST_THREE)
    });
    mark(linkId, OTHER_EVENT_ID);
    await run();
    await decide('invalid_format', 'reject');
    await db
      .collection('calendar_pilot_projections')
      .doc(linkId)
      .update({ busyReason: 'unreadable' });
    remove(OTHER_EVENT_ID);
    await run();
    expect(await openCards()).toEqual([]);
  });

  it('is not asked about when it is deleted and nobody can read what was kept of it', async () => {
    const appointmentId = await adopt();
    mark(appointmentId);
    await run();
    put(OTHER_EVENT_ID, {
      ...google.get(EVENT_ID),
      ...time(THREE_PM, HALF_PAST_THREE)
    });
    await run();
    await decide('create_appointment', 'reject');
    const mirrors = (await db.collection('calendar_pilot_mirrors').get()).docs;
    await mirrors
      .find((mirror) => mirror.data()['externalEventId'] === OTHER_EVENT_ID)!
      .ref.update({ parsed: 'unreadable' });
    remove(OTHER_EVENT_ID);
    await run();
    expect(await openCards()).toEqual([]);
  });

  it('leaves an adopted event the event of its booking when its title was spoiled', async () => {
    const appointmentId = await adopt();
    mark(appointmentId);
    await run();
    put(EVENT_ID, { summary: '[預約] A17｜初診' });
    await run();
    await decide('invalid_format', 'reject');
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', appointmentId }
    ]);
  });

  /** Staff add the event while a sync that read it as refused is running. */
  const adoptedMeanwhile = (kind: string) => {
    const syncs = FirestoreCalendarSyncRepository.prototype;
    const commit = Reflect.get(syncs, 'commitSync');
    vi.spyOn(syncs, 'commitSync').mockImplementationOnce(async function (
      this: FirestoreCalendarSyncRepository,
      changes
    ) {
      await decide(kind, 'accept');
      return commit.call(this, changes);
    });
  };

  it('asks to open the time again when it is added while its deletion is read', async () => {
    await closeTime();
    const [mirror] = (await db.collection('calendar_pilot_mirrors').get()).docs;
    put(OTHER_EVENT_ID, {
      status: 'confirmed',
      summary: '[忙碌] 會議',
      ...time(THREE_PM, HALF_PAST_THREE)
    });
    mark(String(mirror!.data()['linkId']), OTHER_EVENT_ID);
    await run();
    expect(await openCards()).toMatchObject([{ kind: 'create_block' }]);

    remove(OTHER_EVENT_ID);
    adoptedMeanwhile('create_block');
    await expect(run()).rejects.toThrow('changed before sync commit');
    expect(await closures()).toHaveLength(2);

    await run();
    expect(await openCards()).toMatchObject([
      { kind: 'release_block', before: { startsAt: THREE_PM } }
    ]);
    await decide('release_block', 'accept');
    // The time of the event it was copied from stays closed.
    expect(await closures()).toMatchObject([{ startLocalTime: '12:00' }]);
  });

  it('asks about its own booking when it is added while its deletion is read', async () => {
    const appointmentId = await oneMore();
    // Somebody else's: a synthetic patient has one booking at most.
    await db
      .collection('calendar_pilot_patients')
      .doc('A18')
      .set({ enabled: true });
    put(OTHER_EVENT_ID, { summary: TITLE.replace('A17', 'A18') });
    await run();
    remove(OTHER_EVENT_ID);
    adoptedMeanwhile('create_appointment');
    await expect(run()).rejects.toThrow('changed before sync commit');

    await run();
    const [card, ...more] = await openCards();
    expect(more).toEqual([]);
    expect(card).toMatchObject({
      kind: 'cancel_appointment',
      before: { startsAt: THREE_PM }
    });
    await decide('cancel_appointment', 'accept');
    expect(await booking(String(card?.['appointmentId']))).toMatchObject({
      patientCode: 'A18',
      status: 'cancelled'
    });
    expect(await booking(appointmentId)).toMatchObject({
      patientCode: 'A17',
      status: 'confirmed',
      startsAt: NOON
    });
  });

  const gone = (card: DocumentReference) => card.delete();
  const unreadable = (card: DocumentReference) => card.update({ status: '?' });

  describe.each([
    ['moved', 'gone', gone],
    ['deleted', 'gone', gone],
    ['moved', 'unreadable', unreadable],
    ['deleted', 'unreadable', unreadable]
  ] as const)('%s once its cards are %s', (change, _, lose) => {
    async function changed(): Promise<void> {
      const all = await db.collection('calendar_pilot_candidates').get();
      await Promise.all(all.docs.map((card) => lose(card.ref)));
      if (change === 'moved') put(OTHER_EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
      else remove(OTHER_EVENT_ID);
      await run();
    }

    it('is still one more', async () => {
      const appointmentId = await oneMore();
      await refuse(appointmentId);
      await changed();
      expect(await openCards()).toMatchObject(
        change === 'moved'
          ? [{ kind: 'create_appointment', startsAt: ONE_PM, before: null }]
          : []
      );
      expect(await booking(appointmentId)).toMatchObject({
        status: 'confirmed',
        startsAt: NOON
      });
    });

    it('is taken for the event of the booking when an earlier version stored it as such', async () => {
      const appointmentId = await oneMore();
      await refuse(appointmentId);
      const [mirror] = (
        await db
          .collection('calendar_pilot_mirrors')
          .where('externalEventId', '==', OTHER_EVENT_ID)
          .get()
      ).docs;
      await mirror!.ref.update({ linkId: appointmentId });
      await changed();
      expect(await openCards()).toMatchObject([
        {
          kind:
            change === 'moved' ? 'update_appointment' : 'cancel_appointment',
          appointmentId
        }
      ]);
    });
  });

  it.each(['moved', 'deleted'] as const)(
    'opens no busy time when it says one and is %s after staff refused it',
    async (change) => {
      await closeTime();
      const closed = await closures();
      expect(closed).toHaveLength(1);
      const [mirror] = (await db.collection('calendar_pilot_mirrors').get())
        .docs;
      put(OTHER_EVENT_ID, {
        status: 'confirmed',
        summary: '[忙碌] 會議',
        ...time(THREE_PM, HALF_PAST_THREE)
      });
      mark(String(mirror!.data()['linkId']), OTHER_EVENT_ID);
      await run();
      await decide('create_block', 'reject');

      if (change === 'moved') put(OTHER_EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
      else remove(OTHER_EVENT_ID);
      await run();
      expect(await openCards()).toMatchObject(
        change === 'moved' ? [{ kind: 'create_block', before: null }] : []
      );
      expect(await closures()).toEqual(closed);
    }
  );

  it('opens no busy time when it says one and the clinic cannot read what it closed', async () => {
    await publishSchedule();
    const appointmentId = await adopt();
    put(EVENT_ID, { summary: '[忙碌] 會議' });
    await run();
    await decide('update_block', 'accept');
    put(OTHER_EVENT_ID, {
      status: 'confirmed',
      summary: '[忙碌] 會議',
      ...time(THREE_PM, HALF_PAST_THREE)
    });
    mark(appointmentId, OTHER_EVENT_ID);
    await run();
    await decide('create_block', 'reject');
    await db
      .collection('calendar_pilot_projections')
      .doc(appointmentId)
      .update({ busyReason: 'unreadable' });
    remove(OTHER_EVENT_ID);
    await run();
    expect(await openCards()).toEqual([]);
    expect(await closures()).toHaveLength(1);
  });
});

describe('an adopted event with a refused card to add it', () => {
  /** What an earlier version left when a refused deletion came back. */
  const refusedAddition = async () => {
    const [accepted] = (await db.collection('calendar_pilot_candidates').get())
      .docs;
    await db
      .collection('calendar_pilot_candidates')
      .doc('earlier_refusal')
      .set({
        ...accepted!.data(),
        candidateId: 'earlier_refusal',
        status: 'rejected'
      });
  };

  it.each([
    ['moved', 'update_appointment'],
    ['deleted', 'cancel_appointment']
  ])(
    'is still the event of its booking when it is %s',
    async (change, kind) => {
      const appointmentId = await adopt();
      await refusedAddition();
      if (change === 'moved') put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));
      else remove(EVENT_ID);
      await run();
      expect(await openCards()).toMatchObject([{ kind, appointmentId }]);
    }
  );
});

describe.each([
  ['with', true],
  ['without', false]
])(
  'deleting a busy time the clinic can no longer read, listed %s its version',
  (_, listed) => {
    beforeEach(async () => {
      listsDeletedEtags = listed;
      await publishSchedule();
    });

    /** A booking that became a busy time, whose stored copy then broke. */
    async function unreadableBusy(): Promise<string> {
      const appointmentId = await adopt();
      put(EVENT_ID, { summary: '[忙碌] 會議' });
      await run();
      await decide('update_block', 'accept');
      expect(await closures()).toHaveLength(1);
      await db
        .collection('calendar_pilot_projections')
        .doc(appointmentId)
        .update({ busyReason: 'unreadable' });
      return appointmentId;
    }

    it('asks staff to open the time again', async () => {
      const appointmentId = await unreadableBusy();
      remove(EVENT_ID);
      await run();
      await run();
      expect(await openCards()).toMatchObject([
        {
          kind: 'release_block',
          appointmentId,
          startsAt: NOON,
          endsAt: HALF_PAST_NOON
        }
      ]);
      await decide('release_block', 'accept');
      expect(await closures()).toEqual([]);
      await run();
      expect(await openCards()).toEqual([]);
    });

    it('takes it for a change of that time when it is back in Google', async () => {
      await unreadableBusy();
      remove(EVENT_ID);
      await run();
      await decide('release_block', 'reject');
      put(EVENT_ID, {
        status: 'confirmed',
        ...time(THREE_PM, HALF_PAST_THREE)
      });
      await run();
      expect(await openCards()).toMatchObject([
        { kind: 'update_block', startsAt: THREE_PM }
      ]);
    });

    it('does not let it pass unseen when the event cannot be read either', async () => {
      await unreadableBusy();
      put(EVENT_ID, { summary: '老師開會' });
      await run();
      remove(EVENT_ID);
      await run();
      await run();
      expect(await openCards()).toMatchObject([
        { kind: 'unmatched', displayLabel: 'Google 上已刪除的事件' }
      ]);
    });
  }
);

describe('a duplicate of a booking that the reconciliation removed', () => {
  it.each([
    ['first without a version', false],
    ['with another version', true]
  ])('is not asked about when it is listed again, %s', async (_, listed) => {
    listsDeletedEtags = listed;
    const appointmentId = await adopt();
    await reschedule(appointmentId, ONE_PM, 1);
    await runWithoutSync();
    expect(google.size).toBe(2);
    await reconcile();
    await reconcile();
    const [, ours] = [...google.keys()];
    expect(google.get(ours!)).toMatchObject({ status: 'cancelled' });
    expect(google.get(EVENT_ID)).toMatchObject({
      status: 'confirmed',
      start: { dateTime: ONE_PM }
    });
    await run();
    expect(await openCards()).toEqual([]);

    listsDeletedEtags = true;
    remove(ours!);
    await run();
    expect(await openCards()).toEqual([]);
    expect(await booking(appointmentId)).toMatchObject({ status: 'confirmed' });
  });
});

// docs/runbooks/calendar-sync-failure.md tells staff which of the two to do.
describe('a move card left open on a booking the clinic cancelled', () => {
  beforeEach(async () => {
    const appointmentId = await adopt();
    put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));
    await run();
    await calendar.cancelSyntheticAppointment(appointmentId, {
      idempotencyKey: 'cancel_with_card_0001',
      expectedVersion: 1,
      actorId: 'manager_001',
      occurredAt: NOW
    });
    await run();
    expect(await openCards()).toMatchObject([{ kind: 'update_appointment' }]);
    await expect(decide('update_appointment', 'reject')).rejects.toThrow(
      /conflict/iu
    );
  });

  it('goes away once the typed event is deleted', async () => {
    remove(EVENT_ID);
    await run();
    expect(await openCards()).toEqual([]);
    expect(
      (await db.collection('calendar_pilot_appointments').get()).docs.map(
        (document) => document.data()
      )
    ).toMatchObject([{ status: 'cancelled' }]);
  });

  it('becomes a conflict when the typed event is moved back', async () => {
    put(EVENT_ID, time(NOON, HALF_PAST_NOON));
    await run();
    expect(await openCards()).toMatchObject([{ kind: 'conflict' }]);
  });
});

describe('reconciling an adopted booking whose event has an old marker', () => {
  it.each([
    ['no marker', undefined],
    ['the marker of a record that is gone', 'released_busy_001']
  ])('finds nothing to do for an event with %s', async (_, oldMarker) => {
    await adopt(oldMarker);
    const before = google.get(EVENT_ID);

    expect(await reconcile()).toBe(true);
    expect(await conflicts()).toBe(0);
    expect(google.get(EVENT_ID)).toEqual(before);
  });

  it('writes the booking to it when they differ', async () => {
    const appointmentId = await adopt('released_busy_001');
    put(EVENT_ID, { summary: '老師開會' });

    expect(await reconcile()).toBe(false);
    expect(google.get(EVENT_ID)).toMatchObject({ summary: TITLE });
    expect(marker()).toBe(appointmentId);
    expect(await conflicts()).toBe(0);
    expect(await reconcile()).toBe(true);
  });

  it.each([
    ['calendar_pilot_appointments', undefined],
    ['calendar_pilot_projections', { kind: 'busy' }],
    ['appointments', { status: 'confirmed' }]
  ])(
    'leaves it alone when the marker names a record in %s',
    async (collection, record) => {
      await adopt();
      if (record === undefined) await seedOther();
      else await db.collection(collection).doc('other_001').set(record);
      const before = mark('other_001');
      put(EVENT_ID, { summary: '老師開會' });

      expect(await reconcile()).toBe(false);
      expect(google.get(EVENT_ID)).toMatchObject({
        summary: '老師開會',
        extendedProperties: before['extendedProperties']
      });
      expect(await conflicts()).toBeGreaterThan(0);
    }
  );
});

describe('reconciling a booking while staff still have to decide', () => {
  const moved = [
    'moved',
    'update_appointment',
    time(THREE_PM, HALF_PAST_THREE)
  ];
  const deleted = ['deleted', 'cancel_appointment', { status: 'cancelled' }];
  const changes = [moved, deleted] as [string, string, object][];
  const markers = [
    ['no marker', undefined],
    ['the marker of a record that is gone', 'released_busy_001']
  ] as const;

  const everyMarker = markers.flatMap(([marker, oldMarker]) =>
    changes.map(([name, kind, change]) => ({
      name,
      kind,
      change,
      marker,
      oldMarker
    }))
  );

  it.each(everyMarker)(
    'keeps the card and leaves Google alone: $name, $marker',
    async ({ kind, change, oldMarker }) => {
      await adopt(oldMarker);
      const event = put(EVENT_ID, { ...change });

      // Not reported as the same on both sides, and not as a conflict either.
      expect(await round()).toBe(false);
      expect(await round()).toBe(false);
      expect(await openCards()).toMatchObject([{ kind, status: 'pending' }]);
      expect(google.get(EVENT_ID)).toEqual(event);
      expect(googleWrites()).toBe(0);
      expect(await conflicts()).toBe(0);
    }
  );

  it('keeps the card of a deletion that Google lists without a version', async () => {
    listsDeletedEtags = false;
    await adopt();
    const event = remove(EVENT_ID);

    expect(await round()).toBe(false);
    expect(await round()).toBe(false);
    expect(await openCards()).toMatchObject([
      { kind: 'cancel_appointment', status: 'pending' }
    ]);
    expect(google.get(EVENT_ID)).toEqual(event);
    expect(googleWrites()).toBe(0);
  });

  it('leaves an event marked for another live booking alone too', async () => {
    await adopt();
    await seedOther();
    mark('other_001');
    const event = put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));

    await round();
    await round();
    expect(google.get(EVENT_ID)).toEqual(event);
    expect(googleWrites()).toBe(0);
  });

  it.each(everyMarker)(
    'writes the clinic side back once staff refuse: $name, $marker',
    async ({ kind, change, oldMarker }) => {
      const appointmentId = await adopt(oldMarker);
      put(EVENT_ID, { ...change });
      await round();
      await decide(kind, 'reject');

      await round();
      expect(google.get(EVENT_ID)).toMatchObject({
        status: 'confirmed',
        summary: TITLE,
        start: { dateTime: NOON },
        end: { dateTime: HALF_PAST_NOON }
      });
      expect(await booking(appointmentId)).toMatchObject({
        status: 'confirmed',
        startsAt: NOON
      });
      expect(await openCards()).toEqual([]);
      // Reconciled again from here on.
      put(EVENT_ID, { summary: '老師開會' });
      await reconcile();
      expect(google.get(EVENT_ID)).toMatchObject({ summary: TITLE });
    }
  );

  it.each([
    [...moved, { status: 'confirmed', startsAt: THREE_PM }],
    [...deleted, { status: 'cancelled' }]
  ] as [string, string, object, object][])(
    'keeps what Google says once staff agree: %s',
    async (_, kind, change, expected) => {
      const appointmentId = await adopt();
      const event = put(EVENT_ID, { ...change });
      await round();
      await decide(kind, 'accept');

      expect(await round()).toBe(true);
      expect(await booking(appointmentId)).toMatchObject(expected);
      expect(google.get(EVENT_ID)).toEqual(event);
      expect(googleWrites()).toBe(0);
      expect(await openCards()).toEqual([]);
    }
  );

  it('still reconciles the other bookings', async () => {
    await adopt();
    await db
      .collection('calendar_pilot_patients')
      .doc('A18')
      .set({ enabled: true });
    const other = '[預約] A18｜初診｜止鼾';
    put(OTHER_EVENT_ID, {
      status: 'confirmed',
      summary: other,
      ...time(ONE_PM, HALF_PAST_ONE)
    });
    await run();
    await decide('create_appointment', 'accept');
    const event = put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));
    await run();
    put(OTHER_EVENT_ID, { summary: '老師開會' });

    await reconcile();
    expect(google.get(OTHER_EVENT_ID)).toMatchObject({ summary: other });
    expect(google.get(EVENT_ID)).toEqual(event);
    expect(await openCards()).toHaveLength(1);
  });

  describe('when the clinic changes the booking meanwhile', () => {
    /** A booking made in the workbench, whose event somebody changed. */
    async function changedInGoogle(change: object) {
      const { appointment } = await calendar.createSyntheticAppointment({
        patientCode: 'A17',
        bookingKind: 'initial',
        serviceId: 'service_snoring',
        startsAt: NOON,
        idempotencyKey: 'create_0001',
        expectedVersion: 0,
        actorId: 'manager_001',
        occurredAt: NOW
      });
      await round();
      const [ours] = [...google.keys()];
      put(ours!, { ...change });
      expect(await round()).toBe(false);
      expect(await openCards()).toHaveLength(1);
      return { appointmentId: appointment.appointmentId, ours: ours! };
    }

    it.each(changes)(
      'closes the card and shows the new time: %s',
      async (_, _kind, change) => {
        const { appointmentId, ours } = await changedInGoogle(change);
        await reschedule(appointmentId, ONE_PM, 1);

        expect(await round()).toBe(true);
        expect(google.get(ours)).toMatchObject({
          status: 'confirmed',
          start: { dateTime: ONE_PM }
        });
        expect(await openCards()).toEqual([]);
        // The closed card holds nothing back.
        put(ours, { summary: '老師開會' });
        await reconcile();
        expect(google.get(ours)).toMatchObject({ summary: TITLE });
      }
    );

    it.each(changes)(
      'closes the card and shows the cancellation: %s',
      async (_, _kind, change) => {
        const { appointmentId, ours } = await changedInGoogle(change);
        await calendar.cancelSyntheticAppointment(appointmentId, {
          idempotencyKey: 'cancel_0001',
          expectedVersion: 1,
          actorId: 'manager_001',
          occurredAt: NOW
        });

        await round();
        expect(google.get(ours)).toMatchObject({
          summary: `取消｜${TITLE}`,
          transparency: 'transparent'
        });
        expect(await openCards()).toEqual([]);
      }
    );
  });
});

/**
 * A new key names the mirrors anew, so an event that changes afterwards has two
 * of them. Which of the two Firestore lists first depends on the keys, so both
 * orders are tried.
 */
describe.each([
  ['p'.repeat(32), 'q'.repeat(32)],
  ['q'.repeat(32), 'p'.repeat(32)]
])(
  'an event read under two pseudonym keys, %s and then %s',
  (before, after) => {
    const kinds = [
      ['a busy time', '[忙碌]', 'release_block'],
      ['a booking', '[預約] A17', 'cancel_appointment']
    ] as const;
    const changeKey = () => {
      pseudonymKey = after;
      now = '2026-09-01T00:05:00.000Z';
    };
    /** Staff type it in Google, and it is read under the earlier key. */
    const type = async (kind: string): Promise<void> => {
      await publishSchedule();
      put(EVENT_ID, {
        status: 'confirmed',
        summary: kind === 'release_block' ? '[忙碌] 會議' : TITLE,
        ...time(NOON, HALF_PAST_NOON)
      });
      await run();
    };
    const kept = async (kind: string) =>
      kind === 'release_block'
        ? (await closures()).length
        : (await db.collection('calendar_pilot_patient_guards').get()).size;

    beforeEach(() => {
      pseudonymKey = before;
    });

    it.each(kinds)(
      'is asked about when %s is renamed and then deleted',
      async (_name, summary, kind) => {
        await type(kind);
        await press((await openCards())[0], 'accept');
        changeKey();
        put(EVENT_ID, { summary });
        await run();
        remove(EVENT_ID);
        await run();
        expect(await openCards()).toMatchObject([
          { kind, localRecordId: expect.any(String) }
        ]);
        expect(await kept(kind)).toBe(1);
        await decide(kind, 'accept');
        expect(await kept(kind)).toBe(0);
      }
    );

    it.each(kinds)(
      'is asked about when %s is added from a card of the earlier key',
      async (_name, summary, kind) => {
        await type(kind);
        const [earlier] = await openCards();
        changeKey();
        put(EVENT_ID, { summary });
        await run();
        await press(earlier, 'accept');
        expect(await kept(kind)).toBe(1);
        remove(EVENT_ID);
        await run();
        await decide(kind, 'accept');
        expect(await kept(kind)).toBe(0);
      }
    );

    it.each(kinds)(
      'is asked about when %s is added while its deletion is read',
      async (_name, _summary, kind) => {
        await type(kind);
        const [earlier] = await openCards();
        changeKey();
        remove(EVENT_ID);
        const written = vi.spyOn(
          FirestoreCalendarSyncRepository.prototype,
          'commitSync'
        );
        written.mockImplementationOnce(async function (
          this: FirestoreCalendarSyncRepository,
          commit
        ) {
          await press(earlier, 'accept');
          written.mockRestore();
          await this.commitSync(commit);
        });
        await expect(run()).rejects.toThrow('Calendar mirror changed');
        await run();
        await decide(kind, 'accept');
        expect(await kept(kind)).toBe(0);
      }
    );

    it('is a conflict when the clinic moved the booking as well', async () => {
      await type('cancel_appointment');
      await decide('create_appointment', 'accept');
      changeKey();
      put(EVENT_ID, { location: 'synthetic' });
      await run();
      const { docs } = await db.collection('calendar_pilot_appointments').get();
      await reschedule(docs[0]!.id, ONE_PM, 1);
      put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));
      await run();
      expect(await openCards()).toMatchObject([
        { kind: 'conflict', startsAt: THREE_PM, before: { startsAt: ONE_PM } }
      ]);
    });

    it('is not asked about once staff released it and it came back', async () => {
      await type('release_block');
      await decide('create_block', 'accept');
      changeKey();
      put(EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
      await run();
      remove(EVENT_ID);
      await run();
      await decide('release_block', 'accept');
      bringBack(EVENT_ID);
      await run();
      expect(await openCards()).toMatchObject([{ kind: 'create_block' }]);
      remove(EVENT_ID);
      await run();
      expect(await openCards()).toEqual([]);
    });

    it('is still asked about when the link on its earlier mirror is unreadable', async () => {
      await type('release_block');
      await decide('create_block', 'accept');
      const { docs } = await db.collection('calendar_pilot_mirrors').get();
      changeKey();
      await docs[0]!.ref.update({ linkId: 42 });
      put(EVENT_ID, time(ONE_PM, HALF_PAST_ONE));
      await run();
      remove(EVENT_ID);
      await run();
      expect(await openCards()).toMatchObject([{ kind: 'release_block' }]);
    });
  }
);
