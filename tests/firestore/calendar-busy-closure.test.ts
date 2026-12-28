import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Schedule, ScheduleClosure } from '@beauessence/domain';

import { CalendarPilotApplicationService } from '../../apps/api/src/calendar/calendar-pilot.application-service.js';
import { ClinicCalendarReviewApplicationService } from '../../apps/api/src/calendar/clinic-calendar-review.application-service.js';
import {
  COLLECTIONS as BOOKING_COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreCalendarPilotRepository } from '../../apps/api/src/firestore/calendar-pilot.repository.js';
import { FirestoreClinicCalendarCandidateStore } from '../../apps/api/src/firestore/clinic-calendar-review.repository.js';
import { FirestoreScheduleRepository } from '../../apps/api/src/firestore/schedule.repository.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { publishScheduleIdempotency } from '../../apps/api/src/idempotency/schedule-idempotency.js';
import { FirestoreCalendarSyncRepository } from '../../apps/worker/src/calendar-sync/firestore-calendar-sync.repository.js';
import {
  CalendarSyncEngine,
  type ExternalCalendarEvent
} from '../../apps/worker/src/calendar-sync/sync-engine.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

// SCHEDULE-CLOSURE-2026-12-17: adopting a Google busy event closes that time.
const NOW = '2029-12-15T09:00:00.000Z';
const SOURCE_ID = 'calendar_source_primary';
// 2030-01-02 is a Wednesday; 04:00Z is 12:00 in Taipei.
const NOON = '2030-01-02T04:00:00.000Z';
const ONE_PM = '2030-01-02T05:00:00.000Z';
const SLOT_ID = 'slot_20300102_1200';
const PILOT_COLLECTIONS = [
  'calendar_pilot_configuration',
  'calendar_pilot_sources',
  'calendar_pilot_candidates',
  'calendar_pilot_mirrors',
  'calendar_pilot_projections',
  'calendar_pilot_availability_blocks',
  'calendar_pilot_appointments',
  'calendar_pilot_patient_guards',
  'calendar_pilot_patients',
  'calendar_pilot_idempotency',
  'calendar_pilot_audit_events',
  'calendar_pilot_outbox'
] as const;

const schedule: Schedule = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    }
  ],
  dateExceptions: []
};
const audit = {
  actorId: 'actor_manager_001',
  actorRole: 'manager',
  correlationId: 'corr_calendar_closure_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};

let app: App;
let db: Firestore;
let schedules: FirestoreScheduleRepository;
let bookings: FirestoreBookingRepository;
let calendar: FirestoreCalendarPilotRepository;

async function wipe(): Promise<void> {
  for (const collection of [
    ...PILOT_COLLECTIONS,
    ...Object.values(BOOKING_COLLECTIONS)
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function publishFirst(draft: Schedule = schedule): Promise<void> {
  await schedules.publish({
    draft,
    expectedVersion: 0,
    slotGeneration: { startDate: '2029-12-15', dayCount: 32 },
    audit,
    requestedAt: NOW,
    idempotency: publishScheduleIdempotency({
      key: 'calendar_closure_seed_0001',
      actorId: audit.actorId,
      expectedVersion: 0,
      schedule: draft
    })
  });
}

function bookingRequest() {
  return {
    appointmentId: 'appointment_calendar_closure_001',
    slotId: SLOT_ID,
    patientId: 'patient_calendar_closure_001',
    bookingKind: 'initial' as const,
    itemId: 'service_consult',
    audit: { ...audit, correlationId: 'corr_booking_calendar_closure_001' },
    requestedAt: NOW,
    idempotency: createAppointmentIdempotency({
      key: 'booking_calendar_closure_0001',
      actorId: audit.actorId,
      patientId: 'patient_calendar_closure_001',
      slotId: SLOT_ID,
      bookingKind: 'initial',
      itemId: 'service_consult'
    })
  };
}

function busy(startsAt: string, endsAt: string) {
  return {
    ok: true,
    kind: 'busy',
    busyReason: 'meeting',
    displayLabel: '忙碌：會議',
    startsAt,
    endsAt
  };
}

async function seedCandidate(input: {
  readonly id: string;
  readonly kind: 'create_block' | 'update_block' | 'release_block';
  readonly startsAt: string;
  readonly endsAt: string;
  readonly localRecordId?: string;
}): Promise<void> {
  await db
    .collection('calendar_pilot_mirrors')
    .doc(`mirror_${input.id}`)
    .set({
      sourceId: SOURCE_ID,
      externalEventId: `external_${input.id}`,
      etag: '"etag-001"',
      localDirty: false,
      parsed: busy(input.startsAt, input.endsAt)
    });
  await db
    .collection('calendar_pilot_candidates')
    .doc(input.id)
    .set({
      candidateId: input.id,
      kind: input.kind,
      status: 'pending',
      displayLabel: '忙碌：會議',
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      sourceVersion: 1,
      sourceId: SOURCE_ID,
      expectedVersion: 0,
      validationErrors: [],
      createdAt: NOW,
      before: null,
      mirrorId: `mirror_${input.id}`,
      expectedEtag: '"etag-001"',
      parsed: busy(input.startsAt, input.endsAt),
      ...(input.localRecordId === undefined
        ? {}
        : { localRecordId: input.localRecordId })
    });
}

const adopt = (candidateId: string, idempotencyKey = `adopt_${candidateId}`) =>
  calendar.reviewCandidate({
    candidateId,
    action: 'accept',
    expectedVersion: 0,
    idempotencyKey,
    actorId: 'manager_001',
    actorRole: 'manager',
    occurredAt: NOW
  });

const published = () => schedules.readPublished();
const closuresOf = async (): Promise<readonly ScheduleClosure[]> =>
  (await published()).schedule?.closures ?? [];

beforeAll(() => {
  app = initializeApp({ projectId: LOCAL_FIREBASE_PROJECT_ID }, 'busy-closure');
  db = getFirestore(app);
  schedules = new FirestoreScheduleRepository(db);
  bookings = new FirestoreBookingRepository(db);
  calendar = new FirestoreCalendarPilotRepository(db, schedules);
});

beforeEach(async () => {
  await wipe();
  await db.collection('patients').doc('patient_calendar_closure_001').set({
    patientId: 'patient_calendar_closure_001',
    phoneDigits: '0900000003'
  });
  await db.collection('calendar_pilot_configuration').doc('active').set({
    activeSourceId: SOURCE_ID,
    version: 1,
    expiresAt: '2030-12-31T04:51:37Z',
    health: 'healthy',
    lastSuccessfulSyncAt: NOW,
    nextScheduledSyncAt: '2029-12-15T09:05:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true
  });
});

afterAll(async () => {
  try {
    await wipe();
  } finally {
    await deleteApp(app);
  }
});

describe('adopting a Google busy event closes that time for customers', () => {
  it('refuses a customer booking afterwards and writes one schedule audit event', async () => {
    await publishFirst();
    await seedCandidate({
      id: 'cand_create',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    const response = await adopt('cand_create');

    expect(await closuresOf()).toEqual([
      {
        date: '2030-01-02',
        startLocalTime: '12:00',
        endLocalTime: '13:00',
        reason: 'meeting',
        calendarBlockId: response.projection?.projectionId
      }
    ]);
    expect((await published()).publishedVersion).toBe(2);
    const event = await db
      .collection(BOOKING_COLLECTIONS.auditEvents)
      .doc('audit_schedule_v2')
      .get();
    expect(event.data()).toMatchObject({
      action: 'schedule_published',
      actorId: 'manager_001',
      reasonCode: 'calendar_adoption'
    });
    expect(
      (
        await db
          .collection(BOOKING_COLLECTIONS.auditEvents)
          .doc('audit_schedule_v3')
          .get()
      ).exists
    ).toBe(false);
    await expect(bookings.reserve(bookingRequest())).rejects.toMatchObject({
      code: 'SLOT_UNAVAILABLE'
    });
  });

  it('replaces the closures of a changed event instead of adding', async () => {
    await publishFirst();
    await seedCandidate({
      id: 'cand_first',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    const first = await adopt('cand_first');
    const blockId = first.projection?.projectionId ?? '';
    await seedCandidate({
      id: 'cand_moved',
      kind: 'update_block',
      startsAt: '2030-01-02T06:00:00.000Z',
      endsAt: '2030-01-02T07:00:00.000Z',
      localRecordId: blockId
    });
    await adopt('cand_moved');

    expect(await closuresOf()).toMatchObject([
      {
        date: '2030-01-02',
        startLocalTime: '14:00',
        endLocalTime: '15:00',
        calendarBlockId: blockId
      }
    ]);
    await expect(bookings.reserve(bookingRequest())).resolves.toBeDefined();
  });

  it('opens the time again when the deletion is adopted', async () => {
    await publishFirst();
    await seedCandidate({
      id: 'cand_first',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    const blockId = (await adopt('cand_first')).projection?.projectionId ?? '';
    await seedCandidate({
      id: 'cand_release',
      kind: 'release_block',
      startsAt: NOON,
      endsAt: ONE_PM,
      localRecordId: blockId
    });
    await adopt('cand_release');

    expect(await closuresOf()).toEqual([]);
    expect((await published()).publishedVersion).toBe(3);
    await expect(bookings.reserve(bookingRequest())).resolves.toBeDefined();
  });

  it('refuses when an open appointment is in that time and changes nothing', async () => {
    await publishFirst();
    await bookings.reserve(bookingRequest());
    await seedCandidate({
      id: 'cand_taken',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });

    await expect(adopt('cand_taken')).rejects.toMatchObject({
      code: 'SCHEDULE_ORPHANS_APPOINTMENTS',
      reason: 'SCHEDULE_ORPHANS_APPOINTMENTS',
      detail: expect.stringContaining('這段已有客人（')
    });

    expect(
      (
        await db.collection('calendar_pilot_candidates').doc('cand_taken').get()
      ).data()
    ).toMatchObject({ status: 'pending', expectedVersion: 0 });
    for (const collection of [
      'calendar_pilot_projections',
      'calendar_pilot_availability_blocks',
      'calendar_pilot_idempotency',
      'calendar_pilot_audit_events',
      'calendar_pilot_outbox'
    ])
      expect((await db.collection(collection).get()).empty).toBe(true);
    expect((await published()).publishedVersion).toBe(1);
    expect(await closuresOf()).toEqual([]);
  });

  it('names the date when the published hours already hold an overlapping extra opening', async () => {
    await publishFirst();
    // Published before overlaps were refused, so it is written directly.
    await db
      .collection(BOOKING_COLLECTIONS.schedules)
      .doc('current')
      .update({
        'schedule.dateExceptions': [
          {
            date: '2030-01-02',
            kind: 'extra_open',
            intervals: [{ startLocalTime: '20:00', endLocalTime: '21:00' }]
          }
        ]
      });
    await seedCandidate({
      id: 'cand_overlap',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });

    await expect(adopt('cand_overlap')).rejects.toMatchObject({
      reason: 'SCHEDULE_INTERVALS_OVERLAP',
      detail:
        '2030/01/02（三）的加開時段和平常的營業時間重疊，先到「營業時間」調整並發布，再回來採用。'
    });
    expect((await published()).publishedVersion).toBe(1);
  });

  it('refuses a busy event while no schedule is published, but takes a deletion', async () => {
    await seedCandidate({
      id: 'cand_early',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    await expect(adopt('cand_early')).rejects.toMatchObject({
      reason: 'CALENDAR_SCHEDULE_NOT_PUBLISHED'
    });
    expect(
      (
        await db.collection('calendar_pilot_candidates').doc('cand_early').get()
      ).data()?.['status']
    ).toBe('pending');
    expect(
      (await db.collection('calendar_pilot_projections').get()).empty
    ).toBe(true);

    await seedCandidate({
      id: 'cand_gone',
      kind: 'release_block',
      startsAt: NOON,
      endsAt: ONE_PM,
      localRecordId: 'block_never_published'
    });
    await expect(adopt('cand_gone')).resolves.toMatchObject({
      candidate: { status: 'accepted' }
    });
    expect((await published()).publishedVersion).toBe(0);
  });

  it('writes one closure per Taipei date for a two-day event', async () => {
    await publishFirst();
    await seedCandidate({
      id: 'cand_two_days',
      kind: 'create_block',
      startsAt: '2030-01-02T14:00:00.000Z',
      endsAt: '2030-01-03T02:00:00.000Z'
    });
    await adopt('cand_two_days');

    expect(
      (await closuresOf()).map((closure) => [
        closure.date,
        closure.startLocalTime,
        closure.endLocalTime
      ])
    ).toEqual([
      ['2030-01-02', '22:00', '23:59'],
      ['2030-01-03', '00:00', '10:00']
    ]);
  });

  it('does not publish twice when the same command is replayed', async () => {
    await publishFirst();
    await seedCandidate({
      id: 'cand_replay',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    const first = await adopt('cand_replay', 'adopt_replay_0001');
    const second = await adopt('cand_replay', 'adopt_replay_0001');

    expect(second).toEqual(first);
    expect((await published()).publishedVersion).toBe(2);
    expect(await closuresOf()).toHaveLength(1);
  });

  it('keeps manual closures, and drops only past calendar-made ones', async () => {
    const manual = {
      date: '2030-01-09',
      startLocalTime: '09:00',
      endLocalTime: '10:00',
      reason: 'other' as const
    };
    const pastManual = { ...manual, date: '2029-12-01' };
    const pastCalendar = {
      ...pastManual,
      reason: 'meeting' as const,
      calendarBlockId: 'block_long_gone'
    };
    await publishFirst({
      ...schedule,
      closures: [manual, pastManual, pastCalendar]
    });
    await seedCandidate({
      id: 'cand_mixed',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    await adopt('cand_mixed');

    const closures = await closuresOf();
    expect(closures).toContainEqual(manual);
    expect(closures).toContainEqual(pastManual);
    expect(closures).not.toContainEqual(pastCalendar);
    expect(closures).toHaveLength(3);
  });

  it('refuses when the schedule would hold more than 366 closures', async () => {
    const filler = {
      date: '2030-02-06',
      startLocalTime: '09:00',
      endLocalTime: '10:00',
      reason: 'other' as const
    };
    await publishFirst({ ...schedule, closures: Array(366).fill(filler) });
    await seedCandidate({
      id: 'cand_full',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });

    await expect(adopt('cand_full')).rejects.toMatchObject({
      reason: 'SCHEDULE_CLOSURES_FULL'
    });
    expect((await published()).publishedVersion).toBe(1);
    expect(
      (
        await db.collection('calendar_pilot_candidates').doc('cand_full').get()
      ).data()?.['status']
    ).toBe('pending');
  });

  describe('with the real sync engine', () => {
    const meeting = {
      id: 'external_meeting',
      etag: '"etag-1"',
      status: 'confirmed' as const,
      summary: '[忙碌] 會議',
      start: { dateTime: '2030-01-02T12:00:00+08:00' },
      end: { dateTime: '2030-01-02T13:00:00+08:00' }
    };
    const repository = () =>
      new FirestoreCalendarSyncRepository(
        db,
        'synthetic-pseudonym-key-32-characters-min'
      );
    const sync = (
      event: ExternalCalendarEvent,
      target: FirestoreCalendarSyncRepository = repository()
    ) =>
      new CalendarSyncEngine(
        {
          listEvents: () =>
            Promise.resolve({ events: [event], nextSyncToken: event.etag })
        },
        target
      ).run(NOW);
    const open = async () =>
      (
        await db
          .collection('calendar_pilot_candidates')
          .where('status', 'in', ['pending', 'unmatched'])
          .get()
      ).docs.map((document) => document.data());
    const acceptOnly = async () => {
      const candidates = await open();
      expect(candidates).toHaveLength(1);
      const candidate = candidates[0]!;
      return calendar.reviewCandidate({
        candidateId: String(candidate['candidateId']),
        action: 'accept',
        expectedVersion: Number(candidate['expectedVersion']),
        idempotencyKey: `accept_${String(candidate['candidateId'])}`,
        actorId: 'manager_001',
        actorRole: 'manager',
        occurredAt: NOW
      });
    };

    const refuseOnly = async () => {
      const [card, ...more] = await open();
      expect(more).toEqual([]);
      return calendar.reviewCandidate({
        candidateId: String(card?.['candidateId']),
        action: 'reject',
        expectedVersion: Number(card?.['expectedVersion']),
        idempotencyKey: `refuse_${String(card?.['candidateId'])}`,
        actorId: 'manager_001',
        actorRole: 'manager',
        occurredAt: NOW
      });
    };
    /** Through both review services, a clinic booking first. */
    const refuseAsOnThePage = async () => {
      const [card] = await open();
      return new CalendarPilotApplicationService(
        calendar,
        { nowUtc: () => NOW },
        new ClinicCalendarReviewApplicationService(
          new FirestoreClinicCalendarCandidateStore(db, bookings),
          () => NOW,
          () => undefined
        )
      ).reviewCandidate(
        String(card?.['candidateId']),
        'reject',
        {
          idempotencyKey: 'settle_on_the_page_0001',
          expectedVersion: Number(card?.['expectedVersion'])
        },
        { actorId: 'manager_001', actorRole: 'manager' }
      );
    };

    beforeEach(async () => {
      await db
        .collection('calendar_pilot_sources')
        .doc(SOURCE_ID)
        .set({ displayName: 'synthetic source' });
      await publishFirst();
      await sync(meeting);
    });

    it('can still open the time after the event was renamed and then deleted', async () => {
      await acceptOnly();
      expect(await closuresOf()).toHaveLength(1);
      await sync({ ...meeting, etag: '"etag-2"', summary: '老師開會' });
      await sync({ id: meeting.id, etag: '"etag-3"', status: 'cancelled' });

      expect(await open()).toMatchObject([
        { kind: 'release_block', startsAt: NOON, endsAt: ONE_PM }
      ]);
      await acceptOnly();
      expect(await closuresOf()).toEqual([]);
      await expect(bookings.reserve(bookingRequest())).resolves.toBeDefined();
    });

    it('can still open the time after the event was deleted as adopted', async () => {
      await acceptOnly();
      await sync({ id: meeting.id, etag: '"etag-2"', status: 'cancelled' });

      expect(await open()).toMatchObject([
        { kind: 'release_block', startsAt: NOON, endsAt: ONE_PM }
      ]);
    });

    describe('restored in Google while the clinic keeps the time closed', () => {
      beforeEach(async () => {
        await acceptOnly();
        await sync({ id: meeting.id, etag: '"etag-2"', status: 'cancelled' });
        const [card] = await open();
        await calendar.reviewCandidate({
          candidateId: String(card?.['candidateId']),
          action: 'reject',
          expectedVersion: Number(card?.['expectedVersion']),
          idempotencyKey: 'keep_closed_0001',
          actorId: 'manager_001',
          actorRole: 'manager',
          occurredAt: NOW
        });
      });

      it('asks nothing when it says what the clinic keeps', async () => {
        await sync({ ...meeting, etag: '"etag-3"' });
        expect(await open()).toEqual([]);
        expect(await closuresOf()).toHaveLength(1);
      });

      it('asks about a changed time, not about one to add', async () => {
        await sync({
          ...meeting,
          etag: '"etag-3"',
          start: { dateTime: '2030-01-02T14:00:00+08:00' },
          end: { dateTime: '2030-01-02T15:00:00+08:00' }
        });
        expect(await open()).toMatchObject([
          { kind: 'update_block', before: { startsAt: NOON, endsAt: ONE_PM } }
        ]);
      });
    });

    it('can still open the time of an event that was a booking before', async () => {
      await db.collection('calendar_pilot_patients').doc('A17').set({
        enabled: true
      });
      await sync({
        ...meeting,
        etag: '"etag-2"',
        summary: '[預約] A17｜初診｜止鼾',
        end: { dateTime: '2030-01-02T12:30:00+08:00' }
      });
      await acceptOnly();
      await sync({ ...meeting, etag: '"etag-3"' });
      // The booking is cancelled now, under the same id as the busy time.
      const link = (await acceptOnly()).projection?.projectionId ?? '';
      expect(
        (
          await db.collection('calendar_pilot_appointments').doc(link).get()
        ).data()
      ).toMatchObject({ status: 'cancelled' });
      await sync({ id: meeting.id, etag: '"etag-4"', status: 'cancelled' });

      expect(await open()).toMatchObject([
        { kind: 'release_block', startsAt: NOON, endsAt: ONE_PM }
      ]);
    });

    describe('an event restored in Google after its busy time was released', () => {
      const renamed = (etag: string, summary: string) => ({
        ...meeting,
        etag,
        summary
      });
      const mirror = async () =>
        (await db.collection('calendar_pilot_mirrors').get()).docs[0]!;

      it('is a new event again, however often it is renamed', async () => {
        await acceptOnly();
        await sync({ id: meeting.id, etag: '"etag-2"', status: 'cancelled' });
        await acceptOnly();
        expect(await closuresOf()).toEqual([]);

        await sync(renamed('"etag-3"', '老師開會'));
        await sync(renamed('"etag-4"', '老師出國'));

        // A linked unmatched card says a clinic booking cannot be read.
        const cards = await open();
        expect(cards).toMatchObject([
          { kind: 'unmatched', appointmentId: null, startsAt: NOON }
        ]);
        expect(cards[0]).not.toHaveProperty('localRecordId');
        expect((await mirror()).data()).not.toHaveProperty('linkId');
      });

      describe('closed with the correction form, which marks the event', () => {
        const linkId = async () => (await mirror()).data()['linkId'] as string;
        /** What the write-back job leaves in Google: our title and the link. */
        const marked = (etag: string, summary: string, link: string) => ({
          ...renamed(etag, summary),
          extendedProperties: { private: { beauessenceLinkId: link } }
        });
        const correct = async () => {
          const [card] = await open();
          return calendar.correctCandidate({
            candidateId: String(card?.['candidateId']),
            expectedVersion: Number(card?.['expectedVersion']),
            kind: 'busy',
            busyReason: 'meeting',
            timeRange: { kind: 'timed', startsAt: NOON, endsAt: ONE_PM },
            idempotencyKey: `correct_${String(card?.['candidateId'])}`,
            actorId: 'manager_001',
            actorRole: 'manager',
            occurredAt: NOW
          });
        };
        /** Corrected, written back, deleted in Google, deletion accepted. */
        async function released(): Promise<string> {
          await sync(renamed('"etag-2"', '老師開會'));
          await correct();
          const link = await linkId();
          await sync(marked('"etag-3"', meeting.summary, link));
          await sync({ id: meeting.id, etag: '"etag-4"', status: 'cancelled' });
          await acceptOnly();
          expect(await closuresOf()).toEqual([]);
          return link;
        }

        it('is a new event again, however often it is renamed', async () => {
          const link = await released();
          await sync(marked('"etag-5"', '老師開會', link));
          await sync(marked('"etag-6"', '老師出國', link));

          const cards = await open();
          expect(cards).toMatchObject([
            { kind: 'unmatched', appointmentId: null, startsAt: NOON }
          ]);
          expect(cards[0]).not.toHaveProperty('localRecordId');
          expect(await linkId()).toBeUndefined();
        });

        it('can be adopted and released again under its old marker', async () => {
          const link = await released();
          await sync(marked('"etag-5"', meeting.summary, link));
          const again = (await acceptOnly()).projection?.projectionId;
          expect(again).not.toBe(link);
          await sync(marked('"etag-6"', '老師開會', link));
          expect(await linkId()).toBe(again);

          await sync({
            ...marked('"etag-7"', '老師開會', link),
            status: 'cancelled'
          });
          await acceptOnly();
          expect(await closuresOf()).toEqual([]);
        });

        it('keeps the link while the write-back is on its way and once it arrived', async () => {
          await sync(renamed('"etag-2"', '老師開會'));
          await correct();
          const link = await linkId();
          // Google still has the old title and no marker.
          await sync(renamed('"etag-3"', '老師開會中'));
          expect(await linkId()).toBe(link);
          await sync(marked('"etag-4"', meeting.summary, link));
          expect(await linkId()).toBe(link);
          expect(await closuresOf()).toMatchObject([{ calendarBlockId: link }]);
        });

        it('does not lose a time that is closed under the marker during a sync', async () => {
          const link = await released();
          await sync(marked('"etag-5"', '老師開會', link));
          // A card written before released links were dropped still carries one.
          const [card] = await open();
          await db
            .collection('calendar_pilot_candidates')
            .doc(String(card?.['candidateId']))
            .update({ localRecordId: link, appointmentId: link });

          const target = repository();
          const commit = target.commitSync.bind(target);
          target.commitSync = async (input) => {
            await correct();
            await commit(input);
          };
          const next = marked('"etag-6"', '老師出國', link);
          await expect(sync(next, target)).rejects.toThrow(
            'Calendar mirror changed before sync commit.'
          );
          await sync(next);
          expect(await linkId()).toBe(link);
          expect(await closuresOf()).toMatchObject([{ calendarBlockId: link }]);
        });
      });

      it('closes the time again when it is adopted again', async () => {
        await acceptOnly();
        await sync({ id: meeting.id, etag: '"etag-2"', status: 'cancelled' });
        await acceptOnly();
        await sync(renamed('"etag-3"', meeting.summary));
        const blockId = (await acceptOnly()).projection?.projectionId;

        expect(await closuresOf()).toMatchObject([
          { startLocalTime: '12:00', calendarBlockId: blockId }
        ]);
        expect((await mirror()).data()['linkId']).toBe(blockId);
        // Deleting it once more still opens the time.
        await sync({ id: meeting.id, etag: '"etag-4"', status: 'cancelled' });
        await acceptOnly();
        expect(await closuresOf()).toEqual([]);
      });

      it('keeps the link when an older card closes the time under it during a sync', async () => {
        const blockId = (await acceptOnly()).projection?.projectionId ?? '';
        await sync({ id: meeting.id, etag: '"etag-2"', status: 'cancelled' });
        await acceptOnly();
        await sync(renamed('"etag-3"', meeting.summary));
        // A card written before released links were dropped still carries one.
        const [card] = await open();
        await (await mirror()).ref.update({ linkId: blockId });
        await db
          .collection('calendar_pilot_candidates')
          .doc(String(card?.['candidateId']))
          .update({ localRecordId: blockId, appointmentId: blockId });

        const target = repository();
        const commit = target.commitSync.bind(target);
        target.commitSync = async (input) => {
          await acceptOnly();
          await commit(input);
        };
        const next = renamed('"etag-4"', '老師開會');
        await expect(sync(next, target)).rejects.toThrow(
          'Calendar mirror changed before sync commit.'
        );
        await sync(next);
        expect((await mirror()).data()['linkId']).toBe(blockId);
        expect(await closuresOf()).toMatchObject([
          { calendarBlockId: blockId }
        ]);
      });
    });

    it('keeps the link of an adopted time that is there but cannot be read', async () => {
      const blockId = (await acceptOnly()).projection?.projectionId ?? '';
      await db
        .collection('calendar_pilot_projections')
        .doc(blockId)
        .update({ startsAt: 7 });
      await sync({ ...meeting, etag: '"etag-2"', summary: '老師開會' });
      await sync({ ...meeting, etag: '"etag-3"', summary: '老師出國' });
      expect(await open()).toMatchObject([
        { kind: 'unmatched', appointmentId: blockId, localRecordId: blockId }
      ]);
    });

    describe('that staff never adopted', () => {
      const later = {
        ...meeting,
        etag: '"etag-2"',
        start: { dateTime: '2030-01-02T15:00:00+08:00' },
        end: { dateTime: '2030-01-02T16:00:00+08:00' }
      };
      const expectNew = async () => {
        const cards = await open();
        expect(cards).toMatchObject([
          { kind: 'create_block', startsAt: '2030-01-02T07:00:00.000Z' }
        ]);
        expect(cards[0]?.['before']).toBeNull();
      };

      it('is still one to add after it was moved', async () => {
        await sync(later);
        await expectNew();
        await refuseOnly();
        expect(await open()).toEqual([]);
        expect(await closuresOf()).toEqual([]);
      });

      it('is still one to add when it was refused and then moved', async () => {
        await refuseOnly();
        await sync(later);
        await expectNew();
        await acceptOnly();
        expect(await closuresOf()).toMatchObject([
          { startLocalTime: '15:00', endLocalTime: '16:00' }
        ]);
      });

      it('can be refused as a booking to add after it was moved', async () => {
        await db.collection('calendar_pilot_patients').doc('A17').set({
          enabled: true
        });
        const booking = {
          id: 'external_booking',
          etag: '"etag-b1"',
          status: 'confirmed' as const,
          summary: '[預約] A17｜初診｜止鼾',
          start: { dateTime: '2030-01-02T14:00:00+08:00' },
          end: { dateTime: '2030-01-02T14:30:00+08:00' }
        };
        await refuseOnly();
        await sync(booking);
        await sync({
          ...booking,
          etag: '"etag-b2"',
          start: { dateTime: '2030-01-02T15:00:00+08:00' },
          end: { dateTime: '2030-01-02T15:30:00+08:00' }
        });
        expect(await open()).toMatchObject([{ kind: 'create_appointment' }]);
        await refuseOnly();
        expect(await open()).toEqual([]);
      });

      it('becomes a booking to make when it was only a place holder', async () => {
        await sync({
          ...meeting,
          etag: '"etag-2"',
          summary: '止鼾初診/合成患者甲0900000801 0520',
          end: { dateTime: '2030-01-02T12:30:00+08:00' }
        });
        expect(await open()).toMatchObject([
          {
            kind: 'unmatched',
            before: null,
            titlePrefill: { name: '合成患者甲' }
          }
        ]);
      });
    });

    it('is asked about as unreadable once the clinic keeps its time', async () => {
      await acceptOnly();
      await sync({
        ...meeting,
        etag: '"etag-2"',
        summary: '止鼾初診/合成患者甲0900000801 0520'
      });
      expect(await open()).toMatchObject([{ kind: 'invalid_format' }]);
    });

    it('can be settled when its time cannot be read, renamed and then deleted', async () => {
      const blockId = (await acceptOnly()).projection?.projectionId ?? '';
      const kept = db.collection('calendar_pilot_projections').doc(blockId);
      await kept.update({ startsAt: 7 });
      await sync({ ...meeting, etag: '"etag-2"', summary: '老師開會' });
      await sync({ id: meeting.id, etag: '"etag-3"', status: 'cancelled' });
      expect(await open()).toMatchObject([{ kind: 'unmatched' }]);
      await refuseAsOnThePage();
      expect(await open()).toEqual([]);
      expect((await kept.get()).get('startsAt')).toBe(7);
    });

    it('can be closed again over one that was taken out of the hours', async () => {
      await acceptOnly();
      const { schedule: current, publishedVersion } = await published();
      const draft = { ...current!, closures: [] };
      const longer = {
        ...meeting,
        id: 'external_leave',
        etag: '"etag-l1"',
        summary: '[忙碌] 休假',
        end: { dateTime: '2030-01-02T14:00:00+08:00' }
      };
      await sync(longer);
      // As long as the time is closed, it is taken.
      await expect(acceptOnly()).rejects.toMatchObject({
        reason: 'SLOT_TAKEN'
      });
      await schedules.publish({
        draft,
        expectedVersion: publishedVersion,
        slotGeneration: { startDate: '2029-12-15', dayCount: 32 },
        audit,
        requestedAt: NOW,
        idempotency: publishScheduleIdempotency({
          key: 'calendar_closure_taken_out_0001',
          actorId: audit.actorId,
          expectedVersion: publishedVersion,
          schedule: draft
        })
      });
      await acceptOnly();
      expect(await closuresOf()).toMatchObject([
        { startLocalTime: '12:00', endLocalTime: '14:00', reason: 'leave' }
      ]);
    });

    it('does not lose the link of an event adopted while it is being synced', async () => {
      const target = repository();
      const commit = target.commitSync.bind(target);
      target.commitSync = async (input) => {
        await acceptOnly();
        await commit(input);
      };
      const moved = {
        ...meeting,
        etag: '"etag-2"',
        end: { dateTime: '2030-01-02T14:00:00+08:00' }
      };
      await expect(sync(moved, target)).rejects.toThrow(
        'Calendar mirror changed before sync commit.'
      );
      // The next run reads the link and proposes a change to the same block.
      await sync(moved);
      await acceptOnly();
      expect(await closuresOf()).toMatchObject([
        { startLocalTime: '12:00', endLocalTime: '14:00' }
      ]);
    });
  });

  it('refuses while bookings are switched off, like publishing the schedule', async () => {
    await publishFirst();
    await seedCandidate({
      id: 'cand_switched_off',
      kind: 'create_block',
      startsAt: NOON,
      endsAt: ONE_PM
    });
    const closedClinic = new FirestoreCalendarPilotRepository(
      db,
      schedules,
      () => {
        throw new Error('bookings are off');
      }
    );
    await expect(
      closedClinic.reviewCandidate({
        candidateId: 'cand_switched_off',
        action: 'accept',
        expectedVersion: 0,
        idempotencyKey: 'adopt_cand_switched_off',
        actorId: 'manager_001',
        actorRole: 'manager',
        occurredAt: NOW
      })
    ).rejects.toThrow('bookings are off');
    expect((await published()).publishedVersion).toBe(1);
    expect(
      (await db.collection('calendar_pilot_projections').get()).empty
    ).toBe(true);
  });
});
