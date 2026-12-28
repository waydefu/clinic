import { afterEach, describe, expect, it, vi } from 'vitest';
import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import type { OperationalHealthInput } from '@beauessence/domain';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import {
  APPOINTMENT_AUTHENTICATOR,
  type AppointmentAuthenticator
} from './appointments/appointment.controller.js';
import { CALENDAR_PILOT_COOKIE } from './auth/calendar-pilot-session.js';
import {
  DATABASE_CHECK_TIMEOUT_MS,
  HealthController,
  STAFF_CHECK_TIMEOUT_MS
} from './health.controller.js';
import { InternalTestBookingAuthenticator } from './internal-test-booking/internal-test-booking.authenticator.js';
import { createApplication } from './main.js';
import {
  AuthenticationRequiredError,
  ServiceUnavailableError
} from './platform/errors/api-error.js';
import { ApiExceptionFilter } from './platform/errors/api-exception.filter.js';
import { API_CLOUD_ALWAYS_REQUIRED_ENV } from './platform/runtime/c1-required-config.js';
import {
  ControlledMaintenanceGate,
  MAINTENANCE_GATE,
  type MaintenanceGate
} from './platform/runtime/maintenance-gate.js';
import { InMemoryDurableRateLimitStore } from './platform/runtime/durable-rate-limit-store.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from './platform/runtime/wp-b2-rate-limiter.js';
import {
  OPERATIONAL_HEALTH_PROBE,
  StaticOperationalHealthProbe
} from './platform/runtime/operational-health.js';

const BASE: OperationalHealthInput = {
  processAlive: true,
  firestore: 'ok',
  calendarAdapter: 'ok',
  requiredConfigPresent: true,
  bookingGateEnabled: false,
  outboxDeadLetterCount: 0,
  outboxOldestAgeSeconds: 0,
  candidateBacklog: 0,
  calendarSyncStale: false,
  calendarGoneRecoveryNeeded: false,
  backupFailed: false,
  iamAlertIntegrated: true,
  workerDegraded: false
};

const STAFF = { cookie: `${CALENDAR_PILOT_COOKIE}=synthetic-session` };

const signInStaff = () =>
  Promise.resolve({ actorId: 'synthetic-staff', actorRole: 'manager' });
const staffAuthenticator: AppointmentAuthenticator = {
  authenticate: signInStaff
};

async function boot(
  input?: OperationalHealthInput,
  authenticator: AppointmentAuthenticator | null = staffAuthenticator,
  gate?: MaintenanceGate
): Promise<NestFastifyApplication> {
  // Nothing is exported, as in the booking module that provides these.
  @Module({
    providers:
      authenticator === null
        ? []
        : [
            { provide: APPOINTMENT_AUTHENTICATOR, useValue: authenticator },
            {
              provide: WP_B2_RATE_LIMITER,
              useValue: new WpB2RateLimiter(new InMemoryDurableRateLimitStore())
            }
          ]
  })
  class AuthenticationTestModule {}

  @Module({
    imports: [AuthenticationTestModule],
    controllers: [HealthController],
    providers: [
      ...(input === undefined
        ? []
        : [
            {
              provide: OPERATIONAL_HEALTH_PROBE,
              useValue: new StaticOperationalHealthProbe(input)
            }
          ]),
      ...(gate === undefined
        ? []
        : [{ provide: MAINTENANCE_GATE, useValue: gate }]),
      { provide: APP_FILTER, useClass: ApiExceptionFilter }
    ]
  })
  class HealthTestModule {}

  const app = await NestFactory.create<NestFastifyApplication>(
    HealthTestModule,
    new FastifyAdapter({ logger: false }),
    { logger: false }
  );
  app.setGlobalPrefix('v1');
  await app.init();
  return app;
}

describe('GET /v1/health', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('returns the versioned API health contract', async () => {
    app = await createApplication();
    await app.init();

    const response = await app.inject({ method: 'GET', url: '/v1/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ service: 'api', status: 'ok' });
  });

  it('refuses POST /v1/bookings while the IP-001 internal-test gate is closed', async () => {
    app = await createApplication();
    await app.init();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/bookings'
    });

    expect(response.statusCode).toBe(503);
  });
});

describe('liveness, readiness and operational health', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('keeps live 200 and ready 200 when only dead-letter is present', async () => {
    app = await boot({ ...BASE, outboxDeadLetterCount: 1 });
    const live = await app.inject({ method: 'GET', url: '/v1/health/live' });
    const ready = await app.inject({ method: 'GET', url: '/v1/health/ready' });
    const operational = await app.inject({
      method: 'GET',
      url: '/v1/health/operational',
      headers: STAFF
    });
    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(200);
    expect(operational.statusCode).toBe(200);
    expect(operational.json()).toMatchObject({
      service: 'api',
      status: 'degraded',
      liveness: 'alive',
      readiness: 'ready'
    });
    expect(operational.json().firingAlerts).toContain('outbox_dead_letter');
  });

  it('returns 503 on ready when Firestore is unavailable', async () => {
    app = await boot({ ...BASE, firestore: 'unavailable' });
    const live = await app.inject({ method: 'GET', url: '/v1/health/live' });
    const ready = await app.inject({ method: 'GET', url: '/v1/health/ready' });
    const operational = await app.inject({
      method: 'GET',
      url: '/v1/health/operational',
      headers: STAFF
    });
    expect(live.statusCode).toBe(200);
    expect(ready.statusCode).toBe(503);
    expect(operational.statusCode).toBe(200);
    expect(operational.json().status).toBe('unhealthy');
  });

  it('degrades on Calendar unavailability, stale sync and missing IAM integration', async () => {
    app = await boot({
      ...BASE,
      calendarAdapter: 'unavailable',
      calendarSyncStale: true,
      calendarGoneRecoveryNeeded: true,
      iamAlertIntegrated: false,
      workerDegraded: true
    });
    const ready = await app.inject({ method: 'GET', url: '/v1/health/ready' });
    const operational = await app.inject({
      method: 'GET',
      url: '/v1/health/operational',
      headers: STAFF
    });
    expect(ready.statusCode).toBe(200);
    expect(operational.json().status).toBe('degraded');
  });

  it('returns 503 on ready when required config is missing', async () => {
    app = await boot({ ...BASE, requiredConfigPresent: false });
    const ready = await app.inject({ method: 'GET', url: '/v1/health/ready' });
    expect(ready.statusCode).toBe(503);
  });

  it('reports a disabled booking gate without failing readiness', async () => {
    app = await boot({ ...BASE, bookingGateEnabled: false });
    const ready = await app.inject({ method: 'GET', url: '/v1/health/ready' });
    const operational = await app.inject({
      method: 'GET',
      url: '/v1/health/operational',
      headers: STAFF
    });
    expect(ready.statusCode).toBe(200);
    expect(operational.json().status).toBe('healthy');
    expect(
      operational
        .json()
        .checks.find((check: { id: string }) => check.id === 'booking_gate')
        ?.status
    ).toBe('disabled');
  });
});

describe('readiness asks the database', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await app?.close();
    app = undefined;
  });

  /** The application as it is served, over a synthetic pause switch. */
  const answers = async (read: () => Promise<unknown>) => {
    app = await createApplication(new SharedMaintenanceControl(read));
    await app.init();
    const get = async (path: string) =>
      (await app!.inject({ method: 'GET', url: `/v1/health${path}` }))
        .statusCode;
    return { get };
  };
  const control = (underMaintenance: boolean) => () =>
    Promise.resolve({
      underMaintenance,
      expiresAtUtc: '2099-01-01T00:00:00.000Z'
    });

  it('is not ready while the database refuses to be read', async () => {
    const { get } = await answers(() =>
      Promise.reject(
        Object.assign(new Error('7 PERMISSION_DENIED'), { code: 7 })
      )
    );
    expect(await get('/ready')).toBe(503);
    // Cloud Run restarts on these two: they must not follow the database.
    expect(await get('/live')).toBe(200);
    expect(await get('')).toBe(200);
    const operational = await app!.inject({
      method: 'GET',
      url: '/v1/health/operational'
    });
    expect(operational.json()).toMatchObject({
      status: 'unhealthy',
      readiness: 'not_ready'
    });
  });

  it('is not ready when the database does not answer in time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { get } = await answers(() => new Promise(() => undefined));
    const answer = get('/ready');
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(DATABASE_CHECK_TIMEOUT_MS);
    expect(await answer).toBe(503);
  });

  it('does not blame the database for a switch whose window has ended', async () => {
    const { get } = await answers(() =>
      Promise.resolve({
        underMaintenance: false,
        expiresAtUtc: '2020-01-01T00:00:00.000Z'
      })
    );
    // Every other route refuses, so this one may not say it is ready.
    expect(await get('/ready')).toBe(503);
    const input = await boot(
      undefined,
      staffAuthenticator,
      new ControlledMaintenanceGate(
        new SharedMaintenanceControl(() => Promise.resolve(undefined))
      )
    );
    const { checks } = (
      await input.inject({
        method: 'GET',
        url: '/v1/health/operational',
        headers: STAFF
      })
    ).json<{ checks: { id: string; status: string }[] }>();
    await input.close();
    expect(checks).toContainEqual({ id: 'firestore', status: 'ok' });
    expect(checks).toContainEqual({
      id: 'required_config',
      status: 'unhealthy'
    });
  });

  it('is not ready once the end date of booking has passed', async () => {
    for (const [name, value] of Object.entries({
      ...Object.fromEntries(
        API_CLOUD_ALWAYS_REQUIRED_ENV.map((name) => [name, `set_${name}`])
      ),
      GOOGLE_CLOUD_PROJECT: 'beauessence-clinic-stg-c1a01',
      CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN:
        'beauessence-clinic-stg-c1a01.web.app',
      INTERNAL_TEST_BOOKING_ENABLED: 'true',
      INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC: '2020-01-01T00:00:00Z',
      FIRESTORE_EMULATOR_HOST: '',
      TRUSTED_PROXY_HOPS: '2'
    }))
      vi.stubEnv(name, value);
    const { get } = await answers(control(false));
    expect(await get('/ready')).toBe(503);
    vi.stubEnv('INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC', '2099-01-01T00:00:00Z');
    expect(await get('/ready')).toBe(200);
  });

  it.each([
    ['open', false],
    ['paused on purpose', true]
  ])('is ready while booking is %s', async (_name, paused) => {
    const { get } = await answers(control(paused));
    expect(await get('/ready')).toBe(200);
  });
});

describe('who sees the operational details', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  const operational = (headers: Record<string, string> = {}) =>
    app!.inject({
      method: 'GET',
      url: '/v1/health/operational',
      headers
    });
  const SUMMARY = {
    service: 'api',
    status: 'degraded',
    liveness: 'alive',
    readiness: 'ready'
  };
  const WITHHELD = { ...SUMMARY, checks: [], firingAlerts: [] };
  const DEAD_LETTER = { ...BASE, outboxDeadLetterCount: 1 };

  it('does not call the unmeasured default probe healthy', async () => {
    app = await boot();
    const body = (await operational(STAFF)).json<{
      status: string;
      checks: { id: string; status: string }[];
      firingAlerts: string[];
    }>();
    expect(body.status).not.toBe('healthy');
    expect(
      body.checks
        .filter((check) => check.status === 'unknown')
        .map((check) => check.id)
    ).toEqual([
      'firestore',
      'calendar_adapter',
      'outbox_dead_letter',
      'outbox_age',
      'candidate_backlog',
      'calendar_sync',
      'backup',
      'iam_alert_integration',
      'worker'
    ]);
    expect(body.firingAlerts).toEqual([]);
  });

  it('gives the lists to a staff session', async () => {
    app = await boot(DEAD_LETTER);
    const response = await operational(STAFF);
    expect(response.json()).toMatchObject(SUMMARY);
    expect(response.json<{ checks: unknown[] }>().checks).toHaveLength(12);
    expect(response.json()).toMatchObject({
      firingAlerts: ['outbox_dead_letter']
    });
  });

  it('keeps the lists and does not authenticate without a session cookie', async () => {
    const authenticate = vi.fn(signInStaff);
    app = await boot(DEAD_LETTER, { authenticate });
    const notStaff: Record<string, string>[] = [
      {},
      { cookie: 'unrelated=1' },
      { cookie: `${CALENDAR_PILOT_COOKIE}=a; ${CALENDAR_PILOT_COOKIE}=b` },
      { authorization: 'Bearer synthetic-patient-token' },
      { 'x-return-session': 'synthetic-return-session' }
    ];
    for (const headers of notStaff) {
      const response = await operational(headers);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(WITHHELD);
    }
    const head = await app.inject({
      method: 'HEAD',
      url: '/v1/health/operational',
      headers: STAFF
    });
    expect(head.statusCode).toBe(200);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each([
    ['an expired session', new AuthenticationRequiredError()],
    ['an unavailable session store', new ServiceUnavailableError()],
    ['an authenticator that throws', new Error('synthetic failure')]
  ])('answers 200 without lists for %s', async (_case, error) => {
    app = await boot(DEAD_LETTER, {
      authenticate: () => Promise.reject(error)
    });
    const response = await operational(STAFF);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(WITHHELD);
  });

  it('answers 200 without lists when no authenticator is provided', async () => {
    app = await boot(DEAD_LETTER, null);
    const response = await operational(STAFF);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(WITHHELD);
  });

  it('does not treat a patient identity as staff', async () => {
    app = await boot(DEAD_LETTER, {
      authenticate: () =>
        Promise.resolve({
          actorId: 'synthetic-patient',
          actorRole: 'patient',
          verifiedPatientId: 'synthetic-patient'
        })
    });
    expect((await operational(STAFF)).json()).toEqual(WITHHELD);
  });

  it('answers when authentication never settles', async () => {
    let called!: () => void;
    const seen = new Promise<void>((resolve) => {
      called = resolve;
    });
    app = await boot(DEAD_LETTER, {
      authenticate: () => {
        called();
        return new Promise<never>(() => undefined);
      }
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = operational(STAFF).then((response) => response);
    await seen;
    await vi.advanceTimersByTimeAsync(STAFF_CHECK_TIMEOUT_MS);
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(WITHHELD);
  });

  it('stops verifying a session that keeps failing, still with 200', async () => {
    const authenticate = vi.fn(() =>
      Promise.reject(new AuthenticationRequiredError())
    );
    app = await boot(DEAD_LETTER, { authenticate });
    for (let attempt = 0; attempt < 40; attempt += 1)
      expect((await operational(STAFF)).statusCode).toBe(200);
    expect(authenticate.mock.calls.length).toBeGreaterThan(0);
    expect(authenticate.mock.calls.length).toBeLessThan(40);
  });

  it('never authenticates on health, live or ready', async () => {
    const authenticate = vi.fn(signInStaff);
    app = await boot(DEAD_LETTER, { authenticate });
    for (const url of ['/v1/health', '/v1/health/live', '/v1/health/ready'])
      expect(
        (await app.inject({ method: 'GET', url, headers: STAFF })).statusCode
      ).toBe(200);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('finds the booking authenticator in the real application and marks the answer no-store', async () => {
    vi.spyOn(
      InternalTestBookingAuthenticator.prototype,
      'authenticate'
    ).mockImplementation(signInStaff);
    app = await createApplication();
    await app.init();
    const response = await operational(STAFF);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json<{ checks: unknown[] }>().checks).toHaveLength(12);
  });
});
