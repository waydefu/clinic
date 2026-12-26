import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import type { Firestore } from 'firebase-admin/firestore';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import { InMemoryCalendar } from './calendar-port.js';
import { FirestoreCalendarTitleSource } from './calendar-title-source.js';
import { GoogleCalendarClient } from './google-calendar.js';
import {
  createInternalTestOutboxServer,
  internalTestOutboxRuntimeOptions
} from './internal-test-outbox-main.js';
import {
  assertInternalTestOutboxBootAllowed,
  type InternalTestOutboxRuntime
} from './internal-test-outbox-runtime.js';

function http(
  port: number,
  path: string,
  method: 'GET' | 'POST'
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk as Buffer));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

const EMPTY_SNAPSHOT = {
  pending: 0,
  inProgress: 0,
  deadLettered: 0,
  oldestPendingAgeSeconds: 0
};

const NOOP_CALENDAR_READY = () => Promise.resolve();

describe('internal-test outbox HTTP surface', () => {
  it('serves health and outbox-drain, and 404s a watch path', async () => {
    const runtime = {
      calendar: {},
      calendarReady: NOOP_CALENDAR_READY,
      inspect: () =>
        Promise.resolve({
          snapshot: EMPTY_SNAPSHOT,
          alerts: []
        }),
      run: () =>
        Promise.resolve({
          summary: { claimed: 0, completed: 0, retried: 0, deadLettered: 0 },
          snapshot: EMPTY_SNAPSHOT,
          alerts: [],
          attemptFailRate10m: 0
        })
    };
    const server = createInternalTestOutboxServer(runtime);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const live = await http(port, '/live', 'GET');
      expect(live.status).toBe(200);
      expect(JSON.parse(live.body)).toEqual({
        service: 'internal-test-outbox-worker',
        status: 'ok'
      });
      const health = await http(port, '/health', 'GET');
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual({
        service: 'internal-test-outbox-worker',
        status: 'ok',
        snapshot: EMPTY_SNAPSHOT,
        alerts: [],
        processingEnabled: true
      });
      const drain = await http(port, '/tasks/outbox-drain', 'POST');
      expect(drain.status).toBe(200);
      const watch = await http(port, '/calendar-watch', 'POST');
      expect(watch.status).toBe(404);
      expect(JSON.parse(watch.body)).toEqual({ error: 'not_found' });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('reports degraded health when SLO inspection has an immediate alert', async () => {
    const runtime = {
      calendar: {},
      calendarReady: NOOP_CALENDAR_READY,
      inspect: () =>
        Promise.resolve({
          snapshot: { ...EMPTY_SNAPSHOT, deadLettered: 1 },
          alerts: [{ code: 'dead_letter_present', severity: 'immediate' }],
          attemptFailRate10m: 0
        }),
      run: () => Promise.reject(new Error('drain must not run for health'))
    };
    const server = createInternalTestOutboxServer(runtime);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const health = await http(port, '/health', 'GET');
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual({
        service: 'internal-test-outbox-worker',
        status: 'degraded',
        snapshot: { ...EMPTY_SNAPSHOT, deadLettered: 1 },
        alerts: [{ code: 'dead_letter_present', severity: 'immediate' }],
        processingEnabled: true,
        attemptFailRate10m: 0
      });
      const ready = await http(port, '/ready', 'GET');
      expect(ready.status).toBe(503);
      expect(JSON.parse(ready.body).status).toBe('degraded');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('keeps health ok for a weekday fail-rate alert and forwards the rate', async () => {
    const runtime = {
      calendar: {},
      calendarReady: NOOP_CALENDAR_READY,
      inspect: () =>
        Promise.resolve({
          snapshot: EMPTY_SNAPSHOT,
          alerts: [{ code: 'calendar_attempt_fail_rate', severity: 'weekday' }],
          attemptFailRate10m: 0.25
        }),
      run: () => Promise.reject(new Error('drain must not run for health'))
    };
    const server = createInternalTestOutboxServer(runtime);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const health = await http(port, '/health', 'GET');
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({
        status: 'ok',
        attemptFailRate10m: 0.25,
        alerts: [{ code: 'calendar_attempt_fail_rate', severity: 'weekday' }]
      });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('refuses boot on the forbidden staging project and without the emulator', () => {
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-staging',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      })
    ).toThrow(/forbidden staging project/);
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01'
      })
    ).toThrow(/FIRESTORE_EMULATOR_HOST/);
  });

  it('allows emulator boot off the forbidden project', () => {
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        GOOGLE_CLOUD_PROJECT: 'beauessence-appointment-local',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      })
    ).not.toThrow();
  });

  it('allows isolated cloud boot only with CLOUD_ADC, a calendar id, and a source SHA', () => {
    const cloud = {
      INTERNAL_TEST_OUTBOX_EXECUTION: 'cloud',
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      INTERNAL_TEST_OUTBOX_PROCESSING_ENABLED: 'true',
      GOOGLE_CALENDAR_INTEGRATION_MODE: 'test',
      GOOGLE_CALENDAR_AUTH: 'CLOUD_ADC',
      GOOGLE_CALENDAR_ID: 'synthetic-calendar-id',
      INTERNAL_TEST_SOURCE_SHA: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    };
    expect(() => assertInternalTestOutboxBootAllowed(cloud)).not.toThrow();
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        ...cloud,
        GOOGLE_CALENDAR_INTEGRATION_MODE: 'production'
      })
    ).toThrow(/production/);
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        ...cloud,
        GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"x"}'
      })
    ).toThrow(/GOOGLE_SERVICE_ACCOUNT_JSON/);
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        ...cloud,
        GOOGLE_APPLICATION_CREDENTIALS: '/var/secrets/key.json'
      })
    ).toThrow(/GOOGLE_APPLICATION_CREDENTIALS/);
    expect(() =>
      assertInternalTestOutboxBootAllowed({
        INTERNAL_TEST_OUTBOX_EXECUTION: 'cloud',
        GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01'
      })
    ).toThrow(/CLOUD_ADC|PROCESSING_ENABLED|GOOGLE_CALENDAR/);
  });

  it('keeps the runtime calendar-port injectable and does not enable watch', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./internal-test-outbox-main.ts', import.meta.url)),
      'utf8'
    );
    const runtime = readFileSync(
      fileURLToPath(
        new URL('./internal-test-outbox-runtime.ts', import.meta.url)
      ),
      'utf8'
    );
    expect(runtime).not.toMatch(/google-calendar/);
    expect(source).toMatch(/createCalendarPort/);
    expect(source).not.toMatch(/CalendarWatch|events\.watch/);
  });

  it('fails /ready closed when Calendar access is unavailable', async () => {
    const runtime = {
      calendar: {},
      calendarReady: () =>
        Promise.reject(new Error('Calendar access token was empty.')),
      inspect: () =>
        Promise.resolve({
          snapshot: EMPTY_SNAPSHOT,
          alerts: []
        }),
      run: () => Promise.reject(new Error('drain must not run for ready'))
    };
    const server = createInternalTestOutboxServer(runtime);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const health = await http(port, '/health', 'GET');
      expect(health.status).toBe(200);
      const ready = await http(port, '/ready', 'GET');
      expect(ready.status).toBe(503);
      expect(JSON.parse(ready.body)).toEqual({ error: 'calendar_unavailable' });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('refuses drain when processing is disabled for rollback', async () => {
    const runtime = {
      calendar: {},
      calendarReady: NOOP_CALENDAR_READY,
      inspect: () =>
        Promise.resolve({
          snapshot: EMPTY_SNAPSHOT,
          alerts: []
        }),
      run: () => Promise.reject(new Error('drain must not run'))
    };
    const server = createInternalTestOutboxServer(runtime, {
      processingEnabled: false
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const drain = await http(port, '/tasks/outbox-drain', 'POST');
      expect(drain.status).toBe(503);
      expect(JSON.parse(drain.body)).toEqual({ error: 'processing_disabled' });
    } finally {
      server.close();
      await once(server, 'close');
    }
  });
});

describe('internal-test outbox production wiring', () => {
  // Only the shared switch is stored: a control that reads anything else, or
  // nothing, does not answer `open`.
  const db = {
    doc: (path: string) => ({
      get: () =>
        Promise.resolve({
          data: () =>
            path === 'platform_controls/maintenance'
              ? {
                  underMaintenance: false,
                  expiresAtUtc: '2999-01-01T00:00:00.000Z'
                }
              : undefined
        })
    })
  } as unknown as Firestore;

  it('gives the cloud worker titles, calendar reads and takeover', async () => {
    const calendar = new GoogleCalendarClient({
      calendarId: 'synthetic-calendar-id',
      getAccessToken: () => Promise.resolve('synthetic-token')
    });
    const options = internalTestOutboxRuntimeOptions(db, calendar, 'cloud');
    expect(options.db).toBe(db);
    expect(options.calendar).toBe(calendar);
    expect(options.titleSource).toBeInstanceOf(FirestoreCalendarTitleSource);
    expect(options.readCalendar).toBe(calendar);
    expect(options.takeover).toEqual({
      calendarId: 'synthetic-calendar-id',
      port: calendar
    });
    expect(options.maintenanceControl).toBeInstanceOf(SharedMaintenanceControl);
    await expect(options.maintenanceControl?.readState()).resolves.toBe('open');
  });

  it('gives the emulator worker none of the three', async () => {
    const calendar = new InMemoryCalendar();
    const options = internalTestOutboxRuntimeOptions(db, calendar, 'emulator');
    expect(Object.keys(options).sort()).toEqual([
      'calendar',
      'db',
      'maintenanceControl'
    ]);
    expect(options.calendar).toBe(calendar);
    expect(options.maintenanceControl).toBeInstanceOf(SharedMaintenanceControl);
    await expect(options.maintenanceControl?.readState()).resolves.toBe('open');
  });
});

describe('internal-test outbox response contract admission', () => {
  it('answers 500 with no payload when the drain output has an extra field', async () => {
    const runtime = {
      calendar: {},
      calendarReady: NOOP_CALENDAR_READY,
      inspect: () => Promise.reject(new Error('inspect must not run')),
      run: () =>
        Promise.resolve({
          summary: { claimed: 0, completed: 0, retried: 0, deadLettered: 0 },
          snapshot: EMPTY_SNAPSHOT,
          alerts: [],
          attemptFailRate10m: 0,
          unexpectedEmail: 'synthetic-contact@example.invalid'
        })
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = createInternalTestOutboxServer(runtime);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const drain = await http(port, '/tasks/outbox-drain', 'POST');
      expect(drain.status).toBe(500);
      expect(drain.body).toBe('');
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const raw = String(errorSpy.mock.calls[0]![0]);
      expect(JSON.parse(raw)).toEqual({
        severity: 'ERROR',
        service: 'internal-test-outbox-worker',
        event: 'response_contract_mismatch',
        route: '/tasks/outbox-drain',
        errorCode: 'response_contract_mismatch'
      });
      expect(raw).not.toContain('example.invalid');
    } finally {
      errorSpy.mockRestore();
      server.close();
      await once(server, 'close');
    }
  });
});

describe('internal-test outbox failure lines', () => {
  const PRIVATE = 'synthetic private detail';
  const fail = () => Promise.reject(new Error(PRIVATE));
  const control = (state: unknown) =>
    new SharedMaintenanceControl(() => Promise.resolve(state));
  const paused = control({
    underMaintenance: true,
    expiresAtUtc: '2099-01-01T00:00:00Z'
  });

  /** One request against a worker; returns the answer and every line logged. */
  async function lines(
    runtime: Partial<InternalTestOutboxRuntime>,
    path: string,
    method: 'GET' | 'POST',
    processingEnabled = true
  ) {
    const logged: string[] = [];
    const record = (line: unknown) => void logged.push(String(line));
    const spies = [
      vi.spyOn(console, 'error').mockImplementation(record),
      vi.spyOn(console, 'warn').mockImplementation(record)
    ];
    const server = createInternalTestOutboxServer(
      {
        calendar: new InMemoryCalendar(),
        calendarReady: NOOP_CALENDAR_READY,
        inspect: fail,
        run: fail,
        ...runtime
      },
      { processingEnabled }
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const answer = await http(port, path, method);
      expect(logged.join()).not.toContain(PRIVATE);
      return {
        status: answer.status,
        logged: logged.map((line) => JSON.parse(line) as unknown)
      };
    } finally {
      for (const spy of spies) spy.mockRestore();
      server.close();
      await once(server, 'close');
    }
  }

  const line = (route: string, errorCode: string, severity = 'ERROR') => ({
    severity,
    service: 'internal-test-outbox-worker',
    event: 'request_failed',
    route,
    errorCode
  });

  it.each([
    ['/tasks/outbox-drain', 'POST'],
    ['/health', 'GET'],
    ['/ready', 'GET'],
    ['/calendar/invariants', 'POST']
  ] as const)('writes one line when %s fails', async (route, method) => {
    await expect(
      lines({ checkInvariants: fail }, route, method)
    ).resolves.toEqual({
      status: 503,
      logged: [line(route, 'INTERNAL_ERROR')]
    });
  });

  it.each([
    ['/tasks/outbox-drain', 'POST'],
    ['/ready', 'GET']
  ] as const)(
    'gives a chosen maintenance pause its own code on %s',
    async (route, method) => {
      const refused = () => paused.assertAvailable();
      await expect(
        lines(
          {
            maintenanceControl: paused,
            calendarReady: refused,
            run: () => refused().then(fail)
          },
          route,
          method
        )
      ).resolves.toEqual({
        status: 503,
        logged: [line(route, 'maintenance_unavailable', 'WARNING')]
      });
    }
  );

  it.each([
    ['missing', undefined],
    [
      'expired',
      { underMaintenance: false, expiresAtUtc: '2020-01-01T00:00:00Z' }
    ]
  ])(
    'still reports an error when the maintenance control is %s',
    async (_name, state) => {
      const maintenanceControl = control(state);
      await expect(
        lines(
          {
            maintenanceControl,
            run: () => maintenanceControl.assertAvailable().then(fail)
          },
          '/tasks/outbox-drain',
          'POST'
        )
      ).resolves.toMatchObject({
        logged: [line('/tasks/outbox-drain', 'INTERNAL_ERROR')]
      });
    }
  );

  it.each([
    ['/tasks/outbox-drain', 'POST'],
    ['/ready', 'GET']
  ] as const)(
    'reports another failure on %s as an error even if a pause is now on',
    async (route, method) => {
      await expect(
        lines({ maintenanceControl: paused }, route, method)
      ).resolves.toMatchObject({ logged: [line(route, 'INTERNAL_ERROR')] });
    }
  );

  it('does not take a failed health read for the pause that is on', async () => {
    await expect(
      lines({ maintenanceControl: paused }, '/health', 'GET')
    ).resolves.toMatchObject({ logged: [line('/health', 'INTERNAL_ERROR')] });
  });

  it('names an unavailable calendar, a missing reader and a stopped worker', async () => {
    await expect(
      lines(
        {
          calendarReady: () =>
            Promise.reject(new Error('Calendar access token was empty.'))
        },
        '/ready',
        'GET'
      )
    ).resolves.toMatchObject({
      logged: [line('/ready', 'calendar_unavailable')]
    });
    await expect(
      lines({}, '/calendar/invariants', 'POST')
    ).resolves.toMatchObject({
      logged: [line('/calendar/invariants', 'calendar_read_unavailable')]
    });
    await expect(
      lines({}, '/tasks/outbox-drain', 'POST', false)
    ).resolves.toMatchObject({
      logged: [line('/tasks/outbox-drain', 'processing_disabled', 'WARNING')]
    });
  });
});
