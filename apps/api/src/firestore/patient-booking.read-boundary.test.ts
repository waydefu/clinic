import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  deleteAppointmentIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../idempotency/appointment-idempotency.js';
import {
  assertPatientNotArchived,
  FirestorePatientDirectory,
  opaqueLookupIdentity
} from '../patients/patient-directory.js';
import { FirestoreBookingRepository } from './booking.repository.js';
import { FirestoreBusinessExportRepository } from './business-delivery-export.repository.js';
import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// Stored rows that do not match their shape are refused before any write.
// The fake store throws on a read after a write and commits only on success.
type Data = Record<string, unknown>;
type Filter = readonly [field: string, op: string, value: unknown];

const NOW = '2029-12-20T09:00:00.000Z';
const PATIENT = 'patient_001';
const APPOINTMENT = 'appointment_001';
const SLOT = 'slot_20300102_1200';
const OTHER_SLOT = 'slot_20300102_1230';
const PHONE = '0900000601';
const BIRTH = '--02-29';
const LEAK = 'SENTINEL_STORED_VALUE';
const INTAKE = {
  name: 'Synthetic Person',
  phone: PHONE,
  birthDate: BIRTH,
  nationality: 'domestic' as const,
  privacyConsent: true as const
};
const LOOKUP = `patient_lookup_index_v2/${opaqueLookupIdentity(PHONE, BIRTH)}`;
const audit = {
  actorId: 'actor_manager_001',
  actorRole: 'manager',
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};

function matches(data: Data, [field, op, value]: Filter): boolean {
  const stored = data[field];
  if (op === '==') return stored === value;
  if (op === 'in') return (value as unknown[]).includes(stored);
  if (op === 'array-contains')
    return Array.isArray(stored) && stored.includes(value);
  if (typeof stored !== 'string' || typeof value !== 'string') return false;
  if (op === '>=') return stored >= value;
  if (op === '<') return stored < value;
  throw new Error(`unsupported operator ${op}`);
}

class FakeFirestore {
  public readonly docs = new Map<string, Data>();

  public collection(name: string) {
    const query = (filters: readonly Filter[]): object => ({
      name,
      filters,
      where: (...filter: Filter) => query([...filters, filter]),
      orderBy: () => query(filters),
      limit: () => query(filters)
    });
    return {
      ...query([]),
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          path,
          id,
          get: () => Promise.resolve(this.snapshot(path)),
          create: (data: Data) => {
            this.docs.set(path, data);
            return Promise.resolve();
          }
        };
      }
    };
  }

  public getAll(...refs: Array<{ path: string }>) {
    return Promise.resolve(refs.map((ref) => this.snapshot(ref.path)));
  }

  private snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      id: path.split('/')[1]!,
      ref: { path, id: path.split('/')[1]! },
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : { ...data })
    };
  }

  private read(target: {
    path?: string;
    name?: string;
    filters?: readonly Filter[];
  }) {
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
        return this.getAll(...refs);
      },
      create: (ref: { path: string }, data: Data) => {
        if (this.docs.has(ref.path)) throw new Error('already exists');
        writes.push(() => this.docs.set(ref.path, data));
      },
      set: (ref: { path: string }, data: Data) =>
        writes.push(() => this.docs.set(ref.path, data)),
      update: (ref: { path: string }, data: Data) => {
        if (!this.docs.has(ref.path)) throw new Error('no document to update');
        writes.push(() => {
          const next = { ...this.docs.get(ref.path), ...data };
          for (const [key, value] of Object.entries(next))
            if (value instanceof FieldValue) delete next[key];
          this.docs.set(ref.path, next);
        });
      },
      delete: (ref: { path: string }) =>
        writes.push(() => this.docs.delete(ref.path))
    });
    for (const write of writes) write();
    return result;
  }

  public in(collection: string): Data[] {
    return [...this.docs]
      .filter(([path]) => path.startsWith(`${collection}/`))
      .map(([, data]) => data);
  }
}

let db: FakeFirestore;

function seeded(): FakeFirestore {
  const store = new FakeFirestore();
  store.docs.set(`patients/${PATIENT}`, {
    patientId: PATIENT,
    name: 'Synthetic Person',
    phoneDigits: PHONE,
    birthMonthDay: BIRTH,
    createdAt: NOW,
    updatedAt: NOW
  });
  store.docs.set(LOOKUP, { patientIds: [PATIENT], createdAt: NOW });
  store.docs.set(`appointments/${APPOINTMENT}`, {
    slotId: SLOT,
    startsAt: '2030-01-02T04:00:00.000Z',
    patientId: PATIENT,
    bookingKind: 'initial',
    status: 'confirmed'
  });
  store.docs.set(`patient_booking_guards/${PATIENT}`, {
    activeAppointmentIds: [APPOINTMENT],
    updatedAt: NOW
  });
  store.docs.set('schedules/current', {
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
  store.docs.set(`slots/${SLOT}`, {
    kind: 'initial',
    startsAt: '2030-01-02T04:00:00.000Z',
    reservationId: APPOINTMENT
  });
  return store;
}

/** Runs the call and checks nothing was written and no value leaked. */
async function refused(
  db: FakeFirestore,
  call: () => Promise<unknown>,
  expected: object = { code: 'INVALID_VALUE' }
) {
  const before = new Map(db.docs);
  const error = await call().then(
    () => undefined,
    (caught: unknown) => caught
  );
  expect(error).toMatchObject(expected);
  expect(`${(error as Error).message} ${JSON.stringify(error)}`).not.toContain(
    LEAK
  );
  expect(db.docs).toEqual(before);
}

beforeEach(() => {
  db = seeded();
});

describe('patient directory read boundary', () => {
  const badLookup = { patientIds: LEAK };
  const badPatient = { name: { leak: LEAK } };

  it('refuses a malformed lookup row on intake and on return lookup', async () => {
    db.docs.set(LOOKUP, badLookup);
    const directory = new FirestorePatientDirectory(db as never);
    await refused(db, () =>
      directory.resolveFromIntake(INTAKE, NOW, () => 'patient_new')
    );
    await refused(db, () =>
      directory.lookupReturn(PHONE, BIRTH, NOW, () => 'x')
    );
  });

  it('refuses a malformed patient row on intake and on return lookup', async () => {
    db.docs.set(`patients/${PATIENT}`, badPatient);
    const directory = new FirestorePatientDirectory(db as never);
    await refused(db, () =>
      directory.resolveFromIntake(INTAKE, NOW, () => 'patient_new')
    );
    await refused(db, () =>
      directory.lookupReturn(PHONE, BIRTH, NOW, () => 'x')
    );
  });

  it.each([
    { patientId: 'a/b', expiresAt: '2030-01-01T00:00:00.000Z' },
    { patientId: PATIENT, expiresAt: 42 },
    { patientId: PATIENT, expiresAt: '2030-01-01T00:00:00.000Z', createdAt: 7 },
    {
      patientId: PATIENT,
      expiresAt: '2030-01-01T00:00:00.000Z',
      schemaVersion: 9
    }
  ])('treats a malformed return session as no session', async (session) => {
    db.docs.set('return_sessions/rs_001', session);
    const directory = new FirestorePatientDirectory(db as never);
    await expect(
      directory.readReturnSession('rs_001', '2029-12-31T00:00:00.000Z')
    ).resolves.toBeUndefined();
  });

  it('refuses a malformed patient row behind a valid return session', async () => {
    db.docs.set('return_sessions/rs_001', {
      patientId: PATIENT,
      expiresAt: '2030-01-01T00:00:00.000Z'
    });
    db.docs.set(`patients/${PATIENT}`, badPatient);
    const directory = new FirestorePatientDirectory(db as never);
    await refused(db, () =>
      directory.readReturnSession('rs_001', '2029-12-31T00:00:00.000Z')
    );
  });

  it('refuses a malformed row in the booking archive guard', () => {
    expect(() => assertPatientNotArchived({ archivedAt: 5 })).toThrow(
      'unreadable'
    );
  });
});

describe('booking read boundary', () => {
  const requestFor = (kind: 'transition' | 'delete' | 'reschedule') => {
    const bookings = new FirestoreBookingRepository(db as never);
    const base = { appointmentId: APPOINTMENT, audit, requestedAt: NOW };
    if (kind === 'transition')
      return () =>
        bookings.transition({
          ...base,
          transition: 'cancel',
          expectedPatientId: PATIENT,
          idempotency: transitionAppointmentIdempotency({
            key: 'cancel_request_0001',
            actorId: audit.actorId,
            appointmentId: APPOINTMENT,
            transition: 'cancel'
          })
        });
    if (kind === 'delete')
      return () =>
        bookings.deleteAppointment(
          {
            ...base,
            audit: { ...audit, reasonCode: 'staff_correction' },
            idempotency: deleteAppointmentIdempotency({
              key: 'delete_request_0001',
              actorId: audit.actorId,
              appointmentId: APPOINTMENT,
              reasonCode: 'staff_correction'
            })
          },
          PASSED_CHECK
        );
    return () =>
      bookings.reschedule({
        ...base,
        targetSlotId: OTHER_SLOT,
        expectedPatientId: PATIENT,
        idempotency: rescheduleAppointmentIdempotency({
          key: 'move_request_0001',
          actorId: audit.actorId,
          appointmentId: APPOINTMENT,
          targetSlotId: OTHER_SLOT
        })
      });
  };

  it.each(['transition', 'delete', 'reschedule'] as const)(
    'still completes a valid %s',
    async (kind) => {
      await requestFor(kind)();
      expect(db.docs.get(`slots/${SLOT}`)).not.toHaveProperty('reservationId');
    }
  );

  it.each(['transition', 'delete', 'reschedule'] as const)(
    'refuses to %s over a malformed slot row without writing',
    async (kind) => {
      db.docs.set(`slots/${SLOT}`, {
        kind: 'initial',
        startsAt: LEAK,
        reservationId: APPOINTMENT
      });
      await refused(db, requestFor(kind));
    }
  );

  it('refuses a malformed patient row behind the archive guard', async () => {
    db.docs.set(`patients/${PATIENT}`, { archivedAt: { leak: LEAK } });
    await refused(db, requestFor('reschedule'));
  });
});

describe('business export and retention read boundary', () => {
  const policy = resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  );
  const exportAll = () =>
    new FirestoreBusinessExportRepository(db as never).create({
      check: PASSED_CHECK,
      idempotencyKey: 'export_request_0001',
      from: '2029-12-01',
      to: '2030-01-31',
      startAt: '2029-11-30T16:00:00.000Z',
      endAt: '2030-01-31T16:00:00.000Z',
      actorRef: 'a'.repeat(64),
      now: NOW,
      policy
    });
  const archive = (key = 'archive_request_0001') =>
    new FirestoreBusinessRetentionRepository(db as never).archive({
      check: PASSED_CHECK,
      idempotencyKey: key,
      patientId: PATIENT,
      actorRef: 'c'.repeat(64),
      now: NOW,
      scope: 'internal_synthetic',
      policy
    });

  const restore = () =>
    new FirestoreBusinessRetentionRepository(db as never).restore({
      idempotencyKey: 'restore_request_0001',
      patientId: PATIENT,
      actorRef: 'c'.repeat(64),
      now: NOW,
      scope: 'internal_synthetic',
      policy
    });

  it('exports a readable appointment', async () => {
    await expect(exportAll()).resolves.toMatchObject({ rowCount: 1 });
  });

  it('refuses the whole export over a malformed appointment', async () => {
    db.docs.set(`appointments/${APPOINTMENT}`, {
      ...db.docs.get(`appointments/${APPOINTMENT}`),
      status: LEAK
    });
    await refused(db, exportAll);
  });

  it('exports past a malformed appointment that is excluded anyway', async () => {
    db.docs.set(`appointments/${APPOINTMENT}`, {
      ...db.docs.get(`appointments/${APPOINTMENT}`),
      patientArchived: true,
      status: LEAK
    });
    await expect(exportAll()).resolves.toMatchObject({ rowCount: 0 });
  });

  it('archives over a malformed follow-up decision and removes its reminder', async () => {
    const reminderJobs = () =>
      db
        .in('outbox_jobs')
        .filter((job) => job['followUpSourceId'] === APPOINTMENT);
    for (const broken of [
      { decision: LEAK, dueAt: 5 },
      { decision: 'required', dueAt: LEAK }
    ]) {
      db = seeded();
      db.docs.set(`appointments/${APPOINTMENT}`, {
        ...db.docs.get(`appointments/${APPOINTMENT}`),
        status: 'completed'
      });
      db.docs.set(`follow_ups/${APPOINTMENT}`, {
        patientId: PATIENT,
        appointmentId: APPOINTMENT,
        ...broken
      });
      await expect(archive()).resolves.toMatchObject({ state: 'archived' });
      expect(reminderJobs()).toMatchObject([
        { appointmentStatus: 'follow_up_not_required' }
      ]);
      expect(JSON.stringify(reminderJobs())).not.toContain(LEAK);
      // Writing a reminder back would mean guessing, so a restore stops.
      await refused(db, restore, { apiCode: 'CONFLICT' });
    }
  });
});
