import { CalendarDeliveryFailuresResponseSchema } from '@beauessence/contracts';
import { beforeEach, describe, expect, it } from 'vitest';

import { FirestoreCalendarDeliveryRepository } from './calendar-delivery.repository.js';

// The selection rules against a small in-process store. The query operators and
// the composite index (outbox_jobs: idempotencyKey, status, createdAt) are
// proven against the Emulator in tests/firestore/calendar-delivery-failures.test.ts.
type Data = Record<string, unknown>;

class FakeFirestore {
  public readonly docs = new Map<string, Data>();
  /** Documents handed back by any query or getAll: the Firestore read count. */
  public reads = 0;

  public collection(name: string) {
    const make = (
      filters: ReadonlyArray<readonly [string, string, unknown]>,
      max: number
    ) => ({
      where: (path: string, op: string, value: unknown) =>
        make([...filters, [path, op, value]], max),
      limit: (next: number) => make(filters, next),
      get: () => {
        const docs = [...this.docs.keys()]
          .filter((path) => path.startsWith(`${name}/`))
          .sort()
          .filter((path) =>
            filters.every(([key, op, expected]) => {
              const actual = this.docs.get(path)![key];
              if (op === '==') return actual === expected;
              if (op === '>')
                return (
                  typeof actual === 'string' && actual > (expected as string)
                );
              throw new Error(`operator ${op}`);
            })
          )
          .slice(0, max)
          .map((path) => this.snapshot(path));
        this.reads += docs.length;
        return Promise.resolve({
          docs,
          size: docs.length,
          empty: docs.length === 0
        });
      }
    });
    return {
      ...make([], Number.POSITIVE_INFINITY),
      doc: (id: string) => ({ path: `${name}/${id}`, id })
    };
  }

  public getAll(...args: Array<{ path: string; id: string } | object>) {
    const refs = args.filter(
      (item): item is { path: string; id: string } => 'path' in item
    );
    this.reads += refs.length;
    return Promise.resolve(refs.map((ref) => this.snapshot(ref.path)));
  }

  private snapshot(path: string) {
    const data = this.docs.get(path);
    return {
      id: path.split('/')[1]!,
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : structuredClone(data)),
      get: (key: string) => data?.[key]
    };
  }
}

const KEY = 'calendar_event_key';
const AT = (minute: number) =>
  `2026-12-20T02:${String(minute).padStart(2, '0')}:00.000Z`;

describe('calendar delivery failures (OWNER-ANSWERS-2026-12-17)', () => {
  let db: FakeFirestore;
  let repository: FirestoreCalendarDeliveryRepository;

  function appointment(id: string, startsAt: string, patientId = 'patient_a') {
    db.docs.set(`appointments/${id}`, { startsAt, patientId });
  }
  function patient(id: string, data: Data) {
    db.docs.set(`patients/${id}`, data);
  }
  function job(id: string, appointmentId: string, data: Data) {
    db.docs.set(`outbox_jobs/${id}`, {
      type: 'calendar_projection_requested',
      appointmentId,
      idempotencyKey: `${KEY}_${appointmentId}`,
      appointmentStatus: 'confirmed',
      status: 'dead_letter',
      attempts: 6,
      createdAt: AT(1),
      settledAt: AT(30),
      lastError: 'Google said no: secret detail',
      ...data
    });
  }

  beforeEach(() => {
    db = new FakeFirestore();
    repository = new FirestoreCalendarDeliveryRepository(db as never);
    patient('patient_a', { name: '合成患者甲' });
    appointment('appt_a', '2026-12-22T02:00:00.000Z');
  });

  it('lists a pending job only when it needs a person', async () => {
    appointment('appt_b', '2026-12-23T02:00:00.000Z');
    job('outbox_appt_a_deleted_r2', 'appt_a', {
      status: 'pending',
      needsOperator: true,
      appointmentStatus: 'deleted'
    });
    job('outbox_appt_b_deleted_r2', 'appt_b', {
      status: 'pending',
      needsOperator: false
    });
    const answer = await repository.list();
    expect(answer.items).toMatchObject([
      { appointmentId: 'appt_a', action: 'remove' }
    ]);
    expect(answer.items).toHaveLength(1);
  });

  it('lists a dead-lettered create with who, when, what and the last attempt', async () => {
    job('outbox_appt_a_confirmed_r1', 'appt_a', {});
    const answer = await repository.list();
    expect(answer).toEqual({
      items: [
        {
          appointmentId: 'appt_a',
          patientName: '合成患者甲',
          startsAt: '2026-12-22T02:00:00.000Z',
          action: 'create',
          lastAttemptAt: AT(30)
        }
      ],
      truncated: false
    });
    expect(
      CalendarDeliveryFailuresResponseSchema.safeParse(answer).success
    ).toBe(true);
    expect(JSON.stringify(answer)).not.toMatch(/secret|outbox_|idempotency/);
  });

  it('says update for a move, a cancellation and a no-show, and remove for a deletion', async () => {
    appointment('appt_b', '2026-12-23T02:00:00.000Z');
    appointment('appt_c', '2026-12-24T02:00:00.000Z');
    job('outbox_appt_a_rescheduled_r2', 'appt_a', {});
    job('outbox_appt_b_cancelled_r3', 'appt_b', {
      appointmentStatus: 'cancelled'
    });
    job('outbox_appt_c_no_show_r4', 'appt_c', { appointmentStatus: 'no_show' });
    job('outbox_appt_d_deleted_r5', 'appt_d', { appointmentStatus: 'deleted' });
    const { items } = await repository.list();
    expect(
      Object.fromEntries(items.map((item) => [item.appointmentId, item.action]))
    ).toEqual({
      appt_a: 'update',
      appt_b: 'update',
      appt_c: 'update',
      appt_d: 'remove'
    });
  });

  it('lists only the newest dead job of an appointment', async () => {
    job('outbox_appt_a_confirmed_r1', 'appt_a', { createdAt: AT(1) });
    job('outbox_appt_a_cancelled_r2', 'appt_a', {
      appointmentStatus: 'cancelled',
      createdAt: AT(5),
      settledAt: AT(40)
    });
    const { items } = await repository.list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ action: 'update', lastAttemptAt: AT(40) });
  });

  it('drops a failure once a later job for the same event went through, not an earlier one', async () => {
    job('outbox_appt_a_confirmed_r1', 'appt_a', { createdAt: AT(5) });
    job('outbox_appt_a_rescheduled_r0', 'appt_a', {
      status: 'completed',
      createdAt: AT(2)
    });
    expect((await repository.list()).items).toHaveLength(1);
    job('outbox_appt_a_arrived_r9', 'appt_a', {
      status: 'completed',
      appointmentStatus: 'arrived',
      createdAt: AT(9),
      settledAt: AT(31)
    });
    expect((await repository.list()).items).toEqual([]);
  });

  it('keeps a failure listed until a later job wrote after its last attempt', async () => {
    job('outbox_appt_a_rescheduled_r1', 'appt_a', {});
    job('outbox_appt_a_rescheduled_r2', 'appt_a', {
      status: 'completed',
      createdAt: AT(5),
      settledAt: AT(6)
    });
    expect((await repository.list()).items).toMatchObject([
      { appointmentId: 'appt_a', action: 'update', lastAttemptAt: AT(30) }
    ]);
    job('outbox_appt_a_arrived_r3', 'appt_a', {
      status: 'completed',
      createdAt: AT(9),
      settledAt: AT(31)
    });
    expect((await repository.list()).items).toEqual([]);
  });

  it.each([undefined, 'not-a-time'])(
    'lists a failure that was tried last at %s, by the time it was made',
    async (settledAt) => {
      job('outbox_appt_a_rescheduled_r1', 'appt_a', { settledAt });
      expect((await repository.list()).items).toMatchObject([
        { appointmentId: 'appt_a', lastAttemptAt: AT(1) }
      ]);
    }
  );

  it('keeps a failed move listed until a later move goes through', async () => {
    const moved = { historyStartsAt: ['2026-12-21T02:00:00.000Z'] };
    job('outbox_appt_a_rescheduled_r1', 'appt_a', moved);
    // A newer failure of the same appointment that is made good must not take
    // the older, still open one with it.
    job('outbox_appt_a_arrived_r2', 'appt_a', {
      appointmentStatus: 'arrived',
      createdAt: AT(5),
      settledAt: AT(40)
    });
    job('outbox_appt_a_completed_r3', 'appt_a', {
      status: 'completed',
      createdAt: AT(9),
      settledAt: AT(41)
    });
    expect((await repository.list()).items).toMatchObject([
      { appointmentId: 'appt_a', action: 'update', lastAttemptAt: AT(30) }
    ]);
    job('outbox_appt_a_rescheduled_r4', 'appt_a', {
      ...moved,
      status: 'completed',
      createdAt: AT(10),
      settledAt: AT(42)
    });
    expect((await repository.list()).items).toEqual([]);
  });

  it('ignores pending jobs, a reminder job and a job it cannot read', async () => {
    job('outbox_appt_a_confirmed_r1', 'appt_a', { status: 'pending' });
    job('outbox_followup_a', 'appt_a', { followUpSourceId: 'appt_x' });
    job('outbox_broken', 'appt_a', { createdAt: 'not-a-time' });
    job('outbox_no_key', 'appt_a', { idempotencyKey: undefined });
    expect(await repository.list()).toEqual({ items: [], truncated: false });
  });

  it('keeps a deleted appointment listed, without a name or a time, last', async () => {
    appointment('appt_b', '2026-12-23T02:00:00.000Z');
    job('outbox_appt_gone_deleted_r1', 'appt_gone', {
      appointmentStatus: 'deleted'
    });
    job('outbox_appt_b_confirmed_r2', 'appt_b', {});
    const { items } = await repository.list();
    expect(items.map((item) => item.appointmentId)).toEqual([
      'appt_b',
      'appt_gone'
    ]);
    expect(items[1]).toEqual({
      appointmentId: 'appt_gone',
      action: 'remove',
      lastAttemptAt: AT(30)
    });
  });

  it.each([
    ['archived', { name: '合成患者甲', archivedAt: AT(1) }],
    ['without a readable name', { name: '' }],
    ['with a name over the limit', { name: 'x'.repeat(31) }]
  ])('gives no name for a patient who is %s', async (_n, data) => {
    patient('patient_a', data);
    job('outbox_appt_a_confirmed_r1', 'appt_a', {});
    const { items } = await repository.list();
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('patientName');
  });

  it('orders by appointment time and stops at fifty with truncated', async () => {
    for (let index = 0; index < 52; index += 1) {
      const id = `appt_${String(index).padStart(2, '0')}`;
      // Created in the reverse of their appointment order.
      appointment(
        id,
        `2026-12-22T0${index < 26 ? 2 : 3}:${String(index % 26).padStart(2, '0')}:00.000Z`
      );
      job(`outbox_${id}_confirmed_r`, id, {});
    }
    const { items, truncated } = await repository.list();
    expect(items).toHaveLength(50);
    expect(truncated).toBe(true);
    expect(items[0]?.appointmentId).toBe('appt_00');
    const times = items.map((item) => item.startsAt ?? '');
    expect([...times].sort()).toEqual(times);
  });

  it('says truncated when more than the scan of dead jobs exist, and bounds its reads', async () => {
    for (let index = 0; index < 205; index += 1) {
      const id = `appt_${String(index).padStart(3, '0')}`;
      appointment(id, '2026-12-22T02:00:00.000Z');
      job(`outbox_${id}_confirmed_r`, id, {});
    }
    db.reads = 0;
    const { items, truncated } = await repository.list();
    expect(truncated).toBe(true);
    expect(items).toHaveLength(50);
    // 201 dead jobs + 200 lookups (none found) + 200 appointments + 1 patient.
    expect(db.reads).toBeLessThanOrEqual(651);
  });

  it('says truncated when more than the scan of stuck jobs exist', async () => {
    for (let index = 0; index < 201; index += 1) {
      // One appointment: only the scan itself can say there may be more.
      job(`outbox_appt_a_deleted_r${index}`, 'appt_a', {
        status: 'pending',
        needsOperator: true,
        appointmentStatus: 'deleted'
      });
    }
    const { items, truncated } = await repository.list();
    expect(items).toHaveLength(1);
    expect(truncated).toBe(true);
  });

  it('reads nothing but the two failure queries when none failed', async () => {
    job('outbox_appt_a_confirmed_r1', 'appt_a', { status: 'completed' });
    db.reads = 0;
    expect(await repository.list()).toEqual({ items: [], truncated: false });
    expect(db.reads).toBe(0);
  });
});
