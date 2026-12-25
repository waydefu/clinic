import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { syntheticOpenMaintenanceControl } from '../../../tests/helpers/synthetic-maintenance.js';

import {
  createInternalTestOutboxRuntime,
  readOutboxQueueSnapshot
} from './internal-test-outbox-runtime.js';
import { OutboxProcessor } from './outbox-processor.js';

const INVALID_UTC = [
  '2026-02-30T00:00:00Z',
  '2026-01-01T24:00:00Z',
  '2026-01-01T00:00:00',
  '2026-01-01T08:00:00+08:00',
  'Jan 1 2026 GMT'
];
const VALID_UTC = ['2028-02-29T01:00:00Z', '2028-02-29T01:00:00.123456789Z'];

// These are query-result doubles, not Firestore query or transaction semantics.
function fakeStore(nextAttemptAt?: string) {
  const docs =
    nextAttemptAt === undefined
      ? []
      : [
          {
            id: 'synthetic_job',
            data: () => ({
              appointmentId: 'synthetic_appointment',
              idempotencyKey: 'synthetic_key',
              status: 'pending',
              attempts: 0,
              correlationId: 'corr_synthetic_job',
              causationId: 'audit_synthetic_job',
              nextAttemptAt
            })
          }
        ];
  const query = {
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    get: () =>
      Promise.resolve({ size: docs.length, empty: docs.length === 0, docs })
  };
  const collection = vi.fn(() => query);
  return { db: { collection } as unknown as Firestore, collection };
}

describe('readOutboxQueueSnapshot UTC admission', () => {
  it.each(INVALID_UTC)(
    'rejects clock %s before reading a collection',
    async (now) => {
      const { db, collection } = fakeStore();
      await expect(readOutboxQueueSnapshot(db, now)).rejects.toThrow(/UTC/);
      expect(collection).not.toHaveBeenCalled();
    }
  );

  it.each(VALID_UTC)(
    'accepts leap-day clock %s with an empty queue',
    async (now) => {
      const { db } = fakeStore();
      await expect(readOutboxQueueSnapshot(db, now)).resolves.toEqual({
        pending: 0,
        inProgress: 0,
        deadLettered: 0,
        oldestPendingAgeSeconds: 0
      });
    }
  );

  it.each(INVALID_UTC)(
    'keeps unreadable-age fallback for selected field %s',
    async (oldest) => {
      const { db } = fakeStore(oldest);
      await expect(
        readOutboxQueueSnapshot(db, VALID_UTC[1]!)
      ).resolves.toMatchObject({
        oldestPendingAgeSeconds: 0
      });
    }
  );

  it('derives age from a valid fractional UTC field', async () => {
    const { db } = fakeStore('2028-02-29T00:59:00.123456789Z');
    await expect(
      readOutboxQueueSnapshot(db, VALID_UTC[1]!)
    ).resolves.toMatchObject({
      oldestPendingAgeSeconds: 60
    });
  });

  it('keeps a valid future UTC field clamped to zero', async () => {
    const { db } = fakeStore('2028-02-29T01:00:01.123456789Z');
    await expect(
      readOutboxQueueSnapshot(db, VALID_UTC[1]!)
    ).resolves.toMatchObject({
      oldestPendingAgeSeconds: 0
    });
  });

  it('retains the existing fallback for an unparsable stored field', async () => {
    const { db } = fakeStore('not-a-date');
    await expect(
      readOutboxQueueSnapshot(db, VALID_UTC[1]!)
    ).resolves.toMatchObject({
      oldestPendingAgeSeconds: 0
    });
  });
});

describe('readOutboxQueueSnapshot failure count', () => {
  it('counts every failure when it cannot tell which were made good', async () => {
    const job = (data: Record<string, unknown>) => ({
      id: 'synthetic_job',
      data: () => ({
        idempotencyKey: 'synthetic_key',
        createdAt: VALID_UTC[0],
        ...data
      })
    });
    const byStatus: Record<string, ReturnType<typeof job>[]> = {
      dead_letter: [job({ status: 'dead_letter' })],
      pending: [
        job({ status: 'pending', needsOperator: true }),
        job({ status: 'pending' })
      ]
    };
    const query = (status?: string) => ({
      where: (field: string, _op: string, value: string) =>
        query(field === 'status' ? value : status),
      orderBy: () => query(),
      limit: () => query(),
      get: () => {
        if (status === 'completed')
          return Promise.reject(new Error('synthetic lookup failure'));
        const docs = byStatus[status ?? ''] ?? [];
        return Promise.resolve({ size: docs.length, docs });
      }
    });
    const db = { collection: () => query() } as unknown as Firestore;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        readOutboxQueueSnapshot(db, VALID_UTC[0]!)
      ).resolves.toMatchObject({ pending: 2, deadLettered: 2 });
      expect(warn).toHaveBeenCalledOnce();
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain('later_success_lookup_failed');
      expect(line).not.toContain('synthetic');
    } finally {
      warn.mockRestore();
    }
  });
});

describe.each(['inspect', 'run'] as const)(
  'internal outbox %s UTC admission',
  (method) => {
    it.each(INVALID_UTC)(
      'rejects explicit clock %s before collection access or drain',
      async (now) => {
        const { db, collection } = fakeStore();
        const runtime = createInternalTestOutboxRuntime({ db });
        await expect(runtime[method](now)).rejects.toThrow(/UTC/);
        expect(collection).not.toHaveBeenCalled();
      }
    );

    it.each(INVALID_UTC)(
      'rejects injected clock %s before collection access or drain',
      async (now) => {
        const { db, collection } = fakeStore();
        const runtime = createInternalTestOutboxRuntime({
          db,
          clock: () => now
        });
        await expect(runtime[method]()).rejects.toThrow(/UTC/);
        expect(collection).not.toHaveBeenCalled();
      }
    );

    it.each(VALID_UTC)(
      'accepts injected leap-day clock %s with an empty queue',
      async (now) => {
        const { db } = fakeStore();
        const runtime = createInternalTestOutboxRuntime({
          db,
          maintenanceControl: syntheticOpenMaintenanceControl(),
          clock: () => now
        });
        await expect(runtime[method]()).resolves.toMatchObject({
          snapshot: {
            pending: 0,
            inProgress: 0,
            deadLettered: 0,
            oldestPendingAgeSeconds: 0
          }
        });
      }
    );
  }
);

describe('readOutboxQueueSnapshot stuck removals', () => {
  it('counts an unfinished job that needs a person with the dead letters', async () => {
    const stored: Record<string, Array<{ needsOperator?: boolean }>> = {
      pending: [{ needsOperator: true }, { needsOperator: false }, {}],
      in_progress: [{ needsOperator: true }],
      dead_letter: [{ needsOperator: true }]
    };
    const query = (status?: string) => ({
      where: (path: string, _op: string, value: string) =>
        query(path === 'status' ? value : status),
      orderBy: () => query(status),
      limit: () => query('none'),
      get: () => {
        const docs = (stored[status ?? ''] ?? []).map((data) => ({
          data: () => data
        }));
        return Promise.resolve({ size: docs.length, docs });
      }
    });
    const db = { collection: () => query() } as unknown as Firestore;
    await expect(
      readOutboxQueueSnapshot(db, VALID_UTC[1]!)
    ).resolves.toMatchObject({ pending: 3, deadLettered: 3 });
  });
});

describe('readOutboxQueueSnapshot read boundary', () => {
  it('does not take the age from a job that does not decode', async () => {
    const query = {
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      get: () =>
        Promise.resolve({
          size: 1,
          empty: false,
          docs: [
            {
              id: 'synthetic_job',
              data: () => ({
                nextAttemptAt: '2028-02-29T00:59:00.123456789Z',
                attempts: 'x'
              })
            }
          ]
        })
    };
    const db = { collection: () => query } as unknown as Firestore;
    await expect(
      readOutboxQueueSnapshot(db, VALID_UTC[1]!)
    ).resolves.toMatchObject({ oldestPendingAgeSeconds: 0 });
  });
});

describe('queue snapshot line after a failed batch', () => {
  async function failedRun(db: Firestore) {
    const processDue = vi
      .spyOn(OutboxProcessor.prototype, 'processDue')
      .mockRejectedValue(new Error('synthetic batch failure'));
    const lines: string[] = [];
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk) => {
        lines.push(String(chunk));
        return true;
      });
    try {
      const runtime = createInternalTestOutboxRuntime({
        db,
        maintenanceControl: syntheticOpenMaintenanceControl()
      });
      const error = await runtime.run(VALID_UTC[0]).then(
        () => undefined,
        (reason: unknown) => reason
      );
      return { error, lines };
    } finally {
      write.mockRestore();
      processDue.mockRestore();
    }
  }

  it('is still written, once', async () => {
    const { error, lines } = await failedRun(
      fakeStore('2028-02-29T00:59:00Z').db
    );
    expect(error).toEqual(new Error('synthetic batch failure'));
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({
        service: 'internal-test-outbox-worker',
        pending: 1,
        oldestPendingAgeSeconds: 60
      })
    ]);
  });

  it('never hides the error of the batch when the queue cannot be read', async () => {
    const { error, lines } = await failedRun({
      collection: () => {
        throw new Error('synthetic read failure');
      }
    } as unknown as Firestore);
    expect(error).toEqual(new Error('synthetic batch failure'));
    expect(lines).toEqual([]);
  });
});
