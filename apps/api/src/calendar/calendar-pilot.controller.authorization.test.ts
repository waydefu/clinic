import 'reflect-metadata';

import { ROLES } from '@beauessence/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';

import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { CalendarPilotSyntheticSurfaceGuard } from './calendar-pilot-synthetic-surface.guard.js';
import { CalendarPilotApplicationService } from './calendar-pilot.application-service.js';
import { CalendarPilotController } from './calendar-pilot.controller.js';
import type { CalendarPilotRepositoryPort } from './calendar-pilot.repository-port.js';
import {
  CALENDAR_PILOT_APPLICATION,
  CALENDAR_PILOT_SESSIONS
} from './calendar-pilot.tokens.js';

const NOW = '2026-08-28T08:00:00.000Z';
const KEY = { idempotencyKey: 'calendar_command_0001', expectedVersion: 1 };
const PREFLIGHT = { ...KEY, preflightId: 'preflight_001' };
const STARTS = { startsAt: '2026-09-01T02:00:00.000Z' };

type Method = 'GET' | 'POST';
interface Route {
  readonly method: Method;
  readonly url: string;
  readonly body?: unknown;
  /** Roles (besides patient/unknown) that the route must accept. */
  readonly allowed: readonly string[];
}

const STAFF = ['manager', 'front_desk'];
const MANAGER = ['manager'];

const ROUTES: readonly Route[] = [
  { method: 'GET', url: '/v1/calendar/status', allowed: STAFF },
  { method: 'GET', url: '/v1/calendar/sources', allowed: STAFF },
  {
    method: 'POST',
    url: '/v1/calendar/sources/calendar_source_002/preflight',
    body: KEY,
    allowed: MANAGER
  },
  {
    method: 'POST',
    url: '/v1/calendar/sources/calendar_source_002/activate',
    body: PREFLIGHT,
    allowed: MANAGER
  },
  {
    method: 'GET',
    url: '/v1/calendar/sources/preflights/preflight_001',
    allowed: MANAGER
  },
  {
    method: 'POST',
    url: '/v1/calendar/sources/rollback',
    body: PREFLIGHT,
    allowed: MANAGER
  },
  { method: 'GET', url: '/v1/calendar/candidates', allowed: STAFF },
  {
    method: 'POST',
    url: '/v1/calendar/candidates/candidate_001/accept',
    body: KEY,
    allowed: STAFF
  },
  {
    method: 'POST',
    url: '/v1/calendar/candidates/candidate_001/reject',
    body: KEY,
    allowed: STAFF
  },
  {
    method: 'POST',
    url: '/v1/calendar/candidates/candidate_001/resolve',
    body: { ...KEY, resolution: 'system' },
    allowed: STAFF
  },
  {
    method: 'POST',
    url: '/v1/calendar/candidates/candidate_001/correct',
    body: {
      ...KEY,
      kind: 'appointment',
      patientCode: 'A01',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      ...STARTS
    },
    allowed: STAFF
  },
  { method: 'GET', url: '/v1/calendar/availability', allowed: STAFF },
  {
    method: 'POST',
    url: '/v1/calendar/synthetic-appointments',
    body: {
      ...KEY,
      expectedVersion: 0,
      patientCode: 'A01',
      bookingKind: 'initial',
      serviceId: 'service_snoring',
      ...STARTS
    },
    allowed: STAFF
  },
  { method: 'GET', url: '/v1/calendar/synthetic-appointments', allowed: STAFF },
  { method: 'GET', url: '/v1/calendar/synthetic-patients', allowed: STAFF },
  {
    method: 'POST',
    url: '/v1/calendar/synthetic-appointments/appointment_001/reschedule',
    body: { ...KEY, ...STARTS },
    allowed: STAFF
  },
  {
    method: 'POST',
    url: '/v1/calendar/synthetic-appointments/appointment_001/cancel',
    body: KEY,
    allowed: STAFF
  }
];

function repository(): CalendarPilotRepositoryPort {
  const ok = () => Promise.resolve({});
  return {
    getStatus: ok,
    listSources: () => Promise.resolve([]),
    listCandidates: () => Promise.resolve([]),
    getAvailability: ok,
    listSyntheticAppointments: () => Promise.resolve([]),
    listSyntheticPatients: () => Promise.resolve([]),
    getSourcePreflight: ok,
    requestSourcePreflight: ok,
    activateSource: ok,
    rollbackSource: ok,
    reviewCandidate: ok,
    correctCandidate: ok,
    createSyntheticAppointment: ok,
    rescheduleSyntheticAppointment: ok,
    cancelSyntheticAppointment: ok
  } as unknown as CalendarPilotRepositoryPort;
}

/** Cookie value is "<role>.<actorId>"; "bad" stands for an unverifiable session. */
const sessions = {
  authenticate(cookie: string) {
    if (cookie === 'bad')
      return Promise.reject(new AuthenticationRequiredError());
    const [actorRole = '', actorId = ''] = cookie.split('.');
    return Promise.resolve({ actorId, actorRole, sessionId: `s_${cookie}` });
  },
  assertCsrf(_sessionId: string, csrf: string) {
    return csrf === 'csrf-ok'
      ? Promise.resolve()
      : Promise.reject(new AuthenticationRequiredError());
  }
};

const repo = repository();

@Module({
  controllers: [CalendarPilotController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: CALENDAR_PILOT_SESSIONS, useValue: sessions },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: {
        authenticateAttempt: (_i: unknown, verify: () => Promise<unknown>) =>
          verify()
      }
    },
    CalendarPilotSessionGuard,
    CalendarPilotSyntheticSurfaceGuard,
    {
      provide: CALENDAR_PILOT_APPLICATION,
      useFactory: () =>
        new CalendarPilotApplicationService(repo, { nowUtc: () => NOW })
    }
  ]
})
class CalendarAuthzHarnessModule {}

describe('CalendarPilotController authorization', () => {
  let app: NestFastifyApplication | undefined;

  beforeEach(() => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'beauessence-clinic-stg-c1a01');
    vi.stubEnv('FIRESTORE_EMULATOR_HOST', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  async function call(
    route: Route,
    headers: Record<string, string> = {},
    body: unknown = route.body
  ) {
    if (app === undefined) {
      app = await NestFactory.create<NestFastifyApplication>(
        CalendarAuthzHarnessModule,
        new FastifyAdapter({ logger: false }),
        { logger: false }
      );
      app.setGlobalPrefix('v1');
      await app.init();
    }
    return app.inject({
      method: route.method,
      url: route.url,
      headers,
      ...(route.method === 'POST' ? { payload: body as object } : {})
    });
  }

  const withSession = (cookie: string): Record<string, string> => ({
    cookie: `__session=${cookie}`,
    'x-csrf-token': 'csrf-ok'
  });

  it.each(ROUTES)(
    '$method $url rejects a request with no session (401)',
    async (route) => {
      expect((await call(route)).statusCode).toBe(401);
    }
  );

  it.each(ROUTES)(
    '$method $url rejects an unverifiable session (401)',
    async (route) => {
      expect((await call(route, withSession('bad'))).statusCode).toBe(401);
    }
  );

  it.each(ROUTES.filter((r) => r.method === 'POST'))(
    '$method $url rejects a valid session without a CSRF token (401)',
    async (route) => {
      const response = await call(route, { cookie: '__session=manager.m_001' });
      expect(response.statusCode).toBe(401);
    }
  );

  it.each(ROUTES.filter((r) => r.method === 'POST'))(
    '$method $url rejects a wrong CSRF token (401)',
    async (route) => {
      const response = await call(route, {
        cookie: '__session=manager.m_001',
        'x-csrf-token': 'csrf-wrong'
      });
      expect(response.statusCode).toBe(401);
    }
  );

  it.each(ROUTES)(
    '$method $url rejects an x-return-session credential (401)',
    async (route) => {
      const response = await call(route, {
        ...withSession('manager.m_001'),
        'x-return-session': 'return_session_001'
      });
      expect(response.statusCode).toBe(401);
    }
  );

  it.each(ROUTES)(
    '$method $url rejects bearer credentials (401)',
    async (route) => {
      const response = await call(route, {
        ...withSession('manager.m_001'),
        authorization: 'Bearer token'
      });
      expect(response.statusCode).toBe(401);
    }
  );

  describe.each([...ROLES.filter((r) => !STAFF.includes(r)), 'unknown'])(
    'role %s',
    (role) => {
      it.each(ROUTES)('$method $url is forbidden (403)', async (route) => {
        expect(
          (await call(route, withSession(`${role}.actor_001`))).statusCode
        ).toBe(403);
      });
    }
  );

  it.each(ROUTES.filter((r) => !r.allowed.includes('front_desk')))(
    '$method $url forbids front_desk (manager-only) (403)',
    async (route) => {
      expect(
        (await call(route, withSession('front_desk.front_001'))).statusCode
      ).toBe(403);
    }
  );

  it.each(ROUTES.flatMap((r) => r.allowed.map((role) => ({ ...r, role }))))(
    '$method $url accepts $role (2xx)',
    async ({ role, ...route }) => {
      const response = await call(route, withSession(`${role}.actor_001`));
      expect(response.statusCode).toBeGreaterThanOrEqual(200);
      expect(response.statusCode).toBeLessThan(300);
    }
  );

  const IDENTIFIER_ROUTES = ROUTES.filter((r) => r.url.includes('_00'));

  it.each(IDENTIFIER_ROUTES)(
    '$method $url rejects a malformed resource id (400) after authorization',
    async (route) => {
      const url = route.url.replace(/[a-z_]+_00[12]/, 'bad%20id');
      const response = await call(
        { ...route, url },
        withSession('manager.m_001')
      );
      expect(response.statusCode).toBe(400);
    }
  );

  it.each(ROUTES.filter((r) => r.url.includes('/synthetic-')))(
    '$method $url answers 503 outside the isolated project, before any handler work',
    async (route) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'other-project');
      const spy = vi.spyOn(repo, 'listSyntheticAppointments');
      const response = await call(route, withSession('manager.m_001'));
      expect(response.statusCode).toBe(503);
      expect(spy).not.toHaveBeenCalled();
    }
  );

  it('takes the actor from the session, never from the request body', async () => {
    const spy = vi.spyOn(repo, 'cancelSyntheticAppointment');
    const route = ROUTES.at(-1)!;
    const response = await call(route, withSession('front_desk.front_001'), {
      ...KEY,
      actorId: 'someone_else',
      actorRole: 'manager'
    });
    expect(response.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    await call(route, withSession('front_desk.front_001'));
    expect(spy).toHaveBeenCalledWith(
      'appointment_001',
      expect.objectContaining({ actorId: 'front_001' })
    );
  });
});
