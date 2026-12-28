import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import {
  CALENDAR_RESCHEDULE_HISTORY_MAX,
  calendarEventIdForAppointment,
  calendarEventIdForFollowUp,
  calendarEventIdForRescheduled
} from '@beauessence/domain';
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
 * Google answers 404 for an event it does not know and for a calendar it does
 * not show us. Only the first ends anything: a booking gives up the typed event
 * it took over, and a removal is done. While it is the calendar, jobs wait.
 */
const SOURCE = 'calendar_source_primary';
const APPOINTMENT = 'appointment_001';
const HAND = 'handmadeevent01';
const OWN = calendarEventIdForAppointment(APPOINTMENT);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const BOOKED = '2030-01-02T04:00:00.000Z';
const MOVED = '2030-01-02T05:00:00.000Z';
const LIST_FAILED = 'Calendar list failed (404).';

interface GoogleEvent {
  readonly id: string;
  readonly etag: string;
  readonly status: string;
  readonly start?: { readonly dateTime?: string; readonly date?: string };
  readonly [field: string]: unknown;
}

let app: App;
let db: Firestore;
let now: number;
let revision: number;
let jobs: number;
let google: Map<string, { event: GoogleEvent; revision: number }>;
/** What the whole calendar answers, as while it is not shared with us. */
let calendarAnswer: number | undefined;
/** Answers given instead of the usual ones, by what is asked. */
let instead: { what: string; status: number; then?: () => void }[];
/** What happens once the next write was made. */
let afterWrite: (() => unknown) | undefined;
/** What the outbox asked Google, in order. */
let asked: string[];
/** How long Google takes for an answer. */
let latency: number;
/** One for all batches, as in the worker: it lives as long as the process. */
let outbox: OutboxProcessor;

const iso = (at: number) => new Date(at).toISOString();
const at = (time: string) => ({
  start: { dateTime: time },
  end: { dateTime: iso(Date.parse(time) + 30 * MINUTE) }
});

function save(id: string, event: object): void {
  revision += 1;
  google.set(id, {
    event: { status: 'confirmed', ...event, id, etag: `"r${revision}"` },
    revision
  });
}
const change = (id: string, value: object): void =>
  save(id, { ...google.get(id)!.event, ...value });

/** One request to the calendar, by the sync or by the outbox. */
function request(
  url: string,
  method = 'GET',
  body = '{}',
  ifMatch?: string
): { readonly status: number; readonly text: string } {
  const { pathname, searchParams } = new URL(url);
  const named = pathname.split('/events/')[1];
  const reply = (status: number, answer: unknown = {}) => ({
    status,
    text: JSON.stringify(answer)
  });
  const what = named === undefined && method === 'GET' ? 'LIST' : method;
  const index = instead.findIndex((entry) => entry.what === what);
  if (index >= 0) {
    const [entry] = instead.splice(index, 1);
    entry!.then?.();
    return reply(entry!.status);
  }
  if (calendarAnswer !== undefined)
    return reply(calendarAnswer, {
      error: { errors: [{ reason: 'notFound' }] }
    });
  if (what === 'LIST') {
    const token = Number(searchParams.get('syncToken') ?? 0);
    return reply(200, {
      items: [...google.values()]
        .filter((stored) => stored.revision > token)
        .map(({ event }) => event),
      nextSyncToken: String(revision)
    });
  }
  const sent = JSON.parse(body) as { readonly id: string };
  const id = named ?? sent.id;
  const stored = google.get(id)?.event;
  if (method === 'POST' && stored !== undefined) return reply(409);
  if (method !== 'POST' && stored === undefined) return reply(404);
  if (method === 'GET') return reply(200, stored);
  if (ifMatch !== undefined && ifMatch !== stored?.etag) return reply(412);
  if (method === 'DELETE') {
    if (stored?.status === 'cancelled') return reply(410);
    save(id, { ...stored, status: 'cancelled' });
    return reply(204);
  }
  save(id, { ...stored, ...sent, status: 'confirmed' });
  return reply(200, google.get(id)!.event);
}

function startOutbox(): OutboxProcessor {
  const port = new GoogleCalendarClient({
    calendarId: 'synthetic-calendar',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: async (url, { method, body, headers }) => {
      const id = new URL(url).pathname.split('/events/')[1];
      asked.push(
        id === undefined && method === 'GET'
          ? 'LIST'
          : `${method} ${id === HAND ? 'typed' : 'own'}`
      );
      if (latency > 0)
        await new Promise((resolve) => setTimeout(resolve, latency));
      const { status, text } = request(url, method, body, headers['If-Match']);
      if (method !== 'GET' && status < 300) {
        const next = afterWrite;
        afterWrite = undefined;
        await next?.();
      }
      return { status, text: () => Promise.resolve(text) };
    }
  });
  return new OutboxProcessor(
    db,
    port,
    undefined,
    () => 0,
    undefined,
    undefined,
    undefined,
    { calendarId: 'synthetic-calendar', port }
  );
}
async function deliver() {
  now += HOUR;
  asked = [];
  return outbox.processDue(iso(now));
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
    new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    )
  ).run(iso(now));
}

const booking = () => db.collection(COLLECTIONS.appointments).doc(APPOINTMENT);
const link = () => db.collection('calendar_event_takeovers').doc(APPOINTMENT);
const read = async (document: {
  get(): Promise<FirebaseFirestore.DocumentSnapshot>;
}) => (await document.get()).data();

/** What the clinic does to a booking, and the job it leaves to the outbox. */
async function clinic(change: object = {}, job: object = {}) {
  if ('deleted' in change) await booking().delete();
  else await booking().set(change, { merge: true });
  jobs += 1;
  const document = db.collection(OUTBOX_COLLECTION).doc(`outbox_00${jobs}`);
  await document.set({
    appointmentId: APPOINTMENT,
    correlationId: `corr_outbox_00${jobs}`,
    causationId: `audit_appointment_001_${jobs}`,
    idempotencyKey: OWN,
    type: 'calendar_projection_requested',
    status: 'pending',
    attempts: 0,
    createdAt: iso(now),
    nextAttemptAt: iso(now),
    ...job
  });
  return document;
}

const openCards = async () =>
  (
    await db
      .collection('calendar_pilot_candidates')
      .where('status', '==', 'pending')
      .get()
  ).docs.map((card) => card.data());
async function refuse() {
  const candidateId = String((await openCards())[0]!['candidateId']);
  await new ClinicCalendarReviewApplicationService(
    new FirestoreClinicCalendarCandidateStore(
      db,
      new FirestoreBookingRepository(db)
    ),
    () => iso(now),
    () => undefined
  ).tryReview({
    candidateId,
    action: 'reject',
    command: { idempotencyKey: `refuse_${candidateId}`, expectedVersion: 1 },
    authentication: { actorId: 'manager_001', actorRole: 'manager' }
  });
  return db
    .collection(OUTBOX_COLLECTION)
    .doc(`outbox_calendar_review_${candidateId}`);
}

/** The cells a person sees for the booking, free "改期" ones left out. */
const cells = () =>
  [...google.values()]
    .map(({ event }) => event)
    .filter(
      (event) => event.status !== 'cancelled' && [HAND, OWN].includes(event.id)
    )
    .map(({ id, start }) => [id === HAND ? 'typed' : 'own', start?.dateTime]);
/** Whom staff find under what could not be sent to the calendar. */
const notDelivered = async () =>
  (await new FirestoreCalendarDeliveryRepository(db).list()).items.map(
    ({ appointmentId }) => appointmentId
  );
/** What an operator does about each job that was given up. */
async function sendAgain(): Promise<void> {
  const given = await db
    .collection(OUTBOX_COLLECTION)
    .where('status', '==', 'dead_letter')
    .get();
  for (const { id } of given.docs)
    await outbox.requeue(id, 'operator_001', iso(now));
  await deliver();
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-missing-calendar-${Date.now()}`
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
  jobs = 0;
  calendarAnswer = undefined;
  instead = [];
  afterWrite = undefined;
  latency = 0;
  outbox = startOutbox();
  now = Date.parse('2029-12-20T08:00:00.000Z');
  save(HAND, { summary: 'synthetic', ...at(BOOKED) });
  const claim = {
    appointmentId: APPOINTMENT,
    candidateId: 'candidate_typed',
    sourceId: SOURCE,
    externalEventId: HAND
  };
  await link().set({
    ...claim,
    etagAtLink: '"r1"',
    state: 'pending',
    linkedBy: 'manager_001',
    linkedAt: iso(now),
    updatedAt: iso(now)
  });
  await db
    .collection('calendar_event_takeover_events')
    .doc(takeoverClaimId(SOURCE, HAND))
    .set({ ...claim, claimedAt: iso(now) });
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

const confirmed = {
  slotId: 'slot_a',
  startsAt: BOOKED,
  patientId: 'patient_001',
  bookingKind: 'initial',
  status: 'confirmed'
};
/** Staff approved the typed event, and the outbox and a sync have seen it. */
async function takenOver(): Promise<void> {
  await clinic(confirmed);
  await deliver();
  await sync();
  expect(await read(link())).toMatchObject({ state: 'taken_over' });
  expect(cells()).toEqual([['typed', BOOKED]]);
  expect(await openCards()).toEqual([]);
}

describe('a booking with a typed event while Google does not find the calendar', () => {
  const PATHS = {
    'is written for the first time': {
      before: () => Promise.resolve(),
      job: () => clinic(confirmed),
      state: 'pending',
      ends: BOOKED
    },
    'was moved by the clinic': {
      before: takenOver,
      job: () =>
        clinic(
          { startsAt: MOVED, calendarRescheduledFrom: [BOOKED] },
          { historyStartsAt: [BOOKED] }
        ),
      state: 'taken_over',
      ends: MOVED
    },
    'was cancelled': {
      before: takenOver,
      job: () => clinic({ status: 'cancelled' }),
      state: 'taken_over',
      ends: BOOKED
    },
    'has arrived': {
      before: takenOver,
      job: () => clinic({ status: 'arrived' }),
      state: 'taken_over',
      ends: BOOKED
    },
    'was moved in Google and staff refused it': {
      before: takenOver,
      job: async () => {
        change(HAND, at(MOVED));
        await sync();
        return refuse();
      },
      state: 'taken_over',
      ends: BOOKED
    },
    'was deleted in Google and staff refused it': {
      before: takenOver,
      job: async () => {
        change(HAND, { status: 'cancelled' });
        await sync();
        return refuse();
      },
      state: 'taken_over',
      ends: BOOKED,
      own: true
    }
  } as const;

  it.each(Object.entries(PATHS))(
    'that %s has one cell once the calendar is back',
    async (_, path) => {
      await path.before();
      const job = await path.job();
      calendarAnswer = 404;
      await deliver();
      expect(await read(link())).toMatchObject({ state: path.state });
      expect(await read(job)).toMatchObject({ status: 'pending', attempts: 1 });

      calendarAnswer = undefined;
      await sendAgain();
      expect(await read(job)).toMatchObject({ status: 'completed' });
      expect(cells()).toEqual([['own' in path ? 'own' : 'typed', path.ends]]);
      await sync();
      expect(await openCards()).toEqual([]);
      expect(await notDelivered()).toEqual([]);
    }
  );

  it('is on the list when that lasts, and has one cell once it is sent again', async () => {
    await takenOver();
    const job = await clinic({ startsAt: MOVED });
    calendarAnswer = 404;
    for (let attempts = 1; attempts <= 12; attempts += 1) {
      await deliver();
      expect(await read(job)).toMatchObject({
        status: attempts < 12 ? 'pending' : 'dead_letter',
        attempts,
        lastError: LIST_FAILED
      });
    }
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    calendarAnswer = undefined;
    await sendAgain();
    expect(cells()).toEqual([['typed', MOVED]]);
    expect(await notDelivered()).toEqual([]);
  });

  it('is tried alone, like any other failure of the whole calendar', async () => {
    await takenOver();
    await clinic({ startsAt: MOVED });
    await clinic();
    calendarAnswer = 404;
    expect(await deliver()).toMatchObject({ claimed: 1, retried: 1 });
  });

  it('is removed once the calendar is back', async () => {
    await takenOver();
    const job = await clinic(
      { deleted: true },
      { appointmentStatus: 'deleted' }
    );
    calendarAnswer = 404;
    await deliver();
    expect(await read(link())).toMatchObject({ state: 'taken_over' });
    expect(await read(job)).toMatchObject({ status: 'pending' });
    calendarAnswer = undefined;
    await deliver();
    expect(cells()).toEqual([]);
    expect(await read(link())).toMatchObject({ state: 'released' });
  });

  it.each(['PATCH', 'DELETE'])(
    'keeps it when the calendar is lost between the read and the %s',
    async (what) => {
      await takenOver();
      await (what === 'PATCH'
        ? clinic({ startsAt: MOVED })
        : clinic({ deleted: true }, { appointmentStatus: 'deleted' }));
      instead = [{ what, status: 404, then: () => (calendarAnswer = 404) }];
      await deliver();
      expect(await read(link())).toMatchObject({ state: 'taken_over' });
      calendarAnswer = undefined;
      await sendAgain();
      expect(cells()).toEqual(what === 'PATCH' ? [['typed', MOVED]] : []);
    }
  );
});

describe('a typed event that Google does not find in a calendar it finds', () => {
  it('costs nothing while the event is found', async () => {
    await takenOver();
    await clinic({ startsAt: MOVED });
    await deliver();
    // Once to decide whether staff are asked, once for the write itself.
    expect(asked).toEqual(['GET typed', 'GET typed', 'PATCH typed']);
  });

  it('is given up when it was deleted and staff keep the booking', async () => {
    await takenOver();
    change(HAND, { status: 'cancelled' });
    await clinic({ startsAt: MOVED });
    // Staff are asked first.
    expect(await deliver()).toMatchObject({ completed: 0, retried: 1 });
    expect(await read(link())).toMatchObject({ state: 'taken_over' });
    await sync();
    await refuse();
    await deliver();
    expect(await read(link())).toMatchObject({ state: 'released' });
    expect(cells()).toEqual([['own', MOVED]]);
  });

  it.each([
    ['deleted', () => change(HAND, { status: 'cancelled' })],
    ['gone altogether', () => google.delete(HAND)]
  ])(
    'leaves a notice to staff when it is %s before the first write',
    async (_, remove) => {
      remove();
      await clinic(confirmed);
      expect(await deliver()).toMatchObject({ completed: 1 });
      expect(await read(link())).toMatchObject({
        state: 'manual_required',
        manualReason: 'event_gone'
      });
      expect(cells()).toEqual([['own', BOOKED]]);
    }
  );

  it.each([
    ['all-day', { start: { date: '2030-01-02' } }, 'recurring_or_all_day'],
    [
      'repeating',
      { recurrence: ['RRULE:FREQ=WEEKLY'] },
      'recurring_or_all_day'
    ],
    ['without our marker', { extendedProperties: {} }, 'not_ours']
  ])('is given up as before when it is %s', async (_, value, manualReason) => {
    await takenOver();
    change(HAND, value);
    await clinic({ startsAt: MOVED, calendarRescheduledFrom: [BOOKED] });
    await deliver();
    // An all-day event says another time, so staff are asked first.
    if ('start' in value) {
      expect(await read(link())).toMatchObject({ state: 'taken_over' });
      await sync();
      await refuse();
      await deliver();
    }
    expect(asked).not.toContain('PATCH typed');
    expect(await read(link())).toMatchObject({
      state: 'manual_required',
      manualReason
    });
    expect(cells()).toContainEqual(['own', MOVED]);
  });

  it.each([
    [
      'moved in Google since staff approved it',
      () => change(HAND, at(MOVED)),
      'changed_since_approval'
    ],
    [
      'the event of another organizer',
      () => {
        instead = [{ what: 'PATCH', status: 403 }];
      },
      'forbidden'
    ]
  ])(
    'is not taken over, as before, when it is %s',
    async (_, prepare, manualReason) => {
      prepare();
      await clinic(confirmed);
      expect(await deliver()).toMatchObject({ completed: 1 });
      expect(asked).not.toContain('LIST');
      expect(await read(link())).toMatchObject({
        state: 'manual_required',
        manualReason
      });
      expect(cells()).toContainEqual(['own', BOOKED]);
    }
  );

  it('is written all the same after a single 404', async () => {
    await takenOver();
    await clinic({ startsAt: MOVED });
    instead = [{ what: 'GET', status: 404 }];
    expect(await deliver()).toMatchObject({ completed: 1 });
    expect(await read(link())).toMatchObject({ state: 'taken_over' });
    expect(cells()).toEqual([['typed', MOVED]]);
  });

  it.each(['PATCH', 'DELETE'])(
    'is tried again after a single 404 of the %s',
    async (what) => {
      await takenOver();
      await (what === 'PATCH'
        ? clinic({ startsAt: MOVED })
        : clinic({ deleted: true }, { appointmentStatus: 'deleted' }));
      instead = [{ what, status: 404 }];
      expect(await deliver()).toMatchObject({ retried: 1 });
      expect(await read(link())).toMatchObject({ state: 'taken_over' });
      await deliver();
      expect(cells()).toEqual(what === 'PATCH' ? [['typed', MOVED]] : []);
    }
  );

  it.each([
    [401, 'pending'],
    [403, 'pending'],
    [429, 'pending'],
    [503, 'pending'],
    [400, 'dead_letter']
  ])(
    'is kept when reading the calendar gets a %i, and the job is %s',
    async (status, expected) => {
      await takenOver();
      const job = await clinic({ startsAt: MOVED });
      instead.push({ what: 'GET', status: 404 }, { what: 'GET', status: 404 });
      // A 401 is asked once more with a new token.
      instead.push(
        ...Array.from({ length: status === 401 ? 2 : 1 }, () => ({
          what: 'LIST',
          status
        }))
      );
      await deliver();
      expect(await read(link())).toMatchObject({ state: 'taken_over' });
      expect(await read(job)).toMatchObject({
        status: expected,
        lastError: `Calendar list failed (${status}).`
      });
      expect(await notDelivered()).toEqual(
        expected === 'pending' ? [] : [APPOINTMENT]
      );
      // Then it is a deletion that staff are asked about.
      change(HAND, { status: 'cancelled' });
      await sync();
      await refuse();
      await sendAgain();
      expect(cells()).toEqual([['own', MOVED]]);
    }
  );
});

/** What is on the calendar under an event id. */
const isThere = (id: string) =>
  google.has(id) && google.get(id)!.event.status !== 'cancelled';

describe('an ordinary booking while Google does not find the calendar', () => {
  const OTHERS = ['appointment_101', 'appointment_102', 'appointment_103'];
  /** A booking of its own with the job that writes it for the first time. */
  async function book(appointmentId: string) {
    await db
      .collection(COLLECTIONS.appointments)
      .doc(appointmentId)
      .set({ ...confirmed, patientId: `patient_${appointmentId}` });
    return clinic(
      {},
      {
        appointmentId,
        idempotencyKey: calendarEventIdForAppointment(appointmentId)
      }
    );
  }

  it('leaves the rest of the batch alone, and all are written once it is back', async () => {
    const written = [];
    for (const id of OTHERS) written.push(await book(id));
    calendarAnswer = 404;
    expect(await deliver()).toEqual({
      claimed: 1,
      completed: 0,
      retried: 1,
      deadLettered: 0
    });
    expect(asked).toEqual(['GET own', 'POST own']);
    const states = await Promise.all(written.map(read));
    expect(states.map((job) => job!['attempts'])).toEqual([1, 0, 0]);
    expect(states[0]).toMatchObject({
      status: 'pending',
      lastError: 'Calendar insert failed (404).'
    });

    calendarAnswer = undefined;
    expect(await deliver()).toMatchObject({ claimed: 3, completed: 3 });
    for (const id of OTHERS)
      expect(isThere(calendarEventIdForAppointment(id))).toBe(true);
    expect(await notDelivered()).toEqual([]);
  });

  it('starts over with the insert when its event is gone after a 409', async () => {
    const [first, second] = [await book(OTHERS[0]!), await book(OTHERS[1]!)];
    const id = calendarEventIdForAppointment(OTHERS[0]!);
    // It is there after all when it is inserted.
    instead = [{ what: 'GET', status: 404, then: () => save(id, at(MOVED)) }];
    expect(await deliver()).toMatchObject({ claimed: 2, completed: 1 });
    expect(await read(first)).toMatchObject({
      status: 'pending',
      attempts: 0,
      lastError: 'Calendar event changed since it was read.'
    });
    expect(await read(second)).toMatchObject({ status: 'completed' });
    google.delete(id);
    await deliver();
    expect(asked).toEqual(['GET own', 'POST own']);
    expect(await read(first)).toMatchObject({ status: 'completed' });
    expect(google.get(id)!.event).toMatchObject(at(BOOKED));
  });
});

describe('a removal while Google does not find the calendar', () => {
  const REMINDER = calendarEventIdForFollowUp(APPOINTMENT);
  const history = (time: string) =>
    calendarEventIdForRescheduled(APPOINTMENT, time);
  const ARCHIVED_AT = '2029-12-19T00:00:00.000Z';
  const archivePatient = () =>
    db
      .collection('patients')
      .doc(confirmed.patientId)
      .set({ archivedAt: ARCHIVED_AT });
  const deletedJob = { appointmentStatus: 'deleted' };
  /** The booking has an event of its own; no typed one was taken over. */
  async function ownEvent(change: object = {}, job: object = {}) {
    await link().delete();
    await clinic({ ...confirmed, ...change }, job);
    await deliver();
    expect(isThere(OWN)).toBe(true);
  }
  /** Moved to 05:00 and, as `times` says, from which cells. */
  const movedFrom = (...times: string[]) =>
    ownEvent(
      { startsAt: MOVED, calendarRescheduledFrom: times },
      { historyStartsAt: times }
    );

  const REMOVALS: Record<
    string,
    { readonly event: string; readonly job: () => ReturnType<typeof clinic> }
  > = {
    'the record of the booking is deleted': {
      event: OWN,
      job: async () => {
        await ownEvent();
        return clinic({ deleted: true }, deletedJob);
      }
    },
    'the patient is archived': {
      event: OWN,
      job: async () => {
        await ownEvent();
        await archivePatient();
        return clinic(
          {},
          { retentionOperation: 'archive', retentionArchivedAt: ARCHIVED_AT }
        );
      }
    },
    'the reminder is not needed any more': {
      event: REMINDER,
      job: async () => {
        await booking().set({ ...confirmed, status: 'completed' });
        save(REMINDER, at(MOVED));
        return clinic(
          {},
          {
            idempotencyKey: REMINDER,
            appointmentStatus: 'follow_up_not_required',
            followUpSourceId: APPOINTMENT
          }
        );
      }
    },
    'the typed event was given up before': {
      event: OWN,
      job: async () => {
        await takenOver();
        change(HAND, { status: 'cancelled' });
        await sync();
        await refuse();
        await deliver();
        expect(await read(link())).toMatchObject({ state: 'released' });
        return clinic({ deleted: true }, deletedJob);
      }
    }
  };

  it.each(Object.entries(REMOVALS))(
    'waits until it is back when %s',
    async (_, removal) => {
      const job = await removal.job();
      expect(isThere(removal.event)).toBe(true);
      calendarAnswer = 404;
      expect(await deliver()).toMatchObject({ claimed: 1, retried: 1 });
      expect(await read(job)).toMatchObject({
        status: 'pending',
        lastError: LIST_FAILED
      });
      calendarAnswer = undefined;
      await deliver();
      expect(isThere(removal.event)).toBe(false);
      expect(await read(job)).toMatchObject({ status: 'completed' });
      expect(await notDelivered()).toEqual([]);
    }
  );

  it('waits as well for the cell it was moved from, when only that is left', async () => {
    await movedFrom(BOOKED);
    const job = await clinic(
      { deleted: true },
      { ...deletedJob, historyStartsAt: [BOOKED] }
    );
    afterWrite = () => (calendarAnswer = 404);
    await deliver();
    expect([isThere(OWN), isThere(history(BOOKED))]).toEqual([false, true]);
    expect(await read(job)).toMatchObject({ status: 'pending' });
    calendarAnswer = undefined;
    await deliver();
    expect(isThere(history(BOOKED))).toBe(false);
    expect(await read(job)).toMatchObject({ status: 'completed' });
  });

  it.each([
    ['once', BOOKED, MOVED],
    ['and forth again', MOVED, BOOKED]
  ])(
    'waits for the cell of a booking that was moved back %s',
    async (_, to, from) => {
      const calendarRescheduledFrom = [BOOKED, MOVED];
      await ownEvent(
        { startsAt: from, calendarRescheduledFrom },
        { historyStartsAt: calendarRescheduledFrom }
      );
      expect(isThere(history(to))).toBe(true);
      const job = await clinic(
        { startsAt: to },
        { historyStartsAt: calendarRescheduledFrom }
      );
      instead = [
        { what: 'DELETE', status: 404, then: () => (calendarAnswer = 404) }
      ];
      await deliver();
      expect(await read(job)).toMatchObject({
        status: 'pending',
        lastError: LIST_FAILED
      });
      calendarAnswer = undefined;
      await deliver();
      expect(isThere(history(to))).toBe(false);
      expect(isThere(history(from))).toBe(true);
      expect(await read(job)).toMatchObject({ status: 'completed' });
    }
  );

  it('waits when the patient is archived while the event is written', async () => {
    await ownEvent();
    const job = await clinic({ startsAt: MOVED });
    afterWrite = () => {
      calendarAnswer = 404;
      return archivePatient();
    };
    await deliver();
    expect(await read(job)).toMatchObject({
      status: 'pending',
      lastError: LIST_FAILED
    });
    calendarAnswer = undefined;
    await deliver();
    expect(isThere(OWN)).toBe(false);
  });

  it('goes on past the limit of attempts, and is on the list meanwhile', async () => {
    await ownEvent();
    const job = await clinic({ deleted: true }, deletedJob);
    calendarAnswer = 404;
    for (let attempts = 1; attempts <= 14; attempts += 1) {
      await deliver();
      expect(await read(job)).toMatchObject({
        status: 'pending',
        attempts,
        needsOperator: attempts >= 12
      });
    }
    expect(await notDelivered()).toEqual([APPOINTMENT]);
    calendarAnswer = undefined;
    await deliver();
    expect(isThere(OWN)).toBe(false);
    expect(await notDelivered()).toEqual([]);
  });

  it('waits when the calendar was still found for another removal of that batch', async () => {
    await ownEvent();
    const gone = calendarEventIdForAppointment('appointment_002');
    const other = await clinic(
      {},
      { ...deletedJob, appointmentId: 'appointment_002', idempotencyKey: gone }
    );
    const job = await clinic({ deleted: true }, deletedJob);
    instead = [
      { what: 'LIST', status: 200, then: () => (calendarAnswer = 404) }
    ];
    expect(await deliver()).toMatchObject({ completed: 1, retried: 1 });
    expect(await read(other)).toMatchObject({ status: 'completed' });
    expect(await read(job)).toMatchObject({
      status: 'pending',
      lastError: LIST_FAILED
    });
    calendarAnswer = undefined;
    await deliver();
    expect(isThere(OWN)).toBe(false);
  });

  it.each([
    ['LIST', 401, 'pending'],
    ['LIST', 403, 'pending'],
    ['LIST', 429, 'pending'],
    ['LIST', 503, 'pending'],
    ['LIST', 400, 'dead_letter'],
    ['DELETE', 403, 'pending'],
    ['DELETE', 503, 'pending'],
    ['DELETE', 400, 'dead_letter']
  ])(
    'is not done when the %s after a 404 gets a %i, and the job is %s',
    async (what, status, expected) => {
      await ownEvent();
      const job = await clinic({ deleted: true }, deletedJob);
      instead = [
        { what: 'DELETE', status: 404 },
        { what, status },
        // A 401 is asked once more with a new token.
        ...(status === 401 ? [{ what, status }] : [])
      ];
      await deliver();
      expect(isThere(OWN)).toBe(true);
      expect(await read(job)).toMatchObject({
        status: expected,
        lastError: `Calendar ${what.toLowerCase()} failed (${status}).`
      });
      instead = [];
      await sendAgain();
      expect(isThere(OWN)).toBe(false);
      expect(await read(job)).toMatchObject({ status: 'completed' });
    }
  );
});

describe('removing events from a calendar that Google finds', () => {
  const deletedJob = { appointmentStatus: 'deleted' };
  /** Removals of bookings whose events were never written. */
  async function removals(count: number, historyStartsAt: string[] = []) {
    for (let index = 0; index < count; index += 1) {
      const appointmentId = `appointment_${200 + index}`;
      await clinic(
        {},
        {
          ...deletedJob,
          appointmentId,
          idempotencyKey: calendarEventIdForAppointment(appointmentId),
          ...(historyStartsAt.length === 0 ? {} : { historyStartsAt })
        }
      );
    }
    await booking().delete();
  }
  /** As many cells as a booking keeps of its moves. */
  const cellsOf = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      iso(Date.parse(BOOKED) + index * HOUR)
    );
  async function removeWritten() {
    await link().delete();
    await clinic(confirmed);
    await deliver();
    expect(isThere(OWN)).toBe(true);
    return clinic({ deleted: true }, deletedJob);
  }

  it.each([
    ['one', 1, 0],
    ['one with three cells it was moved from', 1, 3],
    ['one with all the cells it can have', 1, CALENDAR_RESCHEDULE_HISTORY_MAX],
    ['ten', 10, 0]
  ])(
    'asks three times for each event of %s that is not there',
    async (_, count, moves) => {
      await removals(count, cellsOf(moves));
      expect(await deliver()).toMatchObject({ completed: count });
      expect(asked).toEqual(
        Array.from({ length: count * (moves + 1) }).flatMap(() => [
          'GET own',
          'LIST',
          'DELETE own'
        ])
      );
    }
  );

  it('asks no more than it has to when the event is there, or was deleted', async () => {
    await removeWritten();
    await deliver();
    expect(asked).toEqual(['GET own', 'DELETE own']);
    // Google knows that it was deleted.
    await clinic({ deleted: true }, deletedJob);
    expect(await deliver()).toMatchObject({ completed: 1 });
    expect(asked).toEqual(['GET own']);
  });

  it('removes an event that Google did not find once', async () => {
    const job = await removeWritten();
    instead = [{ what: 'DELETE', status: 404 }];
    expect(await deliver()).toMatchObject({ completed: 1 });
    expect(asked).toEqual(['GET own', 'DELETE own', 'LIST', 'DELETE own']);
    expect(isThere(OWN)).toBe(false);
    expect(await read(job)).toMatchObject({ status: 'completed' });
  });

  it('is not done when the time of the job runs out, and starts over', async () => {
    const cells = cellsOf(CALENDAR_RESCHEDULE_HISTORY_MAX);
    const last = calendarEventIdForRescheduled(APPOINTMENT, cells.at(-1)!);
    save(last, at(BOOKED));
    await link().delete();
    const job = await clinic(
      { deleted: true },
      { ...deletedJob, historyStartsAt: cells }
    );
    // Only the time a job has as a whole; each request keeps its own.
    const real = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => real(ms > MINUTE ? 60 : ms));
    latency = 10;
    expect(await deliver()).toMatchObject({ completed: 0, retried: 1 });
    timeout.mockRestore();
    expect(await read(job)).toMatchObject({ status: 'pending', attempts: 1 });
    expect(isThere(last)).toBe(true);

    latency = 0;
    expect(await deliver()).toMatchObject({ completed: 1 });
    expect(isThere(last)).toBe(false);
  });
});
