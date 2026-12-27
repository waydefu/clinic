import { CalendarTakeoverNoticesResponseSchema } from '@beauessence/contracts';
import { beforeEach, describe, expect, it } from 'vitest';

import { ConflictError } from '../platform/errors/api-error.js';
import { FirestoreCalendarTakeoverNoticeRepository } from './calendar-takeover-notice.repository.js';

// The selection and acknowledge rules against a small in-process store. The
// query itself (one equality on `state`) needs no composite index.
type Data = Record<string, unknown>;

class FakeFirestore {
  public readonly docs = new Map<string, Data>();
  public readonly updates: { path: string; data: Data }[] = [];
  public readonly creates: { path: string; data: Data }[] = [];

  public collection(name: string) {
    const make = (
      filters: ReadonlyArray<readonly [string, unknown]>,
      max: number
    ) => ({
      where: (path: string, op: string, value: unknown) => {
        if (op !== '==') throw new Error(`operator ${op}`);
        return make([...filters, [path, value]], max);
      },
      limit: (next: number) => make(filters, next),
      get: () => {
        const docs = [...this.docs.keys()]
          .filter((path) => path.startsWith(`${name}/`))
          .sort()
          .filter((path) =>
            filters.every(
              ([key, expected]) => this.docs.get(path)![key] === expected
            )
          )
          .slice(0, max)
          .map((path) => this.snapshot(path));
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
    return Promise.resolve(refs.map((ref) => this.snapshot(ref.path)));
  }

  public runTransaction<T>(
    work: (transaction: {
      get: (ref: {
        path: string;
      }) => Promise<ReturnType<FakeFirestore['snapshot']>>;
      update: (ref: { path: string }, data: Data) => void;
    }) => Promise<T>
  ): Promise<T> {
    return work({
      get: (ref) => Promise.resolve(this.snapshot(ref.path)),
      update: (ref, data) => {
        this.updates.push({ path: ref.path, data });
      },
      create: (ref, data) => {
        this.creates.push({ path: ref.path, data });
      }
    });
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

const AT = (minute: number) =>
  `2026-12-20T02:${String(minute).padStart(2, '0')}:00.000Z`;

function link(id: string, data: Data = {}): Data {
  return {
    appointmentId: id,
    candidateId: `candidate_${id}`,
    sourceId: 'source_alpha',
    externalEventId: `event${id}`,
    etagAtLink: '"v1"',
    state: 'manual_required',
    manualReason: 'changed_since_approval',
    linkedBy: 'staff_alpha',
    linkedAt: AT(0),
    updatedAt: AT(10),
    ...data
  };
}

describe('calendar takeover notices', () => {
  let db: FakeFirestore;
  let repository: FirestoreCalendarTakeoverNoticeRepository;

  beforeEach(() => {
    db = new FakeFirestore();
    repository = new FirestoreCalendarTakeoverNoticeRepository(db as never);
    db.docs.set('patients/patient_a', { name: '合成患者甲' });
    db.docs.set('appointments/appt_a', {
      startsAt: '2026-12-22T02:00:00.000Z',
      patientId: 'patient_a'
    });
  });

  it('lists a manual_required link with who, when and why', async () => {
    db.docs.set('calendar_event_takeovers/appt_a', link('appt_a'));
    const answer = await repository.list();
    expect(CalendarTakeoverNoticesResponseSchema.parse(answer)).toEqual({
      items: [
        {
          appointmentId: 'appt_a',
          patientName: '合成患者甲',
          startsAt: '2026-12-22T02:00:00.000Z',
          reason: 'changed_since_approval',
          recordedAt: AT(10)
        }
      ],
      truncated: false
    });
  });

  it('leaves out every other state and the ones staff already acknowledged', async () => {
    db.docs.set('calendar_event_takeovers/appt_a', link('appt_a'));
    db.docs.set(
      'calendar_event_takeovers/appt_b',
      link('appt_b', { state: 'pending', manualReason: undefined })
    );
    db.docs.set(
      'calendar_event_takeovers/appt_c',
      link('appt_c', { acknowledgedBy: 'staff_beta', acknowledgedAt: AT(20) })
    );
    db.docs.set(
      'calendar_event_takeovers/appt_d',
      link('appt_d', { state: 'released', manualReason: undefined })
    );
    const answer = await repository.list();
    expect(answer.items.map((item) => item.appointmentId)).toEqual(['appt_a']);
  });

  it('omits the name and time of a deleted appointment or an archived patient', async () => {
    db.docs.set(
      'calendar_event_takeovers/appt_gone',
      link('appt_gone', { manualReason: 'delete_blocked' })
    );
    db.docs.set('calendar_event_takeovers/appt_a', link('appt_a'));
    db.docs.set('patients/patient_a', {
      name: '合成患者甲',
      archivedAt: AT(1)
    });
    const { items } = await repository.list();
    const gone = items.find((item) => item.appointmentId === 'appt_gone');
    expect(gone).toEqual({
      appointmentId: 'appt_gone',
      reason: 'delete_blocked',
      recordedAt: AT(10)
    });
    expect(
      items.find((item) => item.appointmentId === 'appt_a')
    ).not.toHaveProperty('patientName');
  });

  it('lists a hand-made event left untouched after its booking and patient are gone, with no name or phone', async () => {
    db.docs.set(
      'calendar_event_takeovers/appt_gone',
      link('appt_gone', { manualReason: 'never_taken_over' })
    );
    const { items } = await repository.list();
    expect(items).toEqual([
      {
        appointmentId: 'appt_gone',
        reason: 'never_taken_over',
        recordedAt: AT(10)
      }
    ]);
  });

  it('skips a link it cannot read instead of failing the list', async () => {
    db.docs.set('calendar_event_takeovers/appt_a', link('appt_a'));
    db.docs.set('calendar_event_takeovers/appt_bad', {
      state: 'manual_required'
    });
    db.docs.set('calendar_event_takeovers/appt_other', link('appt_x'));
    const { items } = await repository.list();
    expect(items.map((item) => item.appointmentId)).toEqual(['appt_a']);
  });

  it('newest first, at most 50, and says when there are more', async () => {
    for (let index = 0; index < 52; index += 1)
      db.docs.set(
        `calendar_event_takeovers/appt_${String(index).padStart(2, '0')}`,
        link(`appt_${String(index).padStart(2, '0')}`, {
          updatedAt: AT(index)
        })
      );
    const answer = await repository.list();
    expect(answer.items).toHaveLength(50);
    expect(answer.truncated).toBe(true);
    expect(answer.items[0]?.recordedAt).toBe(AT(51));
  });

  it('is empty when nothing needs a person', async () => {
    await expect(repository.list()).resolves.toEqual({
      items: [],
      truncated: false
    });
  });

  describe('acknowledge', () => {
    const input = {
      appointmentId: 'appt_a',
      actorId: 'staff_beta',
      actorRole: 'front_desk',
      correlationId: 'corr_ack',
      occurredAt: AT(30)
    };

    it('records who and when', async () => {
      db.docs.set('calendar_event_takeovers/appt_a', link('appt_a'));
      await expect(repository.acknowledge(input)).resolves.toEqual({
        appointmentId: 'appt_a',
        acknowledged: true
      });
      expect(db.updates).toEqual([
        {
          path: 'calendar_event_takeovers/appt_a',
          data: { acknowledgedBy: 'staff_beta', acknowledgedAt: AT(30) }
        }
      ]);
    });

    it('leaves one audit event with ids and the reason code only', async () => {
      db.docs.set('calendar_event_takeovers/appt_a', link('appt_a'));
      await repository.acknowledge(input);
      expect(db.creates).toEqual([
        {
          path: 'audit_events/audit_appt_a_takeover_acknowledged_corr_ack',
          data: {
            eventId: 'audit_appt_a_takeover_acknowledged_corr_ack',
            occurredAt: AT(30),
            actorId: 'staff_beta',
            actorRole: 'front_desk',
            action: 'calendar_takeover_notice_acknowledged',
            resourceType: 'appointment',
            resourceId: 'appt_a',
            before: null,
            after: null,
            reasonCode: 'changed_since_approval',
            result: 'succeeded',
            correlationId: 'corr_ack',
            source: 'api',
            policyVersion: null,
            schemaVersion: 2
          }
        }
      ]);
    });

    it('keeps the first acknowledgement when pressed again', async () => {
      db.docs.set(
        'calendar_event_takeovers/appt_a',
        link('appt_a', {
          acknowledgedBy: 'staff_alpha',
          acknowledgedAt: AT(20)
        })
      );
      await expect(repository.acknowledge(input)).resolves.toMatchObject({
        acknowledged: true
      });
      expect(db.updates).toEqual([]);
      expect(db.creates).toEqual([]);
    });

    it.each([
      ['a link that does not exist', undefined],
      [
        'a link that is not waiting for a person',
        link('appt_a', {
          state: 'taken_over',
          manualReason: undefined,
          lastEtag: '"v2"'
        })
      ]
    ])('refuses %s', async (_name, stored) => {
      if (stored !== undefined)
        db.docs.set('calendar_event_takeovers/appt_a', stored);
      await expect(repository.acknowledge(input)).rejects.toBeInstanceOf(
        ConflictError
      );
      expect(db.updates).toEqual([]);
      expect(db.creates).toEqual([]);
    });
  });
});
