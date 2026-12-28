import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  DomainError,
  resolveApprovedBusinessDeliveryPolicy,
  type BookingRequest
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  COLLECTIONS,
  FirestoreBookingRepository
} from '../../apps/api/src/firestore/booking.repository.js';
import {
  FirestoreBusinessDeliveryRepository,
  MILESTONE_ACKNOWLEDGEMENT_LOG,
  type AcknowledgeMilestoneCommand,
  type CorrectLaunchDateCommand
} from '../../apps/api/src/firestore/business-delivery.repository.js';
import {
  BUSINESS_DELIVERY_COLLECTIONS,
  FIRST_ELIGIBLE_USE_DOC,
  MILESTONE_ACKNOWLEDGEMENTS_DOC,
  staffUsageCaptureGapDocumentId
} from '../../apps/api/src/business-delivery/usage-events.js';
import { CalendarPilotSessionService } from '../../apps/api/src/auth/calendar-pilot-session.js';
import { createAppointmentIdempotency } from '../../apps/api/src/idempotency/appointment-idempotency.js';
import { ConflictError } from '../../apps/api/src/platform/errors/api-error.js';
import {
  LOCAL_FIREBASE_PROJECT_ID,
  requireLocalFirestoreEmulatorTarget
} from '../../packages/config/src/index.js';
import { PASSED_CHECK } from '../helpers/passed-check.js';

requireLocalFirestoreEmulatorTarget(process.env['FIRESTORE_EMULATOR_HOST']);

const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);
const SLOT_ID = 'slot_bd_20300102_1200';
const REQUESTED_AT = '2029-12-15T09:00:00.000Z';

let app: App;
let db: Firestore;
let bookings: FirestoreBookingRepository;
let repository: FirestoreBusinessDeliveryRepository;

function bookingRequest(
  overrides: {
    appointmentId?: string;
    idempotencyKey?: string;
    actorRole?: string;
  } = {}
): BookingRequest {
  const request: Omit<BookingRequest, 'idempotency'> = {
    appointmentId: overrides.appointmentId ?? 'appointment_bd_001',
    slotId: SLOT_ID,
    patientId: 'patient_bd_001',
    bookingKind: 'initial',
    itemId: 'service_snoring',
    audit: {
      actorId: 'actor_bd_001',
      actorRole: overrides.actorRole ?? 'test_front_desk',
      correlationId: 'corr_bd_001',
      source: 'api',
      reasonCode: null,
      policyVersion: null
    },
    requestedAt: REQUESTED_AT
  };
  return {
    ...request,
    idempotency: createAppointmentIdempotency({
      key: overrides.idempotencyKey ?? 'idem_bd_001',
      actorId: request.audit.actorId,
      patientId: request.patientId,
      slotId: request.slotId,
      bookingKind: request.bookingKind,
      itemId: request.itemId
    })
  };
}

function command(
  overrides: Partial<AcknowledgeMilestoneCommand> = {}
): AcknowledgeMilestoneCommand {
  return {
    milestoneId: 'formal_launch',
    idempotencyKey: 'ack-key-0000000001',
    expectedVersion: 0,
    evidenceRef: 'evidence_ref_01',
    launchDate: '2030-10-15',
    actorRef: 'a'.repeat(64),
    now: '2030-10-20T00:00:00.000Z',
    policy: POLICY,
    check: PASSED_CHECK,
    ...overrides
  };
}

async function wipe(): Promise<void> {
  for (const collection of [
    ...Object.values(COLLECTIONS),
    ...Object.values(BUSINESS_DELIVERY_COLLECTIONS),
    'calendar_pilot_sessions',
    MILESTONE_ACKNOWLEDGEMENT_LOG
  ]) {
    const documents = await db.collection(collection).listDocuments();
    await Promise.all(documents.map((document) => document.delete()));
  }
}

async function usageEventCount(): Promise<number> {
  return (await db.collection(BUSINESS_DELIVERY_COLLECTIONS.usageEvents).get())
    .size;
}

beforeAll(() => {
  app = initializeApp(
    { projectId: LOCAL_FIREBASE_PROJECT_ID },
    `business-delivery-${Date.now()}`
  );
  db = getFirestore(app);
  bookings = new FirestoreBookingRepository(db, {
    syntheticUnpublishedSlots: true
  });
  repository = new FirestoreBusinessDeliveryRepository(db);
});

afterAll(async () => {
  await wipe();
  await deleteApp(app);
});

beforeEach(async () => {
  await wipe();
  await db
    .collection('patients')
    .doc('patient_bd_001')
    .set({ patientId: 'patient_bd_001', phoneDigits: '0900000001' });
  await db.collection(COLLECTIONS.slots).doc(SLOT_ID).set({
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z'
  });
});

describe('booking_created ingress', () => {
  it('commits exactly one event with the booking and none on replay', async () => {
    const first = await bookings.reserve(bookingRequest());
    expect(first.replayed).toBe(false);
    const replay = await bookings.reserve(bookingRequest());
    expect(replay.replayed).toBe(true);

    const events = await db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.usageEvents)
      .get();
    expect(events.docs.map((document) => document.data())).toEqual([
      {
        schemaVersion: 1,
        eventId: expect.stringMatching(/^bc_[a-f0-9]{48}$/),
        kind: 'booking_created',
        eventClass: 'runtime',
        occurredAt: REQUESTED_AT
      }
    ]);
  });

  it('records a maintainer booking as maintenance, not clinic use', async () => {
    await bookings.reserve(bookingRequest({ actorRole: 'system_admin' }));

    const events = await db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.usageEvents)
      .get();
    expect(events.docs.map((document) => document.data())).toEqual([
      {
        schemaVersion: 1,
        eventId: expect.stringMatching(/^bc_[a-f0-9]{48}$/),
        kind: 'booking_created',
        eventClass: 'maintenance',
        occurredAt: REQUESTED_AT
      }
    ]);
  });

  it.each(['maintenance', 'runtime'] as const)(
    'records a manager booking from a %s session with that class (MAINTAINER-USAGE-2026-12-15)',
    async (usageClass) => {
      await bookings.reserve(
        bookingRequest({ actorRole: 'manager' }),
        undefined,
        {
          usageClass
        }
      );

      const events = await db
        .collection(BUSINESS_DELIVERY_COLLECTIONS.usageEvents)
        .get();
      expect(events.docs.map((document) => document.data())).toEqual([
        {
          schemaVersion: 1,
          eventId: expect.stringMatching(/^bc_[a-f0-9]{48}$/),
          kind: 'booking_created',
          eventClass: usageClass,
          occurredAt: REQUESTED_AT
        }
      ]);
      const appointment = await db
        .collection(COLLECTIONS.appointments)
        .doc('appointment_bd_001')
        .get();
      expect(appointment.data()).not.toHaveProperty('usageClass');
    }
  );

  it('writes no event when the booking is rejected', async () => {
    await bookings.reserve(bookingRequest());
    await expect(
      bookings.reserve(
        bookingRequest({
          appointmentId: 'appointment_bd_002',
          idempotencyKey: 'idem_bd_002'
        })
      )
    ).rejects.toBeInstanceOf(DomainError);
    expect(await usageEventCount()).toBe(1);
  });

  it('is read back by the report range query at the Taipei month boundary', async () => {
    await bookings.reserve(bookingRequest());
    // 2029-12-15T09:00Z is in the Taipei month 2029-12.
    expect(
      await repository.usageEventsBetween(
        '2029-11-30T16:00:00.000Z',
        '2029-12-31T16:00:00.000Z'
      )
    ).toHaveLength(1);
    expect(
      await repository.usageEventsBetween(
        '2029-12-31T16:00:00.000Z',
        '2030-01-31T16:00:00.000Z'
      )
    ).toEqual([]);
  });
});

describe('staff login capture gap', () => {
  it('atomically writes a session and reads back the Taipei-month gap marker', async () => {
    const email = 'staff.capture@example.test';
    const auth = {
      verifyIdToken: () =>
        Promise.resolve({
          uid: 'uid_capture_gap_fixture_01',
          email,
          email_verified: true,
          auth_time: Date.parse(now) / 1000,
          firebase: {
            sign_in_provider: 'google.com',
            sign_in_second_factor: 'totp'
          }
        }),
      getUser: () => Promise.resolve({ disabled: false }),
      createSessionCookie: () => Promise.resolve('capture_gap_cookie_fixture')
    };
    const sessions = new CalendarPilotSessionService(
      auth as never,
      db,
      {
        CALENDAR_PILOT_MANAGER_EMAILS: email,
        CALENDAR_PILOT_FRONT_DESK_EMAILS: ''
      },
      undefined,
      true
    );
    const now = '2030-09-30T16:00:00.000Z';
    await sessions.create('synthetic-id-token', now);

    const gapId = staffUsageCaptureGapDocumentId('2030-10');
    const gap = await db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
      .doc(gapId)
      .get();
    expect(gap.exists).toBe(true);
    expect(gap.data()).toEqual({
      schemaVersion: 1,
      month: '2030-10',
      firstObservedAt: now,
      reason: 'maintenance_allowlist_unready'
    });
    expect(await repository.hasStaffUsageCaptureGap('2030-10')).toBe(true);
    expect(await usageEventCount()).toBe(0);
    expect(
      (
        await db
          .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
          .doc(FIRST_ELIGIBLE_USE_DOC)
          .get()
      ).exists
    ).toBe(false);
    expect((await db.collection('calendar_pilot_sessions').get()).size).toBe(1);
  });

  it('treats any existing capture-gap document as a gap, including malformed data', async () => {
    expect(await repository.hasStaffUsageCaptureGap('2030-10')).toBe(false);
    await db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
      .doc(staffUsageCaptureGapDocumentId('2030-10'))
      .set({ schemaVersion: 99 });
    expect(await repository.hasStaffUsageCaptureGap('2030-10')).toBe(true);
  });
});

describe('milestone acknowledgements', () => {
  it('starts empty', async () => {
    expect(await repository.milestoneState()).toEqual({
      revision: 0,
      acknowledgements: {}
    });
  });

  it('records a launch once with an append-only log entry', async () => {
    expect(await repository.acknowledge(command())).toEqual({
      revision: 1,
      replayed: false
    });
    expect(await repository.milestoneState()).toEqual({
      revision: 1,
      acknowledgements: { formalLaunch: { launchDate: '2030-10-15' } }
    });
    const log = await db.collection(MILESTONE_ACKNOWLEDGEMENT_LOG).get();
    expect(log.size).toBe(1);
    expect(log.docs[0]!.data()).toMatchObject({
      milestoneId: 'formal_launch',
      revision: 1,
      evidenceRef: 'evidence_ref_01',
      acknowledgedAt: '2030-10-20T00:00:00.000Z',
      policyVersion: 'BD-POLICY-2026-09-29'
    });
  });

  it('replays the same request without a second write', async () => {
    await repository.acknowledge(command());
    expect(await repository.acknowledge(command())).toEqual({
      revision: 1,
      replayed: true
    });
    expect(
      (await db.collection(MILESTONE_ACKNOWLEDGEMENT_LOG).get()).size
    ).toBe(1);
  });

  it('rejects the same key with a different payload', async () => {
    await repository.acknowledge(command());
    await expect(
      repository.acknowledge(command({ evidenceRef: 'evidence_ref_02' }))
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('rejects a version nobody has seen, also for the first confirmation', async () => {
    await expect(
      repository.acknowledge(command({ expectedVersion: 1 }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await repository.milestoneState()).toEqual({
      revision: 0,
      acknowledgements: {}
    });
  });

  it('rejects a stale version and a second launch', async () => {
    await repository.acknowledge(command());
    await expect(
      repository.acknowledge(command({ idempotencyKey: 'ack-key-0000000002' }))
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      repository.acknowledge(
        command({ idempotencyKey: 'ack-key-0000000002', expectedVersion: 1 })
      )
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('blocks the final payment until one formal month has passed', async () => {
    await repository.acknowledge(command());
    const payment = {
      milestoneId: 'final_payment' as const,
      idempotencyKey: 'ack-key-0000000003',
      expectedVersion: 1,
      evidenceRef: 'evidence_ref_03'
    };
    const { launchDate: _unused, ...withoutLaunch } = command();
    await expect(
      repository.acknowledge({
        ...withoutLaunch,
        ...payment,
        now: '2030-11-14T15:59:59.999Z'
      })
    ).rejects.toBeInstanceOf(DomainError);
    expect(
      await repository.acknowledge({
        ...withoutLaunch,
        ...payment,
        now: '2030-11-14T16:00:00.000Z'
      })
    ).toEqual({ revision: 2, replayed: false });
    expect((await repository.milestoneState()).acknowledgements).toEqual({
      formalLaunch: { launchDate: '2030-10-15' },
      finalPayment: { acknowledgedAt: '2030-11-14T16:00:00.000Z' }
    });
  });

  it('lets only one of two concurrent confirmations win', async () => {
    const results = await Promise.allSettled([
      repository.acknowledge(
        command({ idempotencyKey: 'ack-key-race-000001' })
      ),
      repository.acknowledge(command({ idempotencyKey: 'ack-key-race-000002' }))
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    expect(
      (await db.collection(MILESTONE_ACKNOWLEDGEMENT_LOG).get()).size
    ).toBe(1);
  });
});

describe('launch date correction', () => {
  function correction(
    overrides: Partial<CorrectLaunchDateCommand> = {}
  ): CorrectLaunchDateCommand {
    return {
      idempotencyKey: 'fix-key-0000000001',
      expectedVersion: 1,
      launchDate: '2030-10-12',
      reasonCode: 'wrong_date',
      actorRef: 'b'.repeat(64),
      now: '2030-10-21T00:00:00.000Z',
      policy: POLICY,
      check: PASSED_CHECK,
      ...overrides
    };
  }
  const recordRef = () =>
    db
      .collection(BUSINESS_DELIVERY_COLLECTIONS.milestones)
      .doc(MILESTONE_ACKNOWLEDGEMENTS_DOC);
  // Whole documents: a refused correction must leave nothing behind.
  const stored = async () => ({
    record: (await recordRef().get()).data(),
    log: (await db.collection(MILESTONE_ACKNOWLEDGEMENT_LOG).get()).docs.map(
      (document) => [document.id, document.data()]
    )
  });
  const finalPayment = (expectedVersion: number) => {
    const { launchDate: _unused, ...withoutLaunch } = command();
    return {
      ...withoutLaunch,
      milestoneId: 'final_payment' as const,
      idempotencyKey: 'ack-key-payment-0001',
      expectedVersion,
      evidenceRef: 'evidence_ref_03',
      now: '2030-11-20T00:00:00.000Z'
    };
  };

  it('keeps the first confirmation and appends the correction', async () => {
    // Also the legacy case: a record written before corrections existed.
    await repository.acknowledge(command());
    const before = await stored();
    expect(before.record).not.toHaveProperty('launch_corrections');

    expect(await repository.correctLaunchDate(correction())).toEqual({
      revision: 2,
      replayed: false
    });
    const after = await stored();
    expect(after.record?.['formal_launch']).toEqual(
      before.record?.['formal_launch']
    );
    const entry = {
      launchDate: '2030-10-12',
      previousLaunchDate: '2030-10-15',
      reasonCode: 'wrong_date',
      correctedAt: '2030-10-21T00:00:00.000Z',
      actorRef: 'b'.repeat(64),
      idempotencyKey: 'fix-key-0000000001',
      requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      policyVersion: 'BD-POLICY-2026-09-29'
    };
    expect(after.record).toEqual({
      ...before.record,
      revision: 2,
      launch_corrections: [entry]
    });
    expect(after.log).toHaveLength(2);
    expect(after.log).toEqual(
      expect.arrayContaining([
        ...before.log,
        [
          'launch_correction_fix-key-0000000001',
          {
            schemaVersion: 1,
            milestoneId: 'formal_launch',
            action: 'launch_date_corrected',
            revision: 2,
            ...entry
          }
        ]
      ])
    );
    expect(await repository.milestoneState()).toEqual({
      revision: 2,
      acknowledgements: {
        formalLaunch: {
          launchDate: '2030-10-12',
          originalLaunchDate: '2030-10-15'
        }
      }
    });
  });

  it('replays an earlier correction, and keeps every one of them', async () => {
    await repository.acknowledge(command());
    await repository.correctLaunchDate(correction());
    await repository.correctLaunchDate(
      correction({
        idempotencyKey: 'fix-key-0000000002',
        expectedVersion: 2,
        launchDate: '2030-10-13',
        reasonCode: 'launch_moved'
      })
    );
    const before = await stored();
    expect(await repository.correctLaunchDate(correction())).toEqual({
      revision: 3,
      replayed: true
    });
    await expect(
      repository.correctLaunchDate(correction({ reasonCode: 'other' }))
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await stored()).toEqual(before);
    expect(
      (
        before.record?.['launch_corrections'] as {
          previousLaunchDate: string;
        }[]
      ).map((entry) => entry.previousLaunchDate)
    ).toEqual(['2030-10-15', '2030-10-12']);
    expect(
      (await repository.milestoneState()).acknowledgements.formalLaunch
    ).toEqual({
      launchDate: '2030-10-13',
      originalLaunchDate: '2030-10-15'
    });
  });

  it('refuses before a launch is confirmed, a stale version, the same date and a future date', async () => {
    await expect(
      repository.correctLaunchDate(correction({ expectedVersion: 0 }))
    ).rejects.toBeInstanceOf(ConflictError);
    await repository.acknowledge(command());
    const before = await stored();
    await expect(
      repository.correctLaunchDate(correction({ expectedVersion: 2 }))
    ).rejects.toBeInstanceOf(ConflictError);
    for (const launchDate of ['2030-10-15', '2030-10-22'])
      await expect(
        repository.correctLaunchDate(correction({ launchDate }))
      ).rejects.toBeInstanceOf(DomainError);
    expect(await stored()).toEqual(before);
  });

  it('refuses once the final payment is confirmed, whatever version was read', async () => {
    await repository.acknowledge(command());
    await repository.acknowledge(finalPayment(1));
    const before = await stored();
    for (const expectedVersion of [1, 2])
      await expect(
        repository.correctLaunchDate(correction({ expectedVersion }))
      ).rejects.toMatchObject({
        apiCode: 'CONFLICT',
        reason: 'LAUNCH_DATE_FINAL_PAYMENT_CONFIRMED'
      });
    expect(await stored()).toEqual(before);
  });

  it('judges the final payment by the corrected date and keeps the correction', async () => {
    await repository.acknowledge(command());
    await repository.correctLaunchDate(
      correction({
        launchDate: '2030-10-21',
        reasonCode: 'launch_moved'
      })
    );
    // One month after the first date, but not after the corrected one.
    await expect(
      repository.acknowledge(finalPayment(2))
    ).rejects.toBeInstanceOf(DomainError);
    await repository.acknowledge({
      ...finalPayment(2),
      now: '2030-11-20T16:00:00.000Z'
    });
    expect((await stored()).record).toHaveProperty('launch_corrections');
    expect(
      (await repository.milestoneState()).acknowledgements.formalLaunch
    ).toEqual({ launchDate: '2030-10-21', originalLaunchDate: '2030-10-15' });
  });

  it('lets only one of two concurrent corrections win', async () => {
    await repository.acknowledge(command());
    const results = await Promise.allSettled([
      repository.correctLaunchDate(
        correction({ idempotencyKey: 'fix-key-race-000001' })
      ),
      repository.correctLaunchDate(
        correction({
          idempotencyKey: 'fix-key-race-000002',
          launchDate: '2030-10-13'
        })
      )
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    expect(
      results.find((result) => result.status === 'rejected')?.reason
    ).toBeInstanceOf(ConflictError);
    expect(
      (await db.collection(MILESTONE_ACKNOWLEDGEMENT_LOG).get()).size
    ).toBe(2);
  });

  it('never applies both a correction and a final payment read at one version', async () => {
    await repository.acknowledge(command());
    const results = await Promise.allSettled([
      repository.correctLaunchDate(
        correction({ now: '2030-11-20T00:00:00.000Z' })
      ),
      repository.acknowledge(finalPayment(1))
    ]);
    expect(
      results.filter((result) => result.status === 'fulfilled')
    ).toHaveLength(1);
    expect((await repository.milestoneState()).revision).toBe(2);
  });
});
