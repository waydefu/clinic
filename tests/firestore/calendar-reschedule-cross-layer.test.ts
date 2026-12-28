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
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import { deletionEtag } from '../../apps/worker/src/calendar-sync/deletion-etag.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import {
  CalendarSyncEngine,
  type ExternalCalendarEvent
} from '../../apps/worker/src/calendar-sync/sync-engine.js';
import { GoogleCalendarClient } from '../../apps/worker/src/google-calendar.js';
import { readOutboxQueueSnapshot } from '../../apps/worker/src/internal-test-outbox-runtime.js';
import {
  APPOINTMENTS_COLLECTION,
  OUTBOX_COLLECTION,
  OutboxProcessor
} from '../../apps/worker/src/outbox-processor.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

/**
 * AUD-04: a clinic Calendar reschedule must reach review with its target time.
 *
 * Cross-layer on purpose: the outbound projection is the real
 * OutboxProcessor + GoogleCalendarClient (only the HTTP transport is faked),
 * the inbound step is the real CalendarSyncEngine + Firestore repository, and
 * review is the real ClinicCalendarReviewApplicationService over the real
 * booking repository. A unit test on any one layer cannot see the defect: the
 * clinic title is not a CAL-PILOT title, so the persisted candidate used to
 * lose the event's moved range.
 */
const OUTBOUND_AT = '2026-07-21T09:00:00.000Z';
const SYNC_AT = '2026-08-28T08:00:00.000Z';
const SYNC_AGAIN_AT = '2026-08-28T08:05:00.000Z';
const LATER_SYNC_AT = '2026-08-28T08:10:00.000Z';
const LAST_SYNC_AT = '2026-08-28T08:15:00.000Z';
const REVIEW_AT = '2029-12-15T09:00:00.000Z';
const RETRY_AT = '2029-12-15T09:05:00.000Z';
const RETRY_AGAIN_AT = '2029-12-15T10:05:00.000Z';
const LAST_RETRY_AT = '2029-12-15T11:05:00.000Z';
const SOURCE = 'calendar_source_primary';
const APPOINTMENT = 'appointment_001';
const SLOT_A = 'slot_20300102_1200';
const SLOT_B = 'slot_20300102_1230';
const SLOT_C = 'slot_20300102_1300';
const EVENT_ID = calendarEventIdForAppointment(APPOINTMENT);
/** A refusal that waits, as nobody was asked yet about what Google has now. */
const notRead = {
  status: 'pending',
  lastError: 'Calendar change is not read yet.'
};

let app: App;
let db: Firestore;

async function wipe(): Promise<void> {
  const names = [
    ...Object.values(COLLECTIONS),
    OUTBOX_COLLECTION,
    APPOINTMENTS_COLLECTION,
    'calendar_pilot_configuration',
    'calendar_pilot_sources',
    'calendar_pilot_candidates',
    'calendar_pilot_idempotency',
    'calendar_pilot_mirrors',
    'calendar_pilot_patients',
    'calendar_pilot_audit_events',
    'calendar_pilot_appointments',
    'calendar_event_takeovers',
    'calendar_event_takeover_events'
  ];
  for (const collection of new Set(names)) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function seed(): Promise<void> {
  await db
    .collection(COLLECTIONS.schedules)
    .doc('current')
    .set({
      schemaVersion: 1,
      publishedVersion: 1,
      publishedAt: REVIEW_AT,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [
          {
            weekday: 3,
            intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
          }
        ],
        dateExceptions: [],
        blockedTimes: { initial: [], follow_up: [] }
      }
    });
  await db.collection(COLLECTIONS.slots).doc(SLOT_A).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    reservationId: APPOINTMENT
  });
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT_B)
    .set({ kind: 'initial', startsAt: '2030-01-02T04:30:00.000Z' });
  await db
    .collection(COLLECTIONS.slots)
    .doc(SLOT_C)
    .set({ kind: 'initial', startsAt: '2030-01-02T05:00:00.000Z' });
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).set({
    slotId: SLOT_A,
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed'
  });
  await db.collection(COLLECTIONS.patientBookingGuards).doc('patient_001').set({
    activeAppointmentId: APPOINTMENT,
    status: 'confirmed',
    updatedAt: '2026-07-21T08:00:00.000Z'
  });
  await db.collection(OUTBOX_COLLECTION).doc('outbox_001').set({
    appointmentId: APPOINTMENT,
    correlationId: 'corr_outbox_001',
    causationId: 'audit_appointment_001_confirmed',
    idempotencyKey: EVENT_ID,
    type: 'calendar_projection_requested',
    status: 'pending',
    attempts: 0,
    nextAttemptAt: OUTBOUND_AT
  });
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
  await db.collection('calendar_pilot_patients').doc('A17').set({
    enabled: true
  });
}

/**
 * What the real outbound path puts on the wire for the confirmed appointment.
 * `current` is the event as Google has it when the worker reads it first.
 */
async function projectOutbound(
  at = OUTBOUND_AT,
  current?: ExternalCalendarEvent
): Promise<ExternalCalendarEvent> {
  const posted: string[] = [];
  const calendar = new GoogleCalendarClient({
    calendarId: 'synthetic-calendar',
    getAccessToken: () => Promise.resolve('synthetic-token'),
    fetchImpl: (url, init) => {
      if (init.method === 'GET' && !url.includes('/events/'))
        return Promise.resolve({
          status: 200,
          text: () => Promise.resolve('{}')
        });
      if (init.body !== undefined) posted.push(init.body);
      const isRead = init.method === 'GET';
      return Promise.resolve({
        status: isRead && current === undefined ? 404 : 200,
        text: () => Promise.resolve(isRead ? JSON.stringify(current) : '{}')
      });
    }
  });
  const summary = await new OutboxProcessor(db, calendar).processDue(at);
  expect(summary).toMatchObject({ claimed: 1, completed: 1 });
  expect(posted).toHaveLength(1);
  const body = JSON.parse(posted[0]!) as Pick<
    ExternalCalendarEvent,
    'id' | 'summary' | 'start' | 'end' | 'extendedProperties'
  >;
  return {
    id: body.id,
    etag: 'etag-projected',
    status: 'confirmed',
    summary: body.summary,
    start: body.start,
    end: body.end,
    extendedProperties: body.extendedProperties
  };
}

/** `readVersion` is what Google says when a deletion it listed is read. */
async function runInbound(
  event: ExternalCalendarEvent,
  at: string,
  readVersion?: string
): Promise<void> {
  const engine = new CalendarSyncEngine(
    {
      listEvents: () =>
        Promise.resolve({ events: [event], nextSyncToken: `sync-${at}` }),
      getDeletedEventVersion: () => Promise.resolve(readVersion)
    },
    new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    )
  );
  await engine.run(at);
}

const candidateDocuments = async () =>
  (await db.collection('calendar_pilot_candidates').get()).docs;
const openCards = async () =>
  (await candidateDocuments()).filter(
    (candidate) => candidate.data()['status'] === 'pending'
  );

/** A deletion as Google lists it: an id, and mostly a version. */
const deletion = (version?: string): ExternalCalendarEvent => ({
  id: EVENT_ID,
  etag: version ?? deletionEtag(EVENT_ID),
  status: 'cancelled'
});

/** The workbench moves the booking; its Calendar job is not delivered yet. */
async function moveInClinic(): Promise<void> {
  await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
    slotId: SLOT_B,
    startsAt: '2030-01-02T04:30:00.000Z'
  });
  await db.collection(OUTBOX_COLLECTION).doc('outbox_002').set({
    appointmentId: APPOINTMENT,
    correlationId: 'corr_outbox_002',
    causationId: 'audit_appointment_001_rescheduled',
    idempotencyKey: EVENT_ID,
    type: 'calendar_projection_requested',
    status: 'pending',
    attempts: 0,
    nextAttemptAt: OUTBOUND_AT
  });
}

function reviewService(): ClinicCalendarReviewApplicationService {
  return new ClinicCalendarReviewApplicationService(
    new FirestoreClinicCalendarCandidateStore(
      db,
      new FirestoreBookingRepository(db)
    ),
    () => REVIEW_AT,
    () => undefined
  );
}

const manager = { actorId: 'manager_001', actorRole: 'manager' as const };

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `calendar-reschedule-cross-layer-${Date.now()}`
  );
  db = getFirestore(app);
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await seed();
});

describe('clinic Calendar reschedule: outbound projection -> inbound candidate -> review', () => {
  it('carries the moved start and end into the candidate and applies them on approval', async () => {
    const projected = await projectOutbound();
    // The projection's own echo is not a candidate.
    await runInbound(projected, SYNC_AT);
    expect(await candidateDocuments()).toHaveLength(0);

    // The clinic drags the event to 12:30 in Google Calendar. Google keeps the
    // title and private markers and issues a new ETag.
    await runInbound(
      {
        ...projected,
        etag: 'etag-moved',
        start: { dateTime: '2030-01-02T12:30:00+08:00' },
        end: { dateTime: '2030-01-02T13:30:00+08:00' }
      },
      SYNC_AGAIN_AT
    );

    const candidates = await candidateDocuments();
    expect(candidates).toHaveLength(1);
    const stored = candidates[0]!.data();
    expect(stored).toMatchObject({
      kind: 'update_appointment',
      status: 'pending',
      appointmentId: APPOINTMENT,
      changedFields: ['startsAt', 'endsAt'],
      startsAt: '2030-01-02T04:30:00.000Z',
      endsAt: '2030-01-02T05:30:00.000Z'
    });

    // What the review screen receives.
    const listed = await new FirestoreCalendarPilotRepository(
      db
    ).listCandidates();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      candidateId: candidates[0]!.id,
      kind: 'update_appointment',
      startsAt: '2030-01-02T04:30:00.000Z',
      endsAt: '2030-01-02T05:30:00.000Z'
    });

    // Approving it reschedules through the booking repository to that slot.
    const reviewed = await reviewService().tryReview({
      candidateId: candidates[0]!.id,
      action: 'accept',
      command: {
        idempotencyKey: 'calendar_candidate_cross_layer_01',
        expectedVersion: 1
      },
      authentication: manager
    });
    expect(reviewed?.candidate).toMatchObject({
      status: 'accepted',
      startsAt: '2030-01-02T04:30:00.000Z',
      endsAt: '2030-01-02T05:30:00.000Z'
    });
    const appointment = (
      await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).get()
    ).data();
    expect(appointment).toMatchObject({
      slotId: SLOT_B,
      startsAt: '2030-01-02T04:30:00.000Z',
      status: 'confirmed'
    });
    const slotA = (
      await db.collection(COLLECTIONS.slots).doc(SLOT_A).get()
    ).data();
    expect(slotA?.['reservationId']).toBeUndefined();
  });

  it('refuses both decisions on an older ETag and applies only the current edit', async () => {
    const projected = await projectOutbound();
    await runInbound(projected, SYNC_AT);
    await runInbound(
      {
        ...projected,
        etag: 'etag-first-edit',
        start: { dateTime: '2030-01-02T12:30:00+08:00' },
        end: { dateTime: '2030-01-02T13:30:00+08:00' }
      },
      SYNC_AGAIN_AT
    );
    const old = (await candidateDocuments())[0]!;
    await runInbound(
      {
        ...projected,
        etag: 'etag-latest-edit',
        start: { dateTime: '2030-01-02T13:00:00+08:00' },
        end: { dateTime: '2030-01-02T14:00:00+08:00' }
      },
      '2026-08-28T08:10:00.000Z'
    );
    const current = (await candidateDocuments()).find(
      (candidate) => candidate.id !== old.id
    )!;
    const service = reviewService();
    for (const action of ['accept', 'reject'] as const) {
      await expect(
        service.tryReview({
          candidateId: old.id,
          action,
          command: { idempotencyKey: 'old_edit_' + action, expectedVersion: 1 },
          authentication: manager
        })
      ).rejects.toBeInstanceOf(ConflictError);
    }
    expect(
      (
        await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).get()
      ).data()
    ).toMatchObject({ slotId: SLOT_A });
    await expect(
      service.tryReview({
        candidateId: current.id,
        action: 'accept',
        command: { idempotencyKey: 'current_edit_accept', expectedVersion: 1 },
        authentication: manager
      })
    ).resolves.toMatchObject({ candidate: { status: 'accepted' } });
    expect(
      (
        await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).get()
      ).data()
    ).toMatchObject({ slotId: SLOT_C });
  });

  it('never stores contact fields or the Calendar title on a reschedule candidate', async () => {
    const projected = await projectOutbound();
    await runInbound(projected, SYNC_AT);
    await runInbound(
      {
        ...projected,
        etag: 'etag-moved',
        start: { dateTime: '2030-01-02T13:00:00+08:00' },
        end: { dateTime: '2030-01-02T14:00:00+08:00' }
      },
      SYNC_AGAIN_AT
    );

    const [candidate] = await candidateDocuments();
    expect(candidate?.data()).toMatchObject({
      startsAt: '2030-01-02T05:00:00.000Z',
      endsAt: '2030-01-02T06:00:00.000Z'
    });
    const serialized = JSON.stringify(candidate?.data());
    expect(serialized).not.toContain('suggestedPatientId');
    expect(serialized).not.toContain('phoneDigits');
    expect(serialized).not.toContain('birthMonthDay');
  });

  it('keeps a Calendar delete of the projected event a cancel candidate without a target time', async () => {
    const projected = await projectOutbound();
    await runInbound(projected, SYNC_AT);
    await runInbound(
      { id: projected.id, etag: 'etag-deleted', status: 'cancelled' },
      SYNC_AGAIN_AT
    );

    const [candidate] = await candidateDocuments();
    expect(candidate?.data()).toMatchObject({
      kind: 'cancel_appointment',
      status: 'pending',
      startsAt: null,
      endsAt: null
    });
  });

  it('asks again about a booking that was put back and deleted again, listed without a version', async () => {
    const projected = await projectOutbound();
    await runInbound(projected, SYNC_AT);
    const deleted = (time: number) =>
      runInbound(deletion(), SYNC_AGAIN_AT, `etag-deleted-${time}`);
    /** The card is refused, and only the outbox has not delivered yet. */
    const keep = async (round: number) => {
      const [card] = await openCards();
      await expect(
        reviewService().tryReview({
          candidateId: card!.id,
          action: 'reject',
          command: { idempotencyKey: `keep_000${round}`, expectedVersion: 1 },
          authentication: manager
        })
      ).resolves.toMatchObject({ candidate: { status: 'rejected' } });
      await deleted(round);
      expect(await openCards()).toHaveLength(0);
    };

    await deleted(1);
    expect(await openCards()).toHaveLength(1);
    await keep(1);
    // The outbox puts it back, and it is deleted before the next sync.
    await projectOutbound(REVIEW_AT, deletion('etag-deleted-1'));
    await deleted(2);
    expect(await openCards()).toHaveLength(1);
    await deleted(2);
    expect(await candidateDocuments()).toHaveLength(2);
    await keep(2);

    // This time the sync reads the event that was put back first.
    await projectOutbound(REVIEW_AT, deletion('etag-deleted-2'));
    await runInbound({ ...projected, etag: 'etag-put-back' }, SYNC_AGAIN_AT);
    expect(await openCards()).toHaveLength(0);
    await deleted(3);
    expect((await openCards()).map((card) => card.data())).toMatchObject([
      { kind: 'cancel_appointment', appointmentId: APPOINTMENT }
    ]);
    expect(await candidateDocuments()).toHaveLength(3);
  });

  it.each([
    ['listed with its version', 'etag-deleted-2', undefined],
    ['that has its version when it is read', undefined, 'etag-deleted-2'],
    ['that has no version anywhere', undefined, undefined]
  ])(
    'asks again when the clinic moved the booking before staff decided, about a deletion %s',
    async (_, listed, read) => {
      await runInbound(await projectOutbound(), SYNC_AT);
      await runInbound(
        deletion(listed && 'etag-deleted-1'),
        SYNC_AGAIN_AT,
        read && 'etag-deleted-1'
      );
      const [first] = await openCards();
      // The new time puts the event back, and it is deleted before a sync.
      await moveInClinic();
      await projectOutbound(OUTBOUND_AT);
      await expect(
        reviewService().tryReview({
          candidateId: first!.id,
          action: 'accept',
          command: { idempotencyKey: 'accept_0001', expectedVersion: 1 },
          authentication: manager
        })
      ).resolves.toMatchObject({
        candidate: { status: 'superseded' },
        refusalReason: 'appointment_changed'
      });
      await runInbound(deletion(listed), SYNC_AGAIN_AT, read);

      expect((await openCards()).map((card) => card.data())).toMatchObject([
        { kind: 'cancel_appointment', appointmentId: APPOINTMENT }
      ]);
    }
  );

  describe('a refused deletion the outbox could not deliver yet', () => {
    const outbox = () => db.collection(OUTBOX_COLLECTION);
    /** The event as Google has it now; every write gives it a new version. */
    let current: ExternalCalendarEvent | undefined;
    /** What Google answers instead of doing what a request asks. */
    let failing: {
      readonly method: string;
      readonly status: number;
      readonly text?: string;
    }[];
    /** Whether Google takes a write and then answers that it is unavailable. */
    let writesUnanswered: boolean;
    let writes: number;
    beforeEach(() => {
      current = undefined;
      failing = [];
      writesUnanswered = false;
      writes = 0;
    });

    /** Every request that would change the event, on an outbox run. */
    async function deliver(at = REVIEW_AT): Promise<number> {
      const before = writes;
      const reply = (status: number, body: unknown = null) =>
        Promise.resolve({
          status,
          text: () => Promise.resolve(JSON.stringify(body))
        });
      const calendar = new GoogleCalendarClient({
        calendarId: 'synthetic-calendar',
        getAccessToken: () => Promise.resolve('synthetic-token'),
        fetchImpl: (url, { method, body }) => {
          if (method === 'GET' && !url.includes('/events/'))
            return reply(200, {});
          if (method !== 'GET') writes += 1;
          const refused = failing.find((entry) => entry.method === method);
          if (refused !== undefined)
            return refused.text === undefined
              ? reply(refused.status)
              : Promise.resolve({
                  status: refused.status,
                  text: () => Promise.resolve(refused.text!)
                });
          if (method === 'GET')
            return current === undefined ? reply(404) : reply(200, current);
          if (method === 'POST' && current !== undefined) return reply(409);
          const written = JSON.parse(body ?? '{}') as ExternalCalendarEvent;
          current = {
            ...current,
            ...written,
            id: EVENT_ID,
            status: 'confirmed',
            etag: `etag-written-${writes}`
          };
          return reply(writesUnanswered ? 503 : 200, current);
        }
      });
      await new OutboxProcessor(db, calendar, undefined, () => 0).processDue(
        at
      );
      return writes - before;
    }
    const refuse = async (key: string) => {
      const [card] = await openCards();
      await expect(
        reviewService().tryReview({
          candidateId: card!.id,
          action: 'reject',
          command: { idempotencyKey: key, expectedVersion: 1 },
          authentication: manager
        })
      ).resolves.toMatchObject({ candidate: { status: 'rejected' } });
      return outbox().doc(`outbox_calendar_review_${card!.id}`);
    };

    it.each([
      ['a sync saw it back first', 'pending', true],
      ['a sync saw it back first', 'in_progress', true],
      ['no sync saw it back', 'pending', false],
      ['no sync saw it back', 'in_progress', false]
    ])(
      'does not undo a later deletion staff have to decide: %s, job %s',
      async (_, status, seen) => {
        const projected = await projectOutbound();
        await runInbound(projected, SYNC_AT);
        await runInbound(deletion('etag-deleted-1'), SYNC_AGAIN_AT);
        const old = await refuse('refuse_0001');
        await old.update({
          status,
          attempts: 1,
          ...(status === 'pending'
            ? {}
            : {
                leaseOwner: 'stopped_worker',
                generation: 1,
                leaseExpiresAt: OUTBOUND_AT
              })
        });
        // Somebody brings it back in Google and deletes it again.
        if (seen)
          await runInbound(
            { ...projected, etag: 'etag-put-back' },
            SYNC_AGAIN_AT
          );
        current = deletion('etag-deleted-2');
        await runInbound(current, SYNC_AGAIN_AT);
        expect(await openCards()).toHaveLength(1);

        expect(await deliver()).toBe(0);
        expect((await old.get()).data()).toMatchObject({
          status: 'completed',
          needsOperator: false,
          leaseExpiresAt: null
        });
        expect(await openCards()).toHaveLength(1);

        // What staff decide about the new one is written.
        await refuse('refuse_0002');
        expect(await deliver()).toBe(1);
        expect(current).toMatchObject({ status: 'confirmed' });
      }
    );

    it('does not undo a later move staff have to decide either', async () => {
      const projected = await projectOutbound();
      await runInbound(projected, SYNC_AT);
      await runInbound(deletion('etag-deleted-1'), SYNC_AGAIN_AT);
      await refuse('refuse_0001');
      await runInbound(
        {
          ...projected,
          etag: 'etag-put-back',
          start: { dateTime: '2030-01-02T05:00:00.000Z' },
          end: { dateTime: '2030-01-02T05:30:00.000Z' }
        },
        SYNC_AGAIN_AT
      );
      expect((await openCards()).map((card) => card.data())).toMatchObject([
        { kind: 'update_appointment', startsAt: '2030-01-02T05:00:00.000Z' }
      ]);
      expect(await deliver()).toBe(0);
    });

    it('delivers what the clinic changed itself once staff decided', async () => {
      await runInbound(await projectOutbound(), SYNC_AT);
      await moveInClinic();
      current = deletion('etag-deleted-1');
      await runInbound(current, SYNC_AGAIN_AT);
      expect(await openCards()).toHaveLength(1);
      expect(await deliver()).toBe(0);
      expect((await outbox().doc('outbox_002').get()).data()).toMatchObject({
        status: 'pending',
        attempts: 0,
        needsOperator: false
      });
      await refuse('refuse_0001');
      await deliver();
      expect(current).toMatchObject({
        status: 'confirmed',
        start: { dateTime: '2030-01-02T04:30:00.000Z' }
      });
    });

    /** Refused, and the outbox could not write it yet: it waits to retry. */
    async function refusedAndWaiting() {
      const projected = await projectOutbound();
      await runInbound(projected, SYNC_AT);
      current = deletion('etag-deleted-1');
      await runInbound(current, SYNC_AGAIN_AT);
      const job = await refuse('refuse_0001');
      failing = [{ method: 'PATCH', status: 503 }];
      expect(await deliver()).toBe(1);
      expect((await job.get()).data()).toMatchObject({
        status: 'pending',
        attempts: 1
      });
      failing = [];
      return { projected, job };
    }
    const movedInGoogle = (event: ExternalCalendarEvent) => ({
      ...event,
      etag: 'etag-put-back',
      start: { dateTime: '2030-01-02T05:00:00.000Z' },
      end: { dateTime: '2030-01-02T05:30:00.000Z' }
    });
    const notSent = {
      status: 'completed',
      needsOperator: false,
      lastError: 'Not sent: staff have a newer Google change to decide.'
    };

    describe('retried before the next sync', () => {
      it.each([
        ['listed with its version', 'etag-deleted-2', undefined],
        ['listed without one', undefined, 'etag-deleted-2']
      ])('does not undo a later deletion %s', async (_, listed, read) => {
        const { job } = await refusedAndWaiting();
        current = deletion('etag-deleted-2');
        expect(await deliver(RETRY_AT)).toBe(0);
        expect((await job.get()).data()).toMatchObject(notRead);
        expect(current).toEqual(deletion('etag-deleted-2'));

        await runInbound(deletion(listed), SYNC_AGAIN_AT, read);
        expect((await openCards()).map((card) => card.data())).toMatchObject([
          { kind: 'cancel_appointment', appointmentId: APPOINTMENT }
        ]);
        expect((await job.get()).data()).toMatchObject(notSent);
        // What staff decide about that one is written.
        await refuse('refuse_0002');
        expect(await deliver(RETRY_AT)).toBe(1);
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      it.each([
        ['read', 'etag-deleted-2'],
        ['refused', undefined]
      ])(
        'does not lose a refusal when the later deletion was %s',
        async (_, version) => {
          await runInbound(await projectOutbound(), SYNC_AT);
          await runInbound(deletion(), SYNC_AGAIN_AT, 'etag-deleted-1');
          current = deletion('etag-deleted-2');
          await runInbound(deletion(), LATER_SYNC_AT, version);
          await refuse('refuse_0001');
          await deliver();
          const cards = (await openCards()).length;
          expect({ cards, event: current.status }).toEqual({
            cards: 0,
            event: 'confirmed'
          });
        }
      );

      it.each([
        ['read', 'etag-deleted-2'],
        ['refused', undefined]
      ])(
        'cancels the booking the clinic moved when the later deletion was %s',
        async (_, version) => {
          await runInbound(await projectOutbound(), SYNC_AT);
          await runInbound(deletion(), SYNC_AGAIN_AT, 'etag-deleted-1');
          // The clinic moves the booking, Google has it, and it is deleted.
          await moveInClinic();
          await deliver();
          expect(current).toMatchObject({
            start: { dateTime: '2030-01-02T04:30:00.000Z' }
          });
          current = deletion('etag-deleted-2');
          await runInbound(deletion(), LATER_SYNC_AT, version);
          const [card] = await openCards();
          await expect(
            reviewService().tryReview({
              candidateId: card!.id,
              action: 'accept',
              command: { idempotencyKey: 'accept_0001', expectedVersion: 1 },
              authentication: manager
            })
          ).resolves.toMatchObject({ candidate: { status: 'accepted' } });
          expect(
            (
              await db
                .collection(COLLECTIONS.appointments)
                .doc(APPOINTMENT)
                .get()
            ).data()
          ).toMatchObject({ status: 'cancelled' });
        }
      );

      it.each([
        ['open', false],
        ['closed by staff', true]
      ])(
        'is not held back by a card that writes nothing: %s',
        async (_, closed) => {
          const { job } = await refusedAndWaiting();
          const booking = db
            .collection(COLLECTIONS.appointments)
            .doc(APPOINTMENT);
          const { startsAt } = (await booking.get()).data()!;
          await booking.update({ startsAt: 'unreadable' });
          current = deletion('etag-deleted-2');
          await runInbound(current, LATER_SYNC_AT);
          const [card] = (await candidateDocuments()).filter(
            (candidate) => candidate.data()['status'] === 'unmatched'
          );
          expect(card?.data()).toMatchObject({ kind: 'unmatched' });
          await booking.update({ startsAt });
          if (closed)
            await expect(
              reviewService().tryReview({
                candidateId: card!.id,
                action: 'reject',
                command: { idempotencyKey: 'close_0001', expectedVersion: 1 },
                authentication: manager
              })
            ).resolves.toMatchObject({ candidate: { status: 'rejected' } });

          expect(await deliver(RETRY_AT)).toBe(1);
          expect((await job.get()).data()).not.toMatchObject(notSent);
          expect(current).toMatchObject({ status: 'confirmed' });
        }
      );

      it('writes it when a sync read a later change and asked nothing', async () => {
        const { projected, job } = await refusedAndWaiting();
        await job.update({ status: 'dead_letter', needsOperator: true });
        current = deletion('etag-deleted-2');
        await runInbound(current, LATER_SYNC_AT);
        await refuse('refuse_0002');
        expect(await deliver(RETRY_AT)).toBe(1);
        // The clinic moves the booking. Somebody puts the event back at the time
        // before while the first job is tried again, and the sync leaves that to
        // the job of the clinic, which is given up.
        await moveInClinic();
        await job.update({
          status: 'pending',
          needsOperator: false,
          attempts: 0,
          nextAttemptAt: RETRY_AGAIN_AT
        });
        current = { ...projected, etag: 'etag-put-back' };
        await runInbound(current, LAST_SYNC_AT);
        expect(await openCards()).toHaveLength(0);
        await outbox().doc('outbox_002').update({ status: 'dead_letter' });

        expect(await deliver(RETRY_AGAIN_AT)).toBe(1);
        expect(current).toMatchObject({
          start: { dateTime: '2030-01-02T04:30:00.000Z' }
        });
      });

      it('writes it when no sync reads that calendar any more', async () => {
        const { job } = await refusedAndWaiting();
        await db
          .collection('calendar_pilot_configuration')
          .doc('active')
          .update({ activeSourceId: 'calendar_source_other', version: 2 });
        current = deletion('etag-deleted-2');
        expect(await deliver(RETRY_AT)).toBe(1);
        expect((await job.get()).data()).not.toMatchObject(notSent);
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      it('does not undo a later move', async () => {
        const { projected, job } = await refusedAndWaiting();
        current = movedInGoogle(projected);
        expect(await deliver(RETRY_AT)).toBe(0);
        expect((await job.get()).data()).toMatchObject(notRead);

        await runInbound(current, SYNC_AGAIN_AT);
        expect((await openCards()).map((card) => card.data())).toMatchObject([
          { kind: 'update_appointment', startsAt: '2030-01-02T05:00:00.000Z' }
        ]);
        expect((await job.get()).data()).toMatchObject(notSent);
      });

      it('does not undo a deletion after staff refused a move', async () => {
        const projected = await projectOutbound();
        await runInbound(projected, SYNC_AT);
        current = movedInGoogle(projected);
        await runInbound(current, SYNC_AGAIN_AT);
        const job = await refuse('refuse_0001');
        current = deletion('etag-deleted-1');
        expect(await deliver()).toBe(0);
        expect((await job.get()).data()).toMatchObject(notRead);

        await runInbound(current, SYNC_AGAIN_AT);
        expect((await openCards()).map((card) => card.data())).toMatchObject([
          { kind: 'cancel_appointment' }
        ]);
        expect((await job.get()).data()).toMatchObject(notSent);
      });

      it.each([
        ['the same deletion', () => deletion('etag-deleted-1')],
        ['the event back as the clinic has it', undefined],
        ['nothing under the event id', () => undefined]
      ])('writes what staff decided when Google has %s', async (_, now) => {
        const { projected, job } = await refusedAndWaiting();
        current =
          now === undefined ? { ...projected, etag: 'etag-put-back' } : now();
        expect(await deliver(RETRY_AT)).toBeGreaterThan(0);
        const { lastError, ...settled } = (await job.get()).data()!;
        expect(settled).toMatchObject({ status: 'completed' });
        expect(lastError).not.toBe(notSent.lastError);
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      it('finishes a write that Google took without answering', async () => {
        const projected = await projectOutbound();
        await runInbound(projected, SYNC_AT);
        current = deletion('etag-deleted-1');
        await runInbound(current, SYNC_AGAIN_AT);
        const job = await refuse('refuse_0001');
        writesUnanswered = true;
        expect(await deliver()).toBe(1);
        expect(current).toMatchObject({ status: 'confirmed' });
        expect((await job.get()).data()).toMatchObject({ status: 'pending' });

        writesUnanswered = false;
        expect(await deliver(RETRY_AT)).toBe(1);
        expect((await job.get()).data()).toMatchObject({
          status: 'completed',
          lastError: 'Calendar patch failed (503).'
        });
      });

      it('writes it for a card from before the version was read', async () => {
        const { job } = await refusedAndWaiting();
        const etag = deletionEtag(EVENT_ID);
        const [mirror] = (await db.collection('calendar_pilot_mirrors').get())
          .docs;
        await mirror!.ref.update({ etag });
        const [card] = await candidateDocuments();
        await card!.ref.update({ expectedEtag: etag });
        expect(await deliver(RETRY_AT)).toBe(1);
        expect((await job.get()).data()).toMatchObject({ status: 'completed' });
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      it('writes the clinic time when a sync read the change and asked nothing', async () => {
        const { projected, job } = await refusedAndWaiting();
        // The clinic moved the booking too. Somebody restores the event with the
        // time the clinic had written, and the sync leaves that to the job of
        // the clinic, which is given up.
        await moveInClinic();
        current = { ...projected, etag: 'etag-put-back' };
        await runInbound(current, SYNC_AGAIN_AT);
        expect(await openCards()).toHaveLength(0);
        await outbox().doc('outbox_002').update({ status: 'dead_letter' });

        expect(await deliver(RETRY_AT)).toBe(1);
        expect((await job.get()).data()).toMatchObject({ status: 'completed' });
        expect(current).toMatchObject({
          start: { dateTime: '2030-01-02T04:30:00.000Z' }
        });
      });

      it.each([
        ['still have to decide', false],
        ['refused as well', true]
      ])(
        'does not undo a later deletion staff %s when it is put back in the queue',
        async (_, decided) => {
          const { job } = await refusedAndWaiting();
          // A sync leaves a job that was given up as it is.
          await job.update({ status: 'dead_letter', needsOperator: true });
          current = deletion('etag-deleted-2');
          await runInbound(current, LATER_SYNC_AT);
          expect(await openCards()).toHaveLength(1);
          const later = decided ? await refuse('refuse_0002') : undefined;
          await later?.update({ nextAttemptAt: RETRY_AGAIN_AT });

          await job.update({
            status: 'pending',
            needsOperator: false,
            attempts: 0,
            nextAttemptAt: RETRY_AT
          });
          expect(await deliver(RETRY_AT)).toBe(0);
          expect((await job.get()).data()).toMatchObject(notSent);

          // The later decision has a job of its own.
          await (later === undefined ? refuse('refuse_0002') : undefined);
          expect(await deliver(RETRY_AGAIN_AT)).toBe(1);
          expect(current).toMatchObject({ status: 'confirmed' });
        }
      );

      it.each([
        ['no JSON', '{'],
        ['another event', JSON.stringify({ id: 'other', status: 'cancelled' })],
        ['no version', JSON.stringify({ id: EVENT_ID, status: 'confirmed' })]
      ])('tries again when Google answers with %s', async (_, text) => {
        const { job } = await refusedAndWaiting();
        failing = [{ method: 'GET', status: 200, text }];
        expect(await deliver(RETRY_AT)).toBe(0);
        expect((await job.get()).data()).toMatchObject({
          status: 'pending',
          attempts: 2
        });

        failing = [];
        expect(await deliver(RETRY_AGAIN_AT)).toBe(1);
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      // The sync passes these over, so nobody would be asked again.
      it.each([
        ['deleted', 'completed'],
        ['deleted', 'cancelled'],
        ['deleted', 'no_show'],
        ['moved', 'cancelled'],
        ['moved', 'no_show']
      ])(
        'writes what staff decided when the event was %s and the booking is %s',
        async (change, status) => {
          const projected = await projectOutbound();
          await runInbound(projected, SYNC_AT);
          current = movedInGoogle(projected);
          await runInbound(current, SYNC_AGAIN_AT);
          const job = await refuse('refuse_0001');
          await db
            .collection(COLLECTIONS.appointments)
            .doc(APPOINTMENT)
            .update({ status });
          current =
            change === 'deleted'
              ? deletion('etag-deleted-1')
              : {
                  ...current,
                  etag: 'etag-moved-again',
                  start: { dateTime: '2030-01-02T06:00:00.000Z' },
                  end: { dateTime: '2030-01-02T06:30:00.000Z' }
                };
          const written = {
            status: 'confirmed',
            start: { dateTime: '2030-01-02T04:00:00.000Z' }
          };
          expect(await deliver()).toBe(1);
          expect(current).toMatchObject(written);
          expect((await job.get()).data()).toMatchObject({
            status: 'completed'
          });
          expect((await job.get()).data()).not.toMatchObject(notSent);

          // And that is what the sync leaves alone, asking nothing.
          await runInbound(current, SYNC_AGAIN_AT);
          expect(await openCards()).toEqual([]);
        }
      );

      it('still asks when a completed booking was moved', async () => {
        const projected = await projectOutbound();
        await runInbound(projected, SYNC_AT);
        await runInbound(movedInGoogle(projected), SYNC_AGAIN_AT);
        const job = await refuse('refuse_0001');
        await db
          .collection(COLLECTIONS.appointments)
          .doc(APPOINTMENT)
          .update({ status: 'completed' });
        current = {
          ...movedInGoogle(projected),
          etag: 'etag-moved-again',
          start: { dateTime: '2030-01-02T06:00:00.000Z' },
          end: { dateTime: '2030-01-02T06:30:00.000Z' }
        };
        expect(await deliver()).toBe(0);
        expect((await job.get()).data()).toMatchObject(notRead);
        await runInbound(current, SYNC_AGAIN_AT);
        expect(await openCards()).toHaveLength(1);
        expect((await job.get()).data()).toMatchObject(notSent);
      });

      it('is not held back by a card of an earlier source generation', async () => {
        const { job } = await refusedAndWaiting();
        const [card] = await candidateDocuments();
        // Nobody can decide it any more, and no sync closes it.
        await db
          .collection('calendar_pilot_candidates')
          .doc('earlier_generation')
          .set({
            ...card!.data(),
            candidateId: 'earlier_generation',
            status: 'pending',
            sourceVersion: 0
          });
        current = undefined;
        expect(await deliver(RETRY_AT)).toBe(1);
        expect((await job.get()).data()).toMatchObject({ status: 'completed' });
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      it('writes the second refusal of one deletion that could not be read in between', async () => {
        const { job } = await refusedAndWaiting();
        // Without its version it may be another deletion, so staff are asked.
        await runInbound(deletion(), LATER_SYNC_AT);
        expect((await job.get()).data()).toMatchObject(notSent);
        const second = await refuse('refuse_0002');
        expect(second.id).not.toBe(job.id);

        expect(current).toEqual(deletion('etag-deleted-1'));
        expect(await deliver(RETRY_AT)).toBe(1);
        expect((await second.get()).data()).toMatchObject({
          status: 'completed'
        });
        expect((await second.get()).data()).not.toMatchObject(notSent);
        expect(current).toMatchObject({ status: 'confirmed' });
      });

      it.each([
        [503, 'pending', 2],
        [429, 'pending', 2],
        [403, 'pending', 2],
        [400, 'dead_letter', 2]
      ])(
        'follows the retry rules when the event cannot be read: %i',
        async (status, expected, attempts) => {
          const { job } = await refusedAndWaiting();
          failing = [{ method: 'GET', status }];
          expect(await deliver(RETRY_AT)).toBe(0);
          expect((await job.get()).data()).toMatchObject({
            status: expected,
            attempts
          });
        }
      );

      it('tries what the clinic changed itself again as well', async () => {
        const projected = await projectOutbound();
        await runInbound(projected, SYNC_AT);
        await moveInClinic();
        current = projected;
        failing = [{ method: 'GET', status: 503 }];
        expect(await deliver()).toBe(0);
        expect((await outbox().doc('outbox_002').get()).data()).toMatchObject({
          status: 'pending',
          attempts: 1
        });
        failing = [];
        expect(await deliver(RETRY_AT)).toBe(1);
        expect(current).toMatchObject({
          status: 'confirmed',
          start: { dateTime: '2030-01-02T04:30:00.000Z' }
        });
      });
    });

    it.each(['the sync', 'the outbox'])(
      'keeps an earlier failure on the list when %s settles it unsent',
      async (by) => {
        const failures = async () =>
          (await new FirestoreCalendarDeliveryRepository(db).list()).items.map(
            (item) => item.appointmentId
          );
        const { job } = await refusedAndWaiting();
        await outbox().doc('outbox_earlier').set({
          appointmentId: APPOINTMENT,
          correlationId: 'corr_outbox_earlier',
          causationId: 'audit_appointment_001_confirmed',
          idempotencyKey: EVENT_ID,
          type: 'calendar_projection_requested',
          status: 'dead_letter',
          needsOperator: true,
          attempts: 8,
          createdAt: OUTBOUND_AT,
          nextAttemptAt: OUTBOUND_AT,
          settledAt: OUTBOUND_AT
        });
        expect(await failures()).toEqual([APPOINTMENT]);

        current = deletion('etag-deleted-2');
        // The sync leaves a job that is being sent to the outbox.
        if (by === 'the outbox')
          await job.update({
            status: 'in_progress',
            leaseOwner: 'stopped_worker',
            generation: 1,
            leaseExpiresAt: OUTBOUND_AT
          });
        await runInbound(current, SYNC_AGAIN_AT);
        if (by === 'the outbox') await deliver(RETRY_AT);
        expect((await job.get()).data()).toMatchObject(notSent);
        expect(await failures()).toEqual([APPOINTMENT]);

        // What staff decide next goes out, and that settles the failure.
        await refuse('refuse_0002');
        await deliver(RETRY_AT);
        expect(await failures()).toEqual([]);
      }
    );
  });

  it('opens no candidate for a clinic reschedule before or after the outbox delivers it (F-W12-43)', async () => {
    const projectedOld = await projectOutbound();
    await runInbound(projectedOld, SYNC_AT);
    expect(await candidateDocuments()).toHaveLength(0);

    // The clinic moves the booking to 12:30; the write and its job commit
    // together, and the job is not delivered yet.
    await moveInClinic();

    // Google still shows 12:00 with a fresh ETag: our own stale projection.
    await runInbound(
      { ...projectedOld, etag: 'etag-stale-echo' },
      SYNC_AGAIN_AT
    );
    expect(await candidateDocuments()).toHaveLength(0);

    // The outbox delivers; the event now shows 12:30 and is a plain echo.
    const projectedNew = await projectOutbound(OUTBOUND_AT, {
      ...projectedOld,
      etag: 'etag-stale-echo'
    });
    await runInbound(
      { ...projectedNew, etag: 'etag-delivered' },
      '2026-08-28T08:10:00.000Z'
    );
    expect(await candidateDocuments()).toHaveLength(0);
  });

  it.each([
    ['in_progress', 0],
    ['dead_letter', 1],
    ['completed', 1]
  ] as const)(
    'counts a %s projection job as %i stale-echo candidate(s) (F-W12-43)',
    async (status, expected) => {
      const projectedOld = await projectOutbound();
      await runInbound(projectedOld, SYNC_AT);
      await db.collection(COLLECTIONS.appointments).doc(APPOINTMENT).update({
        slotId: SLOT_B,
        startsAt: '2030-01-02T04:30:00.000Z'
      });
      await db.collection(OUTBOX_COLLECTION).doc('outbox_002').set({
        appointmentId: APPOINTMENT,
        type: 'calendar_projection_requested',
        status
      });
      await runInbound(
        { ...projectedOld, etag: 'etag-stale-echo' },
        SYNC_AGAIN_AT
      );
      expect(await candidateDocuments()).toHaveLength(expected);
    }
  );
});

/**
 * Staff turned a hand-made event into the booking, so what happens to it is a
 * question about the booking. Once the worker has given it up the booking has
 * an event of its own, and only that one is.
 */
describe('a booking that took a hand-made event over', () => {
  const HAND = 'handmadeevent01';
  type GoogleEvent = ExternalCalendarEvent & Record<string, unknown>;
  let google: Map<string, GoogleEvent>;
  let revision: number;
  /** What Google answers a new event with, and whether it is made all the same. */
  let refusesNew: { readonly status: number; readonly made?: true } | undefined;
  /** What happens while the worker waits for each event it reads. */
  let meanwhile: (() => Promise<void>)[];

  const change = (id: string, value: object): void => {
    revision += 1;
    google.set(id, {
      ...google.get(id)!,
      ...value,
      etag: `"g${String(revision)}"`
    });
  };
  const calendar = () =>
    new GoogleCalendarClient({
      calendarId: 'synthetic-calendar',
      getAccessToken: () => Promise.resolve('synthetic-token'),
      fetchImpl: async (url, { method, body }) => {
        const reply = (status: number, value: unknown = null) => ({
          status,
          text: () => Promise.resolve(JSON.stringify(value))
        });
        const sent = JSON.parse(body ?? '{}') as { readonly id: string };
        const id = new URL(url).pathname.split('/events/')[1] ?? sent.id;
        if (method === 'GET') {
          await meanwhile.shift()?.();
          const stored = google.get(id);
          return stored === undefined ? reply(404) : reply(200, stored);
        }
        if (method === 'POST' && google.has(id)) return reply(409);
        const refused = method === 'POST' ? refusesNew : undefined;
        if (refused === undefined || refused.made === true)
          change(id, { ...sent, id, status: 'confirmed' });
        return refused === undefined
          ? reply(200, google.get(id))
          : reply(refused.status);
      }
    });
  const deliver = async (at: string) => {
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
    ).processDue(at);
  };
  const sync = (id: string, at: string) => runInbound(google.get(id)!, at);
  const refuse = async (key: string) => {
    const [card, ...others] = await openCards();
    expect(others).toEqual([]);
    await reviewService().tryReview({
      candidateId: card!.id,
      action: 'reject',
      command: {
        idempotencyKey: key,
        expectedVersion: card!.data()['expectedVersion'] as number
      },
      authentication: manager
    });
    return db
      .collection(OUTBOX_COLLECTION)
      .doc(`outbox_calendar_review_${card!.id}`);
  };
  const allDay = { start: { date: '2030-01-02' }, end: { date: '2030-01-03' } };
  const later = {
    start: { dateTime: '2030-01-02T06:00:00.000Z' },
    end: { dateTime: '2030-01-02T06:30:00.000Z' }
  };
  const deleted = { status: 'cancelled' };
  const booked = {
    status: 'confirmed',
    start: { dateTime: '2030-01-02T04:00:00.000Z' }
  };
  const notSent = {
    status: 'completed',
    lastError: 'Not sent: staff have a newer Google change to decide.'
  };

  beforeEach(async () => {
    revision = 1;
    refusesNew = undefined;
    meanwhile = [];
    google = new Map([
      [
        HAND,
        {
          id: HAND,
          status: 'confirmed',
          etag: '"h1"',
          summary: 'synthetic',
          start: { dateTime: '2030-01-02T04:00:00.000Z' },
          end: { dateTime: '2030-01-02T04:30:00.000Z' }
        }
      ]
    ]);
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
        etagAtLink: '"h1"',
        state: 'pending',
        linkedBy: 'manager_001',
        linkedAt: SYNC_AT,
        updatedAt: SYNC_AT
      });
    await db
      .collection('calendar_event_takeover_events')
      .doc(takeoverClaimId(SOURCE, HAND))
      .set({ ...link, claimedAt: SYNC_AT });
    await deliver(OUTBOUND_AT);
    await sync(HAND, SYNC_AT);
    expect(await openCards()).toEqual([]);
  });

  /** Staff refuse a change; the worker gives the event up and gets no answer. */
  const refusedAndGivenUp = async (
    what: object,
    refused: NonNullable<typeof refusesNew>
  ) => {
    change(HAND, what);
    await sync(HAND, SYNC_AGAIN_AT);
    const job = await refuse('refuse_hand_1');
    refusesNew = refused;
    await deliver(REVIEW_AT);
    refusesNew = undefined;
    expect((await job.get()).data()).toMatchObject({ status: 'pending' });
    expect(
      ['released', 'manual_required'].includes(
        String(
          (
            await db
              .collection('calendar_event_takeovers')
              .doc(APPOINTMENT)
              .get()
          ).data()?.['state']
        )
      )
    ).toBe(true);
    return job;
  };

  describe.each([503, 429])('when Google answered %i', (status) => {
    it.each([
      { first: 'made all-day', since: 'deleted', was: allDay, is: deleted },
      { first: 'made all-day', since: 'moved', was: allDay, is: later },
      {
        first: 'moved and deleted',
        since: 'put back',
        was: { ...later, ...deleted },
        is: { status: 'confirmed' }
      }
    ])(
      'writes a refusal although the event that was $first is $since since',
      async ({ was: first, is: since }) => {
        await refusedAndGivenUp(first, { status });
        change(HAND, since);
        await deliver(RETRY_AT);
        await sync(HAND, LATER_SYNC_AT);
        await deliver(RETRY_AGAIN_AT);
        expect(google.get(EVENT_ID)).toMatchObject(booked);
        expect(await openCards()).toEqual([]);
      }
    );
  });

  it.each([
    { since: 'deleted', is: deleted },
    { since: 'moved', is: later }
  ])(
    'asks about the own event of the booking that was $since since',
    async ({ is: since }) => {
      const job = await refusedAndGivenUp(allDay, { status: 503, made: true });
      change(EVENT_ID, since);
      await deliver(RETRY_AT);
      expect((await job.get()).data()).toMatchObject(notRead);
      expect(google.get(EVENT_ID)).toMatchObject(since);

      await sync(EVENT_ID, LATER_SYNC_AT);
      expect((await job.get()).data()).toMatchObject(notSent);
      await refuse('refuse_own_1');
      await deliver(RETRY_AGAIN_AT);
      expect(google.get(EVENT_ID)).toMatchObject(booked);
    }
  );

  it('is on the list when an older change of the clinic gives the event up and writes no other', async () => {
    const queue = (id: string, createdAt: string, nextAttemptAt: string) =>
      db
        .collection(OUTBOX_COLLECTION)
        .doc(id)
        .set({
          appointmentId: APPOINTMENT,
          correlationId: `corr_${id}`,
          causationId: `audit_${id}`,
          idempotencyKey: EVENT_ID,
          type: 'calendar_projection_requested',
          status: 'pending',
          attempts: 0,
          createdAt,
          nextAttemptAt
        });
    const reported = async () => [
      (await new FirestoreCalendarDeliveryRepository(db).list()).items.length,
      (await readOutboxQueueSnapshot(db, RETRY_AT)).deadLettered
    ];
    // The first of two changes waits to be tried again, the second is written.
    await queue('outbox_first', SYNC_AGAIN_AT, RETRY_AT);
    await queue('outbox_second', LATER_SYNC_AT, REVIEW_AT);
    const written = google.get(HAND)!.etag;
    await deliver(REVIEW_AT);
    expect(google.get(HAND)!.etag).not.toBe(written);
    // Without our marker it is given up at once, and nobody is asked first.
    change(HAND, { extendedProperties: {} });
    refusesNew = { status: 400 };
    await deliver(RETRY_AT);
    refusesNew = undefined;
    await sync(HAND, LAST_SYNC_AT);
    expect(google.has(EVENT_ID)).toBe(false);
    expect(await openCards()).toEqual([]);
    expect(await reported()).toEqual([1, 1]);

    await queue('outbox_third', RETRY_AT, RETRY_AGAIN_AT);
    await deliver(RETRY_AGAIN_AT);
    expect(google.get(EVENT_ID)).toMatchObject(booked);
    expect(await reported()).toEqual([0, 0]);
  });

  it('keeps the refusal when the event is given up while a sync reads it', async () => {
    change(HAND, allDay);
    await sync(HAND, SYNC_AGAIN_AT);
    const job = await refuse('refuse_hand_1');
    change(HAND, later);
    change(HAND, allDay);
    const repository = new FirestoreCalendarSyncRepository(
      db,
      'synthetic-pseudonym-key-32-characters-min'
    );
    const commit = repository.commitSync.bind(repository);
    const link = db.collection('calendar_event_takeovers').doc(APPOINTMENT);
    // The worker gives it up after the sync has asked whose event it is.
    repository.commitSync = async (changes) => {
      if (changes.mutations.length > 0)
        await link.update({ state: 'released' });
      return commit(changes);
    };
    await new CalendarSyncEngine(
      {
        listEvents: () =>
          Promise.resolve({
            events: [google.get(HAND)!],
            nextSyncToken: 'sync-late'
          })
      },
      repository
    )
      .run(LATER_SYNC_AT)
      .catch(() => undefined);
    change(HAND, deleted);
    await sync(HAND, LAST_SYNC_AT);
    expect(await openCards()).toEqual([]);
    expect((await job.get()).data()).not.toMatchObject(notSent);
    await deliver(REVIEW_AT);
    expect(google.get(EVENT_ID)).toMatchObject(booked);
  });

  it('keeps a job whose worker stopped while a sync asks about the event', async () => {
    change(HAND, allDay);
    await sync(HAND, SYNC_AGAIN_AT);
    const job = await refuse('refuse_hand_1');
    // That worker gives the event up after this sync, and stops.
    await job.update({
      status: 'in_progress',
      leaseOwner: 'stopped_worker',
      generation: 1,
      leaseExpiresAt: REVIEW_AT
    });
    change(HAND, { summary: 'synthetic again' });
    await sync(HAND, LATER_SYNC_AT);
    expect(await openCards()).toHaveLength(1);
    await db
      .collection('calendar_event_takeovers')
      .doc(APPOINTMENT)
      .update({ state: 'released' });
    change(HAND, deleted);
    await sync(HAND, LAST_SYNC_AT);
    await deliver(RETRY_AT);
    expect(google.get(EVENT_ID)).toMatchObject(booked);
  });

  it('keeps a job when a sync asks about the event before it is given up', async () => {
    change(HAND, allDay);
    await sync(HAND, SYNC_AGAIN_AT);
    await refuse('refuse_hand_1');
    meanwhile = [
      () => Promise.resolve(),
      async () => {
        change(HAND, { summary: 'synthetic again' });
        await sync(HAND, LATER_SYNC_AT);
      }
    ];
    refusesNew = { status: 503 };
    await deliver(REVIEW_AT);
    refusesNew = undefined;
    change(HAND, deleted);
    await sync(HAND, LAST_SYNC_AT);
    for (const [index] of (await openCards()).entries())
      await refuse(`refuse_again_${String(index)}`);
    await deliver(RETRY_AT);
    await deliver(RETRY_AGAIN_AT);
    expect(google.get(EVENT_ID)).toMatchObject(booked);
  });

  it.each(['before', 'after'])(
    'is asked about when its event is deleted, its title spoiled %s that',
    async (when) => {
      const claim = db
        .collection('calendar_event_takeover_events')
        .doc(takeoverClaimId(SOURCE, HAND));
      const claimed = (await claim.get()).data()!;
      if (when === 'before') await claim.delete();
      change(HAND, { summary: '[預約] A17｜初診' });
      await sync(HAND, SYNC_AGAIN_AT);
      const cards = await candidateDocuments();
      // Whose event it is says enough, so the title asks nothing. Before that
      // staff could only close a card about it.
      expect(cards).toHaveLength(when === 'before' ? 1 : 0);
      await cards[0]?.ref.update({
        kind: 'invalid_format',
        status: 'rejected'
      });
      await claim.set(claimed);

      change(HAND, deleted);
      await sync(HAND, LATER_SYNC_AT);
      expect((await openCards()).map((card) => card.data())).toMatchObject([
        { kind: 'cancel_appointment', appointmentId: APPOINTMENT }
      ]);
    }
  );

  /** Staff refuse a move of the event the booking has of its own by now. */
  const ownMoveRefused = async () => {
    change(HAND, deleted);
    await sync(HAND, SYNC_AGAIN_AT);
    await refuse('refuse_hand_1');
    await deliver(REVIEW_AT);
    const own = google.get(EVENT_ID)!;
    expect(own).toMatchObject(booked);
    await moveInClinic();
    await deliver(REVIEW_AT);
    change(EVENT_ID, later);
    await sync(EVENT_ID, LATER_SYNC_AT);
    return { own, job: await refuse('refuse_own_1') };
  };
  const moved = { start: { dateTime: '2030-01-02T04:30:00.000Z' } };

  it('asks about an earlier write of ours that a sync reads while only a refusal waits', async () => {
    const { own, job } = await ownMoveRefused();
    // It reaches Google late, and a sync reads it while the job runs.
    meanwhile = [
      async () => {
        change(EVENT_ID, own);
        await sync(EVENT_ID, LAST_SYNC_AT);
      }
    ];
    await deliver(RETRY_AT);
    // The sync leaves a job that runs alone, and it leaves the event to the card.
    expect((await job.get()).data()).toMatchObject(notRead);
    expect(await openCards()).toHaveLength(1);
    await deliver(RETRY_AGAIN_AT);
    expect((await job.get()).data()).toMatchObject(notSent);
    await refuse('refuse_own_2');
    await deliver(LAST_RETRY_AT);
    expect(google.get(EVENT_ID)).toMatchObject(moved);
  });

  it('gives a refusal up to an operator when the booking cannot be read', async () => {
    const { job } = await ownMoveRefused();
    const booking = db.collection(COLLECTIONS.appointments).doc(APPOINTMENT);
    const readable = (await booking.get()).data()!;
    await booking.update({ startsAt: 'unreadable' });
    change(EVENT_ID, deleted);
    await deliver(RETRY_AT);
    await sync(EVENT_ID, LAST_SYNC_AT);
    expect((await job.get()).data()).toMatchObject({
      status: 'dead_letter',
      needsOperator: true
    });

    // Once the record is repaired the job is put back in the queue.
    await booking.set(readable);
    await job.update({ status: 'pending', attempts: 0 });
    await deliver(RETRY_AGAIN_AT);
    expect(google.get(EVENT_ID)).toMatchObject(moved);
  });
});
