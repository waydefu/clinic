import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import {
  evaluateCalendarPilotHealth,
  inspectCalendarPilotHealth,
  type CalendarPilotHealthStore
} from './calendar-pilot-health.js';
import { createCalendarPilotServer } from './calendar-pilot-main.js';

const NOW = '2026-09-14T01:00:00.000Z';

function fakeStore(options: {
  readonly config: Record<string, unknown> | null;
  readonly jobs?: Readonly<Record<string, number>>;
  readonly failStatus?: string;
}): CalendarPilotHealthStore {
  const jobs = options.jobs ?? {};
  return {
    collection(name: string) {
      if (name === 'calendar_pilot_configuration') {
        return {
          doc() {
            return {
              get: () =>
                Promise.resolve({
                  exists: options.config !== null,
                  data: () => options.config ?? undefined
                })
            };
          },
          where() {
            return {
              count: () => ({
                get: () => Promise.resolve({ data: () => ({ count: 0 }) })
              })
            };
          }
        };
      }
      return {
        doc() {
          return {
            get: () => Promise.resolve({ exists: false, data: () => undefined })
          };
        },
        where(_field: string, _op: string, value: unknown) {
          const status = typeof value === 'string' ? value : '';
          return {
            count: () => ({
              get: () =>
                status === options.failStatus
                  ? Promise.reject(new Error('Synthetic aggregation failure.'))
                  : Promise.resolve({
                      data: () => ({ count: jobs[status] ?? 0 })
                    })
            })
          };
        }
      };
    }
  };
}

describe('evaluateCalendarPilotHealth', () => {
  it('is ok when inbound and outbound are enabled, unexpired, and jobs are clean', () => {
    expect(
      evaluateCalendarPilotHealth({
        exists: true,
        nowUtc: NOW,
        health: 'syncing',
        expiresAt: '2026-11-28T00:00:00.000Z',
        inboundEnabled: true,
        outboundEnabled: true,
        failedJobs: 0,
        lastSuccessfulSyncAt: '2026-09-14T00:55:00.000Z'
      })
    ).toEqual({ health: 'ok', alerts: [] });
  });

  it('raises dead_letter_jobs_present only when dead-lettered jobs exist', () => {
    const input = {
      exists: true,
      nowUtc: NOW,
      health: 'syncing',
      expiresAt: '2026-11-28T00:00:00.000Z',
      inboundEnabled: true,
      outboundEnabled: true,
      failedJobs: 0,
      lastSuccessfulSyncAt: '2026-09-14T00:55:00.000Z'
    };
    expect(
      evaluateCalendarPilotHealth({ ...input, deadLetterJobs: 0 })
    ).toEqual({ health: 'ok', alerts: [] });
    expect(
      evaluateCalendarPilotHealth({ ...input, deadLetterJobs: 1 })
    ).toEqual({
      health: 'degraded',
      alerts: [{ code: 'dead_letter_jobs_present', severity: 'immediate' }]
    });
  });

  it('fails closed when the configuration document is missing', () => {
    expect(
      evaluateCalendarPilotHealth({
        exists: false,
        nowUtc: NOW,
        health: 'syncing',
        expiresAt: '2026-11-28T00:00:00.000Z',
        inboundEnabled: true,
        outboundEnabled: true,
        failedJobs: 0
      })
    ).toEqual({
      health: 'missing',
      alerts: [{ code: 'configuration_missing', severity: 'immediate' }]
    });
  });

  it('treats a past expiresAt as expired even if health is still syncing', () => {
    expect(
      evaluateCalendarPilotHealth({
        exists: true,
        nowUtc: NOW,
        health: 'syncing',
        expiresAt: '2026-09-14T00:00:00.000Z',
        inboundEnabled: true,
        outboundEnabled: true,
        failedJobs: 0
      }).health
    ).toBe('expired');
  });

  const enabled = {
    exists: true,
    nowUtc: NOW,
    health: 'syncing',
    expiresAt: '2026-11-28T00:00:00.000Z',
    inboundEnabled: true,
    outboundEnabled: true,
    failedJobs: 0,
    lastSuccessfulSyncAt: '2026-09-14T00:55:00.000Z'
  };

  it('keeps a run in progress ok while its worker lease is unexpired', () => {
    expect(
      evaluateCalendarPilotHealth({
        ...enabled,
        workerLeaseOwner: 'synthetic_owner',
        workerLeaseExpiresAt: '2026-09-14T01:03:00.000Z',
        lastSuccessfulSyncAt: '2026-09-14T00:55:00.000Z'
      })
    ).toEqual({ health: 'ok', alerts: [] });
  });

  it.each([
    { workerLeaseOwner: 'synthetic_owner', workerLeaseExpiresAt: NOW },
    {
      workerLeaseOwner: 'synthetic_owner',
      workerLeaseExpiresAt: '2026-09-14T00:59:59.000Z'
    },
    { workerLeaseOwner: 'synthetic_owner', workerLeaseExpiresAt: null },
    { workerLeaseOwner: null, workerLeaseExpiresAt: 'not-a-time' }
  ])('alerts on a worker lease held past its expiry: %j', (lease) => {
    expect(evaluateCalendarPilotHealth({ ...enabled, ...lease })).toEqual({
      health: 'degraded',
      alerts: [{ code: 'worker_lease_stuck', severity: 'immediate' }]
    });
  });

  it('alerts when the last successful sync is older than 10 minutes', () => {
    expect(
      evaluateCalendarPilotHealth({
        ...enabled,
        lastSuccessfulSyncAt: '2026-09-14T00:49:59.000Z'
      })
    ).toEqual({
      health: 'degraded',
      alerts: [{ code: 'sync_stale', severity: 'immediate' }]
    });
    expect(
      evaluateCalendarPilotHealth({
        ...enabled,
        lastSuccessfulSyncAt: '2026-09-14T00:50:00.000Z'
      })
    ).toEqual({ health: 'ok', alerts: [] });
  });

  // Source activation resets lastSuccessfulSyncAt to null; the previous
  // success is still nextScheduledSyncAt minus the 5-minute interval.
  it.each([
    {
      anchor: { nextScheduledSyncAt: '2026-09-14T00:54:59.000Z' },
      stale: true
    },
    {
      anchor: { nextScheduledSyncAt: '2026-09-14T00:55:00.000Z' },
      stale: false
    },
    { anchor: { createdAt: '2026-09-14T00:49:59.000Z' }, stale: true },
    { anchor: { createdAt: '2026-09-14T00:50:00.000Z' }, stale: false }
  ])(
    'falls back to another stored time without a last successful sync: %j',
    ({ anchor, stale }) => {
      expect(
        evaluateCalendarPilotHealth({
          ...enabled,
          lastSuccessfulSyncAt: null,
          ...anchor
        }).alerts
      ).toEqual(stale ? [{ code: 'sync_stale', severity: 'immediate' }] : []);
    }
  );

  // Without any readable time there is no proof of a success: fail closed.
  it.each([
    { lastSuccessfulSyncAt: null },
    {
      lastSuccessfulSyncAt: null,
      nextScheduledSyncAt: null,
      createdAt: null
    },
    {
      lastSuccessfulSyncAt: 'not-a-time',
      nextScheduledSyncAt: 'not-a-time',
      createdAt: 1_757_811_600_000
    }
  ])('alerts when no stored time proves a recent sync: %j', (anchors) => {
    expect(
      evaluateCalendarPilotHealth({ ...enabled, ...anchors }).alerts
    ).toEqual([{ code: 'sync_stale', severity: 'immediate' }]);
  });
});

describe('inspectCalendarPilotHealth', () => {
  const healthyConfiguration = {
    health: 'healthy',
    expiresAt: '2028-03-01T00:00:00Z',
    inboundEnabled: true,
    outboundEnabled: true
  };

  it.each([
    '2026-02-30T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:00:00',
    '2026-01-01T08:00:00+08:00',
    'Jan 1 2026 GMT'
  ])('rejects clock %s before reading configuration or outbox', async (now) => {
    const store = fakeStore({ config: healthyConfiguration });
    const collection = vi.spyOn(store, 'collection');
    await expect(inspectCalendarPilotHealth(store, now)).rejects.toThrow(/UTC/);
    expect(collection).not.toHaveBeenCalled();
  });

  it.each(['2028-02-29T00:00:00Z', '2028-02-29T00:00:00.123456789Z'])(
    'accepts leap-day clock %s',
    async (now) => {
      await expect(
        inspectCalendarPilotHealth(
          fakeStore({
            config: {
              ...healthyConfiguration,
              lastSuccessfulSyncAt: '2028-02-29T00:00:00Z'
            }
          }),
          now
        )
      ).resolves.toMatchObject({ health: 'ok', alerts: [] });
    }
  );

  it('serves HTTP 503 for a rejected clock without database access or a drain', async () => {
    const store = fakeStore({ config: healthyConfiguration });
    const collection = vi.spyOn(store, 'collection');
    const run = vi.fn(() => Promise.resolve());
    const server = createCalendarPilotServer({
      run,
      inspect: () => inspectCalendarPilotHealth(store, '2026-02-30T00:00:00Z')
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const address = server.address();
      if (address === null || typeof address === 'string')
        throw new Error('Expected a loopback TCP address.');
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        error: 'worker_unavailable'
      });
      expect(collection).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  });

  it.each([
    { health: 'unknown' },
    { expiresAt: '2030-02-30T00:00:00Z' },
    { inboundEnabled: 'true' },
    { schemaVersion: 2 }
  ])(
    'rejects malformed stored configuration without an ok result',
    async (invalid) => {
      await expect(
        inspectCalendarPilotHealth(
          fakeStore({
            config: {
              health: 'healthy',
              expiresAt: '2026-11-28T00:00:00.000Z',
              inboundEnabled: true,
              outboundEnabled: true,
              ...invalid
            }
          }),
          NOW
        )
      ).rejects.toThrow('Unreadable CAL-PILOT record.');
    }
  );

  it('keeps missing configuration distinct from unreadable data', async () => {
    await expect(
      inspectCalendarPilotHealth(fakeStore({ config: null }), NOW)
    ).resolves.toMatchObject({ health: 'missing' });
  });

  it('reads only configuration and outbox status counts', async () => {
    const inspection = await inspectCalendarPilotHealth(
      fakeStore({
        config: {
          health: 'degraded',
          expiresAt: '2026-11-28T00:00:00.000Z',
          inboundEnabled: true,
          outboundEnabled: true,
          lastSuccessfulSyncAt: '2026-09-14T00:55:00.000Z'
        },
        jobs: { pending: 2, processing: 1, failed: 3 }
      }),
      NOW
    );
    expect(inspection).toEqual({
      health: 'degraded',
      inboundEnabled: true,
      outboundEnabled: true,
      snapshot: { pending: 2, processing: 1, failed: 3, deadLetter: 0 },
      alerts: [
        { code: 'sync_degraded', severity: 'immediate' },
        { code: 'failed_jobs_present', severity: 'immediate' }
      ]
    });
  });

  it('reads the worker lease and last successful sync from configuration', async () => {
    const inspection = await inspectCalendarPilotHealth(
      fakeStore({
        config: {
          health: 'syncing',
          expiresAt: '2026-11-28T00:00:00.000Z',
          inboundEnabled: true,
          outboundEnabled: true,
          workerLeaseOwner: 'synthetic_owner',
          workerLeaseExpiresAt: '2026-09-14T00:30:00.000Z',
          lastSuccessfulSyncAt: '2026-09-14T00:20:00.000Z'
        }
      }),
      NOW
    );
    expect(inspection.alerts).toEqual([
      { code: 'worker_lease_stuck', severity: 'immediate' },
      { code: 'sync_stale', severity: 'immediate' }
    ]);
  });

  it('reads the fallback sync anchors from configuration', async () => {
    const inspection = await inspectCalendarPilotHealth(
      fakeStore({
        config: {
          health: 'syncing',
          expiresAt: '2026-11-28T00:00:00.000Z',
          inboundEnabled: true,
          outboundEnabled: true,
          lastSuccessfulSyncAt: null,
          nextScheduledSyncAt: null,
          createdAt: '2026-09-14T00:30:00.000Z'
        }
      }),
      NOW
    );
    expect(inspection.alerts).toEqual([
      { code: 'sync_stale', severity: 'immediate' }
    ]);
  });

  it('counts dead-lettered jobs and raises dead_letter_jobs_present', async () => {
    const inspection = await inspectCalendarPilotHealth(
      fakeStore({
        config: {
          ...healthyConfiguration,
          lastSuccessfulSyncAt: '2026-09-14T00:55:00.000Z'
        },
        jobs: { dead_letter: 2 }
      }),
      NOW
    );
    expect(inspection).toEqual({
      health: 'degraded',
      inboundEnabled: true,
      outboundEnabled: true,
      snapshot: { pending: 0, processing: 0, failed: 0, deadLetter: 2 },
      alerts: [{ code: 'dead_letter_jobs_present', severity: 'immediate' }]
    });
  });

  it.each(['pending', 'processing', 'failed', 'dead_letter'])(
    'fails closed if the %s aggregate fails',
    async (failStatus) => {
      await expect(
        inspectCalendarPilotHealth(
          fakeStore({ config: healthyConfiguration, failStatus }),
          NOW
        )
      ).rejects.toThrow('Synthetic aggregation failure.');
    }
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
    'rejects an invalid aggregate count %s',
    async (count) => {
      await expect(
        inspectCalendarPilotHealth(
          fakeStore({ config: healthyConfiguration, jobs: { failed: count } }),
          NOW
        )
      ).rejects.toThrow('Unreadable CAL-PILOT job counts.');
    }
  );

  it('does not import the Google Calendar adapter or watch controller', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./calendar-pilot-health.ts', import.meta.url)),
      'utf8'
    );
    expect(source).not.toMatch(
      /google-calendar|google-sync-client|watch-channel/
    );
  });
});
