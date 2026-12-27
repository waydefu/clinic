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
import { createRbacAppointmentPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { createSyntheticApplication as createApplication } from '../../../../tests/helpers/synthetic-api.js';
import { AppointmentApplicationService } from './appointment.application-service.js';
import {
  APPOINTMENT_APPLICATION,
  APPOINTMENT_AUTHENTICATOR,
  APPOINTMENT_AUTHORIZATION,
  AppointmentController,
  type AppointmentAuthenticator,
  type AuthenticatableRequest
} from './appointment.controller.js';
import type { AppointmentAuthorizationPolicy } from './appointment.policy.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS
} from '../internal-test-booking/internal-test-booking.tokens.js';
import type { InternalTestBookingSettings } from '../internal-test-booking/internal-test-booking.gate.js';
import type { AppointmentRepositoryPort } from './appointment.repository-port.js';
import { firebaseModeGate } from '../../../../tests/helpers/firebase-mode-gate.js';

const OPEN_INTERNAL_TEST_SETTINGS: InternalTestBookingSettings = {
  enabled: true,
  expiresAtUtc: '2029-12-01T00:00:00.000Z',
  projectId: 'beauessence-clinic-stg-c1a01',
  emulatorHost: '127.0.0.1:8080'
};

const CLOSED_INTERNAL_TEST_SETTINGS: InternalTestBookingSettings = {
  ...OPEN_INTERNAL_TEST_SETTINGS,
  enabled: false
};

const FIXED_INTERNAL_TEST_CLOCK = {
  nowUtc: () => '2026-07-23T14:30:00.000Z'
};

const CREATE_BODY = {
  idempotencyKey: 'booking_request_0001',
  slotId: 'slot_001',
  serviceId: 'service_consult',
  bookingKind: 'initial'
} as const;

const RESCHEDULE_BODY = {
  idempotencyKey: 'reschedule_request_0001',
  targetSlotId: 'slot_002'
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
    if (header(request, 'x-test-account') === 'suspended') {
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

let ownerPatientId: string | undefined = 'patient_001';

const harnessRepository: AppointmentRepositoryPort = {
  assertIntakeBookable: () => Promise.resolve(),
  idempotencyRecordExists: () => Promise.resolve(false),
  correctArrival: (request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false,
      status: 'confirmed'
    }),
  correctNoShow: (request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false,
      status: request.restoreTo
    }),
  reserve: () =>
    Promise.resolve({
      appointmentId: 'appointment_harness_001',
      replayed: false,
      startsAt: '2026-07-25T04:00:00.000Z'
    }),
  reschedule: () =>
    Promise.resolve({
      appointmentId: 'appointment_harness_001',
      replayed: false,
      startsAt: '2026-07-25T04:30:00.000Z'
    }),
  transition: (request) =>
    Promise.resolve({
      appointmentId: 'appointment_harness_001',
      replayed: false,
      status:
        request.transition === 'complete'
          ? 'completed'
          : request.transition === 'arrive'
            ? 'arrived'
            : request.transition === 'no_show'
              ? 'no_show'
              : 'cancelled'
    }),
  recordFollowUp: () =>
    Promise.resolve({
      appointmentId: 'appointment_harness_001',
      replayed: false,
      decision: 'required' as const,
      dueAt: '2030-01-02T04:15:00.000Z'
    }),
  assignConsultant: (request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false,
      consultantId: request.consultantId
    }),
  setPatientFlag: (request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false,
      flagged: request.flagged
    }),
  resolveIdentityReview: (request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false
    }),
  setNhiCardMissing: (request) =>
    Promise.resolve({
      appointmentId: request.appointmentId,
      replayed: false,
      nhiCardMissing: request.nhiCardMissing
    }),
  updateNotes: () =>
    Promise.resolve({
      appointmentId: 'appointment_harness_001',
      replayed: false,
      noteTags: [],
      noteText: ''
    }),
  deleteAppointment: () =>
    Promise.resolve({
      appointmentId: 'appointment_harness_001',
      replayed: false,
      auditEventId: 'audit_appointment_harness_001_deleted_key'
    }),
  read: () =>
    Promise.resolve(
      ownerPatientId === undefined
        ? undefined
        : {
            appointmentId: 'appointment_harness_001',
            patientId: ownerPatientId,
            slotId: 'slot_001',
            bookingKind: 'initial',
            status: 'confirmed',
            startsAt: '2026-07-25T04:00:00.000Z'
          }
    ),
  patientIdOf: () => Promise.resolve(ownerPatientId)
};

@Module({
  controllers: [AppointmentController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: harnessAuthenticator },
    {
      provide: APPOINTMENT_AUTHORIZATION,
      useValue: createRbacAppointmentPolicy(resolveRole)
    },
    {
      provide: APPOINTMENT_APPLICATION,
      useFactory: (authorization: AppointmentAuthorizationPolicy) =>
        new AppointmentApplicationService(
          harnessRepository,
          authorization,
          { next: () => 'appointment_harness_001' },
          { nowUtc: () => '2026-07-23T14:30:00.000Z' },
          { next: () => 'corr_harness_001' },
          undefined,
          undefined,
          firebaseModeGate('reauth_token_alpha')
        ),
      inject: [APPOINTMENT_AUTHORIZATION]
    },
    {
      provide: INTERNAL_TEST_BOOKING_SETTINGS,
      useValue: OPEN_INTERNAL_TEST_SETTINGS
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
    },
    {
      provide: INTERNAL_TEST_BOOKING_CLOCK,
      useValue: FIXED_INTERNAL_TEST_CLOCK
    }
  ]
})
class AppointmentRbacHarnessModule {}

@Module({
  controllers: [AppointmentController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: harnessAuthenticator },
    {
      provide: APPOINTMENT_AUTHORIZATION,
      useValue: createRbacAppointmentPolicy(resolveRole)
    },
    {
      provide: APPOINTMENT_APPLICATION,
      useFactory: (authorization: AppointmentAuthorizationPolicy) =>
        new AppointmentApplicationService(
          harnessRepository,
          authorization,
          { next: () => 'appointment_harness_001' },
          { nowUtc: () => '2026-07-23T14:30:00.000Z' },
          { next: () => 'corr_harness_001' },
          undefined,
          undefined,
          firebaseModeGate()
        ),
      inject: [APPOINTMENT_AUTHORIZATION]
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
class AppointmentMissingSettingsModule {}

@Module({
  controllers: [AppointmentController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: harnessAuthenticator },
    {
      provide: APPOINTMENT_AUTHORIZATION,
      useValue: createRbacAppointmentPolicy(resolveRole)
    },
    {
      provide: APPOINTMENT_APPLICATION,
      useFactory: (authorization: AppointmentAuthorizationPolicy) =>
        new AppointmentApplicationService(
          harnessRepository,
          authorization,
          { next: () => 'appointment_harness_001' },
          { nowUtc: () => '2026-07-23T14:30:00.000Z' },
          { next: () => 'corr_harness_001' },
          undefined,
          undefined,
          firebaseModeGate()
        ),
      inject: [APPOINTMENT_AUTHORIZATION]
    },
    {
      provide: INTERNAL_TEST_BOOKING_SETTINGS,
      useValue: CLOSED_INTERNAL_TEST_SETTINGS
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
    },
    {
      provide: INTERNAL_TEST_BOOKING_CLOCK,
      useValue: FIXED_INTERNAL_TEST_CLOCK
    }
  ]
})
class AppointmentClosedGateModule {}

@Module({
  controllers: [AppointmentController],
  providers: (
    Reflect.getMetadata('providers', AppointmentRbacHarnessModule) as Array<{
      provide: unknown;
    }>
  ).filter((provider) => provider.provide !== WP_B2_RATE_LIMITER)
})
class AppointmentMissingLimiterModule {}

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

describe('unrouted AppointmentController RBAC harness', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
    ownerPatientId = 'patient_001';
    vi.restoreAllMocks();
  });

  async function startHarness(): Promise<NestFastifyApplication> {
    const instance = await NestFactory.create<NestFastifyApplication>(
      AppointmentRbacHarnessModule,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    app = instance;
    return instance;
  }

  // K7 (SOL-LIST): the list body stays `{ appointments }`; whether more rows
  // follow travels in the x-next-cursor header and nowhere else.
  it('sends x-next-cursor only when the application reports more rows', async () => {
    const harness = await startHarness();
    const application = harness.get<AppointmentApplicationService>(
      APPOINTMENT_APPLICATION
    );
    const listPage = vi
      .spyOn(application, 'listPage')
      .mockResolvedValueOnce({
        response: { appointments: [] },
        nextCursor: 'cursor_next_001'
      })
      .mockResolvedValueOnce({ response: { appointments: [] } });

    const first = await harness.inject({
      method: 'GET',
      url: '/v1/bookings?scope=clinic&limit=20&cursor=cursor_in_001',
      headers: actorHeaders('manager')
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers['x-next-cursor']).toBe('cursor_next_001');
    expect(first.json()).toEqual({ appointments: [] });
    expect(listPage).toHaveBeenNthCalledWith(
      1,
      'clinic',
      expect.objectContaining({ actorId: 'actor_manager_001' }),
      { limit: 20, cursor: 'cursor_in_001' }
    );

    const last = await harness.inject({
      method: 'GET',
      url: '/v1/bookings?month=2027-03',
      headers: actorHeaders('manager')
    });
    expect(listPage.mock.calls[1]?.[2]).toEqual({ month: '2027-03' });
    expect(last.statusCode).toBe(200);
    expect(last.headers['x-next-cursor']).toBeUndefined();
    expect(last.json()).toEqual({ appointments: [] });
  });

  it.each([
    'limit=51',
    'limit=0',
    'range=all',
    'month=2027-03&range=overdue',
    'cursor=a%2Fb',
    'startAfter=2026-07-24T04%3A00%3A00.000Z'
  ])('rejects the list query %s with 400 before reading', async (query) => {
    const harness = await startHarness();
    const application = harness.get<AppointmentApplicationService>(
      APPOINTMENT_APPLICATION
    );
    const listPage = vi.spyOn(application, 'listPage');

    const response = await harness.inject({
      method: 'GET',
      url: `/v1/bookings?${query}`,
      headers: actorHeaders('manager')
    });

    expect(response.statusCode).toBe(400);
    expect(listPage).not.toHaveBeenCalled();
  });

  it.each(['unexpected field', 'invalid UTC timestamp'])(
    'rejects an application response with %s as server failure, not client 400',
    async (defect) => {
      const harness = await startHarness();
      const application = harness.get<AppointmentApplicationService>(
        APPOINTMENT_APPLICATION
      );
      const valid = {
        appointmentId: 'synthetic_response',
        status: 'confirmed' as const,
        startsAt: '2026-07-25T04:00:00.000Z',
        endsAt: '2026-07-25T04:30:00.000Z'
      };
      const malformed =
        defect === 'unexpected field'
          ? { ...valid, unexpectedDetail: 'synthetic_unexpected_response' }
          : { ...valid, endsAt: 'Sep 02 2026 Z' };
      const create = vi
        .spyOn(application, 'create')
        .mockResolvedValue(malformed);
      const request = {
        method: 'POST' as const,
        url: '/v1/bookings',
        payload: CREATE_BODY,
        headers: actorHeaders(OPERATIONAL_ROLES[4], {
          'x-test-patient-id': 'synthetic_patient'
        })
      };

      const denied = await harness.inject(request);
      expect(denied.statusCode).toBe(500);
      expect(denied.body).not.toContain('synthetic_unexpected_response');
      expect(denied.body).not.toContain('Sep 02 2026 Z');
      expect(denied.body).not.toContain('Invalid application response.');

      create.mockResolvedValue(valid);
      const accepted = await harness.inject(request);
      expect(accepted.statusCode).toBe(201);
      expect(accepted.json()).toEqual(valid);
      expect(create).toHaveBeenCalledTimes(2);
    }
  );

  it('fails closed when internal-test settings are not injected', async () => {
    await expect(
      NestFactory.create(
        AppointmentMissingSettingsModule,
        new FastifyAdapter({ logger: false }),
        { logger: false, abortOnError: false }
      )
    ).rejects.toThrow(/InternalTestBookingSettings|Nest can't resolve/i);
  });

  it('refuses startup when the required request limiter is not injected', async () => {
    await expect(
      NestFactory.create(
        AppointmentMissingLimiterModule,
        new FastifyAdapter({ logger: false }),
        { logger: false, abortOnError: false }
      )
    ).rejects.toThrow('WpB2RateLimiter');
  });

  it('returns HTTP 503 when the injected internal-test gate is closed', async () => {
    const instance = await NestFactory.create<NestFastifyApplication>(
      AppointmentClosedGateModule,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    app = instance;
    const response = await instance.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: CREATE_BODY,
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(503);
    expect(response.statusCode).not.toBe(404);
  });

  it('rejects an anonymous create with 401', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: CREATE_BODY
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a staff create that names no on-behalf patient with 401', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: CREATE_BODY,
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBe(401);
  });

  it('lets a manager create on behalf of an opaque patient id', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        ...CREATE_BODY,
        onBehalfPatientId: 'patient_opaque_002'
      },
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      endsAt: '2026-07-25T04:30:00.000Z'
    });
  });

  it('rejects a patient creating on behalf of another patient with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        ...CREATE_BODY,
        onBehalfPatientId: 'patient_opaque_002'
      },
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a suspended account with 401', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: CREATE_BODY,
      headers: actorHeaders('front_desk', { 'x-test-account': 'suspended' })
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a patient rescheduling another patient resource with 403', async () => {
    ownerPatientId = 'patient_002';
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/reschedule',
      payload: RESCHEDULE_BODY,
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a malformed path appointment id with 400', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/bad%20id/reschedule',
      payload: RESCHEDULE_BODY,
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('bad id');
  });

  it('rejects a physician reschedule with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/reschedule',
      payload: RESCHEDULE_BODY,
      headers: actorHeaders('physician')
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a front-desk deletion with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/delete',
      payload: {
        idempotencyKey: 'delete_request_0001',
        reasonCode: 'created_in_error'
      },
      headers: actorHeaders('front_desk')
    });
    expect(response.statusCode).toBe(403);
  });

  // A 401 would read as an ended session in the workbench.
  it('answers 403, not 401, to a deletion without a fresh re-login', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/delete',
      payload: {
        idempotencyKey: 'delete_request_0001',
        reasonCode: 'created_in_error'
      },
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBe(403);
  });

  it('lets a manager delete with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/delete',
      payload: {
        idempotencyKey: 'delete_request_0001',
        reasonCode: 'created_in_error'
      },
      headers: {
        ...actorHeaders('manager'),
        'x-reauth-id-token': 'reauth_token_alpha'
      }
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      deleted: true,
      auditEventId: 'audit_appointment_harness_001_deleted_key'
    });
  });

  it('lets only a manager or the maintainer correct a no-show (C-03)', async () => {
    const harness = await startHarness();
    const payload = {
      idempotencyKey: 'correct_no_show_0001',
      restoreTo: 'confirmed',
      reasonCode: 'no_show_staff_error'
    };
    const call = (role: string, body: unknown = payload) =>
      harness.inject({
        method: 'POST',
        url: '/v1/bookings/appointment_harness_001/correct-no-show',
        payload: body as Record<string, unknown>,
        headers: actorHeaders(role)
      });
    for (const role of ['front_desk', 'patient'])
      expect((await call(role)).statusCode).toBe(403);
    // MAINTAINER-ROLE-2026-12-15: the system_admin maintainer may correct too.
    expect((await call('system_admin')).statusCode).toBeLessThan(300);
    const ok = await call('manager');
    expect(ok.statusCode).toBeLessThan(300);
    expect(ok.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'confirmed'
    });
    // Free text and an `origin` field are both refused as validation failures.
    expect(
      (await call('manager', { ...payload, reasonCode: 'oops' })).statusCode
    ).toBe(400);
    expect(
      (await call('manager', { ...payload, origin: 'manager' })).statusCode
    ).toBe(400);
  });

  it('lets only a manager or the maintainer take an arrival back (OWNER-ANSWERS-2026-12-17)', async () => {
    const harness = await startHarness();
    const payload = {
      idempotencyKey: 'correct_arrival_request',
      reasonCode: 'arrival_wrong_patient'
    };
    const call = (role: string, body: unknown = payload) =>
      harness.inject({
        method: 'POST',
        url: '/v1/bookings/appointment_harness_001/arrival-correction',
        payload: body as Record<string, unknown>,
        headers: actorHeaders(role)
      });
    for (const role of ['front_desk', 'patient'])
      expect((await call(role)).statusCode).toBe(403);
    expect((await call('system_admin')).statusCode).toBeLessThan(300);
    const ok = await call('manager');
    expect(ok.statusCode).toBeLessThan(300);
    expect(ok.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'confirmed'
    });
    // Free text, another target status and extra fields are validation failures.
    for (const bad of [
      { ...payload, reasonCode: 'oops' },
      { ...payload, restoreTo: 'confirmed' },
      { ...payload, reasonCode: undefined }
    ])
      expect((await call('manager', bad)).statusCode).toBe(400);
  });

  it('lets a manager reschedule with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/reschedule',
      payload: RESCHEDULE_BODY,
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:30:00.000Z',
      endsAt: '2026-07-25T05:00:00.000Z'
    });
  });

  it('rejects a patient querying another patient resource with 403', async () => {
    ownerPatientId = 'patient_002';
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'GET',
      url: '/v1/bookings/appointment_harness_001',
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(403);
  });

  it('lets a manager query with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'GET',
      url: '/v1/bookings/appointment_harness_001',
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'confirmed',
      startsAt: '2026-07-25T04:00:00.000Z',
      endsAt: '2026-07-25T04:30:00.000Z',
      bookingKind: 'initial',
      slotId: 'slot_001',
      patientId: 'patient_001'
    });
  });

  it('rejects a physician cancel with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/cancel',
      payload: { idempotencyKey: 'cancel_request_0001' },
      headers: actorHeaders('physician')
    });
    expect(response.statusCode).toBe(403);
  });

  it('lets a manager cancel with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/cancel',
      payload: { idempotencyKey: 'cancel_request_0001' },
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'cancelled'
    });
  });

  it('rejects a patient complete with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/complete',
      payload: { idempotencyKey: 'complete_request_0001' },
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a physician complete with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/complete',
      payload: { idempotencyKey: 'complete_request_0001' },
      headers: actorHeaders('physician')
    });
    expect(response.statusCode).toBe(403);
  });

  it('lets front desk complete with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/complete',
      payload: { idempotencyKey: 'complete_request_0001' },
      headers: actorHeaders('front_desk')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'completed'
    });
  });

  it('lets a manager record no-show with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/no-show',
      payload: { idempotencyKey: 'no_show_request_0001' },
      headers: actorHeaders('manager')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      status: 'no_show'
    });
  });

  it('rejects a patient follow-up with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/follow-up',
      payload: {
        idempotencyKey: 'follow_up_request_0001',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      },
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(403);
  });

  it('rejects a physician follow-up with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/follow-up',
      payload: {
        idempotencyKey: 'follow_up_request_0001',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      },
      headers: actorHeaders('physician')
    });
    expect(response.statusCode).toBe(403);
  });

  it('lets front desk record follow-up with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/follow-up',
      payload: {
        idempotencyKey: 'follow_up_request_0001',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      },
      headers: actorHeaders('front_desk')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      decision: 'required',
      dueAt: '2030-01-02T04:15:00.000Z'
    });
  });

  const assign = (headers: Record<string, string>, payload: object) =>
    app!.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/consultant',
      payload,
      headers
    });

  it('lets the front desk assign and clear a consultant', async () => {
    await startHarness();
    for (const consultantId of ['consultant_001', null]) {
      const response = await assign(actorHeaders('front_desk'), {
        consultantId,
        idempotencyKey: 'assign_request_0001'
      });
      expect(response.statusCode).toBeLessThan(300);
      expect(response.json()).toEqual({
        appointmentId: 'appointment_harness_001',
        consultantId
      });
    }
  });

  it('answers a patient assignment the same whether or not the appointment exists', async () => {
    await startHarness();
    const payload = {
      consultantId: 'consultant_001',
      idempotencyKey: 'assign_request_0001'
    };
    const bodies: unknown[] = [];
    for (const owner of ['patient_001', undefined]) {
      ownerPatientId = owner;
      const response = await assign(
        actorHeaders('patient', { 'x-test-patient-id': 'patient_001' }),
        payload
      );
      expect(response.statusCode).toBe(403);
      const { error } = response.json<{
        error: { code: string; message: string };
      }>();
      bodies.push([error.code, error.message]);
    }
    expect(bodies[0]).toEqual(bodies[1]);
  });

  it('refuses a patient create that names a consultant, and accepts the counter one', async () => {
    const harness = await startHarness();
    const create = (headers: Record<string, string>, extra: object) =>
      harness.inject({
        method: 'POST',
        url: '/v1/bookings',
        payload: {
          ...CREATE_BODY,
          consultantId: 'consultant_001',
          ...extra
        },
        headers
      });
    const patient = await create(
      actorHeaders('patient', { 'x-test-patient-id': 'patient_001' }),
      {}
    );
    expect(patient.statusCode).toBe(403);
    const staff = await create(actorHeaders('front_desk'), {
      onBehalfPatientId: 'patient_001'
    });
    expect(staff.statusCode).toBeLessThan(300);
    expect(staff.body).not.toContain('consultant');
  });

  const flag = (headers: Record<string, string>, payload: object) =>
    app!.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/patient-flag',
      payload,
      headers
    });

  it('lets a manager set and clear the patient flag, without a patient id', async () => {
    await startHarness();
    for (const body of [
      { flagged: true, reason: '合成原因甲' },
      { flagged: false }
    ]) {
      const response = await flag(actorHeaders('manager'), {
        ...body,
        idempotencyKey: 'flag_request_0001'
      });
      expect(response.statusCode).toBeLessThan(300);
      expect(response.json()).toEqual({
        appointmentId: 'appointment_harness_001',
        flagged: body.flagged
      });
    }
  });

  it('refuses a mark without a reason, a bad reason, and a clear that carries one (400)', async () => {
    await startHarness();
    for (const body of [
      { flagged: true },
      { flagged: true, reason: '' },
      { flagged: true, reason: '   ' },
      { flagged: true, reason: '字'.repeat(41) },
      { flagged: true, reason: '一行\n二行' },
      { flagged: false, reason: '合成原因甲' }
    ]) {
      const response = await flag(actorHeaders('manager'), {
        ...body,
        idempotencyKey: 'flag_request_0001'
      });
      expect(response.statusCode).toBe(400);
    }
  });

  it('answers a denied flag the same whether or not the appointment exists', async () => {
    await startHarness();
    const bodies: unknown[] = [];
    for (const headers of [
      actorHeaders('patient', { 'x-test-patient-id': 'patient_001' }),
      actorHeaders('front_desk')
    ])
      for (const owner of ['patient_001', undefined]) {
        ownerPatientId = owner;
        const response = await flag(headers, {
          flagged: true,
          reason: '合成原因甲',
          idempotencyKey: 'flag_request_0001'
        });
        expect(response.statusCode).toBe(403);
        const { error } = response.json<{
          error: { code: string; message: string };
        }>();
        bodies.push([error.code, error.message]);
      }
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
  });

  it('refuses an identity review without a reason (400) before storage', async () => {
    const stored = vi.spyOn(harnessRepository, 'resolveIdentityReview');
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/identity-review',
      payload: {
        idempotencyKey: 'identity_review_0001',
        outcome: 'not_same_person'
      },
      headers: actorHeaders('front_desk')
    });
    expect(response.statusCode).toBe(400);
    expect(stored).not.toHaveBeenCalled();
  });

  it('rejects a patient note update with 403', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/notes',
      payload: {
        idempotencyKey: 'notes_request_0001',
        noteTags: ['same_day'],
        noteText: ''
      },
      headers: actorHeaders('patient', { 'x-test-patient-id': 'patient_001' })
    });
    expect(response.statusCode).toBe(403);
  });

  it('lets front desk update the counter note with 2xx', async () => {
    const harness = await startHarness();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/notes',
      payload: {
        idempotencyKey: 'notes_request_0001',
        noteTags: [],
        noteText: ''
      },
      headers: actorHeaders('front_desk')
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(response.json()).toEqual({
      appointmentId: 'appointment_harness_001',
      noteTags: [],
      noteText: ''
    });
  });
});

describe('production AppModule booking write path', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('refuses POST /v1/bookings while the IP-001 internal-test gate is closed', async () => {
    app = await createApplication();
    await app.init();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: CREATE_BODY
    });
    expect(response.statusCode).toBe(503);
  });

  it('refuses GET and cancel while the IP-001 internal-test gate is closed', async () => {
    app = await createApplication();
    await app.init();
    const getResponse = await app.inject({
      method: 'GET',
      url: '/v1/bookings/appointment_harness_001'
    });
    const cancelResponse = await app.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/cancel',
      payload: { idempotencyKey: 'cancel_request_0001' }
    });
    expect(getResponse.statusCode).toBe(503);
    expect(cancelResponse.statusCode).toBe(503);
  });

  it('refuses reschedule while the IP-001 internal-test gate is closed', async () => {
    app = await createApplication();
    await app.init();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/reschedule',
      payload: RESCHEDULE_BODY
    });
    expect(response.statusCode).toBe(503);
  });

  it('refuses complete, no-show and delete while the IP-001 internal-test gate is closed', async () => {
    app = await createApplication();
    await app.init();
    const completeResponse = await app.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/complete',
      payload: { idempotencyKey: 'complete_request_0001' }
    });
    const noShowResponse = await app.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/no-show',
      payload: { idempotencyKey: 'no_show_request_0001' }
    });
    const deleteResponse = await app.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/delete',
      payload: {
        idempotencyKey: 'delete_request_0001',
        reasonCode: 'created_in_error'
      }
    });
    expect(completeResponse.statusCode).toBe(503);
    expect(noShowResponse.statusCode).toBe(503);
    expect(deleteResponse.statusCode).toBe(503);
  });

  it('refuses follow-up while the IP-001 internal-test gate is closed', async () => {
    app = await createApplication();
    await app.init();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/bookings/appointment_harness_001/follow-up',
      payload: {
        idempotencyKey: 'follow_up_request_0001',
        decision: 'required',
        dueDate: '2030-01-02',
        dueTime: '12:15'
      }
    });
    expect(response.statusCode).toBe(503);
  });

  it('refuses schedule publish and slot list while the gate is closed', async () => {
    app = await createApplication();
    await app.init();
    const slots = await app.inject({ method: 'GET', url: '/v1/slots' });
    const schedule = await app.inject({ method: 'GET', url: '/v1/schedule' });
    const publish = await app.inject({
      method: 'POST',
      url: '/v1/schedule/publish',
      payload: {
        idempotencyKey: 'schedule_publish_0001',
        expectedVersion: 0,
        schedule: {
          timeZone: 'Asia/Taipei',
          weeklyAvailability: [],
          dateExceptions: []
        }
      }
    });
    expect(slots.statusCode).toBe(503);
    expect(schedule.statusCode).toBe(503);
    expect(publish.statusCode).toBe(503);
  });

  it('opens the isolated-test gate to authentication, not a write', async () => {
    const previous = {
      enabled: process.env['INTERNAL_TEST_BOOKING_ENABLED'],
      expires: process.env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'],
      project: process.env['GOOGLE_CLOUD_PROJECT'],
      emulator: process.env['FIRESTORE_EMULATOR_HOST']
    };
    process.env['INTERNAL_TEST_BOOKING_ENABLED'] = 'true';
    process.env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'] =
      '2099-01-01T00:00:00.000Z';
    process.env['GOOGLE_CLOUD_PROJECT'] = 'beauessence-clinic-stg-c1a01';
    delete process.env['FIRESTORE_EMULATOR_HOST'];
    try {
      app = await createApplication();
      await app.init();
      const response = await app.inject({
        method: 'POST',
        url: '/v1/bookings',
        payload: CREATE_BODY
      });
      expect(response.statusCode).toBe(401);
      const complete = await app.inject({
        method: 'POST',
        url: '/v1/bookings/appointment_harness_001/complete',
        payload: { idempotencyKey: 'complete_request_0001' }
      });
      expect(complete.statusCode).toBe(403);
      const slots = await app.inject({ method: 'GET', url: '/v1/slots' });
      expect(slots.statusCode).toBeGreaterThanOrEqual(200);
      expect(slots.statusCode).toBeLessThan(300);
    } finally {
      restoreInternalTestEnv(previous);
    }
  });

  it('keeps forbidden staging closed even when the kill switch is on', async () => {
    const previous = {
      enabled: process.env['INTERNAL_TEST_BOOKING_ENABLED'],
      expires: process.env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'],
      project: process.env['GOOGLE_CLOUD_PROJECT'],
      emulator: process.env['FIRESTORE_EMULATOR_HOST']
    };
    process.env['INTERNAL_TEST_BOOKING_ENABLED'] = 'true';
    process.env['INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC'] =
      '2099-01-01T00:00:00.000Z';
    process.env['GOOGLE_CLOUD_PROJECT'] = 'beauessence-clinic-staging';
    delete process.env['FIRESTORE_EMULATOR_HOST'];
    try {
      app = await createApplication();
      await app.init();
      const response = await app.inject({
        method: 'POST',
        url: '/v1/bookings',
        payload: CREATE_BODY
      });
      expect(response.statusCode).toBe(503);
    } finally {
      restoreInternalTestEnv(previous);
    }
  });
});

function restoreInternalTestEnv(previous: {
  readonly enabled: string | undefined;
  readonly expires: string | undefined;
  readonly project: string | undefined;
  readonly emulator: string | undefined;
}): void {
  restoreEnv('INTERNAL_TEST_BOOKING_ENABLED', previous.enabled);
  restoreEnv('INTERNAL_TEST_BOOKING_EXPIRES_AT_UTC', previous.expires);
  restoreEnv('GOOGLE_CLOUD_PROJECT', previous.project);
  restoreEnv('FIRESTORE_EMULATOR_HOST', previous.emulator);
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
