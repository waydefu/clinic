import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { isRole } from '@beauessence/domain';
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
import { createContactAuthorizationPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { AuthorizationDeniedError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { ContactApplicationService } from './contact.application-service.js';
import {
  CONTACT_APPLICATION,
  ContactController
} from './contact.controller.js';
import type { ContactRepositoryPort } from './contact.repository-port.js';

const KEY = 'contact_request_0001';
const TARGET = { kind: 'follow_up', id: 'patient_001' } as const;
const ROW = {
  target: TARGET,
  reason: 'follow_up_unbooked',
  revision: 0,
  patient: { name: '合成患者甲', phone: '0900000000' }
} as const;

const repository = {
  list: vi.fn<ContactRepositoryPort['list']>(() =>
    Promise.resolve({ contacts: [ROW], truncated: false })
  ),
  recordOutcome: vi.fn<ContactRepositoryPort['recordOutcome']>((command) =>
    Promise.resolve({
      target: command.target,
      revision: command.expectedRevision + 1,
      open: false
    })
  ),
  assignOwner: vi.fn<ContactRepositoryPort['assignOwner']>((command) =>
    Promise.resolve({
      target: command.target,
      revision: command.expectedRevision + 1,
      open: true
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

@Module({
  controllers: [ContactController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: authenticator },
    {
      provide: CONTACT_APPLICATION,
      useValue: new ContactApplicationService(
        repository,
        createContactAuthorizationPolicy((context): CandidateRole => {
          if (!isRole(context.actorRole)) throw new AuthorizationDeniedError();
          return context.actorRole;
        }),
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
        assertRequest: vi.fn(() => Promise.resolve())
      }
    }
  ]
})
class ContactHarnessModule {}

const ALLOWED = ['front_desk', 'manager', 'system_admin'];
const DENIED = [
  'consultant',
  'physician',
  'auditor',
  'patient',
  'service_account',
  'anonymous'
];
const OUTCOME = {
  idempotencyKey: KEY,
  target: TARGET,
  expectedRevision: 0,
  outcome: 'reached'
};
const OWNER = {
  idempotencyKey: KEY,
  target: TARGET,
  expectedRevision: 0,
  consultantId: 'consultant_001'
};

describe('ContactController (CONTACT-TASKS-2026-12-17)', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await NestFactory.create<NestFastifyApplication>(
      ContactHarnessModule,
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
    method: 'GET' | 'POST',
    path = '',
    payload?: object
  ) =>
    app.inject({
      method,
      url: `/v1/contacts${path}`,
      headers: { 'x-test-role': role },
      ...(payload === undefined ? {} : { payload })
    });

  it('answers the three counter roles on all three routes', async () => {
    for (const role of ALLOWED) {
      const list = await call(role, 'GET');
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual({ contacts: [ROW], truncated: false });
      const outcome = await call(role, 'POST', '/outcome', OUTCOME);
      expect(outcome.statusCode).toBe(201);
      expect(outcome.json()).toEqual({
        target: TARGET,
        revision: 1,
        open: false
      });
      const owner = await call(role, 'POST', '/owner', OWNER);
      expect(owner.statusCode).toBe(201);
      expect(owner.json()).toEqual({ target: TARGET, revision: 1, open: true });
    }
  });

  it.each(DENIED)(
    'refuses %s on every route before storage is touched',
    async (role) => {
      const statuses = [
        (await call(role, 'GET')).statusCode,
        (await call(role, 'POST', '/outcome', OUTCOME)).statusCode,
        (await call(role, 'POST', '/owner', OWNER)).statusCode
      ];
      expect(statuses).toEqual([403, 403, 403]);
      expect(repository.list).not.toHaveBeenCalled();
      expect(repository.recordOutcome).not.toHaveBeenCalled();
      expect(repository.assignOwner).not.toHaveBeenCalled();
    }
  );

  it('binds the server time, the actor and the idempotency key into the command', async () => {
    await call('front_desk', 'POST', '/outcome', {
      ...OUTCOME,
      outcome: 'call_later',
      nextCallOn: '2026-12-23'
    });
    const command = repository.recordOutcome.mock.calls[0]?.[0];
    expect(command).toMatchObject({
      target: TARGET,
      expectedRevision: 0,
      outcome: 'call_later',
      nextCallOn: '2026-12-23',
      requestedAt: '2026-12-20T02:00:00.000Z',
      audit: { actorId: 'actor_001', actorRole: 'front_desk', reasonCode: null }
    });
    expect(command?.idempotency.actorId).toBe('actor_001');
    expect(command).not.toHaveProperty('openedAt');
    // A follow-up write names the round it was read from.
    const round = {
      target: { kind: 'follow_up', id: 'patient_001' },
      openedAt: '2026-12-10T03:00:00.000Z'
    };
    await call('front_desk', 'POST', '/outcome', { ...OUTCOME, ...round });
    await call('front_desk', 'POST', '/owner', { ...OWNER, ...round });
    expect(repository.recordOutcome.mock.calls[1]?.[0]).toMatchObject(round);
    expect(repository.assignOwner.mock.calls[0]?.[0]).toMatchObject(round);
    expect(repository.list).not.toHaveBeenCalled();
    await call('manager', 'GET');
    expect(repository.list).toHaveBeenCalledWith('2026-12-20T02:00:00.000Z');
  });

  it('refuses extra fields, free text and a patient id in the url', async () => {
    for (const body of [
      { ...OUTCOME, note: 'called twice' },
      { ...OUTCOME, outcome: 'maybe' },
      { ...OUTCOME, nextCallOn: '2026-02-31' },
      { ...OUTCOME, expectedRevision: -1 },
      { idempotencyKey: KEY, target: TARGET, outcome: 'reached' }
    ])
      expect((await call('manager', 'POST', '/outcome', body)).statusCode).toBe(
        400
      );
    expect(
      (await call('manager', 'POST', '/owner', { ...OWNER, name: 'x' }))
        .statusCode
    ).toBe(400);
    expect((await call('manager', 'GET', '/patient_001')).statusCode).toBe(404);
    expect(repository.recordOutcome).not.toHaveBeenCalled();
    expect(repository.assignOwner).not.toHaveBeenCalled();
  });

  it('answers 409 when the repository reports a conflict', async () => {
    const { ConflictError } = await import('../platform/errors/api-error.js');
    repository.recordOutcome.mockRejectedValueOnce(new ConflictError());
    expect(
      (await call('manager', 'POST', '/outcome', OUTCOME)).statusCode
    ).toBe(409);
  });
});
