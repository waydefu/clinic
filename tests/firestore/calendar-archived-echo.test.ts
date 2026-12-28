import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  calendarEventIdForAppointment,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import { takeoverClaimId } from '@beauessence/domain/calendar-takeover.node';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreBusinessRetentionRepository } from '../../apps/api/src/firestore/business-delivery-retention.repository.js';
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
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * An archived patient has no event on the calendar: the clinic takes them away
 * itself. The next sync reads that as a deletion, and there is nothing in it
 * for staff to decide.
 */
const SOURCE = 'calendar_source_primary';
const APPOINTMENT = 'appointment_001';
const PATIENT = 'patient_001';
const EVENT_ID = calendarEventIdForAppointment(APPOINTMENT);
const HAND = 'handmadeevent01';
const MINUTE = 60_000;
const BOOKED = '2030-01-02T04:00:00.000Z';
const MOVED = '2030-01-02T05:00:00.000Z';
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);

interface GoogleEvent {
  readonly id: string;
  readonly etag: string;
  readonly status: string;
  readonly start?: { readonly dateTime: string };
  readonly [field: string]: unknown;
}

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let retention: FirestoreBusinessRetentionRepository;
let now: number;
let revision: number;
let google: Map<string, { event: GoogleEvent; revision: number }>;
/** What reading a deleted event gets: 200 with its version, or this. */
let deletedAnswer: number;
/** What the calendar answers every request of the outbox, while it fails. */
let outboxAnswer: number | undefined;
/** Runs once, while Google handles the next write of the outbox. */
let duringWrite: (() => Promise<void>) | undefined;
/** Runs once, just before the sync stores what it read. */
let beforeCommit: (() => Promise<void>) | undefined;
let keys: number;

const iso = (at: number) => new Date(at).toISOString();
const key = (name: string) => `${name}_${String((keys += 1)).padStart(6, '0')}`;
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
/** Somebody changes the event in Google. */
const change = (value: object, id = EVENT_ID): void =>
  save(id, { ...google.get(id)!.event, ...value });

function request(
  url: string,
  method = 'GET',
  body = '{}',
  expected?: string
): { status: number; text: string } {
  const { pathname, searchParams } = new URL(url);
  const named = pathname.split('/events/')[1];
  const reply = (status: number, answer: unknown = {}) => ({
    status,
    text: status === 204 ? '' : JSON.stringify(answer)
  });
  if (method === 'GET' && named === undefined) {
    const token = searchParams.get('syncToken');
    return reply(200, {
      // Google promises only the id of a deleted event.
      items: [...google.values()]
        .filter((stored) => stored.revision > Number(token ?? 0))
        .map(({ event }) =>
          event.status === 'cancelled'
            ? { id: event.id, status: event.status }
            : event
        ),
      nextSyncToken: String(revision)
    });
  }
  const sent = JSON.parse(body) as { readonly id: string };
  const id = named ?? sent.id;
  const stored = google.get(id)?.event;
  if (method === 'GET') {
    if (stored === undefined) return reply(404);
    return stored.status === 'cancelled' && deletedAnswer !== 200
      ? reply(deletedAnswer)
      : reply(200, stored);
  }
  if (expected !== undefined && expected !== stored?.etag) return reply(412);
  if (method === 'DELETE') {
    if (stored === undefined) return reply(404);
    if (stored.status === 'cancelled') return reply(410);
    save(id, { ...stored, status: 'cancelled' });
    return reply(204);
  }
  if (method === 'POST' && stored !== undefined) return reply(409);
  save(id, { ...stored, ...sent, status: 'confirmed' });
  return reply(200, google.get(id)!.event);
}

async function deliver(): Promise<void> {
  now += 90 * MINUTE;
  const port = new GoogleCalendarClient({
    calendarId: 'synthetic-calendar',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: async (url, { method, body, headers }) => {
      if (method !== 'GET') {
        const run = duringWrite;
        duringWrite = undefined;
        await run?.();
      }
      const { status, text } =
        outboxAnswer === undefined
          ? request(url, method, body, headers['If-Match'])
          : { status: outboxAnswer, text: '{}' };
      return { status, text: () => Promise.resolve(text) };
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

async function sync() {
  now += 5 * MINUTE;
  const repository = new FirestoreCalendarSyncRepository(
    db,
    'synthetic-pseudonym-key-32-characters-min'
  );
  const commit = repository.commitSync.bind(repository);
  repository.commitSync = async (input) => {
    const run = beforeCommit;
    beforeCommit = undefined;
    await run?.();
    return commit(input);
  };
  return new CalendarSyncEngine(
    new GoogleCalendarEventReader(
      'synthetic-calendar',
      () => Promise.resolve('synthetic-token'),
      (url) => {
        const { status, text } = request(url as string);
        return Promise.resolve(new Response(text, { status }));
      }
    ),
    repository
  ).run(iso(now));
}

const command = (name: string) => ({
  idempotencyKey: key(name),
  patientId: PATIENT,
  actorRef: 'a'.repeat(64),
  now: iso((now += MINUTE)),
  scope: 'internal_synthetic' as const,
  policy: POLICY,
  check: PASSED_CHECK
});
const archive = () => retention.archive(command('archive_patient'));
const restore = () => retention.restore(command('restore_patient'));

const cards = async () =>
  (await db.collection('calendar_pilot_candidates').get()).docs.map((card) =>
    card.data()
  );
const openCards = async () =>
  (await cards()).filter(({ status }) =>
    ['pending', 'conflict', 'unmatched'].includes(String(status))
  );
async function review(action: 'accept' | 'reject') {
  const [card] = await openCards();
  return new ClinicCalendarReviewApplicationService(
    new FirestoreClinicCalendarCandidateStore(db, bookings),
    () => iso((now += MINUTE)),
    () => undefined
  ).tryReview({
    candidateId: String(card!['candidateId']),
    action,
    command: {
      idempotencyKey: key('review_card'),
      expectedVersion: card!['expectedVersion'] as number
    },
    authentication: { actorId: 'manager_001', actorRole: 'manager' }
  });
}
const booking = () => db.collection(COLLECTIONS.appointments).doc(APPOINTMENT);
const bookingStatus = async () =>
  (await booking().get()).data()?.['status'] as unknown;

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-archived-echo-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db);
  retention = new FirestoreBusinessRetentionRepository(db);
});
const wipe = async () => {
  for (const collection of await db.listCollections())
    await db.recursiveDelete(collection);
};
afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

async function book(
  id: string,
  startsAt: string,
  status: string
): Promise<void> {
  await db.collection(COLLECTIONS.slots).doc(`slot_${id}`).set({
    kind: 'initial',
    startsAt,
    reservationId: id
  });
  await db
    .collection(COLLECTIONS.appointments)
    .doc(id)
    .set({
      slotId: `slot_${id}`,
      startsAt,
      patientId: PATIENT,
      bookingKind: 'initial',
      status,
      createdAt: '2029-12-01T00:00:00.000Z'
    });
  await db
    .collection(OUTBOX_COLLECTION)
    .doc(`outbox_${id}`)
    .set({
      appointmentId: id,
      correlationId: `corr_${id}`,
      causationId: `audit_${id}`,
      idempotencyKey: calendarEventIdForAppointment(id),
      type: 'calendar_projection_requested',
      status: 'pending',
      attempts: 0,
      createdAt: iso(now),
      nextAttemptAt: iso(now)
    });
}

beforeEach(async () => {
  await wipe();
  google = new Map();
  revision = 0;
  keys = 0;
  deletedAnswer = 200;
  outboxAnswer = undefined;
  duringWrite = undefined;
  beforeCommit = undefined;
  // The day after the visit, which nobody marked as arrived or completed.
  now = Date.parse('2030-01-03T01:00:00.000Z');
  await db
    .collection('patients')
    .doc(PATIENT)
    .set({ patientId: PATIENT, name: 'synthetic patient', legalHold: false });
  await book(APPOINTMENT, BOOKED, 'confirmed');
  await db
    .collection(COLLECTIONS.patientBookingGuards)
    .doc(PATIENT)
    .set({ activeAppointmentIds: [APPOINTMENT], updatedAt: iso(now) });
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: SOURCE,
    version: 1,
    expiresAt: '2030-12-31T00:00:00.000Z',
    health: 'healthy',
    inboundEnabled: true,
    outboundEnabled: true
  });
  await db
    .collection('calendar_pilot_sources')
    .doc(SOURCE)
    .set({ displayName: 'synthetic source' });
});

/** The outbox sends what waits, and the sync reads what it did. */
const settle = async () => {
  await deliver();
  await sync();
};
const deleted = { status: 'cancelled' };
const openKinds = async () => (await openCards()).map(({ kind }) => kind);
const eventStatus = (id = EVENT_ID) => google.get(id)?.event.status;

/** Staff typed the event by hand, and the booking took it over. */
async function typedByHand(): Promise<void> {
  save(HAND, { summary: 'synthetic', ...at(BOOKED) });
  const link = {
    appointmentId: APPOINTMENT,
    candidateId: 'candidate_h',
    sourceId: SOURCE,
    externalEventId: HAND
  };
  await db
    .collection('calendar_event_takeovers')
    .doc(APPOINTMENT)
    .set({
      ...link,
      etagAtLink: google.get(HAND)!.event.etag,
      state: 'pending',
      linkedBy: 'manager_001',
      linkedAt: iso(now),
      updatedAt: iso(now)
    });
  await db
    .collection('calendar_event_takeover_events')
    .doc(takeoverClaimId(SOURCE, HAND))
    .set({ ...link, claimedAt: iso(now) });
}

describe('the event that goes away because its patient is archived', () => {
  it.each(['confirmed', 'cancellation_requested', 'arrived'])(
    'asks nobody about a past %s booking, on no later day either',
    async (status) => {
      await book(APPOINTMENT, BOOKED, status);
      await settle();
      expect(eventStatus()).toBe('confirmed');
      await archive();
      await settle();
      expect(eventStatus()).toBe('cancelled');
      expect(await cards()).toEqual([]);
      for (const answer of [200, 404]) {
        deletedAnswer = answer;
        now += 25 * 60 * MINUTE;
        await sync();
      }
      expect(await cards()).toEqual([]);
      expect(await bookingStatus()).toBe(status);
    }
  );

  it('asks nobody about one that staff typed, while the booking still owns it', async () => {
    await typedByHand();
    await settle();
    await archive();
    await deliver();
    expect(eventStatus(HAND)).toBe('cancelled');
    // The worker writes this after Google took the event away.
    await db
      .collection('calendar_event_takeovers')
      .doc(APPOINTMENT)
      .update({ state: 'taken_over' });
    await sync();
    expect(await cards()).toEqual([]);
  });

  it('asks nobody when staff deleted it and no sync read that before', async () => {
    await settle();
    change(deleted);
    await archive();
    await settle();
    expect(await cards()).toEqual([]);
  });

  it('asks about one that was moved, and only about that', async () => {
    await settle();
    await archive();
    await settle();
    change({ ...at(MOVED), status: 'confirmed' });
    await sync();
    expect(await openKinds()).toEqual(['update_appointment']);
    await review('reject');
    await settle();
    expect(eventStatus()).toBe('cancelled');
    expect(await openKinds()).toEqual([]);
  });

  it('keeps a card that staff had before, which changes nothing in Google', async () => {
    await settle();
    change(deleted);
    await sync();
    await archive();
    await settle();
    expect(await openKinds()).toEqual(['cancel_appointment']);
    await review('reject');
    await settle();
    expect(eventStatus()).toBe('cancelled');
    expect(await openKinds()).toEqual([]);
  });

  it('closes that card once Google lists the deletion without a version', async () => {
    await settle();
    change(deleted);
    await sync();
    await archive();
    await settle();
    deletedAnswer = 404;
    now += 25 * 60 * MINUTE;
    await sync();
    expect(await cards()).toMatchObject([{ status: 'superseded' }]);
  });
});

describe('a removal that gets through late', () => {
  /** The patient is archived, and Google fails while the outbox tells it. */
  const waiting = async () => {
    await settle();
    await archive();
    outboxAnswer = 503;
    await deliver();
    outboxAnswer = undefined;
    expect(eventStatus()).toBe('confirmed');
  };

  it.each([
    { what: 'left alone', value: undefined, asks: [] },
    { what: 'renamed', value: { summary: 'synthetic other' }, asks: [] },
    { what: 'deleted', value: deleted, asks: [] },
    { what: 'moved', value: at(MOVED), asks: ['update_appointment'] }
  ])(
    'leaves no card behind when the event was $what meanwhile',
    async ({ value, asks }) => {
      await waiting();
      if (value !== undefined) change(value);
      await sync();
      expect(await openKinds()).toEqual(asks);
      await settle();
      expect(eventStatus()).toBe('cancelled');
      expect(await openKinds()).toEqual([]);
    }
  );

  it('removes nothing once the patient is restored, and a deletion is a question again', async () => {
    await waiting();
    await restore();
    await settle();
    expect(eventStatus()).toBe('confirmed');
    expect(await openKinds()).toEqual([]);
    change(deleted);
    await sync();
    expect(await openKinds()).toEqual(['cancel_appointment']);
  });

  it('is a question when the patient was restored meanwhile, and staff can put the event back', async () => {
    await waiting();
    duringWrite = async () => {
      await restore();
    };
    await settle();
    expect(eventStatus()).toBe('cancelled');
    expect(await openKinds()).toEqual(['cancel_appointment']);
    await review('reject');
    await settle();
    expect(eventStatus()).toBe('confirmed');
    expect(await openKinds()).toEqual([]);
  });
});

describe('a deletion that is still a question', () => {
  it('is one for a patient who was never archived', async () => {
    await settle();
    change(deleted);
    await sync();
    expect(await openKinds()).toEqual(['cancel_appointment']);
  });

  it('is one again once the patient is restored', async () => {
    await settle();
    await archive();
    await settle();
    await restore();
    change({ status: 'confirmed' });
    await settle();
    expect(await openKinds()).toEqual([]);
    change(deleted);
    await sync();
    expect(await openKinds()).toEqual(['cancel_appointment']);
  });

  it('is one when the patient is back before the sync reads the removal', async () => {
    await settle();
    await archive();
    await deliver();
    await restore();
    await settle();
    expect(await openKinds()).toEqual(['cancel_appointment']);
  });

  it.each([
    {
      what: 'the patient is archived and the booking does not say so',
      flag: false,
      patient: { archivedAt: '2030-01-03T02:00:00.000Z' },
      asks: false
    },
    {
      what: 'only the booking says archived, and the patient is not',
      flag: true,
      patient: {},
      asks: true
    },
    {
      what: 'the booking says archived and there is no patient record',
      flag: true,
      patient: undefined,
      asks: false
    },
    {
      what: 'nothing says archived and there is no patient record',
      flag: false,
      patient: undefined,
      asks: true
    }
  ])('goes by the patient record: $what', async ({ flag, patient, asks }) => {
    await settle();
    const record = db.collection('patients').doc(PATIENT);
    if (patient === undefined) await record.delete();
    else await record.set({ patientId: PATIENT, ...patient });
    if (flag) await booking().update({ patientArchived: true });
    change(deleted);
    await sync();
    expect(await openKinds()).toEqual(asks ? ['cancel_appointment'] : []);
  });

  it.each(['', 'a/b', 'a/b/c', 5, null])(
    'is one, and stops no sync, when the booking names the patient %j',
    async (patientId) => {
      await settle();
      await booking().update({ patientId });
      change(deleted);
      await sync();
      expect(await openKinds()).toEqual(['cancel_appointment']);
    }
  );
});

describe('a patient who is archived or restored while the sync runs', () => {
  const changed = 'Calendar appointment changed before sync commit.';
  /** Runs once, after the booking is read and before its patient is. */
  function beforePatientRead(run: () => Promise<unknown>): void {
    const getAll = db.getAll.bind(db);
    db.getAll = async (...references: Parameters<typeof getAll>) => {
      const [first] = references;
      if (!('path' in first) || !first.path.startsWith('patients/'))
        return getAll(...references);
      db.getAll = getAll;
      await run();
      return getAll(...references);
    };
  }

  it.each(['before the patient is read', 'before the sync stores it'])(
    'is judged as they are now: %s',
    async (when) => {
      const meanwhile = (run: () => Promise<unknown>) => {
        if (when === 'before the patient is read') beforePatientRead(run);
        else
          beforeCommit = async () => {
            await run();
          };
      };
      await settle();
      change(deleted);
      meanwhile(archive);
      await expect(sync()).rejects.toThrow(changed);
      await sync();
      expect(await cards()).toEqual([]);

      await settle();
      change({ status: 'confirmed' });
      await sync();
      change(deleted);
      meanwhile(restore);
      await expect(sync()).rejects.toThrow(changed);
      await sync();
      expect(await openKinds()).toEqual(['cancel_appointment']);
    }
  );
});
