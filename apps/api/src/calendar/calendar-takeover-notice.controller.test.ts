import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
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
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import {
  ControlledMaintenanceGate,
  MAINTENANCE_GATE
} from '../platform/runtime/maintenance-gate.js';
import { MaintenanceGuard } from '../platform/runtime/maintenance.guard.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import {
  CalendarTakeoverNoticeApplicationService,
  type CalendarTakeoverNoticeRepositoryPort
} from './calendar-takeover-notice.application-service.js';
import {
  CALENDAR_TAKEOVER_NOTICE_APPLICATION,
  CalendarTakeoverNoticeController
} from './calendar-takeover-notice.controller.js';

const ITEM = {
  appointmentId: 'appointment_a',
  patientName: '合成患者甲',
  startsAt: '2026-12-22T02:00:00.000Z',
  reason: 'changed_since_approval',
  recordedAt: '2026-12-21T02:00:00.000Z'
} as const;
const repository = {
  list: vi.fn<CalendarTakeoverNoticeRepositoryPort['list']>(() =>
    Promise.resolve({ items: [ITEM], truncated: false })
  ),
  acknowledge: vi.fn<CalendarTakeoverNoticeRepositoryPort['acknowledge']>(
    (input) =>
      Promise.resolve({
        appointmentId: input.appointmentId,
        acknowledged: true
      })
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
  controllers: [CalendarTakeoverNoticeController],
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
      provide: CALENDAR_TAKEOVER_NOTICE_APPLICATION,
      useValue: new CalendarTakeoverNoticeApplicationService(
        repository,
        () => '2026-12-20T02:00:00.000Z'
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

const REVIEW_ROLES = ['manager', 'front_desk', 'system_admin'];
const OTHER_ROLES = [
  'consultant',
  'physician',
  'auditor',
  'patient',
  'service_account',
  'anonymous',
  'unknown_role'
];

describe('calendar takeover notices', () => {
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
      url: '/v1/appointments/calendar-takeover-notices',
      headers: role === undefined ? {} : { 'x-test-role': role }
    });
  const acknowledge = (role: string, payload: object = {}) =>
    app.inject({
      method: 'POST',
      url: '/v1/appointments/calendar-takeover-notices/appointment_a/acknowledge',
      headers: { 'x-test-role': role },
      payload
    });

  it.each(REVIEW_ROLES)('lists for %s', async (role) => {
    const response = await get(role);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [ITEM], truncated: false });
  });

  it.each(OTHER_ROLES)(
    'refuses %s with 403 before storage is touched',
    async (role) => {
      expect((await get(role)).statusCode).toBe(403);
      expect((await acknowledge(role)).statusCode).toBe(403);
      expect(repository.list).not.toHaveBeenCalled();
      expect(repository.acknowledge).not.toHaveBeenCalled();
    }
  );

  it.each(REVIEW_ROLES)(
    'lets %s acknowledge, as the signed-in actor and the server clock',
    async (role) => {
      const response = await acknowledge(role);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        appointmentId: 'appointment_a',
        acknowledged: true
      });
      expect(repository.acknowledge).toHaveBeenCalledWith({
        appointmentId: 'appointment_a',
        actorId: 'actor_001',
        actorRole: role,
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        occurredAt: '2026-12-20T02:00:00.000Z'
      });
    }
  );

  it("refuses a body: the actor and the time are never the caller's", async () => {
    const response = await acknowledge('manager', {
      acknowledgedBy: 'staff_x'
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(repository.acknowledge).not.toHaveBeenCalled();
  });

  it('is closed while the booking page is paused', async () => {
    controlState = {
      underMaintenance: true,
      expiresAtUtc: '2026-12-21T01:00:00Z'
    };
    expect((await get('manager')).statusCode).toBe(503);
    expect((await acknowledge('manager')).statusCode).toBe(503);
    expect(repository.list).not.toHaveBeenCalled();
  });
});
