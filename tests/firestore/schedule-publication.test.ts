import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import {
  getFirestore,
  type Firestore,
  type Transaction
} from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { toFollowUpRequest } from '../../apps/api/src/appointments/appointment.application-service.js';
import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import { FirestoreScheduleRepository } from '../../apps/api/src/firestore/schedule.repository.js';
import {
  createAppointmentIdempotency,
  rescheduleAppointmentIdempotency
} from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { publishScheduleIdempotency } from '../../apps/api/src/idempotency/schedule-idempotency.js';
import {
  mapErrorToApiResponse,
  PastScheduleDateError
} from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import {
  OPEN_STATUSES,
  type Schedule,
  type StructuredLog
} from '@beauessence/domain';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);
const projectId = LOCAL_FIREBASE_PROJECT_ID;

const REQUESTED_AT = '2029-12-15T09:00:00.000Z';
const SLOT_ID = 'slot_20300102_1200';

const schedule: Schedule = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [
    {
      weekday: 3,
      intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
    }
  ],
  dateExceptions: [],
  blockedTimes: { initial: ['13:00'], follow_up: ['13:15'] }
};

const audit = {
  actorId: 'actor_manager_001',
  actorRole: 'manager',
  correlationId: 'corr_schedule_firestore_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let schedules: FirestoreScheduleRepository;

describe('published schedule then lazy slot reservation', () => {
  beforeAll(() => {
    app = initializeApp({ projectId }, 'schedule-publication');
    db = getFirestore(app);
    bookings = new FirestoreBookingRepository(db);
    schedules = new FirestoreScheduleRepository(db);
  });

  afterAll(async () => {
    await deleteApp(app);
  });

  beforeEach(async () => {
    for (const [patientId, phoneDigits] of [
      ['patient_schedule_001', '0900000001'],
      ['patient_publish_race_001', '0900000002']
    ] as const)
      await db
        .collection('patients')
        .doc(patientId)
        .set({ patientId, phoneDigits });
    for (const collection of Object.values(COLLECTIONS)) {
      const documents = await db.collection(collection).listDocuments();
      await Promise.all(documents.map((document) => document.delete()));
    }
  });

  it('publishes the grid and books a slot that was never seeded', async () => {
    const published = await schedules.publish({
      draft: schedule,
      expectedVersion: 0,
      slotGeneration: {
        startDate: '2029-12-15',
        dayCount: 32
      },
      audit,
      requestedAt: REQUESTED_AT,
      idempotency: publishScheduleIdempotency({
        key: 'schedule_publish_firestore_0001',
        actorId: audit.actorId,
        expectedVersion: 0,
        schedule
      })
    });
    expect(published.publishedVersion).toBe(1);
    expect(published.slotCount).toBeGreaterThan(0);

    const replayed = await schedules.publish({
      draft: schedule,
      expectedVersion: 0,
      slotGeneration: {
        startDate: '2029-12-15',
        dayCount: 32
      },
      audit,
      requestedAt: REQUESTED_AT,
      idempotency: publishScheduleIdempotency({
        key: 'schedule_publish_firestore_0001',
        actorId: audit.actorId,
        expectedVersion: 0,
        schedule
      })
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.publishedVersion).toBe(1);

    await expect(
      db.collection(COLLECTIONS.slots).doc(SLOT_ID).get()
    ).resolves.toMatchObject({ exists: false });

    const reserved = await bookings.reserve({
      appointmentId: 'appointment_schedule_001',
      slotId: SLOT_ID,
      patientId: 'patient_schedule_001',
      bookingKind: 'initial',
      itemId: 'service_consult',
      audit: { ...audit, correlationId: 'corr_booking_schedule_001' },
      requestedAt: REQUESTED_AT,
      idempotency: createAppointmentIdempotency({
        key: 'booking_schedule_0001',
        actorId: audit.actorId,
        patientId: 'patient_schedule_001',
        slotId: SLOT_ID,
        bookingKind: 'initial',
        itemId: 'service_consult'
      })
    });
    expect(reserved).toMatchObject({
      appointmentId: 'appointment_schedule_001',
      replayed: false,
      startsAt: '2030-01-02T04:00:00.000Z'
    });
    const slot = await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get();
    expect(slot.data()?.['reservationId']).toBe('appointment_schedule_001');
  });
});

// AUD-02: a publication that carries no slot at all, issued while a booking for
// the previously published slot is being created. The two writers must never
// both succeed: that would leave a confirmed appointment on a slot that the
// published grid no longer contains.
const EMPTY_SCHEDULE: Schedule = {
  timeZone: 'Asia/Taipei',
  weeklyAvailability: [],
  dateExceptions: []
};

const SLOT_GENERATION = { startDate: '2029-12-15', dayCount: 32 };

function publishRequest(input: {
  readonly draft: Schedule;
  readonly expectedVersion: number;
  readonly key: string;
  readonly requestedAt?: string;
}) {
  return {
    draft: input.draft,
    expectedVersion: input.expectedVersion,
    slotGeneration: SLOT_GENERATION,
    audit,
    requestedAt: input.requestedAt ?? REQUESTED_AT,
    idempotency: publishScheduleIdempotency({
      key: input.key,
      actorId: audit.actorId,
      expectedVersion: input.expectedVersion,
      schedule: input.draft
    })
  };
}

function bookingRequest() {
  return {
    appointmentId: 'appointment_publish_race_001',
    slotId: SLOT_ID,
    patientId: 'patient_publish_race_001',
    bookingKind: 'initial' as const,
    itemId: 'service_consult',
    audit: { ...audit, correlationId: 'corr_booking_publish_race_001' },
    requestedAt: REQUESTED_AT,
    idempotency: createAppointmentIdempotency({
      key: 'booking_publish_race_0001',
      actorId: audit.actorId,
      patientId: 'patient_publish_race_001',
      slotId: SLOT_ID,
      bookingKind: 'initial',
      itemId: 'service_consult'
    })
  };
}

/**
 * A Firestore whose first transaction runs `beforeTransaction` before it
 * starts and `beforeCommit` after the update function has made all its reads
 * and buffered its writes, just before the SDK commits. Only the repository
 * under test receives it, so the concurrent writer keeps the real database.
 * These two hooks are the two places a booking can commit relative to a
 * publication without any scheduler luck.
 */
function interleavedFirestore(
  real: Firestore,
  hooks: {
    readonly beforeTransaction?: () => Promise<void>;
    readonly beforeCommit?: () => Promise<void>;
  }
): Firestore {
  let armed = true;
  return new Proxy(real, {
    get(target, property) {
      if (property === 'runTransaction') {
        return async (
          update: (transaction: Transaction) => Promise<unknown>,
          options?: unknown
        ) => {
          const first = armed;
          armed = false;
          if (first) await hooks.beforeTransaction?.();
          const run = target.runTransaction.bind(target) as (
            fn: (transaction: Transaction) => Promise<unknown>,
            transactionOptions?: unknown
          ) => Promise<unknown>;
          // The SDK reruns the update function when it retries an aborted
          // commit; the interleaved booking must only be started once.
          let interleaved = false;
          return run(async (transaction) => {
            const result = await update(transaction);
            if (first && !interleaved) {
              interleaved = true;
              await hooks.beforeCommit?.();
            }
            return result;
          }, options);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    }
  });
}

async function publishFirstSchedule(): Promise<void> {
  await schedules.publish(
    publishRequest({
      draft: schedule,
      expectedVersion: 0,
      key: 'schedule_publish_0201'
    })
  );
}

async function appointmentCount(): Promise<number> {
  return (await db.collection(COLLECTIONS.appointments).get()).size;
}

async function publishedVersion(): Promise<number> {
  return (await schedules.readPublished()).publishedVersion;
}

describe('publishing a schedule while a booking is created (AUD-02)', () => {
  beforeAll(() => {
    app = initializeApp({ projectId }, 'schedule-publication-race');
    db = getFirestore(app);
    bookings = new FirestoreBookingRepository(db);
    schedules = new FirestoreScheduleRepository(db);
  });

  afterAll(async () => {
    await deleteApp(app);
  });

  beforeEach(async () => {
    for (const [patientId, phoneDigits] of [
      ['patient_schedule_001', '0900000001'],
      ['patient_publish_race_001', '0900000002']
    ] as const)
      await db
        .collection('patients')
        .doc(patientId)
        .set({ patientId, phoneDigits });
    for (const collection of Object.values(COLLECTIONS)) {
      const documents = await db.collection(collection).listDocuments();
      await Promise.all(documents.map((document) => document.delete()));
    }
  });

  it('names the date of an extra opening that overlaps the weekly hours', async () => {
    await publishFirstSchedule();
    await expect(
      schedules.publish(
        publishRequest({
          draft: {
            ...schedule,
            dateExceptions: [
              {
                date: '2030-01-02',
                kind: 'extra_open',
                intervals: [{ startLocalTime: '20:00', endLocalTime: '21:00' }]
              }
            ]
          },
          expectedVersion: 1,
          key: 'schedule_publish_overlap'
        })
      )
    ).rejects.toMatchObject({
      reason: 'SCHEDULE_INTERVALS_OVERLAP',
      detail: expect.stringContaining('01/02（三）的加開時段')
    });
    expect(await publishedVersion()).toBe(1);
  });

  it('rejects publication and retry when an arrived booking would be orphaned', async () => {
    await publishFirstSchedule();
    const booking = bookingRequest();
    await bookings.reserve(booking);
    const appointmentRef = db
      .collection(COLLECTIONS.appointments)
      .doc(booking.appointmentId);
    const slotRef = db.collection(COLLECTIONS.slots).doc(booking.slotId);
    const guardRef = db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(booking.patientId);
    await appointmentRef.update({ status: 'arrived' });
    const before = await Promise.all([
      appointmentRef.get(),
      slotRef.get(),
      guardRef.get()
    ]);
    expect(before.every((snapshot) => snapshot.exists)).toBe(true);
    expect(before[0]?.data()?.['status']).toBe('arrived');
    expect(before[1]?.data()?.['reservationId']).toBe(booking.appointmentId);

    const request = publishRequest({
      draft: EMPTY_SCHEDULE,
      expectedVersion: 1,
      key: 'schedule-publish-arrived-characterization'
    });
    await expect(schedules.publish(request)).rejects.toMatchObject({
      code: 'SCHEDULE_ORPHANS_APPOINTMENTS'
    });
    await expect(schedules.publish(request)).rejects.toMatchObject({
      code: 'SCHEDULE_ORPHANS_APPOINTMENTS'
    });
    const after = await Promise.all([
      appointmentRef.get(),
      slotRef.get(),
      guardRef.get()
    ]);
    expect(after.map((snapshot) => snapshot.data())).toEqual(
      before.map((snapshot) => snapshot.data())
    );
    expect(await publishedVersion()).toBe(1);
    expect((await schedules.readPublished()).schedule).toEqual(schedule);
  });

  it.each([
    { status: 'arrived', now: '2030-01-02T16:00:00.000Z', blocked: false },
    { status: 'confirmed', now: '2030-01-02T16:00:00.000Z', blocked: false },
    { status: 'arrived', now: '2030-01-01T16:00:00.000Z', blocked: true },
    { status: 'confirmed', now: '2029-12-31T16:00:00.000Z', blocked: true }
  ])(
    'applies the Taipei date boundary for $status at $now',
    async ({ status, now, blocked }) => {
      await publishFirstSchedule();
      const booking = bookingRequest();
      await bookings.reserve(booking);
      const appointmentRef = db
        .collection(COLLECTIONS.appointments)
        .doc(booking.appointmentId);
      await appointmentRef.update({ status });
      const request = publishRequest({
        draft: EMPTY_SCHEDULE,
        expectedVersion: 1,
        key: 'schedule-publish-day-boundary',
        requestedAt: now
      });
      if (blocked) {
        await expect(schedules.publish(request)).rejects.toMatchObject({
          code: 'SCHEDULE_ORPHANS_APPOINTMENTS'
        });
        expect(await publishedVersion()).toBe(1);
      } else {
        await expect(schedules.publish(request)).resolves.toMatchObject({
          publishedVersion: 2
        });
      }
      expect((await appointmentRef.get()).data()?.['status']).toBe(status);
    }
  );

  it('refuses a publication that orphans a booking created after its first read', async () => {
    await publishFirstSchedule();
    const racing = new FirestoreScheduleRepository(
      interleavedFirestore(db, {
        beforeTransaction: async () => {
          await bookings.reserve(bookingRequest());
        }
      })
    );

    await expect(
      racing.publish(
        publishRequest({
          draft: EMPTY_SCHEDULE,
          expectedVersion: 1,
          key: 'schedule_publish_0202'
        })
      )
    ).rejects.toMatchObject({ code: 'SCHEDULE_ORPHANS_APPOINTMENTS' });

    expect(await appointmentCount()).toBe(1);
    expect(await publishedVersion()).toBe(1);
  });

  it('never lets a booking commit inside the publication transaction and both succeed', async () => {
    await publishFirstSchedule();
    let booking: Promise<unknown> | undefined;
    const racing = new FirestoreScheduleRepository(
      interleavedFirestore(db, {
        beforeCommit: async () => {
          // Start the booking while the publication holds its reads and has
          // buffered its writes, and give it a bounded window to commit. A transaction that pessimistically
          // blocks it is also a valid outcome, so do not wait forever.
          const started = bookings.reserve(bookingRequest());
          booking = started;
          await Promise.race([
            started.then(
              () => undefined,
              () => undefined
            ),
            new Promise((resolve) => setTimeout(resolve, 2_000))
          ]);
        }
      })
    );

    await racing
      .publish(
        publishRequest({
          draft: EMPTY_SCHEDULE,
          expectedVersion: 1,
          key: 'schedule_publish_0203'
        })
      )
      .then(
        () => undefined,
        () => undefined
      );
    await booking?.then(
      () => undefined,
      () => undefined
    );

    const bookingCommitted = (await appointmentCount()) === 1;
    const publicationCommitted = (await publishedVersion()) === 2;
    expect(booking).toBeDefined();
    expect(bookingCommitted && publicationCommitted).toBe(false);
    expect(bookingCommitted || publicationCommitted).toBe(true);
  });

  it('keeps one winner when a publication and a booking really race', async () => {
    for (let round = 0; round < 6; round += 1) {
      for (const collection of Object.values(COLLECTIONS)) {
        const documents = await db.collection(collection).listDocuments();
        await Promise.all(documents.map((document) => document.delete()));
      }
      await publishFirstSchedule();

      await Promise.allSettled([
        schedules.publish(
          publishRequest({
            draft: EMPTY_SCHEDULE,
            expectedVersion: 1,
            key: `schedule_publish_race_${round}_b`
          })
        ),
        bookings.reserve(bookingRequest())
      ]);

      const bookingCommitted = (await appointmentCount()) === 1;
      const publicationCommitted = (await publishedVersion()) === 2;
      expect(bookingCommitted && publicationCommitted).toBe(false);
    }
  });

  // SCHEDULE-CLOSURE-2026-12-17
  const CLOSED_SLOT_SCHEDULE: Schedule = {
    ...schedule,
    closures: [
      {
        date: '2030-01-02',
        startLocalTime: '12:00',
        endLocalTime: '12:30',
        reason: 'meeting'
      }
    ]
  };

  it('keeps one winner when a closure over the slot races a booking of it', async () => {
    for (let round = 0; round < 4; round += 1) {
      for (const collection of Object.values(COLLECTIONS)) {
        const documents = await db.collection(collection).listDocuments();
        await Promise.all(documents.map((document) => document.delete()));
      }
      await publishFirstSchedule();

      await Promise.allSettled([
        schedules.publish(
          publishRequest({
            draft: CLOSED_SLOT_SCHEDULE,
            expectedVersion: 1,
            key: `schedule_publish_closure_${round}`
          })
        ),
        bookings.reserve(bookingRequest())
      ]);

      const bookingCommitted = (await appointmentCount()) === 1;
      const publicationCommitted = (await publishedVersion()) === 2;
      expect(bookingCommitted && publicationCommitted).toBe(false);
      expect(bookingCommitted || publicationCommitted).toBe(true);
    }
  });

  it('refuses a closure over an existing booking, and a draft that drops closures', async () => {
    await publishFirstSchedule();
    await bookings.reserve(bookingRequest());
    await expect(
      schedules.publish(
        publishRequest({
          draft: CLOSED_SLOT_SCHEDULE,
          expectedVersion: 1,
          key: 'schedule_publish_closure_orphan'
        })
      )
    ).rejects.toMatchObject({ code: 'SCHEDULE_ORPHANS_APPOINTMENTS' });
    expect(await publishedVersion()).toBe(1);

    const elsewhere: Schedule = {
      ...schedule,
      closures: [
        {
          date: '2030-01-03',
          startLocalTime: '14:00',
          endLocalTime: '15:00',
          reason: 'leave'
        }
      ]
    };
    await schedules.publish(
      publishRequest({
        draft: elsewhere,
        expectedVersion: 1,
        key: 'schedule_publish_closure_elsewhere'
      })
    );
    await expect(
      schedules.publish(
        publishRequest({
          draft: schedule,
          expectedVersion: 2,
          key: 'schedule_publish_closure_dropped'
        })
      )
    ).rejects.toMatchObject({ code: 'SCHEDULE_VERSION_CONFLICT' });
    await expect(
      schedules.publish(
        publishRequest({
          draft: { ...schedule, closures: [] },
          expectedVersion: 2,
          key: 'schedule_publish_closure_cleared'
        })
      )
    ).resolves.toMatchObject({ publishedVersion: 3 });
  });

  // 存著的班表壞了是系統的事：回「輸入內容不正確」的話沒有人會被通知。
  it('answers an unreadable stored timetable as a system failure, for every write', async () => {
    await publishFirstSchedule();
    await db
      .collection(COLLECTIONS.schedules)
      .doc('current')
      .update({ publishedVersion: 'x' });
    // A finished visit, whose follow-up is checked against the timetable.
    const visit = db
      .collection(COLLECTIONS.appointments)
      .doc('appointment_visit_done');
    await visit.set({
      patientId: 'patient_schedule_001',
      slotId: 'slot_visit_done',
      startsAt: '2029-12-12T04:00:00.000Z',
      bookingKind: 'initial',
      status: 'completed'
    });
    for (const write of [
      () => bookings.reserve(bookingRequest()),
      () =>
        bookings.recordFollowUp(
          toFollowUpRequest(
            visit.id,
            {
              idempotencyKey: 'follow_up_unreadable_01',
              decision: 'required',
              dueDate: '2030-01-02',
              dueTime: '12:15'
            },
            { requestedAt: REQUESTED_AT, audit }
          )
        ),
      () =>
        schedules.publish(
          publishRequest({
            draft: schedule,
            expectedVersion: 1,
            key: 'publish_over_unreadable'
          })
        )
    ]) {
      const error: unknown = await write().catch((reason: unknown) => reason);
      expect(mapErrorToApiResponse(error, 'corr_timetable')).toMatchObject({
        status: 500,
        body: { error: { code: 'INTERNAL_ERROR' } }
      });
    }
    expect((await visit.get()).data()).not.toHaveProperty('followUpDecision');
    expect(await appointmentCount()).toBe(1);
  });

  // OWNER-ANSWERS-2026-12-28：年份打錯最常見。發布時是台北 2029-12-15 17:00。
  describe('a day that is already over', () => {
    const closure = (date: string) => ({
      date,
      startLocalTime: '12:00',
      endLocalTime: '12:30',
      reason: 'meeting' as const
    });
    const send = (draft: Schedule, expectedVersion: number, key: string) =>
      schedules.publish(publishRequest({ draft, expectedVersion, key }));

    it.each<[string, Partial<Schedule>]>([
      [
        'a day off',
        { dateExceptions: [{ date: '2029-12-14', kind: 'closed' }] }
      ],
      [
        'extra hours',
        {
          dateExceptions: [
            {
              date: '2029-01-02',
              kind: 'extra_open',
              intervals: [{ startLocalTime: '10:00', endLocalTime: '11:00' }]
            }
          ]
        }
      ],
      ['a closed time', { closures: [closure('2029-12-14')] }]
    ])(
      'cannot be added as %s, and nothing is published',
      async (_name, more) => {
        await publishFirstSchedule();
        const error: unknown = await send(
          { ...schedule, ...more },
          1,
          'publish_past_day_1'
        ).catch((reason: unknown) => reason);
        expect(mapErrorToApiResponse(error, 'corr_past')).toMatchObject({
          status: 400,
          body: {
            error: {
              code: 'VALIDATION_FAILED',
              message: '這一天已經過了，請檢查年份。',
              correlationId: 'corr_past'
            }
          }
        });
        expect(await publishedVersion()).toBe(1);
      }
    );

    it('may be today, and stays when it was published before', async () => {
      await publishFirstSchedule();
      const today = { ...schedule, closures: [closure('2029-12-15')] };
      await send(today, 1, 'publish_today_1');
      // A month later that day is over; other changes still go through.
      await schedules.publish(
        publishRequest({
          draft: {
            ...today,
            closures: [...today.closures, closure('2030-02-06')]
          },
          expectedVersion: 2,
          key: 'publish_a_month_later',
          requestedAt: '2030-01-14T16:00:00.000Z'
        })
      );
      expect(await publishedVersion()).toBe(3);
    });

    // 每年同一天休診的節日最容易打錯年份：去年那一天本來就有，也要擋得到。
    it('is refused with other content, although that day was published before', async () => {
      const day = '2029-12-15';
      const before: Schedule = {
        ...schedule,
        dateExceptions: [{ date: day, kind: 'closed' }],
        closures: [closure(day)]
      };
      await publishFirstSchedule();
      await send(before, 1, 'publish_the_day_1');
      const later = (draft: Schedule, key: string) =>
        schedules.publish(
          publishRequest({
            draft,
            expectedVersion: 2,
            key,
            requestedAt: '2030-01-14T16:00:00.000Z'
          })
        );
      for (const [key, more] of [
        [
          'publish_more_closed',
          {
            closures: [
              closure(day),
              {
                ...closure(day),
                startLocalTime: '13:00',
                endLocalTime: '14:00'
              }
            ]
          }
        ],
        [
          'publish_other_reason',
          { closures: [{ ...closure(day), reason: 'other' as const }] }
        ],
        [
          'publish_open_instead',
          {
            dateExceptions: [
              {
                date: day,
                kind: 'extra_open' as const,
                intervals: [{ startLocalTime: '10:00', endLocalTime: '11:00' }]
              }
            ]
          }
        ]
      ] as const)
        await expect(
          later({ ...before, ...more }, key),
          key
        ).rejects.toBeInstanceOf(PastScheduleDateError);
      expect(await publishedVersion()).toBe(2);
      // Untouched, or taken out: neither adds anything.
      await expect(later(before, 'publish_untouched_1')).resolves.toMatchObject(
        { publishedVersion: 3 }
      );
    });

    it('is judged by the date in Taipei', async () => {
      await publishFirstSchedule();
      const at = (requestedAt: string, key: string) =>
        schedules.publish(
          publishRequest({
            draft: { ...schedule, closures: [closure('2029-12-15')] },
            expectedVersion: 1,
            key,
            requestedAt
          })
        );
      await expect(
        at('2029-12-15T16:00:00.000Z', 'publish_after_midnight')
      ).rejects.toBeInstanceOf(PastScheduleDateError);
      await expect(
        at('2029-12-15T15:59:59.000Z', 'publish_before_midnight')
      ).resolves.toMatchObject({ publishedVersion: 2 });
    });
  });

  it('refuses to move a booking onto a closed time, and moves nothing', async () => {
    const move = (targetSlotId: string, key: string) =>
      bookings.reschedule({
        appointmentId: bookingRequest().appointmentId,
        targetSlotId,
        audit,
        requestedAt: REQUESTED_AT,
        idempotency: rescheduleAppointmentIdempotency({
          key,
          actorId: audit.actorId,
          appointmentId: bookingRequest().appointmentId,
          targetSlotId
        })
      });
    await publishFirstSchedule();
    await bookings.reserve(bookingRequest());
    await move('slot_20300102_1400', 'move_off_closed_time');
    await schedules.publish(
      publishRequest({
        draft: CLOSED_SLOT_SCHEDULE,
        expectedVersion: 1,
        key: 'schedule_publish_closure_move'
      })
    );
    const row = db
      .collection(COLLECTIONS.appointments)
      .doc(bookingRequest().appointmentId);
    const before = (await row.get()).data();
    await expect(move(SLOT_ID, 'move_onto_closed_time')).rejects.toMatchObject({
      code: 'SLOT_UNAVAILABLE'
    });
    expect((await row.get()).data()).toEqual(before);
  });

  it('refuses the same key with other hours', async () => {
    await publishFirstSchedule();
    const send = (draft: Schedule) =>
      schedules.publish(
        publishRequest({ draft, expectedVersion: 1, key: 'publish_same_key' })
      );
    await send({ ...schedule, closures: [] });
    await expect(send(CLOSED_SLOT_SCHEDULE)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
    expect(await publishedVersion()).toBe(2);
  });

  describe('a stored row nobody can read', () => {
    const logs: StructuredLog[] = [];
    const listening = () =>
      new FirestoreScheduleRepository(db, { emit: (log) => logs.push(log) });
    const again = () =>
      publishRequest({
        draft: schedule,
        expectedVersion: 1,
        key: 'publish_beside_unreadable'
      });
    beforeEach(() => {
      logs.length = 0;
    });

    // 發布用不到時段的內容；一格讀不懂不能讓主管整個改不了營業時間。
    it('does not stop a publication when it is a slot, and leaves a line', async () => {
      await publishFirstSchedule();
      for (const id of [SLOT_ID, 'slot_20300102_1230'])
        await db
          .collection(COLLECTIONS.slots)
          .doc(id)
          .set({ kind: 'nonsense', startsAt: '2030-01-02T04:00:00.000Z' });
      await expect(listening().publish(again())).resolves.toMatchObject({
        publishedVersion: 2
      });
      expect(logs).toMatchObject([
        {
          operation: 'slot_list_read',
          result: 'error',
          errorCode: 'INTERNAL_ERROR',
          correlationId: SLOT_ID,
          rowCount: 2
        }
      ]);
    });

    // 讀不懂的那一筆可能正好落在要關掉的時段：不能放行，也不是主管填錯。
    it('stops it as a system failure when it is an open booking', async () => {
      await publishFirstSchedule();
      await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_unreadable')
        .set({
          patientId: 'patient_schedule_001',
          slotId: 7,
          bookingKind: 'initial',
          status: 'confirmed'
        });
      const error: unknown = await listening()
        .publish(again())
        .catch((reason: unknown) => reason);
      expect(mapErrorToApiResponse(error, 'corr_row')).toMatchObject({
        status: 500,
        body: { error: { code: 'INTERNAL_ERROR' } }
      });
      expect(await publishedVersion()).toBe(1);
    });
  });

  it('records how many times the hours before and after hold, not how many are booked', async () => {
    const event = async (version: number) =>
      (
        await db
          .collection(COLLECTIONS.auditEvents)
          .doc(`audit_schedule_v${version}`)
          .get()
      ).data();
    await publishFirstSchedule();
    const first = await event(1);
    expect(first).toMatchObject({ before: { version: 0, slotCount: 0 } });
    const { slotCount } = first?.['after'] as { slotCount: number };
    expect(slotCount).toBeGreaterThan(1);
    // One slot row exists: the one that is booked.
    await bookings.reserve(bookingRequest());
    await schedules.publish(
      publishRequest({
        draft: schedule,
        expectedVersion: 1,
        key: 'publish_the_same_hours'
      })
    );
    expect(await event(2)).toMatchObject({
      before: { version: 1, slotCount },
      after: { version: 2, slotCount }
    });
  });

  it('blocks orphaning publication for every domain OPEN_STATUSES value (D-07)', async () => {
    await publishFirstSchedule();
    const booking = bookingRequest();
    await bookings.reserve(booking);
    const appointmentRef = db
      .collection(COLLECTIONS.appointments)
      .doc(booking.appointmentId);
    const slotRef = db.collection(COLLECTIONS.slots).doc(booking.slotId);
    const guardRef = db
      .collection(COLLECTIONS.patientBookingGuards)
      .doc(booking.patientId);

    for (const status of OPEN_STATUSES) {
      await appointmentRef.update({ status });
      const before = await Promise.all([
        appointmentRef.get(),
        slotRef.get(),
        guardRef.get()
      ]);
      const request = publishRequest({
        draft: EMPTY_SCHEDULE,
        expectedVersion: 1,
        key: `schedule-publish-open-status-${status}`
      });
      await expect(schedules.publish(request)).rejects.toMatchObject({
        code: 'SCHEDULE_ORPHANS_APPOINTMENTS'
      });
      const after = await Promise.all([
        appointmentRef.get(),
        slotRef.get(),
        guardRef.get()
      ]);
      expect(after.map((snapshot) => snapshot.data())).toEqual(
        before.map((snapshot) => snapshot.data())
      );
      expect(await publishedVersion()).toBe(1);
    }
  });

  it('bounds slot reads to the requested horizon window for listOccupiedSlots and publish (A02)', async () => {
    await publishFirstSchedule();
    const booking = bookingRequest();
    await bookings.reserve(booking);
    await db.collection(COLLECTIONS.slots).doc('slot_20291101_1200').set({
      schemaVersion: 1,
      kind: 'initial',
      startsAt: '2029-11-01T04:00:00.000Z',
      reservationId: 'past_appt'
    });
    await db.collection(COLLECTIONS.slots).doc('slot_20310101_1200').set({
      schemaVersion: 1,
      kind: 'invalid_kind',
      startsAt: '2031-01-01T04:00:00.000Z'
    });

    const occupied = await schedules.listOccupiedSlots({
      startsAtFrom: '2029-12-14T16:00:00.000Z',
      startsAtBefore: '2030-01-15T16:00:00.000Z'
    });
    expect(occupied).toHaveLength(1);
    expect(occupied[0]).toMatchObject({
      id: SLOT_ID,
      reservationId: booking.appointmentId
    });

    const republished = await schedules.publish(
      publishRequest({
        draft: schedule,
        expectedVersion: 1,
        key: 'schedule_publish_bounded_window'
      })
    );
    expect(republished.publishedVersion).toBe(2);
    const slot = await db.collection(COLLECTIONS.slots).doc(SLOT_ID).get();
    expect(slot.data()?.['reservationId']).toBe(booking.appointmentId);
  });
});
