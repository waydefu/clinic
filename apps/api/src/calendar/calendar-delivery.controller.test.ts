import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { isRole } from '@beauessence/domain';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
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
import { createCalendarDeliveryAuthorizationPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { AuthorizationDeniedError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import {
  ControlledMaintenanceGate,
  MAINTENANCE_GATE
} from '../platform/runtime/maintenance-gate.js';
import { MaintenanceGuard } from '../platform/runtime/maintenance.guard.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import {
  CalendarDeliveryApplicationService,
  type CalendarDeliveryRepositoryPort
} from './calendar-delivery.application-service.js';
import {
  CALENDAR_DELIVERY_APPLICATION,
  CalendarDeliveryController
} from './calendar-delivery.controller.js';

const ITEM = {
  appointmentId: 'appointment_a',
  patientName: '合成患者甲',
  startsAt: '2026-12-22T02:00:00.000Z',
  action: 'update',
  lastAttemptAt: '2026-12-21T02:00:00.000Z'
} as const;
const repository = {
  list: vi.fn<CalendarDeliveryRepositoryPort['list']>(() =>
    Promise.resolve({ items: [ITEM], truncated: false })
  )
};
const authenticator: AppointmentAuthenticator = {
  authenticate: (request) =>
    Promise.resolve({
      actorId: 'actor_001',
      actorRole: String(request.headers['x-test-role'])
    })
};
let controlState: unknown = {
  underMaintenance: false,
  expiresAtUtc: '2026-12-21T01:00:00Z'
};

@Module({
  controllers: [CalendarDeliveryController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APP_GUARD, useClass: MaintenanceGuard },
    {
      provide: MAINTENANCE_GATE,
      useValue: new ControlledMaintenanceGate(
        new SharedMaintenanceControl(
          () => Promise.resolve(controlState),
          () => '2026-12-20T02:00:00Z'
        )
      )
    },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: authenticator },
    {
      provide: CALENDAR_DELIVERY_APPLICATION,
      useValue: new CalendarDeliveryApplicationService(
        repository,
        createCalendarDeliveryAuthorizationPolicy((context): CandidateRole => {
          if (!isRole(context.actorRole)) throw new AuthorizationDeniedError();
          return context.actorRole;
        })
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
        assertRequest: vi.fn(() => Promise.resolve())
      }
    }
  ]
})
class Harness {}

describe('GET /v1/appointments/calendar-delivery-failures', () => {
  let app: NestFastifyApplication;
  beforeEach(async () => {
    vi.clearAllMocks();
    controlState = {
      underMaintenance: false,
      expiresAtUtc: '2026-12-21T01:00:00Z'
    };
    app = await NestFactory.create<NestFastifyApplication>(
      Harness,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    app.setGlobalPrefix('v1');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterEach(() => app.close());

  const get = (role?: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/appointments/calendar-delivery-failures',
      headers: role === undefined ? {} : { 'x-test-role': role }
    });

  it.each(['manager', 'system_admin'])('answers %s', async (role) => {
    const response = await get(role);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [ITEM], truncated: false });
  });

  it.each([
    'front_desk',
    'consultant',
    'physician',
    'auditor',
    'patient',
    'service_account',
    'anonymous',
    'unknown_role'
  ])('refuses %s with 403 before storage is touched', async (role) => {
    const response = await get(role);
    expect(response.statusCode).toBe(403);
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('is closed while the booking page is paused, even for the manager', async () => {
    controlState = {
      underMaintenance: true,
      expiresAtUtc: '2026-12-21T01:00:00Z'
    };
    const response = await get('manager');
    expect(response.statusCode).toBe(503);
    expect(response.headers['x-clinic-maintenance']).toBeUndefined();
    expect(repository.list).not.toHaveBeenCalled();
  });

  it('is closed when the maintenance control cannot be read', async () => {
    controlState = undefined;
    expect((await get('manager')).statusCode).toBe(503);
    expect(repository.list).not.toHaveBeenCalled();
  });
});
