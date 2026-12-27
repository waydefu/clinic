import { AuditEventV2Schema } from '@beauessence/contracts';
import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { FieldValue } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  createAppointmentIdempotency,
  patientFlagIdempotency,
  rescheduleAppointmentIdempotency,
  transitionAppointmentIdempotency
} from '../idempotency/appointment-idempotency.js';
import {
  FirestorePatientDirectory,
  opaqueLookupIdentity
} from '../patients/patient-directory.js';
import { FirestoreBookingRepository } from './booking.repository.js';
import { FirestoreBusinessExportRepository } from './business-delivery-export.repository.js';
import { FirestoreBusinessRetentionRepository } from './business-delivery-retention.repository.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// The flag rules against a small in-process store. Contention and real
// rollback belong to the Emulator: tests/firestore/patient-flag.test.ts.
type Data = Record<string, unknown>;
type Filter = readonly [field: string, op: string, value: unknown];

const NOW = '2029-12-20T09:00:00.000Z';
const LATER = '2029-12-21T09:00:00.000Z';
const ACTOR = 'actor_manager_001';
const PATIENT = 'patient_001';
const APPOINTMENT = 'appointment_001';
const PHONE = '0900000601';
const BIRTH = '--02-29';
const NAME = '合成患者乙';
const REASON = '合成原因甲';
const OTHER_REASON = '合成原因乙';
const INTAKE = {
  name: NAME,
  phone: PHONE,
  birthDate: BIRTH,
  nationality: 'domestic' as const,
  privacyConsent: true as const
};
const SLOT = 'slot_20300102_1200';
const OTHER_SLOT = 'slot_20300102_1230';
const POLICY = resolveApprovedBusinessDeliveryPolicy(
  'BD-POLICY-2026-09-29',
  'internal_synthetic'
);

function matches(data: Data, [field, op, value]: Filter): boolean {
  const stored = data[field];
  if (op === '==') return stored === value;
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

const audit = {
  actorId: ACTOR,
  actorRole: 'manager',
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};

function seeded(): FakeFirestore {
  const db = new FakeFirestore();
  db.docs.set(`patients/${PATIENT}`, {
    patientId: PATIENT,
    name: NAME,
    phoneDigits: PHONE,
    birthMonthDay: BIRTH,
    createdAt: NOW,
    updatedAt: NOW
  });
  db.docs.set(`patient_lookup_index_v2/${opaqueLookupIdentity(PHONE, BIRTH)}`, {
    patientIds: [PATIENT]
  });
  db.docs.set(`patient_follow_up_states/${PATIENT}`, {
    required: true,
    sourceAppointmentId: APPOINTMENT
  });
  db.docs.set(`appointments/${APPOINTMENT}`, {
    slotId: 'slot_20291201_1200',
    startsAt: '2029-12-01T04:00:00.000Z',
    patientId: PATIENT,
    bookingKind: 'initial',
    itemId: 'service_snoring',
    status: 'completed'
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
  return db;
}

let db: FakeFirestore;

const setFlag = (
  flagged: boolean,
  key = 'flag_request_0001',
  requestedAt = NOW,
  target = db,
  reason = REASON
) =>
  new FirestoreBookingRepository(target as never).setPatientFlag({
    appointmentId: APPOINTMENT,
    audit,
    requestedAt,
    idempotency: patientFlagIdempotency({
      key,
      actorId: ACTOR,
      appointmentId: APPOINTMENT,
      flagged,
      ...(flagged ? { reason } : {})
    }),
    ...(flagged ? { flagged, reason } : { flagged })
  });
const patient = (id = PATIENT) => db.docs.get(`patients/${id}`);

beforeEach(() => {
  db = seeded();
});

describe('set the patient flag from a booking', () => {
  it('marks the patient record only, with one audit event and no projection', async () => {
    const before = new Map(db.docs);
    await expect(setFlag(true)).resolves.toEqual({
      appointmentId: APPOINTMENT,
      replayed: false,
      flagged: true
    });
    expect(patient()).toEqual({
      ...before.get(`patients/${PATIENT}`),
      patientFlaggedAt: NOW,
      patientFlagReason: REASON,
      updatedAt: NOW
    });
    expect(db.docs.get(`appointments/${APPOINTMENT}`)).toEqual(
      before.get(`appointments/${APPOINTMENT}`)
    );
    const events = db
      .in('audit_events')
      .map((event) => AuditEventV2Schema.parse(event));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'patient_flag_set',
      actorId: ACTOR,
      resourceId: APPOINTMENT,
      before: { patientFlagged: false },
      after: { patientFlagged: true }
    });
    expect(
      JSON.stringify([db.in('audit_events'), db.in('idempotency_keys')])
    ).not.toMatch(new RegExp(`${NAME}|${PHONE}|${PATIENT}|${REASON}`));
    expect(db.in('outbox_jobs')).toEqual([]);
    expect(db.in('bd_usage_events')).toEqual([]);
  });

  it('keeps the first time and replaces the reason when set again, and clears both', async () => {
    await setFlag(true, 'flag_request_0001');
    await setFlag(true, 'flag_request_0002', LATER, db, OTHER_REASON);
    expect(patient()).toMatchObject({
      patientFlaggedAt: NOW,
      patientFlagReason: OTHER_REASON
    });
    await setFlag(false, 'flag_request_0003', LATER);
    expect(patient()).not.toHaveProperty('patientFlaggedAt');
    expect(patient()).not.toHaveProperty('patientFlagReason');
    // Neither reason is in any audit event, whatever the action.
    expect(JSON.stringify(db.in('audit_events'))).not.toMatch(
      new RegExp(`${REASON}|${OTHER_REASON}`)
    );
    expect(
      db
        .in('audit_events')
        .map((event) => AuditEventV2Schema.parse(event))
        .map((event) => [event.action, event.before, event.after])
    ).toMatchObject([
      ['patient_flag_set', { patientFlagged: false }, { patientFlagged: true }],
      ['patient_flag_set', { patientFlagged: true }, { patientFlagged: true }],
      [
        'patient_flag_cleared',
        { patientFlagged: true },
        { patientFlagged: false }
      ]
    ]);
  });

  it('replays the same request and refuses the key for the other value', async () => {
    await setFlag(true);
    const before = new Map(db.docs);
    await expect(setFlag(true)).resolves.toEqual({
      appointmentId: APPOINTMENT,
      replayed: true,
      flagged: true
    });
    await expect(setFlag(false)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
    // The same key with another reason is another request.
    await expect(
      setFlag(true, 'flag_request_0001', NOW, db, OTHER_REASON)
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(db.docs).toEqual(before);
  });

  it.each([
    'confirmed',
    'arrived',
    'completed',
    'cancellation_requested',
    'cancelled',
    'no_show'
  ])('marks the person from a %s booking', async (status) => {
    db.docs.set(`appointments/${APPOINTMENT}`, {
      ...db.docs.get(`appointments/${APPOINTMENT}`),
      status
    });
    await setFlag(true);
    expect(patient()).toMatchObject({ patientFlaggedAt: NOW });
    AuditEventV2Schema.parse(db.in('audit_events')[0]);
  });

  it('refuses an archived patient and writes nothing', async () => {
    db.docs.set(`patients/${PATIENT}`, { ...patient(), archivedAt: NOW });
    const before = new Map(db.docs);
    for (const flagged of [true, false])
      await expect(setFlag(flagged)).rejects.toMatchObject({
        apiCode: 'CONFLICT'
      });
    expect(db.docs).toEqual(before);
  });

  it.each([`appointments/${APPOINTMENT}`, `patients/${PATIENT}`])(
    'reports a missing %s as not found and writes nothing',
    async (path) => {
      db.docs.delete(path);
      const before = new Map(db.docs);
      await expect(setFlag(true)).rejects.toMatchObject({
        code: 'APPOINTMENT_NOT_FOUND'
      });
      expect(db.docs).toEqual(before);
    }
  );
});

describe('a flag never reaches the patient, the projections or a decision', () => {
  // The same patient journey on two stores, one with the patient flagged.
  async function journey(target: FakeFirestore) {
    const bookings = new FirestoreBookingRepository(target as never);
    const directory = new FirestorePatientDirectory(target as never);
    const settle = async (work: Promise<unknown>): Promise<unknown> => {
      try {
        return await work;
      } catch (error) {
        const { name, message, code, reason } = error as Error & Data;
        return { name, message, code, reason };
      }
    };
    const self = { ...audit, actorId: 'actor_patient_001' };
    const reserve = (appointmentId: string, slotId: string, key: string) =>
      settle(
        bookings.reserve({
          appointmentId,
          slotId,
          patientId: PATIENT,
          bookingKind: 'initial',
          itemId: 'service_snoring',
          audit: self,
          requestedAt: NOW,
          idempotency: createAppointmentIdempotency({
            key,
            actorId: self.actorId,
            patientId: PATIENT,
            slotId,
            bookingKind: 'initial',
            itemId: 'service_snoring'
          })
        })
      );
    const results = [
      await settle(
        directory.prepareIntake(INTAKE, NOW, () => 'patient_unexpected')
      ),
      await settle(
        directory.lookupReturn(PHONE, BIRTH, NOW, () => 'synthetic_session')
      ),
      await settle(directory.readReturnSession('rs_synthetic_session', NOW)),
      await reserve('appointment_new', SLOT, 'booking_request_0001'),
      await reserve('appointment_taken', SLOT, 'booking_request_0002'),
      await settle(
        bookings.reschedule({
          appointmentId: 'appointment_new',
          targetSlotId: OTHER_SLOT,
          expectedPatientId: PATIENT,
          audit: self,
          requestedAt: NOW,
          idempotency: rescheduleAppointmentIdempotency({
            key: 'move_request_0001',
            actorId: self.actorId,
            appointmentId: 'appointment_new',
            targetSlotId: OTHER_SLOT
          })
        })
      ),
      await settle(
        bookings.transition({
          appointmentId: 'appointment_new',
          transition: 'request_cancellation',
          expectedPatientId: PATIENT,
          audit: self,
          requestedAt: NOW,
          idempotency: transitionAppointmentIdempotency({
            key: 'cancel_request_0001',
            actorId: self.actorId,
            appointmentId: 'appointment_new',
            transition: 'request_cancellation'
          })
        })
      )
    ];
    await new FirestoreBusinessExportRepository(target as never).create({
      idempotencyKey: 'export_request_0001',
      from: '2029-12-01',
      to: '2030-01-31',
      startAt: '2029-11-30T16:00:00.000Z',
      endAt: '2030-01-31T16:00:00.000Z',
      actorRef: 'a'.repeat(64),
      now: NOW,
      policy: POLICY,
      check: PASSED_CHECK
    });
    return results;
  }

  it('gives the same results, stored rows, jobs and CSV with and without it', async () => {
    const flagged = seeded();
    flagged.docs.set(`patients/${PATIENT}`, {
      ...flagged.docs.get(`patients/${PATIENT}`),
      patientFlaggedAt: NOW,
      patientFlagReason: REASON
    });
    const plainResults = await journey(db);
    // The journey really ran: booked, refused on the taken slot, moved.
    expect(plainResults).toMatchObject([
      { patientId: PATIENT },
      { outcome: 'schedule' },
      PATIENT,
      { appointmentId: 'appointment_new', replayed: false },
      { code: 'SLOT_UNAVAILABLE' },
      { appointmentId: 'appointment_new', replayed: false },
      { appointmentId: 'appointment_new', replayed: false }
    ]);
    const flaggedResults = await journey(flagged);
    expect(flaggedResults).toEqual(plainResults);
    // Not in any answer the patient's own journey gets, nor in a written row
    // that outlives the patient record (the audit, outbox and usage events).
    expect(JSON.stringify(flaggedResults)).not.toContain(REASON);
    expect(
      JSON.stringify([
        flagged.in('audit_events'),
        flagged.in('outbox_jobs'),
        flagged.in('bd_usage_events'),
        flagged.in('appointments')
      ])
    ).not.toContain(REASON);

    expect(flagged.docs.get(`patients/${PATIENT}`)).toHaveProperty(
      'patientFlaggedAt',
      NOW
    );
    for (const store of [db, flagged]) store.docs.delete(`patients/${PATIENT}`);
    expect(flagged.docs).toEqual(db.docs);
    const csv = db
      .in('bd_export_chunks')
      .map((chunk) => chunk['content'])
      .join('');
    expect(csv).toContain(NAME);
    expect(csv).not.toMatch(/flag|標記|黑名單/i);
    expect(
      flagged
        .in('bd_export_chunks')
        .map((chunk) => chunk['content'])
        .join('')
    ).not.toContain(REASON);
    expect(db.in('outbox_jobs').length).toBeGreaterThan(0);
  });
});

describe('the flag through archive, restore, identity confirmation and deletion', () => {
  const command = (idempotencyKey: string, now: string) => ({
    idempotencyKey,
    patientId: PATIENT,
    actorRef: 'c'.repeat(64),
    now,
    scope: 'internal_synthetic' as const,
    policy: POLICY,
    check: PASSED_CHECK
  });
  const retention = () => new FirestoreBusinessRetentionRepository(db as never);

  it('stays through archive and restore', async () => {
    await setFlag(true);
    await retention().archive(command('archive_request_0001', LATER));
    expect(patient()).toMatchObject({
      archivedAt: LATER,
      patientFlaggedAt: NOW,
      patientFlagReason: REASON
    });
    await retention().restore(command('restore_request_0001', LATER));
    expect(patient()).not.toHaveProperty('archivedAt');
    expect(patient()).toMatchObject({
      patientFlaggedAt: NOW,
      patientFlagReason: REASON
    });
  });

  it('goes with the record on permanent deletion', async () => {
    await setFlag(true);
    await retention().archive(command('archive_request_0001', LATER));
    await retention().permanentlyDelete({
      ...command('delete_request_0001', '2040-01-01T00:00:00.000Z'),
      reasonCode: 'duplicate_record'
    });
    expect(patient()).toBeUndefined();
    expect(JSON.stringify([...db.docs])).not.toContain('patientFlaggedAt');
    // The reason went with the whole patient document, not only the time.
    expect(JSON.stringify([...db.docs])).not.toContain('patientFlagReason');
    expect(JSON.stringify([...db.docs])).not.toContain(REASON);
  });

  it.each([
    ['new', undefined, LATER, LATER, OTHER_REASON],
    ['archived', NOW, undefined, NOW, REASON],
    ['both', NOW, LATER, NOW, REASON],
    ['neither', undefined, undefined, undefined, undefined]
  ])(
    'keeps the person flagged when identity confirmation joins the records: %s',
    async (_case, onArchived, onProvisional, expected, expectedReason) => {
      const flag = (at: string | undefined) =>
        at === undefined
          ? {}
          : {
              patientFlaggedAt: at,
              patientFlagReason: at === NOW ? REASON : OTHER_REASON
            };
      db.docs.set(`patients/${PATIENT}`, { ...patient(), ...flag(onArchived) });
      await retention().archive(command('archive_request_0001', NOW));
      db.docs.set('patients/patient_new', {
        patientId: 'patient_new',
        name: NAME,
        phoneDigits: PHONE,
        birthMonthDay: BIRTH,
        identityReviewRequired: true,
        pendingArchivedPatientIds: [PATIENT],
        ...flag(onProvisional)
      });
      db.docs.set(
        `patient_lookup_index_v2/${opaqueLookupIdentity(PHONE, BIRTH)}`,
        { patientIds: [PATIENT, 'patient_new'] }
      );
      await retention().confirmArchivedIdentity({
        ...command('confirm_request_0001', LATER),
        provisionalPatientId: 'patient_new',
        reasonCode: 'duplicate_record'
      });
      expect(patient()).not.toHaveProperty('archivedAt');
      expect(patient()?.['patientFlaggedAt']).toBe(expected);
      expect(patient()?.['patientFlagReason']).toBe(expectedReason);
    }
  );
});
