import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  APPOINTMENT_AUTHENTICATOR,
  type AppointmentAuthenticator
} from '../appointments/appointment.controller.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS
} from '../internal-test-booking/internal-test-booking.tokens.js';
import type { CandidateRole } from '../platform/authorization/rbac.js';
import { createConsultantAuthorizationPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { ConsultantApplicationService } from './consultant.application-service.js';
import {
  CONSULTANT_APPLICATION,
  ConsultantController
} from './consultant.controller.js';
import type { ConsultantRepositoryPort } from './consultant.repository-port.js';

const LIN = {
  consultantId: 'consultant_001',
  displayName: '林虛構',
  active: false
};
const KEY = 'consultant_request_0001';

const repository = {
  list: vi.fn<ConsultantRepositoryPort['list']>(() => Promise.resolve([LIN])),
  readNames: vi.fn<ConsultantRepositoryPort['readNames']>(() =>
    Promise.resolve(new Map<string, string>())
  ),
  create: vi.fn<ConsultantRepositoryPort['create']>((request) =>
    Promise.resolve({
      consultantId: request.consultantId,
      displayName: request.displayName,
      active: true
    })
  ),
  update: vi.fn<ConsultantRepositoryPort['update']>((request) =>
    Promise.resolve(
      request.consultantId === LIN.consultantId
        ? { ...LIN, ...request.changes }
        : undefined
    )
  )
};
const assertRequest = vi.fn(() => Promise.resolve());

const authenticator: AppointmentAuthenticator = {
  authenticate: (request) =>
    Promise.resolve({
      actorId: 'actor_001',
      actorRole: String(request.headers['x-test-role'])
    })
};

@Module({
  controllers: [ConsultantController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: authenticator },
    {
      provide: CONSULTANT_APPLICATION,
      useValue: new ConsultantApplicationService(
        repository,
        createConsultantAuthorizationPolicy(
          (context) => context.actorRole as CandidateRole
        ),
        { next: () => 'consultant_server_001' },
        { nowUtc: () => '2026-12-20T02:00:00.000Z' },
        { next: () => 'corr_001' }
      )
    },
    {
      provide: INTERNAL_TEST_BOOKING_SETTINGS,
      useValue: {
        enabled: true,
        expiresAtUtc: '2029-12-01T00:00:00.000Z',
        projectId: 'beauessence-clinic-stg-c1a01',
        emulatorHost: '127.0.0.1:8080'
      }
    },
    {
      provide: INTERNAL_TEST_BOOKING_CLOCK,
      useValue: { nowUtc: () => '2026-12-20T02:00:00.000Z' }
    },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: {
        authenticateAttempt: (
          _input: unknown,
          verify: () => Promise<unknown>
        ) => verify(),
        assertRequest
      }
    }
  ]
})
class ConsultantHarnessModule {}

describe('ConsultantController', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await NestFactory.create<NestFastifyApplication>(
      ConsultantHarnessModule,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    app.setGlobalPrefix('v1');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(() => app.close());

  const call = (
    role: string,
    method: 'GET' | 'POST' | 'PATCH',
    path = '',
    payload?: object
  ) =>
    app.inject({
      method,
      url: `/v1/consultants${path}`,
      headers: { 'x-test-role': role },
      ...(payload === undefined ? {} : { payload })
    });

  it('lists the roster, inactive included, for the three counter roles only', async () => {
    for (const role of ['front_desk', 'manager', 'system_admin']) {
      const response = await call(role, 'GET');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ consultants: [LIN] });
    }
    repository.list.mockClear();
    for (const role of ['patient', 'consultant', 'physician', 'auditor'])
      expect((await call(role, 'GET')).statusCode).toBe(403);
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('lets managers create with a server id and a trimmed name', async () => {
    const response = await call('manager', 'POST', '', {
      displayName: ' 陳範例 ',
      idempotencyKey: KEY
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      consultantId: 'consultant_server_001',
      displayName: '陳範例',
      active: true
    });
    expect(assertRequest).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'actor_001', write: true })
    );
  });

  it('lets managers update, and answers 404 for an unknown consultant', async () => {
    const body = { active: true, idempotencyKey: KEY };
    const updated = await call(
      'system_admin',
      'PATCH',
      '/consultant_001',
      body
    );
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toEqual({ ...LIN, active: true });
    expect(repository.update.mock.calls[0]?.[0].changes).toEqual({
      active: true
    });
    expect(
      (await call('manager', 'PATCH', '/consultant_404', body)).statusCode
    ).toBe(404);
  });

  it.each(['front_desk', 'patient'])(
    'refuses %s changing the roster before storage is touched',
    async (role) => {
      const created = await call(role, 'POST', '', {
        displayName: '陳範例',
        idempotencyKey: KEY
      });
      const updated = await call(role, 'PATCH', '/consultant_001', {
        active: false,
        idempotencyKey: KEY
      });
      expect([created.statusCode, updated.statusCode]).toEqual([403, 403]);
      expect(repository.create).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
    }
  );

  it('refuses an update without a change and a malformed id', async () => {
    expect(
      (
        await call('manager', 'PATCH', '/consultant_001', {
          idempotencyKey: KEY
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await call('manager', 'PATCH', '/bad%20id', {
          active: true,
          idempotencyKey: KEY
        })
      ).statusCode
    ).toBe(400);
  });
});
