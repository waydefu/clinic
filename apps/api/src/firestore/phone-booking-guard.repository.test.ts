import {
  ACTIVE_BOOKING_LIMIT,
  resolveApprovedBusinessDeliveryPolicy,
  type AppointmentTransition,
  type StructuredLog
} from '@beauessence/domain';
import { opaquePhoneBookingGuardKey } from '@beauessence/domain/patient-lookup-identity.node';
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  correctNoShowIdempotency,
  createAppointmentIdempotency,
  deleteAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  opaqueLookupIdentity
} from '../patients/patient-directory.js';
import { mapErrorToApiResponse } from '../platform/errors/api-error.js';
import { FirestoreBookingRepository } from './booking.repository.js';
import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';

// OR-22 against a small in-process store. Contention and real rollback belong
// to the Emulator: tests/firestore/phone-booking-limit.test.ts.
type Data = Record<string, unknown>;
type Filter = readonly [field: string, op: string, value: unknown];

const NOW = '2029-12-20T09:00:00.000Z';
/** The visit day of SLOT_A, before and after its start (04:00Z). */
const VISIT_MORNING = '2030-01-02T01:00:00.000Z';
const AFTER_VISIT = '2030-01-02T06:00:00.000Z';
const SLOT_A = 'slot_20300102_1200';
const SLOT_B = 'slot_20300109_1200';
const SLOT_C = 'slot_20300109_1230';
const STARTS_A = '2030-01-02T04:00:00.000Z';
const STARTS_B = '2030-01-09T04:00:00.000Z';
const PHONE = '0900000701';
const OTHER_PHONE = '0900000702';
/** Two people on one phone (different birthdays) and one on another phone. */
const FIRST = 'patient_first';
const SECOND = 'patient_second';
const ELSEWHERE = 'patient_elsewhere';
const GUARD = `phone_booking_guards/${opaquePhoneBookingGuardKey(PHONE)}`;
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);

function matches(data: Data, [field, op, value]: Filter): boolean {
  const stored = data[field];
  if (op === '==') return stored === value;
  if (op === 'array-contains')
    return Array.isArray(stored) && stored.includes(value);
  if (op === 'array-contains-any')
    return (
      Array.isArray(stored) &&
      (value as unknown[]).some((item) => stored.includes(item))
    );
  throw new Error(`unsupported operator ${op}`);
}

class FakeFirestore {
  public readonly docs = new Map<string, Data>();

  public collection(name: string) {
    const query = (filters: readonly Filter[]): object => ({
      name,
      filters,
      where: (...filter: Filter) => query([...filters, filter])
    });
    return {
      ...query([]),
      doc: (id: string) => ({ path: `${name}/${id}`, id })
    };
  }

  private snapshot(path: string) {
    const data = this.docs.get(path);
    const id = path.split('/')[1]!;
    return {
      id,
      ref: { path, id },
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : { ...data })
    };
  }

  private read(target: { path?: string; name?: string; filters?: Filter[] }) {
    if (target.path !== undefined) return this.snapshot(target.path);
    const docs = [...this.docs]
      .filter(
        ([path, data]) =>
          path.startsWith(`${target.name}/`) &&
          (target.filters ?? []).every((filter) => matches(data, filter))
      )
      .map(([path]) => this.snapshot(path));
    return { docs, size: docs.length };
  }

  public async runTransaction<T>(work: (tx: unknown) => Promise<T>) {
    const writes: Array<() => void> = [];
    const guard = () => {
      if (writes.length > 0) throw new Error('read after write');
    };
    const result = await work({
      get: (target: object) => {
        guard();
        return Promise.resolve(this.read(target));
      },
      getAll: (...refs: Array<{ path: string }>) => {
        guard();
        return Promise.resolve(refs.map((ref) => this.snapshot(ref.path)));
      },
      create: (ref: { path: string }, data: Data) => {
        if (this.docs.has(ref.path)) throw new Error('already exists');
        writes.push(() => this.docs.set(ref.path, data));
      },
      set: (ref: { path: string }, data: Data, options?: { merge: boolean }) =>
        writes.push(() =>
          this.docs.set(ref.path, {
            ...(options?.merge === true ? this.docs.get(ref.path) : {}),
            ...data
          })
        ),
      update: (ref: { path: string }, data: Data) =>
        writes.push(() => {
          const next = { ...this.docs.get(ref.path), ...data };
          for (const [key, value] of Object.entries(next))
            if (value instanceof FieldValue) delete next[key];
          this.docs.set(ref.path, next);
        }),
      delete: (ref: { path: string }) =>
        writes.push(() => this.docs.delete(ref.path))
    });
    for (const write of writes) write();
    return result;
  }

  public ids(collection: string): string[] {
    return [...this.docs.keys()]
      .filter((path) => path.startsWith(`${collection}/`))
      .map((path) => path.split('/')[1]!);
  }
}

let db: FakeFirestore;
let logs: StructuredLog[];
let bookings: FirestoreBookingRepository;
let sequence = 0;

const audit = (
  actorRole = 'patient',
  reasonCode: string | null = null,
  actorId = `actor_${actorRole}`
) => ({
  actorId,
  actorRole,
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode,
  policyVersion: null
});
const key = () => `request_key_${String((sequence += 1)).padStart(6, '0')}`;

function booking(
  appointmentId: string,
  patientId: string,
  slotId: string,
  options: { role?: string; at?: string; idempotencyKey?: string } = {}
) {
  const { role = 'patient', at = NOW, idempotencyKey = key() } = options;
  return {
    appointmentId,
    slotId,
    patientId,
    bookingKind: 'initial' as const,
    itemId: 'service_snoring',
    audit: audit(role),
    requestedAt: at,
    idempotency: createAppointmentIdempotency({
      key: idempotencyKey,
      actorId: `actor_${role}`,
      patientId,
      slotId,
      bookingKind: 'initial',
      itemId: 'service_snoring'
    })
  };
}
const reserve = (...input: Parameters<typeof booking>) =>
  bookings.reserve(booking(...input));
const transition = (
  appointmentId: string,
  name: AppointmentTransition,
  at = NOW
) =>
  bookings.transition({
    appointmentId,
    transition: name,
    audit: audit('front_desk'),
    requestedAt: at,
    idempotency: transitionAppointmentIdempotency({
      key: key(),
      actorId: 'actor_front_desk',
      appointmentId,
      transition: name
    })
  });
const move = (appointmentId: string, targetSlotId: string, at = NOW) =>
  bookings.reschedule({
    appointmentId,
    targetSlotId,
    audit: audit('front_desk'),
    requestedAt: at,
    idempotency: rescheduleAppointmentIdempotency({
      key: key(),
      actorId: 'actor_front_desk',
      appointmentId,
      targetSlotId
    })
  });
const remove = (appointmentId: string) =>
  bookings.deleteAppointment({
    appointmentId,
    audit: audit('system_admin', 'duplicate_record'),
    requestedAt: NOW,
    idempotency: deleteAppointmentIdempotency({
      key: key(),
      actorId: 'actor_system_admin',
      appointmentId,
      reasonCode: 'duplicate_record'
    })
  });
const correct = (
  appointmentId: string,
  restoreTo: 'confirmed' | 'arrived',
  at: string
) =>
  bookings.correctNoShow({
    appointmentId,
    restoreTo,
    audit: audit('manager', 'no_show_staff_error'),
    requestedAt: at,
    idempotency: correctNoShowIdempotency({
      key: key(),
      actorId: 'actor_manager',
      appointmentId,
      restoreTo,
      reasonCode: 'no_show_staff_error'
    })
  });

const guardIds = () => db.docs.get(GUARD)?.['pendingAppointmentIds'];
const LIMIT = {
  apiCode: 'CONFLICT',
  reason: 'PHONE_ACTIVE_BOOKING_LIMIT'
};

/** An appointment written before this rule existed: no phone guard. */
function legacy(
  id: string,
  patientId: string,
  status: string,
  startsAt: string,
  slotId = SLOT_A
) {
  db.docs.set(`appointments/${id}`, {
    slotId,
    startsAt,
    patientId,
    bookingKind: 'initial',
    itemId: 'service_snoring',
    status
  });
  if (['confirmed', 'arrived', 'cancellation_requested'].includes(status))
    db.docs.set(`patient_booking_guards/${patientId}`, {
      activeAppointmentIds: [id],
      updatedAt: NOW
    });
}

async function refusedWithoutTrace(work: () => Promise<unknown>, as: object) {
  const before = new Map(db.docs);
  await expect(work()).rejects.toMatchObject(as);
  expect(db.docs).toEqual(before);
}

beforeEach(() => {
  db = new FakeFirestore();
  logs = [];
  bookings = new FirestoreBookingRepository(
    db as never,
    {},
    {
      emit: (entry) => logs.push(entry)
    }
  );
  for (const [id, phoneDigits, birthMonthDay] of [
    [FIRST, PHONE, '--02-29'],
    [SECOND, PHONE, '--03-01'],
    [ELSEWHERE, OTHER_PHONE, '--02-29']
  ])
    db.docs.set(`patients/${id}`, {
      patientId: id,
      name: '合成患者',
      phoneDigits,
      birthMonthDay,
      createdAt: NOW,
      updatedAt: NOW
    });
  db.docs.set('schedules/current', {
    schemaVersion: 1,
    publishedVersion: 1,
    publishedAt: '2029-12-15T09:00:00.000Z',
    schedule: {
      timeZone: 'Asia/Taipei',
      weeklyAvailability: [
        {
          weekday: 3,
          intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
        }
      ],
      dateExceptions: [],
      blockedTimes: { initial: ['13:00'], follow_up: ['13:15'] }
    }
  });
});

describe('OR-22: one pending appointment per phone, on create', () => {
  it('stores appointment ids and a time only, under an opaque key', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    expect(db.docs.get(GUARD)).toEqual({
      pendingAppointmentIds: ['appointment_a'],
      updatedAt: NOW
    });
    expect(GUARD).not.toContain(PHONE);
  });

  it('refuses a second one, for the same person or another on the phone', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    // The older rule alone would still allow the same person a second one.
    expect(ACTIVE_BOOKING_LIMIT).toBe(2);
    for (const patientId of [FIRST, SECOND])
      await refusedWithoutTrace(
        () => reserve('appointment_b', patientId, SLOT_B),
        LIMIT
      );
    await reserve('appointment_c', ELSEWHERE, SLOT_B);
  });

  it('refuses a new person whose phone is only written differently', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    const intake = {
      name: '合成患者丙',
      phone: '0900-000 701',
      birthDate: '--04-04',
      nationality: 'domestic' as const,
      privacyConsent: true as const
    };
    const prepared = await new FirestorePatientDirectory(
      db as never
    ).prepareIntake(intake, NOW, () => 'patient_new');
    await refusedWithoutTrace(
      () =>
        bookings.reserve(
          booking('appointment_b', 'patient_new', SLOT_B),
          prepared
        ),
      LIMIT
    );
    await transition('appointment_a', 'cancel');
    await bookings.reserve(
      booking('appointment_b', 'patient_new', SLOT_B),
      prepared
    );
    expect(guardIds()).toEqual(['appointment_b']);
  });

  it('O7 the counter and a manager are limited the same way', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    for (const role of ['front_desk', 'manager', 'system_admin'])
      await refusedWithoutTrace(
        () => reserve('appointment_b', SECOND, SLOT_B, { role }),
        LIMIT
      );
  });

  it('O8 only future appointments count', async () => {
    legacy('appointment_past', FIRST, 'confirmed', '2029-12-19T04:00:00.000Z');
    await reserve('appointment_b', SECOND, SLOT_B);
    expect(guardIds()).toEqual(['appointment_b']);
  });

  it('O9 a patient gets the same neutral answer whatever the cause', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    const answer = async (work: Promise<unknown>, staff: boolean) => {
      const error = await work.then(
        () => undefined,
        (reason: unknown) => reason
      );
      return mapErrorToApiResponse(error, 'corr_001', { staff });
    };
    const phoneLimit = () => reserve('appointment_b', SECOND, SLOT_B);
    const neutral = await answer(phoneLimit(), false);
    expect(neutral).toMatchObject({ status: 409 });
    expect(Object.keys(neutral.body.error).sort()).toEqual([
      'code',
      'correlationId',
      'message'
    ]);
    expect(await answer(phoneLimit(), true)).toMatchObject({
      status: 409,
      body: {
        error: {
          reason: 'PHONE_ACTIVE_BOOKING_LIMIT',
          message: '這支手機已有一筆尚未到診的預約。'
        }
      }
    });
    // The per-patient limit and an unreadable guard read exactly the same.
    db.docs.set(`patient_booking_guards/${SECOND}`, {
      activeAppointmentIds: ['appointment_x', 'appointment_y'],
      updatedAt: NOW
    });
    expect(await answer(phoneLimit(), false)).toEqual(neutral);
    db.docs.delete(`patient_booking_guards/${SECOND}`);
    db.docs.set(GUARD, { pendingAppointmentIds: 'unreadable' });
    for (const staff of [false, true])
      expect(await answer(phoneLimit(), staff)).toEqual(neutral);
  });

  it('answers a repeated request with the first result', async () => {
    const request = booking('appointment_a', FIRST, SLOT_A);
    await bookings.reserve(request);
    const before = new Map(db.docs);
    await expect(
      bookings.reserve({ ...request, appointmentId: 'appointment_retry' })
    ).resolves.toMatchObject({
      appointmentId: 'appointment_a',
      replayed: true
    });
    expect(db.docs).toEqual(before);
  });

  it.each(['confirmed', 'cancellation_requested'])(
    'counts an older %s appointment that never had a guard',
    async (status) => {
      legacy('appointment_old', FIRST, status, STARTS_A);
      await refusedWithoutTrace(
        () => reserve('appointment_b', SECOND, SLOT_B),
        LIMIT
      );
    }
  );

  it('counts an older appointment of an archived person too', async () => {
    legacy('appointment_old', FIRST, 'confirmed', STARTS_A);
    db.docs.set(`patients/${FIRST}`, {
      ...db.docs.get(`patients/${FIRST}`),
      archivedAt: NOW
    });
    await refusedWithoutTrace(
      () => reserve('appointment_b', SECOND, SLOT_B),
      LIMIT
    );
  });
});

describe('OR-22: what cannot be verified is refused', () => {
  const unverifiable: ReadonlyArray<readonly [string, () => void]> = [
    [
      'a guard naming an appointment that is gone',
      () =>
        db.docs.set(GUARD, {
          pendingAppointmentIds: ['appointment_gone'],
          updatedAt: NOW
        })
    ],
    [
      'an appointment row of the phone that cannot be read',
      () => legacy('appointment_odd', SECOND, 'unknown_status', STARTS_A)
    ],
    [
      'a person with no phone on record',
      () =>
        db.docs.set(`patients/${FIRST}`, { patientId: FIRST, name: '合成患者' })
    ]
  ];
  it.each(unverifiable)(
    '%s: neutral error, fixed warning, no personal data',
    async (_case, arrange) => {
      arrange();
      const error = await reserve('appointment_a', FIRST, SLOT_A).then(
        () => undefined,
        (reason: unknown) => reason
      );
      expect(error).toMatchObject({ apiCode: 'CONFLICT' });
      expect((error as { reason?: string }).reason).toBeUndefined();
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        operation: 'phone_booking_guard',
        result: 'error',
        errorCode: 'PHONE_GUARD_UNVERIFIABLE'
      });
      expect(JSON.stringify(logs)).not.toMatch(
        new RegExp(`${PHONE}|pbg1_|rlk2_|patient_|appointment_`)
      );
      expect(db.docs.has('appointments/appointment_a')).toBe(false);
    }
  );

  it('logs nothing for an ordinary refusal', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await expect(reserve('appointment_b', SECOND, SLOT_B)).rejects.toThrow();
    expect(logs).toEqual([]);
  });
});

describe('OR-22: the phone is free again once the appointment is over', () => {
  it.each([
    ['cancel', NOW],
    ['arrive', VISIT_MORNING],
    ['no_show', AFTER_VISIT]
  ] as const)('%s releases it', async (name, at) => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await transition('appointment_a', name, at);
    expect(db.docs.has(GUARD)).toBe(false);
    await reserve('appointment_b', SECOND, SLOT_B, { at });
    expect(guardIds()).toEqual(['appointment_b']);
  });

  it('completing releases an entry an older arrival left behind', async () => {
    legacy('appointment_old', FIRST, 'arrived', STARTS_A);
    db.docs.set(GUARD, {
      pendingAppointmentIds: ['appointment_old', 'appointment_kept'],
      updatedAt: NOW
    });
    await transition('appointment_old', 'complete', AFTER_VISIT);
    expect(db.docs.get(GUARD)).toEqual({
      pendingAppointmentIds: ['appointment_kept'],
      updatedAt: AFTER_VISIT
    });
  });

  it('asking for a cancellation does not release it', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await transition('appointment_a', 'request_cancellation');
    expect(guardIds()).toEqual(['appointment_a']);
    await refusedWithoutTrace(
      () => reserve('appointment_b', SECOND, SLOT_B),
      LIMIT
    );
  });

  it('deleting the appointment leaves no entry behind', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await remove('appointment_a');
    expect(db.docs.has(GUARD)).toBe(false);
    await reserve('appointment_b', SECOND, SLOT_B);
  });
});

describe('OR-22: reschedule and no-show correction', () => {
  it('moves an appointment without being stopped by itself', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await move('appointment_a', SLOT_B);
    expect(guardIds()).toEqual(['appointment_a']);
    await refusedWithoutTrace(
      () => reserve('appointment_b', SECOND, SLOT_C),
      LIMIT
    );
  });

  it('still moves one of two future appointments made before the rule', async () => {
    legacy('appointment_old', FIRST, 'confirmed', STARTS_A);
    legacy('appointment_two', SECOND, 'confirmed', STARTS_B, SLOT_B);
    await move('appointment_old', SLOT_C);
    expect(db.docs.get('appointments/appointment_old')).toMatchObject({
      slotId: SLOT_C
    });
  });

  it('takes the phone again when a past appointment moves to the future', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await reserve('appointment_b', SECOND, SLOT_B, { at: AFTER_VISIT });
    await refusedWithoutTrace(
      () => move('appointment_a', SLOT_C, AFTER_VISIT),
      LIMIT
    );
    await transition('appointment_b', 'cancel', AFTER_VISIT);
    await move('appointment_a', SLOT_C, AFTER_VISIT);
    expect(guardIds()).toEqual(['appointment_a']);
  });

  // Today a no-show is recorded only after the start, so a corrected one is
  // past and O8 does not count it; a future one is possible in older data.
  it('a corrected no-show takes the phone only while it is still ahead', async () => {
    legacy('appointment_old', FIRST, 'no_show', STARTS_A);
    await reserve('appointment_b', SECOND, SLOT_B);
    await refusedWithoutTrace(
      () => correct('appointment_old', 'confirmed', VISIT_MORNING),
      LIMIT
    );
    await transition('appointment_b', 'cancel', VISIT_MORNING);
    await correct('appointment_old', 'confirmed', VISIT_MORNING);
    expect(guardIds()).toEqual(['appointment_old']);
    await refusedWithoutTrace(
      () => reserve('appointment_c', SECOND, SLOT_B, { at: VISIT_MORNING }),
      LIMIT
    );
  });

  it.each(['confirmed', 'arrived'] as const)(
    'O8 a past no-show is corrected to %s beside a future appointment',
    async (restoreTo) => {
      await reserve('appointment_a', FIRST, SLOT_A);
      await transition('appointment_a', 'no_show', AFTER_VISIT);
      await reserve('appointment_b', SECOND, SLOT_B, { at: AFTER_VISIT });
      await correct('appointment_a', restoreTo, AFTER_VISIT);
      expect(guardIds()).toEqual(['appointment_b']);
    }
  );
});

describe('OR-22: patient records that are deleted or joined', () => {
  const command = (patientId: string, now: string) => ({
    idempotencyKey: key(),
    patientId,
    actorRef: 'c'.repeat(64),
    now,
    scope: 'internal_synthetic' as const,
    policy: POLICY
  });
  const retention = () => new FirestoreBusinessRetentionRepository(db as never);

  it('permanent deletion takes only its own appointments off the guard', async () => {
    await reserve('appointment_a', FIRST, SLOT_A);
    // Past, never settled: it is still on the guard when the record goes.
    await retention().archive(command(FIRST, AFTER_VISIT));
    db.docs.set(GUARD, {
      pendingAppointmentIds: ['appointment_a', 'appointment_kept'],
      updatedAt: NOW
    });
    const later = '2040-01-01T00:00:00.000Z';
    await retention().permanentlyDelete({
      ...command(FIRST, later),
      reasonCode: 'duplicate_record'
    });
    expect(db.docs.get(GUARD)).toEqual({
      pendingAppointmentIds: ['appointment_kept'],
      updatedAt: later
    });
  });

  it('permanent deletion handles more appointments than one query takes', async () => {
    const many = Array.from({ length: 65 }, (_, n) => `appointment_past_${n}`);
    for (const id of many)
      legacy(id, FIRST, 'confirmed', '2029-12-19T04:00:00.000Z');
    db.docs.set(GUARD, { pendingAppointmentIds: many, updatedAt: NOW });
    await retention().archive(command(FIRST, NOW));
    await retention().permanentlyDelete({
      ...command(FIRST, '2040-01-01T00:00:00.000Z'),
      reasonCode: 'duplicate_record'
    });
    expect(db.docs.has(GUARD)).toBe(false);
    expect(db.ids('appointments')).toEqual([]);
  });

  it.each([
    ['has its phone', true],
    ['lost its phone', false]
  ])(
    'joining two records keeps the phone taken: the old record %s',
    async (_case, withPhone) => {
      await retention().archive(command(FIRST, NOW));
      const archived = db.docs.get(`patients/${FIRST}`)!;
      if (!withPhone) {
        delete archived['phoneDigits'];
        delete archived['birthMonthDay'];
      }
      db.docs.set(`patients/${SECOND}`, {
        ...db.docs.get(`patients/${SECOND}`),
        birthMonthDay: '--02-29',
        identityReviewRequired: true,
        pendingArchivedPatientIds: [FIRST]
      });
      db.docs.set(
        `patient_lookup_index_v2/${opaqueLookupIdentity(PHONE, '--02-29')}`,
        { patientIds: [FIRST, SECOND] }
      );
      await reserve('appointment_a', SECOND, SLOT_A);
      await retention().confirmArchivedIdentity({
        ...command(FIRST, NOW),
        provisionalPatientId: SECOND,
        reasonCode: 'duplicate_record'
      });
      expect(db.docs.get('appointments/appointment_a')).toMatchObject({
        patientId: FIRST
      });
      expect(db.docs.get(`patients/${FIRST}`)).toMatchObject({
        phoneDigits: PHONE,
        birthMonthDay: '--02-29'
      });
      await refusedWithoutTrace(
        () => reserve('appointment_b', FIRST, SLOT_B),
        LIMIT
      );
      await transition('appointment_a', 'cancel');
      expect(db.docs.has(GUARD)).toBe(false);
      await reserve('appointment_b', FIRST, SLOT_B);
    }
  );
});
