import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error — the gate's helpers are plain ESM without declarations.
import { matchesLoggingFilter } from '../../../scripts/logging-filter.mjs';
// prettier-ignore
// @ts-expect-error — the gate's helpers are plain ESM without declarations.
import { parseTerraformLoggingMetricFilters } from '../../../scripts/wp-b4-alert-definitions.mjs';
import { createBackupWatch, type BackupWatch } from './backup-watch.js';
import { InMemoryCalendar } from './calendar-port.js';
import { createInternalTestOutboxServer } from './internal-test-outbox-main.js';
import {
  createInternalTestOutboxRuntime,
  type InternalTestOutboxRuntime
} from './internal-test-outbox-runtime.js';

/**
 * The lines the worker really writes, held against the filters Terraform
 * really declares: what one minute of the worker does to each alert.
 */
const FILTERS = parseTerraformLoggingMetricFilters(
  readFileSync(
    new URL('../../../infra/terraform/wp-b4-alerting/main.tf', import.meta.url),
    'utf8'
  )
) as Map<string, string>;

const PRIVATE = 'synthetic private detail';
const EMPTY = {
  pending: 0,
  inProgress: 0,
  deadLettered: 0,
  oldestPendingAgeSeconds: 0
};
const DRAINED = {
  summary: { claimed: 0, completed: 0, retried: 0, deadLettered: 0 },
  snapshot: EMPTY,
  alerts: [],
  attemptFailRate10m: 0
};

afterEach(() => vi.restoreAllMocks());

/** Calls the drain once; returns the status and the metrics its lines feed. */
async function drain(
  runtime: Partial<InternalTestOutboxRuntime>,
  options: { processingEnabled?: boolean; backupWatch?: BackupWatch } = {}
) {
  const written: string[] = [];
  const record = (line: unknown) => {
    written.push(String(line));
    return true;
  };
  vi.spyOn(console, 'error').mockImplementation(record);
  vi.spyOn(console, 'warn').mockImplementation(record);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(record);
  const server = createInternalTestOutboxServer(
    {
      calendar: new InMemoryCalendar(),
      calendarReady: () => Promise.resolve(),
      inspect: () => Promise.reject(new Error(PRIVATE)),
      run: () => Promise.resolve(DRAINED),
      ...runtime
    },
    options
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const { status } = await fetch(
      `http://127.0.0.1:${port}/tasks/outbox-drain`,
      { method: 'POST' }
    );
    expect(written.join()).not.toContain(PRIVATE);
    const entries = written.map((line) => ({
      jsonPayload: JSON.parse(line) as unknown
    }));
    return {
      status,
      counted: [...FILTERS]
        .flatMap(([metric, filter]) =>
          entries
            .filter((entry) => matchesLoggingFilter(filter, entry) as boolean)
            .map(() => metric)
        )
        .sort()
    };
  } finally {
    stdout.mockRestore();
    server.close();
    await once(server, 'close');
  }
}

const HEARTBEAT = 'wp-b4-outbox-heartbeat';
const watch = (listed: 'recent' | 'none' | 'unreadable') =>
  createBackupWatch({
    databaseId: '(default)',
    listBackups: () =>
      listed === 'unreadable'
        ? Promise.reject(new Error(PRIVATE))
        : Promise.resolve(
            listed === 'none'
              ? []
              : [
                  {
                    database: 'projects/synthetic-project/databases/(default)',
                    state: 'READY',
                    snapshotAtMs: Date.now()
                  }
                ]
          )
  });

describe('worker lines and the WP-B4 alert conditions', () => {
  it('beats once for a drain that worked, and sets off nothing', async () => {
    await expect(drain({}, { backupWatch: watch('recent') })).resolves.toEqual({
      status: 200,
      counted: [HEARTBEAT]
    });
  });

  it('keeps beating through a maintenance pause, and sets off nothing', async () => {
    const runtime = createInternalTestOutboxRuntime({
      db: {} as Firestore,
      maintenanceControl: new SharedMaintenanceControl(() =>
        Promise.resolve({
          underMaintenance: true,
          expiresAtUtc: '2099-01-01T00:00:00Z'
        })
      )
    });
    await expect(
      drain(runtime, { backupWatch: watch('recent') })
    ).resolves.toEqual({ status: 503, counted: [HEARTBEAT] });
  });

  it('keeps beating while processing is switched off for a rollback', async () => {
    await expect(drain({}, { processingEnabled: false })).resolves.toEqual({
      status: 503,
      counted: [HEARTBEAT]
    });
  });

  it('counts a drain that failed as a server error', async () => {
    await expect(
      drain({ run: () => Promise.reject(new Error(PRIVATE)) })
    ).resolves.toEqual({
      status: 503,
      counted: ['wp-b4-http-5xx', HEARTBEAT]
    });
  });

  it.each(['none', 'unreadable'] as const)(
    'counts a backup failure when the backup list is %s, pause or not',
    async (listed) => {
      const backupWatch = watch(listed);
      const counted = ['wp-b4-backup-failure', HEARTBEAT];
      // Every drain, so that the alert stays open while the backup is missing.
      for (let minute = 0; minute < 2; minute += 1)
        await expect(drain({}, { backupWatch })).resolves.toEqual({
          status: 200,
          counted
        });
      await expect(
        drain({}, { backupWatch, processingEnabled: false })
      ).resolves.toEqual({ status: 503, counted });
    }
  );

  it('writes nothing for a drain that never ends', async () => {
    const written: unknown[] = [];
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((line) => {
        written.push(line);
        return true;
      });
    const server = createInternalTestOutboxServer({
      calendar: new InMemoryCalendar(),
      calendarReady: () => Promise.resolve(),
      inspect: () => Promise.reject(new Error(PRIVATE)),
      run: () => new Promise(() => undefined)
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      await expect(
        fetch(`http://127.0.0.1:${port}/tasks/outbox-drain`, {
          method: 'POST',
          signal: AbortSignal.timeout(100)
        })
      ).rejects.toThrow();
      expect(written).toEqual([]);
    } finally {
      stdout.mockRestore();
      server.closeAllConnections();
      server.close();
    }
  });
});
