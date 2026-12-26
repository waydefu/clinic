import { FieldValue } from 'firebase-admin/firestore';
import { AuditEventV2Schema } from '@beauessence/contracts';
import type { StructuredLog } from '@beauessence/domain';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  assignConsultantIdempotency,
  createAppointmentIdempotency,
  createConsultantIdempotency,
  nhiCardAppointmentIdempotency,
  updateConsultantIdempotency
} from '../idempotency/appointment-idempotency.js';
import { FirestoreBookingRepository } from './booking.repository.js';
import { FirestoreConsultantRepository } from './consultant.repository.js';

// The transaction rules against a small in-process store. Contention and real
// rollback are proven against the Emulator in tests/firestore/consultants.test.ts.
type Data = Record<string, unknown>;
const NOW = '2029-12-20T09:00:00.000Z';
const ACTOR = 'actor_front_desk_001';
const APPOINTMENT = 'appointment_001';
const SLOT = 'slot_20300102_1200';
const STARTS_AT = '2030-01-02T04:00:00.000Z';
const LIN = 'consultant_lin';
const CHEN = 'consultant_chen';

class FakeFirestore {
  public readonly docs = new Map<string, Data>();

  public collection(name: string) {
    const ref = (id: string) => ({ path: `${name}/${id}`, id });
    const rows = (limit: number) => ({
      query: name,
      limit,
      get: () => Promise.resolve(this.read({ query: name, limit }))
    });
    const where = (field: string, _op: '==', value: unknown) => ({
      query: name,
      where: [field, value] as const
    });
    return { doc: ref, limit: rows, where };
  }

  public read(target: {
    path?: string;
    query?: string;
    limit?: number;
    where?: readonly [field: string, value: unknown];
  }) {
    if (target.query !== undefined) {
      const docs = [...this.docs.keys()]
        .filter((path) => path.startsWith(`${target.query}/`))
        .filter(
          (path) =>
            target.where === undefined ||
            this.docs.get(path)?.[target.where[0]] === target.where[1]
        )
        .sort()
        .slice(0, target.limit)
        .map((path) => this.snapshot(path));
      return { docs, size: docs.length };
    }
    return this.snapshot(target.path!);
  }

  public getAll(...refs: Array<{ path: string }>) {
    return Promise.resolve(refs.map((ref) => this.snapshot(ref.path)));
  }

  private snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      id: path.split('/')[1]!,
      ref: { path },
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : { ...data })
    };
  }

  public async runTransaction<T>(work: (tx: unknown) => Promise<T>) {
    const writes: Array<() => void> = [];
    const result = await work({
      get: (target: object) => {
        if (writes.length > 0) throw new Error('read after write');
        return Promise.resolve(this.read(target));
      },
      create: (ref: { path: string }, data: Data) => {
        if (this.docs.has(ref.path)) throw new Error('already exists');
        writes.push(() => this.docs.set(ref.path, data));
      },
      set: (ref: { path: string }, data: Data) =>
        writes.push(() => this.docs.set(ref.path, data)),
      update: (ref: { path: string }, data: Data) =>
        writes.push(() => {
          const next = { ...this.docs.get(ref.path), ...data };
          for (const [key, value] of Object.entries(next))
            if (value instanceof FieldValue) delete next[key];
          this.docs.set(ref.path, next);
        })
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
let roster: FirestoreConsultantRepository;
let bookings: FirestoreBookingRepository;

const person = (displayName: string, active = true): Data => ({
  schemaVersion: 1,
  displayName,
  active,
  createdAt: NOW,
  updatedAt: NOW
});

const audit = (actorId = ACTOR) => ({
  actorId,
  actorRole: 'front_desk',
  correlationId: 'corr_001',
  source: 'api' as const,
  reasonCode: null,
  policyVersion: null
});

const assign = (consultantId: string | null, key = 'assign_request_0001') =>
  bookings.assignConsultant({
    appointmentId: APPOINTMENT,
    consultantId,
    audit: audit(),
    requestedAt: NOW,
    idempotency: assignConsultantIdempotency({
      key,
      actorId: ACTOR,
      appointmentId: APPOINTMENT,
      consultantId
    })
  });

beforeEach(() => {
  db = new FakeFirestore();
  logs = [];
  roster = new FirestoreConsultantRepository(db as never, {
    emit: (entry) => logs.push(entry)
  });
  bookings = new FirestoreBookingRepository(db as never);
  db.docs.set(`consultants/${LIN}`, person('林虛構'));
  db.docs.set(`consultants/${CHEN}`, person('陳範例'));
  db.docs.set(`appointments/${APPOINTMENT}`, {
    slotId: SLOT,
    startsAt: STARTS_AT,
    patientId: 'patient_001',
    bookingKind: 'initial',
    status: 'confirmed'
  });
});

describe('assign a consultant to an appointment', () => {
  it('stores the id only, with one audit event and no calendar work', async () => {
    await expect(assign(LIN)).resolves.toEqual({
      appointmentId: APPOINTMENT,
      replayed: false,
      consultantId: LIN
    });
    expect(db.docs.get(`appointments/${APPOINTMENT}`)).toMatchObject({
      consultantId: LIN,
      status: 'confirmed',
      updatedAt: NOW
    });
    expect(
      JSON.stringify(db.docs.get(`appointments/${APPOINTMENT}`))
    ).not.toContain('林虛構');
    const [event] = db
      .in('audit_events')
      .map((e) => AuditEventV2Schema.parse(e));
    expect(event).toMatchObject({
      action: 'appointment_consultant_assigned',
      before: { consultantId: null },
      after: { consultantId: LIN }
    });
    expect(db.in('audit_events')).toHaveLength(1);
    expect(db.in('outbox_jobs')).toEqual([]);
    expect(db.in('bd_usage_events')).toEqual([]);
  });

  it('reassigns, then clears back to no field', async () => {
    await assign(LIN, 'assign_request_0001');
    await assign(CHEN, 'assign_request_0002');
    await assign(null, 'assign_request_0003');
    expect(db.docs.get(`appointments/${APPOINTMENT}`)).not.toHaveProperty(
      'consultantId'
    );
    expect(
      db
        .in('audit_events')
        .map((event) => [
          (event['before'] as Data)['consultantId'],
          (event['after'] as Data)['consultantId']
        ])
    ).toEqual([
      [null, LIN],
      [LIN, CHEN],
      [CHEN, null]
    ]);
  });

  it('replays the same request and refuses the key for another consultant', async () => {
    await assign(LIN);
    // The replay answers even if the consultant was made inactive meanwhile.
    db.docs.set(`consultants/${LIN}`, person('林虛構', false));
    const before = new Map(db.docs);
    await expect(assign(LIN)).resolves.toEqual({
      appointmentId: APPOINTMENT,
      replayed: true,
      consultantId: LIN
    });
    await expect(assign(CHEN)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED'
    });
    expect(db.docs).toEqual(before);
  });

  it('still assigns, changes and clears after arrival, until the visit is completed', async () => {
    const path = `appointments/${APPOINTMENT}`;
    db.docs.set(path, { ...db.docs.get(path), status: 'arrived' });
    for (const [id, key] of [
      [LIN, 'assign_arrived_0001'],
      [CHEN, 'assign_arrived_0002']
    ] as const) {
      await expect(assign(id, key)).resolves.toMatchObject({
        consultantId: id
      });
      expect(db.docs.get(path)).toMatchObject({
        status: 'arrived',
        consultantId: id
      });
    }
    await expect(assign(null, 'assign_arrived_0003')).resolves.toMatchObject({
      consultantId: null
    });
    expect(db.docs.get(path)).not.toHaveProperty('consultantId');
  });

  it.each(['completed', 'cancellation_requested', 'cancelled', 'no_show'])(
    'refuses assigning and clearing once the visit is %s',
    async (status) => {
      db.docs.set(`appointments/${APPOINTMENT}`, {
        ...db.docs.get(`appointments/${APPOINTMENT}`),
        status
      });
      const before = new Map(db.docs);
      for (const id of [LIN, null])
        await expect(assign(id)).rejects.toMatchObject({
          code: 'TRANSITION_NOT_ALLOWED'
        });
      expect(db.docs).toEqual(before);
    }
  );

  it('refuses an inactive, missing or unreadable consultant', async () => {
    db.docs.set(`consultants/${LIN}`, person('林虛構', false));
    db.docs.set(`consultants/${CHEN}`, { ...person(''), active: true });
    const before = new Map(db.docs);
    for (const id of [LIN, CHEN, 'consultant_missing'])
      await expect(assign(id)).rejects.toMatchObject({
        apiCode: 'CONFLICT',
        reason: 'CONSULTANT_UNAVAILABLE'
      });
    expect(db.docs).toEqual(before);
  });

  it('reports a missing appointment as not found', async () => {
    db.docs.delete(`appointments/${APPOINTMENT}`);
    await expect(assign(LIN)).rejects.toMatchObject({
      code: 'APPOINTMENT_NOT_FOUND'
    });
  });
});

describe('create a booking with a consultant', () => {
  const NEW = 'appointment_new_001';
  const reserve = (consultantId?: string) =>
    bookings.reserve(
      {
        appointmentId: NEW,
        slotId: SLOT,
        patientId: 'patient_001',
        bookingKind: 'initial',
        itemId: 'service_snoring',
        audit: audit(),
        requestedAt: NOW,
        idempotency: createAppointmentIdempotency({
          key: 'booking_request_0001',
          actorId: ACTOR,
          patientId: 'patient_001',
          slotId: SLOT,
          bookingKind: 'initial',
          itemId: 'service_snoring',
          ...(consultantId === undefined ? {} : { consultantId })
        })
      },
      undefined,
      consultantId === undefined ? {} : { consultantId }
    );

  beforeEach(() => {
    // The phone has no other appointment ahead (OR-22).
    db.docs.delete(`appointments/${APPOINTMENT}`);
    db.docs.set('patients/patient_001', {
      patientId: 'patient_001',
      phoneDigits: '0900000801'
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

  it('writes the booking and its assignment together, off outbox and usage', async () => {
    await reserve(LIN);
    expect(db.docs.get(`appointments/${NEW}`)).toMatchObject({
      consultantId: LIN
    });
    expect(
      db
        .in('audit_events')
        .map((event) => AuditEventV2Schema.parse(event).action)
        .sort()
    ).toEqual(['appointment_confirmed', 'appointment_consultant_assigned']);
    expect(db.in('outbox_jobs')).toHaveLength(1);
    expect(db.in('bd_usage_events')).toHaveLength(1);
    expect(
      JSON.stringify([db.in('outbox_jobs'), db.in('bd_usage_events')])
    ).not.toMatch(/consultant|林虛構/);
  });

  it('books nothing when the consultant is inactive', async () => {
    db.docs.set(`consultants/${LIN}`, person('林虛構', false));
    const before = new Map(db.docs);
    await expect(reserve(LIN)).rejects.toMatchObject({
      reason: 'CONSULTANT_UNAVAILABLE'
    });
    expect(db.docs).toEqual(before);
  });

  it('refuses the same key with another consultant', async () => {
    await reserve(LIN);
    await expect(reserve(LIN)).resolves.toMatchObject({ replayed: true });
    for (const other of [CHEN, undefined])
      await expect(reserve(other)).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED'
      });
  });
});

describe('consultant roster', () => {
  const create = (displayName: string, key: string, consultantId: string) =>
    roster.create({
      consultantId,
      displayName,
      requestedAt: NOW,
      audit: audit(),
      idempotency: createConsultantIdempotency({
        key,
        actorId: ACTOR,
        displayName
      })
    });
  const update = (
    consultantId: string,
    changes: { displayName?: string; active?: boolean },
    key: string
  ) =>
    roster.update({
      consultantId,
      changes,
      requestedAt: NOW,
      audit: audit(),
      idempotency: updateConsultantIdempotency({
        key,
        actorId: ACTOR,
        consultantId,
        ...changes
      })
    });

  it('creates once per key and keeps the name out of audit and idempotency', async () => {
    const created = {
      consultantId: 'consultant_new',
      displayName: '黃測試',
      active: true
    };
    await expect(
      create('黃測試', 'create_request_0001', 'consultant_new')
    ).resolves.toEqual(created);
    await expect(
      create('黃測試', 'create_request_0001', 'consultant_retry')
    ).resolves.toEqual(created);
    await expect(
      create('黃另一', 'create_request_0001', 'consultant_other')
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(db.in('consultants')).toHaveLength(3);
    expect(db.in('audit_events')).toHaveLength(1);
    AuditEventV2Schema.parse(db.in('audit_events')[0]);
    expect(
      JSON.stringify([db.in('audit_events'), db.in('idempotency_keys')])
    ).not.toContain('黃測試');
  });

  it('stops at 100 entries', async () => {
    for (let i = 0; i < 97; i += 1)
      db.docs.set(`consultants/consultant_${i}`, person(`虛構${i}`));
    await create('第一百', 'create_request_0100', 'consultant_last');
    await expect(
      create('第一百零一', 'create_request_0101', 'consultant_over')
    ).rejects.toMatchObject({ reason: 'CONSULTANT_LIST_FULL' });
    expect(db.in('consultants')).toHaveLength(100);
  });

  it('renames and deactivates, and replays the same answer', async () => {
    const renamed = { consultantId: LIN, displayName: '林改名', active: true };
    await expect(
      update(LIN, { displayName: '林改名' }, 'update_request_0001')
    ).resolves.toEqual(renamed);
    await expect(
      update(LIN, { active: false }, 'update_request_0002')
    ).resolves.toEqual({ ...renamed, active: false });
    await expect(
      update(LIN, { active: false }, 'update_request_0002')
    ).resolves.toEqual({ ...renamed, active: false });
    await expect(
      update(LIN, { active: true }, 'update_request_0002')
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(
      db.in('audit_events').map((event) => {
        const parsed = AuditEventV2Schema.parse(event);
        return [parsed.action, parsed.before, parsed.after];
      })
    ).toEqual([
      ['consultant_updated', { active: true }, { active: true }],
      ['consultant_updated', { active: true }, { active: false }]
    ]);
  });

  it('answers undefined for an unknown consultant and writes nothing', async () => {
    const before = new Map(db.docs);
    await expect(
      update('consultant_missing', { active: false }, 'update_request_0001')
    ).resolves.toBeUndefined();
    expect(db.docs).toEqual(before);
  });

  it('lists inactive entries, skips an unreadable one and warns without its content', async () => {
    db.docs.set(`consultants/${CHEN}`, person('陳範例', false));
    db.docs.set('consultants/consultant_broken', {
      ...person('壞掉的名字'),
      active: 'yes'
    });
    await expect(roster.list()).resolves.toEqual([
      { consultantId: CHEN, displayName: '陳範例', active: false },
      { consultantId: LIN, displayName: '林虛構', active: true }
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      operation: 'consultant_read',
      errorCode: 'CONSULTANT_RECORD_UNREADABLE'
    });
    expect(JSON.stringify(logs)).not.toMatch(/壞掉|consultant_broken/);
  });

  it('names assigned consultants whether or not they are active', async () => {
    db.docs.set(`consultants/${LIN}`, person('林虛構', false));
    expect([
      ...(await roster.readNames([LIN, LIN, 'consultant_missing']))
    ]).toEqual([[LIN, '林虛構']]);
    expect((await roster.readNames([])).size).toBe(0);
  });

  it('warns without an id or name when an assigned consultant has no roster entry', async () => {
    expect([...(await roster.readNames(['consultant_missing']))]).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      operation: 'consultant_read',
      errorCode: 'CONSULTANT_RECORD_MISSING'
    });
    expect(JSON.stringify(logs)).not.toMatch(/consultant_missing/);
  });
});

describe('record or clear the missing NHI card after the visit', () => {
  const path = `appointments/${APPOINTMENT}`;
  const set = (nhiCardMissing: boolean, key = 'nhi_card_request_0001') =>
    bookings.setNhiCardMissing({
      appointmentId: APPOINTMENT,
      nhiCardMissing,
      audit: audit(),
      requestedAt: NOW,
      idempotency: nhiCardAppointmentIdempotency({
        key,
        actorId: ACTOR,
        appointmentId: APPOINTMENT,
        nhiCardMissing
      })
    });
  const actions = () =>
    db.in('audit_events').map((e) => AuditEventV2Schema.parse(e).action);

  beforeEach(() => {
    db.docs.set(path, {
      ...db.docs.get(path),
      status: 'completed',
      completedAt: STARTS_AT
    });
  });

  it('records it without moving the visit or queueing calendar work', async () => {
    await expect(set(true)).resolves.toEqual({
      appointmentId: APPOINTMENT,
      replayed: false,
      nhiCardMissing: true
    });
    expect(db.docs.get(path)).toMatchObject({
      nhiCardMissing: true,
      status: 'completed',
      completedAt: STARTS_AT,
      slotId: SLOT,
      updatedAt: NOW
    });
    expect(actions()).toEqual(['appointment_nhi_card_missing_recorded']);
    expect(db.in('audit_events')[0]).toMatchObject({
      before: { status: 'completed', slotId: SLOT },
      after: { status: 'completed', slotId: SLOT }
    });
    expect(db.in('outbox_jobs')).toEqual([]);
    expect(db.in('bd_usage_events')).toEqual([]);
  });

  it('clears by removing the field, never by writing false', async () => {
    await set(true, 'nhi_card_request_0001');
    await set(false, 'nhi_card_request_0002');
    expect(db.docs.get(path)).not.toHaveProperty('nhiCardMissing');
    expect(actions().sort()).toEqual([
      'appointment_nhi_card_missing_cleared',
      'appointment_nhi_card_missing_recorded'
    ]);
    expect(db.in('outbox_jobs')).toEqual([]);
  });

  it.each([true, false])(
    'writes no appointment and no audit when it already is %s',
    async (value) => {
      if (value)
        db.docs.set(path, { ...db.docs.get(path), nhiCardMissing: true });
      const before = db.docs.get(path);
      await expect(set(value)).resolves.toMatchObject({
        replayed: false,
        nhiCardMissing: value
      });
      expect(db.docs.get(path)).toBe(before);
      expect(db.in('audit_events')).toEqual([]);
      expect(db.in('idempotency_keys')).toHaveLength(1);
    }
  );

  it.each(['confirmed', 'arrived', 'cancelled', 'no_show'])(
    'refuses a %s appointment and writes nothing',
    async (status) => {
      db.docs.set(path, { ...db.docs.get(path), status });
      await expect(set(true)).rejects.toMatchObject({
        code: 'TRANSITION_NOT_ALLOWED'
      });
      expect(db.in('audit_events')).toEqual([]);
      expect(db.in('idempotency_keys')).toEqual([]);
    }
  );

  it('reports a missing appointment', async () => {
    db.docs.delete(path);
    await expect(set(true)).rejects.toMatchObject({
      code: 'APPOINTMENT_NOT_FOUND'
    });
  });

  it('replays the same key once, and refuses it with another value', async () => {
    await set(true);
    await expect(set(true)).resolves.toMatchObject({ replayed: true });
    expect(actions()).toHaveLength(1);
    await expect(set(false)).rejects.toThrow();
    expect(db.docs.get(path)).toMatchObject({ nhiCardMissing: true });
  });
});
