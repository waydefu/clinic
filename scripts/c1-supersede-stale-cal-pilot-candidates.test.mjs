import { FieldValue } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  inspectStaleCandidates,
  supersedeStaleCandidates
} from './c1-supersede-stale-cal-pilot-candidates.mjs';

const request = {
  projectId: 'beauessence-clinic-stg-c1a01',
  expectedCount: 2,
  staleGeneration: 1,
  currentGeneration: 2
};
const expiry = Date.parse('2026-12-16T15:59:59Z');

function fakeDb(candidates, { version = 2 } = {}) {
  const config = { version };
  const store = new Map(
    Object.entries(candidates).map(([id, data]) => [id, { ...data }])
  );
  const snapshot = (id, data) => ({
    id,
    exists: data !== undefined,
    data: () => data,
    ref: { id }
  });
  const transaction = {
    get: vi.fn(async (ref) =>
      ref.id === 'active'
        ? snapshot('active', { ...config })
        : snapshot(ref.id, store.get(ref.id))
    ),
    update: vi.fn(),
    create: vi.fn()
  };
  const db = {
    collection: vi.fn((name) => ({
      doc: (id) => ({
        id,
        get: async () =>
          snapshot(
            id,
            name.endsWith('configuration') ? { version } : store.get(id)
          )
      }),
      where: (_field, op, values) => {
        expect(op).toBe('in');
        return {
          get: async () => ({
            docs: [...store]
              .filter(([, data]) => values.includes(data.status))
              .map(([id, data]) => snapshot(id, data))
          })
        };
      }
    })),
    runTransaction: vi.fn((callback) => callback(transaction))
  };
  return { db, store, transaction, config };
}

const staleAndCurrent = {
  stale_a: {
    status: 'unmatched',
    kind: 'unmatched',
    sourceVersion: 1,
    expectedVersion: 3
  },
  stale_b: {
    status: 'pending',
    kind: 'invalid_format',
    sourceVersion: 1,
    expectedVersion: 0
  },
  current: {
    status: 'unmatched',
    kind: 'cancel_appointment',
    sourceVersion: 2,
    expectedVersion: 1
  },
  resolved: {
    status: 'rejected',
    kind: 'update_appointment',
    sourceVersion: 1,
    expectedVersion: 2
  }
};

afterEach(() => vi.restoreAllMocks());

describe('C1 stale candidate cleanup', () => {
  it('counts only listed candidates from the stale generation', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const { db } = fakeDb(staleAndCurrent);
    const result = await inspectStaleCandidates({ db, ...request });
    expect(result.candidateIds.sort()).toEqual(['stale_a', 'stale_b']);
    expect(result.byStatus).toEqual({ unmatched: 1, pending: 1 });
    expect(result.byKind).toEqual({ unmatched: 1, invalid_format: 1 });
  });

  it('refuses a count drift, another project, bad generations and expiry', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const { db } = fakeDb(staleAndCurrent);
    await expect(
      inspectStaleCandidates({ db, ...request, expectedCount: 3 })
    ).rejects.toThrow('Stale candidate count is 2, expected 3.');
    await expect(
      inspectStaleCandidates({
        db,
        ...request,
        projectId: 'beauessence-clinic-staging'
      })
    ).rejects.toThrow('Refusing to run outside');
    await expect(
      inspectStaleCandidates({ db, ...request, staleGeneration: 2 })
    ).rejects.toThrow('generations are invalid');
    await expect(
      inspectStaleCandidates({
        db: fakeDb(staleAndCurrent, { version: 3 }).db,
        ...request
      })
    ).rejects.toThrow('generation drifted');
    vi.spyOn(Date, 'now').mockReturnValue(expiry);
    await expect(inspectStaleCandidates({ db, ...request })).rejects.toThrow(
      'authority has expired'
    );
  });

  it('supersedes exactly the stale candidates and writes one audit event', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const { db, transaction } = fakeDb(staleAndCurrent);
    const result = await supersedeStaleCandidates({
      db,
      ...request,
      auditId: 'synthetic_audit',
      occurredAt: '2026-12-08T02:00:00.000Z'
    });
    expect(result).toEqual({ supersededCount: 2, auditId: 'synthetic_audit' });
    const updates = Object.fromEntries(
      transaction.update.mock.calls.map(([ref, patch]) => [ref.id, patch])
    );
    expect(Object.keys(updates).sort()).toEqual(['stale_a', 'stale_b']);
    expect(updates.stale_a).toEqual({
      status: 'superseded',
      expectedVersion: 4,
      reviewedBy: 'deployment_operator',
      reviewedAt: '2026-12-08T02:00:00.000Z',
      supersededReason: 'stale_source_generation',
      // Name, phone and birth month-day of a hand-made event's title leave with it.
      titlePrefill: FieldValue.delete()
    });
    expect(updates.stale_b.expectedVersion).toBe(1);
    expect(transaction.create).toHaveBeenCalledOnce();
    expect(transaction.create.mock.calls[0][1]).toEqual({
      action: 'calendar_pilot_stale_candidates_superseded',
      actorId: 'deployment_operator',
      occurredAt: '2026-12-08T02:00:00.000Z',
      sourceGeneration: 1,
      currentGeneration: 2,
      candidateCount: 2,
      candidateIds: expect.arrayContaining(['stale_a', 'stale_b'])
    });
  });

  it('writes nothing if a candidate is resolved between preflight and transaction', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const { db, store, transaction } = fakeDb(staleAndCurrent);
    db.runTransaction.mockImplementation(async (callback) => {
      store.get('stale_b').status = 'rejected';
      return callback(transaction);
    });
    await expect(supersedeStaleCandidates({ db, ...request })).rejects.toThrow(
      'changed during the transaction'
    );
    expect(transaction.update).not.toHaveBeenCalled();
    expect(transaction.create).not.toHaveBeenCalled();
  });

  it('refuses apply with a zero expected count', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const { db } = fakeDb({});
    await expect(
      supersedeStaleCandidates({ db, ...request, expectedCount: 0 })
    ).rejects.toThrow('at least one');
  });

  it.each(['cancel_appointment', 'update_appointment'])(
    'refuses stale %s candidates, which need a Calendar restore on reject',
    async (kind) => {
      vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
      const { db, transaction } = fakeDb({
        ...staleAndCurrent,
        stale_b: { ...staleAndCurrent.stale_b, kind }
      });
      await expect(
        supersedeStaleCandidates({ db, ...request })
      ).rejects.toThrow('need a Calendar restore');
      expect(db.runTransaction).not.toHaveBeenCalled();
      expect(transaction.update).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['config generation moves', ({ config }) => (config.version = 3)],
    ['a candidate disappears', ({ store }) => store.delete('stale_a')],
    [
      'a candidate becomes a restore kind',
      ({ store }) => (store.get('stale_a').kind = 'cancel_appointment')
    ],
    [
      'expectedVersion is not an integer',
      ({ store }) => (store.get('stale_a').expectedVersion = '3')
    ],
    ['authority expires', () => vi.spyOn(Date, 'now').mockReturnValue(expiry)]
  ])('writes nothing when %s inside the transaction', async (_name, mutate) => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    const fake = fakeDb(staleAndCurrent);
    fake.db.runTransaction.mockImplementation(async (callback) => {
      mutate(fake);
      return callback(fake.transaction);
    });
    await expect(
      supersedeStaleCandidates({ db: fake.db, ...request })
    ).rejects.toThrow();
    expect(fake.transaction.update).not.toHaveBeenCalled();
    expect(fake.transaction.create).not.toHaveBeenCalled();
  });

  it('refuses an expected count above 100', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
    await expect(
      inspectStaleCandidates({
        db: fakeDb({}).db,
        ...request,
        expectedCount: 101
      })
    ).rejects.toThrow('count is invalid');
  });
});
