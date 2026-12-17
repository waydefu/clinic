import 'reflect-metadata';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPERATIONAL_ROLES } from '@beauessence/domain';
import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { CandidateRole } from '../platform/authorization/rbac.js';
import { createScheduleAuthorizationPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import {
  APPOINTMENT_AUTHENTICATOR,
  type AppointmentAuthenticator,
  type AuthenticatableRequest
} from '../appointments/appointment.controller.js';
import { ScheduleApplicationService } from './schedule.application-service.js';
import {
  SCHEDULE_APPLICATION,
  ScheduleController
} from './schedule.controller.js';
import type { ScheduleRepositoryPort } from './schedule.repository-port.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS
} from '../internal-test-booking/internal-test-booking.tokens.js';
import type { InternalTestBookingSettings } from '../internal-test-booking/internal-test-booking.gate.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';

const OPEN_INTERNAL_TEST_SETTINGS: InternalTestBookingSettings = {
  enabled: true,
  expiresAtUtc: '2099-01-01T00:00:00.000Z',
  projectId: 'beauessence-clinic-stg-c1a01',
  emulatorHost: '127.0.0.1:8080'
};

const FIXED_INTERNAL_TEST_CLOCK = {
  nowUtc: () => '2029-12-15T09:00:00.000Z'
};

const PUBLISH_BODY = {
  idempotencyKey: 'schedule_publish_0001',
  expectedVersion: 0,
  schedule: {
    timeZone: 'Asia/Taipei',
    weeklyAvailability: [
      {
        weekday: 3,
        intervals: [{ startLocalTime: '12:00', endLocalTime: '20:30' }]
      }
    ],
    dateExceptions: []
  }
} as const;

function header(
  request: AuthenticatableRequest,
  name: string
): string | undefined {
  const value = request.headers[name];
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

const harnessAuthenticator: AppointmentAuthenticator = {
  authenticate(request) {
    const actorId = header(request, 'x-test-actor-id');
    if (actorId === undefined) {
      return Promise.reject(new AuthenticationRequiredError());
    }
    const actorRole = header(request, 'x-test-role') ?? 'unknown';
    const verifiedPatientId = header(request, 'x-test-patient-id');
    const context: AuthenticationContext = {
      actorId,
      actorRole,
      ...(verifiedPatientId === undefined ? {} : { verifiedPatientId })
    };
    return Promise.resolve(context);
  }
};

function resolveRole(context: AuthenticationContext): CandidateRole {
  return context.actorRole as CandidateRole;
}

const harnessRepository: ScheduleRepositoryPort = {
  publish: () =>
    Promise.resolve({
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      slotCount: 4,
      replayed: false
    }),
  readPublished: () =>
    Promise.resolve({
      publishedVersion: 0,
      publishedAt: null,
      schedule: null
    }),
  listOccupiedSlots: () => Promise.resolve([])
};

@Module({
  controllers: [ScheduleController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: harnessAuthenticator },
    {
      provide: SCHEDULE_APPLICATION,
      useFactory: () =>
        new ScheduleApplicationService(
          harnessRepository,
          createScheduleAuthorizationPolicy(resolveRole),
          { nowUtc: () => '2029-12-15T09:00:00.000Z' },
          { next: () => 'corr_schedule_harness_001' }
        )
    },
    {
      provide: INTERNAL_TEST_BOOKING_SETTINGS,
      useValue: OPEN_INTERNAL_TEST_SETTINGS
    },
    {
      provide: INTERNAL_TEST_BOOKING_CLOCK,
      useValue: FIXED_INTERNAL_TEST_CLOCK
    },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: {
        authenticateAttempt: (
          _input: unknown,
          verify: () => Promise<unknown>
        ) => verify(),
        assertRequest: () => Promise.resolve()
      }
    }
  ]
})
class ScheduleRbacHarnessModule {}

@Module({
  controllers: [ScheduleController],
  providers: (
    Reflect.getMetadata('providers', ScheduleRbacHarnessModule) as Array<{
      provide: unknown;
    }>
  ).filter((provider) => provider.provide !== WP_B2_RATE_LIMITER)
})
class ScheduleMissingLimiterModule {}

function actorHeaders(
  role: CandidateRole,
  extras: Record<string, string> = {}
): Record<string, string> {
  return {
    'x-test-actor-id': `actor_${role}_001`,
    'x-test-role': role,
    ...extras
  };
}

describe('ScheduleController RBAC harness', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.restoreAllMocks();
  });

  async function startHarness(): Promise<NestFastifyApplication> {
    const instance = await NestFactory.create<NestFastifyApplication>(
      ScheduleRbacHarnessModule,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    app = instance;
    return instance;
  }

  it.each(['unexpected field', 'invalid UTC timestamp'])(
    'rejects a schedule response with %s without leaking the rejected payload',
    async (defect) => {
      const harness = await startHarness();
      const application =
        harness.get<ScheduleApplicationService>(SCHEDULE_APPLICATION);
      const valid = {
        publishedVersion: 1,
        publishedAt: '2029-12-15T09:00:00.000Z',
        slotCount: 4
      };
      const malformed =
        defect === 'unexpected field'
          ? { ...valid, unexpectedDetail: 'synthetic_unexpected_response' }
          : { ...valid, publishedAt: 'Sep 02 2026 Z' };
      const publish = vi
        .spyOn(application, 'publish')
        .mockResolvedValue(malformed);
      const request = {
        method: 'POST' as const,
        url: '/v1/schedule/publish',
        headers: actorHeaders(OPERATIONAL_ROLES[0]),
        payload: PUBLISH_BODY
      };

      const denied = await harness.inject(request);
      expect(denied.statusCode).toBe(500);
      expect(denied.body).not.toContain('synthetic_unexpected_response');
      expect(denied.body).not.toContain('Sep 02 2026 Z');
      expect(denied.body).not.toContain('Invalid application response.');

      publish.mockResolvedValue(valid);
      const accepted = await harness.inject(request);
      expect(accepted.statusCode).toBe(201);
      expect(accepted.json()).toEqual(valid);
      expect(publish).toHaveBeenCalledTimes(2);
    }
  );

  it('rejects anonymous slot list with 401', async () => {
    const harness = await startHarness();
    const response = await harness.inject({ method: 'GET', url: '/v1/slots' });
    expect(response.statusCode).toBe(401);
  });

  it('refuses a malformed month or an unknown query field with 400', async () => {
    const harness = await startHarness();
    for (const query of ['month=2030-13', 'kind=other', 'role=manager']) {
      const response = await harness.inject({
        method: 'GET',
        url: `/v1/slots?${query}`,
        headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('lets a patient list slots and refuses a physician', async () => {
    const harness = await startHarness();
    const patient = await harness.inject({
      method: 'GET',
      url: '/v1/slots?kind=initial',
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    const physician = await harness.inject({
      method: 'GET',
      url: '/v1/slots',
      headers: actorHeaders('physician')
    });
    expect(patient.statusCode).toBe(200);
    expect(JSON.parse(patient.payload)).toMatchObject({
      slots: [],
      lastMonth: expect.stringMatching(/^\d{4}-\d{2}$/)
    });
    expect(physician.statusCode).toBe(403);
  });

  it('lets a manager publish and refuses a patient publish', async () => {
    const harness = await startHarness();
    const manager = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: actorHeaders('manager'),
      payload: PUBLISH_BODY
    });
    const patient = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' }),
      payload: PUBLISH_BODY
    });
    const frontDesk = await harness.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      headers: actorHeaders('front_desk'),
      payload: PUBLISH_BODY
    });
    expect(manager.statusCode).toBe(201);
    expect(JSON.parse(manager.payload)).toEqual({
      publishedVersion: 1,
      publishedAt: '2029-12-15T09:00:00.000Z',
      slotCount: 4
    });
    expect(patient.statusCode).toBe(403);
    expect(frontDesk.statusCode).toBe(403);
  });

  it('refuses startup when the required request limiter is not injected (E4-14)', async () => {
    await expect(
      NestFactory.create(
        ScheduleMissingLimiterModule,
        new FastifyAdapter({ logger: false }),
        { logger: false, abortOnError: false }
      )
    ).rejects.toThrow('WpB2RateLimiter');
  });
});
