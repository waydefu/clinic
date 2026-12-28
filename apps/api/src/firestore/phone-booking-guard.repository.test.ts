import { AuditEventV2Schema } from '@beauessence/contracts';
import {
  ACTIVE_BOOKING_LIMIT,
  PRE_LAUNCH_PATIENT_AUDIT_REASON,
  resolveApprovedBusinessDeliveryPolicy,
  type AppointmentTransition,
  type StructuredLog
} from '@beauessence/domain';
import { opaquePhoneBookingGuardKey } from '@beauessence/domain/patient-lookup-identity.node';
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  correctArrivalIdempotency,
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
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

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
  if (op === 'in') return (value as unknown[]).includes(stored);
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
  bookings.deleteAppointment(
    {
      appointmentId,
      audit: audit('system_admin', 'duplicate_record'),
      requestedAt: NOW,
      idempotency: deleteAppointmentIdempotency({
        key: key(),
        actorId: 'actor_system_admin',
        appointmentId,
        reasonCode: 'duplicate_record'
      })
    },
    PASSED_CHECK
  );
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

const correctArrival = (
  appointmentId: string,
  at: string,
  options: { reasonCode?: string; idempotencyKey?: string } = {}
) => {
  const { reasonCode = 'arrival_wrong_patient', idempotencyKey = key() } =
    options;
  return bookings.correctArrival({
    appointmentId,
    audit: audit('manager', reasonCode),
    requestedAt: at,
    idempotency: correctArrivalIdempotency({
      key: idempotencyKey,
      actorId: 'actor_manager',
      appointmentId,
      reasonCode
    })
  });
};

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
    policy: POLICY,
    check: PASSED_CHECK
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

describe('arrival correction (OWNER-ANSWERS-2026-12-17)', () => {
  const NEXT_DAY = '2030-01-02T16:30:00.000Z';
  const arrivedAt = async (at: string) => {
    await reserve('appointment_a', FIRST, SLOT_A);
    await transition('appointment_a', 'arrive', at);
  };

  it('takes an arrival back to confirmed and keeps everything the arrival kept', async () => {
    await arrivedAt(AFTER_VISIT);
    const slot = db.docs.get(`slots/${SLOT_A}`);
    const patientGuard = db.docs.get(`patient_booking_guards/${FIRST}`);
    const contact = { revision: 3, settledAt: AFTER_VISIT };
    db.docs.set('appointments/appointment_a', {
      ...db.docs.get('appointments/appointment_a'),
      contact
    });

    await expect(
      correctArrival('appointment_a', AFTER_VISIT)
    ).resolves.toMatchObject({ replayed: false, status: 'confirmed' });

    expect(db.docs.get('appointments/appointment_a')).toMatchObject({
      status: 'confirmed',
      updatedAt: AFTER_VISIT,
      slotId: SLOT_A,
      // Not a contact this arrival closed (no reason): left as it is.
      contact
    });
    // Slot and the patient's booking-guard entry were never given up.
    expect(db.docs.get(`slots/${SLOT_A}`)).toEqual(slot);
    expect(db.docs.get(`patient_booking_guards/${FIRST}`)).toEqual(
      patientGuard
    );
  });

  describe('the call-the-patient contact the arrival closed', () => {
    const contactOf = () =>
      db.docs.get('appointments/appointment_a')!['contact'];
    // Booked next week, moved by the clinic to today: a call is owed.
    const movedToToday = async () => {
      await reserve('appointment_a', FIRST, SLOT_B);
      await move('appointment_a', SLOT_A);
      return contactOf() as Record<string, unknown>;
    };
    const arrive = () => transition('appointment_a', 'arrive', VISIT_MORNING);

    it('is open again after the arrival is taken back', async () => {
      const before = await movedToToday();
      await arrive();
      expect(contactOf()).toMatchObject({ settledAt: VISIT_MORNING });

      await expect(
        correctArrival('appointment_a', AFTER_VISIT)
      ).resolves.toMatchObject({ contactReopened: true });
      expect(contactOf()).toEqual({ ...before, revision: 3 });
    });

    it('keeps an unanswered call on record', async () => {
      const before = {
        ...(await movedToToday()),
        revision: 2,
        lastOutcome: 'no_answer',
        lastOutcomeAt: NOW
      };
      db.docs.set('appointments/appointment_a', {
        ...db.docs.get('appointments/appointment_a'),
        contact: before
      });
      await arrive();
      await correctArrival('appointment_a', AFTER_VISIT);
      expect(contactOf()).toEqual({ ...before, revision: 4 });
    });

    it('says nothing was put back when there was no contact', async () => {
      await arrivedAt(VISIT_MORNING);
      await expect(
        correctArrival('appointment_a', AFTER_VISIT)
      ).resolves.toMatchObject({ contactReopened: false });
      expect(contactOf()).toBeUndefined();
    });

    it('leaves one that staff had already settled', async () => {
      const { openUntil: _ended, ...rest } = await movedToToday();
      const settled = {
        ...rest,
        revision: 2,
        lastOutcome: 'reached',
        lastOutcomeAt: NOW,
        settledAt: NOW
      };
      db.docs.set('appointments/appointment_a', {
        ...db.docs.get('appointments/appointment_a'),
        contact: settled
      });
      await arrive();
      await expect(
        correctArrival('appointment_a', AFTER_VISIT)
      ).resolves.toMatchObject({ contactReopened: false });
      expect(contactOf()).toEqual(settled);
    });

    it('leaves one an earlier arrival closed', async () => {
      await movedToToday();
      await arrive();
      const closed = contactOf();
      // Taken back before this rule, then arrived again.
      db.docs.set('appointments/appointment_a', {
        ...db.docs.get('appointments/appointment_a'),
        status: 'confirmed'
      });
      await transition('appointment_a', 'arrive', AFTER_VISIT);
      await expect(
        correctArrival('appointment_a', AFTER_VISIT)
      ).resolves.toMatchObject({ contactReopened: false });
      expect(contactOf()).toEqual(closed);
    });

    it('is open again after a second arrival is taken back too', async () => {
      const before = await movedToToday();
      await arrive();
      await correctArrival('appointment_a', '2030-01-02T02:00:00.000Z');
      await transition('appointment_a', 'arrive', '2030-01-02T03:00:00.000Z');
      await expect(
        correctArrival('appointment_a', AFTER_VISIT)
      ).resolves.toMatchObject({ contactReopened: true });
      expect(contactOf()).toEqual({ ...before, revision: 5 });
    });

    it('is still owed when a no-show was corrected to arrived', async () => {
      const before = await movedToToday();
      await transition('appointment_a', 'no_show', AFTER_VISIT);
      await correct('appointment_a', 'arrived', AFTER_VISIT);
      const idempotencyKey = 'arrival_contact_key_02';
      await expect(
        correctArrival('appointment_a', AFTER_VISIT, { idempotencyKey })
      ).resolves.toMatchObject({ replayed: false, contactReopened: true });
      await expect(
        correctArrival('appointment_a', AFTER_VISIT, { idempotencyKey })
      ).resolves.toMatchObject({ replayed: true, contactReopened: true });
      expect(contactOf()).toEqual(before);
    });

    it('is put back once when the same request is sent twice', async () => {
      await movedToToday();
      await arrive();
      const idempotencyKey = 'arrival_contact_key_01';
      await correctArrival('appointment_a', AFTER_VISIT, { idempotencyKey });
      await expect(
        correctArrival('appointment_a', AFTER_VISIT, { idempotencyKey })
      ).resolves.toMatchObject({ replayed: true, contactReopened: true });
      expect(contactOf()).toMatchObject({ revision: 3 });
    });
  });

  it('writes one audit event and one calendar job, with no personal data', async () => {
    await arrivedAt(AFTER_VISIT);
    const auditBefore = db.ids('audit_events').length;
    const outboxBefore = db.ids('outbox_jobs').length;
    await correctArrival('appointment_a', AFTER_VISIT, {
      reasonCode: 'arrival_not_yet_here'
    });

    const events = db
      .ids('audit_events')
      .map((id) => db.docs.get(`audit_events/${id}`)!)
      .filter((event) => event['action'] === 'appointment_arrival_corrected');
    expect(db.ids('audit_events')).toHaveLength(auditBefore + 1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorRole: 'manager',
      reasonCode: 'arrival_not_yet_here',
      before: { status: 'arrived', slotId: SLOT_A },
      after: { status: 'confirmed', slotId: SLOT_A }
    });
    const jobs = db
      .ids('outbox_jobs')
      .map((id) => db.docs.get(`outbox_jobs/${id}`)!);
    expect(db.ids('outbox_jobs')).toHaveLength(outboxBefore + 1);
    expect(
      jobs.filter((job) => job['appointmentStatus'] === 'confirmed')
    ).toHaveLength(2);
    // No name, phone or patient id reaches either record.
    const written = JSON.stringify([events[0], jobs]);
    for (const secret of [FIRST, PHONE, '合成患者'])
      expect(written).not.toContain(secret);
  });

  it('takes the phone again while the start is still ahead, and refuses if it was taken', async () => {
    await arrivedAt(VISIT_MORNING);
    // The arrival let the phone go; someone else booked it meanwhile.
    expect(db.docs.has(GUARD)).toBe(false);
    await reserve('appointment_b', SECOND, SLOT_B, { at: VISIT_MORNING });
    await refusedWithoutTrace(
      () => correctArrival('appointment_a', VISIT_MORNING),
      LIMIT
    );
    expect(db.docs.get('appointments/appointment_a')).toMatchObject({
      status: 'arrived'
    });
    await transition('appointment_b', 'cancel', VISIT_MORNING);
    await correctArrival('appointment_a', VISIT_MORNING);
    expect(guardIds()).toEqual(['appointment_a']);
  });

  it('refuses the next day and leaves the arrival as it was', async () => {
    await arrivedAt(AFTER_VISIT);
    await refusedWithoutTrace(() => correctArrival('appointment_a', NEXT_DAY), {
      code: 'TRANSITION_NOT_ALLOWED'
    });
  });

  it.each([
    ['confirmed', undefined],
    ['completed', 'complete'],
    ['no_show', 'no_show'],
    ['cancelled', 'cancel']
  ] as const)('refuses a %s appointment', async (status, name) => {
    await reserve('appointment_a', FIRST, SLOT_A);
    if (name === 'complete')
      await transition('appointment_a', 'arrive', AFTER_VISIT);
    if (name !== undefined)
      await transition('appointment_a', name, AFTER_VISIT);
    expect(db.docs.get('appointments/appointment_a')).toMatchObject({ status });
    await refusedWithoutTrace(
      () => correctArrival('appointment_a', AFTER_VISIT),
      { code: 'TRANSITION_NOT_ALLOWED' }
    );
  });

  it('refuses an archived patient', async () => {
    await arrivedAt(AFTER_VISIT);
    const patient = `patients/${FIRST}`;
    db.docs.set(patient, { ...db.docs.get(patient), archivedAt: NOW });
    await refusedWithoutTrace(
      () => correctArrival('appointment_a', AFTER_VISIT),
      { apiCode: 'CONFLICT' }
    );
  });

  it('refuses an appointment that does not exist', async () => {
    await refusedWithoutTrace(
      () => correctArrival('appointment_missing', AFTER_VISIT),
      { code: 'APPOINTMENT_NOT_FOUND' }
    );
  });

  it('answers a repeated request with the first result and writes nothing twice', async () => {
    await arrivedAt(AFTER_VISIT);
    const idempotencyKey = key();
    await correctArrival('appointment_a', AFTER_VISIT, { idempotencyKey });
    const after = new Map(db.docs);
    await expect(
      correctArrival('appointment_a', AFTER_VISIT, { idempotencyKey })
    ).resolves.toMatchObject({ replayed: true, status: 'confirmed' });
    expect(db.docs).toEqual(after);
    // The same key with another reason is a different request.
    await expect(
      correctArrival('appointment_a', AFTER_VISIT, {
        idempotencyKey,
        reasonCode: 'arrival_not_yet_here'
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(db.docs).toEqual(after);
  });
});

describe('pre-launch follow-up (OWNER-ANSWERS-2026-12-17)', () => {
  const FU_A = 'slot_20300102_1215';
  const FU_B = 'slot_20300109_1215';
  const STATE = (patientId: string) => `patient_follow_up_states/${patientId}`;
  // A new person on a phone nobody holds, or the person already on file.
  const NEW_PERSON = {
    name: '合成患者丙',
    phone: '0900-000 801',
    birthDate: '--04-04',
    nationality: 'domestic' as const,
    privacyConsent: true as const
  };
  const KNOWN_PERSON = {
    name: '合成患者',
    phone: '0900-000 701',
    birthDate: '--02-29',
    nationality: 'domestic' as const,
    privacyConsent: true as const
  };
  const jobs = () =>
    db.ids('outbox_jobs').map((id) => db.docs.get(`outbox_jobs/${id}`)!);
  const auditEvents = () =>
    db.ids('audit_events').map((id) => db.docs.get(`audit_events/${id}`)!);

  async function register(
    appointmentId: string,
    slotId: string,
    options: {
      person?: typeof NEW_PERSON;
      preLaunchPatient?: boolean;
      at?: string;
      newPatientId?: string;
    } = {}
  ) {
    const {
      person = NEW_PERSON,
      preLaunchPatient = true,
      at = NOW,
      newPatientId = 'patient_pre_launch'
    } = options;
    const prepared = await new FirestorePatientDirectory(
      db as never
    ).prepareIntake(person, at, () => newPatientId);
    return bookings.reserve(
      {
        appointmentId,
        slotId,
        patientId: prepared.patientId,
        bookingKind: 'follow_up',
        itemId: 'service_snoring',
        audit: audit(
          'front_desk',
          preLaunchPatient ? PRE_LAUNCH_PATIENT_AUDIT_REASON : null
        ),
        requestedAt: at,
        idempotency: createAppointmentIdempotency({
          key: key(),
          actorId: 'actor_front_desk',
          patientId: prepared.patientId,
          slotId,
          bookingKind: 'follow_up',
          itemId: 'service_snoring',
          ...(preLaunchPatient ? { preLaunchPatient: true as const } : {})
        })
      },
      prepared,
      preLaunchPatient ? { preLaunchPatient: true } : {}
    );
  }
  const NOT_ENTITLED = { code: 'FOLLOW_UP_NOT_ENTITLED' };

  it('books a new person without a source visit and records where it came from', async () => {
    await expect(register('appointment_pre', FU_A)).resolves.toMatchObject({
      appointmentId: 'appointment_pre'
    });

    const appointment = db.docs.get('appointments/appointment_pre')!;
    expect(appointment).toMatchObject({
      bookingKind: 'follow_up',
      patientId: 'patient_pre_launch',
      status: 'confirmed'
    });
    expect(appointment).not.toHaveProperty('sourceAppointmentId');
    expect(appointment).not.toHaveProperty('sourceFollowUpId');
    expect(db.docs.get(STATE('patient_pre_launch'))).toEqual({
      required: true,
      activeFollowUpAppointmentId: 'appointment_pre',
      origin: 'pre_launch',
      originAppointmentId: 'appointment_pre',
      updatedAt: NOW
    });
    // Its own calendar job only: no reminder for a visit that never happened.
    expect(jobs().map((job) => job['appointmentId'])).toEqual([
      'appointment_pre'
    ]);
    expect(jobs()[0]).not.toHaveProperty('followUpSourceId');
    // No invented past initial visit.
    expect(
      db.ids('appointments').map((id) => db.docs.get(`appointments/${id}`)!)
    ).toHaveLength(1);
  });

  it('marks the creation event with a code and no personal data', async () => {
    await register('appointment_pre', FU_A);
    const [event] = auditEvents();
    expect(AuditEventV2Schema.parse(event)).toMatchObject({
      action: 'appointment_confirmed',
      reasonCode: 'pre_launch_patient',
      actorRole: 'front_desk'
    });
    const written = JSON.stringify([event, jobs()]);
    for (const secret of ['patient_pre_launch', '0900000801', '合成患者丙'])
      expect(written).not.toContain(secret);
  });

  it('refuses the same booking without the flag', async () => {
    await refusedWithoutTrace(
      () => register('appointment_pre', FU_A, { preLaunchPatient: false }),
      NOT_ENTITLED
    );
  });

  const indexKnownPerson = () =>
    db.docs.set(
      `patient_lookup_index_v2/${opaqueLookupIdentity(PHONE, '--02-29')}`,
      { patientIds: [FIRST] }
    );

  it('uses the person already on file and leaves the usual entitlement in charge', async () => {
    indexKnownPerson();
    db.docs.set('appointments/appointment_source', {
      slotId: 'slot_20291201_1200',
      startsAt: '2029-12-01T04:00:00.000Z',
      patientId: FIRST,
      bookingKind: 'initial',
      status: 'completed'
    });
    db.docs.set(STATE(FIRST), {
      required: true,
      sourceAppointmentId: 'appointment_source',
      sourceFollowUpId: 'appointment_source',
      updatedAt: NOW
    });
    await register('appointment_pre', FU_A, { person: KNOWN_PERSON });
    expect(db.ids('patients').sort()).toEqual([ELSEWHERE, FIRST, SECOND]);
    expect(db.docs.get('appointments/appointment_pre')).toMatchObject({
      patientId: FIRST,
      sourceAppointmentId: 'appointment_source'
    });
    expect(db.docs.get(STATE(FIRST))).not.toHaveProperty('origin');
    // The reminder for the source visit follows it, as for any follow-up.
    expect(
      jobs().filter((job) => job['followUpSourceId'] === 'appointment_source')
    ).toHaveLength(1);
  });

  it('does not override a round the doctor recorded, even "not required"', async () => {
    indexKnownPerson();
    db.docs.set('appointments/appointment_source', {
      slotId: 'slot_20291201_1200',
      startsAt: '2029-12-01T04:00:00.000Z',
      patientId: FIRST,
      bookingKind: 'initial',
      status: 'completed'
    });
    db.docs.set(STATE(FIRST), {
      required: false,
      sourceAppointmentId: 'appointment_source',
      sourceFollowUpId: 'appointment_source',
      updatedAt: NOW
    });
    await refusedWithoutTrace(
      () => register('appointment_pre', FU_A, { person: KNOWN_PERSON }),
      NOT_ENTITLED
    );
  });

  it.each(['arrived', 'completed'])(
    'refuses a person already %s here, whose doctor recorded nothing yet',
    async (status) => {
      indexKnownPerson();
      db.docs.set('appointments/appointment_seen', {
        slotId: 'slot_20291201_1200',
        startsAt: '2029-12-01T04:00:00.000Z',
        patientId: FIRST,
        bookingKind: 'initial',
        status
      });
      await refusedWithoutTrace(
        () => register('appointment_pre', FU_A, { person: KNOWN_PERSON }),
        NOT_ENTITLED
      );
    }
  );

  it('still registers a person on file who was never seen here', async () => {
    indexKnownPerson();
    db.docs.set('appointments/appointment_unused', {
      slotId: 'slot_20291201_1200',
      startsAt: '2029-12-01T04:00:00.000Z',
      patientId: FIRST,
      bookingKind: 'initial',
      status: 'cancelled'
    });
    await register('appointment_pre', FU_A, { person: KNOWN_PERSON });
    expect(db.docs.get(STATE(FIRST))).toMatchObject({
      origin: 'pre_launch',
      originAppointmentId: 'appointment_pre'
    });
  });

  it('refuses a person who already has an open follow-up', async () => {
    await register('appointment_pre', FU_A);
    await refusedWithoutTrace(() => register('appointment_again', FU_B), {
      code: 'FOLLOW_UP_ALREADY_SCHEDULED'
    });
  });

  it('keeps the slot and phone rules', async () => {
    await register('appointment_pre', FU_A);
    // A slot someone else holds.
    await refusedWithoutTrace(
      () =>
        register('appointment_taken', FU_A, {
          person: {
            ...NEW_PERSON,
            phone: '0900-000 802',
            birthDate: '--05-05'
          },
          newPatientId: 'patient_other_new'
        }),
      { code: 'SLOT_UNAVAILABLE' }
    );
    // A phone that already has a pending appointment.
    await refusedWithoutTrace(
      () =>
        register('appointment_phone', FU_B, {
          person: { ...NEW_PERSON, birthDate: '--06-06' },
          newPatientId: 'patient_phone_new'
        }),
      LIMIT
    );
  });

  describe('when the appointment later changes', () => {
    const VISIT = '2030-01-02T06:00:00.000Z';
    const slotOf = () => db.docs.get(`slots/${FU_A}`);

    it('cancel gives back the slot and the pointer; nothing is announced for a missing source', async () => {
      await register('appointment_pre', FU_A);
      const before = jobs().length;
      await transition('appointment_pre', 'cancel');
      expect(slotOf()).not.toHaveProperty('reservationId');
      expect(db.docs.get(STATE('patient_pre_launch'))).toEqual({
        required: true,
        origin: 'pre_launch',
        originAppointmentId: 'appointment_pre',
        updatedAt: NOW
      });
      expect(jobs()).toHaveLength(before + 1);
      expect(jobs().filter((job) => 'followUpSourceId' in job)).toEqual([]);
    });

    it('a corrected no-show takes the pointer back', async () => {
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'no_show', VISIT);
      expect(db.docs.get(STATE('patient_pre_launch'))).not.toHaveProperty(
        'activeFollowUpAppointmentId'
      );
      await correct('appointment_pre', 'confirmed', VISIT);
      expect(db.docs.get(STATE('patient_pre_launch'))).toMatchObject({
        required: true,
        activeFollowUpAppointmentId: 'appointment_pre',
        origin: 'pre_launch'
      });
      expect(jobs().filter((job) => 'followUpSourceId' in job)).toEqual([]);
    });

    it('an arrival and its correction leave the pointer where it was', async () => {
      await register('appointment_pre', FU_A);
      const state = db.docs.get(STATE('patient_pre_launch'));
      await transition('appointment_pre', 'arrive', VISIT);
      await correctArrival('appointment_pre', VISIT);
      expect(db.docs.get(STATE('patient_pre_launch'))).toEqual(state);
      expect(db.docs.get('appointments/appointment_pre')).toMatchObject({
        status: 'confirmed'
      });
    });

    it('completing uses the round up and the doctor decides the next one', async () => {
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'arrive', VISIT);
      await transition('appointment_pre', 'complete', VISIT);
      expect(db.docs.get(STATE('patient_pre_launch'))).toEqual({
        required: false,
        sourceAppointmentId: 'appointment_pre',
        updatedAt: VISIT
      });
      // A used-up round is a recorded round: the counter cannot register again.
      await refusedWithoutTrace(
        () =>
          register('appointment_second', FU_B, {
            person: NEW_PERSON,
            at: VISIT
          }),
        NOT_ENTITLED
      );
    });

    it.each([false, true])(
      'deleting the registration undoes it whole (cancelled first: %s)',
      async (cancelled) => {
        await register('appointment_pre', FU_A);
        if (cancelled) await transition('appointment_pre', 'cancel');
        await remove('appointment_pre');
        expect(db.docs.has('appointments/appointment_pre')).toBe(false);
        expect(db.docs.has(STATE('patient_pre_launch'))).toBe(false);
        expect(jobs().filter((job) => 'followUpSourceId' in job)).toEqual([]);
        // Nothing is left that would let the person book a follow-up online.
        await refusedWithoutTrace(
          () =>
            register('appointment_later', FU_B, { preLaunchPatient: false }),
          NOT_ENTITLED
        );
      }
    );

    it('deleting it while a later follow-up stands keeps that one, until it goes too', async () => {
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'cancel');
      await register('appointment_later', FU_B, { preLaunchPatient: false });
      await remove('appointment_pre');
      expect(db.docs.get(STATE('patient_pre_launch'))).toMatchObject({
        required: true,
        activeFollowUpAppointmentId: 'appointment_later',
        origin: 'pre_launch',
        originAppointmentId: 'appointment_later'
      });
      await remove('appointment_later');
      expect(db.docs.has(STATE('patient_pre_launch'))).toBe(false);
    });

    it('deleting the later booking falls back to the first one on record', async () => {
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'cancel');
      await register('appointment_later', FU_B, { preLaunchPatient: false });
      await remove('appointment_later');
      const state = db.docs.get(STATE('patient_pre_launch'));
      expect(state).toMatchObject({
        required: true,
        origin: 'pre_launch',
        originAppointmentId: 'appointment_pre'
      });
      expect(state).not.toHaveProperty('activeFollowUpAppointmentId');
      await remove('appointment_pre');
      expect(db.docs.has(STATE('patient_pre_launch'))).toBe(false);
    });

    it('falls back to the newest of several, and never to an initial booking', async () => {
      const at = (day: string) => `2029-12-${day}T01:00:00.000Z`;
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'cancel');
      await register('appointment_second', FU_B, {
        preLaunchPatient: false,
        at: at('21')
      });
      await transition('appointment_second', 'cancel', at('21'));
      await register('appointment_third', FU_A, {
        preLaunchPatient: false,
        at: at('22')
      });
      db.docs.set('appointments/appointment_initial', {
        slotId: 'slot_20291201_1200',
        startsAt: '2029-12-01T04:00:00.000Z',
        patientId: 'patient_pre_launch',
        bookingKind: 'initial',
        status: 'cancelled',
        createdAt: at('23')
      });
      await remove('appointment_third');
      expect(db.docs.get(STATE('patient_pre_launch'))).toMatchObject({
        originAppointmentId: 'appointment_second'
      });
      await remove('appointment_second');
      await remove('appointment_pre');
      expect(db.docs.has(STATE('patient_pre_launch'))).toBe(false);
    });

    it('deleting the first booking leaves a later no-show correctable', async () => {
      const LATER_VISIT = '2030-01-09T06:00:00.000Z';
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'cancel');
      await register('appointment_later', FU_B, { preLaunchPatient: false });
      await transition('appointment_later', 'no_show', LATER_VISIT);
      await remove('appointment_pre');
      expect(db.docs.get(STATE('patient_pre_launch'))).toMatchObject({
        required: true,
        originAppointmentId: 'appointment_later'
      });
      await correct('appointment_later', 'arrived', LATER_VISIT);
      expect(db.docs.get('appointments/appointment_later')).toMatchObject({
        status: 'arrived'
      });
    });

    it('moving it to another slot keeps it a follow-up with no source', async () => {
      await register('appointment_pre', FU_A);
      await move('appointment_pre', FU_B);
      expect(db.docs.get('appointments/appointment_pre')).toMatchObject({
        slotId: FU_B,
        bookingKind: 'follow_up'
      });
      expect(db.docs.get(STATE('patient_pre_launch'))).toMatchObject({
        activeFollowUpAppointmentId: 'appointment_pre'
      });
    });

    it('archive and permanent deletion take the state with the person', async () => {
      await register('appointment_pre', FU_A);
      await transition('appointment_pre', 'cancel');
      const retention = new FirestoreBusinessRetentionRepository(db as never);
      const command = (now: string) => ({
        idempotencyKey: key(),
        patientId: 'patient_pre_launch',
        actorRef: 'c'.repeat(64),
        now,
        scope: 'internal_synthetic' as const,
        policy: POLICY,
        check: PASSED_CHECK
      });
      await retention.archive(command(NOW));
      await retention.permanentlyDelete({
        ...command('2040-01-01T00:00:00.000Z'),
        reasonCode: 'duplicate_record'
      });
      expect(db.docs.has('patients/patient_pre_launch')).toBe(false);
      expect(db.docs.has(STATE('patient_pre_launch'))).toBe(false);
      expect(db.ids('appointments')).toEqual([]);
    });
  });
});
