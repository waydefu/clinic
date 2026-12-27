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

import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { syntheticOpenMaintenanceControl } from '../helpers/synthetic-maintenance.js';

// Staff keep a booking whose Google event was deleted or moved: the write-back
// must reach the event staff typed by hand, whatever marker it carries.
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('test')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-01T00:00:00.000Z';
const EVENT_ID = 'typed_by_staff_001';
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
  'calendar_pilot_outbox'
] as const;

type GoogleEvent = Record<string, unknown> & { readonly etag: string };

let app: App;
let db: Firestore;
let calendar: FirestoreCalendarPilotRepository;
/** The events of the synthetic Google calendar, by id. */
let google: Map<string, GoogleEvent>;
let revision: number;

function put(id: string, change: Record<string, unknown>): GoogleEvent {
  revision += 1;
  const event = { ...google.get(id), ...change, id, etag: `"r${revision}"` };
  google.set(id, event);
  return event;
}

const marker = () =>
  (
    google.get(EVENT_ID)?.['extendedProperties'] as
      { private?: Record<string, unknown> } | undefined
  )?.private?.['beauessenceLinkId'];

const mark = (linkId: string) =>
  put(EVENT_ID, {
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
  const id = new URL(url as string).pathname.split('/events/')[1];
  const body = (
    init?.body === undefined ? {} : JSON.parse(init.body as string)
  ) as Record<string, unknown>;
  switch (init?.method ?? 'GET') {
    case 'POST':
      return google.has(String(body['id']))
        ? new Response(null, { status: 409 })
        : Response.json(
            put(String(body['id']), { status: 'confirmed', ...body })
          );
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
      return Response.json(
        put(id!, { ...body, start: merged('start'), end: merged('end') })
      );
    }
    default: {
      if (id === undefined)
        return Response.json({
          items: [...google.values()],
          nextSyncToken: 'next'
        });
      const event = google.get(id);
      return event === undefined
        ? new Response(null, { status: 404 })
        : Response.json(event);
    }
  }
}

const run = () =>
  new CalendarPilotRuntime(
    db,
    {
      CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
    },
    () => NOW,
    syntheticOpenMaintenanceControl()
  ).run(NOW);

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

const restoreJobs = async () =>
  (
    await db
      .collection('calendar_pilot_outbox')
      .where('kind', '==', 'calendar_projection_restore')
      .get()
  ).docs.map((document) => document.data());

/** Staff type the booking in Google and the clinic adopts it. */
async function adopt(oldMarker?: string): Promise<string> {
  put(EVENT_ID, {
    status: 'confirmed',
    summary: TITLE,
    ...time(NOON, HALF_PAST_NOON)
  });
  if (oldMarker !== undefined) mark(oldMarker);
  await run();
  const adopted = await decide('create_appointment', 'accept');
  return adopted.projection?.projectionId ?? '';
}

/** Moved in Google to a time nobody adopted, then deleted there. */
async function adoptThenKeepAfterDeletion(oldMarker?: string) {
  const appointmentId = await adopt(oldMarker);
  put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));
  await run();
  put(EVENT_ID, { status: 'cancelled' });
  await run();
  await decide('cancel_appointment', 'reject');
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
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await wipe();
  await deleteApp(app);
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

  it('never writes to an event that another live booking is marked on', async () => {
    await adoptThenKeepAfterDeletion();
    await db.collection('calendar_pilot_appointments').doc('other_001').set({
      appointmentId: 'other_001',
      patientCode: 'A18',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      startsAt: THREE_PM,
      endsAt: HALF_PAST_THREE,
      status: 'confirmed',
      version: 1
    });
    // Still the version staff decided on, so only the marker stops the write.
    const { etag } = google.get(EVENT_ID)!;
    const before = { ...mark('other_001'), etag };
    google.set(EVENT_ID, before);
    await expect(run()).resolves.toMatchObject({ failedJobs: 1 });

    expect(google.get(EVENT_ID)).toEqual(before);
    expect(await restoreJobs()).toMatchObject([{ status: 'failed' }]);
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
      // Staff see the new time instead of losing it.
      expect(await openCards()).toMatchObject([{ startsAt: THREE_PM }]);
    }
  );
});

describe('keeping the clinic time after both sides moved a booking', () => {
  async function bothSidesMoved(oldMarker?: string): Promise<string> {
    const appointmentId = await adopt(oldMarker);
    await calendar.rescheduleSyntheticAppointment(appointmentId, {
      startsAt: ONE_PM,
      idempotencyKey: 'reschedule_0001',
      expectedVersion: 1,
      actorId: 'manager_001',
      occurredAt: NOW
    });
    put(EVENT_ID, time(THREE_PM, HALF_PAST_THREE));
    await run();
    await decide('conflict', 'resolve_system');
    return appointmentId;
  }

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
