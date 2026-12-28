import { AuditEventV2Schema } from '@beauessence/contracts';
import type { StructuredLog } from '@beauessence/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import { FirestoreContactRepository } from '../firestore/contact.repository.js';
import {
  assignContactOwnerIdempotency,
  recordContactOutcomeIdempotency
} from '../idempotency/appointment-idempotency.js';
import { ConflictError } from '../platform/errors/api-error.js';

// The transaction and list rules against a small in-process store. Contention,
// real rollback and the query operators are proven against the Emulator in
// tests/firestore/contact-tasks.test.ts.
type Data = Record<string, unknown>;
const NOW = '2026-12-20T04:00:00.000Z'; // 12:00 in Taipei
const ACTOR = 'actor_front_desk_001';
const FUTURE = '2026-12-29T02:00:00.000Z';
const SOON = '2026-12-22T02:00:00.000Z';
const PATIENT_NAME = '合成患者甲';
const PATIENT_PHONE = '0900123456';

interface Ref {
  readonly path: string;
  readonly id: string;
}

function field(data: Data, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) =>
        typeof value === 'object' && value !== null
          ? (value as Data)[key]
          : undefined,
      data
    );
}

class FakeQuery {
  public constructor(
    private readonly db: FakeFirestore,
    private readonly name: string,
    private readonly filters: ReadonlyArray<
      readonly [string, string, unknown]
    > = [],
    private readonly max = Number.POSITIVE_INFINITY,
    private readonly order: string | undefined = undefined
  ) {}

  public where(path: string, op: string, value: unknown): FakeQuery {
    return new FakeQuery(
      this.db,
      this.name,
      [...this.filters, [path, op, value]],
      this.max,
      this.order
    );
  }

  public orderBy(path: string): FakeQuery {
    return new FakeQuery(this.db, this.name, this.filters, this.max, path);
  }

  public limit(max: number): FakeQuery {
    return new FakeQuery(this.db, this.name, this.filters, max, this.order);
  }

  public get() {
    const docs = [...this.db.docs.keys()]
      .filter((path) => path.startsWith(`${this.name}/`))
      .sort()
      .filter((path) =>
        this.filters.every(([key, op, expected]) => {
          const actual = field(this.db.docs.get(path)!, key);
          if (op === '==') return actual === expected;
          if (op === '>')
            return typeof actual === 'string' && actual > (expected as string);
          if (op === '<')
            return typeof actual === 'string' && actual < (expected as string);
          if (op === 'in') return (expected as unknown[]).includes(actual);
          throw new Error(`operator ${op}`);
        })
      )
      .sort((left, right) =>
        this.order === undefined
          ? 0
          : String(field(this.db.docs.get(left)!, this.order)).localeCompare(
              String(field(this.db.docs.get(right)!, this.order))
            )
      )
      .slice(0, this.max)
      .map((path) => this.db.snapshot(path));
    return Promise.resolve({ docs, size: docs.length });
  }
}

class FakeFirestore {
  public readonly docs = new Map<string, Data>();

  public collection(name: string) {
    return {
      doc: (id: string): Ref => {
        // The real client refuses a path with the wrong number of segments.
        if (id === '' || id.includes('/')) throw new Error('invalid path');
        return { path: `${name}/${id}`, id };
      },
      where: (path: string, op: string, value: unknown) =>
        new FakeQuery(this, name).where(path, op, value)
    };
  }

  public snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      id: path.split('/')[1]!,
      ref: { path },
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : structuredClone(data))
    };
  }

  public getAll(...refs: Ref[]) {
    return Promise.resolve(refs.map((ref) => this.snapshot(ref.path)));
  }

  public async runTransaction<T>(work: (tx: unknown) => Promise<T>) {
    const writes: Array<() => void> = [];
    const result = await work({
      get: (ref: Ref) => {
        if (writes.length > 0) throw new Error('read after write');
        return Promise.resolve(this.snapshot(ref.path));
      },
      create: (ref: Ref, data: Data) => {
        if (this.docs.has(ref.path)) throw new Error('already exists');
        writes.push(() => this.docs.set(ref.path, structuredClone(data)));
      },
      update: (ref: Ref, data: Data) =>
        writes.push(() =>
          this.docs.set(ref.path, {
            ...this.docs.get(ref.path),
            ...structuredClone(data)
          })
        )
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
let logs: StructuredLog[];
let repository: FirestoreContactRepository;

const appointment = (patch: Data = {}): Data => ({
  patientId: 'patient_001',
  slotId: 'slot_001',
  bookingKind: 'initial',
  status: 'confirmed',
  startsAt: SOON,
  itemId: 'service_001',
  ...patch
});
const patient = (patch: Data = {}): Data => ({
  name: PATIENT_NAME,
  phoneDigits: PATIENT_PHONE,
  ...patch
});
const open = (patch: Data = {}): Data => ({
  revision: 1,
  reason: 'rescheduled',
  openedAt: '2026-12-19T00:00:00.000Z',
  openUntil: FUTURE,
  previousStartsAt: SOON,
  ...patch
});
const put = (path: string, data: Data) => db.docs.set(path, data);
const KEY = 'contact_request_0001';

const audit = {
  actorId: ACTOR,
  actorRole: 'front_desk',
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
};
const outcome = (
  target: { kind: 'appointment' | 'follow_up'; id: string },
  expectedRevision: number,
  value: 'reached' | 'no_answer' | 'call_later' | 'do_not_contact',
  nextCallOn?: string,
  key = KEY,
  openedAt?: string
) =>
  repository.recordOutcome({
    target,
    expectedRevision,
    ...(openedAt === undefined ? {} : { openedAt }),
    outcome: value,
    ...(nextCallOn === undefined ? {} : { nextCallOn }),
    audit,
    requestedAt: NOW,
    idempotency: recordContactOutcomeIdempotency({
      key,
      actorId: ACTOR,
      targetKind: target.kind,
      targetId: target.id,
      expectedRevision,
      openedAt,
      outcome: value,
      ...(nextCallOn === undefined ? {} : { nextCallOn })
    })
  });
const owner = (
  target: { kind: 'appointment' | 'follow_up'; id: string },
  expectedRevision: number,
  consultantId: string | null,
  key = KEY
) =>
  repository.assignOwner({
    target,
    expectedRevision,
    consultantId,
    audit,
    requestedAt: NOW,
    idempotency: assignContactOwnerIdempotency({
      key,
      actorId: ACTOR,
      targetKind: target.kind,
      targetId: target.id,
      expectedRevision,
      consultantId
    })
  });
const APPT = { kind: 'appointment', id: 'appt_001' } as const;
const FOLLOW = { kind: 'follow_up', id: 'patient_001' } as const;

beforeEach(() => {
  db = new FakeFirestore();
  logs = [];
  repository = new FirestoreContactRepository(
    db as never,
    {
      readNames: (ids) =>
        Promise.resolve(
          new Map(
            ids.includes('consultant_lin') ? [['consultant_lin', '林虛構']] : []
          )
        )
    },
    { emit: (entry) => logs.push(entry) }
  );
  put('patients/patient_001', patient());
});

describe('FirestoreContactRepository.list', () => {
  it('lists a clinic reschedule with the patient, the time they knew and who follows', async () => {
    put(
      'appointments/appt_001',
      appointment({ consultantId: 'consultant_lin', contact: open() })
    );
    const result = await repository.list(NOW);
    expect(result).toEqual({
      truncated: false,
      contacts: [
        {
          target: APPT,
          reason: 'rescheduled',
          revision: 1,
          appointmentId: 'appt_001',
          status: 'confirmed',
          bookingKind: 'initial',
          startsAt: SOON,
          previousStartsAt: SOON,
          serviceIds: ['service_001'],
          patient: { name: PATIENT_NAME, phone: PATIENT_PHONE },
          consultant: { consultantId: 'consultant_lin', displayName: '林虛構' },
          openedAt: '2026-12-19T00:00:00.000Z'
        }
      ]
    });
  });

  it('follows the transferred owner over the appointment consultant', async () => {
    put(
      'appointments/appt_001',
      appointment({
        consultantId: 'consultant_lin',
        contact: open({ ownerConsultantId: 'consultant_chen' })
      })
    );
    expect((await repository.list(NOW)).contacts[0]?.consultant).toEqual({
      consultantId: 'consultant_chen'
    });
  });

  it('drops an ended contact and a reason the status no longer fits', async () => {
    put(
      'appointments/ended',
      appointment({ status: 'completed', contact: open({ openUntil: NOW }) })
    );
    put(
      'appointments/moved_then_cancelled',
      appointment({ status: 'cancelled', contact: open() })
    );
    put(
      'appointments/cancelled',
      appointment({
        status: 'cancelled',
        contact: open({ reason: 'cancelled' })
      })
    );
    const rows = (await repository.list(NOW)).contacts;
    expect(rows.map((row) => [row.target.id, row.reason])).toEqual([
      ['cancelled', 'cancelled']
    ]);
  });

  it('lists unfinished appointments with no age limit, once each', async () => {
    put(
      'appointments/old_confirmed',
      appointment({ startsAt: '2026-01-02T02:00:00.000Z' })
    );
    put('appointments/future', appointment({ startsAt: FUTURE }));
    put(
      'appointments/arrived_yesterday',
      appointment({ status: 'arrived', startsAt: '2026-12-19T03:00:00.000Z' })
    );
    put(
      'appointments/arrived_today',
      appointment({ status: 'arrived', startsAt: '2026-12-20T01:00:00.000Z' })
    );
    put(
      'appointments/done',
      appointment({ status: 'completed', startsAt: '2026-01-02T02:00:00.000Z' })
    );
    // Past, unfinished and with a contact still open: one row, the contact's.
    put(
      'appointments/with_contact',
      appointment({ startsAt: '2026-12-19T02:00:00.000Z', contact: open() })
    );
    const rows = (await repository.list(NOW)).contacts;
    expect(
      rows.map((row) => [row.target.id, row.reason, row.revision]).sort()
    ).toEqual([
      ['arrived_yesterday', 'overdue', 0],
      ['old_confirmed', 'overdue', 0],
      ['with_contact', 'rescheduled', 1]
    ]);
  });

  describe('follow-up not booked', () => {
    const state = (patch: Data = {}): Data => ({
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001',
      ...patch
    });
    beforeEach(() => {
      put(
        'appointments/visit_001',
        appointment({
          status: 'completed',
          startsAt: '2026-12-10T02:00:00.000Z',
          followUpDueAt: '2026-12-31T02:00:00.000Z'
        })
      );
    });

    it('lists a person with an unbooked round, with the target time', async () => {
      put(
        'patient_follow_up_states/patient_001',
        state({ updatedAt: '2026-12-10T03:00:00.000Z' })
      );
      expect((await repository.list(NOW)).contacts).toEqual([
        {
          target: FOLLOW,
          reason: 'follow_up_unbooked',
          revision: 0,
          appointmentId: 'visit_001',
          openedAt: '2026-12-10T03:00:00.000Z',
          dueAt: '2026-12-31T02:00:00.000Z',
          serviceIds: ['service_001'],
          patient: { name: PATIENT_NAME, phone: PATIENT_PHONE }
        }
      ]);
    });

    it('does not list a booked follow-up, but lists a cancelled or no-show one', async () => {
      put(
        'patient_follow_up_states/patient_001',
        state({ activeFollowUpAppointmentId: 'fu_001' })
      );
      put(
        'appointments/fu_001',
        appointment({
          bookingKind: 'follow_up',
          status: 'confirmed',
          startsAt: FUTURE
        })
      );
      expect(
        (await repository.list(NOW)).contacts.filter(
          (row) => row.reason === 'follow_up_unbooked'
        )
      ).toEqual([]);
      for (const status of ['cancelled', 'no_show']) {
        put(
          'appointments/fu_001',
          appointment({ bookingKind: 'follow_up', status, startsAt: FUTURE })
        );
        expect(
          (await repository.list(NOW)).contacts.map((row) => row.reason)
        ).toContain('follow_up_unbooked');
      }
    });

    it('lists a patient from before the system whose follow-up fell through', async () => {
      const preLaunch = {
        required: true,
        origin: 'pre_launch',
        originAppointmentId: 'fu_001',
        updatedAt: '2026-12-10T03:00:00.000Z'
      };
      put('patient_follow_up_states/patient_001', {
        ...preLaunch,
        activeFollowUpAppointmentId: 'fu_001'
      });
      const booked = (status: string) =>
        put(
          'appointments/fu_001',
          appointment({ bookingKind: 'follow_up', status, startsAt: FUTURE })
        );
      booked('confirmed');
      expect((await repository.list(NOW)).contacts).toEqual([]);
      booked('no_show');
      put('patient_follow_up_states/patient_001', preLaunch);
      expect((await repository.list(NOW)).contacts).toMatchObject([
        {
          target: FOLLOW,
          reason: 'follow_up_unbooked',
          revision: 0,
          appointmentId: 'fu_001',
          patient: { name: PATIENT_NAME, phone: PATIENT_PHONE }
        }
      ]);
      // A result is taken for that round, and ends it.
      await outcome(FOLLOW, 0, 'reached', undefined, KEY, preLaunch.updatedAt);
      expect((await repository.list(NOW)).contacts).toEqual([]);
      // An entitlement with neither a source nor that record names nobody.
      put('patient_follow_up_states/patient_001', {
        ...preLaunch,
        originAppointmentId: 'a/b'
      });
      expect((await repository.list(NOW)).contacts).toEqual([]);
    });

    it('does not list a round that is not required', async () => {
      put('patient_follow_up_states/patient_001', state({ required: false }));
      expect((await repository.list(NOW)).contacts).toEqual([]);
    });

    it('skips the follow-up row while the same person has an open cancelled row', async () => {
      put('patient_follow_up_states/patient_001', state());
      put(
        'appointments/fu_cancelled',
        appointment({
          bookingKind: 'follow_up',
          status: 'cancelled',
          contact: open({ reason: 'cancelled' })
        })
      );
      expect(
        (await repository.list(NOW)).contacts.map((row) => row.reason)
      ).toEqual(['cancelled']);
    });

    it('applies a contact only to the round it was recorded for', async () => {
      const contact = {
        revision: 2,
        sourceAppointmentId: 'visit_001',
        sourceFollowUpId: 'visit_001',
        lastOutcome: 'no_answer',
        lastOutcomeAt: NOW
      };
      put('patient_follow_up_states/patient_001', state({ contact }));
      expect((await repository.list(NOW)).contacts[0]).toMatchObject({
        revision: 2,
        lastOutcome: 'no_answer'
      });
      put(
        'patient_follow_up_states/patient_001',
        state({ sourceAppointmentId: 'visit_002', contact })
      );
      put(
        'appointments/visit_002',
        appointment({
          status: 'completed',
          startsAt: '2026-12-15T02:00:00.000Z'
        })
      );
      const next = (await repository.list(NOW)).contacts[0];
      expect(next).toMatchObject({ revision: 0, appointmentId: 'visit_002' });
      expect(next).not.toHaveProperty('lastOutcome');
    });

    it('stops listing a finished contact, until a new round starts', async () => {
      const contact = {
        revision: 3,
        sourceAppointmentId: 'visit_001',
        sourceFollowUpId: 'visit_001',
        lastOutcome: 'do_not_contact',
        settledAt: NOW
      };
      put('patient_follow_up_states/patient_001', state({ contact }));
      expect((await repository.list(NOW)).contacts).toEqual([]);
      put(
        'patient_follow_up_states/patient_001',
        state({ sourceAppointmentId: 'visit_002', contact })
      );
      put(
        'appointments/visit_002',
        appointment({
          status: 'completed',
          startsAt: '2026-12-15T02:00:00.000Z'
        })
      );
      expect((await repository.list(NOW)).contacts[0]).toMatchObject({
        revision: 0,
        appointmentId: 'visit_002'
      });
    });
  });

  it('lists a person again when the visit they booked after the call fell through', async () => {
    const path = 'patient_follow_up_states/patient_001';
    const decidedAt = '2026-12-10T03:00:00.000Z';
    const cancelledAt = '2026-12-20T03:00:00.000Z';
    put('appointments/visit_001', appointment({ status: 'completed' }));
    put(path, {
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001',
      updatedAt: decidedAt
    });
    await outcome(FOLLOW, 0, 'reached', undefined, KEY, decidedAt);
    expect((await repository.list(NOW)).contacts).toEqual([]);
    // What booking a follow-up and cancelling it leave behind: the same round,
    // no active booking, and a later change time.
    put(path, { ...db.docs.get(path), updatedAt: cancelledAt });
    const [row] = (await repository.list(NOW)).contacts;
    expect(row).toMatchObject({
      reason: 'follow_up_unbooked',
      revision: 0,
      openedAt: cancelledAt,
      // The new round has no result of its own yet, but the patient was called
      // (OWNER-ANSWERS-2026-12-28): the row must not say that nobody did.
      lastOutcome: 'reached',
      lastOutcomeAt: NOW
    });
    // A page still showing the first round must not end the new one.
    await expect(
      outcome(FOLLOW, 0, 'reached', undefined, 'other_key_0002', decidedAt)
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      outcome(FOLLOW, 0, 'reached', undefined, 'other_key_0003')
    ).rejects.toBeInstanceOf(ConflictError);
    expect(
      await outcome(
        FOLLOW,
        0,
        'no_answer',
        undefined,
        'other_key_0004',
        cancelledAt
      )
    ).toMatchObject({ revision: 1, open: true });
  });

  it('does not list a round whose source visit belongs to someone else', async () => {
    put('patient_follow_up_states/patient_001', {
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001'
    });
    put(
      'appointments/visit_001',
      appointment({ status: 'completed', patientId: 'patient_002' })
    );
    expect((await repository.list(NOW)).contacts).toEqual([]);
  });

  it('shows who took the customer over on an overdue row too', async () => {
    put(
      'appointments/appt_001',
      appointment({
        startsAt: '2026-12-19T02:00:00.000Z',
        consultantId: 'consultant_lin',
        contact: open({ openUntil: NOW, ownerConsultantId: 'consultant_chen' })
      })
    );
    expect((await repository.list(NOW)).contacts).toMatchObject([
      { reason: 'overdue', consultant: { consultantId: 'consultant_chen' } }
    ]);
  });

  it('puts the longest waiting first', async () => {
    put(
      'appointments/newer',
      appointment({ contact: open({ openedAt: '2026-12-19T09:00:00.000Z' }) })
    );
    put(
      'appointments/oldest',
      appointment({ startsAt: '2026-12-01T02:00:00.000Z' })
    );
    put(
      'appointments/older',
      appointment({ contact: open({ openedAt: '2026-12-18T09:00:00.000Z' }) })
    );
    expect(
      (await repository.list(NOW)).contacts.map((row) => row.target.id)
    ).toEqual(['oldest', 'older', 'newer']);
  });

  it('leaves out archived people', async () => {
    put('patients/archived', patient({ archivedAt: NOW }));
    put(
      'appointments/a1',
      appointment({ patientId: 'archived', contact: open() })
    );
    put(
      'appointments/a2',
      appointment({ patientArchived: true, contact: open() })
    );
    put(
      'appointments/a3',
      appointment({
        patientId: 'archived',
        startsAt: '2026-01-02T02:00:00.000Z'
      })
    );
    put('patient_follow_up_states/archived', {
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001'
    });
    put(
      'appointments/visit_001',
      appointment({ status: 'completed', patientId: 'archived' })
    );
    expect((await repository.list(NOW)).contacts).toEqual([]);
  });

  it('skips a broken document, warns without personal data and still answers', async () => {
    put('appointments/good', appointment({ contact: open() }));
    put(
      'appointments/bad_contact',
      appointment({
        contact: { revision: 'one', openUntil: FUTURE, phone: PATIENT_PHONE }
      })
    );
    for (const [id, patientId] of [
      ['bad_row', ''],
      ['bad_path', 'a/b'],
      ['bad:id', 'patient_001']
    ] as const)
      put(`appointments/${id}`, {
        patientId,
        status: 'confirmed',
        startsAt: SOON,
        contact: open()
      });
    put('patient_follow_up_states/patient_001', {
      required: true,
      sourceAppointmentId: 'a/b'
    });
    const result = await repository.list(NOW);
    expect(result.contacts.map((row) => row.target.id)).toEqual(['good']);
    expect(logs.length).toBeGreaterThanOrEqual(5);
    expect(
      logs.every((entry) => entry.errorCode === 'CONTACT_RECORD_UNREADABLE')
    ).toBe(true);
    const text = JSON.stringify(logs);
    for (const secret of [
      PATIENT_PHONE,
      PATIENT_NAME,
      'bad_contact',
      'patient_001'
    ])
      expect(text).not.toContain(secret);
  });

  it('lists an overdue visit however many bookings lie ahead', async () => {
    for (let index = 0; index < 1200; index += 1)
      put(`appointments/a${String(index).padStart(4, '0')}`, appointment());
    put(
      'appointments/z_overdue',
      appointment({ startsAt: '2026-11-20T04:00:00.000Z' })
    );
    const result = await repository.list(NOW);
    expect(result.contacts.map((row) => row.target.id)).toEqual(['z_overdue']);
    expect(result.truncated).toBe(false);
  });

  it('answers with at most 600 rows and says when there are more', async () => {
    for (let index = 0; index < 601; index += 1)
      put(
        `appointments/a${String(index).padStart(3, '0')}`,
        appointment({ contact: open() })
      );
    const result = await repository.list(NOW);
    expect(result.truncated).toBe(true);
    expect(result.contacts).toHaveLength(600);
    db.docs.delete('appointments/a600');
    expect((await repository.list(NOW)).truncated).toBe(false);
  });

  it('keeps the people to call when old overdue visits fill the cap', async () => {
    for (let index = 0; index < 600; index += 1)
      put(
        `appointments/a${String(index).padStart(3, '0')}`,
        appointment({ startsAt: '2026-01-02T02:00:00.000Z' })
      );
    put(
      'appointments/z_cancelled',
      appointment({
        status: 'cancelled',
        contact: open({ reason: 'cancelled' })
      })
    );
    const result = await repository.list(NOW);
    expect(result.truncated).toBe(true);
    expect(result.contacts).toHaveLength(600);
    expect(result.contacts.map((row) => row.target.id)).toContain(
      'z_cancelled'
    );
  });

  it('says so when one source holds more than the 1000 it reads', async () => {
    // Ended by status, so none is a row: only the read cap can truncate.
    for (let index = 0; index < 1001; index += 1)
      put(
        `appointments/a${String(index).padStart(4, '0')}`,
        appointment({ status: 'completed', contact: open() })
      );
    expect(await repository.list(NOW)).toEqual({
      contacts: [],
      truncated: true
    });
    db.docs.delete('appointments/a1000');
    expect((await repository.list(NOW)).truncated).toBe(false);
  });
});

describe('FirestoreContactRepository.recordOutcome', () => {
  it('records a result with its audit event and replay record in one write', async () => {
    put('appointments/appt_001', appointment({ contact: open() }));
    const result = await outcome(APPT, 1, 'call_later', '2026-12-23');
    expect(result).toEqual({ target: APPT, revision: 2, open: true });
    expect(db.docs.get('appointments/appt_001')?.['contact']).toEqual({
      ...open(),
      revision: 2,
      lastOutcome: 'call_later',
      lastOutcomeAt: NOW,
      nextCallOn: '2026-12-23'
    });
    const [event] = db.in('audit_events');
    expect(AuditEventV2Schema.parse(event)).toMatchObject({
      action: 'contact_outcome_recorded',
      resourceType: 'appointment',
      resourceId: 'appt_001',
      before: {
        revision: 1,
        lastOutcome: null,
        open: true,
        ownerConsultantId: null
      },
      after: {
        revision: 2,
        lastOutcome: 'call_later',
        open: true,
        ownerConsultantId: null
      }
    });
    expect(JSON.stringify(event)).not.toContain(PATIENT_PHONE);
    expect(db.in('idempotency_keys')).toHaveLength(1);
    expect(db.in('outbox_jobs')).toHaveLength(0);
  });

  it('ends the contact on reached and answers a replay without writing again', async () => {
    put('appointments/appt_001', appointment({ contact: open() }));
    expect(await outcome(APPT, 1, 'reached')).toEqual({
      target: APPT,
      revision: 2,
      open: false
    });
    expect(
      db.docs.get('appointments/appt_001')?.['contact']
    ).not.toHaveProperty('openUntil');
    expect(await outcome(APPT, 1, 'reached')).toEqual({
      target: APPT,
      revision: 2,
      open: false
    });
    expect(db.in('audit_events')).toHaveLength(1);
    await expect(outcome(APPT, 1, 'no_answer')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
  });

  it('refuses a stale revision, an ended contact and a bad date, writing nothing', async () => {
    put('appointments/appt_001', appointment({ contact: open() }));
    await expect(
      outcome(APPT, 0, 'reached', undefined, 'other_key_0001')
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      outcome(APPT, 1, 'call_later', undefined, 'other_key_0002')
    ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    await expect(
      outcome(APPT, 1, 'call_later', '2026-12-19', 'other_key_0003')
    ).rejects.toMatchObject({ code: 'INVALID_VALUE' });
    put(
      'appointments/appt_002',
      appointment({ contact: open({ openUntil: NOW }) })
    );
    await expect(
      outcome(
        { kind: 'appointment', id: 'appt_002' },
        1,
        'reached',
        undefined,
        'other_key_0004'
      )
    ).rejects.toBeInstanceOf(ConflictError);
    put('appointments/appt_003', appointment());
    await expect(
      outcome(
        { kind: 'appointment', id: 'appt_003' },
        0,
        'reached',
        undefined,
        'other_key_0005'
      )
    ).rejects.toBeInstanceOf(ConflictError);
    expect(db.in('audit_events')).toHaveLength(0);
    expect(db.in('idempotency_keys')).toHaveLength(0);
  });

  it('answers 404 for a missing appointment and refuses an archived patient', async () => {
    await expect(
      outcome({ kind: 'appointment', id: 'missing' }, 0, 'reached')
    ).rejects.toMatchObject({ code: 'APPOINTMENT_NOT_FOUND' });
    put('patients/archived', patient({ archivedAt: NOW }));
    put(
      'appointments/appt_001',
      appointment({ patientId: 'archived', contact: open() })
    );
    await expect(outcome(APPT, 1, 'reached')).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(db.in('audit_events')).toHaveLength(0);
  });

  it('refuses a booking marked archived although its patient is not', async () => {
    put(
      'appointments/appt_001',
      appointment({ patientArchived: true, contact: open() })
    );
    await expect(outcome(APPT, 1, 'reached')).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(db.in('audit_events')).toHaveLength(0);
  });

  it('refuses a follow-up of an archived or missing patient', async () => {
    for (const id of ['archived', 'missing']) {
      put(`patient_follow_up_states/${id}`, {
        required: true,
        sourceAppointmentId: `visit_${id}`,
        sourceFollowUpId: `visit_${id}`
      });
      put(
        `appointments/visit_${id}`,
        appointment({ status: 'completed', patientId: id })
      );
    }
    put('patients/archived', patient({ archivedAt: NOW }));
    for (const id of ['archived', 'missing'])
      await expect(
        outcome({ kind: 'follow_up', id }, 0, 'reached')
      ).rejects.toBeDefined();
    expect(db.in('audit_events')).toHaveLength(0);
    expect(db.in('idempotency_keys')).toHaveLength(0);
  });

  it('still answers a replay after the target has left the list', async () => {
    const path = 'patient_follow_up_states/patient_001';
    put('appointments/visit_001', appointment({ status: 'completed' }));
    put(path, {
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001'
    });
    await outcome(FOLLOW, 0, 'reached');
    put(path, { ...db.docs.get(path), required: false });
    expect(await outcome(FOLLOW, 0, 'reached')).toEqual({
      target: FOLLOW,
      revision: 1,
      open: false
    });
    expect(db.in('audit_events')).toHaveLength(1);
  });

  it('starts the record of an unbooked follow-up at revision 0, bound to the round', async () => {
    const openedAt = '2026-12-10T03:00:00.000Z';
    put('patient_follow_up_states/patient_001', {
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001',
      updatedAt: openedAt
    });
    put('appointments/visit_001', appointment({ status: 'completed' }));
    expect(
      await outcome(FOLLOW, 0, 'no_answer', undefined, KEY, openedAt)
    ).toEqual({
      target: FOLLOW,
      revision: 1,
      open: true
    });
    expect(
      db.docs.get('patient_follow_up_states/patient_001')?.['contact']
    ).toEqual({
      revision: 1,
      openedAt,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001',
      lastOutcome: 'no_answer',
      lastOutcomeAt: NOW
    });
    expect(db.in('audit_events')[0]).toMatchObject({ resourceId: 'visit_001' });
    await expect(
      outcome(FOLLOW, 0, 'reached', undefined, 'other_key_0002', openedAt)
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('refuses a follow-up that is no longer unbooked', async () => {
    put('patient_follow_up_states/patient_001', {
      required: true,
      sourceAppointmentId: 'visit_001',
      sourceFollowUpId: 'visit_001',
      activeFollowUpAppointmentId: 'fu_001'
    });
    put('appointments/visit_001', appointment({ status: 'completed' }));
    put(
      'appointments/fu_001',
      appointment({ bookingKind: 'follow_up', startsAt: FUTURE })
    );
    await expect(outcome(FOLLOW, 0, 'reached')).rejects.toBeInstanceOf(
      ConflictError
    );
  });
});

describe('FirestoreContactRepository.assignOwner', () => {
  const roster = (active: boolean): Data => ({
    schemaVersion: 1,
    displayName: '林虛構',
    active,
    createdAt: NOW,
    updatedAt: NOW
  });

  it('hands the contact to an active consultant and clears it again', async () => {
    put('appointments/appt_001', appointment({ contact: open() }));
    put('consultants/consultant_lin', roster(true));
    expect(await owner(APPT, 1, 'consultant_lin')).toEqual({
      target: APPT,
      revision: 2,
      open: true
    });
    expect(db.docs.get('appointments/appt_001')?.['contact']).toMatchObject({
      ownerConsultantId: 'consultant_lin'
    });
    expect(AuditEventV2Schema.parse(db.in('audit_events')[0])).toMatchObject({
      action: 'contact_owner_changed',
      after: { revision: 2, ownerConsultantId: 'consultant_lin' }
    });
    await owner(APPT, 2, null, 'other_key_0002');
    expect(
      db.docs.get('appointments/appt_001')?.['contact']
    ).not.toHaveProperty('ownerConsultantId');
  });

  // The list shows an overdue visit without a contact to follow: the visit has
  // to be dealt with first, so there is no owner to change.
  it('refuses to change the owner of an overdue visit and writes nothing', async () => {
    put('consultants/consultant_lin', roster(true));
    for (const contact of [
      undefined,
      open({ openUntil: NOW, ownerConsultantId: 'consultant_chen' })
    ]) {
      put(
        'appointments/appt_001',
        appointment({
          startsAt: '2026-12-19T02:00:00.000Z',
          ...(contact === undefined ? {} : { contact })
        })
      );
      const [row] = (await repository.list(NOW)).contacts;
      expect(row).toMatchObject({ reason: 'overdue', revision: 0 });
      await expect(owner(APPT, 0, 'consultant_lin')).rejects.toBeInstanceOf(
        ConflictError
      );
      expect(db.docs.get('appointments/appt_001')?.['contact']).toEqual(
        contact
      );
    }
    expect(db.in('audit_events')).toHaveLength(0);
  });

  it('refuses an inactive or unknown consultant and a stale revision', async () => {
    put('appointments/appt_001', appointment({ contact: open() }));
    put('consultants/consultant_lin', roster(false));
    await expect(owner(APPT, 1, 'consultant_lin')).rejects.toBeInstanceOf(
      ConflictError
    );
    await expect(owner(APPT, 1, 'consultant_none')).rejects.toBeInstanceOf(
      ConflictError
    );
    put('consultants/consultant_lin', roster(true));
    await expect(owner(APPT, 0, 'consultant_lin')).rejects.toBeInstanceOf(
      ConflictError
    );
    expect(db.in('audit_events')).toHaveLength(0);
  });
});
