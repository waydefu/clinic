import {
  calendarEventIdForAppointment,
  FREE_PROJECTED_STATUSES
} from '@beauessence/domain';
import type { Firestore } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FirestoreCalendarSyncRepository } from './firestore-calendar-sync.repository.js';
import { MAX_CALENDAR_SYNC_MUTATIONS } from './sync-engine.js';

const SOURCE = 'source_alpha';
const FROM = '2030-01-01T00:00:00.000Z';
const NOW = '2030-01-31T00:00:00.000Z';
const TO = '2030-04-01T00:00:00.000Z';
const TO_COME = '2030-02-10T04:00:00.000Z';
const OVER = '2030-01-20T04:00:00.000Z';
const NOT_READ = 'Calendar change is not read yet.';
const idOf = calendarEventIdForAppointment;

type Data = Record<string, unknown>;
type Condition = readonly [
  field: string,
  op: '==' | 'in' | '>=' | '<' | '>',
  value: string | readonly string[]
];

/** Firestore as far as the selection reads it: one document each path. */
function storeOf(
  documents: Readonly<Record<string, Data>>,
  readById: (path: string, fields?: readonly string[]) => void = () => undefined
) {
  const snapshot = (path: string, data: Data | undefined) => ({
    id: path.split('/')[1]!,
    exists: data !== undefined,
    data: () => data,
    get: (field: string) => data?.[field]
  });
  const holds = (data: Data, [field, op, value]: Condition): boolean => {
    const stored = data[field];
    if (typeof stored !== 'string') return false;
    if (typeof value !== 'string') return value.includes(stored);
    return op === '=='
      ? stored === value
      : op === '>='
        ? stored >= value
        : op === '<'
          ? stored < value
          : stored > value;
  };
  const query = (collection: string, conditions: readonly Condition[]) => ({
    where: (...condition: Condition) =>
      query(collection, [...conditions, condition]),
    select: () => query(collection, conditions),
    get: () =>
      Promise.resolve({
        docs: Object.entries(documents)
          .filter(
            ([path, data]) =>
              path.startsWith(`${collection}/`) &&
              conditions.every((condition) => holds(data, condition))
          )
          .map(([path, data]) => snapshot(path, data))
      })
  });
  return {
    collection: (collection: string) => ({
      ...query(collection, []),
      // Firestore takes no such id, and says so at once.
      doc: (id: unknown) => {
        if (typeof id !== 'string' || !/^[^/]+$/u.test(id))
          throw new Error('Value for argument "documentPath" is not valid.');
        return { path: `${collection}/${id}` };
      }
    }),
    getAll: (
      ...references: readonly {
        readonly path?: string;
        readonly fieldMask?: readonly string[];
      }[]
    ) => {
      const fields = references.at(-1)?.fieldMask;
      return Promise.resolve(
        references.flatMap(({ path }) => {
          if (path === undefined) return [];
          readById(path, fields);
          return [snapshot(path, documents[path])];
        })
      );
    }
  } as unknown as Firestore;
}

const booking = (id: string, more: Data = {}) => ({
  [`appointments/${id}`]: {
    status: 'confirmed',
    startsAt: TO_COME,
    patientId: 'patient_alpha',
    ...more
  }
});
const link = (id: string, more: Data = {}) => ({
  [`calendar_event_takeovers/${id}`]: {
    appointmentId: id,
    candidateId: 'candidate_alpha',
    sourceId: SOURCE,
    externalEventId: 'handmadeevent01',
    etagAtLink: '"v1"',
    state: 'taken_over',
    lastEtag: '"v2"',
    linkedBy: 'staff_alpha',
    linkedAt: FROM,
    updatedAt: FROM,
    ...more
  }
});
const queued = (id: string, more: Data = {}) => ({
  [`outbox_jobs/${id}`]: {
    appointmentId: 'long_ago',
    idempotencyKey: idOf('long_ago'),
    status: 'pending',
    createdAt: '2029-06-02T00:00:00.000Z',
    ...more
  }
});
/** The job of a refusal: its id says so. */
const job = (id: string, more: Data = {}) =>
  queued(`outbox_calendar_review_${id}`, { lastError: NOT_READ, ...more });
/** Months before the days of the read. */
const longAgo = booking('long_ago', { startsAt: '2029-06-01T04:00:00.000Z' });

const find = (
  documents: Readonly<Record<string, Data>>,
  listed: readonly string[] = [],
  readById?: Parameters<typeof storeOf>[1]
) =>
  new FirestoreCalendarSyncRepository(
    storeOf(documents, readById),
    'synthetic'.repeat(8)
  ).findUnlistedEvents({
    sourceId: SOURCE,
    from: FROM,
    to: TO,
    now: NOW,
    listed: new Set(listed)
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FirestoreCalendarSyncRepository.findUnlistedEvents', () => {
  it('names the event of a booking on these days that was not listed', async () => {
    const documents = {
      ...booking('first', { startsAt: FROM }),
      ...booking('listed'),
      ...booking('before', { startsAt: '2029-12-31T23:59:59.999Z' }),
      ...booking('after', { startsAt: TO })
    };
    await expect(find(documents, [idOf('listed')])).resolves.toEqual([
      idOf('first')
    ]);
  });

  it('looks up no more than it needs: nothing for a listed event, and one field of a patient', async () => {
    const readById = vi.fn();
    await find(
      {
        ...booking('listed', { patientId: 'patient_beta' }),
        ...booking('unlisted')
      },
      [idOf('listed')],
      readById
    );
    expect(readById.mock.calls).toEqual([
      ['patients/patient_alpha', ['archivedAt']],
      ['calendar_event_takeovers/unlisted', undefined]
    ]);
  });

  it.each(FREE_PROJECTED_STATUSES)(
    'names none for a booking that is %s',
    async (status) => {
      await expect(find(booking('over', { status }))).resolves.toEqual([]);
    }
  );

  it.each([
    ['archivedAt', { 'patients/patient_alpha': { archivedAt: FROM } }, {}],
    ['the booking, without the patient', {}, { patientArchived: true }]
  ])('names none for an archived patient, by %s', async (_, patient, more) => {
    await expect(
      find({ ...booking('archived', more), ...patient })
    ).resolves.toEqual([]);
  });

  it('names one for a patient that was restored', async () => {
    await expect(
      find({ ...booking('back'), 'patients/patient_alpha': {} })
    ).resolves.toEqual([idOf('back')]);
  });

  it.each([
    ['taken_over', { state: 'taken_over' }],
    ['pending', { state: 'pending', lastEtag: undefined }]
  ])('names the typed event of a %s link', async (_, more) => {
    const documents = { ...booking('typed'), ...link('typed', more) };
    await expect(find(documents)).resolves.toEqual(['handmadeevent01']);
    await expect(find(documents, ['handmadeevent01'])).resolves.toEqual([]);
  });

  it.each([
    ['given up', { state: 'released', lastEtag: undefined }],
    [
      'left to a person',
      { state: 'manual_required', manualReason: 'forbidden' }
    ],
    ['of another calendar', { sourceId: 'source_beta' }],
    ['unreadable', { linkedAt: 'some day' }]
  ])('names the own event of a booking whose link is %s', async (_, more) => {
    await expect(
      find({ ...booking('typed'), ...link('typed', more) })
    ).resolves.toEqual([idOf('typed')]);
  });

  describe('for a refusal that waits', () => {
    it.each(
      ['pending', 'in_progress', 'dead_letter'].flatMap((status) =>
        // Google may have failed for a moment since, also the last time.
        [NOT_READ, 'Calendar get failed (503).', undefined].map(
          (lastError) => ({
            status,
            lastError
          })
        )
      )
    )('names the event of any day while the job is %j', async (more) => {
      await expect(find({ ...longAgo, ...job('a', more) })).resolves.toEqual([
        idOf('long_ago')
      ]);
    });

    it.each([
      ['is completed', { status: 'completed' }],
      ['names no booking', { appointmentId: undefined }],
      ['names one that cannot be', { appointmentId: 'not/valid' }],
      ['names one that is gone', { appointmentId: 'deleted_since' }]
    ])('names none when the job %s', async (_, more) => {
      await expect(find({ ...longAgo, ...job('a', more) })).resolves.toEqual(
        []
      );
    });

    it.each(['pending', 'in_progress', 'dead_letter'])(
      'names none for another job of the clinic that is %s',
      async (status) => {
        await expect(
          find({ ...longAgo, ...queued('outbox_moved', { status }) })
        ).resolves.toEqual([]);
      }
    );

    const LAST_TRY = '2029-06-05T00:00:00.000Z';
    it.each<[string, Data, readonly string[]]>([
      ['wrote after its last attempt', {}, []],
      [
        'wrote before its last attempt',
        { settledAt: '2029-06-04T00:00:00.000Z' },
        [idOf('long_ago')]
      ],
      [
        'was made before it',
        { createdAt: '2029-06-01T00:00:00.000Z' },
        [idOf('long_ago')]
      ],
      [
        'ended without being sent',
        {
          lastError: 'Not sent: the patient was archived or restored since.'
        },
        [idOf('long_ago')]
      ]
    ])(
      'judges a dead letter by a completed job that %s',
      async (_, more, expected) => {
        await expect(
          find({
            ...longAgo,
            ...job('a', { status: 'dead_letter', settledAt: LAST_TRY }),
            ...queued('outbox_moved', {
              status: 'completed',
              createdAt: '2029-06-03T00:00:00.000Z',
              settledAt: '2029-06-06T00:00:00.000Z',
              ...more
            })
          })
        ).resolves.toEqual(expected);
      }
    );
  });

  describe('for a busy time', () => {
    const busy = (more: Data = {}) => ({
      'calendar_pilot_projections/busy_alpha': {
        kind: 'busy',
        startsAt: TO_COME,
        endsAt: '2030-02-10T05:00:00.000Z',
        ...more
      }
    });
    const mirror = (id: string, more: Data = {}) => ({
      [`calendar_pilot_mirrors/${id}`]: {
        sourceId: SOURCE,
        externalEventId: `event_${id}`,
        linkId: 'busy_alpha',
        ...more
      }
    });

    it('names the event that its mirror names', async () => {
      const documents = {
        ...busy(),
        ...mirror('a'),
        ...mirror('b', { sourceId: 'source_beta' }),
        ...mirror('c', { linkId: 'other' })
      };
      await expect(find(documents)).resolves.toEqual(['event_a']);
      await expect(find(documents, ['event_a'])).resolves.toEqual([]);
    });

    it.each([
      ['has begun before these days and lasts', { startsAt: '2029-12-01' }, 1],
      ['is over before these days', { endsAt: FROM }, 0],
      ['begins after these days', { startsAt: TO }, 0],
      ['is a synthetic booking', { kind: 'appointment' }, 0]
    ])('that %s: %#', async (_, more, count) => {
      await expect(
        find({ ...busy(more), ...mirror('a') })
      ).resolves.toHaveLength(count);
    });

    it('leaves synthetic bookings alone', async () => {
      await expect(
        find({
          'calendar_pilot_appointments/busy_alpha': {
            status: 'confirmed',
            startsAt: TO_COME,
            endsAt: '2030-02-10T05:00:00.000Z'
          },
          ...mirror('a')
        })
      ).resolves.toEqual([]);
    });
  });

  it('puts what waits first, then visits to come, then those that are over', async () => {
    const at = (day: number) =>
      `2030-0${day > 31 ? 2 : 1}-${String(day > 31 ? day - 31 : day).padStart(2, '0')}T04:00:00.000Z`;
    await expect(
      find({
        ...booking('over_2', { startsAt: at(20) }),
        ...booking('over_1', { startsAt: at(10) }),
        ...booking('to_come_2', { startsAt: at(50) }),
        ...booking('to_come_1', { startsAt: at(40) }),
        ...booking('now', { startsAt: NOW }),
        ...longAgo,
        ...job('a'),
        ...booking('waits_too', { startsAt: at(55) }),
        ...job('b', { appointmentId: 'waits_too' })
      })
    ).resolves.toEqual(
      [
        'long_ago',
        'waits_too',
        'now',
        'to_come_1',
        'to_come_2',
        'over_1',
        'over_2'
      ].map(idOf)
    );
  });

  describe('when there are more than one batch', () => {
    const many = (
      prefix: string,
      count: number,
      startsAt: string,
      mirrorOf?: Data
    ) =>
      Object.assign(
        {},
        ...Array.from({ length: count }, (_, index) => ({
          ...booking(`${prefix}_${index}`, { startsAt }),
          ...(mirrorOf === undefined
            ? {}
            : {
                [`calendar_pilot_mirrors/${prefix}_${index}`]: {
                  sourceId: SOURCE,
                  externalEventId: idOf(`${prefix}_${index}`),
                  externalStatus: 'cancelled',
                  ...mirrorOf
                }
              })
        }))
      ) as Record<string, Data>;
    // More than one query takes.
    const DELETED = 40;

    it.each([
      { toCome: 0, over: 0, left: undefined },
      { toCome: 3, over: 0, left: 3 },
      { toCome: 3, over: 5, left: 8 }
    ])(
      'names one, and says how many are left that staff may be asked about: $left',
      async ({ toCome, over, left }) => {
        const warn = vi.spyOn(console, 'warn').mockReturnValue();
        const found = await find({
          ...many('gone', DELETED, TO_COME, {}),
          ...many('come', MAX_CALENDAR_SYNC_MUTATIONS + toCome, TO_COME),
          ...many('over', over, OVER)
        });
        expect(found).toHaveLength(MAX_CALENDAR_SYNC_MUTATIONS);
        expect(new Set(found).size).toBe(found.length);
        expect(
          warn.mock.calls.map(
            ([line]) => (JSON.parse(String(line)) as { count: number }).count
          )
        ).toEqual(left === undefined ? [] : [left]);
      }
    );

    it('puts those read as deleted last, unless a refusal waits for them', async () => {
      const found = await find({
        ...many('gone', DELETED, TO_COME, {}),
        ...many('gone_and_over', 1, OVER, {}),
        ...booking('over', { startsAt: OVER }),
        ...booking('come'),
        ...job('a', { appointmentId: 'gone_39' })
      });
      expect(found.slice(0, 3)).toEqual(['gone_39', 'come', 'over'].map(idOf));
      expect(found).toHaveLength(MAX_CALENDAR_SYNC_MUTATIONS);
      expect(found).not.toContain(idOf('gone_and_over_0'));
    });

    it.each([
      ['is there', { externalStatus: 'confirmed' }],
      ['was deleted from another calendar', { sourceId: 'source_beta' }]
    ])('still comes first when the event %s', async (_, more) => {
      const found = await find({
        ...many('gone', DELETED, OVER, {}),
        ...many('other', 1, OVER, more)
      });
      expect(found[0]).toBe(idOf('other_0'));
    });
  });
});

describe('FirestoreCalendarSyncRepository.clearSyncToken', () => {
  it('forgets the token and the last full read together', async () => {
    const update = vi.fn();
    const db = {
      collection: (collection: string) => ({
        doc: (id: string) => ({ path: `${collection}/${id}` })
      }),
      runTransaction: (work: (transaction: unknown) => unknown) =>
        work({
          get: () =>
            Promise.resolve({
              exists: true,
              data: () => ({
                activeSourceId: SOURCE,
                version: 1,
                expiresAt: TO
              })
            }),
          update,
          create: vi.fn()
        })
    } as unknown as Firestore;
    await new FirestoreCalendarSyncRepository(
      db,
      'synthetic'.repeat(8)
    ).clearSyncToken(SOURCE, 1, NOW);
    expect(update).toHaveBeenCalledWith(
      { path: `calendar_pilot_sources/${SOURCE}` },
      {
        syncToken: null,
        lastFullSyncAt: null,
        lastErrorCode: 'sync_token_expired'
      }
    );
  });
});
