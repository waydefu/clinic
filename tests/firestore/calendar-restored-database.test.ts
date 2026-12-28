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

import { calendarEventIdForAppointment } from '@beauessence/domain';
import {
  C1_SYNTHETIC_CALENDAR_SOURCE_ID,
  CalendarPilotRuntime
} from '../../apps/worker/src/calendar-sync/calendar-pilot-runtime.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import { OutboxProcessor } from '../../apps/worker/src/outbox-processor.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { syntheticOpenMaintenanceControl } from '../helpers/synthetic-maintenance.js';

// A database restored to a moment before a booking was made does not have that
// booking, but its Google event is still there and is the only place the
// calendar side shows the client. The restore runbook
// (docs/runbooks/backup-and-restore.md) relies on the sync leaving it alone.
vi.mock('../../apps/worker/src/google-calendar.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCloudAdcTokenProvider: () => () => Promise.resolve('synthetic-token')
}));
requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const NOW = '2026-09-01T00:00:00.000Z';
const STARTS_AT = '2026-09-02T04:00:00.000Z';
const WORKER = 'worker@synthetic.invalid';
const LOST = 'appointment_lost_001';
const EVENT_ID = calendarEventIdForAppointment(LOST);
const COLLECTIONS = [
  'calendar_pilot_configuration',
  'calendar_pilot_sources',
  'calendar_pilot_candidates',
  'calendar_pilot_mirrors',
  'calendar_pilot_projections',
  'calendar_pilot_appointments',
  'calendar_pilot_audit_events',
  'calendar_pilot_outbox',
  'appointments',
  'patients',
  'outbox_jobs'
] as const;

type GoogleEvent = Record<string, unknown> & { readonly etag: string };

let app: App;
let db: Firestore;
let google: Map<string, GoogleEvent>;
let writes: string[];

const linkOf = (event: GoogleEvent) =>
  (
    event['extendedProperties'] as
      { private?: Record<string, unknown> } | undefined
  )?.private?.['beauessenceLinkId'];

/** Insert, change, delete, get and list, as Google answers them. */
async function answer(
  url: Parameters<typeof fetch>[0],
  init?: RequestInit
): Promise<Response> {
  await Promise.resolve();
  const { pathname, searchParams } = new URL(url as string);
  const id = pathname.split('/events/')[1];
  const method = init?.method ?? 'GET';
  if (method === 'GET') {
    if (id !== undefined) {
      const event = google.get(id);
      return event === undefined
        ? new Response(null, { status: 404 })
        : Response.json(event);
    }
    const link = searchParams
      .get('privateExtendedProperty')
      ?.replace('beauessenceLinkId=', '');
    return Response.json({
      items: [...google.values()].filter(
        (event) => link === undefined || linkOf(event) === link
      ),
      nextSyncToken: 'next'
    });
  }
  writes.push(method);
  if (method === 'DELETE') {
    google.delete(id!);
    return new Response(null, { status: 204 });
  }
  const body = JSON.parse(init?.body as string) as Record<string, unknown>;
  const key = id ?? String(body['id']);
  const event = {
    status: 'confirmed',
    creator: { email: WORKER },
    organizer: { email: WORKER },
    ...google.get(key),
    ...body,
    id: key,
    etag: `"r${writes.length}"`
  };
  google.set(key, event);
  return Response.json(event);
}

const runtime = () =>
  new CalendarPilotRuntime(
    db,
    {
      CALENDAR_PILOT_RUNTIME_MODE: 'C1_SYNTHETIC_ADC',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_PSEUDONYM_KEY: 'p'.repeat(32),
      CALENDAR_PILOT_WORKER_SERVICE_ACCOUNT_EMAIL: WORKER,
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar-id'
    },
    () => NOW,
    syntheticOpenMaintenanceControl()
  );

/** One whole comparison of the calendar with the database. */
async function reconcile(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    const result = await runtime().runReconciliationRound();
    if ('state' in result && result.state?.phase === 'complete') return;
  }
  throw new Error('Synthetic reconciliation did not complete.');
}

/** The outbox worker puts the booking on the calendar. */
async function bookOnCalendar(): Promise<void> {
  await db.collection('appointments').doc(LOST).set({
    patientId: 'patient_lost_001',
    slotId: 'slot_lost_001',
    itemId: 'service_snoring',
    bookingKind: 'initial',
    status: 'confirmed',
    startsAt: STARTS_AT
  });
  await db.collection('outbox_jobs').doc('outbox_lost_001').set({
    type: 'calendar_projection_requested',
    appointmentId: LOST,
    correlationId: 'correlation_lost_001',
    causationId: 'audit_lost_001',
    appointmentStatus: 'confirmed',
    idempotencyKey: EVENT_ID,
    status: 'pending',
    attempts: 0,
    createdAt: NOW,
    nextAttemptAt: NOW
  });
  const summary = await new OutboxProcessor(
    db,
    new GoogleCalendarClient({
      calendarId: 'synthetic-calendar-id',
      getAccessToken: () => Promise.resolve('synthetic-token'),
      fetchImpl: (url, init) => answer(url, init)
    })
  ).processDue(NOW);
  expect(summary).toMatchObject({ completed: 1 });
}

/** The restored database is from before the booking: nothing names it. */
async function restoreToBeforeTheBooking(): Promise<void> {
  await db.collection('appointments').doc(LOST).delete();
  await db.collection('outbox_jobs').doc('outbox_lost_001').delete();
}

const cards = async () =>
  (await db.collection('calendar_pilot_candidates').get()).docs.map(
    (document) => document.data()
  );

async function wipe(): Promise<void> {
  for (const collection of COLLECTIONS) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    'restored-database'
  );
  db = getFirestore(app);
});
beforeEach(async () => {
  await wipe();
  google = new Map();
  writes = [];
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
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

describe('the calendar after the database was restored', () => {
  it('keeps the event of a booking the database no longer has, and asks staff once', async () => {
    await bookOnCalendar();
    const event = google.get(EVENT_ID);
    expect(event).toMatchObject({ status: 'confirmed' });
    await restoreToBeforeTheBooking();
    writes = [];

    // The worker syncs and then compares, every five minutes.
    for (let round = 0; round < 2; round += 1) {
      await runtime().run(NOW);
      await reconcile();
    }

    expect(google.get(EVENT_ID)).toEqual(event);
    expect(writes).toEqual([]);
    expect(await cards()).toMatchObject([
      { kind: 'unmatched', status: 'unmatched', startsAt: STARTS_AT }
    ]);
  });
});
