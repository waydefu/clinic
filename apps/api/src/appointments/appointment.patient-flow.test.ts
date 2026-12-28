import 'reflect-metadata';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import {
  LOOKUP_FAILURE_THRESHOLD,
  LOOKUP_IDENTITY_LIMIT,
  RATE_LIMIT_POLICIES
} from '@beauessence/domain';

import type { AuthenticationContext } from '../auth/authentication-context.js';
import type { CandidateRole } from '../platform/authorization/rbac.js';
import { createRbacAppointmentPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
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
import type {
  AppointmentRecord,
  AppointmentRepositoryPort,
  ReservationResult
} from './appointment.repository-port.js';
import { InternalTestBookingAuthenticator } from '../internal-test-booking/internal-test-booking.authenticator.js';
import { ReturnLookupController } from '../internal-test-booking/return-lookup.controller.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS
} from '../internal-test-booking/internal-test-booking.tokens.js';
import { InMemoryDeniedAccessAuditSink } from '../platform/authorization/denied-access-audit.port.js';
import { DENIED_AUTHORIZATION_AUDIT } from '../platform/authorization/denied-access-audit.port.js';
import { InMemoryDurableRateLimitStore } from '../platform/runtime/durable-rate-limit-store.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import {
  InMemoryPatientDirectory,
  opaqueLookupIdentity,
  opaqueLookupPhoneIdentity
} from '../patients/patient-directory.js';
import {
  NOOP_STRUCTURED_LOGGER,
  STRUCTURED_LOGGER,
  type StructuredLogger
} from '../platform/runtime/structured-logger.js';
import type { StructuredLog } from '@beauessence/domain';
import { RateLimitedError } from '../platform/errors/api-error.js';
import { DomainError, patientPhoneDigits } from '@beauessence/domain';
import { opaqueLookupIdentity } from '@beauessence/domain/patient-lookup-identity.node';
import {
  AuthenticationRequiredError,
  ConflictError
} from '../platform/errors/api-error.js';
import { firebaseModeGate } from '../../../../tests/helpers/firebase-mode-gate.js';

type CryptoModule = typeof import('node:crypto');

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<CryptoModule>();
  return {
    ...actual,
    randomUUID: () => {
      // Reproduce the CI collision without making independent IDs identical.
      const value = actual.randomUUID();
      return `0912${value.slice(4)}` as ReturnType<typeof actual.randomUUID>;
    }
  };
});

const OPEN_INTERNAL_TEST_SETTINGS = {
  enabled: true,
  expiresAtUtc: '2029-12-01T00:00:00.000Z',
  projectId: 'beauessence-clinic-stg-c1a01',
  emulatorHost: '127.0.0.1:8080'
};

const INTAKE = {
  name: '合成患者甲',
  phone: '0912000001',
  birthDate: '--01-15',
  nationality: 'domestic' as const,
  privacyConsent: true as const
};

function expectPrivateErrorDataRedacted(body: string, pattern: RegExp): void {
  const payload = JSON.parse(body) as {
    error: { code: string; message: string; correlationId: string };
  };
  expect(payload).toEqual({
    error: {
      code: expect.any(String),
      message: expect.any(String),
      correlationId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      )
    }
  });
  expect(payload.error.correlationId).toContain('0912');
  expect(
    JSON.stringify({ code: payload.error.code, message: payload.error.message })
  ).not.toMatch(pattern);
}

describe('patient-data error assertions', () => {
  it.each(['0912000001', '--01-15', '合成患者甲'])(
    'still rejects a leaked patient value: %s',
    (message) => {
      expect(() =>
        expectPrivateErrorDataRedacted(
          JSON.stringify({
            error: {
              code: 'NOT_FOUND',
              message,
              correlationId: '09120000-0000-4000-8000-000000000000'
            }
          }),
          /0912|01-15|合成患者/
        )
      ).toThrow();
    }
  );
});

function header(
  request: AuthenticatableRequest,
  name: string
): string | undefined {
  const value = request.headers[name] ?? request.headers[name.toLowerCase()];
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

describe('accountless booking and return lookup HTTP', () => {
  let app: NestFastifyApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(options?: {
    patients?: InMemoryPatientDirectory;
    limiter?: WpB2RateLimiter;
    authenticator?: AppointmentAuthenticator;
    logger?: StructuredLogger;
  }): Promise<{
    harness: NestFastifyApplication;
    patients: InMemoryPatientDirectory;
    repository: AppointmentRepositoryPort;
  }> {
    const patients = options?.patients ?? new InMemoryPatientDirectory();
    const denials = new InMemoryDeniedAccessAuditSink();
    const limiter =
      options?.limiter ??
      new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
        now: () => 1_000
      });
    const occupied = new Set<string>();
    const records = new Map<string, AppointmentRecord>();
    const occupiedPhones = new Set<string>();
    const replays = new Map<string, ReservationResult>();
    let n = 0;
    const repository: AppointmentRepositoryPort = {
      // Mirrors the reserve transaction's slot and OR-22 phone refusals.
      assertIntakeBookable: (input) => {
        if (!/^slot_00\d$/.test(input.slotId) || occupied.has(input.slotId))
          return Promise.reject(
            new DomainError('SLOT_UNAVAILABLE', 'The slot is taken.')
          );
        if (occupiedPhones.has(input.phoneDigits))
          return Promise.reject(
            new ConflictError(undefined, 'PHONE_ACTIVE_BOOKING_LIMIT')
          );
        return Promise.resolve();
      },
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
      idempotencyRecordExists: (recordId) =>
        Promise.resolve(replays.has(recordId)),
      reserve: async (request, intake) => {
        const replay = replays.get(request.idempotency.recordId);
        if (replay !== undefined) return { ...replay, replayed: true };
        if (occupied.has(request.slotId)) {
          return Promise.reject(
            new DomainError('SLOT_UNAVAILABLE', 'The slot is taken.')
          );
        }
        occupied.add(request.slotId);
        if (intake !== undefined)
          occupiedPhones.add(patientPhoneDigits(intake.intake.phone));
        const record: AppointmentRecord = {
          appointmentId: request.appointmentId,
          patientId: request.patientId,
          slotId: request.slotId,
          bookingKind: request.bookingKind,
          status: 'confirmed',
          startsAt: '2026-07-25T04:00:00.000Z'
        };
        if (intake !== undefined)
          await patients.resolveFromIntake(
            intake.intake,
            request.requestedAt,
            () => intake.patientId
          );
        records.set(record.appointmentId, record);
        patients.appointments.push(record);
        const result = {
          appointmentId: record.appointmentId,
          replayed: false,
          startsAt: record.startsAt
        };
        replays.set(request.idempotency.recordId, result);
        return Promise.resolve(result);
      },
      reschedule: () =>
        Promise.resolve({
          appointmentId: 'appointment_unused',
          replayed: false,
          startsAt: '2026-07-25T04:30:00.000Z'
        }),
      transition: () =>
        Promise.resolve({
          appointmentId: 'appointment_unused',
          replayed: false,
          status: 'arrived'
        }),
      recordFollowUp: () =>
        Promise.resolve({
          appointmentId: 'appointment_unused',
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
          appointmentId: 'appointment_unused',
          replayed: false,
          noteTags: [],
          noteText: ''
        }),
      deleteAppointment: () =>
        Promise.resolve({
          appointmentId: 'appointment_unused',
          replayed: false,
          auditEventId: 'audit_unused'
        }),
      read: (appointmentId) => Promise.resolve(records.get(appointmentId)),
      patientIdOf: (appointmentId) =>
        Promise.resolve(records.get(appointmentId)?.patientId)
    };
    const authenticator: AppointmentAuthenticator = {
      async authenticate(request) {
        const session = header(request, 'x-return-session');
        if (session !== undefined) {
          const patientId = await patients.readReturnSession(
            session,
            '2026-07-23T14:30:00.000Z'
          );
          if (patientId === undefined) throw new AuthenticationRequiredError();
          return {
            actorId: patientId,
            actorRole: 'patient',
            verifiedPatientId: patientId
          };
        }
        const actorId = header(request, 'x-test-actor-id');
        if (actorId === undefined) {
          return { actorId: 'anonymous', actorRole: 'patient' };
        }
        const actorRole = header(request, 'x-test-role') ?? 'front_desk';
        const verifiedPatientId = header(request, 'x-test-patient-id');
        const context: AuthenticationContext = {
          actorId,
          actorRole,
          ...(verifiedPatientId === undefined ? {} : { verifiedPatientId })
        };
        return context;
      }
    };

    @Module({
      controllers: [AppointmentController, ReturnLookupController],
      providers: [
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        { provide: DENIED_AUTHORIZATION_AUDIT, useValue: denials },
        { provide: WP_B2_RATE_LIMITER, useValue: limiter },
        {
          provide: STRUCTURED_LOGGER,
          useValue: options?.logger ?? NOOP_STRUCTURED_LOGGER
        },
        {
          provide: APPOINTMENT_AUTHENTICATOR,
          useValue: options?.authenticator ?? authenticator
        },
        {
          provide: APPOINTMENT_AUTHORIZATION,
          useValue: createRbacAppointmentPolicy(
            (context) => context.actorRole as CandidateRole
          )
        },
        {
          provide: APPOINTMENT_APPLICATION,
          useFactory: (authorization: AppointmentAuthorizationPolicy) =>
            new AppointmentApplicationService(
              repository,
              authorization,
              { next: () => `opaque_${++n}` },
              { nowUtc: () => '2026-07-23T14:30:00.000Z' },
              { next: () => 'corr_harness_001' },
              patients,
              undefined,
              firebaseModeGate()
            ),
          inject: [APPOINTMENT_AUTHORIZATION]
        },
        {
          provide: INTERNAL_TEST_BOOKING_SETTINGS,
          useValue: OPEN_INTERNAL_TEST_SETTINGS
        },
        {
          provide: INTERNAL_TEST_BOOKING_CLOCK,
          useValue: { nowUtc: () => '2026-07-23T14:30:00.000Z' }
        }
      ]
    })
    class Harness {}

    const instance = await NestFactory.create<NestFastifyApplication>(
      Harness,
      new FastifyAdapter({ logger: false, trustProxy: 1 }),
      { logger: false }
    );
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    app = instance;
    return { harness: instance, patients, repository };
  }

  it.each([{ name: '   ' }, { phone: '++++++++' }])(
    'rejects invalid intake %o before reserving a slot or creating a patient',
    async (override) => {
      const { harness, patients } = await start();
      const payload = {
        idempotencyKey: 'synthetic-identity-invalid',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: { ...INTAKE, ...override }
      };
      const rejected = await harness.inject({
        method: 'POST',
        url: '/v1/bookings',
        payload
      });
      expect(rejected.statusCode).toBe(400);
      expect(patients.appointments).toHaveLength(0);
      expect(patients.createdPatientCount).toBe(0);
      expect(patients.patients.size).toBe(0);

      const control = await harness.inject({
        method: 'POST',
        url: '/v1/bookings',
        payload: {
          ...payload,
          idempotencyKey: 'synthetic-identity-control',
          intake: INTAKE
        }
      });
      expect(control.statusCode).toBe(201);
    }
  );

  it.each([
    ['--02-30', 400, 404],
    ['--04-31', 400, 404],
    ['--02-29', 201, 201]
  ] as const)(
    'enforces yearless calendar validity for create and eligible return lookup: %s',
    async (birthDate, createStatus, lookupStatus) => {
      const { harness, patients } = await start();
      const created = await harness.inject({
        method: 'POST',
        url: '/v1/bookings',
        payload: {
          idempotencyKey: 'synthetic_calendar_0001',
          slotId: 'slot_001',
          serviceId: 'service_consult',
          bookingKind: 'initial',
          intake: { ...INTAKE, birthDate }
        }
      });
      expect(created.statusCode).toBe(createStatus);

      if (birthDate === '--02-29') {
        const patientId = patients.appointments[0]?.patientId;
        if (patientId === undefined) {
          throw new Error(
            'The accepted synthetic intake must create a patient.'
          );
        }
        // Existing lookup policy requires an eligible follow-up, not just intake.
        patients.followUp.set(patientId, { required: true });
      } else {
        expect(patients.appointments).toHaveLength(0);
        expect(patients.createdPatientCount).toBe(0);
        expect(patients.patients.size).toBe(0);

        const validCreate = await harness.inject({
          method: 'POST',
          url: '/v1/bookings',
          payload: {
            idempotencyKey: 'synthetic_calendar_control_0001',
            slotId: 'slot_001',
            serviceId: 'service_consult',
            bookingKind: 'initial',
            intake: INTAKE
          }
        });
        expect(validCreate.statusCode).toBe(201);
        const patientId = patients.appointments[0]?.patientId;
        if (patientId === undefined) {
          throw new Error(
            'The valid synthetic control intake must create a patient.'
          );
        }
        patients.followUp.set(patientId, { required: true });
        // A stale invalid key must not mint a session for this valid synthetic patient.
        patients.lookup.set(opaqueLookupIdentity(INTAKE.phone, birthDate), [
          patientId
        ]);
      }

      const lookedUp = await harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        payload: { phone: INTAKE.phone, birthDate }
      });
      expect(lookedUp.statusCode).toBe(lookupStatus);
      if (birthDate !== '--02-29') {
        expect(created.body).not.toContain(birthDate);
        expect(lookedUp.body).not.toContain(birthDate);
        expect(patients.sessions.size).toBe(0);
      } else {
        expect(lookedUp.json().outcome).toBe('schedule');
        expect(lookedUp.json().maskedName).toBe('合○');
        expect(lookedUp.body).not.toContain(INTAKE.name);
        expect(lookedUp.body).not.toContain(INTAKE.phone);
        expect(lookedUp.body).not.toContain('patientId');
        expect(patients.sessions.size).toBe(1);
      }
    }
  );

  it('creates an accountless booking and reads it back from the server list', async () => {
    const { harness } = await start();
    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: INTAKE
      }
    });
    expect(created.statusCode).toBeLessThan(300);
    const body = JSON.parse(created.body) as { appointmentId: string };
    const listed = await harness.inject({
      method: 'GET',
      url: '/v1/bookings?scope=clinic',
      headers: {
        'x-test-actor-id': 'staff_front_001',
        'x-test-role': 'front_desk'
      }
    });
    expect(listed.statusCode).toBe(200);
    expect(JSON.parse(listed.body)).toMatchObject({
      appointments: [
        {
          appointmentId: body.appointmentId,
          status: 'confirmed',
          slotId: 'slot_001'
        }
      ]
    });
  });

  it('rejects a schema-invalid create and a slot conflict', async () => {
    const { harness } = await start();
    const invalid = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        patient: { name: 'must-not-be-accepted' }
      }
    });
    expect(invalid.statusCode).toBe(400);
    const first = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: INTAKE
      }
    });
    expect(first.statusCode).toBeLessThan(300);
    const conflict = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0002',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: { ...INTAKE, phone: '0912000002' }
      }
    });
    expect(conflict.statusCode).toBe(409);
  });

  it('refuses a second person on the same phone and month-day without leaking either', async () => {
    const { harness } = await start();
    const first = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: INTAKE
      }
    });
    expect(first.statusCode).toBeLessThan(300);
    const sibling = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0002',
        slotId: 'slot_002',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: { ...INTAKE, name: '合成患者乙' }
      }
    });
    expect(sibling.statusCode).toBe(409);
    expectPrivateErrorDataRedacted(sibling.body, /0912|01-15|合成患者/);
  });

  async function bookAnonymous(
    harness: NestFastifyApplication,
    n: number,
    intake: Record<string, unknown>,
    slotId = `slot_00${n}`,
    keyNumber = n,
    extra: Record<string, unknown> = {}
  ) {
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: `booking_request_000${keyNumber}`,
        slotId,
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake,
        ...extra
      }
    });
    const parsed = JSON.parse(response.body) as {
      error?: { code?: string; correlationId?: string };
    };
    delete parsed.error?.correlationId;
    return {
      response,
      // The whole answer minus the per-request correlation id.
      body: parsed,
      status: response.statusCode,
      code: (JSON.parse(response.body) as { error?: { code?: string } }).error
        ?.code
    };
  }

  it('answers a missing slot the same whether or not phone and birthday match (PAT-01)', async () => {
    const seeded = await start();
    expect(
      (await bookAnonymous(seeded.harness, 1, INTAKE)).status
    ).toBeLessThan(300);
    // Another phone's patient, so a birthday match cannot be told from a miss.
    const matching = await bookAnonymous(
      seeded.harness,
      2,
      { ...INTAKE, name: '合成患者乙' },
      'slot_missing'
    );
    const other = await start();
    const unmatched = await bookAnonymous(
      other.harness,
      2,
      { ...INTAKE, name: '合成患者乙' },
      'slot_missing'
    );
    expect(matching.status).toBe(unmatched.status);
    expect(matching.body).toEqual(unmatched.body);
    expect(matching.status).toBeGreaterThanOrEqual(400);
  });

  it('replays a retried anonymous booking, but a new key meets the pre-check', async () => {
    const { harness } = await start();
    const first = await bookAnonymous(harness, 1, INTAKE);
    expect(first.status).toBeLessThan(300);
    const retry = await bookAnonymous(harness, 1, INTAKE, 'slot_001', 1);
    expect(retry.status).toBe(first.status);
    expect(JSON.parse(retry.response.body)).toEqual(
      JSON.parse(first.response.body)
    );
    const fresh = await bookAnonymous(harness, 1, INTAKE, 'slot_001', 2);
    expect(fresh.status).toBe(409);
    expect(fresh.code).toBe('CONFLICT');
  });

  // 第一次其實約成了，重試時資料庫剛好讀不到：不能說成「這個時段不能約了」。
  describe('when a retry cannot find out whether it was booked', () => {
    const unread = () => Promise.reject(new Error('synthetic read failure'));

    it('asks to try again when the record of the first one cannot be read', async () => {
      const { harness, repository } = await start();
      const first = await bookAnonymous(harness, 1, INTAKE);
      const probe = vi
        .spyOn(repository, 'idempotencyRecordExists')
        .mockImplementationOnce(unread);
      const retry = await bookAnonymous(harness, 1, INTAKE, 'slot_001', 1);
      expect(probe).toHaveBeenCalledOnce();
      expect([retry.status, retry.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
      const again = await bookAnonymous(harness, 1, INTAKE, 'slot_001', 1);
      expect(JSON.parse(again.response.body)).toEqual(
        JSON.parse(first.response.body)
      );
    });

    it('asks to try again when the patient cannot be read', async () => {
      const { harness, patients } = await start();
      await bookAnonymous(harness, 1, INTAKE);
      vi.spyOn(patients, 'prepareIntake').mockImplementationOnce(unread);
      const retry = await bookAnonymous(harness, 1, INTAKE, 'slot_001', 1);
      expect([retry.status, retry.code]).toEqual([503, 'SERVICE_UNAVAILABLE']);
    });

    it('keeps the answer about the slot when the identity is ambiguous', async () => {
      const { harness, patients } = await start();
      await bookAnonymous(harness, 1, INTAKE);
      const plain = await bookAnonymous(harness, 2, INTAKE, 'slot_001');
      vi.spyOn(patients, 'prepareIntake').mockImplementationOnce(() =>
        Promise.reject(
          new ConflictError(undefined, 'PATIENT_IDENTITY_AMBIGUOUS')
        )
      );
      const ambiguous = await bookAnonymous(harness, 2, INTAKE, 'slot_001');
      expect(ambiguous.status).toBe(409);
      expect(ambiguous.body).toEqual(plain.body);
    });
  });

  it('refuses an anonymous intake that names another patient the same way for any birthday', async () => {
    const seeded = await start();
    await seeded.patients.resolveFromIntake(
      INTAKE,
      '2026-07-01T00:00:00.000Z',
      () => 'patient_seed_001'
    );
    const reads = vi.spyOn(seeded.patients, 'prepareIntake');
    const extra = { onBehalfPatientId: 'patient_other_001' };
    const matching = await bookAnonymous(
      seeded.harness,
      1,
      { ...INTAKE, name: '合成患者乙' },
      'slot_001',
      1,
      extra
    );
    const other = await start();
    const unmatched = await bookAnonymous(
      other.harness,
      1,
      { ...INTAKE, name: '合成患者乙' },
      'slot_001',
      1,
      extra
    );
    expect(matching.status).toBe(403);
    expect(matching.body).toEqual(unmatched.body);
    expect(reads).not.toHaveBeenCalled();
  });

  it('still names an ambiguous identity once the slot and phone pass', async () => {
    const { harness, patients } = await start();
    // A patient known from elsewhere: same phone and month-day, other name.
    await patients.resolveFromIntake(
      INTAKE,
      '2026-07-01T00:00:00.000Z',
      () => 'patient_seed_001'
    );
    const guess = await bookAnonymous(harness, 1, {
      ...INTAKE,
      name: '合成患者乙'
    });
    expect(guess.status).toBe(409);
    expect(guess.code).toBe('CONFLICT');
  });

  it('refuses every later anonymous intake on an occupied phone alike', async () => {
    const { harness } = await start();
    expect((await bookAnonymous(harness, 1, INTAKE)).status).toBeLessThan(300);
    const sameBirthday = await bookAnonymous(harness, 2, {
      ...INTAKE,
      name: '合成患者乙'
    });
    const otherBirthday = await bookAnonymous(harness, 3, {
      ...INTAKE,
      name: '合成患者乙',
      birthDate: '--06-30'
    });
    expect(sameBirthday.status).toBe(409);
    expect(otherBirthday.status).toBe(409);
    expect(sameBirthday.body).toEqual(otherBirthday.body);
  });

  it('counts every anonymous intake per phone, not staff intake', async () => {
    const { harness } = await start();
    for (let n = 1; n <= 3; n += 1)
      expect((await bookAnonymous(harness, n, INTAKE)).status).not.toBe(429);
    const fourth = await bookAnonymous(harness, 4, INTAKE);
    expect(fourth.status).toBe(429);
    expect(fourth.response.headers['retry-after']).toBeDefined();
    expect(
      (await bookAnonymous(harness, 5, { ...INTAKE, phone: '0912000002' }))
        .status
    ).toBeLessThan(300);
    const staff = await start();
    for (let n = 1; n <= 4; n += 1) {
      const response = await staff.harness.inject({
        method: 'POST',
        url: '/v1/bookings',
        headers: {
          'x-test-actor-id': 'staff_front_001',
          'x-test-role': 'front_desk'
        },
        payload: {
          idempotencyKey: `booking_request_000${n}`,
          slotId: `slot_00${n}`,
          serviceId: 'service_consult',
          bookingKind: 'initial',
          intake: INTAKE
        }
      });
      expect(response.statusCode).not.toBe(429);
    }
  });

  it('rejects an intake that still sends a removed identity field', async () => {
    const { harness } = await start();
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'booking_request_0001',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: { ...INTAKE, nationalId: 'A123456789' }
      }
    });
    expect(response.statusCode).toBe(400);
  });

  it('rate-limits repeated invalid return lookups without enumerating', async () => {
    const shared = new Map();
    const store = new InMemoryDurableRateLimitStore(shared);
    const limiter = new WpB2RateLimiter(store, { now: () => 1_000 });
    const { harness, patients } = await start({ limiter });
    const directoryLookup = vi.spyOn(patients, 'lookupReturn');
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      const miss = await harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        payload: { phone: '0912000001', birthDate: '--01-15' }
      });
      expect(miss.statusCode).toBe(404);
      expectPrivateErrorDataRedacted(miss.body, /0912|01-15|exists/i);
    }
    directoryLookup.mockClear();
    const locked = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      payload: { phone: '0912000001', birthDate: '--01-15' }
    });
    expect(locked.statusCode).toBe(429);
    expect(directoryLookup).not.toHaveBeenCalled();
    expect(locked.headers['retry-after']).toEqual(
      expect.stringMatching(/^\d+$/)
    );
    expect(shared.size).toBeGreaterThan(0);
    // WP-B2B: the phone-only count is durable and ignores the source IP.
    const restarted = new WpB2RateLimiter(
      new InMemoryDurableRateLimitStore(shared),
      { now: () => 1_000 }
    );
    await expect(
      restarted.assertLookupAllowed(
        opaqueLookupIdentity('0912000001', '--02-29'),
        '203.0.113.9',
        opaqueLookupPhoneIdentity('0912000001')
      )
    ).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('reserves the phone slot before the directory lookup so concurrent lookups for one phone stop at the limit', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 1_000
    });
    const { harness, patients } = await start({ limiter });
    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'synthetic-concurrent-lookup',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: INTAKE
      }
    });
    expect(created.statusCode).toBe(201);
    const patientId = patients.appointments[0]?.patientId as string;
    patients.followUp.set(patientId, { required: true });
    const original = patients.lookupReturn.bind(patients);
    const directory = vi
      .spyOn(patients, 'lookupReturn')
      .mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return original(...args);
      });
    const lookup = (birthDate: string) =>
      harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        payload: { phone: INTAKE.phone, birthDate }
      });
    const responses = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) =>
        lookup(`--02-${String(i + 1).padStart(2, '0')}`)
      ),
      lookup(INTAKE.birthDate)
    ]);
    const codes = responses.map((response) => response.statusCode);
    expect(directory.mock.calls.length).toBeLessThanOrEqual(
      LOOKUP_IDENTITY_LIMIT
    );
    expect(codes.filter((code) => code === 404)).toHaveLength(
      LOOKUP_IDENTITY_LIMIT
    );
    expect(codes.filter((code) => code === 429)).toHaveLength(
      codes.length - LOOKUP_IDENTITY_LIMIT
    );
    expect(codes.at(-1)).toBe(429);
  });

  it('releases the phone slot after a successful lookup so successes never count', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 1_000
    });
    const { harness, patients } = await start({ limiter });
    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'synthetic-repeat-lookup',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: INTAKE
      }
    });
    expect(created.statusCode).toBe(201);
    const patientId = patients.appointments[0]?.patientId as string;
    patients.followUp.set(patientId, { required: true });
    const lookup = (birthDate: string) =>
      harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        payload: { phone: INTAKE.phone, birthDate }
      });
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT + 2; i += 1) {
      expect((await lookup(INTAKE.birthDate)).statusCode).toBe(201);
    }
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      expect((await lookup('--02-01')).statusCode).toBe(404);
    }
    const directory = vi.spyOn(patients, 'lookupReturn');
    expect((await lookup(INTAKE.birthDate)).statusCode).toBe(429);
    expect(directory).not.toHaveBeenCalled();
  });

  it('emits one low-cardinality return_lookup event per outcome with no private data', async () => {
    const all: StructuredLog[] = [];
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 1_000
    });
    const { harness, patients } = await start({
      limiter,
      logger: { emit: (entry) => void all.push(entry) }
    });
    const lookup = (payload: object) =>
      harness.inject({ method: 'POST', url: '/v1/return-lookup', payload });
    const created = await harness.inject({
      method: 'POST',
      url: '/v1/bookings',
      payload: {
        idempotencyKey: 'synthetic-lookup-event',
        slotId: 'slot_001',
        serviceId: 'service_consult',
        bookingKind: 'initial',
        intake: INTAKE
      }
    });
    expect(created.statusCode).toBe(201);
    const patientId = patients.appointments[0]?.patientId as string;
    patients.followUp.set(patientId, { required: true });

    const hit = await lookup({ phone: INTAKE.phone, birthDate: '--01-15' });
    expect(hit.statusCode).toBe(201);
    const miss = await lookup({ phone: '0912000002', birthDate: '--01-15' });
    expect(miss.statusCode).toBe(404);
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      await lookup({ phone: '0912000002', birthDate: '--01-15' });
    }
    const locked = await lookup({ phone: '0912000002', birthDate: '--01-15' });
    expect(locked.statusCode).toBe(429);

    // The exception filter shares this logger; isolate the lookup events.
    const events = all.filter((e) => e.operation === 'return_lookup');
    expect(events).toHaveLength(LOOKUP_IDENTITY_LIMIT + 3);
    expect(events[0]).toMatchObject({ result: 'ok', errorCode: null });
    expect(events[1]).toMatchObject({
      result: 'error',
      errorCode: 'APPOINTMENT_NOT_FOUND'
    });
    expect(events.at(-1)).toMatchObject({
      result: 'rate_limited',
      errorCode: 'RATE_LIMITED'
    });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toMatch(/091200000[12]|01-15|opaque_|203\.0\.113/);
    for (const session of patients.sessions.keys()) {
      expect(serialized).not.toContain(session);
    }
    expect(serialized).not.toContain(patientId);
  });

  it('rejects an invalid lookup request with 400 and emits no return_lookup event', async () => {
    const all: StructuredLog[] = [];
    const { harness, patients } = await start({
      logger: { emit: (entry) => void all.push(entry) }
    });
    const directory = vi.spyOn(patients, 'lookupReturn');
    const response = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      payload: { phone: 'abc' }
    });
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      error: { code: 'VALIDATION_FAILED' }
    });
    expect(directory).not.toHaveBeenCalled();
    expect(all.filter((e) => e.operation === 'return_lookup')).toEqual([]);
  });

  it('rejects bad and mixed credentials before accountless directory lookup and checks auth lock before validation', async () => {
    const patients = new InMemoryPatientDirectory();
    const lookup = vi.spyOn(patients, 'lookupReturn');
    const sessionReads = vi.spyOn(patients, 'readReturnSession');
    const { harness } = await start({
      patients,
      authenticator: new InternalTestBookingAuthenticator(
        {} as never,
        {} as never,
        patients
      )
    });
    const payload = { phone: '0912000001', birthDate: '--01-15' };
    const malformed = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      payload,
      headers: { authorization: 'Basic synthetic' }
    });
    expect(malformed.statusCode).toBe(401);
    const mixed = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      payload,
      headers: {
        'x-return-session': 'synthetic_invalid',
        authorization: 'Bearer synthetic'
      }
    });
    expect(mixed.statusCode).toBe(401);
    const invalid = { 'x-return-session': 'synthetic_invalid' };
    for (let i = 0; i < LOOKUP_FAILURE_THRESHOLD; i++) {
      const denied = await harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        payload,
        headers: invalid
      });
      expect(denied.statusCode).toBe(401);
    }
    expect(sessionReads).toHaveBeenCalledTimes(LOOKUP_FAILURE_THRESHOLD);
    const blocked = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      payload,
      headers: invalid
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('900');
    expect(sessionReads).toHaveBeenCalledTimes(LOOKUP_FAILURE_THRESHOLD);
    expect(lookup).not.toHaveBeenCalled();
    const anonymous = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      payload
    });
    expect(anonymous.statusCode).toBe(404);
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('bounds one source even when return lookup identities change', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 1_000
    });
    const { harness } = await start({ limiter });
    const limit = RATE_LIMIT_POLICIES.unauthenticated_general.limit;
    for (let i = 0; i <= limit; i += 1) {
      const response = await harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        payload: { phone: String(i).padStart(8, '0'), birthDate: '--01-15' }
      });
      expect(response.statusCode).toBe(i < limit ? 404 : 429);
      if (i === limit) {
        expect(response.headers['retry-after']).toEqual(
          expect.stringMatching(/^\d+$/)
        );
      }
    }
  });

  it('still 429s one lookup identity when every request spoofs a new X-Forwarded-For', async () => {
    const limiter = new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
      now: () => 1_000
    });
    const { harness, patients } = await start({ limiter });
    const lookup = vi.spyOn(patients, 'lookupReturn');
    for (let i = 0; i < LOOKUP_IDENTITY_LIMIT; i += 1) {
      const miss = await harness.inject({
        method: 'POST',
        url: '/v1/return-lookup',
        headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
        payload: { phone: '0912000001', birthDate: '--01-15' }
      });
      expect(miss.statusCode).toBe(404);
    }
    const blocked = await harness.inject({
      method: 'POST',
      url: '/v1/return-lookup',
      headers: { 'x-forwarded-for': '198.51.100.250' },
      payload: { phone: '0912000001', birthDate: '--01-15' }
    });
    expect(blocked.statusCode).toBe(429);
    expect(lookup).toHaveBeenCalledTimes(LOOKUP_IDENTITY_LIMIT);
    expect(blocked.headers['retry-after']).toEqual(
      expect.stringMatching(/^\d+$/)
    );
  });
});
